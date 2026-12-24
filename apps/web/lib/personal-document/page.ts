// SPDX-License-Identifier: AGPL-3.0-only
// The page of one personal document. It is a page of its own: a low bar of Weft and the document,
// with no other data of the contact. The document comes with a second request, and Weft's script
// builds it node by node inside a shadow root: the style of the document reaches nothing of Weft,
// and a text is never read as markup. The policy allows that script, that style and that request.
//
// The title is neutral, also in the tab, on paper and in the name of a saved file. The address
// holds two identifiers and nothing else.
import { randomBytes } from "node:crypto";
import { DOCUMENT_BASE, DOCUMENT_SHEET, DOCUMENT_TITLE } from "@weft/core";
import type { Locale } from "../../i18n/locale";
import { translator } from "../../i18n/translate";
import { STANDALONE_COLORS } from "../../ui/standalone";
import { SCREEN_HEADERS } from "../plugin-screen/frame";
import { escapeHtml } from "../refusal";

export const DOCUMENT_HEADERS = {
  ...SCREEN_HEADERS,
  "Cross-Origin-Opener-Policy": "same-origin",
  "X-Frame-Options": "DENY",
};

// `contain` keeps every box of the document inside its own place, and the bar is painted above
// it. The font of the bar is a word of the browser, so no font of a document can take its name.
const STYLE = `${STANDALONE_COLORS}
*{box-sizing:border-box}
html{background:#fff}
body{margin:0;min-height:100vh;color:var(--text-primary);font:1rem/1.4 system-ui,sans-serif}
header{position:sticky;top:0;left:0;z-index:1;display:flex;flex-wrap:wrap;align-items:center;gap:0 1rem;min-height:48px;padding:0 max(.875rem,env(safe-area-inset-right)) 0 max(.875rem,env(safe-area-inset-left));background:var(--bg-chrome);border-bottom:1px solid var(--line-default)}
header a{margin-right:auto}
a,button{display:inline-flex;align-items:center;min-height:44px;padding:0 .75rem;border:1px solid transparent;border-radius:var(--corner);background:none;color:var(--text-primary);font:inherit;text-decoration:underline;text-underline-offset:.2em;cursor:pointer}
button{background:var(--accent-default);color:var(--accent-on);text-decoration:none;font-weight:600}
button:disabled{opacity:.5;cursor:default}
:focus-visible{outline:3px solid var(--focus-ring);outline-offset:-3px}
#status{margin:0;padding:0 .875rem;flex-basis:100%}
#status:not(:empty){padding-block:.5rem}
main{position:relative;z-index:0;isolation:isolate;contain:layout;padding:1.25rem;${DOCUMENT_BASE}}
[hidden]{display:none!important}
${DOCUMENT_SHEET}
@media print{header{display:none}main{contain:none;padding:0}}
`;

/** Plain browser JavaScript, with nothing written into it. */
const SCRIPT = `(() => {
"use strict";
const nonce = document.currentScript.nonce;
const el = (id) => document.getElementById(id);
const text = JSON.parse(el("text").textContent);
const say = (words) => { el("status").textContent = words; };
const main = el("document"), print = el("print"), again = el("again");
const root = main.attachShadow({ mode: "closed" });
let shown = false, busy = false, asked = false;

const ask = (op) => fetch(location.pathname, {
  method: "POST", cache: "no-store", credentials: "same-origin", redirect: "error",
  headers: { "Content-Type": "application/json" }, body: JSON.stringify({ op }),
});
const refused = (response) => response.status === 403 || response.status === 404;
const clear = () => {
  shown = false;
  print.disabled = true;
  root.replaceChildren();
  document.fonts.clear();
};
const gone = () => {
  clear();
  again.hidden = true;
  say(text.gone);
};

const SVG = "http://www.w3.org/2000/svg", HTML = "http://www.w3.org/1999/xhtml";
const build = (node, space) => {
  if (typeof node === "string") return document.createTextNode(node);
  const [tag, attributes, vars, children] = node;
  const inside = tag === "svg" ? SVG : space;
  const item = document.createElementNS(inside, tag);
  for (const [name, value] of Object.entries(attributes)) item.setAttribute(name, value);
  for (const [name, value] of Object.entries(vars)) item.style.setProperty(name, value);
  item.append(...children.map((child) => build(child, inside)));
  return item;
};
const show = async (made) => {
  clear();
  const style = document.createElement("style");
  style.nonce = nonce;
  style.textContent = made.style;
  const body = document.createElement("div");
  body.lang = made.lang;
  body.append(...made.body.map((node) => build(node, HTML)));
  const parts = [style, body];
  if (made.clips) {
    const hidden = document.createElement("div");
    hidden.style.cssText = "position:absolute!important;width:0!important;height:0!important;overflow:hidden!important";
    hidden.append(build(made.clips, HTML));
    parts.push(hidden);
  }
  // A font that does not load leaves the text in the font of the browser.
  await Promise.allSettled(made.fonts.map(async ({ family, weight, style, data }) => {
    const bytes = Uint8Array.from(atob(data), (letter) => letter.charCodeAt(0));
    document.fonts.add(await new FontFace(family, bytes, { weight: String(weight), style }).load());
  }));
  root.append(...parts);
  shown = true;
  print.disabled = false;
  say("");
};

const open = async () => {
  if (busy) return;
  busy = true;
  again.hidden = true;
  say(text.opening);
  try {
    const response = await ask("open");
    if (refused(response)) return gone();
    if (!response.ok) throw Error();
    await show(await response.json());
  } catch {
    clear();
    say(text.failed);
    again.hidden = false;
  } finally {
    busy = false;
  }
};
again.onclick = open;

// Nothing goes to print from here before the server has said yes and written it in the history.
print.onclick = async () => {
  if (busy || !shown) return;
  busy = print.disabled = true;
  try {
    const response = await ask("print");
    if (refused(response)) return gone();
    if (!response.ok) throw Error();
    say("");
    asked = true;
    window.print();
  } catch {
    say(text.printFailed);
  } finally {
    busy = false;
    print.disabled = !shown;
  }
};
// The menu of the browser prints too. The page cannot make it wait, so it only tells the server.
addEventListener("beforeprint", () => {
  if (asked) asked = false;
  else if (shown) ask("print").then((response) => refused(response) && gone(), () => {});
});
addEventListener("afterprint", () => { asked = false; });
// A tab that comes back asks again: the consent may have ended meanwhile.
document.addEventListener("visibilitychange", () => {
  if (shown && document.visibilityState === "visible")
    ask("check").then((response) => refused(response) && gone(), () => {});
});
addEventListener("pageshow", (event) => { if (event.persisted) location.reload(); });

// A link inside the document: the address of the page does not know what is in the shadow root.
root.addEventListener("click", (event) => {
  const href = event.target.closest?.("a")?.getAttribute("href");
  if (!href?.startsWith("#")) return;
  event.preventDefault();
  const place = root.getElementById(href.slice(1));
  if (!place) return;
  place.tabIndex = -1;
  place.focus({ preventScroll: true });
  place.scrollIntoView();
});
open();
})();`;

function page(locale: Locale, contactId: string, live: boolean, status: number): Response {
  const t = translator(locale);
  const e = (key: Parameters<typeof t>[0]) => escapeHtml(t(key));
  const nonce = randomBytes(20).toString("base64");
  const words = {
    opening: t("document.opening"),
    gone: t("document.gone"),
    failed: t("document.failed"),
    printFailed: t("document.printFailed"),
  };
  const controls = live
    ? `<button id="again" type="button" hidden>${e("document.again")}</button><button id="print" type="button" disabled>${e("document.print")}</button>`
    : "";
  const rest = live
    ? `<main id="document"></main><noscript>${e("document.noScript")}</noscript><script type="application/json" id="text">${JSON.stringify(words).replace(/</g, "\\u003c")}</script><script nonce="${nonce}">${SCRIPT}</script>`
    : "";
  return new Response(
    `<!doctype html><html lang="${locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><title>${escapeHtml(DOCUMENT_TITLE[locale])}</title><style nonce="${nonce}">${STYLE}</style></head><body><header><a href="/contacts/${encodeURIComponent(contactId)}">${e("document.back")}</a>${controls}<p id="status" role="status">${live ? "" : e("document.gone")}</p></header>${rest}</body></html>`,
    {
      status,
      headers: {
        ...DOCUMENT_HEADERS,
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
      },
    },
  );
}

/** The page without the document: its script asks for it. */
export const documentPage = (locale: Locale, contactId: string) =>
  page(locale, contactId, true, 200);
/** The same bar for a document that does not open, whatever the reason. */
export const documentRefusal = (locale: Locale, contactId: string) =>
  page(locale, contactId, false, 404);
