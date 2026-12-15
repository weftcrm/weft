# SPDX-License-Identifier: AGPL-3.0-only
"""Weft design tokens: the single source for the FigCraft file, the token board and DESIGN.md.

Colours are sRGB hex. Every text/background pair listed in PAIRS is checked
against WCAG 2.2 (4.5:1 for normal text, 3:1 for large text and UI parts).
"""

from contrast import ratio

# Mode-dependent colours: name -> (light, dark)
COLOR = {
    # Surfaces
    "bg/chrome": ("#F7F7F9", "#101014"),      # sidebar, app frame
    "bg/surface": ("#FFFFFF", "#16161A"),     # work area, cards
    "bg/subtle": ("#F2F2F5", "#1C1C22"),      # chips, table head, hover
    "bg/raised": ("#FFFFFF", "#1E1E24"),      # menus, palette, dialogs
    "bg/select": ("#EEF0FC", "#1D2036"),      # selected row, active nav
    "bg/scrim": ("#1B1B2166", "#000000A6"),   # behind dialogs
    # Lines
    "line/default": ("#E8E8EC", "#26262C"),
    "line/strong": ("#D6D6DD", "#33333B"),
    # Border of a control when the border alone identifies it (inputs, checkbox off): 3:1 or more
    "line/control": ("#858590", "#72727D"),
    # Text
    "text/primary": ("#1B1B21", "#E6E6EA"),
    "text/secondary": ("#5B5B66", "#A0A0AB"),
    "text/muted": ("#6B6B76", "#8A8A94"),
    # Accent (actions). The company theme replaces accent/* as a set.
    "accent/default": ("#4F5BD5", "#5560D8"),
    "accent/hover": ("#4350C4", "#5D69E0"),
    "accent/pressed": ("#3A45AE", "#4450C8"),
    "accent/soft": ("#EEF0FC", "#1F2340"),
    "accent/text": ("#4350C4", "#8F98F5"),   # links, active nav label, selected outline
    "accent/on": ("#FFFFFF", "#FFFFFF"),      # text on accent fill
    "focus/ring": ("#4F5BD5", "#8F98F5"),
    # Feedback
    "success/text": ("#17693F", "#6FD3A8"),
    "success/soft": ("#E3F5EC", "#14291F"),
    "success/solid": ("#1C7A4B", "#2F9E68"),
    "warning/text": ("#7F4F0B", "#E8B46A"),
    "warning/soft": ("#FBF0DE", "#2E2416"),
    "warning/solid": ("#B7791F", "#D69E2E"),
    "danger/text": ("#B42318", "#FF8A80"),
    "danger/soft": ("#FDECEA", "#331A1A"),
    "danger/solid": ("#C4320A", "#C2392F"),
    "danger/on": ("#FFFFFF", "#FFFFFF"),
}

# The workspace rendered by the app. Keep COLOR as the S24b storage contract
# shared with PostgreSQL. Reuse its feedback, control boundaries and action states.
# A checked box needs a darker ground than the unmarked active tab at night.
WORKSPACE = {
    **COLOR,
    "bg/chrome": ("#FCFCFA", "#11131F"),
    "bg/surface": ("#FFFFFF", "#191B2F"),
    "bg/raised": ("#FFFFFF", "#191B2F"),
    "bg/subtle": ("#F6F7FC", "#21253E"),
    "bg/select": ("#F0F1FC", "#161930"),
    "bg/active": ("#ECEEF9", "#303452"),
    "bg/scrim": ("#11132B99", "#11132B99"),
    "line/default": ("#DCDDE4", "#363950"),
    "line/strong": ("#DCDEEC", "#3B4160"),
    "text/primary": ("#141521", "#F7F8FF"),
    "text/secondary": ("#535664", "#BFC3D9"),
    "text/muted": ("#595E75", "#C0C6DC"),
    "accent/default": ("#4F5BD5", "#4F5BD5"),
    "accent/text": ("#3E4ABE", "#ADB6FF"),
    "accent/soft": ("#F0F1FC", "#1B1E33"),
    "desk/mark": ("#404DC3", "#BCC4FF"),
    "focus/ring": ("#4F5BD5", "#C0C8FF"),
    "selection/bg": ("#D6DBFF", "#D6DBFF"),
    "selection/text": ("#15183E", "#15183E"),
    "paper/dot": ("#CDCFDD", "#3C405D"),
    "shortcut/bg": ("#FFFFFF", "#202338"),
    "shortcut/line": ("#CFD1DD", "#40455F"),
    "shortcut/edge": ("#E1E2EA", "#343852"),
    "switch/off": ("#737786", "#737786"),
    "switch/thumb": ("#FFFFFF", "#FFFFFF"),
    "actor/stitch": ("#F66527", "#F66527"),
    "actor/text": ("#B13E0C", "#FF945B"),
}

# Fixed palette for contact statuses, tags and avatars: name -> (light bg, light text, dark bg, dark text)
HUES = {
    "gray": ("#EFEFF2", "#4A4A55", "#24242B", "#B4B4BE"),
    "blue": ("#E6F0FB", "#1D4F8C", "#152536", "#8CBDF2"),
    "indigo": ("#ECEEFC", "#3A45AE", "#1F2340", "#A5ADF5"),
    "violet": ("#F2ECFB", "#5B3A99", "#261D38", "#C3A8F0"),
    "teal": ("#E2F4F3", "#145C59", "#132A29", "#7DD3CC"),
    "green": ("#E3F5EC", "#17693F", "#14291F", "#6FD3A8"),
    "amber": ("#FBF0DE", "#7F4F0B", "#2E2416", "#E8B46A"),
    "red": ("#FDECEA", "#A32015", "#331A1A", "#FF8A80"),
}

# Mode-independent scales
SPACE = {"0": 0, "0.5": 2, "1": 4, "1.5": 6, "2": 8, "3": 12, "4": 16, "5": 20, "6": 24, "8": 32, "10": 40, "12": 48}

# Radius: one company setting (base, 0-14 px, default 6); the rest derive from it.
RADIUS_BASE = 6
RADIUS = {
    "xs": "max(base - 2, 0)  -> 4",   # kbd, checkbox, badge
    "sm": "base              -> 6",   # buttons, inputs, chips, rows
    "md": "base + 2          -> 8",   # cards, panels, popovers
    "lg": "base * 2          -> 12",  # dialogs, command bar
    "full": "999             -> avatars, switches",
}

# Type scale at size "normal" (Inter). Compact = x0.92, Large = x1.12, rounded to 0.5 px.
TYPE = [
    # name, size, line, weight, tracking(px), use
    ("display", 24, 32, 575, -0.4, "Empty states, onboarding"),
    ("title-lg", 20, 28, 590, -0.3, "Record name (contact, deal)"),
    ("title", 15, 22, 590, -0.1, "Page title, dialog title"),
    ("heading", 14, 20, 590, 0, "Section and card headings"),
    ("body", 14, 20, 450, 0, "Default UI text, table cells"),
    ("body-strong", 14, 20, 540, 0, "Names, emphasised cells, buttons"),
    ("small", 12, 17, 440, 0, "Metadata, helper text, timestamps"),
    ("label", 11, 16, 600, 0.4, "Table heads, group labels (upper case)"),
    ("desk", 16, 23, 500, 0, "Reading and task labels"),
    ("amount-lg", 20, 28, 600, -0.2, "Totals (tabular figures)"),
    ("mono", 12, 16, 550, 0, "Keys (JetBrains Mono), ids"),
]

SHADOW = {
    "none": "cards and panels use a 1 px line, not a shadow",
    "popover": ("0 4 12 -2 #10101A1A + 0 0 0 1 line/default", "0 4 16 -2 #00000080 + 0 0 0 1 line/strong"),
    "dialog": ("0 16 48 -8 #10101A3D", "0 16 48 -8 #000000B3"),
    "drag": ("0 8 24 -6 #10101A33", "0 8 24 -6 #000000B3"),
}

FOCUS = "3 px focus/ring outside the control, 3 px gap in the surface colour; never removed, only on keyboard focus (:focus-visible)"

# Pairs to check: (foreground token, background token, kind) where kind is text|large|ui
PAIRS = [
    ("text/primary", "bg/surface", "text"), ("text/primary", "bg/chrome", "text"),
    ("text/primary", "bg/subtle", "text"), ("text/primary", "bg/raised", "text"),
    ("text/primary", "bg/select", "text"),
    ("text/secondary", "bg/surface", "text"), ("text/secondary", "bg/chrome", "text"),
    ("text/secondary", "bg/subtle", "text"), ("text/secondary", "bg/select", "text"),
    ("text/muted", "bg/surface", "text"), ("text/muted", "bg/chrome", "text"),
    ("text/muted", "bg/subtle", "text"), ("text/muted", "bg/raised", "text"),
    ("text/muted", "bg/select", "text"),
    ("accent/on", "accent/default", "text"), ("accent/on", "accent/hover", "text"),
    ("accent/on", "accent/pressed", "text"),
    ("accent/text", "bg/surface", "text"), ("accent/text", "bg/chrome", "text"),
    ("accent/text", "bg/select", "text"), ("accent/text", "accent/soft", "text"),
    ("success/text", "success/soft", "text"), ("success/text", "bg/surface", "text"),
    ("warning/text", "warning/soft", "text"), ("warning/text", "bg/surface", "text"),
    ("danger/text", "danger/soft", "text"), ("danger/text", "bg/surface", "text"),
    ("danger/on", "danger/solid", "text"),
    ("focus/ring", "bg/surface", "ui"), ("focus/ring", "bg/chrome", "ui"),
    ("focus/ring", "bg/select", "ui"),
    ("accent/default", "bg/surface", "ui"),
    # The checked checkbox of a selected row sits on bg/select: its fill is the indicator.
    ("accent/default", "bg/select", "ui"),
    ("success/solid", "bg/surface", "ui"), ("warning/solid", "bg/surface", "ui"),
    ("danger/solid", "bg/surface", "ui"),
    # Borders that are the only thing marking a control (inputs on the same colour, unchecked checkbox)
    ("line/control", "bg/surface", "ui"), ("line/control", "bg/chrome", "ui"),
    ("line/control", "bg/subtle", "ui"), ("line/control", "bg/raised", "ui"),
]

MIN = {"text": 4.5, "large": 3.0, "ui": 3.0}


def color(name, mode, overrides=None):
    light, dark = (overrides or {}).get(name) or COLOR[name]
    return light if mode == "light" else dark


def check_pairs(overrides=None):
    """The one validator: every pair in PAIRS, in light and dark, on the final tokens.

    overrides: name -> (light, dark), for example a company theme's seven accent
    tokens. The theme editor's proposals, preview, Apply button, shortcut and
    confirmation all use this result. A pair passes only if its exact ratio
    reaches the minimum (no rounding first).
    """
    rows = []
    for fg, bg, kind in PAIRS:
        for mode in ("light", "dark"):
            r = ratio(color(fg, mode, overrides), color(bg, mode, overrides))
            rows.append((mode, fg, bg, kind, r, r >= MIN[kind]))
    for hue, (lb, lt, db, dt) in HUES.items():
        rows.append(("light", f"hue/{hue}/text", f"hue/{hue}/bg", "text", ratio(lt, lb), ratio(lt, lb) >= 4.5))
        rows.append(("dark", f"hue/{hue}/text", f"hue/{hue}/bg", "text", ratio(dt, db), ratio(dt, db) >= 4.5))
    return rows


def failures(overrides=None):
    return [row for row in check_pairs(overrides) if not row[5]]


if __name__ == "__main__":
    bad = 0
    for mode, fg, bg, kind, r, ok in check_pairs():
        flag = "ok " if ok else "LOW"
        if not ok:
            bad += 1
        print(f"{flag} {mode:5} {fg:16} on {bg:16} {kind:5} {r:5.2f}")
    print("failures:", bad)
