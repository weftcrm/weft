# SPDX-License-Identifier: AGPL-3.0-only
"""Pages and placement: every screen in light (main component) and dark (instance in Dark mode)."""

from lib import cmd, ref, emit_tree, export
import screens
import screens2
import screens3

W, H = screens.W, screens.H
GAP = 160


def page(name, first=False):
    if first:
        cmd("page.rename", {"name": name})
    else:
        cmd("page.add", {"name": name}, as_="page_" + name)
        cmd("page.select", {"id": ref("page_" + name)})


def pair(key, node, x, y, w=W):
    emit_tree(node, key, x=x, y=y)
    cmd("variable.setMode", {"ids": [ref(key)], "collection": "Color", "mode": "Light"})
    dk = key + "_dark"
    cmd("instance.create", {"component": ref(key), "x": x + w + 80, "y": y}, as_=dk)
    cmd("variable.setMode", {"ids": [ref(dk)], "collection": "Color", "mode": "Dark"})
    cmd("node.set", {"ids": [ref(dk)], "name": node["name"].replace("-light", "-dark")})
    export(ref(key))
    export(ref(dk))


DESKTOP = [
    # key, frame name, active nav item, main, overlays
    ("contacts", "01-contacts", "Contatti", lambda: screens.contacts_main(), None),
    ("contact", "02-contact-page", "Contatti", lambda: screens2.contact_main(), None),
    ("pipeline", "03-deals-pipeline", "Trattative", lambda: screens2.pipeline_main(), None),
    ("palette", "04-command-bar", "Contatti", lambda: screens2.palette_main(), lambda: screens2.palette_overlays()),
    ("agenda", "05-agenda", "Agenda", lambda: screens2.agenda_main(), None),
    ("deal", "06-deal-detail", "Trattative", lambda: screens3.deal_main(), None),
    ("settings", "07-status-settings", "Impostazioni", lambda: screens3.settings_main(), None),
    ("empty_contacts", "08-empty-no-contacts", "Contatti", lambda: screens3.empty_contacts_main(), None),
    ("empty_deals", "09-empty-no-deals", "Trattative", lambda: screens3.empty_deals_main(), None),
    ("no_results", "10-empty-no-search-results", "Contatti", lambda: screens3.no_results_main(), None),
    ("form_error", "11-error-form-validation", "Contatti", lambda: screens.contacts_main(selected=(), cursor=None, bulk=False),
     lambda: screens3.form_overlays()),
    ("load_error", "12-error-page-load", "Contatti", lambda: screens3.load_error_main(), None),
    ("offline", "13-error-offline", "Contatti", lambda: screens3.offline_main(), lambda: screens3.offline_overlays()),
    ("no_access", "14-error-permission-denied", "Contatti", lambda: screens3.no_access_main(), None),
]


def build(only=None):
    want = lambda k: (only is None) or (k in only)
    page("Desktop", first=True)
    y = 0
    for key, name, active, main, overlays in DESKTOP:
        if not want(key):
            continue
        pair(key, screens.app(name + "-light", active, main(), overlays() if overlays else ()), 0, y)
        y += H + GAP
    import extra
    extra.build(want, page)
