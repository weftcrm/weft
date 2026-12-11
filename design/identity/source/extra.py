# SPDX-License-Identifier: AGPL-3.0-only
"""Theme editor states, phone screens, component board, token board and logo."""

import math

from contrast import ratio
from lib import cmd, ref, fr, tx, icon, rect, ellipse, grow, emit_tree, marked, export
from parts import (avatar, badge, button, checkbox, chip, divider, focus_fx, icon_button, input_, kbd, keys,
                   key_hints, logo, nav_item, section_label, segmented, shadow, sidebar)
from screens import W, H, CONTACTS, STATUS, initials, view_tabs
from theme import correction, derive, PRESETS, WHITE, INK
from tokens import COLOR, HUES, TYPE, SPACE, PAIRS, check_pairs, failures

N_PAIRS = len(check_pairs())


def it(n, d=2):
    return f"{n:.{d}f}".replace(".", ",")


SWATCHES = [("#4F5BD5", "Indaco"), ("#2563EB", "Blu"), ("#0F766E", "Petrolio"), ("#1C7A4B", "Verde"),
            ("#3D4451", "Grafite"), ("#7A3E8F", "Prugna"), ("#B83266", "Lampone"), ("#B4532A", "Terracotta")]
FONTS = [("Inter", "neutro · predefinito"), ("Geist", "geometrico"), ("IBM Plex Sans", "tecnico"), ("Nunito", "morbido")]
PREVIEW_W, PREVIEW_H = 972, 608
SCALE = PREVIEW_W / W


# ---------------------------------------------------------------- theme editor
def preset_card(name, accent, font, desc, selected=False, in_use=False, custom=False):
    stroke = "accent/text" if selected else "line/default"
    if custom:
        top = [fr("sw", w=22, h=22, r="xs", stroke="line/strong", dashes=[3, 3], main="center", ch=[icon("palette", 14, "text/muted")]), grow()]
    else:
        top = [rect("sw", 22, 22, accent, r=6), tx("Aa", "body", fixed_font=font, size=18, lh=22, weight=600), grow()]
    if in_use:
        top.append(badge("In uso", "green", dot=False))
    elif selected:
        top.append(fr("radio", w=16, h=16, r=999, fill="accent/default", main="center", ch=[ellipse("in", 6, "accent/on")]))
    return fr("preset/" + name, d="v", w=165, h=88, pad=12, gap=6, r="md", fill="bg/surface", stroke=stroke,
              sw=2 if selected else 1, cross="min", dashes=[4, 3] if custom and not selected else None, ch=[
                  fr("preset-top", gap=8, sh="fill", ch=top),
                  tx(name, "body-strong"),
                  tx(desc, "small", "text/muted", w=140, trunc=True)])


def swatch(color, selected=False):
    eff, bind = (focus_fx() if selected else (None, {}))
    return fr("swatch", w=30, h=30, r="sm", fill=color, effects=eff, bind=bind, main="center",
              ch=[icon("check", 14, "#FFFFFF", sw=2.2)] if selected else [])


def font_tile(name, desc, selected=False):
    return fr("font/" + name, w=165, h=56, pad=[0, 12], gap=10, r="md", fill="bg/surface",
              stroke="accent/text" if selected else "line/default", sw=2 if selected else 1, ch=[
                  tx("Aa", "body", fixed_font=name, size=20, lh=26, weight=600),
                  fr("font-text", d="v", gap=0, cross="min", ch=[tx(name, "body-strong", fixed_font=name, w=100, trunc=True), tx(desc, "small", "text/muted", w=100, trunc=True)])])


def mode_switch(h=32):
    """Chiaro / Scuro: the active segment follows the Color mode of the frame around it."""
    def seg(label, which):
        return fr("segment", h=h - 4, pad=[0, 10], r="xs", fill=f"editor/seg-{which}", main="center", ch=[
            icon("sun" if which == "light" else "moon", 14, f"editor/ink-{which}"),
            tx(label, "small-strong", f"editor/ink-{which}")], extra={"gap": 6})
    return fr("mode-switch", h=h, pad=2, gap=2, r="sm", fill="bg/subtle", ch=[seg("Chiaro", "light"), seg("Scuro", "dark")])


def slider(value, vmax=14, width=250):
    pos = round(width * value / vmax)
    return fr("slider", d=None, w=width, h=20, ch=[
        rect("track", width, 4, "bg/subtle", r=2, x=0, y=8),
        rect("fill", max(pos, 1), 4, "accent/default", r=2, x=0, y=8),
        dict(fr("thumb", w=18, h=18, r=999, fill="bg/surface", stroke="line/control", effects=[
            {"type": "dropShadow", "color": "#10101A26", "offset": [0, 1], "radius": 3, "spread": 0}]), x=pos - 9, y=1)])


def contrast_line(ok, text):
    c = "success/text" if ok else "danger/text"
    return fr("contrast", gap=6, ch=[icon("check-circle" if ok else "alert", 14, c), tx(text, "small", c)])


def theme_tokens(color, on=None):
    """The seven accent tokens a colour gives: Indigo keeps its hand-tuned values (tokens.py)."""
    if color == COLOR["accent/default"][0] and on is None:
        return {k: COLOR[k] for k in COLOR if k.startswith("accent/") or k == "focus/ring"}
    return derive(color, on)


def summary_ratios(t):
    """Lowest label-on-fill ratio and lowest link ratio over both modes, from the validator's rows."""
    rows = check_pairs(t)
    label = min(r for _m, fg, bg, _k, r, _ok in rows if fg == "accent/on")
    link = min(r for _m, fg, _bg, _k, r, _ok in rows if fg == "accent/text")
    return label, link


def low(r):
    """A contrast ratio for display, cut (not rounded) to one decimal: 4.48 shows as 4,4, never as a passing 4,5."""
    return it(math.floor(r * 10) / 10, 1)


PROPOSAL_INTRO = {2: "Due correzioni che passano tutte le verifiche:",
                  1: "Una correzione che passa tutte le verifiche:",
                  0: "Nessuna sfumatura vicina passa tutte le verifiche: scegli un altro colore."}


def warning_text(color, on=None, fix=None):
    """The warning's words and options, from the validator only (no drawing): used by warning_box and make.py.

    fix: a correction() result; make.py passes one with fewer proposals to check
    that one or none still makes a complete warning.
    """
    fix = fix or correction(color, on)
    bad = fix["bad"]
    assert bad, "no warning for a colour that passes"
    label_rows = [r for _m, fg, _bg, _k, r, _ok in bad if fg == "accent/on"]
    mark_rows = [r for _m, fg, _bg, _k, r, _ok in bad if fg == "accent/default"]
    other = len(bad) - len(label_rows) - len(mark_rows)
    ink = fix["tokens"]["accent/on"][0]
    ink_name = "bianco" if ink == WHITE else "scuro"
    head = (f"Il testo {ink_name} su questo colore non si legge" if label_rows
            else "Questo colore non si distingue abbastanza")
    detail = []
    if label_rows:
        detail.append(f"Contrasto {low(min(label_rows))}:1, ne serve almeno 4,5:1.")
    if mark_rows:
        detail.append(f"{'Anche spunte' if label_rows else 'Spunte'} e segni attivi sul fondo scendono a {low(min(mark_rows))}:1 (serve 3:1).")
    if other:
        detail.append(f"Altre {other} verifiche sotto la soglia." if other > 1 else "Un'altra verifica sotto la soglia.")
    detail.append(PROPOSAL_INTRO[len(fix["proposals"])])
    options = []
    for n, (shade, label) in enumerate(fix["proposals"]):
        rows = check_pairs(derive(shade, label))
        assert all(ok for *_r, ok in rows), "a proposal must pass the validator"
        on_r = min(r for _m, fg, _bg, _k, r, _ok in rows if fg == "accent/on")
        mark_r = min(r for _m, fg, _bg, _k, r, _ok in rows if fg == "accent/default")
        if label == WHITE:
            verb = "Scurisci" if ratio(shade, "#000000") < ratio(color, "#000000") else "Schiarisci"
            title = f"{verb} a {shade}" if shade != color else f"Tieni {shade}"
            sub = f"bianco {low(on_r)}:1" + (" · consigliata" if n == 0 else "")
        else:
            title = f"{shade} con testo scuro"
            sub = f"testo {low(on_r)}:1 · segni {low(mark_r)}:1" + (" · consigliata" if n == 0 else "")
        options.append((shade, label, title, sub, n == 0))
    return head, " ".join(detail), options


def warning_box(color, on=None, fix=None):
    """The contrast warning: what fails (from the validator) and the fixes that pass it (0 to 2)."""
    head, detail, options = warning_text(color, on, fix)

    def option(sw, ink, title, sub, recommended=False):
        return fr("option", h=56, pad=[0, 10], gap=10, r="sm", fill="bg/surface",
                  stroke="accent/text" if recommended else "line/strong", sw=1, sh="fill", ch=[
                      fr("opt-sw", w=36, h=36, r="sm", fill=sw, main="center",
                         ch=[tx("Aa", "small-strong", ink, size=13)]),
                      fr("opt-text", d="v", gap=1, cross="min", ch=[tx(title, "body-strong"), tx(sub, "small", "text/secondary")]),
                      grow(), button("Usa", "primary" if recommended else "secondary", h=28)])

    return fr("contrast-warning", d="v", gap=10, pad=12, r="md", fill="warning/soft", sh="fill", cross="min", ch=[
        fr("warn-head", gap=8, sh="fill", cross="min", ch=[
            icon("alert", 16, "warning/text"),
            fr("warn-text", d="v", gap=2, cross="min", ch=[
                tx(head, "body-strong", "warning/text"),
                tx(detail, "small", "text/primary", w=290)])]),
        *[option(*o) for o in options],
    ])


SIZE_LABEL = {"Compact": "Compatta · 12", "Normal": "Normale · 13", "Large": "Grande · 14,5"}
STATE_NAMES = {"initial": "20-theme-editor-1-initial", "preset": "21-theme-editor-2-ready-theme",
               "warning": "22-theme-editor-3-contrast-warning", "confirm": "23-theme-editor-4-confirm",
               "applied": "24-theme-editor-5-applied"}


def section(title, changed, is_open, summary, body, right=None):
    """A section of the editor panel. Closed, it keeps one row with its current value, so the panel never scrolls."""
    head = [icon("chevron-down" if is_open else "chevron-right", 14, "text/muted"), tx(title, "heading")]
    if changed:
        head.append(fr("changed", gap=5, ch=[ellipse("dot", 6, "accent/default"), tx("modificato", "small", "accent/text")]))
    head.append(grow())
    if is_open:
        head += right or []
    else:
        head += summary
    rows = [fr("section-head", h=24, gap=8, sh="fill", ch=head)]
    if is_open:
        rows.append(fr("section-body", d="v", gap=10, sh="fill", cross="min", pad=[0, 0, 0, 22], ch=body))
    return fr("section/" + title, d="v", gap=10, sh="fill", cross="min", ch=rows)


def editor(state):
    """state: initial | preset | warning | confirm | applied"""
    S = {
        "initial": dict(preset="Indaco", in_use="Indaco", color="#4F5BD5", font="Inter", size="Normal", radius=6, changed=set(),
                        tab="Contatti", theme="Indigo", open={"presets", "color", "size", "corners"}),
        "preset": dict(preset="Caldo", in_use="Indaco", color="#B4532A", font="Nunito", size="Large", radius=10,
                       changed={"color", "font", "size", "radius"}, tab="Trattative", theme="Warm",
                       open={"presets", "font", "size", "corners"}),
        "warning": dict(preset="Personalizzato", in_use="Indaco", color="#F2B33D", font="Inter", size="Normal", radius=6,
                        changed={"color"}, tab="Calendario", theme="Custom", open={"color"}),
        "applied": dict(preset="Caldo", in_use="Caldo", color="#B4532A", font="Nunito", size="Large", radius=10, changed=set(),
                        tab="Contatti", theme="Warm", open={"presets"}),
    }
    s = dict(S["preset"] if state == "confirm" else S[state])
    s["state"] = state
    op = s["open"]
    # One validator drives the check line, the preview flag, Apply, its shortcut and the confirmation.
    t = theme_tokens(s["color"], WHITE if state == "warning" else None)
    bad = failures(t)
    label_r, link_r = summary_ratios(t)

    top = fr("topbar", h=56, pad=[0, 20], gap=10, sh="fill", fill="bg/surface", stroke="line/default", sides=[0, 0, 1, 0], ch=[
        icon_button("arrow-left", h=32), tx("Impostazioni", "body", "text/secondary"), tx("/", "body", "text/muted"),
        tx("Aspetto dell'azienda", "body-strong"), grow(),
        tx("Vale per tutte le 14 persone di Arredi Ponte", "small", "text/muted"), divider(True, 20),
        fr("exit", gap=6, ch=[tx("Esci", "small", "text/secondary"), kbd("Esc")])])

    presets = fr("presets", d="h", wrap=True, gap=12, w=342, extra={"crossGap": 12}, cross="min", ch=[
        preset_card("Indaco", "#4F5BD5", "Inter", "Il predefinito di Weft", s["preset"] == "Indaco", s["in_use"] == "Indaco"),
        preset_card("Sobrio", "#3D4451", "IBM Plex Sans", "Grafite, compatto, angoli netti", s["preset"] == "Sobrio", s["in_use"] == "Sobrio"),
        preset_card("Caldo", "#B4532A", "Nunito", "Terracotta, morbido", s["preset"] == "Caldo", s["in_use"] == "Caldo"),
        preset_card("Personalizzato", None, None, "Parti dal tuo colore", s["preset"] == "Personalizzato", False, custom=True)])

    sw_row = fr("swatches", gap=8, ch=[swatch(c, c == s["color"]) for c, _ in SWATCHES])
    hex_in = input_("", "square", None, w=150, value=s["color"], focus=state == "warning")
    hex_in["children"][0] = fr("hex-sw", w=16, h=16, r=4, fill=s["color"])
    hex_in["children"][1]["props"]["fontFamily"] = "JetBrains Mono"
    hex_in["children"][1].pop("_bind", None)
    if state == "warning":
        color_check = warning_box(s["color"], WHITE)
    else:
        color_check = contrast_line(not bad, f"Testo dei pulsanti {it(label_r)}:1 · link {it(link_r)}:1 · "
                                             + ("AA in chiaro e scuro" if not bad else f"{len(bad)} sotto la soglia"))
    mono = lambda v: tx(v, "mono", "text/secondary", size=12, lh=16)
    sections = [
        section("Temi pronti", False, "presets" in op, [tx(s["preset"], "small-strong", "text/secondary")], [presets],
                right=[tx("parti da uno", "small", "text/muted")]),
        section("Colore delle azioni", "color" in s["changed"], "color" in op,
                [rect("sw", 12, 12, s["color"], r=3), mono(s["color"]),
                 icon("check-circle", 14, "success/text") if not bad else icon("alert", 14, "danger/text")],
                [sw_row, fr("hex-row", gap=10, sh="fill", ch=[hex_in, tx("o un colore esadecimale", "small", "text/muted")]), color_check]),
        section("Carattere", "font" in s["changed"], "font" in op, [tx(s["font"], "small-strong", "text/secondary", fixed_font=s["font"])],
                [fr("font-grid", wrap=True, gap=12, w=342, extra={"crossGap": 12}, ch=[font_tile(n, d, n == s["font"]) for n, d in FONTS])]),
        section("Dimensione del testo", "size" in s["changed"], "size" in op, [tx(SIZE_LABEL[s["size"]], "small-strong", "text/secondary")],
                [segmented(list(SIZE_LABEL.values()), SIZE_LABEL[s["size"]], h=32, w=342),
                 tx("Cambia testo e interlinea; altezze dei controlli e spazi restano uguali.", "small", "text/muted", w=342)]),
        section("Angoli", "radius" in s["changed"], "corners" in op, [mono(f"{s['radius']} px")],
                [fr("corner-row", gap=12, w=342, ch=[tx("0", "small", "text/muted"), slider(s["radius"], width=226), tx("14", "small", "text/muted"), grow(),
                                                     fr("val", h=28, pad=[0, 8], r="sm", stroke="line/control", main="center", ch=[tx(f"{s['radius']} px", "small-strong", tnum=True)])])]),
    ]
    note = fr("mode-note", gap=8, sh="fill", ch=[icon("moon", 14, "text/muted"),
                                                 tx("Chiaro o scuro lo sceglie ogni persona nelle sue preferenze.", "small", "text/muted")])
    content_children = []
    if state == "applied":
        content_children.append(fr("history", h=44, pad=[0, 12], gap=8, r="md", fill="success/soft", sh="fill", ch=[
            icon("check-circle", 16, "success/text"), tx("Applicato ora da Giulia Marino", "small-strong", "success/text"), grow(),
            button("Ripristina", "ghost", ic="undo", h=28, size="small-strong")]))
    content_children += sections + [note]
    content = fr("editor-content", d="v", gap=18, pad=[20, 26, 20, 26], sh="fill", sv="fill", cross="min", clip=True, ch=content_children)

    n_changed = len(s["changed"])
    if bad:
        status = fr("status", gap=6, ch=[icon("alert", 14, "warning/text"), tx("Risolvi l'avviso per applicare", "small-strong", "warning/text")])
    elif n_changed:
        status = fr("status", gap=6, ch=[ellipse("dot", 6, "accent/default"), tx(f"{n_changed} modifiche non applicate", "small-strong")])
    else:
        status = tx("Nessuna modifica", "small", "text/muted")
    can_apply = n_changed > 0 and not bad
    footer = fr("editor-footer", d="v", gap=10, pad=[12, 26, 14, 26], sh="fill", stroke="line/default", sides=[1, 0, 0, 0], cross="min", ch=[
        fr("footer-row1", sh="fill", gap=8, ch=[status, grow(),
                                                fr("undo", gap=6, opacity=None if n_changed else 0.45, ch=[tx("Annulla", "small-strong", "text/secondary"), keys("⌘", "Z")])]),
        fr("footer-row2", sh="fill", gap=8, ch=[
            button("Torna al predefinito", "ghost", ic="reset", disabled=s["in_use"] == "Indaco" and s["preset"] == "Indaco"),
            grow(),
            button("Applica…", "primary", k="⌘ ↵", disabled=not can_apply)])])
    left = fr("editor-panel", d="v", w=420, sv="fill", fill="bg/surface", stroke="line/default", sides=[0, 1, 0, 0], cross="min", ch=[content, footer])

    preview_toolbar = fr("preview-toolbar", h=32, sh="fill", gap=10, ch=[
        segmented(["Contatti", "Trattative", "Calendario"], s["tab"], h=32),
        grow(), icon("eye", 14, "text/muted"), tx("Solo tu vedi l'anteprima", "small", "text/muted"),
        mode_switch()])
    preview = fr("preview", d=None, w=PREVIEW_W, h=PREVIEW_H, r="md", stroke="line/strong", clip=True, fill="bg/surface")
    preview["_mark"] = "preview_" + state
    if bad:
        summary = fr("check-summary", gap=8, sh="fill", ch=[
            icon("alert", 14, "danger/text"),
            tx(f"{len(bad)} verifiche sotto la soglia: testo dei pulsanti {low(label_r)}:1", "small-strong", "danger/text"),
            grow(), tx(f"{N_PAIRS - len(bad)} di {N_PAIRS} a posto", "small", "text/muted")])
    else:
        summary = fr("check-summary", gap=8, sh="fill", ch=[
            icon("check-circle", 14, "success/text"),
            tx(f"Contrasto controllato su {N_PAIRS} coppie di colori, chiaro e scuro: tutte almeno AA", "small", "success/text"), grow()])
    right_children = [preview_toolbar, preview, summary]
    if bad:
        right_children.append(fr("flag", h=24, pad=[0, 8], gap=5, r="xs", fill="danger/solid", absolute=True, x=24 + 874, y=24 + 32 + 12 + 36, ch=[
            icon("alert", 12, "danger/on", sw=2), tx(f"testo {low(label_r)}:1", "small-strong", "danger/on")]))
    right = fr("preview-area", d="v", sh="fill", sv="fill", fill="bg/chrome", pad=24, gap=12, cross="min", ch=right_children)
    body = fr("editor-body", sh="fill", sv="fill", cross="min", ch=[left, right])
    overlays = []
    if state == "confirm":
        eff, bind = shadow("dialog")
        row = lambda label, old, new: fr("diff", h=40, pad=[0, 24], gap=10, sh="fill", stroke="line/default", sides=[0, 0, 1, 0], ch=[
            tx(label, "body", "text/secondary", w=150), *old, icon("arrow-right", 14, "text/muted"), *new, grow()])
        dialog = fr("confirm-dialog", d="v", w=540, r="lg", fill="bg/raised", stroke="line/strong", effects=eff, bind=bind,
                    absolute=True, x=(W - 540) // 2, y=170, cross="min", clip=True, ch=[
            fr("dlg-head", d="v", gap=6, pad=[22, 24, 16, 24], sh="fill", cross="min", ch=[
                tx("Applicare il nuovo aspetto a tutta l'azienda?", "title"),
                tx("Lo vedranno le 14 persone di Arredi Ponte dalla prossima pagina che aprono.", "body", "text/secondary"),
                tx("Chiaro o scuro resta una scelta di ognuno.", "body", "text/secondary")]),
            fr("diff-table", d="v", gap=0, sh="fill", stroke="line/default", sides=[1, 0, 0, 0], cross="min", ch=[
                row("Colore delle azioni", [rect("o", 14, 14, "#4F5BD5", r=4), tx("#4F5BD5", "mono", "text/secondary", size=12)],
                    [rect("n", 14, 14, "#B4532A", r=4), tx("#B4532A", "mono", "text/primary", size=12)]),
                row("Carattere", [tx("Inter", "body", "text/secondary", fixed_font="Inter")], [tx("Nunito", "body-strong", fixed_font="Nunito")]),
                row("Dimensione del testo", [tx("Normale", "body", "text/secondary")], [tx("Grande", "body-strong")]),
                row("Angoli", [tx("6 px", "body", "text/secondary", tnum=True)], [tx("10 px", "body-strong", tnum=True)])]),
            fr("dlg-checks", d="v", gap=8, pad=[16, 24], sh="fill", cross="min", ch=[
                contrast_line(not bad, f"Contrasto controllato su {N_PAIRS} coppie: tutte almeno 4,5:1 per il testo, 3:1 per i segni"
                              if not bad else f"{len(bad)} coppie sotto la soglia"),
                fr("undo-note", gap=6, ch=[icon("history", 14, "text/muted"), tx("Potrai tornare all'aspetto precedente in un clic.", "small", "text/muted")])]),
            fr("dlg-foot", h=60, pad=[0, 24], gap=8, sh="fill", fill="bg/subtle", stroke="line/default", sides=[1, 0, 0, 0], ch=[
                grow(), button("Annulla", "secondary", k="Esc"), button("Applica a tutti", "primary", k="↵", focus=not bad, disabled=bool(bad))])])
        overlays = [rect("scrim", W, H, "bg/scrim", absolute=True, x=0, y=0), dialog]
    if state == "applied":
        eff, bind = shadow("popover")
        overlays = [fr("toast", h=44, pad=[0, 8, 0, 14], gap=10, r="md", fill="bg/raised", stroke="line/strong", effects=eff, bind=bind,
                       absolute=True, x=420 + (W - 420 - 440) // 2, y=H - 44 - 28, ch=[
                           icon("check-circle", 16, "success/text"), tx("Nuovo aspetto applicato a tutta l'azienda", "body-strong"),
                           divider(True, 20), button("Annulla", "ghost", k="⌘ Z", h=30)])]
    root = fr(STATE_NAMES[state] + "-light", d="v", w=W, h=H, fill="bg/chrome", typ="component", clip=True, cross="min",
              ch=[top, body, *overlays])
    return root, s


def place_editor(state, x, y, pair):
    node, s = editor(state)
    key = "ed_" + state
    pair(key, node, x, y)
    target = {"Contatti": "contacts", "Trattative": "pipeline", "Calendario": "agenda"}[s["tab"]]
    pv = "pv_" + state
    cmd("instance.create", {"component": ref(target), "parent": marked("preview_" + state), "x": 0, "y": 0}, as_=pv)
    # Scaling bakes the text sizes it finds, so the text size mode is set first.
    cmd("variable.setMode", {"ids": [ref(pv)], "collection": "Size", "mode": s["size"]})
    cmd("transform.scale", {"ids": [ref(pv)], "factor": SCALE})
    cmd("node.set", {"ids": [ref(pv)], "x": 0, "y": 0, "name": "preview/" + s["tab"]})
    # The screen's main is pinned to Light: in the dark editor, set the nested preview to Dark too.
    cmd("node.find", {"root": ref(key + "_dark"), "name": "preview/", "limit": 1}, as_=pv + "_dk")
    previews = [ref(pv), ref(pv + "_dk", "ids/0")]
    cmd("variable.setMode", {"ids": [previews[1]], "collection": "Color", "mode": "Dark"})
    # Setting one collection's mode on the nested copy resets the others: set them all on both.
    cmd("variable.setMode", {"ids": previews, "collection": "Theme", "mode": s["theme"]})
    cmd("variable.setMode", {"ids": previews, "collection": "Size", "mode": s["size"]})
    if state == "applied":
        cmd("variable.setMode", {"ids": [ref(key)], "collection": "Theme", "mode": "Warm"})


# ---------------------------------------------------------------- phone
PW, PH = 390, 844


def status_bar():
    return fr("status-bar", h=47, pad=[0, 28, 0, 32], sh="fill", ch=[
        tx("9:41", "body-strong", size=15, lh=20), grow(), icon("wifi", 16, "text/primary", sw=2),
        fr("battery", d=None, w=26, h=12, r=3, stroke="text/primary", ch=[rect("lvl", 18, 6, "text/primary", r=1, x=3, y=3)])])


def tab_bar(active="Contatti"):
    items = [("users", "Contatti"), ("calendar", "Agenda"), ("kanban", "Trattative"), ("search", "Cerca"), ("more", "Altro")]
    ch = []
    for ic, label in items:
        on = label == active
        ch.append(fr("tab/" + label, d="v", gap=3, sh="fill", h=50, main="center", cross="center", ch=[
            icon(ic, 22, "accent/text" if on else "text/muted", sw=1.8), tx(label, "micro", "accent/text" if on else "text/muted")]))
    return fr("tab-bar", d="v", w=PW, h=84, fill="bg/chrome", stroke="line/default", sides=[1, 0, 0, 0], absolute=True, x=0, y=PH - 84, cross="center", ch=[
        fr("tabs", w=PW, h=50, pad=[0, 8], ch=ch),
        fr("home-area", w=PW, h=34, main="center", cross="center", ch=[rect("home-indicator", 134, 5, "text/primary", r=3)])])


def phone_row(c):
    name, company, status, nxt, when, last, owner, value, hue = c
    sub = company + (f" · {nxt} {when}" if when else "")
    return fr("row", h=64, pad=[0, 16], gap=12, sh="fill", ch=[
        avatar(initials(name), hue, 36),
        fr("row-text", d="v", gap=2, sh="fill", cross="min", ch=[
            fr("row-top", gap=8, sh="fill", ch=[tx(name, "body-strong", size=15, lh=20), grow(),
                                               tx("€ " + value, "small-strong", "text/secondary", tnum=True) if value else None]),
            fr("row-bottom", gap=8, sh="fill", ch=[tx(sub, "small", "danger/text" if when == "oggi" else "text/muted", w=200, trunc=True), grow(),
                                                  badge(status, STATUS[status], dot=False)])]),
    ], stroke="line/default", sides=[0, 0, 1, 0])


def phone_contacts():
    today = [CONTACTS[1], CONTACTS[2], CONTACTS[7]]
    later = [CONTACTS[0], CONTACTS[5], CONTACTS[3], CONTACTS[10], CONTACTS[13]]
    eff, bind = shadow("drag")
    return fr("30-phone-contacts-light", d="v", w=PW, h=PH, fill="bg/surface", typ="component", clip=True, cross="min", ch=[
        status_bar(),
        fr("app-bar", h=44, pad=[0, 16], gap=12, sh="fill", ch=[logo(15), grow(), icon("search", 22, "text/primary", sw=1.8), avatar("GM", "violet", 28)]),
        fr("title", h=44, pad=[0, 16], gap=8, sh="fill", cross="max", ch=[tx("Contatti", "display"), tx("312 miei", "small", "text/muted"), grow()]),
        fr("search-wrap", pad=[8, 16, 4, 16], sh="fill", ch=[input_("Cerca nome, azienda, telefono", "search", None, sh="fill", h=40, fill="bg/subtle")]),
        fr("chips", h=48, pad=[0, 16], gap=8, sh="fill", clip=True, ch=[chip("Miei", True), chip("Da richiamare"), chip("Clienti"), chip("Stato", ic="filter")]),
        fr("group", h=32, pad=[8, 16, 4, 16], sh="fill", cross="max", ch=[section_label("Oggi · 3 da sentire")]),
        *[phone_row(c) for c in today],
        fr("group", h=32, pad=[12, 16, 4, 16], sh="fill", cross="max", ch=[section_label("Prossimi giorni")]),
        *[phone_row(c) for c in later],
        fr("fab", w=56, h=56, r=999, fill="accent/default", main="center", effects=eff, bind=bind, absolute=True, x=PW - 16 - 56, y=PH - 84 - 16 - 56,
           ch=[icon("plus", 24, "accent/on", sw=2)]),
        tab_bar("Contatti")])


def phone_detail():
    act = lambda ic, label: fr("quick/" + label, d="v", gap=4, h=60, sh="fill", r="md", fill="bg/subtle", main="center", cross="center",
                               ch=[icon(ic, 20, "accent/text", sw=1.8), tx(label, "small-strong", "text/primary")])
    field = lambda label, value, c="text/primary": fr("field", d="v", gap=2, h=52, pad=[0, 0], sh="fill", main="center", cross="min",
                                                      stroke="line/default", sides=[0, 0, 1, 0], ch=[tx(label, "small", "text/muted"), tx(value, "body", c, size=15, lh=20)])
    return fr("31-phone-contact-page-light", d="v", w=PW, h=PH, fill="bg/surface", typ="component", clip=True, cross="min", ch=[
        status_bar(),
        fr("nav-bar", h=44, pad=[0, 8], gap=2, sh="fill", ch=[icon("chevron-left", 24, "accent/text", sw=2), tx("Contatti", "body", "accent/text", size=16, lh=22), grow(),
                                                          fr("more", w=40, h=40, main="center", ch=[icon("more", 22, "text/primary", sw=2)])]),
        fr("head", pad=[4, 16, 16, 16], gap=14, sh="fill", ch=[
            avatar("AF", "indigo", 56),
            fr("head-text", d="v", gap=4, cross="min", ch=[
                tx("Anna Ferrari", "title-lg", size=22, lh=28),
                fr("meta", gap=8, ch=[badge("Cliente", "green"), tx("Officine Brera srl", "small", "text/secondary")]),
                tx("Responsabile acquisti · Milano", "small", "text/muted")])]),
        fr("quick", pad=[0, 16], gap=8, sh="fill", ch=[act("phone", "Chiama"), act("mail", "Email"), act("calendar", "Attività"), act("pencil", "Nota")]),
        fr("tabs", h=44, pad=[0, 16], sh="fill", stroke="line/default", sides=[0, 0, 1, 0], cross="max", ch=[
            view_tabs([("Panoramica", None), ("Attività", "12"), ("Note", "4"), ("Trattative", "2")], "Panoramica")]),
        fr("content", d="v", gap=12, pad=16, sh="fill", cross="min", ch=[
            fr("ai", d="v", gap=6, pad=12, r="md", fill="accent/soft", sh="fill", cross="min", ch=[
                fr("ai-head", gap=6, ch=[icon("sparkles", 14, "accent/text"), tx("Riassunto di Weft", "small-strong", "accent/text")]),
                tx("Cliente dal 2024, 3 ordini per € 31.200. Rinnovo 2027 in proposta, chiusura attesa entro gennaio.", "body", "text/primary", w=334)]),
            fr("next", h=60, pad=[0, 12], gap=12, r="md", stroke="line/default", sh="fill", ch=[
                checkbox(), fr("next-text", d="v", gap=2, cross="min", ch=[tx("Chiamata di rinnovo", "body-strong"), tx("Domani 10:00 · Giulia Marino", "small", "text/muted")]),
                grow(), button("Fatto", "secondary", h=30)]),
            fr("fields", d="v", gap=0, sh="fill", cross="min", ch=[
                field("Telefono", "+39 02 •••• 1823", "accent/text"),
                field("Email", "anna.ferrari@example.com", "accent/text")]),
            fr("deal", h=56, pad=[0, 12], gap=10, r="md", stroke="line/default", sh="fill", ch=[
                icon("kanban", 16, "text/secondary"),
                fr("deal-text", d="v", gap=2, cross="min", ch=[tx("Rinnovo licenze 2027", "body-strong"), tx("Proposta · chiusura 31 gen", "small", "text/muted")]),
                grow(), tx("€ 12.480", "body-strong", tnum=True)])]),
        tab_bar("Contatti")])


# ---------------------------------------------------------------- component board (light; the dark copy is made of instances)
def comp(node, name):
    node = dict(node)
    node["type"] = "component"
    node["name"] = name
    return node


def board_section(title, items, note=None):
    return fr("section/" + title, d="v", gap=14, sh="fill", cross="min", ch=[
        fr("sec-head", gap=10, sh="fill", ch=[tx(title, "title"), tx(note or "", "small", "text/muted")]),
        fr("items", gap=20, sh="fill", wrap=True, extra={"crossGap": 20}, cross="min", ch=items)])


def labelled(label, node):
    return fr("specimen", d="v", gap=8, cross="min", ch=[node, tx(label, "small", "text/muted")])


def button_state(variant, state, label="Salva", k="⌘ S"):
    fills = {"primary": {"hover": "accent/hover", "pressed": "accent/pressed"},
             "secondary": {"hover": "bg/subtle", "pressed": "bg/select"},
             "ghost": {"hover": "bg/subtle", "pressed": "bg/select"},
             "danger": {"hover": "danger/solid", "pressed": "danger/solid"}}
    b = button(label if variant != "danger" else "Elimina", variant, k=k if variant != "danger" else None,
               focus=state == "focus", disabled=state == "disabled")
    if state in ("hover", "pressed"):
        b["props"]["fill"] = {"$var": fills[variant][state]}
    return b


def component_board():
    btns = []
    for v in ["primary", "secondary", "ghost", "danger"]:
        for st in ["default", "hover", "pressed", "focus", "disabled"]:
            btns.append(labelled(f"{v} · {st}", comp(button_state(v, st), f"Button/{v.capitalize()}, State={st.capitalize()}")))
    inputs = [
        labelled("predefinito", comp(input_("Cerca nome, email…", "search", "/", w=260), "Input, State=Default")),
        labelled("focus", comp(input_("", "search", None, w=260, focus=True, value="Anna F"), "Input, State=Focus")),
        labelled("errore", comp(fr("input-error", d="v", gap=4, cross="min", ch=[
            fr("input", h=32, w=260, pad=[0, 10], r="sm", fill="bg/surface", stroke="danger/text", ch=[tx("anna.ferrari@", "body", sh="fill")]),
            fr("err", gap=6, ch=[icon("alert", 12, "danger/text", sw=2), tx("Manca il dominio: es. nome@example.com", "small", "danger/text")])]), "Input, State=Error")),
        labelled("disattivato", comp(dict(input_("Non modificabile", None, None, w=260), props={**input_("x", None, None, w=260)["props"], "opacity": 0.45}), "Input, State=Disabled")),
    ]
    badges = [labelled(h, comp(badge(n, h), f"Badge/{h}")) for n, h in
              [("Nuovo", "blue"), ("In contatto", "amber"), ("Qualificato", "violet"), ("Cliente", "green"), ("Perso", "gray"),
               ("Urgente", "red"), ("Rinnovo", "teal"), ("Partner", "indigo")]]
    misc = [
        labelled("chip", comp(chip("Da richiamare"), "Chip, State=Default")),
        labelled("chip attivo", comp(chip("Sede: Milano", True, removable=True), "Chip, State=Active")),
        labelled("aggiungi filtro", comp(chip("Filtro", ic="plus", dashed=True, k="F"), "Chip, State=Add")),
        labelled("checkbox", comp(checkbox(False), "Checkbox, State=Off")),
        labelled("checkbox on", comp(checkbox(True), "Checkbox, State=On")),
        labelled("parziale", comp(checkbox(mixed=True), "Checkbox, State=Mixed")),
        labelled("tasto", comp(kbd("K"), "Kbd")),
        labelled("combinazione", comp(keys("⌘", "K"), "Kbd/Combo")),
        labelled("avatar 24", comp(avatar("AF", "indigo", 24), "Avatar/24")),
        labelled("avatar 36", comp(avatar("MB", "teal", 36), "Avatar/36")),
        labelled("segmenti", comp(segmented(["Colonne", "Elenco"], "Colonne"), "Segmented")),
    ]
    nav = [
        labelled("voce", comp(fr("w", w=208, ch=[nav_item("calendar", "Agenda", ("G", "A"))]), "NavItem, State=Default")),
        labelled("voce attiva", comp(fr("w", w=208, ch=[nav_item("users", "Contatti", ("G", "C"), True)]), "NavItem, State=Active")),
    ]
    rows_ = []
    from screens import contacts_row
    for label, sel, cur in [("riga", False, False), ("selezionata", True, False), ("cursore tastiera", False, True)]:
        r = contacts_row(CONTACTS[0], sel, cur)
        r["width"] = 1160
        r["props"]["sizingH"] = "fixed"
        rows_.append(labelled(label, comp(r, f"TableRow, State={label}")))
    eff, bind = shadow("popover")
    menu = fr("menu", d="v", w=240, pad=6, gap=2, r="md", fill="bg/raised", stroke="line/default", effects=eff, bind=bind, cross="min", ch=[
        fr("mi", h=32, pad=[0, 8], gap=8, r="sm", sh="fill", fill="bg/select", ch=[icon("pencil", 14, "text/secondary"), tx("Modifica", "body"), grow(), kbd("E")]),
        fr("mi", h=32, pad=[0, 8], gap=8, r="sm", sh="fill", ch=[icon("tag", 14, "text/secondary"), tx("Cambia stato", "body"), grow(), kbd("S")]),
        fr("mi", h=32, pad=[0, 8], gap=8, r="sm", sh="fill", ch=[icon("user-plus", 14, "text/secondary"), tx("Assegna", "body"), grow(), kbd("A")]),
        divider(),
        fr("mi", h=32, pad=[0, 8], gap=8, r="sm", sh="fill", ch=[icon("trash", 14, "danger/text"), tx("Elimina", "body", "danger/text"), grow(), kbd("⌫")])])
    tooltip = fr("tooltip", h=28, pad=[0, 8], gap=8, r="sm", fill="text/primary", ch=[tx("Nuovo contatto", "small-strong", "bg/surface"),
                                                                                       fr("k", h=18, pad=[0, 5], r="xs", stroke="text/secondary", main="center", ch=[tx("N", "mono", "bg/surface")])])
    toast = fr("toast", h=44, pad=[0, 8, 0, 14], gap=10, r="md", fill="bg/raised", stroke="line/strong", effects=shadow("popover")[0], bind=shadow("popover")[1], ch=[
        icon("check-circle", 16, "success/text"), tx("Contatto salvato", "body-strong"), divider(True, 20), button("Annulla", "ghost", k="⌘ Z", h=30)])
    over = [labelled("menu", comp(menu, "Menu")), labelled("suggerimento con scorciatoia", comp(tooltip, "Tooltip")),
            labelled("avviso", comp(toast, "Toast"))]
    return fr("40-components-light", d="v", w=1400, pad=48, gap=40, fill="bg/surface", cross="min", ch=[
        fr("title", d="v", gap=6, cross="min", ch=[logo(18), tx("Pezzi base", "display"),
                                                   tx("Ogni schermata, e ogni plugin, usa solo questi pezzi. Raggi e colore delle azioni seguono il tema dell'azienda.", "body", "text/secondary")]),
        board_section("Pulsanti", btns, "altezza 32 · raggio sm · etichetta 13/500 · tasto suggerito a destra"),
        board_section("Campi", inputs, "altezza 32 · bordo line/control (3:1) · focus: anello 2 px + 2 px di stacco"),
        board_section("Stati ed etichette", badges, "8 tinte fisse: lo stato di un contatto ne sceglie una"),
        board_section("Piccoli pezzi", misc),
        board_section("Navigazione", nav),
        board_section("Righe di tabella", rows_, "altezza 40 · selezione = fondo bg/select · cursore = anello focus interno"),
        board_section("Sovrapposti", over, "menu e avvisi: bg/raised + ombra popover"),
    ])


# ---------------------------------------------------------------- token board (literal values, both modes side by side)
def lit_text(text, st="body", color="#1B1B21", **kw):
    n = tx(text, st, color, **kw)
    n.pop("_bind", None)
    return n


def token_board():
    INK, MUTED, LINE = "#1B1B21", "#5B5B66", "#E8E8EC"

    def h2(t, sub=None):
        return fr("h", d="v", gap=4, cross="min", ch=[lit_text(t, "title", INK, size=18, lh=24), lit_text(sub, "small", MUTED) if sub else None])

    def swatch_row(name, hexv, mode_bg, mode_ink, mode_muted):
        return fr("swatch-row", h=36, gap=12, w=520, ch=[
            fr("chip", w=36, h=28, r=6, fill=hexv[:7] if len(hexv) == 7 else hexv, stroke="#00000014" if mode_bg == "#FFFFFF" else "#FFFFFF1F"),
            lit_text(name, "mono", mode_ink, w=150, size=12),
            lit_text(hexv, "mono", mode_muted, size=12, w=90),
        ])

    def color_column(mode):
        i = 0 if mode == "light" else 1
        bg = "#FFFFFF" if i == 0 else "#16161A"
        ink = COLOR["text/primary"][i]
        muted = COLOR["text/secondary"][i]
        rows = [lit_text("Chiaro" if i == 0 else "Scuro", "heading", ink)]
        for name, vals in COLOR.items():
            rows.append(swatch_row(name, vals[i], bg, ink, muted))
        for hue, (lb, lt, db, dt) in HUES.items():
            b_, t_ = (lb, lt) if i == 0 else (db, dt)
            rows.append(fr("hue-row", h=36, gap=12, w=520, ch=[
                fr("hue", h=22, pad=[0, 8], r=4, fill=b_, ch=[lit_text(hue, "small-strong", t_)]),
                lit_text(f"hue/{hue}", "mono", ink, size=12, w=120), lit_text(f"{b_} / {t_}", "mono", muted, size=12)]))
        return fr("colors-" + mode, d="v", gap=0, pad=24, r=12, fill=bg, stroke="#00000014" if i == 0 else "#33333B", cross="min", ch=rows)

    def contrast_column(mode):
        i = 0 if mode == "light" else 1
        bgc = "#FFFFFF" if i == 0 else "#16161A"
        ink = COLOR["text/primary"][i]
        muted = COLOR["text/secondary"][i]
        rows = [fr("ch", h=28, gap=12, w=600, ch=[lit_text("Chiaro" if i == 0 else "Scuro", "heading", ink, w=320), lit_text("rapporto", "label", muted, upper=True, w=90),
                                                    lit_text("minimo", "label", muted, upper=True)])]
        for m, fg, bg, kind, r, ok in check_pairs():
            if m != mode:
                continue
            if fg.startswith("hue/"):
                hue = fg.split("/")[1]
                fgc, bgc2 = (HUES[hue][1], HUES[hue][0]) if i == 0 else (HUES[hue][3], HUES[hue][2])
            else:
                fgc, bgc2 = COLOR[fg][i], COLOR[bg][i]
            need = {"text": "4,5", "ui": "3,0", "large": "3,0"}[kind]
            level = "AAA" if (r >= 7 and kind == "text") else "AA"
            rows.append(fr("pair", h=34, gap=12, w=600, ch=[
                fr("sample", w=56, h=26, r=4, fill=bgc2, stroke="#00000014" if i == 0 else "#FFFFFF1F", main="center",
                   ch=[lit_text("Aa", "small-strong", fgc)] if kind == "text" else [rect("ui", 24, 4, fgc, r=2)]),
                lit_text(f"{fg}  su  {bg}", "mono", ink, size=11, w=252),
                lit_text(f"{it(r)}:1", "small-strong", ink, tnum=True, w=90),
                lit_text(f"{need} {'testo' if kind == 'text' else 'UI'}", "small", muted, w=70),
                fr("lvl", h=20, pad=[0, 6], r=4, fill="#E3F5EC" if i == 0 else "#14291F",
                   ch=[lit_text(("✓ " + level) if ok else "✗", "small-strong", "#17693F" if i == 0 else "#6FD3A8")])]))
        return fr("contrast-" + mode, d="v", gap=0, pad=24, r=12, fill=bgc, stroke="#00000014" if i == 0 else "#33333B", cross="min", ch=rows)

    type_rows = []
    for name, size, line, weight, track, use in TYPE:
        mono = name == "mono"
        sample = {"amount-lg": "€ 172.300,00", "mono": "⌘ K   G C   C-00412", "label": "PROSSIMA ATTIVITÀ"}.get(name, "Anna Ferrari ha chiesto il listino 2027")
        type_rows.append(fr("type-row", h=max(line + 16, 40), gap=24, w=1300, stroke=LINE, sides=[0, 0, 1, 0], ch=[
            lit_text(name, "mono", INK, size=12, w=110),
            lit_text(f"{size}/{line} · {weight}" + (f" · {track:+g}px" if track else ""), "small", MUTED, w=150, tnum=True),
            lit_text(sample, "body", INK, size=size, lh=line, weight=weight, fixed_font="JetBrains Mono" if mono else "Inter", tnum=name.startswith("amount")),
            grow(), lit_text(use, "small", MUTED)]))

    space_rows = [fr("space", h=24, gap=16, ch=[lit_text(f"space/{k}", "mono", INK, size=12, w=80), lit_text(f"{v} px", "small", MUTED, w=50, tnum=True),
                                               rect("bar", max(v, 1), 12, "#4F5BD5", r=2)]) for k, v in SPACE.items()]
    radius_items = []
    for role, val, use in [("xs", 4, "tasti, checkbox, etichette"), ("sm", 6, "pulsanti, campi, chip, righe"), ("md", 8, "schede, pannelli, menu"),
                           ("lg", 12, "dialoghi, barra comandi"), ("full", 999, "avatar, interruttori")]:
        radius_items.append(fr("radius", d="v", gap=8, cross="min", ch=[
            fr("r", w=96, h=64, r=min(val, 32), fill="#EEF0FC", stroke="#4F5BD5"),
            lit_text(f"radius/{role} · {val if val < 999 else '∞'} px", "mono", INK, size=12), lit_text(use, "small", MUTED)]))

    def shadow_card(label, eff, bg, ink, card):
        return fr("shadow", d="v", gap=10, cross="min", ch=[
            fr("sc", w=180, h=90, r=8, fill=card, effects=eff, stroke="#00000014" if bg == "#F7F7F9" else "#33333B"), lit_text(label, "small", ink)])

    shadows_l = fr("shadows-l", gap=32, pad=32, r=12, fill="#F7F7F9", ch=[
        shadow_card("nessuna · solo linea", None, "#F7F7F9", MUTED, "#FFFFFF"),
        shadow_card("popover · 0 4 12 −2 / 10%", [{"type": "dropShadow", "color": "#10101A1A", "offset": [0, 4], "radius": 12, "spread": -2}], "#F7F7F9", MUTED, "#FFFFFF"),
        shadow_card("dialog · 0 16 48 −8 / 24%", [{"type": "dropShadow", "color": "#10101A3D", "offset": [0, 16], "radius": 48, "spread": -8}], "#F7F7F9", MUTED, "#FFFFFF"),
        shadow_card("trascina · 0 8 24 −6 / 20%", [{"type": "dropShadow", "color": "#10101A33", "offset": [0, 8], "radius": 24, "spread": -6}], "#F7F7F9", MUTED, "#FFFFFF")])
    shadows_d = fr("shadows-d", gap=32, pad=32, r=12, fill="#101014", ch=[
        shadow_card("nessuna · solo linea", None, "#101014", "#A0A0AB", "#16161A"),
        shadow_card("popover · 0 4 16 −2 / 50%", [{"type": "dropShadow", "color": "#00000080", "offset": [0, 4], "radius": 16, "spread": -2}], "#101014", "#A0A0AB", "#1E1E24"),
        shadow_card("dialog · 0 16 48 −8 / 70%", [{"type": "dropShadow", "color": "#000000B3", "offset": [0, 16], "radius": 48, "spread": -8}], "#101014", "#A0A0AB", "#1E1E24"),
        shadow_card("trascina · 0 8 24 −6 / 70%", [{"type": "dropShadow", "color": "#000000B3", "offset": [0, 8], "radius": 24, "spread": -6}], "#101014", "#A0A0AB", "#1E1E24")])

    def focus_demo(i):
        surface = COLOR["bg/surface"][i]
        ring = COLOR["focus/ring"][i]
        ink = COLOR["text/primary"][i]
        line = COLOR["line/strong"][i]
        fx = [{"type": "dropShadow", "color": ring, "offset": [0, 0], "radius": 0, "spread": 4},
              {"type": "dropShadow", "color": surface, "offset": [0, 0], "radius": 0, "spread": 2}]
        return fr("focus", gap=28, pad=32, r=12, fill=surface, stroke=line, ch=[
            fr("b", h=32, pad=[0, 12], r=6, fill="#4F5BD5", effects=fx, ch=[lit_text("Salva", "body-strong", "#FFFFFF")]),
            fr("i", h=32, w=200, pad=[0, 10], r=6, fill=surface, stroke=ring, effects=fx, ch=[lit_text("Anna F", "body", ink)]),
            fr("row", h=40, w=260, pad=[0, 12], fill=surface, effects=[{"type": "innerShadow", "color": ring, "offset": [0, 0], "radius": 0, "spread": 2}],
               ch=[lit_text("Riga col cursore della tastiera", "body", ink)]),
            lit_text(f"focus/ring {ring} · {it(ratio(ring, surface))}:1", "mono", COLOR["text/secondary"][i], size=12)])

    accent_cols = []
    for i, mode in ((0, "Chiaro"), (1, "Scuro")):
        bg = COLOR["bg/surface"][i]
        ink = COLOR["text/primary"][i]
        items = []
        for k in ["accent/default", "accent/hover", "accent/pressed", "accent/soft", "accent/text", "focus/ring"]:
            c = COLOR[k][i]
            items.append(fr("acc", d="v", gap=6, cross="min", ch=[
                fr("a", w=84, h=48, r=6, fill=c, main="center", ch=[lit_text("Aa", "body-strong", COLOR["accent/on"][i] if k in ("accent/default", "accent/hover", "accent/pressed") else COLOR["accent/text"][i] if k == "accent/soft" else bg)]),
                lit_text(k.split("/")[1], "mono", ink, size=12), lit_text(c, "mono", COLOR["text/secondary"][i], size=11)]))
        accent_cols.append(fr("accent-" + mode, d="v", gap=12, pad=24, r=12, fill=bg, stroke="#00000014" if i == 0 else "#33333B", cross="min",
                              ch=[lit_text(mode, "heading", ink), fr("accs", gap=12, ch=items)]))

    return fr("41-tokens", d="v", w=1400, pad=48, gap=44, fill="#FFFFFF", cross="min", ch=[
        fr("title", d="v", gap=6, cross="min", ch=[logo(18), lit_text("Token", "display", INK),
                                                   lit_text("Valori del tema Indaco (Indigo). Ogni coppia testo e fondo ha il contrasto calcolato (WCAG 2.2).", "body", MUTED)]),
        h2("Indaco: le varianti delle azioni", "Il colore delle azioni è l'unico colore forte. Testo sopra: bianco, 5,54:1."),
        fr("accent-cols", gap=24, cross="min", ch=accent_cols),
        h2("Colori", "Neutri freddi, stati di successo, attenzione ed errore, 8 tinte per stati ed etichette."),
        fr("color-cols", gap=24, cross="min", ch=[color_column("light"), color_column("dark")]),
        h2("Contrasto", f"{N_PAIRS} coppie, tutte sopra la soglia. Testo normale 4,5:1, parti dell'interfaccia 3:1."),
        fr("contrast-cols", gap=24, cross="min", ch=[contrast_column("light"), contrast_column("dark")]),
        h2("Scala tipografica", "Inter per tutto; cifre tabellari per importi e conteggi; JetBrains Mono solo per tasti e logo."),
        fr("type", d="v", gap=0, cross="min", ch=type_rows),
        h2("Spaziature", "Base 4 px."),
        fr("spaces", d="v", gap=6, cross="min", ch=space_rows),
        h2("Angoli", "Base 6 px; l'azienda la sceglie fra 0 e 14 px e gli altri raggi la seguono."),
        fr("radii", gap=32, cross="min", ch=radius_items),
        h2("Ombre", "Le superfici sono piatte. Le ombre servono solo a ciò che sta sopra."),
        fr("shadows", d="v", gap=16, cross="min", ch=[shadows_l, shadows_d]),
        h2("Focus visibile", "Anello di 2 px con 2 px di stacco, solo da tastiera, mai tolto."),
        fr("focus", d="v", gap=16, cross="min", ch=[focus_demo(0), focus_demo(1)]),
    ])


# ---------------------------------------------------------------- logo
def logo_frames():
    def mark(gt, word, size=64):
        return [lit_text(">", "mono", gt, size=size, lh=round(size * 1.2), weight=700),
                lit_text("weft", "mono", word, size=size, lh=round(size * 1.2), weight=700) if word else None]
    light = fr("weft-logo-light", gap=26, ch=mark("#4F5BD5", "#1B1B21"))
    dark = fr("weft-logo-dark", gap=26, ch=mark("#8F98F5", "#E6E6EA"))
    symbol = fr("weft-symbol", w=64, h=64, main="center", ch=mark("#4F5BD5", None, 56)[:1])
    fav = fr("weft-favicon", w=64, h=64, r=14, fill="#4F5BD5", main="center", ch=[lit_text(">", "mono", "#FFFFFF", size=48, lh=56, weight=700)])
    return light, dark, symbol, fav


def build(want, page):
    from build import pair
    if want("editor"):
        page("Theme editor")
        y = 0
        for st in ["initial", "preset", "warning", "confirm", "applied"]:
            place_editor(st, 0, y, pair)
            y += H + 160
    if want("phone"):
        page("Phone")
        pair("ph_list", phone_contacts(), 0, 0, w=PW)
        pair("ph_detail", phone_detail(), 2 * PW + 240, 0, w=PW)
    if want("components"):
        page("Components")
        emit_tree(component_board(), "cb", x=0, y=0)
        cmd("variable.setMode", {"ids": [ref("cb")], "collection": "Color", "mode": "Light"})
        cmd("edit.duplicate", {"ids": [ref("cb")], "dx": 1520, "dy": 0}, as_="cb_dark")
        cmd("variable.setMode", {"ids": [ref("cb_dark", "ids/0")], "collection": "Color", "mode": "Dark"})
        cmd("node.set", {"ids": [ref("cb_dark", "ids/0")], "name": "40-components-dark", "fill": {"$var": "bg/surface"}})
        export(ref("cb"))
        export(ref("cb_dark", "ids/0"))
    if want("tokens"):
        page("Tokens")
        emit_tree(token_board(), "tb", x=0, y=0)
        export(ref("tb"))
    if want("logo"):
        page("Logo")
        l, d, s, f = logo_frames()
        emit_tree(l, "lg_l", x=0, y=0)
        emit_tree(d, "lg_d", x=0, y=200)
        emit_tree(s, "lg_s", x=0, y=400)
        emit_tree(f, "lg_f", x=120, y=400)
        for k in ("lg_l", "lg_d", "lg_s", "lg_f"):
            export(ref(k), "png", "svg")
