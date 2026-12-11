# SPDX-License-Identifier: AGPL-3.0-only
"""Copy the FigCraft exports from design/identity/build/ into design/identity.

Usage: python3 publish.py

Reads design/identity/build/export/ and design/identity/build/weft-identity.figcraft.
Screens and boards go to ../screens/<name>.png at 2x, reduced to a 256-colour
palette without dithering: the screens are flat colours and text, so the
result looks the same and weighs about half. Logo files go to ../logo/ as SVG
and 2x PNG; the SVGs get a <title> so they have an accessible name. The
FigCraft file is copied to ../weft-identity.figcraft. Writes only under design/.
Needs Pillow.
"""

import re
import shutil

from PIL import Image

from paths import EXPORT, FIGCRAFT, IDENTITY, inside_design


def main():
    screens = inside_design(IDENTITY / "screens")
    logo = inside_design(IDENTITY / "logo")
    screens.mkdir(exist_ok=True)
    logo.mkdir(exist_ok=True)
    total = 0
    for path in sorted(EXPORT.iterdir()):
        f = path.name
        if f.endswith(".svg"):
            out = inside_design(logo / f)
            svg = path.read_text()
            # An accessible name for the logo: role="img" and a <title> as the first child.
            svg = re.sub(r"<svg\b([^>]*)>", r'<svg\1 role="img"><title>Weft</title>', svg, count=1)
            out.write_text(svg)
        elif f.startswith("weft-"):
            out = inside_design(logo / f.replace("@2x", ""))
            shutil.copyfile(path, out)
        elif f.endswith("@2x.png"):
            out = inside_design(screens / f.replace("@2x", ""))
            im = Image.open(path).convert("RGB")
            im.quantize(256, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE).save(out, optimize=True)
        else:
            continue
        total += out.stat().st_size
    out = inside_design(IDENTITY / "weft-identity.figcraft")
    shutil.copyfile(FIGCRAFT, out)
    total += out.stat().st_size
    print(f"{total / 1e6:.1f} MB written under {IDENTITY}")


if __name__ == "__main__":
    main()
