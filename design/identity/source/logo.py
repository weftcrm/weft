# SPDX-License-Identifier: AGPL-3.0-only
"""Writes the logo files of design/identity/logo: SVG, and PNG at a large size.

Usage: python3 logo.py

Every file has square corners and a solid background from edge to edge. The
shapes are the outlines of JetBrains Mono Bold, so no font is needed. The PNGs
are drawn at SS times their size and reduced, which gives smooth edges.
The favicon is also the icon of the web app (apps/web/app/icon.svg).
Writes only the files named in FILES and that icon. Needs Pillow.
"""

import re

from PIL import Image, ImageDraw

from paths import DESIGN, IDENTITY, inside_design

SS = 4

# The ">" and "weft" outlines, in the units of the 64 px drawing.
MARK = (
    "M4.864 57.956L4.864 50.596L23.424 42.02Q24.704 41.444 25.952 41.06Q27.2 40.676 27.904 40.484Q27.2 40"
    ".356 25.92 39.972Q24.64 39.588 23.424 39.076L4.864 30.436L4.864 22.948L33.536 36.452L33.536 44.452Z"
)
WORD = (
    "M6.528 61.54L1.024 26.34L7.36 26.34L10.496 47.908Q10.752 49.892 10.944 52.196Q11.136 54.5 11.264 56."
    "036Q11.328 54.5 11.52 52.196Q11.712 49.892 12.096 47.908L15.936 26.34L22.592 26.34L26.304 47.908Q26."
    "688 49.892 26.912 52.228Q27.136 54.564 27.264 56.1Q27.392 54.564 27.552 52.228Q27.712 49.892 28.032 "
    "47.908L31.232 26.34L37.376 26.34L31.744 61.54L23.488 61.54L20.16 39.844Q19.84 38.052 19.584 35.716Q1"
    "9.328 33.38 19.2 31.908Q19.136 33.38 18.816 35.716Q18.496 38.052 18.24 39.844L14.784 61.54ZM57.639 6"
    "2.18Q53.159 62.18 49.831 60.452Q46.503 58.724 44.679 55.556Q42.855 52.388 42.855 48.1L42.855 39.78Q4"
    "2.855 35.492 44.679 32.324Q46.503 29.156 49.831 27.428Q53.159 25.7 57.639 25.7Q62.055 25.7 65.351 27"
    ".428Q68.647 29.156 70.471 32.26Q72.295 35.364 72.295 39.524L72.295 45.924L50.535 45.924L50.535 48.35"
    "6Q50.535 51.94 52.391 53.764Q54.247 55.588 57.639 55.588Q60.135 55.588 61.895 54.724Q63.655 53.86 63"
    ".975 52.196L71.911 52.196Q71.079 56.74 67.175 59.46Q63.271 62.18 57.639 62.18ZM50.535 39.524L50.535 "
    "40.74L64.615 40.676L64.615 39.46Q64.615 35.812 62.823 33.828Q61.031 31.844 57.639 31.844Q54.119 31.8"
    "44 52.327 33.86Q50.535 35.876 50.535 39.524ZM89.55 61.54L89.55 38.372L79.886 38.372L79.886 31.14L89."
    "55 31.14L89.55 24.932Q89.55 20.324 92.622 17.572Q95.694 14.82 100.75 14.82L111.054 14.82L111.054 21."
    "86L100.942 21.86Q99.406 21.86 98.478 22.724Q97.55 23.588 97.55 25.06L97.55 31.14L111.054 31.14L111.0"
    "54 38.372L97.55 38.372L97.55 61.54ZM137.845 61.54Q132.917 61.54 130.005 58.692Q127.093 55.844 127.09"
    "3 50.98L127.093 33.572L117.365 33.572L117.365 26.34L127.093 26.34L127.093 16.42L135.157 16.42L135.15"
    "7 26.34L149.173 26.34L149.173 33.572L135.157 33.572L135.157 50.788Q135.157 52.324 136.021 53.316Q136"
    ".885 54.308 138.421 54.308L148.853 54.308L148.853 61.54Z"
)
WORD_X = 65

INDIGO, WHITE = "#4F5BD5", "#FFFFFF"

# name: width, height, PNG width, background, mark colour, word colour or None, mark height or None
FILES = {
    "weft-logo-light": (280, 112, 2240, WHITE, INDIGO, "#1B1B21", None),
    "weft-logo-dark": (280, 112, 2240, "#11131F", "#8F98F5", "#E6E6EA", None),
    "weft-symbol": (64, 64, 1024, WHITE, INDIGO, None, 30),
    "weft-favicon": (64, 64, 1024, INDIGO, WHITE, None, 27),
}


def contours(d):
    """The closed outlines of a path made of absolute M, L, H, V, Q and Z, as points."""
    out, cur, x, y = [], [], 0.0, 0.0
    for op, args in re.findall(r"([MLHVQZ])([^MLHVQZ]*)", d):
        n = [float(v) for v in re.findall(r"-?\d*\.?\d+", args)]
        if op == "M":
            x, y = n
            cur = [(x, y)]
            out.append(cur)
        elif op == "L":
            for i in range(0, len(n), 2):
                x, y = n[i], n[i + 1]
                cur.append((x, y))
        elif op == "H":
            x = n[-1]
            cur.append((x, y))
        elif op == "V":
            y = n[-1]
            cur.append((x, y))
        elif op == "Q":
            for i in range(0, len(n), 4):
                cx, cy, ex, ey = n[i:i + 4]
                for s in range(1, 33):
                    t = s / 32
                    cur.append(((1 - t) ** 2 * x + 2 * t * (1 - t) * cx + t * t * ex,
                                (1 - t) ** 2 * y + 2 * t * (1 - t) * cy + t * t * ey))
                x, y = ex, ey
    return out


def box(shapes):
    xs = [x + dx for cs, dx in shapes for c in cs for x, _ in c]
    ys = [y for cs, _ in shapes for c in cs for _, y in c]
    return min(xs), min(ys), max(xs), max(ys)


def area(c):
    return sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(c, c[1:] + c[:1]))


def write(name, spec):
    w, h, px, back, mark, word, mark_h = spec
    parts = [(MARK, 0, mark)] + ([(WORD, WORD_X, word)] if word else [])
    shapes = [(contours(d), dx) for d, dx, _ in parts]
    x0, y0, x1, y1 = box(shapes)
    k = mark_h / (y1 - y0) if mark_h else 1
    ox, oy = w / 2 - k * (x0 + x1) / 2, h / 2 - k * (y0 + y1) / 2   # the drawing in the exact middle
    body = "".join(f'<path transform="matrix({k:.4f} 0 0 {k:.4f} {ox + k * dx:.3f} {oy:.3f})" d="{d}" fill="{c}"/>'
                   for d, dx, c in parts)
    svg = (f'<svg width="{w}" height="{h}" viewBox="0 0 {w} {h}" fill="none" xmlns="http://www.w3.org/2000/svg" role="img">'
           f'<title>Weft</title><rect width="{w}" height="{h}" fill="{back}"/>{body}</svg>\n')
    inside_design(IDENTITY / "logo" / f"{name}.svg").write_text(svg)
    z = px / w * SS
    im = Image.new("RGB", (px * SS, round(h * z)), back)
    for (cs, dx), (_, _, colour) in zip(shapes, parts):
        mask = Image.new("1", im.size, 0)
        draw = ImageDraw.Draw(mask)
        # Counters (holes) turn the other way from the outer outline: draw them last, empty.
        outer = area(max(cs, key=lambda c: abs(area(c)))) > 0
        for c in sorted(cs, key=lambda c: (area(c) > 0) != outer):
            draw.polygon([((ox + k * (x + dx)) * z, (oy + k * y) * z) for x, y in c],
                         fill=1 if (area(c) > 0) == outer else 0)
        im.paste(colour, (0, 0), mask)
    im.resize((px, round(h * px / w)), Image.Resampling.LANCZOS).save(
        inside_design(IDENTITY / "logo" / f"{name}.png"), optimize=True)
    return svg


def main():
    for name, spec in FILES.items():
        svg = write(name, spec)
        if name == "weft-favicon":
            (DESIGN.parent / "apps" / "web" / "app" / "icon.svg").write_text(svg)


if __name__ == "__main__":
    main()
