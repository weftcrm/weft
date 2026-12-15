# SPDX-License-Identifier: AGPL-3.0-only
"""Writes the reference answers of the derivation rule and the contrast validator.

The app's TypeScript port (packages/theme) and the database's copy
(weft.theme_failure_count) must give the same answers. This script writes
what this Python reference answers to packages/theme/test/python-reference.json;
the parity test of packages/theme compares the port with it. Format the file
with `pnpm exec biome format --write packages/theme/test/python-reference.json`
after writing it.

Run from anywhere: python3 design/identity/source/parity.py
"""

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from contrast import mix, ratio  # noqa: E402
from make import EDGE_COLOURS  # noqa: E402
from theme import (INK, PRESETS, SIZE_FACTORS, WHITE, check, correction, dark_text_shade,  # noqa: E402
                   derive, safer_shade, scaled_style)
from tokens import TYPE, WORKSPACE, check_pairs, failures  # noqa: E402

OUT = Path(__file__).resolve().parents[3] / "packages" / "theme" / "test" / "python-reference.json"

# The yellow of the drawn warning, and the proposals the screens show.
YELLOWS = ["#F2B33D", "#FFD43B", "#E8C547", "#FACC15"]


def rows(overrides=None):
    return [[m, fg, bg, k, r, ok] for m, fg, bg, k, r, ok in check_pairs(overrides)]


def tokens(t):
    return {k: list(v) for k, v in t.items()}


def grid():
    """A spread of colours across the cube, the same every run."""
    out = []
    for r in range(0, 256, 51):
        for g in range(0, 256, 85):
            for b in range(0, 256, 85):
                out.append(f"#{r:02X}{g:02X}{b:02X}")
    return out


def main():
    ref = {
        "mix": [[a, b, t, mix(a, b, t)] for a, b in (("#4F5BD5", "#FFFFFF"), ("#F2B33D", "#000000"),
                                                     ("#010203", "#FEFDFC"), ("#7F7F7F", "#808080"))
                for t in [i / 50 for i in range(51)] + [0.12, 0.24, 0.10, 0.90, 0.80]],
        "ratio": [[a, b, ratio(a, b)] for a in ("#FFFFFF", "#1B1B21", "#777777", "#4F5BD5")
                  for b in ("#000000", "#16161A", "#EEF0FC", "#F2B33D")],
        "default": rows(),
        "workspace": rows(WORKSPACE),
        "palette": tokens(WORKSPACE),
        "presets": {name: {"accent": acc, "font": font, "size": size, "radius": radius,
                           "tokens": tokens(derive(acc)), "failures": len(check(acc)[1])}
                    for name, (acc, font, size, radius) in PRESETS.items()},
        "yellow": {"white": safer_shade("#F2B33D"), "dark": dark_text_shade("#F2B33D")},
        "corrections": [],
        "grid": [],
        "scaled": [[name, size, line, mode, list(scaled_style(size, line, mode))]
                   for name, size, line, *_r in TYPE for mode in SIZE_FACTORS],
    }
    for colour in EDGE_COLOURS + YELLOWS:
        for on in (None, WHITE, INK):
            fix = correction(colour, on)
            ref["corrections"].append({
                "accent": colour,
                "on": on,
                "tokens": tokens(fix["tokens"]),
                "bad": [[m, fg, bg, r] for m, fg, bg, _k, r, _ok in fix["bad"]],
                "canApply": fix["can_apply"],
                "proposals": [list(p) for p in fix["proposals"]],
            })
    for colour in grid():
        for on in (None, WHITE, INK):
            t = derive(colour, on)
            ref["grid"].append({"accent": colour, "on": on, "tokens": tokens(t), "failures": len(failures(t))})
    OUT.write_text(json.dumps(ref, indent=1) + "\n")
    print(f"wrote {OUT}")


if __name__ == "__main__":
    main()
