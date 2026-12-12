# SPDX-License-Identifier: AGPL-3.0-only
"""How a company's action colour becomes the accent/* tokens (the theme editor's rule).

Given one colour chosen by the company, Weft derives every accent token, then
checks each pair. Mixing is per sRGB channel; steps of 2 % until a target holds.
"""

import math

from contrast import mix, ratio
from tokens import COLOR, PAIRS, MIN, failures

WHITE, INK = "#FFFFFF", "#1B1B21"
MODES = ("light", "dark")


def _bg(name, mode):
    return COLOR[name][0 if mode == "light" else 1]


def _targets(token):
    """The backgrounds a token is checked against in PAIRS, with the minimum."""
    return [(bg, MIN[kind]) for fg, bg, kind in PAIRS if fg == token and not bg.startswith("accent/")]


def _passes(c, token, mode, extra=()):
    return all(ratio(c, _bg(bg, mode)) >= m for bg, m in _targets(token)) and all(ratio(c, x) >= m for x, m in extra)


def _until(base, toward, test):
    """The first colour from base toward `toward`, in 2 % steps, that passes test."""
    for i in range(0, 51):
        c = mix(base, toward, i / 50)
        if test(c):
            return c
    return mix(base, toward, 1)


def derive(accent, on=None):
    """One company colour -> the seven accent tokens, name -> (light, dark).

    Light mode keeps the chosen colour as it is. Dark mode keeps it too, unless
    it is too dark to see on the dark surfaces (under 3:1): then it is lightened
    in 2 % steps until it reaches 3:1. `on` forces the label colour (the editor
    uses it to show what the person asked for); by default it is white or
    #1B1B21, whichever contrasts more with the fill. The result is not checked
    here: check_pairs() in tokens.py is the one validator.
    """
    out = {k: [None, None] for k in ("accent/default", "accent/hover", "accent/pressed", "accent/soft",
                                     "accent/text", "accent/on", "focus/ring")}
    for i, mode in enumerate(MODES):
        if mode == "light":
            default = accent
        else:
            default = _until(accent, WHITE, lambda c: _passes(c, "accent/default", "dark"))
        label = on or (WHITE if ratio(WHITE, default) >= ratio(INK, default) else INK)
        away = "#000000" if label == WHITE else WHITE     # the direction that adds contrast with the label
        if mode == "light":
            hover = mix(default, away, 0.12)
            pressed = mix(default, away, 0.24)
        else:
            # On dark surfaces hover lightens by 10 % and pressed darkens by 10 %. When the
            # lighter hover would drop the label under 4.5:1, both move away from the label
            # instead (12 % and 24 %), as in light mode.
            lighter = mix(default, WHITE, 0.10)
            if ratio(label, lighter) >= 4.5 and ratio(label, mix(default, "#000000", 0.10)) >= 4.5:
                hover, pressed = lighter, mix(default, "#000000", 0.10)
            else:
                hover, pressed = mix(default, away, 0.12), mix(default, away, 0.24)
        soft = mix(default, WHITE, 0.90) if mode == "light" else mix(default, _bg("bg/surface", "dark"), 0.80)
        toward = "#000000" if mode == "light" else WHITE
        text = _until(default, toward, lambda c: _passes(c, "accent/text", mode, [(soft, 4.5)]))
        ring = default if _passes(default, "focus/ring", mode) else text
        for k, v in (("accent/default", default), ("accent/hover", hover), ("accent/pressed", pressed),
                     ("accent/soft", soft), ("accent/text", text), ("accent/on", label), ("focus/ring", ring)):
            out[k][i] = v
    return {k: tuple(v) for k, v in out.items()}


def check(accent, on=None):
    """Derive, then validate: (tokens, failing rows)."""
    t = derive(accent, on)
    return t, failures(t)


def nearest_passing(accent, on):
    """The nearest shade of `accent` whose whole set passes the validator with this label.

    Searches darker and lighter at once, in 2 % steps, so it finds a shade on
    whichever side helps (white text needs darker fills, dark text may need
    lighter ones). On a tie, white text takes the darker shade and dark text the
    lighter one. None when no shade on either side passes.
    """
    sides = ("#000000", WHITE) if on == WHITE else (WHITE, "#000000")
    for i in range(0, 51):
        for toward in sides:
            c = mix(accent, toward, i / 50)
            if not check(c, on)[1]:
                return c
    return None


def safer_shade(accent):
    """First proposal: keep white text, nearest shade (usually darker) that passes every pair."""
    return nearest_passing(accent, WHITE)


def dark_text_shade(accent):
    """Second proposal: dark text, nearest shade that passes every pair."""
    return nearest_passing(accent, INK)


def correction(accent, on=None):
    """What the editor shows for a colour: the validator's verdict and the fixes.

    Returns a dict:
      bad       failing rows of the validator (empty: nothing to fix, Apply allowed);
      can_apply True only when bad is empty; Apply, its shortcut and the
                confirmation's final button all read it;
      proposals 0 to 2 (shade, label) pairs, each already passing the validator:
                white text first (recommended), then dark text. Missing ones are
                left out; with none, the editor says so and asks for another colour.
    """
    t = derive(accent, on)
    bad = failures(t)
    proposals = []
    if bad:
        for label in (WHITE, INK):
            c = nearest_passing(accent, label)
            if c is not None and not failures(derive(c, label)) and (c, label) not in proposals:
                proposals.append((c, label))
    return {"tokens": t, "bad": bad, "can_apply": not bad, "proposals": proposals}


PRESETS = {
    # key (design file mode): (accent, font, text size, radius). Display names are UI strings, see LABELS.
    "Indigo": ("#4F5BD5", "Inter", "Normal", 6),
    "Sober": ("#3D4451", "IBM Plex Sans", "Compact", 4),
    "Warm": ("#B4532A", "Nunito", "Large", 10),
}

# Preset names are translated like any other UI string.
LABELS = {
    "Indigo": {"it": "Indaco", "en": "Indigo"},
    "Sober": {"it": "Sobrio", "en": "Sober"},
    "Warm": {"it": "Caldo", "en": "Warm"},
}

# Text size: one factor on every font size and line height.
SIZE_FACTORS = {"Normal": 1.0, "Compact": 0.92, "Large": 1.12}
MIN_SIZE = 11        # px: no text is smaller, whatever the factor
MIN_LINE = 1.25      # line height is at least 1.25 x the font size


def _half(v):
    """Round to the nearest 0.5 px, halves up (as CSS round(nearest, ..., 0.5px))."""
    return math.floor(v * 2 + 0.5) / 2


def scaled_style(size, line, mode):
    """(font size, line height) for a text style at a company text size.

    size = max(11, round(size x factor, 0.5)); line = max(round(line x factor, 0.5),
    round(size x 1.25, 0.5)). Only text changes: control heights, paddings and gaps
    stay the same. css.py writes the same rule in CSS.
    """
    f = SIZE_FACTORS[mode]
    s = max(MIN_SIZE, _half(size * f))
    return s, max(_half(line * f), _half(s * MIN_LINE))


if __name__ == "__main__":
    for name, (acc, *_r) in PRESETS.items():
        t, bad = check(acc)
        print(name, "failures:", len(bad), {k: v for k, v in t.items()})
    y = "#F2B33D"
    for label, shade in (("white", safer_shade(y)), ("dark", dark_text_shade(y))):
        t, bad = check(shade, WHITE if label == "white" else INK)
        print("yellow ->", label, shade, "failures:", len(bad))
    t, bad = check(y, WHITE)
    print("yellow as asked (white text):", [(m, f, b, round(r, 2)) for m, f, b, _k, r, _ok in bad])
