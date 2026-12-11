# SPDX-License-Identifier: AGPL-3.0-only
"""Contact page, deal pipeline, command bar and agenda. Example data is invented."""

from lib import fr, tx, icon, rect, ellipse, grow
from parts import (avatar, badge, button, checkbox, chip, divider, focus_fx, icon_button, input_, kbd, keys,
                   key_hints, page_header, section_label, segmented, shadow)
from screens import W, H, contacts_main, view_tabs, CONTACTS, STATUS

MAIN_W = W - 232


# ---------------------------------------------------------------- 02 contact page
def timeline_item(ic, title, body, meta, extra=None):
    return fr("activity", gap=12, cross="min", sh="fill", ch=[
        fr("activity-icon", w=28, h=28, r=999, fill="bg/subtle", main="center", ch=[icon(ic, 14, "text/secondary")]),
        fr("activity-body", d="v", gap=4, sh="fill", cross="min", ch=[
            fr("activity-head", gap=8, sh="fill", ch=[tx(title, "body-strong"), *(extra or []), grow(), tx(meta, "small", "text/muted")]),
            tx(body, "body", "text/secondary", w=600) if body else None,
        ])])


def kv(label, value_nodes):
    return fr("field", h=30, gap=12, sh="fill", ch=[tx(label, "small", "text/muted", w=112), *value_nodes])


def panel_heading(title, right=None):
    return fr("panel-heading", h=28, sh="fill", gap=8, ch=[tx(title, "heading"), grow(), *(right or [])])


def deal_card(title, amount, stage, hue, when, progress):
    return fr("deal", d="v", gap=8, pad=12, r="md", stroke="line/default", fill="bg/surface", sh="fill", cross="min", ch=[
        fr("deal-head", sh="fill", ch=[tx(title, "body-strong"), grow(), tx("€ " + amount, "body-strong", tnum=True)]),
        fr("deal-meta", sh="fill", gap=8, ch=[badge(stage, hue), tx(when, "small", "text/muted"), grow()]),
    ])


def contact_main():
    top = fr("topbar", h=48, pad=[0, 24], gap=8, sh="fill", stroke="line/default", sides=[0, 0, 1, 0], ch=[
        tx("Contatti", "body", "text/secondary"), tx("/", "body", "text/muted"), tx("Anna Ferrari", "body-strong"),
        grow(), tx("1 di 312", "small", "text/muted", tnum=True),
        fr("prevnext", gap=4, pad=[0, 0, 0, 8], ch=[icon_button("chevron-left", h=26), kbd("K"), icon_button("chevron-right", h=26), kbd("J")])])
    head = fr("record-head", h=92, pad=[0, 24], gap=16, sh="fill", ch=[
        avatar("AF", "indigo", 48),
        fr("record-title", d="v", gap=4, cross="min", ch=[
            fr("name-row", gap=10, ch=[tx("Anna Ferrari", "title-lg"), badge("Cliente", "green")]),
            fr("record-sub", gap=6, ch=[icon("building", 14, "text/muted"), tx("Responsabile acquisti · Officine Brera srl", "body", "text/secondary"),
                                        tx("·", "body", "text/muted"), icon("pin", 14, "text/muted"), tx("Milano", "body", "text/secondary")])]),
        grow(),
        button("Chiama", "secondary", ic="phone", k="C"),
        button("Email", "secondary", ic="mail", k="M"),
        button("Attività", "secondary", ic="calendar", k="T"),
        button("Nota", "primary", ic="pencil", k="N"),
        icon_button("more")])
    tabs = fr("record-tabs", h=40, pad=[0, 24], sh="fill", stroke="line/default", sides=[0, 0, 1, 0], cross="max", ch=[
        view_tabs([("Panoramica", None), ("Attività", "12"), ("Note", "4"), ("Trattative", "2"), ("File", "3"),
                   ("Relazioni", "2"), ("Storico", None)], "Panoramica"), grow()])

    task = lambda title, meta, due_hue, due: fr("task", h=52, pad=[0, 12], gap=12, sh="fill", r="md", stroke="line/default", ch=[
        checkbox(), fr("task-text", d="v", gap=2, cross="min", ch=[tx(title, "body-strong"), tx(meta, "small", "text/muted")]),
        grow(), badge(due, due_hue, dot=False), button("Completa", "ghost", k="⌘ ↵", h=28)])
    composer = fr("composer", d="v", gap=10, pad=12, r="md", stroke="line/strong", fill="bg/surface", sh="fill", cross="min", ch=[
        tx("Scrivi una nota o registra una chiamata…", "body", "text/muted"),
        fr("composer-bar", gap=6, sh="fill", ch=[chip("Nota", True, ic="pencil"), chip("Chiamata", ic="phone"), chip("Email", ic="mail"),
                                                 grow(), tx("salva", "small", "text/muted"), keys("⌘", "↵")])])
    left = fr("timeline", d="v", gap=16, pad=24, sh="fill", sv="fill", cross="min", clip=True, ch=[
        fr("next-head", sh="fill", ch=[section_label("Prossime"), grow(), tx("2 aperte", "small", "text/muted")]),
        task("Chiamata di rinnovo", "Giulia Marino · sede Milano", "amber", "domani 10:00"),
        task("Inviare listino 2027", "Giulia Marino", "gray", "ven 18 dic"),
        composer,
        fr("feed-head", sh="fill", ch=[section_label("Attività"), grow(), segmented(["Tutto", "Chiamate", "Note", "Email"], "Tutto")]),
        timeline_item("phone", "Chiamata con Anna · 12 min", "Ha chiesto il listino 2027 per 40 postazioni. Richiamare dopo il 15 per la conferma dell'ordine.", "Giulia Marino · ieri 16:20"),
        timeline_item("mail", "Email inviata: offerta di rinnovo 2027", "Allegato Offerta_rinnovo_2027.pdf · aperta 2 volte", "Giulia Marino · 9 dic"),
        timeline_item("tag", "Stato cambiato", None, "Luca Rossi · 3 dic", extra=[badge("In contatto", "amber"), icon("arrow-right", 14, "text/muted"), badge("Cliente", "green")]),
        timeline_item("paperclip", "File allegato: Contratto_quadro_2026.pdf", "PDF · 240 KB · link di download attivo fino al 9 dic", "Sara Pellegrini · 2 dic"),
        timeline_item("pencil", "Nota", "Preferisce essere contattata la mattina, prima delle 11.", "Giulia Marino · 28 nov"),
    ])
    ai = fr("ai-summary", d="v", gap=8, pad=14, r="md", fill="accent/soft", sh="fill", cross="min", ch=[
        fr("ai-head", gap=8, sh="fill", ch=[icon("sparkles", 16, "accent/text"), tx("Riassunto di Weft", "heading", "accent/text"), grow(),
                                            tx("oggi 9:12", "small", "text/secondary")]),
        tx("Cliente dal 2024, 3 ordini per € 31.200. Ha chiesto il listino 2027 per 40 postazioni: il rinnovo è in proposta, chiusura attesa entro gennaio.",
           "body", "text/primary", w=304),
        fr("ai-foot", gap=8, sh="fill", ch=[tx("Da 12 attività e 4 note", "small", "text/secondary"), grow(),
                                            fr("ask", gap=6, ch=[tx("Chiedi", "small-strong", "accent/text"), keys("⌘", "J")])])])
    data = fr("data", d="v", gap=0, sh="fill", cross="min", ch=[
        panel_heading("Dati", [fr("edit", gap=6, ch=[tx("Modifica", "small-strong", "text/secondary"), kbd("E")])]),
        kv("Email", [tx("anna.ferrari@officine-brera.example", "body", "accent/text", w=208, trunc=True)]),
        kv("Telefono", [tx("+39 02 5550 1823", "body", tnum=True)]),
        kv("Fonte", [tx("Fiera Milano 2024", "body")]),
        kv("Sede", [tx("Milano", "body")]),
        kv("Assegnata a", [avatar("GM", "violet", 20), tx("Giulia Marino", "body")]),
        kv("Codice cliente", [tx("C-00412", "body", tnum=True)]),
    ])
    deals = fr("deals", d="v", gap=8, sh="fill", cross="min", ch=[
        panel_heading("Trattative", [tx("Vendite", "micro", "text/muted"),
                                     fr("new", gap=4, ch=[icon("plus", 14, "text/secondary"), tx("Nuova", "small-strong", "text/secondary")])]),
        deal_card("Rinnovo licenze 2027", "12.480", "Proposta", "amber", "chiusura 31 gen", 0.6),
        deal_card("Ampliamento sede Torino", "6.300", "Vinta", "green", "chiusa 14 ott", 1.0),
    ])
    rel = fr("relations", d="v", gap=4, sh="fill", cross="min", ch=[
        panel_heading("Relazioni"),
        fr("rel", h=32, gap=10, sh="fill", ch=[avatar("PF", "teal", 20), tx("Paolo Ferrari", "body"), tx("familiare", "small", "text/muted")]),
        fr("rel", h=32, gap=10, sh="fill", ch=[fr("org", w=20, h=20, r="xs", fill="bg/subtle", main="center", ch=[icon("building", 12, "text/secondary")]),
                                                tx("Officine Brera srl", "body"), tx("azienda", "small", "text/muted")])])
    right = fr("side-panel", d="v", w=380, sv="fill", gap=16, pad=[20, 24, 20, 24], stroke="line/default", sides=[0, 0, 0, 1],
               cross="min", clip=True, ch=[ai, data, divider(), deals, divider(), rel])
    body = fr("record-body", sh="fill", sv="fill", cross="min", ch=[left, right])
    return fr("Main", d="v", sh="fill", sv="fill", fill="bg/surface", cross="min", ch=[top, head, tabs, body])


# ---------------------------------------------------------------- 03 pipeline
STAGES = [
    ("Nuova", "blue", 5, "32.400", [
        ("Arredo uffici 2° piano", "Colombo Logistica spa", "14.200", "22 dic", "DC", "blue"),
        ("Fornitura scrivanie", "Moretti Arredamenti", "8.600", "8 gen", "LM", "gray"),
        ("Reception nuova sede", "Bruno Meccanica", "5.700", "15 gen", "AB", "blue"),
        ("Sedute sala riunioni", "Studio Esposito", "3.900", "20 gen", "CE", "amber")]),
    ("Qualificata", "violet", 6, "51.900", [
        ("Ristrutturazione showroom", "Greco Costruzioni srl", "27.500", "18 dic", "PG", "amber"),
        ("Uffici direzione", "Costa Trasporti", "11.900", "12 gen", "RC", "green"),
        ("Arredo camere (12)", "Hotel Riviera", "7.800", "17 dic", "VR", "indigo"),
        ("Banco vendita", "Farmacia Lombardi", "4.320", "feb", "SL", "teal")]),
    ("Proposta", "amber", 5, "48.200", [
        ("Rinnovo licenze 2027", "Officine Brera srl", "12.480", "31 gen", "AF", "indigo"),
        ("Scaffalature magazzino", "Bassi Impianti snc", "6.950", "oggi", "MB", "teal"),
        ("Lounge e bar", "Hotel Riviera", "9.400", "14 dic", "VR", "indigo"),
        ("Espositori negozio", "Ottica Marchetti", "1.740", "16 dic", "IM", "red")]),
    ("Negoziazione", "teal", 4, "39.800", [
        ("Sede Torino, fase 2", "Colombo Logistica spa", "18.200", "16 dic", "DC", "blue"),
        ("Open space", "Fontana Design", "13.014", "22 dic", "MF", "violet"),
        ("Arredo enoteca", "Cantina Conti", "6.500", "9 gen", "GC", "red"),
        ("Laboratorio", "Panificio Ricci", "2.086", "4 gen", "ER", "green")]),
    ("Vinte · dicembre", "green", 3, "12.000", [
        ("Ampliamento sede Torino", "Officine Brera srl", "6.300", "vinta 2 dic", "AF", "indigo"),
        ("Vetrine", "Fontana Design", "3.150", "vinta 4 dic", "MF", "violet"),
        ("Sala d'attesa", "Farmacia Lombardi", "2.550", "vinta 9 dic", "SL", "teal")]),
]


def kanban_card(title, company, amount, when, ini, hue, focus=False, won=False):
    overdue = when == "oggi"
    eff, bind = focus_fx() if focus else (None, {})
    return fr("deal-card" + (" (focus)" if focus else ""), d="v", gap=6, pad=12, r="md", fill="bg/surface",
              stroke="line/default", sh="fill", cross="min", effects=eff, bind=bind, ch=[
                  tx(title, "body-strong", w=184),
                  tx(company, "small", "text/secondary"),
                  fr("deal-foot", gap=8, sh="fill", pad=[4, 0, 0, 0], ch=[
                      tx("€ " + amount, "body-strong", tnum=True), grow(),
                      icon("check-circle", 14, "success/text") if won else icon("calendar", 14, "danger/text" if overdue else "text/muted"),
                      tx(when, "small-strong" if overdue else "small", "danger/text" if overdue else "text/muted"),
                      avatar(ini, hue, 20)])])


def pipeline_main():
    header = page_header("Trattative", "20 aperte · € 172.300", actions=[
        segmented(["Colonne", "Elenco"], "Colonne"),
        button("Nuova trattativa", "primary", ic="plus", k="N")])
    toolbar = fr("toolbar", h=52, pad=[0, 24], gap=8, sh="fill", ch=[
        input_("Cerca trattativa…", "search", "/", w=260),
        chip("Mie", True),
        chip("Chiusura: questo trimestre", True, removable=True),
        chip("Filtro", ic="plus", dashed=True, k="F"),
        grow(),
        tx("Valore ponderato", "small", "text/muted"), tx("€ 98.460", "small-strong", tnum=True)])
    cols = []
    for si, (stage, hue, count, total, cards) in enumerate(STAGES):
        cc = []
        for ci, (t, comp, amt, when, ini, h) in enumerate(cards):
            cc.append(kanban_card(t, comp, amt, when, ini, h, focus=(si == 2 and ci == 0), won=si == 4))
        more = count - len(cards)
        cols.append(fr("column/" + stage, d="v", w=None, sh="fill", sv="fill", gap=8, pad=8, r="md", fill="bg/chrome",
                       cross="min", clip=True, ch=[
                           fr("column-head", h=32, pad=[0, 4], gap=8, sh="fill", ch=[
                               ellipse("dot", 8, f"hue/{hue}/text"), tx(stage, "body-strong"), tx(str(count), "small", "text/muted"),
                               grow(), tx("€ " + total, "small-strong", "text/secondary", tnum=True)]),
                           *cc,
                           fr("column-more", h=28, pad=[0, 4], gap=6, sh="fill", ch=[
                               icon("plus", 14, "text/muted"),
                               tx(f"Aggiungi · {more} {'altra' if more == 1 else 'altre'}" if more > 0 else "Aggiungi", "small", "text/muted")])]))
    board = fr("board", gap=12, pad=[4, 24, 16, 24], sh="fill", sv="fill", cross="min", ch=cols)
    footer = fr("footer", h=44, pad=[0, 24], sh="fill", stroke="line/default", sides=[1, 0, 0, 0], ch=[
        key_hints([("H L", "colonna"), ("J K", "trattativa"), ("⇧ L", "fase successiva"), ("↵", "apri"), ("N", "nuova")]),
        grow(), tx("Puoi anche trascinare le schede", "small", "text/muted")])
    return fr("Main", d="v", sh="fill", sv="fill", fill="bg/surface", cross="min", ch=[header, toolbar, board, footer])


# ---------------------------------------------------------------- 04 command bar
def cmd_item(lead, title_nodes, sub=None, right=None, selected=False):
    ch = [lead, *title_nodes]
    if sub:
        ch.append(tx(sub, "small", "text/muted"))
    ch.append(grow())
    if right:
        ch += right
    return fr("item" + (" (scelto)" if selected else ""), h=40, pad=[0, 10], gap=10, r="sm", sh="fill",
              fill="bg/select" if selected else None, ch=ch)


def group_label(t):
    return fr("group", h=28, pad=[8, 10, 2, 10], sh="fill", cross="max", ch=[section_label(t)])


def palette():
    eff, bind = shadow("dialog")
    return fr("command-bar", d="v", w=640, r="lg", fill="bg/raised", stroke="line/strong", effects=eff, bind=bind,
              absolute=True, x=(W - 640) // 2, y=96, cross="min", clip=True, ch=[
        fr("query", h=56, pad=[0, 16], gap=12, sh="fill", ch=[
            icon("search", 18, "text/muted"),
            fr("typed", gap=1, ch=[tx("anna f", "body", size=16, lh=22), rect("caret", 2, 20, "accent/default", r=1)]),
            grow(), chip("Ovunque"), kbd("Esc")]),
        divider(),
        fr("results", d="v", gap=0, pad=8, sh="fill", cross="min", ch=[
            group_label("Chiedi a Weft"),
            cmd_item(icon("sparkles", 16, "accent/text"), [tx("Riassumi le ultime attività con Anna Ferrari", "body")], right=[kbd("Tab")]),
            group_label("Contatti"),
            cmd_item(avatar("AF", "indigo", 24), [fr("hl", gap=0, ch=[tx("Anna F", "body", weight=700), tx("errari", "body")])],
                     "Officine Brera srl", [badge("Cliente", "green"), kbd("↵")], selected=True),
            cmd_item(avatar("AF", "teal", 24), [fr("hl", gap=0, ch=[tx("Anna F", "body", weight=700), tx("umagalli", "body")])],
                     "Studio Fumagalli", [badge("Nuovo", "blue")]),
            group_label("Trattative"),
            cmd_item(icon("kanban", 16, "text/secondary"), [tx("Rinnovo licenze 2027", "body")], "Anna Ferrari · Proposta",
                     [tx("€ 12.480", "body-strong", tnum=True)]),
            group_label("Azioni"),
            cmd_item(icon("calendar", 16, "text/secondary"), [tx("Nuova attività per Anna Ferrari", "body")], right=[kbd("T")]),
            cmd_item(icon("user-plus", 16, "text/secondary"), [tx("Nuovo contatto", "body")], right=[kbd("N")]),
            cmd_item(icon("arrow-right", 16, "text/secondary"), [tx("Vai all'Agenda", "body")], right=[keys("G", "A")]),
        ]),
        fr("palette-foot", h=40, pad=[0, 16], sh="fill", fill="bg/subtle", stroke="line/default", sides=[1, 0, 0, 0], ch=[
            key_hints([("↑ ↓", "scegli"), ("↵", "apri"), ("⌘ ↵", "nuova scheda"), ("Tab", "chiedi a Weft")]), grow(),
            tx("contatti, trattative, azioni", "small", "text/muted")])])


def palette_main():
    return contacts_main(selected=(), cursor=None, bulk=False)


def palette_overlays():
    return [rect("scrim", W, H, "bg/scrim", absolute=True, x=0, y=0), palette()]


# ---------------------------------------------------------------- 05 agenda (also the theme preview "Calendario")
EVENTS = [
    # day 0-4, start hour, duration h, title, who, hue
    (0, 9.0, 1.0, "Riunione commerciale", "Sede Milano", "gray"),
    (0, 14.5, 1.0, "Chiamata", "Marco Bassi", "amber"),
    (1, 10.0, 1.5, "Visita in sede", "Colombo Logistica spa", "blue"),
    (1, 16.0, 0.5, "Chiamata", "Elena Ricci", "green"),
    (2, 9.5, 0.5, "Chiamata", "Sara Lombardi", "teal"),
    (2, 11.0, 1.5, "Demo del prodotto", "Hotel Riviera", "violet"),
    (2, 15.0, 0.5, "Inviare listino", "Roberto Costa", "gray"),
    (3, 10.0, 0.5, "Chiamata di rinnovo", "Anna Ferrari", "indigo"),
    (3, 14.0, 2.0, "Sopralluogo", "Greco Costruzioni srl", "amber"),
    (4, 9.0, 0.5, "Punto vendite", "Team Milano", "gray"),
    (4, 15.5, 0.5, "Prima chiamata", "Chiara Esposito", "blue"),
    (4, 12.0, 1.0, "Pranzo con cliente", "Davide Colombo", "teal"),
]
DAYS = ["Lun 7", "Mar 8", "Mer 9", "Gio 10", "Ven 11"]
H0, H1, PX = 8, 18, 76


def agenda_main():
    header = page_header("Agenda", "7–11 dicembre 2026", actions=[
        segmented(["Giorno", "Settimana", "Mese"], "Settimana"),
        fr("nav", gap=4, ch=[icon_button("chevron-left", h=32), button("Oggi", "secondary", k="."), icon_button("chevron-right", h=32)]),
        button("Nuovo evento", "primary", ic="plus", k="N")])
    gutter = 56
    col_w = (MAIN_W - gutter) // 5
    heads = [fr("gutter", w=gutter, h=44)]
    for i, d in enumerate(DAYS):
        today = i == 4
        name, num = d.split()
        heads.append(fr("day-head", w=col_w, h=44, gap=8, pad=[0, 12], stroke="line/default", sides=[0, 0, 0, 1], ch=[
            tx(name, "small-strong" if today else "small", "accent/text" if today else "text/muted", upper=True),
            fr("num", w=26, h=26, r=999, fill="accent/default" if today else None, main="center",
               ch=[tx(num, "body-strong", "accent/on" if today else "text/primary", tnum=True)])]))
    dayhead = fr("day-heads", h=44, sh="fill", stroke="line/default", sides=[0, 0, 1, 0], ch=heads)
    grid_h = (H1 - H0) * PX
    grid_children = []
    for k in range(H1 - H0):
        grid_children.append(rect("hour-line", MAIN_W, 1, "line/default", x=0, y=k * PX))
        grid_children.append(dict(tx(f"{H0 + k}:00", "small", "text/muted", w=44, align="right"), x=0, y=k * PX + 4))
    for i in range(5):
        grid_children.append(rect("day-line", 1, grid_h, "line/default", x=gutter + i * col_w, y=0))
    for d, start, dur, title, who, hue in EVENTS:
        hgt = round(dur * PX) - 4
        grid_children.append(fr("event", d="v", w=col_w - 10, h=hgt, x=gutter + d * col_w + 5, y=round((start - H0) * PX) + 2,
                                r="sm", fill=f"hue/{hue}/bg", pad=[5, 8, 5, 10], gap=1, cross="min", clip=True, ch=[
                                    rect("bar", 3, hgt, f"hue/{hue}/text", absolute=True, x=0, y=0),
                                    tx(title if hgt > 40 else f"{title} · {who}", "small-strong", f"hue/{hue}/text"),
                                    tx(who + f" · {int(start)}:{'30' if start % 1 else '00'}", "small", f"hue/{hue}/text") if hgt > 40 else None]))
    now_y = round((11.33 - H0) * PX)
    grid_children.append(rect("now", col_w, 2, "accent/default", x=gutter + 4 * col_w, y=now_y))
    grid_children.append(dict(ellipse("now-dot", 10, "accent/default"), x=gutter + 4 * col_w - 5, y=now_y - 4))
    grid = fr("week-grid", d=None, w=MAIN_W, h=grid_h, ch=grid_children, clip=True)
    return fr("Main", d="v", sh="fill", sv="fill", fill="bg/surface", cross="min", clip=True, ch=[header, dayhead, grid])
