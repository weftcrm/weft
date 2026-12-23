# SPDX-License-Identifier: AGPL-3.0-only
import io
import secrets
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from cryptography.exceptions import InvalidTag
import server
from storage import Closed, Witness, decrypt, encrypt


class Guards(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.key = secrets.token_bytes(32)
        self.replica = Witness(self.root, self.root, "sample", self.key)
        self.empty = dict(company="sample", entries=[], declarations=[], head=0)
        self.replica.certify("source", self.empty, initial=True)
        self.old = self.root / self.replica.read()[0]["blob"]
        self.live = dict(self.empty, entries=[dict(operation=1, subject="example")], head=1)
        self.replica.certify("source", self.live)
        self.path = self.root / self.replica.read()[0]["blob"]

    def test_missing(self):
        self.path.unlink()
        with self.assertRaisesRegex(Closed, "missing rights ledger"):
            self.replica.read(True)

    def test_head(self):
        self.replica.path.unlink()
        with self.assertRaisesRegex(Closed, "missing independent"):
            self.replica.read(True)

    def test_old(self):
        # Also reject an authentic, equally long but different history.
        other = Witness(self.root / "other", self.root, "sample", self.key)
        other.path.parent.mkdir()
        other.certify("source", self.empty, initial=True)
        other.certify("source", dict(self.live, entries=[dict(operation=1, subject="other")]))
        self.path.write_bytes((self.root / other.read()[0]["blob"]).read_bytes())
        with self.assertRaisesRegex(Closed, "stale"):
            self.replica.read(True)
        self.path.write_bytes(self.old.read_bytes())
        with self.assertRaisesRegex(Closed, "stale"):
            self.replica.read(True)

    def test_changed(self):
        raw = bytearray(self.path.read_bytes())
        raw[-1] ^= 1
        self.path.write_bytes(raw)
        with self.assertRaisesRegex(Closed, "altered"):
            self.replica.read(True)

    def test_fence(self):
        self.replica.certify("source", self.live, sealed=False)
        with self.assertRaisesRegex(Closed, "unsealed"):
            self.replica.read(True)

    def test_binding(self):
        with self.assertRaisesRegex(Closed, "live source"):
            self.replica.certify("copy", self.live)
        with self.assertRaisesRegex(Closed, "prefix"):
            self.replica.certify("source", self.empty)
        with self.assertRaisesRegex(Closed, "company"):
            self.replica.certify("source", dict(self.live, company="other"))
        with self.assertRaisesRegex(Closed, "declaration"):
            self.replica.certify("source", dict(self.live, entries=[dict(operation=7, subject="x")]))

    def test_archive(self):
        raw = io.BytesIO()
        encrypt(self.key, "one", io.BytesIO(b"private bytes"), raw)
        self.assertNotIn(b"private bytes", raw.getvalue())
        for label, data in [("two", raw.getvalue()), ("one", raw.getvalue()[:-1])]:
            with self.assertRaises(InvalidTag):
                decrypt(self.key, label, io.BytesIO(data), io.BytesIO())

    def test_files(self):
        for size, name in [(3, "bad"), (4, server.digest(b"abc"))]:
            with self.assertRaisesRegex(Closed, "disagree"):
                server.checked(b"abc", name, size)

    def test_failed_replay(self):
        with patch.multiple(server, create=True, witness=self.replica, home=self.root,
                            owner="target", release="release", company="sample"):
            server.ready(self.replica.read()[0])
            with patch.object(server, "offline"), patch.object(server, "core"), \
                    patch.object(server, "snapshot", return_value=self.empty), \
                    patch.object(server, "sql", return_value="1"), patch.object(server, "dc") as compose, patch.object(server, "login") as login:
                with self.assertRaisesRegex(Closed, "incomplete"):
                    server.start()
                compose.assert_not_called()
                login.assert_not_called()
            self.replica.certify("source", self.live)
            with patch.object(server, "offline", side_effect=AssertionError("unexpected offline")), self.assertRaisesRegex(Closed, "stale recovery"):
                server.start()


if __name__ == "__main__":
    unittest.main()
