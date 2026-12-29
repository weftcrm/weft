# SPDX-License-Identifier: AGPL-3.0-only
"""Authenticated archives and an independent, durable rights checkpoint."""
import hashlib
import io
import json
import os
import re
import secrets
import tempfile
import time
from contextlib import contextmanager

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

CHUNK = 1024 * 1024
LEFTOVER = ".weft-"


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
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=LEFTOVER, delete=False) as out:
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


def sweep(*directories):
    """Under the lock only: a stopped command left these, and nobody reads them."""
    for directory in directories:
        for path in directory.glob(LEFTOVER + "*"):
            path.unlink()


def binding(label, archive, index, last):
    return b"%s\n%s\n%d\n%d" % (label.encode(), archive, index, last)


class Sealer:
    """Encrypts a stream in chunks, so the clear bytes never reach a disk.

    Every chunk carries the label, the random identity of this archive, its
    position and whether it is the last one.
    """

    def __init__(self, key, label, out):
        self.cipher, self.label, self.out = AESGCM(key), label, out
        self.archive, self.index, self.buffer = secrets.token_bytes(16), 0, bytearray()
        out.write(self.archive)

    def write(self, data):
        self.buffer += data
        while len(self.buffer) > CHUNK:
            self.seal(False)
        return len(data)

    def flush(self):
        pass

    def seal(self, last):
        nonce = secrets.token_bytes(12)
        clear = bytes(self.buffer[:CHUNK])
        self.out.write(nonce + self.cipher.encrypt(
            nonce, clear, binding(self.label, self.archive, self.index, last)))
        del self.buffer[:CHUNK]
        self.index += 1


def encrypt(key, label, source, out):
    sealer = Sealer(key, label, out)
    while block := source.read(CHUNK):
        sealer.write(block)
    sealer.seal(True)


def decrypt(key, label, source, private):
    # The caller's private scratch is unusable until this returns: the last
    # chunk proves that nothing is missing, repeated, moved or added.
    cipher, archive, index = AESGCM(key), source.read(16), 0
    block = source.read(CHUNK + 28)
    while True:
        following = source.read(CHUNK + 28)
        try:
            private.write(cipher.decrypt(block[:12], block[12:],
                                         binding(label, archive, index, not following)))
        except (InvalidTag, ValueError):
            raise Closed("altered, incomplete or foreign archive") from None
        if not following:
            return
        block, index = following, index + 1


def rights(snapshot):
    """The append-only part. The rest is the state at the time of the journal."""
    return {name: snapshot[name] for name in ("company", "head", "entries", "declarations")}


class Witness:
    # The independent mount is authoritative and must never be rolled back.
    # A previous seal cannot survive reopening, even with no new events.
    def __init__(self, directory, ledger, company, key):
        self.path = directory / (company + ".head")
        self.trace = directory / (company + ".gaps")
        self.ledger = ledger
        self.company = company
        self.key = key

    def save(self, path, label, value):
        with publish(path) as out:
            encrypt(self.key, label + "/" + self.company, io.BytesIO(encode(value)), out)

    def load(self, path, label):
        with path.open("rb") as source:
            buf = io.BytesIO()
            decrypt(self.key, label + "/" + self.company, source, buf)
        return json.loads(buf.getvalue()), digest(buf.getvalue())

    def journals(self):
        found = {}
        for path in self.ledger.iterdir():
            if match := re.fullmatch(r"(\d{12})-[0-9a-f]{64}", path.name):
                found[int(match[1])] = path
        return found

    def blank(self):
        """The first journal holds no decision: an installation that stopped may leave it alone."""
        return not self.path.exists() and set(self.journals()) <= {1}

    def read(self, sealed=False, newest=False):
        """`newest` follows authentic journals past the head: for the live source,
        which repairs an old head, and for a lost source with --accept-gap."""
        require(self.path.is_file(), "missing independent rights head")
        try:
            state, _ = self.load(self.path, "head")
        except Exception:
            raise Closed("invalid independent rights head") from None
        journals = self.journals()
        later = [serial for serial in journals if serial > state["serial"]]
        if sealed:
            require(state["sealed"], "rights head unsealed, final source sync required, "
                                     "or --accept-gap when the source is lost")
            require(not later, "a newer rights journal exists, so this rights head is old. "
                               "Find the newest head, or use --accept-gap when the source is lost")
        path = journals.get(state["serial"])
        if newest and later:
            path = journals[max(later)]
        require(path, "missing rights ledger")
        try:
            record, blob = self.load(path, "journal")
        except Exception:
            raise Closed("altered or unreadable rights ledger") from None
        if newest and later:
            state.update(sealed=False, blob=blob, **{k: record[k] for k in ("serial", "at", "owner")})
            state["head"] = record["snapshot"]["head"]
        require(blob == state["blob"] and path.name == f"{record['serial']:012}-{blob}",
                "stale or changed rights ledger")
        snapshot = record["snapshot"]
        require(snapshot["company"] == self.company and
                snapshot["head"] == state["head"] == len(snapshot["entries"]),
                "wrong company or stale rights head")
        return state, snapshot

    def certify(self, owner, snapshot, initial=False, sealed=True, takeover=False):
        require(snapshot["company"] == self.company, "company mismatch")
        ids = {row["id"] for row in snapshot["declarations"]}
        require(all(e["operation"] != 7 or e["subject"] in ids for e in snapshot["entries"]),
                "missing purpose declaration")
        journals = self.journals()
        if initial:
            require(self.blank() and not snapshot["entries"],
                    "existing rights history")
        else:
            state, prior = self.read(newest=True)
            require(state["owner"] == owner or takeover, "only the live source may certify rights")
            require(snapshot["entries"][:state["head"]] == prior["entries"] and
                    all(d in snapshot["declarations"] for d in prior["declarations"]),
                    "rights prefix changed")
        # Past every journal, so a head from before this moment is known as old.
        serial, at = max(journals, default=0) + 1, int(time.time())
        record = dict(serial=serial, at=at, owner=owner, snapshot=snapshot)
        blob = digest(encode(record))
        self.save(self.ledger / f"{serial:012}-{blob}", "journal", record)
        # A previous operator can still write this witness, but cannot carry
        # the file archive epoch across an opening without the publication hook.
        epoch = secrets.token_hex(16) if initial else state.get("file_epoch", state["generation"])
        self.save(self.path, "head", dict(file_epoch=epoch, owner=owner, head=snapshot["head"], blob=blob, at=at,
                                          serial=serial, sealed=sealed,
                                          generation=secrets.token_hex(16)))
        for old in sorted(journals)[:-2]:
            journals[old].unlink()

    def gaps(self):
        return self.load(self.trace, "gaps")[0] if self.trace.exists() else []

    def record_gap(self, gap):
        self.save(self.trace, "gaps", [*self.gaps(), gap])
