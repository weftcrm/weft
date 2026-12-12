# SPDX-License-Identifier: AGPL-3.0-only
"""Copy the FigCraft exports from design/identity/build/ into design/identity.

Usage: python3 publish.py

Reads design/identity/build/export/ and design/identity/build/weft-identity.figcraft.
Screens and boards go to ../screens/<name>.png at 2x, reduced to a 256-colour
palette without dithering: the screens are flat colours and text, so the
result looks the same and weighs about half. Logo files go to ../logo/ as SVG
and 2x PNG; the SVGs get a <title> so they have an accessible name. The
FigCraft file is copied to ../weft-identity.figcraft. Writes only under design/.
Only the expected exports are published: screens named NN-name@2x.png and the
four logo files in SVG and 2x PNG. Any other file in the export folder, or a
missing logo file, stops the run before anything is written. Nothing is read
or written through a symlink (paths.inside_design).
Needs Pillow.
"""

import re
import shutil
import sys

from PIL import Image

from paths import EXPORT, FIGCRAFT, IDENTITY, inside_design


SCREEN = re.compile(r"^\d\d-[a-z0-9-]+@2x\.png$")
LOGO = {f"{name}{ext}" for name in ("weft-logo-light", "weft-logo-dark", "weft-symbol", "weft-favicon")
        for ext in (".svg", "@2x.png")}


def expected_exports():
    """The export files, after checking that they are exactly what a run produces."""
    export = inside_design(EXPORT)   # refuses a symlinked build/ or build/export
    names = sorted(p.name for p in export.iterdir())
    unexpected = [f for f in names if f not in LOGO and not SCREEN.match(f)]
    missing = sorted(LOGO - set(names))
    if unexpected or missing or not any(SCREEN.match(f) for f in names):
        sys.exit(f"export folder is not one clean run: unexpected {unexpected}, missing {missing}")
    for f in names:
        if (export / f).is_symlink():
            sys.exit(f"refusing to publish a symlink: {export / f}")
    return [export / f for f in names]


def main():
    screens = inside_design(IDENTITY / "screens")
    logo = inside_design(IDENTITY / "logo")
    screens.mkdir(exist_ok=True)
    logo.mkdir(exist_ok=True)
    total = 0
    for path in expected_exports():
        f = path.name
        if f.endswith(".svg"):
            out = inside_design(logo / f)
            svg = path.read_text()
            # An accessible name for the logo: role="img" and a <title> as the first child.
            svg = re.sub(r"<svg\b([^>]*)>", r'<svg\1 role="img"><title>Weft</title>', svg, count=1)
            out.write_text(svg)
        elif f in LOGO:
            out = inside_design(logo / f.replace("@2x", ""))
            shutil.copyfile(path, out)
        else:
            out = inside_design(screens / f.replace("@2x", ""))
            im = Image.open(path).convert("RGB")
            im.quantize(256, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE).save(out, optimize=True)
        total += out.stat().st_size
    out = inside_design(IDENTITY / "weft-identity.figcraft")
    shutil.copyfile(inside_design(FIGCRAFT), out)
    total += out.stat().st_size
    print(f"{total / 1e6:.1f} MB written under {IDENTITY}")


if __name__ == "__main__":
    main()
