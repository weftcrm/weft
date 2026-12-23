# SPDX-License-Identifier: AGPL-3.0-only
"""The whole pipeline, writing only under design/.

Usage: python3 make.py <fonts-dir> [--any-fonts]

1. checks, or nothing is built: the validator on the default theme and every
   ready theme; the editor's correction flow on EDGE_COLOURS (every proposal
   passes, Apply follows the validator, the warning is complete with two, one
   or no proposals); the icon notices in NOTICE and the README; a self-test
   that emptying a folder through a symlink stops and deletes nothing;
2. css.py writes ../weft-tokens.css;
3. generate.py writes build/weft.json, which must have no text under 11 px;
4. figcraft-cli runs it into build/export/, emptied first (never through a
   symlink: if build/ or build/export is a link, the run stops), confined to <fonts-dir> (read) and build/ (read and write),
   and writes build/weft-identity.figcraft and build/export/;
5. publish.py copies the results into ../screens and ../weft-identity.figcraft;
6. logo.py writes ../logo and the icon of the web app.

The font files must match FONT_SHA256 (the versions the committed files were
made with); --any-fonts skips that check. FIGCRAFT_CLI names the CLI if it is
not on PATH.
"""

import hashlib
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

from paths import BUILD, EXPORT, FIGCRAFT, SCRIPT, SOURCE, empty_dir, inside_design

FONT_SHA256 = {
    "inter/extras/ttf/Inter-Regular.ttf": "40d692fce188e4471e2b3cba937be967878f631ad3ebbbdcd587687c7ebe0c82",
    "inter/extras/ttf/Inter-Medium.ttf": "97ad806f526e41546d46365bb3a393145f75b7b1568913db74549ad8b8dba872",
    "inter/extras/ttf/Inter-SemiBold.ttf": "78a843fade9d4612a5567302fb595b56976eb5fcebf4fea5a5912d638bafcde3",
    "inter/extras/ttf/Inter-Bold.ttf": "288316099b1e0a47a4716d159098005eef7c0066921f34e3200393dbdb01947f",
    "jbm/fonts/ttf/JetBrainsMono-Medium.ttf": "31c92d01a8a08528b718a43addf0ad3df0af2ca4b7b3290a452f70f358e14d3d",
    "jbm/fonts/ttf/JetBrainsMono-SemiBold.ttf": "1b3bfa1ed5665a4ce3f9feb68d2d4e40e70bf8b4b7d9a3edd418f321b4e166a0",
    "jbm/fonts/ttf/JetBrainsMono-Bold.ttf": "5590990c82e097397517f275f430af4546e1c45cff408bde4255dad142479dcb",
    "extra/Nunito[wght].ttf": "bb55a5ca5c2042335b3991af27c4d0705d0ef41cac6164ac737fd8f2a1e85207",
    "extra/IBMPlexSans[wdth,wght].ttf": "3b031aa4216174205bd8471f88a49b91f093169e9e87bd5262242bc5967fe2e3",
    "extra/Geist[wght].ttf": "73894e0448cae90a92b6c2f8732b7bb9acb7b94c418bff559dad4a18e1de9659",
}


def check_fonts(fonts):
    bad = []
    for rel, want in FONT_SHA256.items():
        p = fonts / rel
        if not p.is_file():
            bad.append(f"missing {rel}")
        elif hashlib.sha256(p.read_bytes()).hexdigest() != want:
            bad.append(f"different file {rel}")
    return bad


# Colours the theme editor must handle: the drawn example, a grey that fails by a hair,
# very light, very dark, pure yellow, pure red, pure green, pure blue.
EDGE_COLOURS = ["#F2B33D", "#777777", "#F5F5F5", "#FFFFFF", "#0A0A0A", "#000000",
                "#FFFF00", "#FF0000", "#00FF00", "#0000FF"]

# The exact copyright lines of the icon notices (Lucide's LICENSE at 0.460.0, Feather's at v4.29).
NOTICE_LINES = [
    "Copyright (c) for portions of Lucide are held by Cole Bemis 2013-2022 as part of Feather (MIT). "
    "All other copyright (c) for Lucide are held by Lucide Contributors 2022.",
    "Copyright (c) 2013-2023 Cole Bemis",
]


def check_themes():
    """The one validator on the default theme, every ready theme and the editor's correction flow."""
    from extra import warning_text
    from theme import PRESETS, WHITE, check, correction, derive
    from tokens import failures
    problems = [f"default theme: {len(failures())} pairs fail"] if failures() else []
    for name, (accent, *_rest) in PRESETS.items():
        if name != "Indigo" and check(accent)[1]:
            problems.append(f"preset {name}: {len(check(accent)[1])} pairs fail")
    for colour in EDGE_COLOURS:
        for on in (None, WHITE):
            fix = correction(colour, on)
            if fix["can_apply"] != (not fix["bad"]):
                problems.append(f"{colour}: Apply not bound to the validator")
            if not fix["bad"]:
                continue
            for shade, label in fix["proposals"]:
                if failures(derive(shade, label)):
                    problems.append(f"{colour}: proposal {shade} with label {label} fails")
            # The warning must be complete with every number of proposals, down to none.
            for n in range(len(fix["proposals"]), -1, -1):
                try:
                    warning_text(colour, on, dict(fix, proposals=fix["proposals"][:n]))
                except Exception as e:  # noqa: BLE001 - report every failing case, then stop
                    problems.append(f"{colour}: warning with {n} proposals: {e}")
    return problems


def check_notices():
    """NOTICE and the README carry the icon notices word for word."""
    problems = []
    for path in (SOURCE.parent.parent.parent / "NOTICE", SOURCE.parent / "README.md"):
        text = " ".join(path.read_text().split())
        problems += [f"{path.name}: missing {line[:40]}..." for line in NOTICE_LINES if line not in text]
    return problems


def check_text_floor(script):
    """No text node in the FigCraft script is under 11 px."""
    small = []

    def walk(node):
        if isinstance(node, dict):
            size = node.get("props", {}).get("fontSize") if node.get("type") == "text" else None
            if isinstance(size, (int, float)) and size < 11:
                small.append(f"{node.get('text', '')!r} at {size} px")
            for v in node.values():
                walk(v)
        elif isinstance(node, list):
            for v in node:
                walk(v)

    walk(json.loads(script.read_text()))
    return [f"text under 11 px: {t}" for t in small]


def prepare_build(export=EXPORT):
    """build/ exists and the export folder is empty: only this run's files can be published.

    Stops, deleting nothing, if build/ or the export folder is a symlink (paths.empty_dir).
    """
    inside_design(BUILD).mkdir(exist_ok=True)
    empty_dir(export)


def self_test_symlinks():
    """The cleanup must never delete through a symlink.

    Under build/ (inside design/, ignored by git) it makes a sentinel folder
    with a file, then a symlink to it, and asks prepare_build() to empty the
    link, as if build/export were that link; then a path that only passes
    through the link. Both must stop the run and leave the sentinel file in
    place. Returns the problems found.
    """
    problems = []
    base = inside_design(BUILD / f"self-test-{os.getpid()}")
    base.mkdir(parents=True)
    sentinel = base / "sentinel"
    sentinel.mkdir()
    keep = sentinel / "keep.txt"
    keep.write_text("must survive\n")
    link = base / "export"
    os.symlink(sentinel, link, target_is_directory=True)
    try:
        for case in (link, link / "inner"):
            try:
                prepare_build(case)
                problems.append(f"emptying {case.relative_to(BUILD)} through a symlink did not stop the run")
            except SystemExit:
                pass
            if not keep.is_file():
                problems.append(f"emptying {case.relative_to(BUILD)} deleted a file through a symlink")
                break
    finally:
        if os.path.islink(link):
            os.unlink(link)          # the link itself, never its target
        shutil.rmtree(base)           # a real folder: holds the sentinel only
    return problems


def run(*args):
    print("$", " ".join(str(a) for a in args))
    subprocess.run([str(a) for a in args], check=True, cwd=SOURCE)


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    if not args:
        sys.exit(__doc__)
    fonts = Path(args[0]).resolve()
    if "--any-fonts" not in sys.argv:
        bad = check_fonts(fonts)
        if bad:
            sys.exit("fonts do not match the pinned versions (see README, or pass --any-fonts):\n  " + "\n  ".join(bad))
    problems = check_themes() + check_notices() + self_test_symlinks()
    if problems:
        sys.exit("check failed:\n  " + "\n  ".join(problems))
    prepare_build()
    py = sys.executable
    run(py, "css.py")
    run(py, "generate.py", fonts, "all")
    problems = check_text_floor(SCRIPT)
    if problems:
        sys.exit("check failed:\n  " + "\n  ".join(problems))
    cli = os.environ.get("FIGCRAFT_CLI", "figcraft-cli")
    run(cli, "run", SCRIPT, "--out", inside_design(FIGCRAFT),
        "--automation-read-root", fonts, "--automation-write-root", BUILD)
    run(py, "publish.py")
    run(py, "logo.py")


if __name__ == "__main__":
    main()
