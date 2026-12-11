# SPDX-License-Identifier: AGPL-3.0-only
"""The whole pipeline, writing only under design/.

Usage: python3 make.py <fonts-dir> [--any-fonts]

1. tokens.py and theme.py checks: every pair of the default theme, of every
   ready theme and of the editor's proposals must pass, or nothing is built;
2. css.py writes ../weft-tokens.css;
3. generate.py writes build/weft.json;
4. figcraft-cli runs it, confined to <fonts-dir> (read) and build/ (read and write),
   and writes build/weft-identity.figcraft and build/export/;
5. publish.py copies the results into ../screens, ../logo and ../weft-identity.figcraft.

The font files must match FONT_SHA256 (the versions the committed files were
made with); --any-fonts skips that check. FIGCRAFT_CLI names the CLI if it is
not on PATH.
"""

import hashlib
import os
import subprocess
import sys
from pathlib import Path

from paths import BUILD, FIGCRAFT, SCRIPT, SOURCE, inside_design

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


def check_themes():
    from theme import INK, PRESETS, WHITE, check, dark_text_shade, derive, safer_shade
    from tokens import failures
    problems = [f"default theme: {len(failures())} pairs fail"] if failures() else []
    for name, (accent, *_rest) in PRESETS.items():
        if name != "Indigo" and check(accent)[1]:
            problems.append(f"preset {name}: {len(check(accent)[1])} pairs fail")
    for shade, label in ((safer_shade("#F2B33D"), WHITE), (dark_text_shade("#F2B33D"), INK)):
        if shade is None or failures(derive(shade, label)):
            problems.append(f"proposal {shade} with label {label} fails")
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
    problems = check_themes()
    if problems:
        sys.exit("contrast check failed:\n  " + "\n  ".join(problems))
    inside_design(BUILD).mkdir(exist_ok=True)
    py = sys.executable
    run(py, "css.py")
    run(py, "generate.py", fonts, "all")
    cli = os.environ.get("FIGCRAFT_CLI", "figcraft-cli")
    run(cli, "run", SCRIPT, "--out", inside_design(FIGCRAFT),
        "--automation-read-root", fonts, "--automation-write-root", BUILD)
    run(py, "publish.py")


if __name__ == "__main__":
    main()
