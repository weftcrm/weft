# SPDX-License-Identifier: AGPL-3.0-only
"""Deal detail, status settings, empty states and error states. Example data is invented."""

from lib import fr, tx, icon, rect, ellipse, grow
from parts import (avatar, badge, button, chip, divider, icon_button, input_, kbd, keys,
                   key_hints, page_header, section_label, segmented, shadow, checkbox, focus_fx)
from screens import W, H, COLS, table_head, view_tabs
from screens2 import STAGES, kv, panel_heading, timeline_item, contact_main
from tokens import HUES

MAIN_W = W - 232


def main_frame(name, ch, fill="bg/surface"):
    return fr(name, d="v", sh="fill", sv="fill", fill=fill, cross="min", ch=ch)


def breadcrumb(*parts, right=None):
    ch = []
    for i, p in enumerate(parts):
        if i:
            ch.append(tx("/", "body", "text/muted"))
        last = i == len(parts) - 1
        ch.append(tx(p, "body-strong" if last else "body", "text/primary" if last else "text/secondary"))
    return fr("topbar", h=48, pad=[0, 24], gap=8, sh="fill", stroke="line/default", sides=[0, 0, 1, 0], ch=[*ch, grow(), *(right or [])])


def state_block(ic, tone, title, lines, actions=(), extra=(), w=460):
    """Empty and error states: one icon, what happened, what to do, the actions with their keys."""
    bg, ink = {"accent": ("accent/soft", "accent/text"), "danger": ("danger/soft", "danger/text"),
               "warning": ("warning/soft", "warning/text"), "neutral": ("bg/subtle", "text/secondary")}[tone]
    return fr("state", d="v", gap=16, w=w, cross="center", ch=[
        fr("state-icon", w=48, h=48, r=999, fill=bg, main="center", ch=[icon(ic, 22, ink)]),
        fr("state-text", d="v", gap=6, cross="center", ch=[
            tx(title, "title", align="center"),
            tx("\n".join(lines), "body", "text/secondary", align="center", w=w, name="state-body")]),
        fr("state-actions", gap=8, ch=list(actions)) if actions else None,
        *extra])


def centered(node, pad=None):
    return fr("center", d="v", sh="fill", sv="fill", main="center", cross="center", pad=pad or 24, ch=[node])


# ---------------------------------------------------------------- 06 deal detail
def stage_step(label, sub, state):
    if state == "done":
        fill, ink, lead = "accent/soft", "accent/text", icon("check", 14, "accent/text", sw=2)
    elif state == "current":
        fill, ink, lead = "accent/default", "accent/on", ellipse("dot", 6, "accent/on")
    else:
        fill, ink, lead = "bg/subtle", "text/secondary", None
    return fr("stage/" + label, h=36, pad=[0, 12], gap=8, r="sm", fill=fill, sh="fill", ch=[
        lead, tx(label, "body-strong", ink), grow(), tx(sub, "small", ink if state == "current" else "text/muted", tnum=True)])


def line_row(product, qty, price, total, head=False):
    st = "label" if head else "body"
    ink = "text/muted" if head else "text/primary"
    h = 36 if head else 40
    cells = [
        fr("cell", w=340, h=h, ch=[tx(product, st, ink, upper=head)]),
        fr("cell", w=80, h=h, main="max", ch=[tx(qty, st, ink, tnum=True, upper=head)]),
        fr("cell", w=120, h=h, main="max", ch=[tx(price, st, ink, tnum=True, upper=head)]),
        fr("cell", sh="fill", h=h, main="max", ch=[tx(total, st, ink, tnum=True, upper=head)]),
    ]
    return fr("line", h=h, pad=[0, 12], sh="fill", fill="bg/subtle" if head else None,
              stroke="line/default", sides=[0, 0, 1, 0], ch=cells)


def deal_main():
    top = breadcrumb("Trattative", "Proposta", "Rinnovo licenze 2027", right=[
        tx("3 di 20", "small", "text/muted", tnum=True),
        fr("prevnext", gap=4, pad=[0, 0, 0, 8], ch=[icon_button("chevron-left", h=26), kbd("K"), icon_button("chevron-right", h=26), kbd("J")])])
    head = fr("record-head", h=92, pad=[0, 24], gap=16, sh="fill", ch=[
        fr("deal-icon", w=48, h=48, r="md", fill="hue/amber/bg", main="center", ch=[icon("kanban", 22, "hue/amber/text")]),
        fr("record-title", d="v", gap=4, cross="min", ch=[
            fr("name-row", gap=10, ch=[tx("Rinnovo licenze 2027", "title-lg"), badge("Proposta", "amber")]),
            fr("record-sub", gap=6, ch=[icon("building", 14, "text/muted"), tx("Officine Brera srl", "body", "text/secondary"),
                                        tx("·", "body", "text/muted"), avatar("AF", "indigo", 20), tx("Anna Ferrari", "body", "text/secondary"),
                                        tx("·", "body", "text/muted"), icon("calendar", 14, "text/muted"),
                                        tx("chiusura 31 gen", "body", "text/secondary")])]),
        grow(),
        fr("amount", d="v", gap=0, cross="max", ch=[
            tx("€ 12.480", "amount-lg", tnum=True), tx("ponderato € 7.488 · 60%", "small", "text/muted", tnum=True)]),
        divider(True, 40),
        button("Persa", "ghost", k="⇧ W"),
        button("Vinta", "secondary", ic="check-circle", k="W"),
        button("Fase successiva", "primary", k="⇧ L"),
        icon_button("more")])
    stepper = fr("stages", h=56, pad=[0, 24, 12, 24], gap=6, sh="fill", ch=[
        stage_step("Nuova", "2 g", "done"), stage_step("Qualificata", "9 g", "done"),
        stage_step("Proposta", "da 6 g", "current"), stage_step("Negoziazione", "75%", "next"), stage_step("Vinta", "100%", "next")])
    tabs = fr("record-tabs", h=40, pad=[0, 24], sh="fill", stroke="line/default", sides=[0, 0, 1, 0], cross="max", ch=[
        view_tabs([("Panoramica", None), ("Attività", "6"), ("Prodotti", "3"), ("Preventivi", "2"), ("File", "1"), ("Storico", None)],
                  "Panoramica"), grow()])

    lines = fr("lines", d="v", gap=0, sh="fill", r="md", stroke="line/default", clip=True, cross="min", ch=[
        line_row("Prodotto", "Q.tà", "Prezzo", "Totale", head=True),
        line_row("Licenza annuale, per postazione", "40", "€ 240", "€ 9.600"),
        line_row("Assistenza premium 2027", "1", "€ 1.980", "€ 1.980"),
        line_row("Formazione in sede, 2 giorni", "1", "€ 900", "€ 900"),
        fr("total", h=44, pad=[0, 12], sh="fill", fill="bg/subtle", ch=[
            tx("Totale, IVA esclusa", "body", "text/secondary"), grow(), tx("€ 12.480", "body-strong", tnum=True)])])
    task = fr("task", h=52, pad=[0, 12], gap=12, sh="fill", r="md", stroke="line/default", ch=[
        checkbox(), fr("task-text", d="v", gap=2, cross="min", ch=[tx("Chiamata di conferma con Anna", "body-strong"),
                                                                   tx("Giulia Marino", "small", "text/muted")]),
        grow(), badge("mer 16 dic", "amber", dot=False), button("Completa", "ghost", k="⌘ ↵", h=28)])
    left = fr("deal-left", d="v", gap=16, pad=24, sh="fill", sv="fill", cross="min", clip=True, ch=[
        fr("lines-head", sh="fill", ch=[section_label("Righe"), grow(),
                                        fr("add-line", gap=6, ch=[icon("plus", 14, "text/secondary"), tx("Aggiungi riga", "small-strong", "text/secondary"), kbd("R")])]),
        lines,
        fr("next-head", sh="fill", ch=[section_label("Prossime"), grow(), tx("1 aperta", "small", "text/muted")]),
        task,
        fr("feed-head", sh="fill", ch=[section_label("Attività"), grow()]),
        timeline_item("mail", "Email inviata: offerta di rinnovo 2027", "Allegato Offerta_rinnovo_2027.pdf · aperta 2 volte", "Giulia Marino · 9 dic"),
        timeline_item("kanban", "Fase cambiata", None, "Giulia Marino · 5 dic",
                      extra=[badge("Qualificata", "violet"), icon("arrow-right", 14, "text/muted"), badge("Proposta", "amber")]),
        timeline_item("phone", "Chiamata con Anna · 12 min", "Servono 40 postazioni dal 1° febbraio. Budget approvato entro fine gennaio.", "Giulia Marino · 3 dic"),
    ])
    ai = fr("ai-summary", d="v", gap=10, pad=14, r="md", fill="accent/soft", sh="fill", cross="min", ch=[
        fr("ai-head", gap=8, sh="fill", ch=[icon("sparkles", 16, "accent/text"), tx("Riassunto di Weft", "heading", "accent/text"), grow(),
                                            tx("oggi 9:12", "small", "text/secondary")]),
        tx("Anna ha aperto l'offerta due volte e conferma 40 postazioni. Il budget 2027 si chiude a fine gennaio: conviene fissare la chiamata di conferma questa settimana.",
           "body", "text/primary", w=304),
        fr("ai-suggest", h=36, pad=[0, 6, 0, 10], gap=8, r="sm", fill="bg/surface", sh="fill", ch=[
            icon("calendar", 14, "accent/text"), tx("Chiamata di conferma, 16 dic", "small-strong"), grow(),
            button("Crea", "soft", k="T", h=26, size="small-strong")]),
        fr("ai-foot", gap=8, sh="fill", ch=[tx("Da 6 attività e 2 preventivi", "small", "text/secondary"), grow(),
                                            fr("ask", gap=6, ch=[tx("Chiedi", "small-strong", "accent/text"), keys("⌘", "J")])])])
    data = fr("data", d="v", gap=0, sh="fill", cross="min", ch=[
        panel_heading("Dati", [fr("edit", gap=6, ch=[tx("Modifica", "small-strong", "text/secondary"), kbd("E")])]),
        kv("Valore", [tx("€ 12.480", "body-strong", tnum=True)]),
        kv("Probabilità", [tx("60%", "body", tnum=True), tx("dalla fase", "small", "text/muted")]),
        kv("Chiusura prevista", [tx("31 gen 2027", "body")]),
        kv("Responsabile", [avatar("GM", "violet", 20), tx("Giulia Marino", "body")]),
        kv("Fonte", [tx("Rinnovo cliente", "body")]),
        kv("Codice", [tx("T-0187", "body", tnum=True)]),
    ])
    people = fr("people", d="v", gap=4, sh="fill", cross="min", ch=[
        panel_heading("Contatti", [fr("new", gap=4, ch=[icon("plus", 14, "text/secondary"), tx("Collega", "small-strong", "text/secondary")])]),
        fr("rel", h=32, gap=10, sh="fill", ch=[avatar("AF", "indigo", 20), tx("Anna Ferrari", "body"), tx("decide", "small", "text/muted"),
                                                grow(), badge("Cliente", "green")]),
        fr("rel", h=32, gap=10, sh="fill", ch=[avatar("RC", "green", 20), tx("Roberto Costa", "body"), tx("tecnico", "small", "text/muted")])])
    right = fr("side-panel", d="v", w=380, sv="fill", gap=16, pad=[20, 24, 20, 24], stroke="line/default", sides=[0, 0, 0, 1],
               cross="min", clip=True, ch=[ai, data, divider(), people])
    body = fr("record-body", sh="fill", sv="fill", cross="min", ch=[left, right])
    return main_frame("Main", [top, head, stepper, tabs, body])


# ---------------------------------------------------------------- 07 status settings
HUE_NAMES = {"gray": "Grigio", "blue": "Blu", "indigo": "Indaco", "violet": "Viola", "teal": "Petrolio",
             "green": "Verde", "amber": "Ambra", "red": "Rosso"}


def settings_nav(active):
    groups = [("Azienda", [("palette", "Aspetto dell'azienda"), ("users", "Persone e ruoli"), ("tag", "Stati e fasi"),
                           ("sliders", "Campi personalizzati"), ("upload", "Importa ed esporta")]),
              ("Plugin", [("kanban", "Vendite")])]
    ch = []
    for title, items in groups:
        ch.append(fr("nav-group", h=28, pad=[8, 8, 0, 8], sh="fill", cross="max", ch=[section_label(title)]))
        for ic, label in items:
            on = label == active
            ch.append(fr("settings-item", h=32, pad=[0, 8], gap=10, r="sm", sh="fill", fill="bg/select" if on else None, ch=[
                icon(ic, 16, "accent/text" if on else "text/secondary"),
                tx(label, "body-strong" if on else "body", "text/primary" if on else "text/secondary")]))
    return fr("settings-nav", d="v", w=220, sv="fill", gap=2, pad=[16, 12], fill="bg/surface", stroke="line/default",
              sides=[0, 1, 0, 0], cross="min", ch=ch)


def status_row(label, hue, right, default=False, picker=False):
    return fr("status-row" + (" (tinta aperta)" if picker else ""), h=44, pad=[0, 12, 0, 8], gap=10, sh="fill",
              stroke="line/default", sides=[0, 0, 1, 0], fill="bg/select" if picker else None, ch=[
                  icon("grip", 16, "text/muted", sw=2.4),
                  fr("badge-slot", w=120, ch=[badge(label, hue)]),
                  tx("predefinito per i nuovi" if default else "", "small", "text/muted", w=150),
                  grow(),
                  *right,
                  fr("hue-trigger", h=28, pad=[0, 6, 0, 8], gap=6, r="sm", stroke="accent/text" if picker else "line/control", ch=[
                      ellipse("hue", 12, f"hue/{hue}/text"), tx(HUE_NAMES[hue], "small", "text/secondary", w=56),
                      icon("chevron-down", 12, "text/muted")]),
                  icon_button("more", h=28)])


def status_card(title, sub, rows, add_label):
    return fr("status-card", d="v", sh="fill", r="md", stroke="line/default", fill="bg/surface", cross="min", ch=[
        fr("card-head", d="v", gap=2, pad=[14, 16, 12, 16], sh="fill", cross="min", stroke="line/default", sides=[0, 0, 1, 0], ch=[
            tx(title, "heading"), tx(sub, "small", "text/muted")]),
        *rows,
        fr("card-foot", h=44, pad=[0, 16], gap=8, sh="fill", ch=[
            icon("plus", 14, "text/secondary"), tx(add_label, "small-strong", "text/secondary"), kbd("N"), grow(),
            tx("Trascina per riordinare, o", "small", "text/muted"), keys("⌥", "↑"), keys("⌥", "↓")])])


def hue_picker(x, y):
    eff, bind = shadow("popover")
    opts = []
    for hue in HUES:
        on = hue == "amber"
        opts.append(fr("hue-option", h=36, pad=[0, 10], gap=8, r="sm", w=150, fill="bg/select" if on else None, ch=[
            badge(HUE_NAMES[hue], hue), grow(), icon("check", 14, "accent/text", sw=2) if on else None]))
    return fr("hue-picker", d="v", w=332, gap=8, pad=12, r="md", fill="bg/raised", stroke="line/strong", effects=eff, bind=bind,
              absolute=True, x=x, y=y, cross="min", ch=[
                  tx("Tinta di «In contatto»", "heading"),
                  fr("hue-grid", wrap=True, gap=8, w=308, extra={"crossGap": 4}, ch=opts),
                  fr("hue-note", gap=6, w=308, cross="min", ch=[
                      icon("check-circle", 14, "success/text"),
                      tx("8 tinte fisse, leggibili in chiaro e scuro con qualsiasi tema.", "small", "text/secondary", w=284)])])


def settings_main():
    count = lambda n: tx(n, "small", "text/muted", tnum=True, w=36, align="right")
    pct = lambda n: tx(n, "small", "text/secondary", tnum=True, w=36, align="right")
    contact_rows = [
        status_row("Nuovo", "blue", [count("214")], default=True),
        status_row("In contatto", "amber", [count("388")], picker=True),
        status_row("Qualificato", "violet", [count("97")]),
        status_row("Cliente", "green", [count("406")]),
        status_row("Perso", "gray", [count("143")]),
    ]
    deal_rows = [
        status_row("Nuova", "blue", [pct("10%")], default=True),
        status_row("Qualificata", "violet", [pct("25%")]),
        status_row("Proposta", "amber", [pct("50%")]),
        status_row("Negoziazione", "teal", [pct("75%")]),
        status_row("Vinta", "green", [badge("chiusa", "gray", dot=False), pct("100%")]),
        status_row("Persa", "red", [badge("chiusa", "gray", dot=False), pct("0%")]),
    ]
    content = fr("settings-content", d="v", sh="fill", sv="fill", gap=20, pad=[24, 24], cross="min", ch=[
        fr("settings-head", d="v", gap=4, sh="fill", cross="min", ch=[
            tx("Stati e fasi", "title"),
            tx("Valgono per tutta l'azienda. Ogni stato usa una delle 8 tinte fisse, così il contrasto resta garantito con qualsiasi tema.",
               "body", "text/secondary")]),
        fr("cards", d="v", gap=20, sh="fill", cross="min", ch=[
            status_card("Stati dei contatti", "A destra, quanti contatti sono in quello stato.", contact_rows, "Aggiungi stato"),
            status_card("Fasi delle trattative · Vendite", "La percentuale è la probabilità usata nel valore ponderato.",
                        deal_rows, "Aggiungi fase")]),
        hue_picker(x=582, y=248)])
    header = page_header("Impostazioni", None, actions=[
        icon("check", 14, "success/text", sw=2), tx("Le modifiche si salvano da sole", "small", "text/muted")])
    body = fr("settings-body", sh="fill", sv="fill", cross="min", ch=[settings_nav("Stati e fasi"), content])
    return main_frame("Main", [header, body])


# ---------------------------------------------------------------- 08 to 10 empty states
def option_card(ic, title, sub, k):
    return fr("start-option", d="v", w=200, gap=8, pad=16, r="md", stroke="line/default", fill="bg/surface", cross="min", ch=[
        fr("opt-head", gap=8, sh="fill", ch=[fr("opt-icon", w=32, h=32, r="sm", fill="accent/soft", main="center", ch=[icon(ic, 16, "accent/text")]),
                                             grow(), keys(*k.split(" "))]),
        tx(title, "body-strong"), tx(sub, "small", "text/secondary", w=168)])


def empty_contacts_main():
    header = page_header("Contatti", "0", actions=[
        button("Importa", "secondary", ic="upload", k="I"),
        button("Nuovo contatto", "primary", ic="plus", k="N")])
    block = state_block("users", "accent", "Ancora nessun contatto", [
        "Porta qui i contatti che hai già, oppure crea il primo.",
        "Weft riconosce da solo colonne come nome, email, telefono e azienda."], extra=[
        fr("start-options", gap=12, pad=[8, 0, 0, 0], cross="min", ch=[
            option_card("upload", "Importa un file", "CSV o Excel, anche esportato da un altro CRM.", "I"),
            option_card("user-plus", "Crea a mano", "Nome ed email bastano: il resto si aggiunge poi.", "N"),
            option_card("sparkles", "Chiedi a Weft", "Incolla la firma di un'email: Weft compila il contatto.", "⌘ J")]),
        tx("Scarica un file di esempio", "small-strong", "accent/text")], w=640)
    return main_frame("Main", [header, centered(block, pad=[24, 24, 80, 24])])


def empty_deals_main():
    header = page_header("Trattative", "0 aperte · € 0", actions=[
        segmented(["Colonne", "Elenco"], "Colonne"),
        button("Nuova trattativa", "primary", ic="plus", k="N")])
    cols = []
    for stage, hue, *_ in STAGES:
        cols.append(fr("column/" + stage, d="v", sh="fill", sv="fill", gap=8, pad=8, r="md", fill="bg/chrome", cross="min", ch=[
            fr("column-head", h=32, pad=[0, 4], gap=8, sh="fill", ch=[
                ellipse("dot", 8, f"hue/{hue}/text"), tx(stage, "body-strong"), tx("0", "small", "text/muted"),
                grow(), tx("€ 0", "small-strong", "text/muted", tnum=True)]),
            fr("drop", h=72, sh="fill", r="md", stroke="line/strong", dashes=[4, 4], main="center",
               ch=[tx("Vuota", "small", "text/muted")])]))
    eff, bind = shadow("popover")
    card = fr("empty-card", d="v", w=520, pad=[28, 32], r="lg", fill="bg/raised", stroke="line/default", effects=eff, bind=bind,
              absolute=True, x=(MAIN_W - 520) // 2, y=180, cross="center", ch=[
                  state_block("kanban", "accent", "Nessuna trattativa aperta", [
                      "Una trattativa segue una vendita dalla prima richiesta alla firma.",
                      "Creala qui con N, oppure dalla scheda di un contatto con T."], actions=[
                      button("Apri i contatti", "secondary", ic="users", k="G C"),
                      button("Imposta le fasi", "ghost", ic="sliders")], w=456)])
    board = fr("board", gap=12, pad=[16, 24, 16, 24], sh="fill", sv="fill", cross="min", ch=[*cols, card])
    footer = fr("footer", h=44, pad=[0, 24], sh="fill", stroke="line/default", sides=[1, 0, 0, 0], ch=[
        key_hints([("N", "nuova trattativa"), ("G C", "contatti"), ("?", "tutte le scorciatoie")]), grow()])
    return main_frame("Main", [header, board, footer])


def contacts_frame(search_value=None, search_focus=False, chips=None, body=None, footer_text="1–15 di 312", count="1.248"):
    """The contact list with a different body: used by the empty and error states."""
    header = page_header("Contatti", count or None, actions=[
        button("Importa", "secondary", ic="upload"),
        button("Nuovo contatto", "primary", ic="plus", k="N")])
    tabs = fr("views", h=40, pad=[0, 24], sh="fill", stroke="line/default", sides=[0, 0, 1, 0], cross="max", ch=[
        view_tabs([("Tutti", "1.248"), ("Miei", "312"), ("Da richiamare", "18"), ("Clienti", "406")], "Miei"), grow()])
    toolbar = fr("toolbar", h=52, pad=[0, 24], gap=8, sh="fill", ch=[
        input_("Cerca nome, email, telefono…", "search", "Esc" if search_value else "/", w=300, value=search_value, focus=search_focus),
        *(chips or []),
        chip("Filtro", ic="plus", dashed=True, k="F"),
        grow()])
    table = fr("table", d="v", sh="fill", sv="fill", pad=[0, 24, 0, 24], gap=0, cross="min", clip=True,
               ch=[table_head(COLS), body])
    footer = fr("footer", h=44, pad=[0, 24], sh="fill", stroke="line/default", sides=[1, 0, 0, 0], ch=[
        key_hints([("/", "cerca"), ("F", "filtra"), ("N", "nuovo"), ("?", "tutte le scorciatoie")]), grow(),
        tx(footer_text, "small", "text/muted", tnum=True)])
    return main_frame("Main", [header, tabs, toolbar, table, footer])


def suggestion(ic, label_nodes, right):
    return fr("suggestion", h=40, pad=[0, 8, 0, 12], gap=10, r="sm", w=460, stroke="line/default", ch=[
        icon(ic, 16, "text/secondary"), *label_nodes, grow(), *right])


def no_results_main():
    block = state_block("search-x", "neutral", "Nessun contatto per «Bertolini»", [
        "Tra i tuoi contatti In contatto di Milano non c'è nessuno con questo nome."], extra=[
        fr("suggestions", d="v", gap=6, cross="min", ch=[
            suggestion("x", [tx("Togli i filtri", "body-strong"), tx("2 risultati in tutta l'azienda", "small", "text/muted")],
                       [keys("⌫")]),
            suggestion("search", [tx("Cerca «Bertolini» ovunque", "body-strong"), tx("trattative, note, file", "small", "text/muted")],
                       [keys("⌘", "K")]),
            suggestion("user-plus", [tx("Crea «Bertolini» come nuovo contatto", "body-strong")], [keys("N")])])])
    body = fr("table-body", d="v", sh="fill", sv="fill", main="center", cross="center", pad=[0, 0, 40, 0], ch=[block])
    return contacts_frame("Bertolini", True, [chip("Stato: In contatto", True, removable=True), chip("Sede: Milano", True, removable=True)],
                          body, footer_text="0 risultati")


# ---------------------------------------------------------------- 11 to 14 error states
def form_field(label, value, w, state=None, msg=None, required=False, placeholder=False, lead=None, trail=None):
    stroke = {"error": "danger/text", "warning": "warning/solid"}.get(state, "line/control")
    eff, bind = (None, {})
    if state == "error":
        # the field keeps focus: the ring shows where the keyboard is, the red border what is wrong
        eff, bind = focus_fx()
    box = fr("input", h=32, pad=[0, 10], gap=8, r="sm", w=w, fill="bg/surface", stroke=stroke, effects=eff, bind=bind, ch=[
        *(lead or []), tx(value, "body", "text/muted" if placeholder else "text/primary", sh="fill"), *(trail or [])])
    msg_node = None
    if msg:
        c = "danger/text" if state == "error" else "warning/text"
        msg_node = fr("msg", gap=6, w=w, cross="min", ch=[icon("alert", 14, c), *msg])
    return fr("field/" + label, d="v", gap=6, w=w, cross="min", ch=[
        fr("label", gap=4, ch=[tx(label, "small-strong", "text/secondary"), tx("*", "small-strong", "danger/text") if required else None]),
        box, msg_node])


def form_dialog():
    eff, bind = shadow("dialog")
    w2 = 248
    summary = fr("error-summary", h=40, pad=[0, 12], gap=8, r="sm", fill="danger/soft", sh="fill", ch=[
        icon("alert", 16, "danger/text"), tx("1 campo da sistemare prima di salvare", "body-strong", "danger/text"), grow(),
        tx("Email", "small-strong", "danger/text"), tx("·", "small", "text/muted"), tx("1 avviso", "small", "warning/text")])
    fields = fr("fields", d="v", gap=16, sh="fill", cross="min", ch=[
        summary,
        fr("row", gap=16, ch=[form_field("Nome", "Lucia", w2, required=True), form_field("Cognome", "Bertolini", w2)]),
        form_field("Email", "lucia.bertolini@", 512, state="error", required=True,
                   msg=[tx("Manca il dominio dopo la @: per esempio lucia@example.com", "small", "danger/text")]),
        form_field("Telefono", "+39 02 •••• 1823", 512, state="warning",
                   msg=[tx("Questo numero è già di Anna Ferrari.", "small", "warning/text"),
                        tx("Apri il contatto", "small-strong", "accent/text")]),
        fr("row", gap=16, ch=[
            form_field("Azienda", "Cerca o crea un'azienda", w2, placeholder=True, lead=[icon("building", 14, "text/muted")]),
            form_field("Stato", "", w2, lead=[badge("Nuovo", "blue")], trail=[icon("chevron-down", 14, "text/muted")])])])
    return fr("form-dialog", d="v", w=560, r="lg", fill="bg/raised", stroke="line/strong", effects=eff, bind=bind,
              absolute=True, x=(W - 560) // 2, y=130, cross="min", clip=True, ch=[
                  fr("dlg-head", h=56, pad=[0, 16, 0, 24], gap=8, sh="fill", stroke="line/default", sides=[0, 0, 1, 0], ch=[
                      tx("Nuovo contatto", "title"), grow(), tx("Chiudi", "small", "text/muted"), kbd("Esc")]),
                  fr("dlg-body", d="v", pad=24, sh="fill", cross="min", ch=[fields]),
                  fr("dlg-foot", h=60, pad=[0, 24], gap=8, sh="fill", fill="bg/subtle", stroke="line/default", sides=[1, 0, 0, 0], ch=[
                      tx("I campi con * sono obbligatori", "small", "text/muted"), grow(),
                      button("Annulla", "secondary", k="Esc"), button("Crea contatto", "primary", k="⌘ ↵")])])


def form_overlays():
    return [rect("scrim", W, H, "bg/scrim", absolute=True, x=0, y=0), form_dialog()]


def load_error_main():
    block = state_block("alert", "danger", "Non riusciamo a caricare i contatti", [
        "Il server non ha risposto in tempo. I tuoi dati non sono persi:", "riprova tra poco, o controlla lo stato del servizio."], actions=[
        button("Riprova", "primary", ic="refresh", k="R"), button("Stato del servizio", "ghost")], extra=[
        fr("detail", h=32, pad=[0, 10], gap=10, r="sm", fill="bg/subtle", ch=[
            tx("Errore 504 · richiesta 7f3a-21c9 · 14:32", "mono", "text/secondary", size=12, lh=16),
            divider(True, 16), tx("Copia i dettagli", "small-strong", "accent/text")])])
    body = fr("table-body", d="v", sh="fill", sv="fill", main="center", cross="center", pad=[0, 0, 40, 0], ch=[block])
    return contacts_frame(None, False, [chip("Stato: In contatto", True, removable=True)], body, footer_text="—", count="")


def offline_main():
    banner = fr("offline-banner", h=40, pad=[0, 24], gap=10, sh="fill", fill="warning/soft", stroke="line/default", sides=[0, 0, 1, 0], ch=[
        icon("wifi-off", 16, "warning/text"), tx("Sei offline.", "body-strong", "warning/text"),
        tx("Puoi continuare a lavorare: 2 modifiche sono salvate qui e partono appena torni in linea.", "body", "text/primary"),
        grow(), button("Riprova ora", "ghost", ic="refresh", h=28, size="small-strong")])
    return main_frame("Main-offline", [banner, contact_main()])


def offline_overlays():
    eff, bind = shadow("popover")
    return [fr("toast", h=44, pad=[0, 14], gap=10, r="md", fill="bg/raised", stroke="line/strong", effects=eff, bind=bind,
               absolute=True, x=232 + (MAIN_W - 520) // 2, y=H - 44 - 28, ch=[
                   icon("clock", 16, "warning/text"), tx("Nota salvata su questo dispositivo", "body-strong"),
                   tx("partirà appena torni in linea", "small", "text/muted")])]


def no_access_main():
    top = breadcrumb("Contatti", "Contatto riservato")
    block = state_block("lock", "neutral", "Non hai accesso a questo contatto", [
        "È visibile solo al gruppo Direzione. Chiedi l'accesso a chi lo gestisce,", "oppure torna all'elenco."], actions=[
        button("Chiedi l'accesso", "primary", k="A"), button("Torna ai contatti", "secondary", k="G C")], extra=[
        fr("who", h=36, pad=[0, 12], gap=8, r="sm", fill="bg/subtle", ch=[
            tx("Possono darti l'accesso:", "small", "text/secondary"), avatar("LR", "blue", 20), tx("Luca Rossi", "small-strong"),
            tx("amministratore", "small", "text/muted")])])
    return main_frame("Main", [top, centered(block, pad=[24, 24, 80, 24])])
