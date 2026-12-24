# SPDX-License-Identifier: AGPL-3.0-only
"""Each weakening must turn the assertion of a named test red."""
import re
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

here = Path(__file__).resolve().parent
STORAGE, SERVER = "test_storage.Guards.test_", "test_server.Machine.test_"
BOUND = "% (label.encode(), archive, index, last)"
MUTANTS = {STORAGE: [
    ("missing", 'require(path, "missing rights ledger")', "path = path or self.path",
     'does not match "altered or unreadable rights ledger'),
    ("head", "self.path.is_file()", "True",
     'does not match "invalid independent rights head'),
    ("foreign", 'label + "/" + self.company', "label",
     "Closed not raised : expected: invalid independent", 2),
    ("old", 'require(blob == state["blob"] and', "require(True or",
     "Closed not raised : expected: stale"),
    ("rolled_back", "require(not later,", "require(True,",
     "Closed not raised : expected: newer rights journal"),
    ("rolled_back", "self.read(newest=True)", "self.read()",
     "Closed not raised : expected: prefix"),
    ("chunk_end", 'raise Closed("altered, incomplete or foreign archive") from None', "break",
     "is not None"),
    ("length", 'snapshot["head"] == state["head"] == len', 'snapshot["head"] == len',
     "Closed not raised : expected: stale rights head"),
    ("fence", 'require(state["sealed"],', "require(True,",
     "Closed not raised : expected: unsealed"),
    ("binding", 'state["owner"] == owner or takeover', "True",
     "Closed not raised : expected: live source"),
    ("binding", 'snapshot["entries"][:state["head"]] == prior["entries"]', "True",
     "Closed not raised : expected: prefix"),
    ("binding", 'snapshot["company"] == self.company,', "True,",
     "Closed not raised : expected: company"),
    ("binding", 'e["operation"] != 7', "True",
     'does not match "rights prefix changed'),
    ("declarations", 'all(d in snapshot["declarations"] for d in prior["declarations"])', "True",
     "Closed not raised : expected: prefix"),
    ("history", "and not journals and", "and",
     "Closed not raised : expected: existing rights history"),
    ("retained_journals", "[:-2]", "[:-9]",
     "Lists differ: [1, 2, 3, 4, 5, 6] != [4, 5, 6]"),
    ("archive", BOUND, '% (b"", archive, index, last)',
     "another name"),
    ("chunk_archive", BOUND, '% (label.encode(), b"", index, last)',
     "is not None"),
    ("chunk_order", BOUND, "% (label.encode(), archive, 0, last)",
     "is not None"),
    ("chunk_end", BOUND, "% (label.encode(), archive, index, 0)",
     "is not None"),
], SERVER: [
    ("unfinished_upload", "        if published:\n            raise", "        raise",
     "missing file"),
    ("unfinished_upload", "require(not published,", "require(False,",
     "missing file in the archive"),
    ("published_file", "        if published:\n            raise", "        if False:\n            raise",
     "Closed not raised : expected: missing file"),
    ("published_file", "digest(data) == name", "True",
     "Closed not raised : expected: disagree"),
    ("published_file", "len(data) == size and ", "",
     "Closed not raised : expected: disagree"),
    ("full_disk_is_a_measure", "accept=(0, 10, 11, 12)", "accept=(0,)",
     "code 10"),
    ("full_disk_is_a_measure", "accept=(0, 10, 11, 12)", "accept=range(256)",
     "code 1"),
    ("open_unseals_first", "snapshot(), sealed=False, takeover", "snapshot(), sealed=True, takeover",
     "opened under a seal"),
    ("open_changes_the_owner", 'require(owner == state["owner"],', "require(True,",
     'does not match "only the live source may certify rights'),
    ("open_needs_a_person", " and sys.stdin.isatty(),", ",",
     "Closed not raised : expected: interactive terminal"),
    ("open_needs_the_same_rights", "rights(snapshot()) == rights(journal)", "True",
     'does not match "rights prefix changed. Weft is CLOSED. Repair'),
    ("install_keeps_history", "require(not witness.path.exists() and not witness.journals(),", "require(True,",
     "Lists differ: [('docker', 'volume', 'ls'"),
    ("stale_approval", "ready.read_bytes() == approval(state)", "True",
     "Closed not raised : expected: stale recovery approval"),
    ("unsealed_witness_stays_closed", "witness.read(sealed=True)\n            with", "witness.read(newest=True)\n            with",
     "Closed not raised : expected: unsealed"),
    ("accept_gap", '.strip() == interval, "interval', '.strip(), "interval',
     "Closed not raised : expected: interval not accepted"),
    ("accept_gap", 'require(sys.stdin.isatty(), "--accept', 'require(True, "--accept',
     "nobody expected: When did the source stop? UTC, as 2030-01-3"),
    ("accept_long_gap", "stop - last > LONG_GAP", "False",
     "Closed not raised : expected: not accepted"),
    ("overdue_sync", "<= max_sync", "<= 10**12",
     "Closed not raised : expected: attention"),
    ("overdue_backup", "<= max_age", "<= 10**12",
     "Closed not raised : expected: attention"),
    ("leftovers", "        sweep(home, backups, heads,", "        print(heads,",
     "leftovers"),
    ("readback", "decrypt(key, name, out, nowhere)", "pass",
     "Closed not raised : expected: altered"),
    ("damaged_archive_touches_nothing", "            with opened(name) as archive:", """            fresh()
            with opened(name) as archive:""",
     "Lists differ: [('docker', 'volume', 'ls'"),
    ("wrong_release_and_vault", 'archive.read("release").decode() == release', "True",
     "Closed not raised : expected: archived release first"),
    ("wrong_release_and_vault", 'archive.read("vault").decode() == digest(cfg["WEFT_VAULT_KEY"].encode())', "True",
     "Closed not raised : expected: wrong WEFT_VAULT_KEY"),
    ("retention", "for old in others[:-(keep - 1)]", "for old in archive_names()[:-keep]",
     "'2222222222222222222' unexpectedly found in"),
    ("retention", "for old in others[:-(keep - 1)]", "for old in []",
     "Tuples differ: (4, '9999999999999999999') != (2, '9999999999"),
    ("waiting_request", '    if found["requests"]:', "    if False:",
     "'2 privacy request(s) wait' not found in"),
    ("failed_count_reopens", """        print("WARNING the waiting work and requests could not be counted")
        return False""", "        raise",
     "failed during review"),
    ("nightly_backup_reopens", 'command == "backup" and was_open', "False",
     "Lists differ: [] != ['app', 'edge', 'mcp', 'retain', 'work']"),
    ("unfinished_upload_needs_no_room", " if published or (folder / name).is_file())", ")",
     "not enough free space for a backup"),
    ("failed_measure", """        print("WARNING the disk could not be measured")
        return False""", "        raise",
     'does not match "sample'),
    ("failed_measure", """                witness.certify(owner, snapshot(), sealed=False)
                require(measure(), "the rights are synchronized, and the disk was not measured")
""", """                require(measure(), "the rights are synchronized, and the disk was not measured")
                witness.certify(owner, snapshot(), sealed=False)
""",
     "4 != 5", True),
    ("source_never_replays", 'c if c.isprintable() else "?"', "c",
     "'Check the sample?[2J' not found in"),
    ("disks", "require(drill or len(", "require(True or len(",
     'does not match "check Docker storage and external mounts'),
    ("logins_stop", "    login()\n    for", "    for",
     "a login works"),
    ("review_opens_only_the_web", "login(*REVIEW_ROLES)", "login(*ROLES)",
     "Lists differ: ['assistant', 'business', 'indexer', 'jobs', '"),
    ("review_opens_only_the_web", "require(review or not reviewing(),", "require(True,",
     "Closed not raised : expected: review of this restored copy is not closed"),
    ("review_opens_only_the_web", "    if reviewing():\n", "    if False:\n",
     "Lists differ: ['app', 'edge', 'mcp', 'retain', 'work'] != ['"),
    ("review_opens_only_the_web", 'command != "update" or not reviewing()', "True",
     "Closed not raised : expected: close the review"),
    ("review_is_for_a_restored_copy", "require(reviewing() or not review,", "require(True,",
     "Closed not raised : expected: no review to do"),
    ("review_is_for_a_restored_copy", 'require(reviewing(), "no review', 'require(True, "no review',
     "nobody expected: Type CLOSE THE REVIEW: "),
    ("review_defaults", '("cancel", "release"), "cancel") ==', '("cancel", "release"), "release") ==',
     "{'enter': [], 'release': ['message: a', 'timer: b']} != {'re"),
    ("review_defaults", 'or ["nobody"]', 'or ["all"]',
     "{'enter': ['anna', 'bruno'], 'release': []} != {'release': ["),
    ("review_choices", "enter = [people[int(n) - 1] for n in answer]", "enter = people",
     "{'enter': ['anna', 'bruno'], 'release': ['timer: b']} != {'r"),
    ("review_stays_open", '.strip() == "CLOSE THE REVIEW"', ".strip()",
     "Closed not raised : expected: no such person|review stays open"),
    ("review_stays_open", "        if was_open:\n            live()", "        pass",
     "Lists differ: [] != ['app', 'edge']"),
    ("review_needs_an_owner", 'require(found["owner"],', "require(True,",
     "nobody expected: 2 message: a: cancel or release? [cancel]: "),
    ("review_needs_an_owner", 'if found["codes"]:', "if False:",
     "'no recovery codes' not found in"),
    ("owner", '.strip() == person["email"]', ".strip()",
     "Closed not raised : expected: no such owner|nothing changed"),
    ("owner", 'witness.certify(owner, snapshot(), sealed=state["sealed"])', "pass",
     "Tuples differ: (4, False) != (5, False)"),
    ("owner", 'require(sys.stdin.isatty(), "owner', 'require(True, "owner',
     "nobody expected: Which owner needs a new sign-in? Number: "),
    ("no_owner_left", '.strip() == "NEW OWNER"', ".strip()",
     "Closed not raised : expected: nothing changed"),
    ("accept_gap", "last <= stop < now + 60", "True",
     "nobody expected: Type the interval to accept it: "),
    ("accept_gap", "witness.record_gap(dict(completed=attempt,", "dict(dict(completed=attempt,",
     "Regex didn't match: 'Restored on"),
    ("same_minute_is_an_interval", "stop = max(stop, last + 1)", "pass",
     "'(1 minutes, by the time you declared)' not found in"),
    ("attempt_is_not_a_recovery", 'any(done and gap["serial"]', 'any(gap["serial"]',
     'does not match "missing file'),
    ("accepted_gap_is_one_journal", 'gap["serial"] == state["serial"]', "True",
     'does not match "missing or stale recovery approval, run seal '),
    ("no_clear_copy", '"-Fc", "weft", sink=entry)', '"-Fc", "weft", sink=(home / "dump").open("wb"))',
     "a clear copy"),
    ("wrong_release_and_vault", "require(archived == major(),", "require(True,",
     "Closed not raised : expected: needs PostgreSQL 19"),
    ("restore_needs_room", "require(shutil.disk_usage(home).free > needed,", "require(True,",
     "Closed not raised : expected: not enough free space beside the settings"),
    ("empty", "    with opened(name):", "    if True:",
     "nobody expected: Type the name of this machine"),
    ("empty", "    state, _ = witness.read(newest=True)\n    with", "    state = dict(sealed=True, at=0)\n    with",
     "nobody expected: Type the name of this machine"),
    ("empty", '"label=com.docker.compose.service=app").strip()', '"label=com.docker.compose.service=app") and False',
     'does not match "Weft is open here. Run seal first'),
    ("empty", '.strip() == host, "nothing', '.strip(), "nothing',
     "Closed not raised : expected: nothing was removed"),
    ("empty", '"--filter", PROJECT, "--format"', '"--filter", "name=weft_", "--format"',
     "a list beyond this project"),
    ("failed_copy_reopens", '        live()\n        raise Closed(why + ". Weft', '        raise Closed(why + ". Weft',
     "False is not true"),
    ("unwritable_witness", 'raise Closed(f"{reason(error)}. {RESUME}") from None', "serve()",
     'does not match "failed during snapshot. Weft is open again, a'),
    ("failed_opening", """        offline()
        witness.certify(owner, snapshot())
        raise Closed(f""", "        raise Closed(f",
     "not sealed"),
    ("drill", '((home if drill else heads) / ".lock")', '(heads / ".lock")',
     "another Weft command is still running, try again later"),
    ("drill", "        if drill:\n            sweep(home)", "        if False:\n            sweep(home)",
     "Lists differ: ['.weft-x'] != []"),
    ("drill", "return (home if drill else heads) /", "return heads /",
     "Lists differ: ['11111111-1111-4111-8'] != []"),
    ("drill", "encode(dict(receipt, at=int(time.time())))", 'b""',
     "Expecting value: line 1 column 1 (char 0)"),
    ("drill", "sql(f\"comment on database weft is '{DRILL_MARK}'\")", "pass",
     'does not match "rights head unsealed, final source sync requi'),
    ("drill", 'require(not drill or (command in ("restore", "status", "empty") and not gap),', "require(True,",
     'does not match "rights head unsealed, final source sync requi'),
    ("drill", "                return\n            if attempt", "                pass\n            if attempt",
     "an approval in a drill"),
    ("drill_place", "require(not any(home == p", "require(True or not any(home == p",
     "Closed not raised : expected: own directory"),
    ("drill_place", 'require(drill == ("--drill" in options) or', "require(True or",
     'does not match "WEFT_DRILL needs its own directory'),
    ("failed_copy_stays_closed", '        if state["sealed"]:\n            raise', "        if False:\n            raise",
     "opened by a failed copy"),
    ("no_room", "    if copy:\n        room()", "    if copy:\n        pass",
     "Closed not raised : expected: not enough free space"),
    ("lock_waits", "time.monotonic() < until", "False",
     "another Weft command is still running, try again later"),
    ("settings_are_named", "on line {number} of", "in",
     "Regex didn't match: 'line \\\\d+ of weft.env' not found in"),
], "test_server.Streams.test_": [
    ("broken_dump", "code, output = process.returncode, None", "code, output = 0, None",
     "Closed not raised"),
    ("broken_dump", "code, output = result.returncode, result.stdout", "code, output = 0, None",
     "Closed not raised"),
]}


def caught(mutant):
    suite, case, before, after, why, *places = mutant
    with tempfile.TemporaryDirectory() as tmp:
        hits = 0
        for file in ("server.py", "storage.py", "test_server.py", "test_storage.py"):
            code = (here / file).read_text()
            if file in ("server.py", "storage.py"):
                hits += code.count(before)
                code = code.replace(before, after)
            (Path(tmp) / file).write_text(code)
        if hits != (places or [1])[0]:
            return f"{hits} places to change: {before}"
        run = subprocess.run([sys.executable, "-B", "-m", "unittest", suite + case],
                             cwd=tmp, capture_output=True, text=True)
        # The last error is the one the test saw. A crash or another refusal is
        # not a proof, so every mutant says which words must be there.
        seen = re.findall(r"^\w[\w.]*(?:Error|Closed): .*$", run.stderr, re.M)
        reached = seen[-1] if seen else "nothing"
        if run.returncode != 1 or why not in reached:
            return f"survived or failed for another reason: {case}: {before}\n  {reached}"
    return None


mutants = [(suite, *mutant) for suite, items in MUTANTS.items() for mutant in items]
with ThreadPoolExecutor(4) as pool:
    problems = [problem for problem in pool.map(caught, mutants) if problem]
print(len(mutants) - len(problems), "of", len(mutants), "mutants caught")
sys.exit("\n\n".join(problems) or None)
