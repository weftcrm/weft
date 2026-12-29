# SPDX-License-Identifier: AGPL-3.0-only
"""Isolated restic rehearsal. Only the PostgreSQL inventory and catalog are fixtures."""
import errno
import json
import os
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from file_archive import Archive, inventory, mounted, oldest
from server import OBJECTS
from storage import Closed, digest

OWNER = "123456789"


def catalog(start):
    return json.dumps([dict(db=[{"id": 1, "system-id": int(OWNER)}], backup=[
        dict(type="full", database=dict(id=1), archive=dict(start="000000010000000000000001"),
             lsn=dict(start=lsn)) for lsn in ("1/10", start)])])


class Files(unittest.TestCase):
    def test_deferred_first_inventory(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source, hold, repo, key, stage = [root / n for n in ("company", "hold", "remote", "key", "stage")]
            for path in (source, hold, repo):
                path.mkdir()
            key.write_text(secrets.token_hex(32))
            archive = Archive(repo, key)
            archive.prepare()
            self.assertTrue((repo / "restic/config").is_file())
            self.assertFalse((repo / "coverage").exists())
            with self.assertRaisesRegex(Closed, "empty file archive"):
                archive.prepare()
            first = archive.advance(stage, source, hold, lambda: ("0/2", "utc", {}), OWNER, prepared=True)
            self.assertEqual(first["first"], "0/2")
            self.assertTrue(first["snapshot"])
            shutil.rmtree(stage)
            # The operator stopped after committing but before clearing pending.
            second = archive.advance(stage, source, hold, lambda: ("0/3", "utc", {}), OWNER, prepared=True)
            self.assertEqual((second["first"], second["through"]), ("0/2", "0/3"))

    def test_erasure_during_scan_and_missing_live_name(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source, hold, repo, key, stage = [root / n for n in ("company", "hold", "remote", "key", "stage")]
            for path in (source, hold, repo):
                path.mkdir()
            key.write_text(secrets.token_hex(32))
            archive = Archive(repo, key)
            old, new, lost = [digest(b) for b in (b"old", b"new", b"lost")]
            (source / old).write_bytes(b"old")
            archive.advance(stage, source, hold, lambda: ("0/1", "utc", {old: (3, True)}), OWNER, True)
            shutil.rmtree(stage)
            (source / new).write_bytes(b"new")
            os.link(source / new, hold / (new + "." + str(uuid4())))

            def read():
                if (source / old).exists():
                    # The erasure commits and both names go just after the fence.
                    (source / old).unlink()
                    (source / new).unlink()
                    return "0/2", "utc", {old: (3, True), new: (3, True)}
                return "0/3", "later", {}

            result = archive.advance(stage, source, hold, read, OWNER)
            self.assertEqual((result["through"], result["missing_live"]), ("0/2", 0))
            self.assertEqual((stage / old).read_bytes(), b"old")
            self.assertEqual((stage / new).read_bytes(), b"new")
            self.assertFalse(any(hold.iterdir()))
            shutil.rmtree(stage)

            link = hold / (lost + "." + str(uuid4()))
            link.write_bytes(b"xxxx")

            def existing():
                return "0/4", "utc", {lost: (4, True)}

            with self.assertRaisesRegex(Closed, "mismatch"):
                archive.advance(stage, source, hold, existing, OWNER)
            self.assertEqual(archive.load()["through"], "0/2")
            shutil.rmtree(stage)
            link.write_bytes(b"lost")
            result = archive.advance(stage, source, hold, existing, OWNER)
            self.assertEqual(result["missing_live"], 1)
            self.assertEqual((stage / lost).read_bytes(), b"lost")
            self.assertEqual(link.read_bytes(), b"lost")
            self.assertFalse((source / lost).exists())

    def test_inventory(self):
        name = digest(b"example")
        data = f"company\n0/AAAA|utc\n{name}|7|t"
        self.assertEqual(inventory(lambda _: data + "\ncomplete", OBJECTS, "company"),
                         ("0/AAAA", "utc", {name: (7, True)}))
        with self.assertRaises(Closed):
            inventory(lambda _: data + f"\n{name}|8|f\ncomplete", OBJECTS, "company")
        with self.assertRaises(Closed):
            inventory(lambda _: data, OBJECTS, "company")
        self.assertEqual(oldest(catalog("0/FFFFFFFF"), OWNER), "0/FFFFFFFF")
        with self.assertRaises(Closed):
            oldest(catalog("0/FFFFFFFF"), "other")

    def test_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self.exercise(root)

    def exercise(self, root):
        src, hold, repo, key, stage = [root / n for n in ("company", "hold", "remote", "key", "stage")]
        for path in (src, hold, repo):
            path.mkdir()
        with self.assertRaisesRegex(Closed, "mount"), mounted(repo, (src,)):
            self.fail("accepted an ordinary host directory")
        key.write_text(secrets.token_hex(32) + "\n")
        fd = os.open(repo, os.O_DIRECTORY)
        self.addCleanup(os.close, fd)
        with patch("shutil.which", return_value=str(key)), self.assertRaisesRegex(Closed, "unexpected restic"):
            Archive(repo, key)
        archive = Archive(Path(f"/proc/self/fd/{fd}"), key, fd)
        coverage = repo / "coverage"
        rows = {}

        def run(lsn, initial=False):
            if stage.exists():
                shutil.rmtree(stage)
            begin = time.monotonic()
            result = archive.advance(stage, src, hold, lambda: (lsn, "utc", rows), OWNER, initial)
            print(f"{result['objects']} objects, {result['new_blobs']} new blobs, "
                  f"{time.monotonic() - begin:.2f} seconds", flush=True)
            return result

        def publish(data):
            name = digest(data)
            (src / name).write_bytes(data)
            rows[name] = (len(data), True)
            return name

        small = b"%PDF-1.4 invented violet marker"
        large = secrets.token_bytes(8 * 1024 * 1024)
        one, two = publish(small), publish(large)
        for i in range(int(os.getenv("WEFT_FILE_BENCH", "10"))):
            publish(f"invented marker {i}".encode())
        rows[digest(b"unfinished")] = (10, False)
        first = run("0/1", True)
        again = run("0/2")
        self.assertEqual(first["snapshot"], again["snapshot"])
        self.assertEqual(again["new_blobs"], 0)
        head = coverage.read_bytes()
        for path in repo.rglob("*"):
            if path.is_file():
                data = path.read_bytes()
                for secret in (small, large[:64], key.read_bytes().strip(), one.encode()):
                    self.assertNotIn(secret, data)

        for bad in (b"x" * len(small), None):
            if bad is None:
                (src / one).unlink()
            else:
                (src / one).write_bytes(bad)
            with self.assertRaisesRegex(Closed, "recover from a verified"):
                run("0/3")
            self.assertEqual(coverage.read_bytes(), head)
            self.assertEqual((stage / one).read_bytes(), small)
        (src / one).write_bytes(small)

        # Live and already gone between inventories.
        transient = b"invented short lived marker"
        handoff = hold / (digest(transient) + "." + str(uuid4()))
        handoff.write_bytes(transient)
        new = publish(b"another marker")
        original = (src / new).read_bytes()
        for bad in [original[:-1], b"!" * len(original), None]:
            if bad is None:
                (src / new).unlink()
            else:
                (src / new).write_bytes(bad)
            with self.assertRaises(Closed):
                run("0/3")
            self.assertEqual(coverage.read_bytes(), head)
        (src / new).write_bytes(original)

        # Kill after a real upload and readback, just before publication.
        pid = os.fork()
        if not pid:
            try:
                archive.commit = lambda _: os.kill(os.getpid(), signal.SIGKILL)
                run("0/3")
            finally:
                os._exit(1)
        self.assertEqual(os.waitpid(pid, 0)[1], signal.SIGKILL)
        self.assertEqual(coverage.read_bytes(), head)
        self.assertTrue(handoff.exists())
        with patch("os.fsync", side_effect=OSError(errno.ENOSPC, "disk full")), self.assertRaises(OSError):
            run("0/3")
        self.assertEqual(coverage.read_bytes(), head)
        self.assertTrue(handoff.exists())
        result = run("0/3")
        self.assertEqual(result["new_blobs"], 0)  # reused the interrupted upload
        self.assertFalse(handoff.exists())
        del rows[one]
        (src / one).unlink()
        run("0/5")
        shutil.rmtree(stage)
        shutil.rmtree(src)
        shutil.rmtree(hold)
        archive.expire(stage, OWNER, catalog("0/2"))
        self.assertEqual((stage / one).read_bytes(), small)
        self.assertEqual((stage / digest(transient)).read_bytes(), transient)
        shutil.rmtree(stage)
        # A later full cannot release anything until the *oldest* passes it.
        archive.expire(stage, OWNER, catalog("0/4"))
        self.assertFalse((stage / digest(transient)).exists())
        self.assertEqual((stage / one).read_bytes(), small)
        self.assertEqual(len(json.loads(archive.restic("snapshots", "--json"))), 1)
        shutil.rmtree(stage)
        command = [sys.executable, "-B", Path(__file__).with_name("file_archive.py"), repo, key, stage]
        restored = subprocess.run(command, capture_output=True, check=True)
        self.assertEqual(json.loads(restored.stdout)["first"], "0/4")
        self.assertEqual((stage / two).read_bytes(), large)

        head = coverage.read_bytes()
        pack = max((repo / "restic/data").glob("*/*"), key=lambda p: p.stat().st_size)
        pack.chmod(0o600)
        with pack.open("r+b") as out:
            first = out.read(1)
            out.seek(0)
            out.write(bytes([first[0] ^ 1]))
        with self.assertRaises(Closed):
            run("0/6")
        self.assertEqual(coverage.read_bytes(), head)
        coverage.write_bytes(head[:-1])
        with self.assertRaises(Closed):
            archive.load()
        coverage.write_bytes(head)
        key.write_text(secrets.token_hex(32))
        failed = subprocess.run(command, capture_output=True)
        self.assertTrue(failed.returncode)
        self.assertFalse(failed.stdout)
        self.assertNotIn(key.read_bytes(), failed.stderr)


if __name__ == "__main__":
    unittest.main()
