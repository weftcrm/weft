# SPDX-License-Identifier: AGPL-3.0-only
"""The operator against a fake Docker host. restore-test.sh runs the real one."""
import configparser
import contextlib
import fcntl
import hashlib
import io
import itertools
import json
import os
import re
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
OLGA, OTTO = [dict(id=n.lower(), name=n, email=n.lower() + "@example.org", active=False) for n in ("Olga", "Otto")]
ANNA, BRUNO = [dict(id=n.lower(), name=n, email=n.lower() + "@example.org", roles=["Sales"])
               for n in ("Anna", "Bruno")]
# Two of the same kind in the same minute, and one without a date.
WAITING = [dict(id=f"weft.jobs:00000000-0000-4000-8000-00000000000{n}", kind=kind, at=at)
           for n, (kind, at) in enumerate((("message: a", "2030-01-31T08:15:07.5+00:00"),
                                           ("message: a", "2030-01-31T08:15:07.5+00:00"), ("plugin job: b", None)), 1)]
CLOSE = "CLOSE THE REVIEW"
HASH = "$2a$10$" + "a" * 53
WEB, WEB_LOGINS = ["app", "edge", "retain"], ["runtime", "business", "jobs"]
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
        self.owner, self.services, self.logins, self.mark = "source", set(), set(server.ROLES), ""
        # What the database says about the review, and what the person decided.
        self.review = dict(open=False, waiting=[], people=[], owner=True, codes=0, requests=0, custody={},
                           owners=[dict(OLGA)])
        self.decision, self.listed, self.phase = None, {}, None
        # Whether something of Weft is on this machine, and whether it is cut off.
        self.present, self.asleep, self.isolation, self.provable = True, False, "off", True
        self.lost, self.secrets = None, []
        self.files = {DONE: (4, "t")}
        (self.folder / DONE).write_bytes(b"done")
        self.disk = Mock(free=10**12, total=10**12)
        self.notices, self.calls, self.broken, self.devices = [], [], None, None
        self.sales = dict(decisions=[], groups={})
        self.release = RELEASE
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

    def assertRaisesRegex(self, error, reason, *args, **options):
        """A refusal that does not come says which one was expected."""
        if not args:
            options["msg"] = "expected: " + reason
        return super().assertRaisesRegex(error, reason, *args, **options)

    @property
    def changes(self):
        """What was done, without what was only read to name the next command."""
        return [call for call in self.calls if call[0] != "ps" and call[:3] != ("docker", "volume", "ls") and
                not (call[0] == "sql" and call[1].startswith("select"))]

    @property
    def running(self):
        return "work" in self.services

    # The fake host.
    def snapshot(self):
        return dict(self.ledger, state=dict(users=self.owner), sales=dict(self.sales))

    def step(self, *call):
        self.calls.append(call)
        if self.broken and self.broken in call:
            raise Closed("failed during " + server.phase)

    def run_fake(self, *args, **_):
        if str(args[0]).endswith("isolate.sh"):
            if args[1] == "on":
                self.step("isolate.sh", *args[1:])
                self.isolation = "on" if self.provable else "unproved"
            return self.isolation.encode()
        if args[:3] == ("docker", "ps", "-aq"):
            return b"db" if self.present else b""
        if "rev-parse" in args:
            return self.release.encode()
        if args[2] in ("ls", "rm"):
            self.step(*args)
            if args[2] == "rm":
                self.present = False
                for path in self.folder.iterdir():
                    path.unlink()
            return "\n".join(self.listed.get(args[1], [])).encode() if args[2] == "ls" else b""
        if args[:3] == ("docker", "ps", "-q"):
            return b"app" if "app" in self.services else b""
        return str(self.docker).encode() if "inspect" in args else b""

    def dc(self, *args, sink=None, **options):
        self.step(*args)
        if "hash-password" in args:
            self.secrets.append(options["input"].decode().strip())
            return HASH.encode()
        if "pg_dump" in args:
            sink.write(SECRET)
        if args[0] == "rm":
            self.services = set()
        if args[:2] == ("up", "-d"):
            self.present, self.asleep = True, False
            self.services |= set(args) & set(server.SERVICES)
            if "edge" in args:
                self.edge = server.entry()
                self.sealed_at_open = self.witness.read(newest=True)[0]["sealed"]
        db = {"db"} if self.present and not self.asleep else set()
        return "\n".join(self.services | db).encode() if args[0] == "ps" else b""

    def sql(self, query):
        self.step("sql", query)
        server.require(not self.asleep, "failed during " + server.phase)
        if "alter role" in query:
            self.logins = set(re.findall(r"weft_(\w+) login", query))
        if "comment on database" in query:
            self.mark = server.DRILL_MARK
        for text, value in [("'weft_meta'::regnamespace", self.phase or ("review" if self.review["open"] else "open")),
                            ("shobj_description", self.mark),
                            ("system_identifier", self.owner), ("select id from weft.companies", COMPANY),
                            ("pg_stat_activity", "0"), ("pg_database_size", "100"),
                            ("disk_budget", "1|2|3"), ("byte_size", "\n".join(
                                f"{k}|{n}|{p}" for k, (n, p) in self.files.items()))]:
            if text in query:
                return value
        return "0"

    def core(self, command, data=b""):
        server.phase = command
        self.step(command)
        if command == "replay":
            self.replayed, self.review["open"] = json.loads(data), True
            return json.dumps(self.notices)
        if command == "close":
            self.decision, self.review["open"] = json.loads(data), False
        if command in ("owner", "setup"):
            self.renewed = data and json.loads(data)["owner"]
            for person in self.review["owners"]:
                person["active"] = person["active"] or person["id"] == self.renewed
            return json.dumps("https://weft.example.org/new-" + command)
        if command == self.lost:
            # The transaction ended, and the answer never came back.
            raise Closed("failed during " + command)
        return json.dumps(self.review if command == "review" else self.snapshot())

    # The person at the keyboard.
    def weft(self, *args, answers=(), tty=False, **env):
        out, answers, self.next = io.StringIO(), list(answers), None

        def answer(question=""):
            self.assertTrue(answers, "nobody expected: " + question)
            return answers.pop(0)

        env = {"WEFT_HOME": str(self.home), "WEFT_BACKUPS": str(self.backups),
               "WEFT_HEADS": str(self.heads), "WEFT_DRILL": "", **env}
        with patch.object(server.sys, "argv", ["server.py", *args]), patch.dict(os.environ, env), \
                patch("builtins.input", answer), \
                patch.object(server.sys.stdin, "isatty", lambda: tty), contextlib.redirect_stdout(out), \
                contextlib.redirect_stderr(out):
            try:
                server.main()
            finally:
                self.out = out.getvalue()
                self.next = (re.findall(r"Next: (.*)", self.out) or [None])[-1]
        self.assertEqual(answers, [], "nobody asked")
        return out.getvalue()

    def refused(self, reason, *args, **options):
        with self.assertRaisesRegex(Closed, reason):
            self.weft(*args, **options)

    def open(self, **options):
        return self.weft("open", "--allow-delivery", tty=True, **options)

    def stands(self, services, roles):
        self.assertEqual(sorted(self.services), sorted(services))
        self.assertEqual(sorted(self.logins), sorted(roles))

    def admit(self, *answers):
        """The two steps of a restored copy."""
        out = self.weft("open", "--review", tty=True)
        return out + self.weft("review", tty=True, answers=[*answers, CLOSE]) + self.open()

    def printed(self, out):
        return re.search(r"(?m)^  password +(\S+)", out)[1]

    def opened(self):
        """A source that is open, with one backup made while it was closed."""
        self.weft("backup")
        self.open()
        self.calls.clear()

    def test_file_publishers(self):
        self.opened()
        names = server.PUBLISHERS
        ids = ["one", "two", "three"]
        rows = [f"{name} weft-app:{RELEASE} 1 yes" for name in names]
        with patch.object(server, "dc", return_value="\n".join(ids).encode()), \
                patch.object(server, "run") as inspect:
            inspect.return_value = "\n".join(rows).encode()
            self.assertEqual(server.publishers(), sorted(ids))
            for index in range(len(rows)):
                for missing in (" 1 yes", " yes"):
                    bad = rows.copy()
                    bad[index] = bad[index].removesuffix(missing)
                    inspect.return_value = "\n".join(bad).encode()
                    with self.assertRaisesRegex(Closed, "coverage interrupted"):
                        server.publishers()

    def test_file_gap_survives_replacement_and_old_operator(self):
        self.opened()
        ids = ["one", "three", "two"]
        with patch.object(server, "folder") as volume, patch.object(server, "publishers") as actual:
            hold = volume / ".archive"
            hold.is_symlink.return_value = False
            hold.stat.return_value = Mock(st_uid=1000, st_ino=10)
            state = self.witness.read()[0]
            guard = server.source_identity(state)
            server.save_source(guard, ids)
            actual.return_value = ids
            self.witness.certify("source", self.snapshot(), sealed=False)
            server.file_source()
            # A replacement without the overlay came and went between checks.
            actual.return_value = ["four", "three", "two"]
            with self.assertRaisesRegex(Closed, "coverage interrupted"):
                server.file_source()
            actual.return_value = ids
            with self.assertRaisesRegex(Closed, "coverage interrupted"):
                server.file_source()
            # A pre-handoff operator rewrites the head without the epoch.
            server.save_source(guard, ids)
            state = self.witness.read()[0]
            del state["file_epoch"]
            self.witness.save(self.witness.path, "head", state)
            self.witness.certify("source", self.snapshot(), sealed=False)
            with self.assertRaisesRegex(Closed, "coverage interrupted"):
                server.file_source()

    def archive(self):
        return sorted(self.backups.glob("*.weft"))[-1]

    def restore(self, *options, **more):
        self.owner, self.services, self.present, self.isolation = "copy", set(), False, "on"
        (self.folder / DONE).unlink(missing_ok=True)
        try:
            return self.weft("restore", self.archive().name[-24:], *options, **more)
        finally:
            self.isolation = "off"

    def age(self, seconds):
        """The last synchronization was some time ago."""
        with patch.object(server.time, "time", lambda now=time.time(): now - seconds):
            self.witness.certify("source", self.snapshot(), sealed=False)
        return server.utc(self.witness.read()[0]["at"])

    # Normal states never stop a command.
    def test_waiting_request(self):
        self.review.update(requests=2, waiting=WAITING, custody=dict(contacts=4))
        self.assertIn("2 privacy request(s) wait", self.weft("backup"))
        self.open()
        self.assertIn("2 privacy", self.weft("backup"))
        out = self.weft("status")
        self.assertIn("Waiting: 2 message: a", out)
        self.assertIn("Without a holder: 4 contacts", out)
        self.weft("seal")
        self.assertIn("2 privacy", self.restore())

    def test_failed_count_reopens(self):
        self.opened()
        self.broken = "review"
        self.assertIn("WARNING the waiting work", self.weft("backup"))
        self.assertTrue(self.running)
        self.assertEqual(len(list(self.backups.glob("*.weft"))), 2)
        self.refused("attention", "status")

    def test_nightly_backup_reopens(self):
        self.opened()
        self.weft("backup")
        self.stands(server.SERVICES, server.ROLES)
        self.assertFalse(self.witness.read()[0]["sealed"])

    def test_unfinished_upload(self):
        self.files[HALF] = (4, "f")
        self.assertIn("1 upload(s) that never ended", self.weft("backup"))
        self.open()
        self.weft("seal")
        self.restore()
        self.assertEqual([p.name for p in self.folder.iterdir()], [DONE])

    def test_unfinished_upload_needs_no_room(self):
        self.files[HALF] = (10**6, "f")
        self.disk = Mock(free=10**4, total=10**4)
        self.weft("backup")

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
                self.assertIs(server.measure(), accept, f"code {code}")

    def test_failed_measure(self):
        self.opened()
        serial = self.witness.read()[0]["serial"]
        self.broken = "sql"
        with patch.object(server, "take_measure", Mock(side_effect=Closed("sample"))):
            self.broken = None
            self.refused("rights are synchronized", "sync")
            self.assertEqual(self.witness.read()[0]["serial"], serial + 1)
            self.weft("seal")
            self.assertIn("WARNING the disk", self.open())
        self.assertTrue(self.running)

    # The seal.
    def test_open_unseals_first(self):
        self.opened()
        self.assertIs(self.sealed_at_open, False, "opened under a seal")
        with self.assertRaisesRegex(Closed, "unsealed"):
            self.witness.read(sealed=True)

    def test_open_changes_the_owner(self):
        self.weft("backup")
        self.restore()
        self.refused("cannot certify itself", "seal")
        self.admit()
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
        self.assertEqual(self.changes, [])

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
        self.assertFalse(self.logins, "a login works")

    def test_source_never_replays(self):
        self.opened()
        self.sales = dict(
            decisions=[dict(
                item="00000000-0000-4000-8000-000000000011",
                kind="sale",
                subject="00000000-0000-4000-8000-000000000022",
                outcome="kept",
                gone=False,
                remind_on="2031-03-15",
                reminded_for=None,
                decided_by="00000000-0000-4000-8000-000000000033",
                decided_at="2026-12-27T10:00:00Z",
                assignee=None,
                site=None,
            )],
            groups={
                "00000000-0000-4000-8000-000000000022": "00000000-0000-4000-8000-000000000022",
            },
        )
        self.weft("backup")
        self.assertNotIn(("replay",), self.calls)
        self.weft("seal")
        self.notices = ["Check the sample\x1b[2J"]
        self.assertIn("Check the sample?[2J", self.restore())
        self.assertEqual(self.replayed["state"], dict(users="source"))
        self.assertEqual(self.replayed["sales"], self.sales)
        self.assertIn("Check the sample", self.weft("status"))
        self.assertIn("Check the sample", self.weft("open", "--review", tty=True))
        self.assertIn("Check the sample", self.weft("review", tty=True, answers=[CLOSE]))
        self.assertNotIn("Check the sample", self.open())

    def test_restore_measures_the_tables(self):
        self.weft("backup")
        self.calls.clear()
        self.restore()
        measured = self.calls.index(("sql", "analyze"))
        self.assertLess(self.calls.index(("replay",)), measured, "measured before the last change")

    # The first step of a restored copy.
    def test_review_opens_only_the_web(self):
        self.weft("backup")
        self.restore()
        self.assertEqual(self.next, "isolate.sh off, then open --review")
        self.refused("review of this restored copy is not closed", "open", "--allow-delivery", tty=True)
        self.assertEqual(self.services, set())
        self.weft("open", "--review", tty=True)
        self.stands(WEB, WEB_LOGINS)
        # Every normal command keeps the copy in this step, and the same secret.
        self.weft("backup")
        self.weft("sync")
        self.broken = "pg_dump"
        self.refused("open again", "backup")
        self.broken = None
        self.refused("close the review", "update", tty=True)
        self.stands(WEB, WEB_LOGINS)
        self.assertEqual(self.edge, dict(WEFT_EDGE_FILE="Caddyfile.review", WEFT_GATE=HASH))
        self.assertEqual(len(self.secrets), 1)
        self.assertIn("IN REVIEW. Not admitted: 1 owner(s), 0 other", self.weft("status"))
        self.weft("seal")
        self.assertEqual(self.next, "open --review")
        self.weft("open", "--review", tty=True)
        self.weft("review", tty=True, answers=[CLOSE])
        self.open()
        self.assertEqual(self.edge, dict(WEFT_EDGE_FILE="Caddyfile", WEFT_GATE=""))

    def test_secret_of_the_review(self):
        self.weft("backup")
        self.restore()
        first = self.weft("open", "--review", tty=True)
        self.assertEqual(self.printed(first), self.secrets[0])
        self.assertGreaterEqual(len(self.secrets[0]), 32)
        self.assertNotIn(self.secrets[0], self.weft("status"))
        self.assertFalse([p for p in self.root.rglob("*") if p.is_file() and self.secrets[0].encode() in p.read_bytes()],
                         "the secret is on a disk")
        self.weft("seal")
        self.assertNotEqual(self.printed(self.weft("open", "--review", tty=True)), self.secrets[0])
        # Nothing opens with the edge file of the other phase.
        (self.home / "gate").unlink()
        self.refused("the edge file is not the one of this phase. Weft is CLOSED", "backup")
        self.assertEqual(self.services, set())

    def test_unknown_phase(self):
        self.opened()
        self.phase = "sample"
        self.refused("does not say if this copy is in review. Weft is CLOSED", "backup")
        self.assertEqual(self.services, set())
        self.refused("does not say if this copy is in review", "open", "--allow-delivery", tty=True)
        self.refused("does not say if this copy is in review", "open", "--review", tty=True)

    def test_isolation(self):
        self.weft("backup")
        self.calls.clear()
        for state in ("off", "unproved"):
            self.isolation = state
            self.refused("run isolate.sh on", "restore", self.archive().name[-24:])
        self.assertEqual(self.changes, [])
        self.restore()
        # The rules cover the networks of this copy before its first process.
        order = [self.calls.index(call) for call in (
            ("up", "--no-start", "db"), ("isolate.sh", "on", "weft-app:" + RELEASE), ("up", "-d", "--wait", "db"))]
        self.assertEqual(order, sorted(order))
        for state in ("unproved", "on"):
            self.isolation = state
            self.refused("run isolate.sh off", "open", "--review", tty=True)

    def test_isolation_holds_to_the_end(self):
        self.weft("backup")
        self.calls.clear()
        self.provable = False
        with self.assertRaisesRegex(Closed, "the containers of this copy are not cut off"):
            self.restore()
        self.assertNotIn(("up", "-d", "--wait", "db"), self.calls)
        self.present, self.provable = False, True
        with patch.object(server, "verify_files", lambda: setattr(self, "isolation", "unproved")), \
                self.assertRaisesRegex(Closed, "the isolation ended during the restore"):
            self.restore()
        self.assertFalse((self.home / "ready").exists())

    def test_review_is_for_a_restored_copy(self):
        self.weft("seal")
        self.assertEqual(self.next, "open --allow-delivery")
        self.refused("no review to do", "open", "--review", tty=True)
        self.refused("no review is open", "review", tty=True)
        self.assertEqual(self.services, set())

    def reviewed(self, *answers, **found):
        self.weft("backup")
        self.restore()
        self.review.update(waiting=WAITING, people=[ANNA, BRUNO], owners=[dict(OLGA, active=True), OTTO], **found)
        self.weft("open", "--review", tty=True)
        return self.weft("review", tty=True, answers=answers)

    def decided(self, release, enter):
        self.assertEqual(self.decision, dict(shown=[item["id"] for item in WAITING],
                                             release=[WAITING[n - 1]["id"] for n in release], enter=enter))

    def test_review_defaults(self):
        out = self.reviewed("", "", CLOSE)
        self.decided([], [])
        self.assertIn("1. message: a 000000000001 2030-01-31T08:15:07\n"
                      "2. message: a 000000000002 2030-01-31T08:15:07\n"
                      "3. plugin job: b 000000000003 time unknown\n", out)
        self.assertIn("Enter again: nobody", out)
        self.assertIn("Dismissed, owners included: Otto, Anna, Bruno", out)
        self.assertEqual(self.services, set())
        self.assertEqual(self.next, "open --allow-delivery")
        self.open()
        self.assertTrue(self.running)

    def test_review_choices(self):
        self.reviewed("2 9", "0", "x", "3-1", "2-3", "2", CLOSE)
        self.decided([2, 3], ["bruno"])
        self.review["open"] = True
        self.weft("review", tty=True, answers=["all", "all", CLOSE])
        self.decided([1, 2, 3], ["anna", "bruno"])

    def test_review_shows_what_cannot_change(self):
        self.weft("backup")
        self.restore()
        self.weft("open", "--review", tty=True)
        self.calls.clear()
        self.weft("review", tty=True, answers=[CLOSE])
        names = [call[0] for call in self.calls]
        self.assertLess(names.index("rm"), len(names) - 1 - names[::-1].index("close"))
        self.assertIn("review", names[names.index("rm"):names.index("close")], "a list of a moving copy")

    def test_failed_close_starts_nothing(self):
        with self.assertRaisesRegex(Closed, "the review stays open"):
            self.reviewed("", "", "yes")
        self.assertIsNone(self.decision)
        self.refused("interactive terminal", "review")
        # Before the transaction, and after it when the answer is lost.
        for why, name, following in [("broken", "close", "--review"), ("lost", "close", "--allow-delivery")]:
            self.weft("seal")
            self.weft("open", "--review", tty=True)
            setattr(self, why, name)
            self.refused("failed during close", "review", tty=True, answers=["", "", CLOSE])
            setattr(self, why, None)
            self.stands([], [])
            self.assertTrue(self.witness.read()[0]["sealed"], "not sealed")
            self.assertEqual(self.next, "seal, then open " + following)
        self.weft("seal")
        self.open()
        self.assertTrue(self.running)

    def test_review_needs_an_owner(self):
        with self.assertRaisesRegex(Closed, "no owner has a complete sign-in"):
            self.reviewed(owner=False)
        self.stands(WEB, WEB_LOGINS)
        self.assertEqual(self.next, "owner for every owner who may enter, then review")
        self.review["owner"] = True
        self.review["codes"] = 1
        self.assertIn("no recovery codes", self.weft("review", tty=True, answers=["", "", CLOSE]))

    # Every interruption names the command that goes on, and that command works.
    def test_next_step(self):
        self.opened()
        self.weft("backup")
        self.assertIsNone(self.next)
        self.weft("status")
        self.assertEqual(self.next, "nothing, Weft is open")
        self.services = {"app"}
        self.weft("status")
        self.assertEqual(self.next, "seal, then open --allow-delivery")
        self.weft("seal")
        self.assertEqual(self.next, "open --allow-delivery")
        # An update that stopped halfway.
        self.release, self.broken = "b" * 40, "migrate"
        self.refused("during migrate", "update")
        self.assertEqual(self.next, "update, then open --allow-delivery")
        self.broken = None
        self.weft("update")
        self.assertEqual(self.next, "open --allow-delivery")
        self.open()
        self.weft("backup")
        self.weft("seal")
        # A restore that stopped halfway never needs an archive to be removed.
        self.broken = "replay"
        with self.assertRaises(Closed):
            self.restore()
        self.assertRegex(self.next, "^empty unfinished, then restore")
        self.listed = dict(container=["weft-db-1"])
        self.assertIn("nobody opened", self.weft("empty", "unfinished", tty=True, answers=[os.uname().nodename]))
        self.assertRegex(server.next_step(), "^isolate.sh on, then restore")
        self.refused("backup unavailable", "empty", "unfinished", tty=True)
        self.broken = None
        self.restore()
        # The opening stops after the copy became the source.
        self.broken = "-d"
        self.refused("Weft is CLOSED", "open", "--review", tty=True)
        self.assertEqual(self.next, "seal, then open --review")
        self.broken = None
        self.weft("seal")
        with patch.object(server, "serve", Mock(side_effect=KeyboardInterrupt)), \
                patch.object(server, "offline", Mock(side_effect=[None, KeyboardInterrupt])), \
                self.assertRaises(KeyboardInterrupt):
            self.weft("open", "--review", tty=True)
        self.assertFalse(self.witness.read()[0]["sealed"])
        self.assertEqual(self.next, "seal, then open --review")
        self.weft("seal")
        self.weft("open", "--review", tty=True)
        self.assertEqual(self.witness.read()[0]["owner"], "copy")

    def states(self):
        """Every combination of what can be on a machine, also the ones nobody should meet."""
        self.weft("backup")
        source, archive = self.ledger, self.archive()
        self.listed = dict(container=["weft-db-1"])
        heads, ledger = self.witness.path, self.backups / "rights"
        first = Witness(self.root / "docker", self.root / "docker", COMPANY, self.key)
        first.certify("copy", dict(self.ledger, entries=[], head=0, state={}), initial=True)
        torn = [path.read_bytes() for path in first.journals().values()]
        kinds = {}
        for name, by, sealed in [("mine", "copy", True), ("live", "copy", False),
                                 ("theirs", "source", True), ("lost", "source", False)]:
            self.witness.certify(by, self.snapshot(), sealed=sealed, takeover=True)
            kinds[name] = heads.read_bytes(), {path.name: path.read_bytes() for path in ledger.iterdir()}
        name = next(iter(first.journals().values())).name
        kinds.update(none=(None, {}), torn=(None, {name: torn[0]}), headless=(None, kinds["mine"][1]))
        for unfinished, release, kind, ready, phase, isolation, project in itertools.product(
                (False, True), (None, RELEASE, "b" * 40), kinds, (False, True), (False, True),
                ("off", "unproved", "on"), ("bare", "asleep", "db", "some", "all")):
            for path in [heads, *ledger.iterdir(), *self.folder.iterdir(), *self.backups.glob("*.weft"),
                         *[self.home / n for n in ("release", "ready", "gate", "notices", "unfinished")]]:
                if path != archive:
                    path.unlink(missing_ok=True)
            head, journals = kinds[kind]
            for at, data in journals.items():
                (ledger / at).write_bytes(data)
            if head:
                heads.write_bytes(head)
                if ready:
                    state, _ = self.witness.read()
                    (self.home / "ready").write_bytes(server.encode(
                        ["copy", state["serial"], state["blob"], state["generation"], release]))
            if release or phase:
                (self.home / "release").write_text(release or RELEASE[:7])
            if phase:
                (self.home / "gate").write_text(HASH)
            if unfinished:
                (self.home / "unfinished").touch()
            self.owner, self.isolation, self.review["open"] = "copy", isolation, phase
            self.present, self.asleep = project != "bare", project == "asleep"
            self.ledger, self.files = source, {DONE: (4, "t")}
            if self.present:
                (self.folder / DONE).write_bytes(b"done")
            self.services = {"some": {"app"}, "all": set(WEB if phase else server.SERVICES)}.get(project, set())
            yield dict(unfinished=unfinished, release=release, witness=kind, ready=ready, phase=phase,
                       isolation=isolation, project=project)

    def follow(self, step):
        """Does what a line of NEXT says. Every command in it must be accepted."""
        by_hand = {"isolate.sh on": dict(isolation="on"), "isolate.sh off": dict(isolation="off"),
                   "weft up -d --wait db, with the helper of the guide": dict(asleep=False)}
        for part in step.split(", then "):
            word = re.split(r"[. ]", part)[0]
            if part in by_hand:
                for name, value in by_hand[part].items():
                    setattr(self, name, value)
            elif part.startswith("write the commit"):
                (self.home / "release").write_text(RELEASE)
            elif part.startswith("restore a backup made"):
                with patch.object(server, "utc", lambda _: "T"):
                    self.weft("restore", self.archive().name[-24:], "--accept-gap", tty=True, answers=["", "T/T"])
            elif word == "restore":
                self.weft("restore", self.archive().name[-24:])
            elif word == "install":
                self.ledger, self.files = dict(self.ledger, entries=[], head=0), {}
                self.weft("install", WEFT_COMPANY_NAME="Example")
            elif word == "empty":
                self.weft("empty", "unfinished", tty=True, answers=[os.uname().nodename])
            elif word == "owner":
                self.weft("owner", tty=True, answers=["olga@example.org"])
            elif word == "review":
                self.weft("review", tty=True, answers=[CLOSE])
            elif word != "status":
                self.weft(*part.split(), tty=True)

    def test_every_state_has_a_way(self):
        used, tried = set(), 0
        ends = ("nothing, Weft is open", "find the source", "connect the genuine witness")
        for state in self.states():
            with self.subTest(**state):
                seen = [""]
                while not seen[-1].startswith(ends):
                    with contextlib.suppress(Closed):
                        self.weft("status")
                    self.assertEqual(self.out.count("Next: "), 1)
                    self.assertTrue(self.out.splitlines()[-1].startswith("Next: "))
                    self.assertNotIn(self.next, seen, "a circle")
                    seen.append(self.next)
                    used |= {step for _, step in server.NEXT if step in self.next}
                    if not self.next.startswith(ends):
                        self.follow(self.next)
                # Only a lost witness and a copy its source overtook need more than commands.
                ours, foreign = state["witness"] in ("mine", "live"), state["witness"] in ("theirs", "lost")
                emptied = state["project"] == "bare" or state["unfinished"] and state["project"] in (
                    "asleep", "db") and not (ours and state["release"])
                end = ends[0]
                if not emptied and foreign and not (state["ready"] and state["release"]):
                    end = ends[1]
                elif state["witness"] == "headless" or not (emptied or ours or foreign):
                    end = ends[2]
                self.assertEqual(seen[-1][:len(end)], end)
                if end == ends[0]:
                    self.assertEqual((self.services, self.isolation), (set(server.SERVICES), "off"))
            tried += 1
        self.assertEqual(tried, 2 * 3 * 7 * 2 * 2 * 3 * 5)
        self.assertEqual([step for _, step in server.NEXT[1:] if step not in used],
                         ["restore --drill", "copy the receipt to the source, then empty"])

    def unread(self):
        """Every way in which status stops before it can read the state of a machine."""
        env = dict(WEFT_HOME=self.home, WEFT_BACKUPS=self.backups, WEFT_HEADS=self.heads)

        @contextlib.contextmanager
        def away(path):
            aside = path.with_name(path.name + ".aside")
            path.rename(aside)
            yield
            aside.rename(path)

        @contextlib.contextmanager
        def instead(path, text):
            before = path.read_bytes()
            path.write_text(text)
            yield
            path.write_bytes(before)

        @contextlib.contextmanager
        def held():
            with (self.heads / ".lock").open("a") as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                yield

        @contextlib.contextmanager
        def folder(path):
            path.unlink()
            path.mkdir()
            yield
            path.rmdir()
            path.touch()

        settings, keyfile = self.home / "weft.env", self.home / "backup.key"
        return [("one filesystem", patch.object(self, "devices", "one"), {}),
                *[(name + " unnamed", contextlib.nullcontext(), {name: ""}) for name in env],
                *[(name + " away", away(path), {}) for name, path in env.items()],
                ("settings away", away(settings), {}), ("key away", away(keyfile), {}),
                ("bad line", instead(settings, "sample\n"), {}), ("no value", instead(settings, ""), {}),
                ("bad key", instead(keyfile, "short"), {}), ("bad number", contextlib.nullcontext(), dict(WEFT_KEEP="x")),
                ("lock held", held(), dict(WEFT_WAIT_SECONDS="0")), ("lock is a folder", folder(self.heads / ".lock"), {}),
                ("no commit", patch.object(self, "release", ""), {}),
                ("not root", patch.object(os, "geteuid", lambda: 1), {})]

    def test_status_before_the_state(self):
        """What is missing comes back, and the same database goes on to its second opening."""
        self.weft("backup")
        self.restore()
        self.isolation, seen, stops = "on", [], 0
        self.calls.clear()
        while seen[-1:] != ["nothing, Weft is open"]:
            for name, broken, env in self.unread():
                before = self.tree(), set(self.services)
                with self.subTest(name, after=seen[-1:]):
                    with broken, self.assertRaises((Closed, OSError)):
                        self.weft("status", **env)
                    self.assertEqual(re.findall("Next: (.*)", self.out), [server.NEXT[0][1]])
                    self.assertNotIn("restore", self.out)
                    self.assertEqual((self.tree(), set(self.services)), before)
                    stops += 1
            with contextlib.suppress(Closed):
                self.weft("status")
            self.assertNotIn(self.next, seen, "a circle")
            seen.append(self.next)
            if self.next != "nothing, Weft is open":
                self.follow(self.next)
        self.assertEqual(seen, ["isolate.sh off, then open --review", "owner for every owner who may enter, then review",
                                "open --allow-delivery", "nothing, Weft is open"])
        self.assertEqual(stops, 4 * 17)
        self.assertFalse({"replay", "install", "volume"} & {word for call in self.changes for word in call})
        self.assertTrue(self.running)

    def test_next_step_of_an_overtaken_copy(self):
        self.weft("backup")
        self.restore()
        self.witness.certify("source", self.snapshot(), sealed=False)
        self.refused("rights head unsealed", "open", "--review", tty=True)
        self.assertRegex(self.next, "^find the source")

    def test_next_step_of_a_drill(self):
        self.weft("backup")
        place, _ = self.drill()
        for unfinished, project, step in [(False, "db", "copy the receipt to the source, then empty"),
                                          (False, "asleep", "copy the receipt to the source, then empty"),
                                          (True, "db", "empty unfinished, then restore --drill"),
                                          (True, "asleep", "empty unfinished, then restore --drill"),
                                          (True, "bare", "restore --drill"), (False, "bare", "restore --drill")]:
            (place / "unfinished").touch() if unfinished else (place / "unfinished").unlink(missing_ok=True)
            self.present, self.asleep, self.isolation = project != "bare", project == "asleep", "on"
            with contextlib.suppress(Closed):
                self.weft("status", WEFT_DRILL=str(place))
            self.assertEqual((self.out.count("Next: "), self.next), (1, step))

    def test_first_witness_before_its_approval(self):
        """An installation that stopped here is complete, and nothing has to go."""
        self.witness.path.unlink()
        for path in self.witness.journals().values():
            path.unlink()
        self.present, self.ledger, self.files = False, dict(self.ledger, entries=[], head=0), {}
        self.listed = dict(container=["weft-db-1"])
        for place, name, step in [(Witness, "certify", "empty unfinished, then install. Nobody opened a copy"),
                                  (server, "approve", "seal, then open --allow-delivery")]:
            with patch.object(place, name, Mock(side_effect=KeyboardInterrupt)), self.assertRaises(KeyboardInterrupt):
                self.weft("install", WEFT_COMPANY_NAME="Example")
            self.assertEqual(self.next[:len(step)], step)
            if place is Witness:
                self.weft("empty", "unfinished", tty=True, answers=[os.uname().nodename])
        self.weft("seal")
        self.open()

    # What a restored copy may not use again.
    def test_outside_settings(self):
        path = self.home / "weft.env"
        ours = path.read_text()
        path.write_text(ours + "# mail\nWEFT_SMTP_PASSWORD=sample-value\nWEFT_LATER=sample-value\nWEFT_SMTP_HOST=\n")
        self.weft("backup")
        self.assertIn("sample-value", path.read_text())
        self.broken = "replay"
        for step in ("fails", "works"):
            with contextlib.suppress(Closed):
                self.restore()
            self.assertEqual(path.read_text(), ours + "# mail\nWEFT_SMTP_PASSWORD=\nWEFT_LATER=\nWEFT_SMTP_HOST=\n")
            self.assertNotIn("sample-value", self.out)
            self.broken = None
            if step == "fails":
                self.listed = dict(container=["weft-db-1"])
                self.isolation = "on"
                self.weft("empty", "unfinished", tty=True, answers=[os.uname().nodename])
        # The second attempt says the names again, and so does status.
        for out in (self.out, self.weft("status")):
            self.assertIn("type again only the ones you still want: WEFT_SMTP_PASSWORD WEFT_LATER WEFT_SMTP_HOST", out)

    def test_physical_copy_cannot_certify_the_source(self):
        for condition in ("pg_is_in_recovery()", "WEFT_PHYSICAL_DRILL", "pg_current_wal_insert_lsn()"):
            with patch.object(server, "sql", lambda query: "1" if condition in query else self.sql(query)):
                with self.assertRaisesRegex(Closed, "physical recovery copy"):
                    self.weft("sync")

    def test_drill_changes_no_setting(self):
        with (self.home / "weft.env").open("a") as out:
            out.write("WEFT_SMTP_PASSWORD=sample-value\n")
        self.weft("backup")
        before = self.tree()
        self.drill()
        self.untouched(before)

    def test_compose_is_checked_first(self):
        self.weft("backup")
        self.broken = "config"
        self.calls.clear()
        with self.assertRaisesRegex(Closed, "Install the Docker Compose version named in the guide"):
            self.restore()
        self.assertFalse([call for call in self.calls if call[0] == "up"], "started before the check")

    # A way in for an owner who lost it.
    def test_owner(self):
        self.opened()
        self.review["owners"][0]["active"] = True
        self.refused("interactive terminal", "owner")
        for answer in ("anna@example.org", "", "NEW OWNER"):
            self.refused("nothing changed", "owner", tty=True, answers=[answer])
        serial = self.witness.read()[0]["serial"]
        out = self.weft("owner", tty=True, answers=["olga@example.org"])
        self.assertIn("https://weft.example.org/new-owner", out)
        self.assertEqual(self.renewed, "olga")
        self.assertTrue(self.running)
        state = self.witness.read()[0]
        self.assertEqual((state["serial"], state["sealed"]), (serial + 1, False))
        self.weft("seal")
        self.weft("owner", tty=True, answers=["olga@example.org"])
        self.open()

    def test_owners_enter_one_by_one(self):
        self.weft("backup")
        self.restore()
        self.review["owners"].append(dict(OTTO))
        out = self.weft("owner", tty=True, answers=["otto@example.org"])
        self.assertIn("- Olga <olga@example.org> NOT ADMITTED", out)
        self.assertEqual([p["active"] for p in self.review["owners"]], [False, True])
        # With one of them inside, nobody else becomes the owner from here.
        self.refused("nothing changed", "owner", tty=True, answers=["NEW OWNER"])

    def test_no_owner_left(self):
        self.weft("backup")
        self.restore()
        self.refused("nothing changed", "owner", tty=True, answers=["yes"])
        out = self.weft("owner", tty=True, answers=["NEW OWNER"])
        self.assertIn("new-setup", out)
        self.assertEqual(self.witness.read()[0]["owner"], "source")
        self.admit()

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
        interval = f"{last}/{stop[:-1]}:59Z"
        with self.assertRaisesRegex(Closed, "interactive terminal"):
            self.restore("--accept-gap")
        for answers, why in [([stop, "yes"], "interval not accepted"), (["yesterday"], "use a UTC time"),
                             (["2020-01-01T00:00Z"], "the source stopped after"),
                             (["2999-01-01T00:00Z"], "the source stopped after")]:
            with self.assertRaisesRegex(Closed, why):
                self.restore("--accept-gap", tty=True, answers=answers)
        self.assertNotIn(("up", "-d", "--wait", "db"), self.calls)
        out = self.restore("--accept-gap", tty=True, answers=[stop, interval])
        self.assertIn(interval, out)
        self.assertNotIn("WARNING", out)
        self.assertFalse(self.running)
        self.assertEqual(self.replayed, self.witness.read()[1])
        for step in (lambda: None, self.admit):
            step()
            status = self.weft("status")
            self.assertRegex(status, r"Restored on \S+ without the decisions of " + interval)
            self.assertIn(f"from archive {self.archive().name[-24:]}. A person declared", status)

    def test_same_minute_is_an_interval(self):
        self.opened()
        self.age(0)
        with patch.object(server, "utc", lambda _: "T"):
            out = self.restore("--accept-gap", tty=True, answers=["", "T/T"])
        self.assertIn("(1 minutes, by the time you declared)", out)

    def test_attempt_is_not_a_recovery(self):
        self.opened()
        self.age(60)
        self.broken = "replay"
        with patch.object(server, "utc", lambda _: "T"), self.assertRaises(Closed):
            self.restore("--accept-gap", tty=True, answers=["", "T/T"])
        self.assertRegex(self.weft("status"), r"Tried on \S+, never completed, without the decisions of T/T")
        state = self.witness.read()[0]
        (self.home / "ready").write_bytes(server.encode(
            ["copy", state["serial"], state["blob"], state["generation"], RELEASE]))
        self.broken, self.review["open"] = None, True
        self.refused("unsealed", "open", "--review", tty=True)

    def test_accept_long_gap(self):
        self.opened()
        last = self.age(3 * 24 * 3600)
        stop = server.time.strftime("%Y-%m-%dT%H:%MZ", server.time.gmtime(time.time() - 60))
        interval = f"{last}/{stop[:-1]}:59Z"
        with self.assertRaisesRegex(Closed, "not accepted"):
            self.restore("--accept-gap", tty=True, answers=[stop, interval, "yes"])
        self.assertEqual(self.witness.gaps(), [])
        out = self.restore("--accept-gap", tty=True, answers=[
            stop, interval, "I WILL CHECK EVERY DECISION OF THIS INTERVAL"])
        self.assertIn("WARNING: this is far longer", out)
        self.admit()

    def test_accepted_gap_is_one_journal(self):
        self.opened()
        self.age(60)
        stop = ""
        with patch.object(server, "utc", lambda _: "T"):
            self.restore("--accept-gap", tty=True, answers=[stop, "T/T"])
        # The source was alive after all, and sent another journal.
        self.witness.certify("source", self.snapshot(), sealed=False)
        self.refused("unsealed", "open", "--review", tty=True)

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
        self.assertFalse(any(seen), "a clear copy")

    def test_leftovers(self):
        paths = [p / (LEFTOVER + "x") for p in (self.home, self.backups, self.heads, self.backups / "rights")]
        for path in paths:
            path.write_bytes(b"partial")
        self.weft("seal")
        self.assertFalse([p for p in paths if p.exists()], "leftovers")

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
        self.assertEqual(self.changes, [])

    def test_wrong_release_and_vault(self):
        self.weft("backup")
        self.calls.clear()
        self.release = "b" * 40
        with self.assertRaisesRegex(Closed, "archived release first"):
            self.restore()
        self.release = RELEASE
        text = (self.home / "weft.env").read_text()
        for before, after, why in [("VAULT_KEY=ab", "VAULT_KEY=cd", "wrong WEFT_VAULT_KEY"),
                                   ("postgres:19", "postgres:18", "needs PostgreSQL 19")]:
            (self.home / "weft.env").write_text(text.replace(before, after))
            with self.assertRaisesRegex(Closed, why):
                self.restore()
        self.assertEqual(self.changes, [])

    def test_restore_needs_room(self):
        self.weft("backup")
        self.calls.clear()
        self.disk = Mock(free=self.archive().stat().st_size, total=10**6)
        with self.assertRaisesRegex(Closed, "not enough free space beside the settings"):
            self.restore()
        self.assertEqual(self.changes, [])

    # Emptying a machine.
    def test_empty(self):
        self.opened()
        number, host = self.archive().name[-24:], os.uname().nodename
        self.listed = dict(container=["weft-db-1"], volume=["weft_db"], network=["weft_internal"])
        self.refused("interactive terminal", "empty", number)
        self.refused("Run seal first", "empty", number, tty=True)
        self.weft("seal")
        self.calls.clear()
        self.refused("nothing was removed", "empty", number, tty=True, answers=["yes"])
        head = self.witness.path.read_bytes()
        self.witness.path.unlink()
        self.refused("missing independent", "empty", number, tty=True)
        self.witness.path.write_bytes(head)
        self.refused("backup unavailable", "empty", "1" * 19 + ".weft", tty=True)
        self.assertFalse([c for c in self.calls if "rm" in c])
        self.weft("empty", number, tty=True, answers=[host])
        self.assertEqual([c for c in self.calls if "rm" in c], [
            ("docker", "container", "rm", "-f", "weft-db-1"), ("docker", "volume", "rm", "weft_db"),
            ("docker", "network", "rm", "weft_internal")])
        self.assertTrue(all("com.docker.compose.project=weft" in " ".join(call) for call in self.calls
                            if "ls" in call and "-q" not in call), "a list beyond this project")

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

    def continuous_source(self):
        self.weft("backup")
        with (self.home / "weft.env").open("a") as out:
            out.write("WEFT_PITR_REPO=/mnt/archive\nWEFT_PITR_IMAGE=weft-postgres:19-files\n")
        self.marker = self.home / "file-source"
        self.marker.write_text(json.dumps(dict(system=self.owner, writers=[])))
        self.containers = []
        self.handoff = None

        def compose(*args, env=None, **options):
            output = self.dc(*args, **options)
            if args[0] == "rm":
                self.containers = []
            if args[:2] == ("up", "--no-start") and "app" in args:
                # Compose ps --all sees even containers that never started.
                self.containers = ["app-id", "work-id", "retain-id"]
            if args[:2] == ("up", "-d") and "app" in args:
                self.handoff = (env or {}).get("WEFT_HOLD_PUBLICATIONS", "1")
            return output

        for item in (patch.object(server, "dc", compose),
                     patch.object(server, "source_identity", lambda state: dict(system=self.owner)),
                     patch.object(server, "publishers", side_effect=lambda required=False: self.containers)):
            item.start()
            self.addCleanup(item.stop)

    def interrupted_open(self):
        self.continuous_source()
        with patch.object(Witness, "certify", side_effect=OSError("read-only")):
            self.refused("Weft is CLOSED", "open", "--allow-delivery", tty=True)
        self.assertTrue(self.containers)
        self.stands([], [])
        self.assertTrue(self.witness.read()[0]["sealed"])

    def assert_open_with_file_alarm(self):
        out = self.open()
        self.assertIn("WARNING file coverage interrupted", out)
        self.assertIn("files-init --defer", out)
        self.stands(server.SERVICES, server.ROLES)
        self.assertEqual(self.handoff, "0")
        self.assertEqual(json.loads(self.marker.read_bytes()), {})
        self.refused("operator attention", "status")
        self.assertIn("WARNING file coverage interrupted", self.out)
        self.refused("file coverage interrupted", "files")
        self.refused("file coverage interrupted", "files-expire")

    def test_open_after_repairing_witness(self):
        self.interrupted_open()
        self.assert_open_with_file_alarm()

    def test_seal_then_open_after_repairing_witness(self):
        self.interrupted_open()
        self.weft("seal")
        self.assert_open_with_file_alarm()

    def test_open_after_interrupted_container_removal(self):
        self.continuous_source()
        self.open()
        self.assertEqual(self.handoff, "1")
        # A kill left the pre-removal IDs. The next seal sees no containers.
        self.services.clear()
        self.containers = []
        self.weft("seal")
        self.assert_open_with_file_alarm()

    def test_open_requires_initialization_and_good_live_bytes(self):
        self.continuous_source()
        self.marker.unlink()
        self.refused("continuous files not initialized", "open", "--allow-delivery", tty=True)
        self.marker.write_bytes(b"{}")
        (self.folder / DONE).write_bytes(b"xxxx")
        self.refused("file and record disagree", "open", "--allow-delivery", tty=True)
        self.stands([], [])
        self.assertTrue(self.witness.read()[0]["sealed"])

    def test_deferred_file_setup_keeps_alarm_until_verified(self):
        self.continuous_source()
        self.marker.unlink()
        (self.folder / ".archive").mkdir()
        repo = self.root / "archive-files"
        (repo / "restic").mkdir(parents=True)
        config = repo / "restic/config"
        config.write_bytes(b"fresh")
        with patch.object(server, "publishers_present", return_value=False), \
                patch("file_archive.mounted", side_effect=lambda *_: contextlib.nullcontext(1)), \
                patch("file_archive.Archive") as tool:
            archive = tool.return_value
            archive.path = repo
            self.assertIn("coverage pending", self.weft("files-init", "--defer"))
            archive.prepare.assert_called_once()
            archive.advance.assert_not_called()
            self.assertIn("coverage pending", self.open())
            self.assertEqual(self.handoff, "1")
            self.refused("coverage pending", "files-expire")
            config.write_bytes(b"other")
            self.refused("wrong prepared file archive", "files")
            config.write_bytes(b"fresh")
            archive.advance.side_effect = [Closed("readback failed"), {"objects": 1}]
            self.refused("readback failed", "files")
            self.refused("operator attention", "status")
            self.assertIn("coverage pending", self.out)
            self.weft("files")
            self.assertTrue(archive.advance.call_args.kwargs["prepared"])
            self.assertNotIn("pending", json.loads(self.marker.read_bytes()))
            self.assertNotIn("coverage pending", self.weft("status"))

    def test_backup_and_update_reopen_despite_file_gap(self):
        self.opened()
        marker = self.home / "file-source"
        guard = dict(system=self.owner, writers=["old"])
        publishers = ["new"]

        def inspect(required=False):
            return publishers if required or self.running else []

        with patch.object(server, "source_identity", return_value=dict(system=self.owner)), \
                patch.object(server, "publishers", side_effect=inspect), \
                patch.object(server, "dc", wraps=self.dc) as compose:
            for mode in ("nightly", "database", "replaced", "healthy"):
                if mode == "database":
                    with (self.home / "weft.env").open("a") as out:
                        out.write("WEFT_PITR_REPO=/mnt/archive\nWEFT_PITR_IMAGE=weft-postgres:19-files\n")
                for command, failure in (("backup", "pg_dump"), ("update", "pg_dump"), ("backup", None)):
                    with self.subTest(mode=mode, command=command, failure=failure):
                        if mode in ("replaced", "healthy"):
                            marker.write_text(json.dumps(guard if mode == "replaced" else dict(guard, writers=publishers)))
                        self.broken = failure
                        compose.reset_mock()
                        if failure:
                            self.refused("Weft is open again", command)
                        else:
                            self.weft(command)
                        self.stands(server.SERVICES, server.ROLES)
                        self.assertFalse(self.witness.read()[0]["sealed"])
                        interrupted = mode in ("database", "replaced")
                        self.assertEqual("WARNING file coverage interrupted" in self.out, interrupted)
                        if mode != "nightly":
                            launches = [c.kwargs.get("env") for c in compose.call_args_list
                                        if c.args[:2] == ("up", "-d")]
                            self.assertEqual(launches, [{"WEFT_HOLD_PUBLICATIONS": "0"} if interrupted else None] * 3)
                        if mode == "replaced":
                            self.assertEqual(json.loads(marker.read_bytes()), {})
                        if mode == "healthy":
                            self.assertEqual(json.loads(marker.read_bytes())["writers"], publishers)

    def test_last_handoff_survives_stop_and_repairs_only_live_rows(self):
        self.weft("seal")
        hold = self.folder / ".archive"
        hold.mkdir()
        marker = self.home / "file-source"
        marker.write_bytes(b"{}")
        path = hold / f"{DONE}.{COMPANY}"
        erased = hold / f"{HALF}.{COMPANY}"
        erased.write_bytes(b"half")
        (self.folder / DONE).rename(path)
        with patch.object(server, "publishers_present", return_value=False):
            self.refused("only copy", "files-stop")
            self.assertTrue(marker.exists() and erased.exists() and path.exists())
            path.write_bytes(b"xxxx")
            with self.assertRaisesRegex(Closed, "mismatch"):
                server.check_handoffs(hold, repair=True)
            self.assertFalse((self.folder / DONE).exists())
            path.write_bytes(b"done")
            server.check_handoffs(hold, repair=True)
            self.assertTrue((self.folder / DONE).samefile(path))
            self.assertFalse((self.folder / HALF).exists())
            self.weft("files-stop")
            self.assertFalse(marker.exists() or hold.exists())
            self.assertEqual((self.folder / DONE).read_bytes(), b"done")

    def test_backup_detects_replacement_during_restart(self):
        self.opened()
        with (self.home / "weft.env").open("a") as out:
            out.write("WEFT_PITR_REPO=/mnt/archive\nWEFT_PITR_IMAGE=weft-postgres:19-files\n")
        marker = self.home / "file-source"
        marker.write_text(json.dumps(dict(system=self.owner, writers=["old"])))
        with patch.object(server, "source_identity", return_value=dict(system=self.owner)), \
                patch.object(server, "publishers", side_effect=[["old"], [], ["new"], ["changed"]]):
            self.assertIn("WARNING file coverage interrupted", self.weft("backup"))
        self.stands(server.SERVICES, server.ROLES)
        self.assertEqual(json.loads(marker.read_bytes()), {})

    def test_stop_before_and_after_seal(self):
        self.opened()
        # A transient snapshot failure before sealing can safely resume.
        with patch.object(server, "snapshot", side_effect=[Closed("snapshot failed"), self.snapshot()]):
            self.refused("Weft is open again", "seal")
        self.stands(server.SERVICES, server.ROLES)
        # The seal is now durable. File verification and migration failures
        # must leave logins closed until the operator explicitly opens.
        (self.folder / DONE).unlink()
        self.refused("missing file", "seal")
        self.stands([], [])
        self.assertTrue(self.witness.read()[0]["sealed"])
        (self.folder / DONE).write_bytes(b"done")
        self.weft("seal")
        self.open()
        self.release, self.broken = "b" * 40, "migrate"
        self.refused("during migrate", "update")
        self.stands([], [])
        self.assertTrue(self.witness.read()[0]["sealed"])

    def test_failed_copy_stays_closed(self):
        self.broken = "pg_dump"
        self.refused("failed during", "backup")
        self.assertFalse(self.running, "opened by a failed copy")

    def test_unwritable_witness(self):
        """Weft stops, says so, and comes back once the witness can be written."""
        self.opened()
        certify = Witness.certify
        for when in ("seal", "unseal"):

            def failing(*args, sealed=True, **options):
                if sealed is (when == "seal") or when == "seal":
                    raise OSError("read-only")
                return certify(*args, sealed=sealed, **options)

            with patch.object(Witness, "certify", failing):
                self.refused("Weft is CLOSED", "backup")
            self.assertEqual(self.services, set())
            self.weft("seal")
            self.open()
            self.assertTrue(self.running)

    def test_failed_opening(self):
        self.weft("seal")
        self.broken = "-d"
        self.refused("starting services. Weft is CLOSED", "open", "--allow-delivery", tty=True)
        self.assertTrue(self.witness.read()[0]["sealed"], "not sealed")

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

    # A drill beside the open source.
    def tree(self):
        return {str(path): path.is_file() and hashlib.sha256(path.read_bytes()).hexdigest()
                for place in (self.home, self.backups, self.heads) for path in [place, *place.rglob("*")]}

    def untouched(self, before):
        after = self.tree()
        self.assertEqual([p.split("/")[-1][:20] for p in {**before, **after} if before.get(p) != after.get(p)], [])

    def drill(self, **options):
        place = self.root / "drill"
        place.mkdir(exist_ok=True)
        return place, self.restore("--drill", WEFT_DRILL=str(place), **options)

    def test_drill(self):
        self.opened()
        self.weft("sync")
        (self.backups / (LEFTOVER + "x")).write_bytes(b"of the source")
        self.devices, before = "one", self.tree()
        with (self.heads / ".lock").open("a") as other:
            fcntl.flock(other, fcntl.LOCK_EX)
            place, out = self.drill(WEFT_WAIT_SECONDS="0")
        self.assertIn("Drill passed", out)
        self.assertEqual(self.replayed, self.witness.read()[1])
        self.untouched(before)
        self.assertFalse((place / "ready").exists(), "an approval in a drill")
        receipt = json.loads((place / (COMPANY + ".tested")).read_bytes())
        self.assertAlmostEqual(receipt.pop("at"), time.time(), delta=60)
        number = self.archive().name[-24:]
        self.assertEqual(receipt, dict(archive=number, kind="drill"))
        self.assertIn(f"drill of {number}", self.weft("status", WEFT_DRILL=str(place)))
        self.untouched(before)
        # The database says it, with or without the variable.
        self.devices = None
        for command in (["open", "--review"], ["open", "--allow-delivery"], ["seal"], ["sync"], ["owner"]):
            self.refused("recovery drill", *command, tty=True, WEFT_DRILL=str(place))
            self.refused("recovery drill", *command, tty=True)
        # A person brings the receipt to the source.
        self.owner, self.mark, self.review["open"] = "source", "", False
        (self.heads / (COMPANY + ".tested")).write_bytes((place / (COMPANY + ".tested")).read_bytes())
        self.assertIn(f"drill of {number}", self.weft("status"))
        (self.heads / (COMPANY + ".tested")).write_bytes(b"")
        self.refused("attention", "status")

    def test_drill_place(self):
        self.weft("backup")
        place = dict(WEFT_DRILL=str(self.root))
        for options, env, why in [(["--drill"], {}, "wrong options"), ([], place, "wrong options"),
                                  (["--other"], place, "needs WEFT_DRILL and --drill"),
                                  (["--accept-gap"], place, "needs WEFT_DRILL and --drill")]:
            with self.assertRaisesRegex(Closed, why):
                self.restore(*options, **env)
        for place in (self.home, self.root, self.backups / "rights"):
            with self.assertRaisesRegex(Closed, "own directory"):
                self.restore("--drill", WEFT_DRILL=str(place))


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

    def test_reason_of_the_isolation(self):
        """Only isolate.sh says why it stopped, and only in its own words."""
        server.phase = "sample"
        secret, line = "PASSWORD=" + "f" * 64, "isolate: no such image here: weft-app:1"

        def said(*lines, **options):
            with self.assertRaises(Closed) as refused:
                server.run("sh", "-c", 'printf "%s\\n" "$@" >&2; exit 1', "sh", *lines, **options)
            return str(refused.exception)

        heard = dict(stderr=subprocess.PIPE)
        self.assertEqual(said(line), "failed during sample")
        self.assertEqual(said(secret, line, secret, **heard), "failed during sample: no such image here: weft-app:1")
        self.assertEqual(said("isolate: first", "isolate: last", **heard), "failed during sample: last")
        self.assertEqual(said(secret, "error: isolate: " + secret, **heard), "failed during sample")
        self.assertEqual(said("isolate: red \x1b[31m", **heard), "failed during sample: red ")
        self.assertEqual(said("isolate: " + "x" * 5000, **heard), "failed during sample: " + "x" * 300)
        with patch.object(server, "HERE", Path(tempfile.mkdtemp(dir=self.folder()))):
            script = server.HERE / "isolate.sh"
            script.write_text(f"#!/bin/sh\necho {secret} >&2\necho 'isolate: run as root' >&2\nexit 1\n")
            script.chmod(0o755)
            for call in (server.isolation, lambda: server.isolate("on", "weft-app:1")):
                with self.assertRaisesRegex(Closed, "^failed during sample: run as root$"):
                    call()

    def folder(self):
        made = tempfile.TemporaryDirectory()
        self.addCleanup(made.cleanup)
        return made.name

    def test_every_setting_is_known(self):
        """A new variable is emptied by a restore until somebody decides here."""
        again = {"WEFT_OPENWA_ORIGIN", "WEFT_AI_EXECUTOR_URL", "WEFT_AI_EXECUTOR_KEY", "WEFT_AI_EXECUTOR_TLS",
                 "WEFT_CALENDAR_CLIENT_ID", "WEFT_CALENDAR_CLIENT_SECRET", "WEFT_SMTP_HOST", "WEFT_SMTP_PORT",
                 "WEFT_SMTP_USER", "WEFT_SMTP_PASSWORD", "WEFT_SMTP_FROM", "WEFT_MAIL_ALLOWLIST",
                 "WEFT_SALES_ACCEPTANCE", "WEFT_PLUGIN_BROKER_UID", "WEFT_PITR_IMAGE", "WEFT_PITR_REPO"}
        # The operator gives these to Compose itself.
        given = {"WEFT_RELEASE", "WEFT_GATE", "WEFT_EDGE_FILE", "WEFT_PLUGIN_CORE_GID"}
        text = "".join((place / name).read_text() for place, name in [
            (server.BASE, "compose.yaml"), (server.BASE, "compose.plugins.yaml"), (server.HERE, "compose.yaml")])
        names = dict(re.findall(r"\$\{(\w+)(:\?)?", text))
        names.update(dict.fromkeys(re.findall(r'cfg(?:\.get\(|\[)"(\w+)"', Path(server.__file__).read_text())))
        self.assertEqual({name for name in names if name not in server.KEPT} - given, again)
        # Without these nothing starts, so a restore cannot empty them.
        self.assertEqual({name for name, needed in names.items() if needed} - given - server.KEPT, set())

    def test_archive_mount_before_docker(self):
        unit = configparser.ConfigParser()
        unit.read(server.HERE / "pitr/docker-mount.conf")
        mount = unit["Unit"]["RequiresMountsFor"]
        command = unit["Service"]["ExecStartPre"].split()
        self.assertEqual(command[-1], mount)
        self.assertEqual(mount, "/mnt/pgarchive")
        # A directory left on the host disk must never substitute for the mount.
        self.assertNotEqual(subprocess.run([*command[:-1], self.folder()]).returncode, 0)
        self.assertEqual(subprocess.run([*command[:-1], "/dev/shm"]).returncode, 0)

    def test_physical_archive_overlay(self):
        cfg = {"WEFT_POSTGRES_IMAGE": "postgres:19.0-bookworm",
               "WEFT_PITR_IMAGE": "weft-postgres:19-example", "WEFT_PITR_REPO": "/mnt/pgarchive"}
        with patch.multiple(server, create=True, cfg=cfg, home=Path(self.folder()), drill=False,
                            settings="weft.env", release=RELEASE, run=Mock()):
            overlay = server.HERE / "pitr/compose.yaml"
            server.dc("up", "db")
            self.assertIn(overlay, server.run.call_args.args)
            for name in ("WEFT_PITR_IMAGE", "WEFT_PITR_REPO"):
                with patch.dict(cfg, {name: ""}), self.assertRaises(Closed):
                    server.dc("up", "db")
            with patch.dict(cfg, WEFT_POSTGRES_IMAGE="postgres:18.4-bookworm"), self.assertRaises(Closed):
                server.dc("up", "db")
            with patch.object(server, "drill", True):
                server.dc("up", "db")
                self.assertNotIn(overlay, server.run.call_args.args)
            with patch.dict(cfg, WEFT_PITR_IMAGE="", WEFT_PITR_REPO=""):
                server.dc("up", "db")
                self.assertNotIn(overlay, server.run.call_args.args)

    def test_plugin_overlay(self):
        """The web and the assistants reach the launcher through the file of the test server.

        published-plugins.db.test.ts reads the same three files for what that opens."""
        calls = []
        with tempfile.TemporaryDirectory() as tmp, patch.multiple(
                server, create=True, home=Path(tmp), settings=Path(tmp) / "weft.env", release=RELEASE,
                run=lambda *args, env=None, **_: calls.append((args, env))):
            files = [Path(tmp) / "compose.yaml", Path(tmp) / "compose.override.yaml"]
            for uid, more in (("", []), ("61000", [server.BASE / "compose.plugins.yaml"])):
                with patch.object(server, "cfg", {"WEFT_PLUGIN_BROKER_UID": uid}, create=True):
                    server.dc("up", "-d", "db")
                    server.dc("up", "-d", "app")
                (database, _), *trust, (web, env) = calls
                calls.clear()
                for args in (database, web):
                    self.assertEqual([args[n + 1] for n, name in enumerate(args) if name == "-f"], files + more)
                # Compose refuses to start the web without the directory, also before there is a key.
                self.assertEqual([args for args, _ in trust],
                                 [("install", "-d", "-m", "755", server.TRUST)] if uid else [])
                self.assertEqual(env.get("WEFT_PLUGIN_CORE_GID"), "61004" if uid else None)
        overlay = (server.BASE / "compose.plugins.yaml").read_text()
        self.assertEqual(overlay.count("source: " + server.TRUST + "\n"), 1)

    def test_edge_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            server.home = Path(tmp)
            server.render()
            normal, review = [(server.home / name).read_text() for name in ("Caddyfile", "Caddyfile.review")]
        self.assertIn("reverse_proxy @assistant mcp:3000", normal)
        self.assertEqual(review.count("{$WEFT_SITE_ADDRESS} {"), 1)
        for text in ("admin off", "request>headers delete", "respond /ready 200"):
            self.assertIn(text, review)
        # One block, one gate before one destination: no route has a name.
        site = review[review.index("{$WEFT_SITE_ADDRESS} {"):review.index("http://:8081")]
        self.assertEqual(re.findall(r"^\t+(\w+)", site, re.M),
                         ["tls", "route", "basic_auth", "review", "reverse_proxy", *["header_up"] * 4])


if __name__ == "__main__":
    unittest.main()
