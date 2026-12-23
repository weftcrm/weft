# SPDX-License-Identifier: AGPL-3.0-only
"""Each one-line weakening must turn a specific passing assertion red."""
import subprocess
import sys
import tempfile
from pathlib import Path

here = Path(__file__).resolve().parent
mutants = [
    ("missing", "path.is_file(), \"missing rights", "True, \"missing rights"),
    ("head", "self.path.is_file()", "True"),
    ("old", 'digest(buf.getvalue()) == state["blob"]', "True"),
    ("changed", "private.write(cipher.finalize())", "pass"),
    ("fence", 'not sealed or state["sealed"]', "True"),
    ("binding", 'state["owner"] == owner', "True"),
    ("binding", 'snapshot["entries"][:state["head"]] == prior["entries"]', "True"),
    ("binding", 'snapshot["company"] == self.company,', "True,"),
    ("binding", 'e["operation"] != 7', "True"),
    ("archive", "cipher.authenticate_additional_data(label.encode())", "pass"),
    ("files", "digest(data) == name", "True"),
    ("files", "len(data) == size", "True"),
    ("failed_replay", "snapshot() == journal", "True"),
    ("failed_replay", '(home / "ready").read_bytes() == encode([owner, state["generation"], release])', "True"),
]
with tempfile.TemporaryDirectory() as tmp:
    for case, before, after in mutants:
        hits = 0
        for file in ("server.py", "storage.py", "test_storage.py"):
            code = (here / file).read_text()
            hits += code.count(before)
            (Path(tmp) / file).write_text(code.replace(before, after))
        assert hits == (2 if case == "archive" else 1), before
        run = subprocess.run([sys.executable, "-B", "test_storage.py", "Guards.test_" + case],
                             cwd=tmp, capture_output=True, text=True)
        if run.returncode != 1 or "FAIL: test_" + case not in run.stderr:
            sys.exit("Mutant survived or did not reach assertion: " + before + "\n" + run.stderr)
        print("Caught", case)
