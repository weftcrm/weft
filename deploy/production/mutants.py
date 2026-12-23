# SPDX-License-Identifier: AGPL-3.0-only
"""Each weakening must turn the assertion of a named test red."""
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

here = Path(__file__).resolve().parent
STORAGE, SERVER = "test_storage.Guards.test_", "test_server.Machine.test_"
BOUND = "% (label.encode(), archive, index, last)"
MUTANTS = {STORAGE: [
    ("missing", 'require(path, "missing rights ledger")', "path = path or self.path"),
    ("head", "self.path.is_file()", "True"),
    ("foreign", 'label + "/" + self.company', "label", 2),
    ("old", 'require(blob == state["blob"] and', "require(True or"),
    ("rolled_back", "require(not later,", "require(True,"),
    ("rolled_back", "self.read(newest=True)", "self.read()"),
    ("chunk_end", 'raise Closed("altered, incomplete or foreign archive") from None', "break"),
    ("length", 'snapshot["head"] == state["head"] == len', 'snapshot["head"] == len'),
    ("fence", 'require(state["sealed"],', "require(True,"),
    ("binding", 'state["owner"] == owner or takeover', "True"),
    ("binding", 'snapshot["entries"][:state["head"]] == prior["entries"]', "True"),
    ("binding", 'snapshot["company"] == self.company,', "True,"),
    ("binding", 'e["operation"] != 7', "True"),
    ("declarations", 'all(d in snapshot["declarations"] for d in prior["declarations"])', "True"),
    ("history", "and not journals and", "and"),
    ("retained_journals", "[:-2]", "[:-9]"),
    ("archive", BOUND, '% (b"", archive, index, last)'),
    ("chunk_archive", BOUND, '% (label.encode(), b"", index, last)'),
    ("chunk_order", BOUND, "% (label.encode(), archive, 0, last)"),
    ("chunk_end", BOUND, "% (label.encode(), archive, index, 0)"),
], SERVER: [
    ("waiting_request", "    reviews()\n        print(\"Closed", "    require(core(\"reviews\") == \"0\", \"review pending\")\n        print(\"Closed"),
    ("unfinished_upload", "        if published:\n            raise", "        raise"),
    ("unfinished_upload", "require(not published,", "require(False,"),
    ("published_file", "        if published:\n            raise", "        if False:\n            raise"),
    ("published_file", "digest(data) == name", "True"),
    ("published_file", "len(data) == size and ", ""),
    ("full_disk_is_a_measure", "accept=(0, 10, 11, 12)", "accept=(0,)"),
    ("full_disk_is_a_measure", "accept=(0, 10, 11, 12)", "accept=range(256)"),
    ("open_unseals_first", "snapshot(), sealed=False, takeover", "snapshot(), sealed=True, takeover"),
    ("open_changes_the_owner", 'owner == state["owner"]', "True"),
    ("open_needs_a_person", '["--allow-delivery"] and sys.stdin.isatty()', '["--allow-delivery"]'),
    ("open_needs_the_same_rights", "rights(snapshot()) == rights(journal)", "True"),
    ("install_keeps_history", "require(not witness.path.exists() and not witness.journals(),", "require(True,"),
    ("stale_approval", "ready.read_bytes() == approval(state)", "True"),
    ("logins_stop", "    login(False)\n    for", "    for"),
    ("source_never_replays", "    if show_notices():\n        require(", "    if show_notices():\n        print("),
    ("disks", "require(drill or len(", "require(True or len("),
    ("unsealed_witness_stays_closed", "witness.read(sealed=True)\n            with", "witness.read(newest=True)\n            with"),
    ("accept_gap", "last - 60 < stop <= now", "True"),
    ("accept_gap", '.strip() == interval, "interval', '.strip(), "interval'),
    ("accept_gap", 'require(sys.stdin.isatty(), "--accept', 'require(True, "--accept'),
    ("accept_gap", "    witness.record_gap(", "    dict(gap="),
    ("accept_long_gap", "stop - last > LONG_GAP", "False"),
    ("accepted_gap_is_one_journal", 'gap["serial"] == state["serial"]', "True"),
    ("overdue_sync", '<= max_sync', '<= 10**12'),
    ("overdue_backup", "<= max_age", "<= 10**12"),
    ("no_clear_copy", '"-Fc", "weft", sink=entry)', '"-Fc", "weft", sink=(home / "dump").open("wb"))'),
    ("leftovers", "        sweep(home, backups, heads,", "        print(heads,"),
    ("readback", "decrypt(key, name, out, nowhere)", "pass"),
    ("damaged_archive_touches_nothing", "            with opened(name) as archive:", "            fresh()\n            with opened(name) as archive:"),
    ("wrong_release_and_vault", 'archive.read("release").decode() == release', "True"),
    ("wrong_release_and_vault", 'archive.read("vault").decode() == digest(cfg["WEFT_VAULT_KEY"].encode())', "True"),
    ("retention", "for old in others[:-(keep - 1)]", "for old in archive_names()[:-keep]"),
    ("retention", "for old in others[:-(keep - 1)]", "for old in []"),
    ("failed_copy_reopens", "        live()\n        raise Closed(reason", "        raise Closed(reason"),
    ("failed_copy_stays_closed", '        if state["sealed"]:\n            raise', "        if False:\n            raise"),
    ("no_room", "    if copy:\n        room()", "    if copy:\n        pass"),
    ("lock_waits", "time.monotonic() < until", "False"),
    ("settings_are_named", 'on line {number} of', "in"),
    ("drill", 'command == "restore" or not (home / "drill").exists()', "True"),
    ("drill", "            if drill:\n                print", "            if False:\n                print"),
    ("drill_marker_goes", "marker.unlink(missing_ok=True)", "pass"),
], "test_server.Streams.test_": [
    ("broken_dump", "code, output = process.returncode, None", "code, output = 0, None"),
    ("broken_dump", "code, output = result.returncode, result.stdout", "code, output = 0, None"),
]}


def caught(mutant):
    suite, case, before, after, *places = mutant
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
        # An assertion, or the refusal of an open that must work. Not a crash.
        reached = "FAIL: test_" + case in run.stderr or "\nstorage.Closed: " in run.stderr
        if run.returncode != 1 or not reached:
            return f"survived or crashed: {case}: {before}\n{run.stderr}"
    return None


mutants = [(suite, *mutant) for suite, items in MUTANTS.items() for mutant in items]
with ThreadPoolExecutor(4) as pool:
    problems = [problem for problem in pool.map(caught, mutants) if problem]
print(len(mutants) - len(problems), "of", len(mutants), "mutants caught")
sys.exit("\n\n".join(problems) or None)
