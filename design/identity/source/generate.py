# SPDX-License-Identifier: AGPL-3.0-only
"""Builds the FigCraft script for design/identity from tokens.py, theme.py, parts.py and the screens.

Usage: python3 generate.py <fonts-dir> [only,keys|all] [--no-export]
Writes design/identity/build/weft.json. Unless --no-export, the script also
exports every screen (2x PNG) and the logo (SVG, 2x PNG) to design/identity/build/export/
in the same FigCraft run. make.py runs the whole pipeline.
"""

import sys

from paths import EXPORT, SCRIPT, inside_design

import lib
from lib import cmd, ref
from tokens import COLOR, HUES
from theme import derive, PRESETS, SIZE_FACTORS, scaled_style

ARGS = [a for a in sys.argv[1:] if not a.startswith("--")]
FONTS = ARGS[0] if ARGS else "fonts"
ONLY = ARGS[1].split(",") if len(ARGS) > 1 and ARGS[1] not in ("", "all") else None
OUT = inside_design(SCRIPT)
EXPORT_DIR = None if "--no-export" in sys.argv else inside_design(EXPORT)

# ---------------------------------------------------------------- fonts (loaded for this session only)
for f in [
    "inter/extras/ttf/Inter-Regular.ttf", "inter/extras/ttf/Inter-Medium.ttf",
    "inter/extras/ttf/Inter-SemiBold.ttf", "inter/extras/ttf/Inter-Bold.ttf",
    "jbm/fonts/ttf/JetBrainsMono-Medium.ttf", "jbm/fonts/ttf/JetBrainsMono-Bold.ttf",
    "jbm/fonts/ttf/JetBrainsMono-SemiBold.ttf",
    "extra/Nunito[wght].ttf", "extra/IBMPlexSans[wdth,wght].ttf", "extra/Geist[wght].ttf",
]:
    cmd("text.loadFont", {"path": f"{FONTS}/{f}"})

# ---------------------------------------------------------------- variables
# Theme: what a company may change. Modes = ready themes + one custom example.
GIALLO = "#F2B33D"
theme_modes = ["Indigo", "Sober", "Warm", "Custom"]
cmd("variable.createCollection", {"name": "Theme", "modes": theme_modes})

accent_sets = {}
for m in theme_modes:
    if m == "Indigo":
        # The default theme is tuned by hand (tokens.py) and passes the same checks.
        accent_sets[m] = {k: v for k, v in COLOR.items() if k.startswith("accent/") or k == "focus/ring"}
    elif m == "Custom":
        # The contrast-warning example: yellow with the white text the person asked for.
        # The same derivation as any colour; the validator then reports what fails.
        accent_sets[m] = derive(GIALLO, on="#FFFFFF")
    else:
        accent_sets[m] = derive(PRESETS[m][0])

for key in ["accent/default", "accent/hover", "accent/pressed", "accent/soft", "accent/text", "accent/on", "focus/ring"]:
    short = key.replace("accent/", "").replace("focus/", "")
    for li, mode in ((0, "light"), (1, "dark")):
        cmd("variable.create", {"collection": "Theme", "name": f"theme/{mode}/{short}", "type": "color",
                                "values": {m: accent_sets[m][key][li] for m in theme_modes}})

RAD = {"Indigo": 6, "Sober": 4, "Warm": 10, "Custom": 6}
for role, fn in [("xs", lambda b: max(b - 2, 0)), ("sm", lambda b: b), ("md", lambda b: b + 2), ("lg", lambda b: b * 2)]:
    cmd("variable.create", {"collection": "Theme", "name": f"radius/{role}", "type": "number",
                            "values": {m: fn(RAD[m]) for m in theme_modes}})
cmd("variable.create", {"collection": "Theme", "name": "font/sans", "type": "string",
                        "values": {"Indigo": "Inter", "Sober": "IBM Plex Sans", "Warm": "Nunito", "Custom": "Inter"}})

# Size: the company's text size. Every text style binds its size and line height here.
cmd("variable.createCollection", {"name": "Size", "modes": list(SIZE_FACTORS)})
for st, (px, line, _w, _t) in lib.STYLES.items():
    for i, field in enumerate(("size", "line")):
        cmd("variable.create", {"collection": "Size", "name": f"type/{st}/{field}", "type": "number",
                                "values": {m: scaled_style(px, line, m)[i] for m in SIZE_FACTORS}})

# Color: light and dark. Accent tokens alias the theme.
cmd("variable.createCollection", {"name": "Color", "modes": ["Light", "Dark"]})
for name, (light, dark) in COLOR.items():
    if name.startswith("accent/") or name == "focus/ring":
        short = name.replace("accent/", "").replace("focus/", "")
        values = {"Light": {"alias": f"theme/light/{short}"}, "Dark": {"alias": f"theme/dark/{short}"}}
    else:
        values = {"Light": light, "Dark": dark}
    cmd("variable.create", {"collection": "Color", "name": name, "type": "color", "values": values})
for hue, (lb, lt, db, dt) in HUES.items():
    cmd("variable.create", {"collection": "Color", "name": f"hue/{hue}/bg", "type": "color", "values": {"Light": lb, "Dark": db}})
    cmd("variable.create", {"collection": "Color", "name": f"hue/{hue}/text", "type": "color", "values": {"Light": lt, "Dark": dt}})
# Helpers for the editor's Chiaro / Scuro switch: the active segment follows the mode.
for name, (light, dark) in {"editor/seg-light": ("#FFFFFF", "#00000000"), "editor/seg-dark": ("#00000000", "#2C2C34"),
                            "editor/ink-light": ("#1B1B21", "#A0A0AB"), "editor/ink-dark": ("#5B5B66", "#E6E6EA")}.items():
    cmd("variable.create", {"collection": "Color", "name": name, "type": "color", "values": {"Light": light, "Dark": dark}})
for name, (light, dark) in {"shadow/popover": ("#10101A1A", "#00000080"), "shadow/dialog": ("#10101A3D", "#000000B3"),
                            "shadow/drag": ("#10101A33", "#000000B3")}.items():
    cmd("variable.create", {"collection": "Color", "name": name, "type": "color", "values": {"Light": light, "Dark": dark}})

# ---------------------------------------------------------------- pages and screens
import build  # noqa: E402  (builds into lib.SCRIPT)

build.build(ONLY)

# ---------------------------------------------------------------- exports (same session: the loaded fonts are used)
if EXPORT_DIR:
    for r, formats in lib.EXPORTS:
        for f in formats:
            setting = {"size": "2x", "format": "png", "suffix": ""} if f == "png" else {"size": "1x", "format": f, "suffix": ""}
            cmd("export.add", {"ids": [r], "setting": setting})
    EXPORT_DIR.mkdir(parents=True, exist_ok=True)
    cmd("file.exportLayers", {"ids": [r for r, _ in lib.EXPORTS], "dir": str(EXPORT_DIR)})
OUT.parent.mkdir(parents=True, exist_ok=True)
lib.save(str(OUT))
print(f"{len(lib.SCRIPT)} steps -> {OUT}")
