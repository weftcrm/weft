# SPDX-License-Identifier: AGPL-3.0-only
"""Authenticated streams and a single independent, durable rights checkpoint."""
import hashlib
import io
import json
import os
import secrets
import tempfile
from contextlib import contextmanager

from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes


class Closed(Exception):
    pass


def require(condition, reason):
    if not condition:
        raise Closed(reason)


def encode(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()


def digest(data):
    return hashlib.sha256(data).hexdigest()


@contextmanager
def publish(path):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as out:
        try:
            yield out
            out.flush()
            os.fsync(out.fileno())
            os.replace(out.name, path)
            fd = os.open(path.parent, os.O_RDONLY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        finally:
            if os.path.exists(out.name):
                os.unlink(out.name)


def encrypt(key, label, source, out):
    nonce = secrets.token_bytes(12)
    cipher = Cipher(algorithms.AES(key), modes.GCM(nonce)).encryptor()
    cipher.authenticate_additional_data(label.encode())
    out.write(nonce)
    while block := source.read(1024 * 1024):
        out.write(cipher.update(block))
    out.write(cipher.finalize() + cipher.tag)


def decrypt(key, label, source, private):
    # Only the caller's private scratch file receives bytes before authentication.
    nonce = source.read(12)
    length = source.seek(-16, 2) - 12
    tag = source.read(16)
    source.seek(12)
    cipher = Cipher(algorithms.AES(key), modes.GCM(nonce, tag)).decryptor()
    cipher.authenticate_additional_data(label.encode())
    while length > 0:
        block = source.read(min(length, 1024 * 1024))
        require(block, "truncated archive")
        private.write(cipher.update(block))
        length -= len(block)
    private.write(cipher.finalize())
    private.seek(0)


class Witness:
    # The independent mount is authoritative and must never be rolled back.
    # A previous seal cannot survive reopening, even with no new events.
    def __init__(self, directory, ledger, company, key):
        self.path = directory / (company + ".head")
        self.ledger = ledger
        self.company = company
        self.key = key

    def write(self, state):
        with publish(self.path) as out:
            encrypt(self.key, "head/" + self.company, io.BytesIO(encode(state)), out)

    def read(self, sealed=False):
        require(self.path.is_file(), "missing independent rights head")
        try:
            buf = io.BytesIO()
            with self.path.open("rb") as source:
                decrypt(self.key, "head/" + self.company, source, buf)
            state = json.load(buf)
        except Exception:
            raise Closed("invalid independent rights head") from None
        require(not sealed or state["sealed"], "rights head unsealed, final source sync required")
        path = self.ledger / state["blob"]
        require(path.is_file(), "missing rights ledger")
        try:
            buf = io.BytesIO()
            with path.open("rb") as source:
                decrypt(self.key, "journal/" + self.company, source, buf)
            require(digest(buf.getvalue()) == state["blob"], "stale or changed rights ledger")
            snapshot = json.load(buf)
            require(snapshot["company"] == self.company and
                    snapshot["head"] == state["head"] == len(snapshot["entries"]),
                    "wrong company or stale rights head")
            return state, snapshot
        except Closed:
            raise
        except Exception:
            raise Closed("altered or unreadable rights ledger") from None

    def certify(self, owner, snapshot, initial=False, sealed=True):
        require(snapshot["company"] == self.company, "company mismatch")
        ids = {row["id"] for row in snapshot["declarations"]}
        require(all(e["operation"] != 7 or e["subject"] in ids for e in snapshot["entries"]),
                "missing purpose declaration")
        if initial:
            require(not self.path.exists() and not snapshot["entries"], "existing rights history")
        else:
            state, prior = self.read()
            require(state["owner"] == owner, "only the live source may certify rights")
            require(snapshot["entries"][:state["head"]] == prior["entries"] and
                    all(d in snapshot["declarations"] for d in prior["declarations"]),
                    "rights prefix changed")
        raw = encode(snapshot)
        name = digest(raw)
        with publish(self.ledger / name) as out:
            encrypt(self.key, "journal/" + self.company, io.BytesIO(raw), out)
        self.write(dict(owner=owner, head=snapshot["head"], blob=name, sealed=sealed,
                        generation=secrets.token_hex(16)))
