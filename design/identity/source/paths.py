# SPDX-License-Identifier: AGPL-3.0-only
"""Where the scripts may write: under design/ only.

Every script that writes a file resolves its destination with inside_design(),
which refuses anything outside design/ (symlinks resolved first). Intermediate
files go to design/identity/build/, which git ignores.
"""

import sys
from pathlib import Path

SOURCE = Path(__file__).resolve().parent
IDENTITY = SOURCE.parent
DESIGN = IDENTITY.parent
BUILD = IDENTITY / "build"
EXPORT = BUILD / "export"
SCRIPT = BUILD / "weft.json"
FIGCRAFT = BUILD / "weft-identity.figcraft"


def inside_design(path):
    """The resolved path, if it is under design/; otherwise stop with an error."""
    p = Path(path).resolve()
    if p != DESIGN and DESIGN not in p.parents:
        sys.exit(f"refusing to write outside {DESIGN}: {p}")
    return p
