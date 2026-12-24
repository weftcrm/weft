# SPDX-License-Identifier: AGPL-3.0-only
import io
import secrets
import tempfile
import unittest
from pathlib import Path

import storage
from storage import Closed, Witness, decrypt, encrypt


class Guards(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.key = secrets.token_bytes(32)
        self.replica = Witness(self.root, self.root, "sample", self.key)
        self.empty = dict(company="sample", entries=[], declarations=[], head=0, state={})
        self.live = dict(self.empty, entries=[dict(operation=1, subject="example")], head=1)
        self.replica.certify("source", self.empty, initial=True)
        self.old = self.journal()
        self.old_head = self.replica.path.read_bytes()
        self.replica.certify("source", self.live)
        self.path = self.journal()

    def assertRaisesRegex(self, error, reason, *args, **options):
        """A refusal that does not come says which one was expected."""
        if not args:
            options["msg"] = "expected: " + reason
        return super().assertRaisesRegex(error, reason, *args, **options)

    def journal(self):
        return max(self.replica.journals().items())[1]

    def refused(self, reason, **options):
        with self.assertRaisesRegex(Closed, reason):
            self.replica.read(**options)

    def test_missing(self):
        self.path.unlink()
        self.old.unlink()
        self.refused("missing rights ledger", sealed=True)

    def test_head(self):
        self.replica.path.unlink()
        self.refused("missing independent", sealed=True)
        self.refused("missing independent", newest=True)

    def test_foreign(self):
        # A lost source still needs its own, unaltered witness.
        for key, company in [(secrets.token_bytes(32), "sample"), (self.key, "other")]:
            place = self.root / key.hex()
            place.mkdir()
            other = Witness(place, place, company, key)
            other.certify("source", dict(self.empty, company=company), initial=True)
            self.replica.path.write_bytes(other.path.read_bytes())
            self.refused("invalid independent", newest=True)

    def test_old(self):
        # Also reject an authentic, equally long but different history.
        name = self.path.name
        other = Witness(self.root / "other", self.root / "other", "sample", self.key)
        other.ledger.mkdir()
        other.certify("source", self.empty, initial=True)
        other.certify("source", dict(self.live, entries=[dict(operation=1, subject="other")]))
        self.path.write_bytes(max(other.journals().items())[1].read_bytes())
        self.refused("stale", sealed=True)
        (self.root / name).write_bytes(self.old.read_bytes())
        self.refused("stale", sealed=True)

    def test_rolled_back(self):
        self.replica.path.write_bytes(self.old_head)
        self.refused("newer rights journal", sealed=True)
        # The live source repairs it, and a lost source uses the newest journal.
        state, snapshot = self.replica.read(newest=True)
        self.assertEqual((state["head"], state["sealed"], snapshot), (1, False, self.live))
        with self.assertRaisesRegex(Closed, "prefix"):
            self.replica.certify("source", self.empty)
        self.replica.certify("source", self.live)
        self.assertEqual(self.replica.read(sealed=True)[1], self.live)

    def test_changed(self):
        raw = bytearray(self.path.read_bytes())
        raw[-1] ^= 1
        self.path.write_bytes(raw)
        self.refused("altered", sealed=True)

    def test_length(self):
        state = self.replica.load(self.replica.path, "head")[0]
        self.replica.save(self.replica.path, "head", dict(state, head=2))
        self.refused("stale rights head", sealed=True)

    def test_fence(self):
        self.replica.certify("source", self.live, sealed=False)
        self.refused("unsealed", sealed=True)

    def test_binding(self):
        with self.assertRaisesRegex(Closed, "live source"):
            self.replica.certify("copy", self.live)
        with self.assertRaisesRegex(Closed, "prefix"):
            self.replica.certify("source", self.empty)
        with self.assertRaisesRegex(Closed, "company"):
            self.replica.certify("source", dict(self.live, company="other"))
        with self.assertRaisesRegex(Closed, "declaration"):
            self.replica.certify("source", dict(self.live, entries=[dict(operation=7, subject="x")]))

    def test_declarations(self):
        declared = dict(self.live, declarations=[dict(id="x", body={})])
        self.replica.certify("source", declared)
        with self.assertRaisesRegex(Closed, "prefix"):
            self.replica.certify("source", self.live)

    def test_history(self):
        self.replica.path.unlink()
        with self.assertRaisesRegex(Closed, "existing rights history"):
            self.replica.certify("source", self.empty, initial=True)

    def test_stopped_first_write(self):
        """The first journal alone holds no decision, so the same installation may start again."""
        self.replica.path.unlink()
        self.path.unlink()
        self.assertTrue(self.replica.blank())
        self.replica.certify("other", self.empty, initial=True)
        self.assertEqual(self.replica.read(sealed=True)[0]["owner"], "other")
        self.assertFalse(self.replica.blank())

    def test_retained_journals(self):
        for _ in range(4):
            self.replica.certify("source", self.live)
        self.assertEqual(sorted(self.replica.journals()), [4, 5, 6])

    def archive(self, label="one", size=3):
        raw = io.BytesIO()
        clear = b"".join(bytes([65 + i]) * storage.CHUNK for i in range(size))[:-7]
        encrypt(self.key, label, io.BytesIO(clear), raw)
        data = raw.getvalue()
        step = storage.CHUNK + 28
        return clear, data[:16], [data[i:i + step] for i in range(16, len(data), step)]

    def opens(self, *parts, label="one"):
        out = io.BytesIO()
        try:
            decrypt(self.key, label, io.BytesIO(b"".join(parts)), out)
        except Closed:
            return None
        return out.getvalue()

    def test_archive(self):
        clear, mark, chunks = self.archive()
        self.assertNotIn(b"A" * 32, b"".join(chunks))
        self.assertEqual(self.opens(mark, *chunks), clear)
        self.assertIsNone(self.opens(mark, *chunks, label="two"), "another name")

    def test_chunk_order(self):
        _, mark, (a, b, c) = self.archive()
        for parts in [(a, c), (a, a, b, c), (b, a, c)]:
            self.assertIsNone(self.opens(mark, *parts))

    def test_chunk_end(self):
        _, mark, (a, b, c) = self.archive()
        for parts in [(a, b), (a, b, c[:-1]), (a, b, c, c), (a, b, c, b"x"), ()]:
            self.assertIsNone(self.opens(mark, *parts))

    def test_chunk_archive(self):
        _, mark, (a, b, c) = self.archive()
        _, other, (_, foreign, _) = self.archive()
        self.assertIsNone(self.opens(mark, a, foreign, c))
        self.assertIsNone(self.opens(other, a, b, c))


if __name__ == "__main__":
    unittest.main()
