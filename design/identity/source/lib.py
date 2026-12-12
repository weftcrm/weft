# SPDX-License-Identifier: AGPL-3.0-only
"""Small builder for FigCraft `run` scripts: nodes as dicts, bindings to variables resolved after creation.

A node may carry `_bind` {field: variable}. After a tree is created, `emit_tree`
walks it, finds each bound node's path in the creation result
(children/i/children/j/id) and adds one `variable.bind` per (field, variable).
"""

import json

SCRIPT = []
EXPORTS = []  # (ref to a top-level frame, formats) exported at the end, in the session that loaded the fonts
_counter = [0]


def cmd(command, params, as_=None):
    step = {"command": command, "params": params}
    if as_:
        step["as"] = as_
    SCRIPT.append(step)
    return step


def export(r, *formats):
    EXPORTS.append((r, formats or ("png",)))


def ref(name, field=None):
    r = {"$ref": name}
    if field:
        r["field"] = field
    return r


def V(name):
    return {"$var": name}


# ---------------------------------------------------------------- type styles
MIN_TEXT = 11   # px: no text is smaller (DESIGN.md section 3); tx() refuses less

STYLES = {
    # size, line, weight, tracking
    "display": (24, 32, 600, -0.4),
    "title-lg": (20, 28, 600, -0.3),
    "title": (15, 22, 600, -0.1),
    "heading": (13, 20, 600, 0),
    "body": (13, 20, 400, 0),
    "body-strong": (13, 20, 500, 0),
    "small": (12, 16, 400, 0),
    "small-strong": (12, 16, 500, 0),
    "label": (11, 16, 600, 0.4),
    "amount-lg": (20, 28, 600, -0.2),
    "mono": (11, 16, 500, 0),
    "micro": (11, 14, 500, 0),   # tab bar labels, "plugin" tag: text never goes under 11 px
}


def tx(text, st="body", c="text/primary", w=None, sh=None, align=None, tnum=False, mono=False,
       upper=False, name=None, size=None, weight=None, lh=None, fixed_font=None, trunc=False, sv=None):
    s, l, wt, tr = STYLES[st]
    assert (size or s) >= MIN_TEXT, f"text under {MIN_TEXT} px: {text!r}"
    if st == "mono":
        mono = True
    props = {
        "fontFamily": fixed_font or ("JetBrains Mono" if mono else "Inter"),
        "fontSize": size or s,
        "lineHeight": lh or l,
        "fontWeight": weight or wt,
        "letterSpacing": tr,
    }
    if c:
        props["fill"] = V(c) if not c.startswith("#") else c
    if tnum:
        props["features"] = {"tnum": True}
    if upper:
        props["textCase"] = "upper"
    if align:
        props["textAlign"] = align
    if sh:
        props["sizingH"] = sh
    if sv:
        props["sizingV"] = sv
    node = {"type": "text", "text": text, "name": name or text[:40], "props": props}
    if w:
        node["width"] = w
        props["textAutoResize"] = "truncate" if trunc else "height"
        if trunc:
            node["height"] = lh or l
    if trunc and not w:
        props["textAutoResize"] = "truncate"
    bind = {}
    if not mono and not fixed_font:
        bind["fontFamily"] = "font/sans"
    if not mono and size is None and lh is None:
        # Company text size (Compact / Normal / Large) through the Size collection.
        bind["fontSize"] = f"type/{st}/size"
        bind["lineHeight"] = f"type/{st}/line"
    if bind:
        node["_bind"] = bind
    return node


def fr(name, d="h", ch=(), w=None, h=None, gap=0, pad=0, fill=None, stroke=None, sw=1, r=None,
       main=None, cross="center", sh=None, sv=None, clip=None, sides=None, effects=None, absolute=False,
       x=None, y=None, opacity=None, typ="frame", wrap=False, dashes=None, bind=None, extra=None):
    props = {}
    if d:
        props["layout"] = {"h": "horizontal", "v": "vertical"}[d]
        props["gap"] = gap
        props["padding"] = pad
        if main:
            props["mainAlign"] = main
        if cross:
            props["crossAlign"] = cross
        if wrap:
            props["wrap"] = True
    props["fill"] = (V(fill) if fill and not fill.startswith("#") else fill) if fill else "none"
    if stroke:
        props["stroke"] = V(stroke) if not stroke.startswith("#") else stroke
        props["strokeAlign"] = "inside"
        if sides:
            t, rr, b, l = sides
            props["strokeTopWeight"] = t
            props["strokeRightWeight"] = rr
            props["strokeBottomWeight"] = b
            props["strokeLeftWeight"] = l
        else:
            props["strokeWeight"] = sw
        if dashes:
            props["dashes"] = dashes
    b = dict(bind or {})
    if r is not None:
        if isinstance(r, str):
            b["cornerRadius"] = "radius/" + r
            props["cornerRadius"] = {"xs": 4, "sm": 6, "md": 8, "lg": 12}.get(r, 6)
        else:
            props["cornerRadius"] = r
    if w is not None:
        props["sizingH"] = "fixed"
    elif d:
        props["sizingH"] = "hug"
    if h is not None:
        props["sizingV"] = "fixed"
    elif d:
        props["sizingV"] = "hug"
    if sh:
        props["sizingH"] = sh
    if sv:
        props["sizingV"] = sv
    # Frames do not clip unless asked: focus rings and shadows of children stay visible.
    # FigCraft draws a frame's shadows only when it clips its content, so frames with
    # effects (focus rings, popover and dialog shadows) clip unless told otherwise.
    props["clip"] = bool(effects) if clip is None else bool(clip)
    if effects:
        props["effects"] = effects
    if absolute:
        props["absolute"] = True
    if opacity is not None:
        props["opacity"] = opacity
    if extra:
        props.update(extra)
    node = {"type": typ, "name": name, "props": props, "children": [c for c in ch if c]}
    if w is not None:
        node["width"] = w
    if h is not None:
        node["height"] = h
    if x is not None:
        node["x"] = x
    if y is not None:
        node["y"] = y
    if b:
        node["_bind"] = b
    return node


def rect(name, w, h, fill, r=None, x=None, y=None, absolute=False, sh=None, sv=None, stroke=None, bind=None):
    props = {"fill": V(fill) if fill and not fill.startswith("#") else (fill or "none")}
    b = dict(bind or {})
    if r is not None:
        if isinstance(r, str):
            b["cornerRadius"] = "radius/" + r
            props["cornerRadius"] = 6
        else:
            props["cornerRadius"] = r
    if absolute:
        props["absolute"] = True
    if sh:
        props["sizingH"] = sh
    if sv:
        props["sizingV"] = sv
    if stroke:
        props["stroke"] = V(stroke)
        props["strokeWeight"] = 1
        props["strokeAlign"] = "inside"
    node = {"type": "rectangle", "name": name, "width": w, "height": h, "props": props}
    if x is not None:
        node["x"] = x
    if y is not None:
        node["y"] = y
    if b:
        node["_bind"] = b
    return node


def ellipse(name, size, fill, stroke=None, sw=1.5):
    props = {"fill": V(fill) if fill and not fill.startswith("#") else (fill or "none")}
    if stroke:
        props["stroke"] = V(stroke) if not stroke.startswith("#") else stroke
        props["strokeWeight"] = sw
        props["strokeAlign"] = "inside"
    return {"type": "ellipse", "name": name, "width": size, "height": size, "props": props}


def spacer(w=None, h=None, sh=None, sv=None):
    return fr("spacer", d=None, w=w or 1, h=h or 1, sh=sh, sv=sv)


def grow():
    return fr("grow", d="h", h=1, sh="fill")


# ---------------------------------------------------------------- icons
# 24 px grid, 1.5 px round strokes. Every path is adapted from an open icon set:
# Lucide (ISC, https://lucide.dev, names as in lucide-static 0.460.0) or Feather
# (MIT, https://feathericons.com, v4.29). ICON_SOURCES records the set and the
# original icon for each one; the licence texts are in NOTICE and in
# design/identity/README.md. Paths were rewritten as single path strings and some
# were simplified, so they are adaptations, not byte copies.
ICONS = {
    "search": "M19 11a8 8 0 1 1-16 0 8 8 0 0 1 16 0Z M21 21l-4.3-4.3",
    "plus": "M12 5v14 M5 12h14",
    "lock": "M5 11h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2Z M7 11V7a5 5 0 0 1 10 0v4",
    "wifi-off": "M12 20h.01 M8.5 16.43a5 5 0 0 1 7 0 M2 8.82a15 15 0 0 1 4.17-2.65 M10.66 5c4.01-.36 8.14.9 11.34 3.76 M16.85 11.25a10 10 0 0 1 2.22 1.68 M5 13a10 10 0 0 1 5.24-2.76 M2 2l20 20",
    "refresh": "M21 12a9 9 0 1 1-3-6.7L21 8 M21 3v5h-5",
    "grip": "M9 6h.01 M9 12h.01 M9 18h.01 M15 6h.01 M15 12h.01 M15 18h.01",
    "search-x": "M21 21l-4.3-4.3 M19 11a8 8 0 1 1-16 0 8 8 0 0 1 16 0Z M13.5 8.5l-5 5 M8.5 8.5l5 5",
    "package": "M16.5 9.4 7.55 4.24 M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z M3.3 7 12 12l8.7-5 M12 22V12",
    "inbox": "M22 12h-6l-2 3h-4l-2-3H2 M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11Z",
    "chevron-left": "M15 18l-6-6 6-6",
    "chevron-down": "M6 9l6 6 6-6",
    "chevron-right": "M9 18l6-6-6-6",
    "chevron-up": "M18 15l-6-6-6 6",
    "x": "M18 6 6 18 M6 6l12 12",
    "check": "M20 6 9 17l-5-5",
    "users": "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2 M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z M22 21v-2a4 4 0 0 0-3-3.87 M16 3.13a4 4 0 0 1 0 7.75",
    "calendar": "M8 2v4 M16 2v4 M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z M3 10h18",
    "kanban": "M6 5v11 M12 5v6 M18 5v14",
    "file": "M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z M14 2v4a2 2 0 0 0 2 2h4 M16 13H8 M16 17H8 M10 9H8",
    "sliders": "M21 4h-7 M10 4H3 M21 12h-9 M8 12H3 M21 20h-5 M12 20H3 M14 2v4 M8 10v4 M16 18v4",
    "phone": "M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92Z",
    "mail": "M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z M22 6l-10 7L2 6",
    "sparkles": "M9.94 15.5A2 2 0 0 0 8.5 14.06l-6.14-1.58a.5.5 0 0 1 0-.96L8.5 9.94A2 2 0 0 0 9.94 8.5l1.58-6.14a.5.5 0 0 1 .96 0L14.06 8.5A2 2 0 0 0 15.5 9.94l6.14 1.58a.5.5 0 0 1 0 .96L15.5 14.06a2 2 0 0 0-1.44 1.44l-1.58 6.14a.5.5 0 0 1-.96 0Z M20 3v4 M22 5h-4",
    "more": "M13 12a1 1 0 1 1-2 0 1 1 0 0 1 2 0Z M20 12a1 1 0 1 1-2 0 1 1 0 0 1 2 0Z M6 12a1 1 0 1 1-2 0 1 1 0 0 1 2 0Z",
    "filter": "M3 6h18 M7 12h10 M10 18h4",
    "pencil": "M12 20h9 M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z",
    "clock": "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z M12 6v6l4 2",
    "paperclip": "M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48",
    "link": "M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71 M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71",
    "arrow-left": "M19 12H5 M12 19l-7-7 7-7",
    "upload": "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4 M17 8l-5-5-5 5 M12 3v12",
    "alert": "M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z M12 9v4 M12 17h.01",
    "info": "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z M12 16v-4 M12 8h.01",
    "check-circle": "M22 11.08V12a10 10 0 1 1-5.93-9.14 M22 4L12 14.01l-3-3",
    "undo": "M3 7v6h6 M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13",
    "reset": "M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8 M3 3v5h5",
    "sun": "M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z M12 2v2 M12 20v2 M4.93 4.93l1.41 1.41 M17.66 17.66l1.41 1.41 M2 12h2 M20 12h2 M6.34 17.66l-1.41 1.41 M19.07 4.93l-1.41 1.41",
    "moon": "M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z",
    "building": "M6 22V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v18Z M6 12H4a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h2 M18 9h2a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-2 M10 6h4 M10 10h4 M10 14h4 M10 18h4",
    "pin": "M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z M15 10a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z",
    "list": "M8 6h13 M8 12h13 M8 18h13 M3 6h1 M3 12h1 M3 18h1",
    "columns": "M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z M9 3v18 M15 3v18",
    "enter": "M9 10l-5 5 5 5 M20 4v7a4 4 0 0 1-4 4H4",
    "arrow-right": "M5 12h14 M12 5l7 7-7 7",
    "tag": "M12.59 2.59A2 2 0 0 0 11.17 2H4a2 2 0 0 0-2 2v7.17a2 2 0 0 0 .59 1.41l8.7 8.7a2.43 2.43 0 0 0 3.42 0l6.58-6.58a2.43 2.43 0 0 0 0-3.42Z M7.5 7.5h.01",
    "message": "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z",
    "trend": "M22 7l-8.5 8.5-5-5L2 17 M16 7h6v6",
    "home": "M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z M9 22V12h6v10",
    "grid": "M3 3h7v7H3Z M14 3h7v7h-7Z M14 14h7v7h-7Z M3 14h7v7H3Z",
    "type": "M4 7V4h16v3 M9 20h6 M12 4v16",
    "square": "M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z",
    "palette": "M12 22a10 10 0 1 1 10-10c0 2.5-2 3.5-4 3.5h-2a2 2 0 0 0-1.5 3.3c.4.5.5 1 .5 1.5 0 1-1 1.7-3 1.7Z M7.5 10.5h.01 M12 7.5h.01 M16.5 10.5h.01",
    "download": "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4 M7 10l5 5 5-5 M12 15V3",
    "trash": "M3 6h18 M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6 M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2",
    "user-plus": "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2 M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z M19 8v6 M22 11h-6",
    "eye": "M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z",
    "history": "M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8 M3 3v5h5 M12 7v5l4 2",
    "wifi": "M5 13a10 10 0 0 1 14 0 M8.5 16.5a5 5 0 0 1 7 0 M12 20h.01",
}


L, F = "Lucide", "Feather"
ICON_SOURCES = {
    "search": (L, "search"), "plus": (L, "plus"), "lock": (L, "lock"), "wifi-off": (L, "wifi-off"),
    "refresh": (L, "rotate-cw"), "grip": (L, "grip-vertical"), "search-x": (L, "search-x"),
    "package": (L, "package"), "inbox": (L, "inbox"), "chevron-left": (L, "chevron-left"),
    "chevron-down": (L, "chevron-down"), "chevron-right": (L, "chevron-right"), "chevron-up": (L, "chevron-up"),
    "x": (L, "x"), "check": (L, "check"), "users": (L, "users"), "calendar": (L, "calendar"),
    "kanban": (L, "kanban"), "file": (L, "file-text"), "sliders": (L, "sliders-horizontal"),
    "phone": (F, "phone"), "mail": (F, "mail"), "sparkles": (L, "sparkles"), "more": (L, "ellipsis"),
    "filter": (L, "list-filter"), "pencil": (F, "edit-3"), "clock": (F, "clock"), "paperclip": (F, "paperclip"),
    "link": (F, "link"), "arrow-left": (L, "arrow-left"), "upload": (F, "upload"), "alert": (F, "alert-triangle"),
    "info": (F, "info"), "check-circle": (F, "check-circle"), "undo": (L, "undo"), "reset": (L, "rotate-ccw"),
    "sun": (L, "sun"), "moon": (L, "moon"), "building": (L, "building-2"), "pin": (L, "map-pin"),
    "list": (F, "list"), "columns": (L, "columns-3"), "enter": (F, "corner-down-left"),
    "arrow-right": (L, "arrow-right"), "tag": (L, "tag"), "message": (F, "message-square"),
    "trend": (F, "trending-up"), "home": (F, "home"), "grid": (F, "grid"), "type": (F, "type"),
    "square": (F, "square"), "palette": (L, "palette"), "download": (F, "download"), "trash": (F, "trash"),
    "user-plus": (L, "user-plus"), "eye": (F, "eye"), "history": (L, "history"), "wifi": (L, "wifi"),
}
assert set(ICON_SOURCES) == set(ICONS), "every icon path needs a recorded source"


def scale_path(d, k):
    """Scale SVG path data by k (arc flags and rotation untouched)."""
    import re
    toks = re.findall(r"[MmLlHhVvCcSsQqTtAaZz]|-?\d*\.?\d+(?:e-?\d+)?", d)
    out, cmd_, idx = [], None, 0
    for t in toks:
        if re.match(r"[A-Za-z]", t):
            cmd_, idx = t, 0
            out.append(t)
            continue
        v = float(t)
        if cmd_ in "Aa":
            pos = idx % 7
            if pos in (0, 1, 5, 6):
                v *= k
        else:
            v *= k
        idx += 1
        out.append(f"{v:.3f}".rstrip("0").rstrip("."))
    return " ".join(out)


def icon(name, size=16, c="text/secondary", sw=1.5):
    props = {
        "fill": "none",
        "stroke": V(c) if not c.startswith("#") else c,
        "strokeWeight": sw,
        "strokeCap": "round",
        "strokeJoin": "round",
    }
    vec = {"type": "vector", "name": name, "path": scale_path(ICONS[name], size / 24), "x": 0, "y": 0, "props": props}
    return {"type": "frame", "name": "icon/" + name, "width": size, "height": size,
            "props": {"fill": "none", "sizingH": "fixed", "sizingV": "fixed"}, "children": [vec]}


# ---------------------------------------------------------------- emission
MARKS = {}


def _collect(node, path, out, root=None):
    b = node.pop("_bind", None)
    if b:
        for field, var in b.items():
            out.setdefault((field, var), []).append(path)
    m = node.pop("_mark", None)
    if m:
        MARKS[m] = (root, (path + "/id") if path else "id")
    for i, ch in enumerate(node.get("children", []) or []):
        _collect(ch, f"{path}/children/{i}" if path else f"children/{i}", out, root)


def marked(name):
    root, field = MARKS[name]
    return ref(root, field)


def emit_tree(node, as_name, parent=None, x=None, y=None):
    """Create `node` (and children) in one step, then bind variables."""
    params = dict(node)
    if parent is not None:
        params["parent"] = parent
    if x is not None:
        params["x"] = x
    if y is not None:
        params["y"] = y
    binds = {}
    _collect(params, "", binds, as_name)
    params["select"] = False
    cmd("node.create", params, as_=as_name)
    for (field, var), paths in binds.items():
        ids = [ref(as_name, (p + "/id") if p else "id") for p in paths]
        cmd("variable.bind", {"ids": ids, "field": field, "variable": var})
    return as_name


def uid(prefix="n"):
    _counter[0] += 1
    return f"{prefix}{_counter[0]}"


def save(path):
    with open(path, "w") as f:
        json.dump(SCRIPT, f, ensure_ascii=False)
