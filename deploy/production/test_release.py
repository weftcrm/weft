# SPDX-License-Identifier: AGPL-3.0-only
import io
import os
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ed25519, rsa
import rehearse_release as builder
from storage import Closed, digest, encode
from verify_release import DOCKERFILE, LIFETIME, source_archive, verify

NOW = 1900000000


def public(key):
    return key.public_key().public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo)


class Releases(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.image = rsa.generate_private_key(public_exponent=65537, key_size=3072)
        tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        cls.checkout = Path(tmp.name)

        def git(*args):
            return subprocess.check_output(["git", "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
                                            *args], cwd=cls.checkout, env=dict(PATH=os.defpath, HOME=tmp.name))

        def commit(text):
            (cls.checkout / "file").write_text(text)
            git("add", "file")
            git("commit", "-qm", text)
            return git("rev-parse", "HEAD").decode().strip()

        git("init", "--quiet", "--template=")
        cls.base, cls.tip = commit("first"), commit("second")
        cls.contexts = {sha: digest(git("archive", sha)) for sha in (cls.base, cls.tip)}
        info = cls.checkout / ".git/info"
        info.mkdir(exist_ok=True)
        (info / "attributes").write_text("file export-ignore\n")

    def fixture(self, bundle, version, commit):
        labels = {"org.opencontainers.image.revision": commit, "org.opencontainers.image.version": version}
        config = encode(dict(architecture="amd64", os="linux", config=dict(Labels=labels, Env=["WEFT_VERSION=" + commit])))
        path = "blobs/sha256/" + digest(config)
        with tarfile.open(bundle / "image.tar", "w") as tar:
            for name, data in [(path, config), ("manifest.json", encode([dict(Config=path)]))]:
                item = tarfile.TarInfo(name)
                item.size = len(data)
                tar.addfile(item, io.BytesIO(data))
        args = {"build-arg:WEFT_VERSION": commit, **{"label:" + k: v for k, v in labels.items()}}
        material = dict(uri="fixture", digest=dict(sha256=self.contexts[commit]))
        invocation = dict(configSource=dict(material, entryPoint=DOCKERFILE), parameters=dict(args=args))
        return dict(configDigest="sha256:" + digest(config), buildkit=dict(materials=[material], invocation=invocation))

    def verify(self, trust, bundle, commit):
        return verify(trust, bundle, commit, self.checkout)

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
        self.first = self.release(self.old, "0.0.9", self.base, None)
        self.checkpoint.write_bytes(encode(self.first))
        self.second = self.release(self.bundle, "0.0.10", self.tip, self.first)

    def release(self, bundle, version, commit, previous):
        bundle.mkdir()
        metadata = self.fixture(bundle, version, commit)
        entry = builder.sign_image(bundle, version, commit, metadata, b"Changes", self.image)
        return builder.issue(bundle, self.index, previous, entry)

    def refused(self, error=Closed, bundle=None, sha=None):
        before = self.checkpoint.read_bytes()
        with self.assertRaises(error):
            self.verify(self.trust, bundle or self.bundle, sha or self.tip)
        self.assertEqual(self.checkpoint.read_bytes(), before)

    def signed(self, **fields):
        raw = encode({**self.second, **fields})
        (self.bundle / "index.json").write_bytes(raw)
        (self.bundle / "index.json.sig").write_bytes(self.index.sign(raw))

    def test_local_export_ignore_cannot_change_context(self):
        filtered = subprocess.check_output(["git", "archive", self.tip], cwd=self.checkout)
        self.assertNotEqual(digest(filtered), self.contexts[self.tip])
        with source_archive(self.checkout, self.tip) as archive:
            self.assertEqual(digest(archive.read_bytes()), self.contexts[self.tip])

    def reject_signed_build(self, metadata, reason):
        entry = builder.sign_image(self.bundle, "0.0.10", self.tip, metadata, b"Changes", self.image)
        builder.issue(self.bundle, self.index, self.first, entry)
        with self.assertRaisesRegex(Closed, reason):
            self.verify(self.trust, self.bundle, self.tip)
        self.assertEqual(self.checkpoint.read_bytes(), encode(self.first))

    def test_signed_wrong_context(self):
        metadata = self.fixture(self.bundle, "0.0.10", self.tip)
        metadata["buildkit"]["invocation"]["configSource"]["digest"]["sha256"] = "0" * 64
        self.reject_signed_build(metadata, "build context")

    def test_signed_wrong_config(self):
        metadata = self.fixture(self.bundle, "0.0.10", self.tip)
        metadata["configDigest"] = "sha256:" + "0" * 64
        self.reject_signed_build(metadata, "configuration digest")

    def test_signed_extra_argument(self):
        metadata = self.fixture(self.bundle, "0.0.10", self.tip)
        metadata["buildkit"]["invocation"]["parameters"]["args"]["build-arg:EXTRA"] = "unexpected"
        self.reject_signed_build(metadata, "build inputs")

    def test_builder_checks_actual_context(self):
        run = subprocess.run

        def fake_build(command, **kwargs):
            if command[0] != "docker":
                return run(command, **kwargs)
            self.assertEqual(digest(kwargs["stdin"].read()), self.contexts[self.tip])
            metadata = self.fixture(self.bundle, "0.0.10", self.tip)
            metadata["buildkit"]["invocation"]["configSource"]["digest"]["sha256"] = "0" * 64
            (self.bundle / "metadata.json").write_bytes(encode({"buildx.build.provenance": metadata["buildkit"]}))

        with patch.object(builder, "ROOT", self.checkout), patch.object(subprocess, "run", fake_build), \
                self.assertRaisesRegex(Closed, "build context"):
            builder.build(self.bundle, "0.0.10", self.tip)

    def test_initial_check_update_retry_replay(self):
        self.verify(self.trust, self.old, self.base)
        self.refused(sha=self.base)
        for _ in range(2):
            self.assertEqual(self.verify(self.trust, self.bundle, self.tip)["version"], "0.0.10")
        self.refused(bundle=self.old, sha=self.base)
        self.signed(serial=3, releases=self.first["releases"])
        self.refused(sha=self.base)
        self.signed(expires=NOW + 1)
        self.refused()
        self.checkpoint.unlink()
        with self.assertRaisesRegex(Closed, "checkpoint"):
            self.verify(self.trust, self.old, self.base)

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
            self.verify(self.trust, self.bundle, self.tip)
            builder.issue(self.bundle, self.index, self.second)
            self.refused(InvalidSignature)

    def test_builder(self):
        with patch.dict(os.environ, GITHUB_ACTIONS="true"), self.assertRaises(Closed):
            builder.rehearse(self.root / "trial", [("0.0.9", self.base)])
        for releases in [[("0.0.1", "f" * 40)], [("0.0.1", self.tip), ("0.0.2", self.base)],
                         [("0.0.1", self.base), ("0.0.1", self.tip)]]:
            with patch.object(builder, "git", side_effect=[self.tip, self.base + "\n" + self.tip]), self.assertRaises(Closed):
                builder.plan(releases)
        self.enterContext(patch.object(builder, "ROOT", self.checkout))
        out = self.root / "trial"
        with patch.dict(os.environ, clear=True), patch.object(builder, "build", self.fixture), \
                patch.object(builder, "git", side_effect=[self.tip, self.base + "\n" + self.tip, "First", "Second"]):
            builder.rehearse(out, [("0.0.9", self.base), ("0.0.10", self.tip)])
        self.verify(out / "trust", out / "0.0.10", self.tip)
        with self.assertRaises(Closed):
            self.verify(out / "trust", out / "0.0.9", self.base)


if __name__ == "__main__":
    unittest.main()
