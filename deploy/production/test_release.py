# SPDX-License-Identifier: AGPL-3.0-only
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ed25519, rsa
import rehearse_release as builder
from storage import Closed, encode
from verify_release import DOCKERFILE, LIFETIME, verify

FIRST, SECOND = "a" * 40, "b" * 40
NOW = 1900000000


def public(key):
    return key.public_key().public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo)


def fixture(bundle, version, commit):
    (bundle / "image.tar").write_bytes(commit.encode())
    args = {"build-arg:WEFT_VERSION": commit, "label:org.opencontainers.image.revision": commit,
            "label:org.opencontainers.image.version": version}
    return dict(config="sha256:" + "1" * 64, buildkit=dict(invocation=dict(
        configSource=dict(entryPoint=DOCKERFILE), parameters=dict(args=args))))


class Releases(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.image = rsa.generate_private_key(public_exponent=65537, key_size=3072)

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.enterContext(patch("time.time", return_value=NOW))
        self.root = Path(tmp.name)
        self.trust = self.root / "trust"
        self.trust.mkdir(mode=0o700)
        self.checkpoint = self.trust / "checkpoint.json"
        self.index = ed25519.Ed25519PrivateKey.generate()
        (self.trust / "index.pub").write_bytes(public(self.index))
        (self.trust / "image.pub").write_bytes(public(self.image))
        self.old = self.root / "old"
        self.bundle = self.root / "new"
        self.first = self.release(self.old, "0.0.9", FIRST, None)
        self.checkpoint.write_bytes(encode(self.first))
        self.second = self.release(self.bundle, "0.0.10", SECOND, self.first)

    def release(self, bundle, version, commit, previous):
        bundle.mkdir()
        metadata = fixture(bundle, version, commit)
        entry = builder.sign_image(bundle, version, commit, metadata, b"Changes", self.image)
        return builder.issue(bundle, self.index, previous, entry)

    def refused(self, error=Closed, bundle=None, sha=SECOND):
        before = self.checkpoint.read_bytes()
        with self.assertRaises(error):
            verify(self.trust, bundle or self.bundle, sha)
        self.assertEqual(self.checkpoint.read_bytes(), before)

    def signed(self, **fields):
        raw = encode({**self.second, **fields})
        (self.bundle / "index.json").write_bytes(raw)
        (self.bundle / "index.json.sig").write_bytes(self.index.sign(raw))

    def test_install_update_retry_replay(self):
        verify(self.trust, self.old, FIRST)
        self.refused(sha=FIRST)
        for _ in range(2):
            self.assertEqual(verify(self.trust, self.bundle, SECOND)["version"], "0.0.10")
        self.refused(bundle=self.old, sha=FIRST)
        self.signed(serial=3, releases=self.first["releases"])
        self.refused(sha=FIRST)
        self.signed(expires=NOW + 1)
        self.refused()
        self.checkpoint.unlink()
        with self.assertRaisesRegex(Closed, "checkpoint"):
            verify(self.trust, self.old, FIRST)

    def test_wrong_identity_or_missing_signature(self):
        for name in ("image.tar.sig", "index.json.sig", "SHA256SUMS.sig"):
            path = self.bundle / name
            original = path.read_bytes()
            path.unlink()
            self.refused()
            path.write_bytes(original)
        (self.trust / "index.pub").write_bytes(public(ed25519.Ed25519PrivateKey.generate()))
        self.refused(InvalidSignature)
        (self.trust / "index.pub").write_bytes(public(self.index))
        (self.trust / "image.pub").write_bytes(public(rsa.generate_private_key(65537, 3072)))
        self.refused(InvalidSignature)

    def test_tampering(self):
        for path in self.bundle.iterdir():
            with self.subTest(path.name):
                original = path.read_bytes()
                path.write_bytes(bytes([original[0] ^ 1]) + original[1:])
                self.refused((Closed, InvalidSignature))
                path.write_bytes(original)
        for name in ("image.tar", "image.tar.sig"):
            (self.bundle / name).write_bytes((self.old / name).read_bytes())
        self.refused()

    def test_even_a_signed_rewrite_is_refused(self):
        first, second = self.second["releases"]
        for history in ([second], [second, first], [first, dict(second, version=first["version"])],
                        [dict(first, image="0" * 64), second], [dict(first, checksums="0" * 64), second],
                        [first, second, dict(first, version="0.0.11", commit="c" * 40)]):
            self.signed(serial=3, releases=history)
            self.refused(sha=history[-1]["commit"])
        self.signed(releases=[first, dict(second, version="0.0.11")])
        self.refused()

    def test_expiry_future_and_rotation(self):
        self.signed(issued=NOW + 1)
        self.refused()
        self.signed(expires=NOW + LIFETIME + 1)
        self.refused()
        self.signed()
        with patch("time.time", return_value=NOW + LIFETIME):
            self.refused()
            replacement = ed25519.Ed25519PrivateKey.generate()
            builder.issue(self.bundle, replacement, self.second)
            self.refused(InvalidSignature)
            (self.trust / "index.pub").write_bytes(public(replacement))
            verify(self.trust, self.bundle, SECOND)
            builder.issue(self.bundle, self.index, self.second)
            self.refused(InvalidSignature)

    def test_builder(self):
        with patch.dict(os.environ, GITHUB_ACTIONS="true"), self.assertRaises(Closed):
            builder.rehearse(self.root / "trial", [("0.0.9", FIRST)])
        for releases in [[("0.0.1", "f" * 40)], [("0.0.1", SECOND), ("0.0.2", FIRST)],
                         [("0.0.1", FIRST), ("0.0.1", SECOND)]]:
            with patch.object(builder, "git", side_effect=[SECOND, FIRST + "\n" + SECOND]), self.assertRaises(Closed):
                builder.plan(releases)
        out = self.root / "trial"
        with patch.dict(os.environ, clear=True), patch.object(builder, "build", fixture), \
                patch.object(builder, "git", side_effect=[SECOND, FIRST + "\n" + SECOND, "First", "Second"]):
            builder.rehearse(out, [("0.0.9", FIRST), ("0.0.10", SECOND)])
        verify(out / "trust", out / "0.0.10", SECOND)
        with self.assertRaises(Closed):
            verify(out / "trust", out / "0.0.9", FIRST)


if __name__ == "__main__":
    unittest.main()
