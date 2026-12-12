# SPDX-License-Identifier: AGPL-3.0-only
"""Weft base parts, drawn the same way in every screen.

Each function returns a node tree for lib.emit_tree. Colours are token names;
radii are radius roles (xs, sm, md, lg) bound to the company theme.
"""

from lib import fr, tx, icon, ellipse, rect, grow, V

# ---------------------------------------------------------------- focus ring and shadows
def focus_fx():
    """2 px ring outside, 2 px gap in the surface colour (two spread shadows).

    FigCraft paints later effects on top, so the 4 px ring comes first and the
    2 px gap is painted over its inner half.
    """
    effects = [
        {"type": "dropShadow", "color": "#4F5BD5", "offset": [0, 0], "radius": 0, "spread": 4},
        {"type": "dropShadow", "color": "#FFFFFF", "offset": [0, 0], "radius": 0, "spread": 2},
    ]
    bind = {"effects/0/color": "focus/ring", "effects/1/color": "bg/surface"}
    return effects, bind


def shadow(kind):
    spec = {"popover": ([0, 4], 12, -2), "dialog": ([0, 16], 48, -8), "drag": ([0, 8], 24, -6)}[kind]
    effects = [{"type": "dropShadow", "color": "#10101A1A", "offset": spec[0], "radius": spec[1], "spread": spec[2]}]
    return effects, {"effects/0/color": "shadow/" + kind}


# ---------------------------------------------------------------- small parts
def kbd(key, tone="muted"):
    if tone == "on-accent":
        return fr("kbd", h=18, pad=[0, 5], r="xs", fill="accent/hover", ch=[tx(key, "mono", "accent/on")], main="center")
    return fr("kbd", h=18, pad=[0, 5], r="xs", fill="bg/surface", stroke="line/strong",
              ch=[tx(key, "mono", "text/secondary")], main="center")


def keys(*ks, tone="muted"):
    if len(ks) == 1:
        return kbd(ks[0], tone)
    return fr("keys", gap=3, ch=[kbd(k, tone) for k in ks])


def button(label, variant="secondary", ic=None, k=None, h=32, focus=False, disabled=False, sh=None, size="body-strong"):
    fills = {"primary": "accent/default", "secondary": "bg/surface", "ghost": None, "danger": "danger/solid", "soft": "accent/soft"}
    inks = {"primary": "accent/on", "secondary": "text/primary", "ghost": "text/secondary", "danger": "danger/on", "soft": "accent/text"}
    ink = inks[variant]
    ch = []
    if ic:
        ch.append(icon(ic, 16, ink))
    if label:
        ch.append(tx(label, size, ink))
    if k:
        ch.append(keys(*k.split(" "), tone="on-accent" if variant == "primary" else "muted"))
    bind = {}
    eff = None
    fill = fills[variant]
    if focus:
        eff, bind = focus_fx()
        fill = fill or "bg/surface"  # a ring needs a filled shape, else the shadow follows the glyphs
    node = fr(f"button/{variant}", h=h, pad=[0, 12 if label else 8], gap=8, r="sm", fill=fill,
              stroke="line/strong" if variant == "secondary" else None, ch=ch, main="center",
              effects=eff, bind=bind, opacity=0.45 if disabled else None, sh=sh)
    return node


def icon_button(ic, label=None, h=32):
    return fr("icon-button", h=h, w=h, r="sm", stroke="line/strong", fill="bg/surface", main="center",
              ch=[icon(ic, 16, "text/secondary")])


HUE_DOT = True


def badge(label, hue, dot=True):
    ch = []
    if dot:
        ch.append(ellipse("dot", 6, f"hue/{hue}/text"))
    ch.append(tx(label, "small-strong", f"hue/{hue}/text"))
    return fr(f"badge/{hue}", h=20, pad=[0, 7], gap=5, r="xs", fill=f"hue/{hue}/bg", ch=ch)


# Avatar initials use a text style, so they follow the company text size and never go under 11 px.
AVATAR_STYLE = {20: "label", 24: "label", 28: "label", 32: "small", 36: "body-strong", 48: "title", 56: "title-lg"}


def avatar(initials, hue="indigo", size=24):
    return fr("avatar", w=size, h=size, r=999, fill=f"hue/{hue}/bg", main="center",
              ch=[tx(initials, AVATAR_STYLE[size], f"hue/{hue}/text", weight=600)])


def checkbox(on=False, mixed=False):
    if on or mixed:
        return fr("checkbox/on", w=16, h=16, r="xs", fill="accent/default", main="center",
                  ch=[icon("check" if on else "x", 12, "accent/on", sw=2.2)] if on else [rect("dash", 8, 2, "accent/on", r=1)])
    return fr("checkbox/off", w=16, h=16, r="xs", fill="bg/surface", stroke="line/control")


def chip(label, active=False, ic=None, removable=False, dashed=False, k=None):
    ch = []
    if ic:
        ch.append(icon(ic, 14, "accent/text" if active else "text/secondary"))
    ch.append(tx(label, "small-strong" if active else "small", "accent/text" if active else "text/secondary"))
    if removable:
        ch.append(icon("x", 12, "accent/text" if active else "text/muted", sw=2))
    if k:
        ch.append(kbd(k))
    if dashed:
        return fr("chip/add", h=26, pad=[0, 8], gap=6, r="sm", stroke="line/strong", dashes=[3, 3], ch=ch)
    return fr("chip/active" if active else "chip", h=26, pad=[0, 8], gap=6, r="sm",
              fill="accent/soft" if active else "bg/subtle", ch=ch)


def input_(placeholder, ic="search", k=None, w=None, sh=None, focus=False, value=None, h=32, fill="bg/surface"):
    ch = []
    if ic:
        ch.append(icon(ic, 16, "text/muted"))
    ch.append(tx(value or placeholder, "body", "text/primary" if value else "text/muted", sh="fill"))
    if k:
        ch.append(keys(*k.split(" ")))
    eff, bind = (focus_fx() if focus else (None, {}))
    return fr("input" + ("/focus" if focus else ""), h=h, w=w, sh=sh, pad=[0, 10], gap=8, r="sm", fill=fill,
              stroke="focus/ring" if focus else "line/control", ch=ch, effects=eff, bind=bind)


def divider(vertical=False, length=None):
    if vertical:
        return rect("divider", 1, length or 20, "line/default")
    return rect("divider", 10, 1, "line/default", sh="fill")


def section_label(text):
    return tx(text, "label", "text/muted", upper=True)


def segmented(options, active, h=28, sh=None, w=None):
    ch = []
    for o in options:
        on = o == active
        ch.append(fr("segment", h=h - 4, pad=[0, 10], r="xs", fill="bg/surface" if on else None, main="center",
                     sh="fill" if (sh or w) else None,
                     ch=[tx(o, "small-strong" if on else "small", "text/primary" if on else "text/secondary")],
                     effects=[{"type": "dropShadow", "color": "#10101A14", "offset": [0, 1], "radius": 2, "spread": 0}] if on else None))
    return fr("segmented", h=h, pad=2, gap=2, r="sm", fill="bg/subtle", ch=ch, sh=sh, w=w)


# ---------------------------------------------------------------- app shell
NAV = [
    ("users", "Contatti", ("G", "C")),
    ("calendar", "Agenda", ("G", "A")),
]
NAV_SALES = [
    ("kanban", "Trattative", ("G", "T")),
    ("file", "Preventivi", None, "12"),
]


def nav_item(ic, label, k=None, active=False, count=None):
    ch = [icon(ic, 16, "accent/text" if active else "text/secondary"),
          tx(label, "body-strong" if active else "body", "text/primary" if active else "text/secondary", sh="fill")]
    if count:
        ch.append(tx(count, "small", "text/muted", tnum=True))
    if k:
        ch.append(keys(*k))
    return fr("nav/" + label, h=30, pad=[0, 8], gap=10, r="sm", fill="bg/select" if active else None, sh="fill", ch=ch)


def logo(size=15):
    return fr("logo", gap=round(size * 0.55), cross="center", ch=[
        tx(">", "mono", "accent/text", size=size, lh=size + 4, weight=700),
        tx("weft", "mono", "text/primary", size=size, lh=size + 4, weight=700),
    ])


def sidebar(active="Contatti", h=900):
    items = [nav_item(i, l, k, active == l) for i, l, k in NAV]
    sales = [nav_item(i, l, *(rest[:1] if rest else [None]), active=active == l,
                      count=(rest[1] if len(rest) > 1 else None)) for i, l, *rest in NAV_SALES]
    return fr("Sidebar", d="v", w=232, h=h, fill="bg/chrome", stroke="line/default", sides=[0, 1, 0, 0],
              pad=[16, 12, 12, 12], gap=2, cross="min", ch=[
                  fr("brand", h=28, pad=[0, 6], sh="fill", ch=[logo(), grow(),
                     fr("company", gap=6, ch=[tx("Arredi Ponte", "small", "text/secondary"), icon("chevron-down", 14, "text/muted")])]),
                  fr("gap", d=None, w=10, h=10),
                  fr("search", h=32, pad=[0, 10], gap=8, r="sm", fill="bg/surface", stroke="line/default", sh="fill", ch=[
                      icon("search", 16, "text/muted"), tx("Cerca o salta", "body", "text/muted", sh="fill"), keys("⌘", "K")]),
                  fr("gap", d=None, w=6, h=6),
                  fr("ask", h=30, pad=[0, 8], gap=10, r="sm", sh="fill", ch=[
                      icon("sparkles", 16, "accent/text"), tx("Chiedi a Weft", "body", "text/secondary", sh="fill"), keys("⌘", "J")]),
                  fr("gap", d=None, w=8, h=8),
                  *items,
                  fr("group", h=30, pad=[10, 8, 4, 8], sh="fill", cross="max", ch=[
                      section_label("Vendite"), grow(), tx("plugin", "micro", "text/muted")]),
                  *sales,
                  fr("fill", d="v", sv="fill", sh="fill", ch=[]),
                  nav_item("sliders", "Impostazioni", ("G", ","), active == "Impostazioni"),
                  divider(),
                  fr("me", h=40, pad=[0, 6], gap=10, sh="fill", ch=[
                      avatar("GM", "violet", 24),
                      fr("who", d="v", gap=0, cross="min", ch=[tx("Giulia Marino", "small-strong"), tx("Milano · commerciale", "small", "text/muted")]),
                      grow(), icon("moon", 16, "text/muted")]),
              ])


def page_header(title, meta=None, actions=(), sub=None):
    left = [tx(title, "title")]
    if meta:
        left.append(tx(meta, "body", "text/muted", tnum=True))
    return fr("header", h=56, pad=[0, 24], gap=10, sh="fill", stroke="line/default", sides=[0, 0, 1, 0],
              ch=[*left, grow(), *actions])


def key_hints(pairs):
    ch = []
    for ks, label in pairs:
        ch.append(fr("hint", gap=6, ch=[keys(*ks.split(" ")), tx(label, "small", "text/muted")]))
    return fr("hints", gap=16, ch=ch)
