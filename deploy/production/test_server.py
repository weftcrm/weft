# SPDX-License-Identifier: AGPL-3.0-only
"""The operator against a fake Docker host. restore-test.sh runs the real one."""
import contextlib
import fcntl
import io
import json
import os
import secrets
import subprocess
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import server
from storage import CHUNK, LEFTOVER, Closed, Sealer, Witness

COMPANY = "11111111-1111-4111-8111-111111111111"
RELEASE = "a" * 40
SECRET = b"PGDMP of every person"
DONE, HALF = server.digest(b"done"), server.digest(b"half")
SETTINGS = {**{name: "ab" * 32 for name in server.KEYS}, "WEFT_COMPANY_ID": COMPANY,
            "WEFT_VAPID_PUBLIC_KEY": "B" + "a" * 86, "WEFT_VAPID_PRIVATE_KEY": "a" * 43,
            "WEFT_SITE_ADDRESS": "weft.example.org", "WEFT_EDGE_TLS": "admin@example.org",
            "WEFT_POSTGRES_IMAGE": "postgres:19"}


class Machine(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.home, self.backups, self.heads, self.docker = [
            self.root / name for name in ("home", "backups", "heads", "docker")]
        self.folder = self.docker / COMPANY
        for path in (self.home, self.backups, self.heads, self.folder):
            path.mkdir(parents=True)
        (self.home / "weft.env").write_text("".join(f"{k}={v}\n" for k, v in SETTINGS.items()))
        self.key = secrets.token_bytes(32)
        (self.home / "backup.key").write_bytes(self.key)
        (self.home / "release").write_text(RELEASE)
        (self.backups / "rights").mkdir()
        self.witness = Witness(self.heads, self.backups / "rights", COMPANY, self.key)
        self.ledger = dict(company=COMPANY, entries=[dict(operation=1, subject="example")],
                           declarations=[], head=1)
        self.owner, self.running, self.logins, self.waiting = "source", False, True, 0
        self.files = {DONE: (4, "t")}
        (self.folder / DONE).write_bytes(b"done")
        self.disk = Mock(free=10**12, total=10**12)
        self.notices, self.calls, self.broken, self.devices = [], [], None, None
        self.witness.certify("source", dict(self.ledger, entries=[], head=0, state={}), initial=True)
        self.witness.certify("source", self.snapshot())
        fakes = dict(run=self.run_fake, dc=self.dc, sql=self.sql, core=self.core, render=lambda: None,
                     private=lambda path, directory=False: path,
                     device=lambda path: self.devices or str(path))
        for target, name, value in [*[(server, k, v) for k, v in fakes.items()],
                                    (os, "geteuid", lambda: 0), (os, "fchown", lambda *_: None),
                                    (server.shutil, "disk_usage", lambda _: self.disk),
                                    (server.time, "sleep", lambda _: None),
                                    (server.signal, "signal", lambda *_: None)]:
            patcher = patch.object(target, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    # The fake host.
    def snapshot(self):
        return dict(self.ledger, state=dict(users=self.owner))

    def step(self, *call):
        self.calls.append(call)
        if self.broken and self.broken in call:
            raise Closed("failed during " + server.phase)

    def run_fake(self, *args, **_):
        if "rev-parse" in args:
            return RELEASE.encode()
        return str(self.docker).encode() if "inspect" in args else b""

    def dc(self, *args, sink=None, **_):
        self.step(*args)
        if "pg_dump" in args:
            sink.write(SECRET)
        if args[0] == "rm":
            self.running = False
        if args[:2] == ("up", "-d") and "edge" in args:
            self.sealed_at_open = self.witness.read(newest=True)[0]["sealed"]
            self.running = True
        return b""

    def sql(self, query):
        self.step("sql", query)
        if "alter role" in query:
            self.logins = " login" in query
        for text, value in [("system_identifier", self.owner), ("select id from weft.companies", COMPANY),
                            ("pg_stat_activity", "0"), ("pg_database_size", "100"),
                            ("disk_budget", "1|2|3"), ("byte_size", "\n".join(
                                f"{k}|{n}|{p}" for k, (n, p) in self.files.items()))]:
            if text in query:
                return value
        return "0"

    def core(self, command, data=b""):
        self.step(command)
        if command == "replay":
            self.replayed = json.loads(data)
            return json.dumps(self.notices)
        return json.dumps(self.waiting if command == "reviews" else self.snapshot())

    # The person at the keyboard.
    def weft(self, *args, answers=(), tty=False, **env):
        out, answers = io.StringIO(), list(answers)

        def answer(question=""):
            self.assertTrue(answers, "nobody expected: " + question)
            return answers.pop(0)

        env = {"WEFT_HOME": str(self.home), "WEFT_BACKUPS": str(self.backups),
               "WEFT_HEADS": str(self.heads), **env}
        with patch.object(server.sys, "argv", ["server.py", *args]), patch.dict(os.environ, env), \
                patch("builtins.input", answer), \
                patch.object(server.sys.stdin, "isatty", lambda: tty), contextlib.redirect_stdout(out):
            server.main()
        return out.getvalue()

    def refused(self, reason, *args, **options):
        with self.assertRaisesRegex(Closed, reason):
            self.weft(*args, **options)

    def open(self, **options):
        return self.weft("open", "--allow-delivery", tty=True, **options)

    def opened(self):
        """A source that is open, with one backup made while it was closed."""
        self.weft("backup")
        self.open()
        self.calls.clear()

    def archive(self):
        return sorted(self.backups.glob("*.weft"))[-1]

    def restore(self, *options, **more):
        self.owner, self.running = "copy", False
        (self.folder / DONE).unlink(missing_ok=True)
        return self.weft("restore", self.archive().name[-24:], *options, **more)

    def age(self, seconds):
        """The last synchronization was some time ago."""
        with patch.object(server.time, "time", lambda now=time.time(): now - seconds):
            self.witness.certify("source", self.snapshot(), sealed=False)
        return server.utc(self.witness.read()[0]["at"])

    # P1-1, P1-2: normal states never stop a command.
    def test_waiting_request(self):
        self.waiting = 2
        self.assertIn("2 privacy request(s) wait", self.weft("backup"))
        self.open()
        self.assertIn("2 privacy", self.weft("backup"))
        self.weft("seal")
        self.assertIn("2 privacy", self.restore())

    def test_unfinished_upload(self):
        self.files[HALF] = (4, "f")
        self.assertIn("1 upload(s) that never ended", self.weft("backup"))
        self.open()
        self.weft("seal")
        self.restore()
        self.assertEqual([p.name for p in self.folder.iterdir()], [DONE])

    def test_finished_unpublished_upload(self):
        self.files[HALF] = (4, "f")
        (self.folder / HALF).write_bytes(b"half")
        self.assertNotIn("never ended", self.weft("backup"))
        (self.folder / HALF).unlink()
        self.restore()
        self.assertEqual((self.folder / HALF).read_bytes(), b"half")

    def test_published_file(self):
        self.files[HALF] = (4, "t")
        self.refused("missing file", "backup")
        for wrong in (b"hal", b"hold"):
            (self.folder / HALF).write_bytes(wrong)
            self.refused("disagree", "backup")
        self.files[HALF] = (5, "t")
        (self.folder / HALF).write_bytes(b"half")
        self.refused("disagree", "backup")

    def test_full_disk_is_a_measure(self):
        for code, accept in [(0, True), (10, True), (11, True), (12, True), (1, False)]:
            (self.home / "weft-disk.sh").write_text(f"exit {code}\n")

            def measured(*args, accept=(0,), **_):
                result = subprocess.run(["sh", args[0]])
                server.require(result.returncode in accept, "failed during " + server.phase)

            with patch.multiple(server, create=True, run=measured, home=self.home, release=RELEASE):
                if accept:
                    server.measure()
                else:
                    with self.assertRaisesRegex(Closed, "disk measurement"):
                        server.measure()

    # The seal.
    def test_open_unseals_first(self):
        self.opened()
        self.assertIs(self.sealed_at_open, False)
        with self.assertRaisesRegex(Closed, "unsealed"):
            self.witness.read(sealed=True)

    def test_open_changes_the_owner(self):
        self.weft("backup")
        self.restore()
        self.refused("cannot certify itself", "seal")
        self.open()
        self.assertEqual(self.witness.read()[0]["owner"], "copy")
        self.owner = "source"
        self.refused("cannot certify itself", "sync")

    def test_open_needs_a_person(self):
        self.weft("seal")
        self.refused("interactive terminal", "open", "--allow-delivery")
        self.refused("wrong options", "open", tty=True)
        self.assertFalse(self.running)

    def test_open_needs_the_same_rights(self):
        self.weft("seal")
        self.ledger = dict(self.ledger, entries=[], head=0)
        self.refused("incomplete", "open", "--allow-delivery", tty=True)
        self.assertFalse(self.running)

    def test_install_keeps_history(self):
        self.refused("existing rights history", "install", WEFT_COMPANY_NAME="Example")
        self.assertEqual(self.calls, [])

    def test_stale_approval(self):
        self.weft("seal")
        self.witness.certify("source", self.snapshot())
        self.calls.clear()
        self.refused("stale recovery approval", "open", "--allow-delivery", tty=True)
        self.assertFalse([c for c in self.calls if c[0] == "rm"])

    def test_logins_stop(self):
        self.opened()
        self.assertTrue(self.logins)
        self.weft("seal")
        self.assertFalse(self.logins)

    def test_source_never_replays(self):
        self.opened()
        self.weft("backup")
        self.assertNotIn(("replay",), self.calls)
        self.weft("seal")
        self.notices = ["Check the sample"]
        self.assertIn("Check the sample", self.restore())
        self.assertEqual(self.replayed["state"], dict(users="source"))
        self.assertIn("Check the sample", self.weft("status", WEFT_HOME=str(self.home)))
        self.refused("not checked", "open", "--allow-delivery", tty=True, answers=["yes"])
        self.open(answers=["CHECKED"])
        self.assertTrue(self.running)

    def test_disks(self):
        self.devices = "one"
        self.refused("separate filesystems", "seal")

    # P1-4: a lost source.
    def test_unsealed_witness_stays_closed(self):
        self.opened()
        with self.assertRaisesRegex(Closed, "unsealed"):
            self.restore()
        self.assertNotIn(("up", "-d", "--wait", "db"), self.calls)

    def test_accept_gap(self):
        self.opened()
        last = self.age(300)
        stop = server.time.strftime("%Y-%m-%dT%H:%MZ", server.time.gmtime(time.time() - 60))
        interval = f"{last}/{stop[:-1]}:00Z"
        self.refused("interactive terminal", "restore", self.archive().name[-24:], "--accept-gap")
        for answers in ([stop, "yes"], ["yesterday"], ["2020-01-01T00:00Z"], ["2999-01-01T00:00Z"]):
            with self.assertRaises(Closed):
                self.restore("--accept-gap", tty=True, answers=answers)
        self.assertNotIn(("up", "-d", "--wait", "db"), self.calls)
        out = self.restore("--accept-gap", tty=True, answers=[stop, interval])
        self.assertIn(interval, out)
        self.assertNotIn("WARNING", out)
        self.assertFalse(self.running)
        self.assertEqual(self.replayed, self.witness.read()[1])
        self.assertIn(interval, self.weft("status"))
        self.open()
        self.assertIn(interval, self.weft("status"))

    def test_accept_long_gap(self):
        self.opened()
        last = self.age(3 * 24 * 3600)
        stop = server.time.strftime("%Y-%m-%dT%H:%MZ", server.time.gmtime(time.time() - 60))
        interval = f"{last}/{stop[:-1]}:00Z"
        with self.assertRaisesRegex(Closed, "not accepted"):
            self.restore("--accept-gap", tty=True, answers=[stop, interval, "yes"])
        self.assertEqual(self.witness.gaps(), [])
        out = self.restore("--accept-gap", tty=True, answers=[
            stop, interval, "I WILL CHECK EVERY DECISION OF THIS INTERVAL"])
        self.assertIn("WARNING: this is far longer", out)
        self.open()

    def test_accepted_gap_is_one_journal(self):
        self.opened()
        self.age(60)
        stop = ""
        with patch.object(server, "utc", lambda _: "T"):
            self.restore("--accept-gap", tty=True, answers=[stop, "T/T"])
        # The source was alive after all, and sent another journal.
        self.witness.certify("source", self.snapshot(), sealed=False)
        self.refused("unsealed", "open", "--allow-delivery", tty=True)

    def test_overdue_sync(self):
        self.opened()
        self.weft("sync")
        self.assertNotIn("overdue", self.weft("status"))
        self.age(3600)
        with self.assertRaisesRegex(Closed, "attention"):
            self.weft("status")

    def test_overdue_backup(self):
        self.weft("seal")
        self.refused("attention", "status")

    # The archive.
    def test_no_clear_copy(self):
        self.opened()
        seen = []
        write = Sealer.write

        def watch(sealer, data):
            for path in self.root.rglob("*"):
                if path.is_file() and path.parent != self.folder:
                    seen.append(SECRET in path.read_bytes())
            return write(sealer, data)

        with patch.object(Sealer, "write", watch):
            self.weft("backup")
        self.assertTrue(seen)
        self.assertFalse(any(seen))

    def test_leftovers(self):
        paths = [p / (LEFTOVER + "x") for p in (self.home, self.backups, self.heads, self.backups / "rights")]
        for path in paths:
            path.write_bytes(b"partial")
        self.weft("seal")
        self.assertFalse([p for p in paths if p.exists()])

    def test_readback(self):
        seal = Sealer.seal

        def damaged(sealer, last):
            seal(sealer, last)
            if last:
                sealer.out.seek(40)
                sealer.out.write(b"??")

        with patch.object(Sealer, "seal", damaged), patch.object(Witness, "certify"):
            self.refused("altered", "backup")
        self.assertEqual(list(self.backups.glob("*.weft")), [])

    def test_damaged_archive_touches_nothing(self):
        self.files[HALF] = (4, "t")
        (self.folder / HALF).write_bytes(b"half")
        self.weft("backup")
        raw = bytearray(self.archive().read_bytes())
        raw[-1] ^= 1
        self.archive().write_bytes(raw)
        self.calls.clear()
        with self.assertRaisesRegex(Closed, "altered"):
            self.restore()
        self.assertEqual(self.calls, [])

    def test_wrong_release_and_vault(self):
        self.weft("backup")
        with patch.object(server, "run", lambda *a, **_: b"b" * 40):
            with self.assertRaisesRegex(Closed, "archived release first"):
                self.restore()
        text = (self.home / "weft.env").read_text()
        (self.home / "weft.env").write_text(text.replace("VAULT_KEY=ab", "VAULT_KEY=cd"))
        with self.assertRaisesRegex(Closed, "wrong WEFT_VAULT_KEY"):
            self.restore()

    def test_retention(self):
        for stamp in ("1" * 19, "2" * 19, "9" * 19):
            (self.backups / f"{COMPANY}-{stamp}.weft").write_bytes(b"old")
        # The clock went back: the newest name is not the newest backup.
        self.assertIn("Check the clock", self.weft("backup", WEFT_KEEP="2"))
        left = sorted(p.name[-24:-5] for p in self.backups.glob("*.weft"))
        self.assertEqual((len(left), left[-1]), (2, "9" * 19))
        self.assertNotIn(left[0], ("1" * 19, "2" * 19))

    # P2-2, P2-4: a schedule nobody watches.
    def test_failed_copy_reopens(self):
        self.opened()
        self.broken = "pg_dump"
        self.refused("Weft is open again", "backup")
        self.assertTrue(self.running and self.logins)
        self.assertFalse(self.witness.read()[0]["sealed"])
        self.assertEqual(len(list(self.backups.glob("*"))), 2)

    def test_failed_copy_stays_closed(self):
        self.broken = "pg_dump"
        self.refused("failed during", "backup")
        self.assertFalse(self.running)

    def test_no_room(self):
        self.opened()
        self.disk = Mock(free=10, total=100)
        self.refused("not enough free space", "backup")
        self.assertTrue(self.running)
        self.assertFalse([c for c in self.calls if c[0] == "rm"])

    def test_lock_waits(self):
        with (self.heads / ".lock").open("a") as other:
            fcntl.flock(other, fcntl.LOCK_EX)
            self.refused("another Weft command", "seal", WEFT_WAIT_SECONDS="0")
            with patch.object(server.time, "sleep", lambda _: fcntl.flock(other, fcntl.LOCK_UN)):
                self.weft("seal")

    def test_settings_are_named(self):
        path = self.home / "weft.env"
        path.write_text(path.read_text() + "WEFT_SMTP_PASSWORD=a b\n")
        with self.assertRaises(Closed) as refusal:
            self.weft("seal")
        self.assertRegex(str(refusal.exception), r"line \d+ of weft.env")
        self.assertNotIn("a b", str(refusal.exception))

    # P2-6: a drill with the source open.
    def test_drill(self):
        self.opened()
        self.weft("sync")
        before = self.witness.path.read_bytes()
        self.devices = "one"
        self.assertIn("Drill passed", self.restore("--drill"))
        self.assertEqual(self.replayed, self.witness.read()[1])
        self.assertEqual(self.witness.path.read_bytes(), before)
        self.assertFalse((self.home / "ready").exists() and
                         b"copy" in (self.home / "ready").read_bytes())
        self.assertTrue(self.witness.path.with_suffix(".tested").exists())
        for command in (["open", "--allow-delivery"], ["seal"], ["sync"]):
            self.refused("recovery drill", *command, tty=True)

    def test_drill_marker_goes(self):
        self.weft("backup")
        self.restore("--drill")
        self.restore()
        self.open()
        self.assertTrue(self.running)


class Streams(unittest.TestCase):
    def test_broken_dump(self):
        server.phase = "sample"
        out = io.BytesIO()
        server.run("sh", "-c", "printf complete", sink=out)
        self.assertEqual(out.getvalue(), b"complete")
        with self.assertRaisesRegex(Closed, "failed during sample"):
            server.run("sh", "-c", "printf half; exit 1", sink=io.BytesIO())
        with self.assertRaisesRegex(Closed, "failed during sample"):
            server.run("sh", "-c", "exit 10")
        server.run("sh", "-c", "exit 10", accept=(0, 10))


if __name__ == "__main__":
    unittest.main()
