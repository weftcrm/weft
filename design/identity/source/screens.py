# SPDX-License-Identifier: AGPL-3.0-only
"""Weft screens. Example data is invented: companies and people do not exist."""

from lib import fr, tx, icon, rect, ellipse, grow
from parts import (avatar, badge, button, checkbox, chip, divider, focus_fx, icon_button, input_, kbd, keys,
                   key_hints, logo, nav_item, page_header, section_label, segmented, shadow, sidebar)

W, H = 1440, 900

STATUS = {"Nuovo": "blue", "In contatto": "amber", "Qualificato": "violet", "Cliente": "green", "Perso": "gray"}

CONTACTS = [
    # name, company, status, next, when, last, owner, value, hue
    ("Anna Ferrari", "Officine Brera srl", "Cliente", "Chiamata di rinnovo", "domani 10:00", "ieri", "Giulia M.", "12.480", "indigo"),
    ("Marco Bassi", "Bassi Impianti snc", "In contatto", "Inviare preventivo", "oggi", "3 g fa", "Luca R.", "6.950", "teal"),
    ("Chiara Esposito", "Studio Esposito", "Nuovo", "Prima chiamata", "oggi 15:30", "—", "Giulia M.", "", "amber"),
    ("Davide Colombo", "Colombo Logistica spa", "Qualificato", "Visita in sede", "16 dic", "5 g fa", "Sara P.", "18.200", "blue"),
    ("Elena Ricci", "Panificio Ricci", "Cliente", "Ordine ricorrente", "4 gen", "2 sett fa", "Giulia M.", "2.086", "green"),
    ("Francesco Gallo", "Gallo & Figli", "In contatto", "Follow-up offerta", "14 dic", "ieri", "Luca R.", "9.400", "violet"),
    ("Giorgia Conti", "Cantina Conti", "Perso", "—", "", "2 mesi fa", "Sara P.", "", "red"),
    ("Luca Moretti", "Moretti Arredamenti", "Nuovo", "Richiamare", "lun 14 dic", "oggi", "Giulia M.", "", "gray"),
    ("Sara Lombardi", "Farmacia Lombardi", "Cliente", "Rinnovo contratto", "febbraio", "1 mese fa", "Luca R.", "4.320", "teal"),
    ("Paolo Greco", "Greco Costruzioni srl", "Qualificato", "Sopralluogo", "18 dic", "4 g fa", "Sara P.", "27.500", "amber"),
    ("Valentina Riva", "Hotel Riviera", "In contatto", "Demo del prodotto", "17 dic", "2 g fa", "Giulia M.", "7.800", "indigo"),
    ("Alessandro Bruno", "Bruno Meccanica", "Nuovo", "Prima chiamata", "21 dic", "—", "Luca R.", "", "blue"),
    ("Martina Fontana", "Fontana Design", "Cliente", "Consegna ordine", "22 dic", "6 g fa", "Sara P.", "3.150", "violet"),
    ("Roberto Costa", "Costa Trasporti", "Qualificato", "Inviare listino", "15 dic", "1 g fa", "Giulia M.", "11.900", "green"),
    ("Ilaria Marchetti", "Ottica Marchetti", "In contatto", "Richiamare", "16 dic", "3 g fa", "Luca R.", "1.740", "red"),
]


def initials(name):
    return "".join(p[0] for p in name.split()[:2])


# ---------------------------------------------------------------- 01 contacts list
COLS = [("", 36), ("Nome", 212), ("Azienda", 176), ("Stato", 124), ("Prossima attività", 236),
        ("Ultimo contatto", 124), ("Assegnato", 104), ("Valore aperto", 124)]


def contacts_row(c, selected=False, cursor=False):
    name, company, status, nxt, when, last, owner, value, hue = c
    overdue = when == "oggi"
    cells = [
        fr("cell", w=36, h=40, ch=[checkbox(on=selected)]),
        fr("cell", w=212, h=40, gap=10, ch=[avatar(initials(name), hue, 24), tx(name, "body-strong", trunc=True, w=172)]),
        fr("cell", w=176, h=40, ch=[tx(company, "body", "text/secondary", w=164, trunc=True)]),
        fr("cell", w=124, h=40, ch=[badge(status, STATUS[status])]),
        fr("cell", w=236, h=40, gap=6, clip=True, ch=[tx(nxt, "body", "text/primary" if nxt != "—" else "text/muted"),
                                            tx(("· " + when) if when else "", "body", "danger/text" if overdue else "text/muted")]),
        fr("cell", w=124, h=40, ch=[tx(last, "body", "text/secondary")]),
        fr("cell", w=104, h=40, ch=[tx(owner, "body", "text/secondary")]),
        fr("cell", w=124, h=40, main="max", ch=[tx(("€ " + value) if value else "—", "body-strong" if value else "body",
                                                   "text/primary" if value else "text/muted", tnum=True)]),
    ]
    eff, bind = (None, {})
    if cursor:
        eff = [{"type": "innerShadow", "color": "#4F5BD5", "offset": [0, 0], "radius": 0, "spread": 2}]
        bind = {"effects/0/color": "focus/ring"}
    return fr("row" + (" (selezionata)" if selected else "") + (" (cursore)" if cursor else ""), h=40, sh="fill",
              pad=[0, 12, 0, 12], fill="bg/select" if selected else "bg/surface", stroke="line/default",
              sides=[0, 0, 1, 0], ch=cells, effects=eff, bind=bind, r=None)


def table_head(cols):
    ch = []
    for label, w in cols:
        if label == "":
            ch.append(fr("cell", w=w, h=36, ch=[checkbox(mixed=True)]))
        else:
            ch.append(fr("cell", w=w, h=36, gap=4, main="max" if label.startswith("Valore") else None, ch=[
                tx(label, "label", "text/muted", upper=True),
                icon("chevron-down", 12, "text/muted") if label == "Nome" else None]))
    return fr("table-head", h=36, sh="fill", pad=[0, 12, 0, 12], fill="bg/subtle", stroke="line/default", sides=[0, 0, 1, 0], ch=ch)


def view_tabs(tabs, active):
    ch = []
    for label, count in tabs:
        on = label == active
        ch.append(fr("tab", d="v", gap=0, h=40, cross="center", ch=[
            fr("tab-label", h=38, gap=6, pad=[0, 2], ch=[
                tx(label, "body-strong" if on else "body", "text/primary" if on else "text/secondary"),
                tx(count, "small", "text/muted", tnum=True) if count else None]),
            rect("underline", 10, 2, "accent/default" if on else "bg/surface", sh="fill")]))
    return fr("tabs", gap=20, ch=ch)


def contacts_main(selected=(1, 3, 5), cursor=1, bulk=True):
    rows = [contacts_row(c, i in selected, i == cursor) for i, c in enumerate(CONTACTS)]
    header = page_header("Contatti", "1.248", actions=[
        button("Importa", "secondary", ic="upload"),
        button("Nuovo contatto", "primary", ic="plus", k="N")])
    tabs = fr("views", h=40, pad=[0, 24], sh="fill", stroke="line/default", sides=[0, 0, 1, 0], cross="max", ch=[
        view_tabs([("Tutti", "1.248"), ("Miei", "312"), ("Da richiamare", "18"), ("Clienti", "406")], "Miei"),
        fr("addview", h=38, gap=6, pad=[0, 0, 0, 16], ch=[icon("plus", 14, "text/muted"), tx("Vista", "body", "text/muted")]),
        grow()])
    toolbar = fr("toolbar", h=52, pad=[0, 24], gap=8, sh="fill", ch=[
        input_("Cerca nome, email, telefono…", "search", "/", w=300),
        chip("Stato: In contatto", True, removable=True),
        chip("Sede: Milano", True, removable=True),
        chip("Filtro", ic="plus", dashed=True, k="F"),
        grow(),
        tx("Ordina", "small", "text/muted"),
        fr("sort", h=26, pad=[0, 8], gap=4, r="sm", ch=[tx("Nome A–Z", "small-strong", "text/secondary"), icon("chevron-down", 12, "text/muted")]),
        icon_button("columns", h=28)])
    table = fr("table", d="v", sh="fill", sv="fill", pad=[0, 24, 0, 24], gap=0, cross="min", clip=True,
               ch=[table_head(COLS), *rows])
    footer = fr("footer", h=44, pad=[0, 24], sh="fill", stroke="line/default", sides=[1, 0, 0, 0], ch=[
        key_hints([("J K", "muovi"), ("X", "seleziona"), ("↵", "apri"), ("E", "modifica"), ("?", "tutte le scorciatoie")]),
        grow(),
        tx("1–15 di 312", "small", "text/muted", tnum=True),
        fr("pager", gap=4, pad=[0, 0, 0, 12], ch=[icon_button("chevron-left", h=26), icon_button("chevron-right", h=26)])])
    ch = [header, tabs, toolbar, table, footer]
    main = fr("Main", d="v", sh="fill", sv="fill", fill="bg/surface", cross="min", ch=ch)
    if bulk:
        eff, bind = shadow("dialog")
        bar = fr("bulk-bar", h=44, pad=[0, 6, 0, 14], gap=4, r="md", fill="bg/raised", stroke="line/strong",
                 effects=eff, bind=bind, absolute=True, x=(W - 232) // 2 - 330, y=H - 44 - 64, ch=[
                     checkbox(on=True), tx("3 selezionati", "body-strong"), divider(True, 20),
                     button("Cambia stato", "ghost", k="S", h=32),
                     button("Assegna", "ghost", k="A", h=32),
                     button("Attività", "ghost", k="T", h=32),
                     button("Esporta", "ghost", ic="download", h=32),
                     divider(True, 20),
                     fr("close", h=32, pad=[0, 8], gap=6, ch=[icon("x", 14, "text/muted"), kbd("Esc")])])
        main["children"].append(bar)
    return main


def app(name, active, main, overlays=()):
    return fr(name, d="h", w=W, h=H, fill="bg/surface", cross="min", gap=0, typ="component", clip=True,
              ch=[sidebar(active, H), main, *overlays])
