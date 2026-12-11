# SPDX-License-Identifier: AGPL-3.0-only
"""How a company's action colour becomes the accent/* tokens (the theme editor's rule).

Given one colour chosen by the company, Weft derives every accent token, then
checks each pair. Mixing is per sRGB channel; steps of 2 % until a target holds.
"""

from contrast import mix, ratio
from tokens import COLOR

LIGHT_BGS = [COLOR[k][0] for k in ("bg/surface", "bg/chrome", "bg/select")]
DARK_BGS = [COLOR[k][1] for k in ("bg/surface", "bg/chrome", "bg/raised")]
INK_DARK = "#1B1B21"


def _until(base, toward, test):
    for i in range(0, 51):
        c = mix(base, toward, i / 50)
        if test(c):
            return c, i / 50
    return mix(base, toward, 1), 1.0


def derive(accent):
    """Return (tokens, report). tokens: name -> (light, dark)."""
    white = ratio("#FFFFFF", accent)
    dark_ink = ratio(INK_DARK, accent)
    on = "#FFFFFF" if white >= 4.5 else INK_DARK
    # Fill variants: darker on hover/press when text is white, lighter when text is dark
    toward = "#000000" if on == "#FFFFFF" else "#FFFFFF"
    hover_l = mix(accent, toward, 0.12)
    pressed_l = mix(accent, toward, 0.24)
    hover_d = mix(accent, "#FFFFFF", 0.10) if on == "#FFFFFF" else hover_l
    pressed_d = mix(accent, "#000000", 0.10) if on == "#FFFFFF" else pressed_l
    soft_l = mix(accent, "#FFFFFF", 0.90)
    soft_d = mix(accent, COLOR["bg/surface"][1], 0.80)
    # Accent used as text: darken on light surfaces, lighten on dark ones, until 4.5:1 everywhere
    text_l, _ = _until(accent, "#000000", lambda c: min(ratio(c, b) for b in LIGHT_BGS + [soft_l]) >= 4.5)
    text_d, _ = _until(accent, "#FFFFFF", lambda c: min(ratio(c, b) for b in DARK_BGS + [soft_d]) >= 4.5)
    # Focus ring: the accent itself when it reaches 3:1 on the surfaces, else the text variant
    ring_l = accent if min(ratio(accent, b) for b in LIGHT_BGS) >= 3 else text_l
    ring_d = text_d
    tokens = {
        "accent/default": (accent, accent),
        "accent/hover": (hover_l, hover_d),
        "accent/pressed": (pressed_l, pressed_d),
        "accent/soft": (soft_l, soft_d),
        "accent/text": (text_l, text_d),
        "accent/on": (on, on),
        "focus/ring": (ring_l, ring_d),
    }
    report = {
        "white_on_accent": white,
        "dark_on_accent": dark_ink,
        "accent_as_text_light": min(ratio(accent, b) for b in LIGHT_BGS),
        "text_light": text_l,
        "text_dark": text_d,
    }
    return tokens, report


def safer_shade(accent):
    """The nearest darker shade that keeps white text at 4.5:1 (the editor's first proposal)."""
    c, _ = _until(accent, "#000000", lambda c: ratio("#FFFFFF", c) >= 4.5)
    return c


PRESETS = {
    # key (design file mode): (accent, font, text size, radius). Display names are UI strings, see LABELS.
    "Indigo": ("#4F5BD5", "Inter", "Normal", 6),
    "Sober": ("#3D4451", "IBM Plex Sans", "Compact", 4),
    "Warm": ("#B4532A", "Nunito", "Normal", 10),
}

# Preset names are translated like any other UI string.
LABELS = {
    "Indigo": {"it": "Indaco", "en": "Indigo"},
    "Sober": {"it": "Sobrio", "en": "Sober"},
    "Warm": {"it": "Caldo", "en": "Warm"},
}

# Text size: one factor on every size and line height, rounded to 0.5 px.
SIZE_FACTORS = {"Normal": 1.0, "Compact": 0.92, "Large": 1.12}


def scaled(px, mode):
    return round(px * SIZE_FACTORS[mode] * 2) / 2


if __name__ == "__main__":
    for name, (acc, *_r) in PRESETS.items():
        t, r = derive(acc)
        print(name, {k: v for k, v in t.items()}, {k: (round(v, 2) if isinstance(v, float) else v) for k, v in r.items()})
    y = "#F2B33D"
    t, r = derive(y)
    print("giallo", t, r, "safer:", safer_shade(y), round(ratio("#FFFFFF", safer_shade(y)), 2))
