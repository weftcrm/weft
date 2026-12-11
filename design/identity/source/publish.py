# SPDX-License-Identifier: AGPL-3.0-only
"""Copy FigCraft exports into design/identity, light enough for the repository.

Usage: python3 publish.py <export-dir> [figcraft-file]

Screens and boards go to ../screens/<name>.png at 2x, reduced to a 256-colour
palette without dithering: the screens are flat colours and text, so the
result looks the same and weighs about half. Logo files go to ../logo/ as SVG
and 2x PNG; the SVGs get a <title> so they have an accessible name. The
FigCraft file, if given, is copied to ../weft-identity.figcraft.
Needs Pillow.
"""

import os
import re
import shutil
import sys

from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    src = sys.argv[1]
    screens, logo = os.path.join(ROOT, "screens"), os.path.join(ROOT, "logo")
    os.makedirs(screens, exist_ok=True)
    os.makedirs(logo, exist_ok=True)
    total = 0
    for f in sorted(os.listdir(src)):
        path = os.path.join(src, f)
        if f.endswith(".svg"):
            out = os.path.join(logo, f)
            with open(path) as src_svg:
                svg = src_svg.read()
            # An accessible name for the logo: role="img" and a <title> as the first child.
            svg = re.sub(r"<svg\b([^>]*)>", r'<svg\1 role="img"><title>Weft</title>', svg, count=1)
            with open(out, "w") as out_svg:
                out_svg.write(svg)
        elif f.startswith("weft-"):
            out = os.path.join(logo, f.replace("@2x", ""))
            shutil.copyfile(path, out)
        elif f.endswith("@2x.png"):
            out = os.path.join(screens, f.replace("@2x", ""))
            im = Image.open(path).convert("RGB")
            im.quantize(256, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE).save(out, optimize=True)
        else:
            continue
        total += os.path.getsize(out)
    if len(sys.argv) > 2:
        out = os.path.join(ROOT, "weft-identity.figcraft")
        shutil.copyfile(sys.argv[2], out)
        total += os.path.getsize(out)
    print(f"{total / 1e6:.1f} MB written under {ROOT}")


if __name__ == "__main__":
    main()
