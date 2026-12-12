# SPDX-License-Identifier: AGPL-3.0-only
"""Where the scripts may write or delete: under design/ only, never through a symlink.

Every script that writes a file takes its destination from inside_design(),
and every folder the build empties goes through empty_dir(). Both work on the
path as written (made absolute, not resolved) and refuse it when it is outside
design/ or when any part of it below design/, the target included, is a
symlink: a link could send a write or a delete to another folder, even one
under design/ such as screens/. Intermediate files go to
design/identity/build/, which git ignores.
"""

import os
import shutil
import stat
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
    """The absolute path, if it is under design/ and no part of it below design/ is a symlink; else stop."""
    p = Path(os.path.abspath(path))     # lexical: ".." is folded, symlinks are not followed
    if p != DESIGN and DESIGN not in p.parents:
        sys.exit(f"refusing to write outside {DESIGN}: {p}")
    cur = DESIGN
    for part in p.relative_to(DESIGN).parts:
        cur = cur / part
        if cur.is_symlink():
            sys.exit(f"refusing to write or delete through a symlink: {cur}")
    return p


def empty_dir(path):
    """Delete the folder at path and everything in it, then create it empty.

    Refuses (and deletes nothing) when the folder or any parent below design/
    is a symlink, or when it exists and is not a folder. rmtree works on the
    unresolved path, and it removes links found inside as links.
    """
    p = inside_design(path)
    try:
        mode = os.lstat(p).st_mode
    except FileNotFoundError:
        mode = None
    if mode is not None:
        if not stat.S_ISDIR(mode):
            sys.exit(f"refusing to empty {p}: it is not a folder")
        shutil.rmtree(p)
    p.mkdir()
    return p
