// SPDX-License-Identifier: AGPL-3.0-only
// The page of one personal document. It is a page of its own: a low bar of Weft and the document,
// with no other data of the contact. The document comes with a second request, and Weft's script
// builds it node by node inside a shadow root: the style of the document reaches nothing of Weft,
// and a text is never read as markup. The policy allows that script, that style and that request.
//
// The page lives in periods, as the page of a plugin screen does. While it is in front it asks
// again whether the document may stay. An answer that is no, late or missing hides it at once, and
// so does leaving the page. Nothing is drawn, and nothing goes to print, before a good answer of
// the present period.
//
// The title is neutral, also in the tab, on paper and in the name of a saved file. The address
// holds two identifiers and nothing else.
import { randomBytes } from "node:crypto";
import { DOCUMENT_BASE, DOCUMENT_SHEET, DOCUMENT_TITLE } from "@weft/core";
import type { Locale } from "../../i18n/locale";
import { translator } from "../../i18n/translate";
import { STANDALONE_COLORS } from "../../ui/standalone";
import { ASK } from "../plugin-screen/ask";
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
@media print{header{display:none}main{contain:none;padding:0}main.paper{display:block!important}}
`;

/** Plain browser JavaScript, with nothing written into it. */
const SCRIPT = `(() => {
"use strict";
const SECOND = 1000, CHECK_EVERY = 30 * SECOND, RETRY_AFTER = 5 * SECOND;
// How long an answer may take: the document itself, and the word that it may stay or be printed.
const OPEN_WITHIN = 20 * SECOND, ANSWER_WITHIN = 5 * SECOND;
const nonce = document.currentScript.nonce;
const el = (id) => document.getElementById(id);
const text = JSON.parse(el("text").textContent);
const say = (words) => { if (el("status").textContent !== words) el("status").textContent = words; };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const main = el("document"), print = el("print"), again = el("again");
const root = main.attachShadow({ mode: "closed" });

// \`built\` says that the document is in the page, and \`good\` that it may be seen in this period.
let period = 0, good = false, stop = new AbortController(), over = false;
let built = false, asking = false, printing = false, asked = false, notice = "", place = [0, 0];
let goodAt = 0, nextCheck = 0, askedAt = -SECOND, lastTick = Date.now();
${ASK}
const refused = (code) => code === 403 || code === 404;
function draw() {
  if (!good && !main.hidden) place = [scrollX, scrollY];
  const back = good && main.hidden;
  main.hidden = !good;
  print.disabled = !good || printing;
  // The reader goes on from the same place.
  if (back) scrollTo(...place);
}
// Hides the document and starts the next period: open requests stop, and an answer to an older
// period is thrown away.
function next() {
  period++;
  good = false;
  stop.abort();
  stop = new AbortController();
  draw();
}
function clear() {
  built = false;
  root.replaceChildren();
  document.fonts.clear();
}
function gone() {
  over = true;
  next();
  clear();
  again.hidden = true;
  say(text.gone);
}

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
const fill = async (made) => {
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
  built = true;
};

// Asks for the document, or whether it may stay. One question at a time and one each second: a
// period that begins meanwhile waits for the last one.
async function check() {
  if (asking || over) return;
  asking = true;
  if (!good && again.hidden) say(notice || text.opening);
  let started, answer, within;
  do {
    await wait(askedAt + SECOND - performance.now());
    // Out of sight nobody reads it. The page asks when the person is back.
    if (over || document.hidden) {
      asking = false;
      return;
    }
    askedAt = performance.now();
    started = Date.now();
    within = built ? ANSWER_WITHIN : OPEN_WITHIN;
    answer = await ask(location.pathname, JSON.stringify({ op: built ? "check" : "open" }), within);
    if (over) return;
    if (refused(answer.code)) return gone();
    if (!built && answer.reply) await fill(answer.reply).catch(clear);
    if (over) return clear();
  } while (answer.mine !== period);
  asking = false;
  const took = Date.now() - started;
  if (built && (answer.code === 200 || answer.code === 204) && took >= 0 && took <= within) {
    good = true;
    goodAt = started;
    nextCheck = started + CHECK_EVERY;
    again.hidden = true;
    say(notice);
    draw();
  } else {
    next();
    nextCheck = Date.now() + RETRY_AFTER;
    again.hidden = false;
    say(notice || text.failed);
  }
}
again.onclick = check;
function tick() {
  const now = Date.now(), gap = now - lastTick;
  lastTick = now;
  if (over || document.hidden) return;
  // The device slept, its clock was set back, or the last good answer is too old.
  if (gap > 5 * SECOND || gap < 0 || (good && now - goodAt > CHECK_EVERY + ANSWER_WITHIN + 2 * SECOND)) {
    next();
    nextCheck = now;
  }
  if (now >= nextCheck) check();
}

// Nothing goes to print from here before the server has said yes and written it in the history.
// A yes that comes late, or after the document was hidden, prints nothing: the person asks again.
print.onclick = async () => {
  if (printing || !good) return;
  printing = true;
  notice = "";
  draw();
  const started = Date.now();
  const { mine, code } = await ask(location.pathname, JSON.stringify({ op: "print" }), ANSWER_WITHIN);
  const took = Date.now() - started;
  printing = false;
  if (over) return;
  if (refused(code)) return gone();
  if (code === 204 && good && mine === period && took >= 0 && took <= ANSWER_WITHIN) {
    say("");
    draw();
    asked = true;
    window.print();
    return;
  }
  notice = text.printFailed;
  if (mine === period) next();
  draw();
  say(notice);
  check();
};
// The menu of the browser prints too. The page cannot make it wait, so it only tells the server.
// A document that is hidden stays off the paper. One that was in sight stays on it to the end.
addEventListener("beforeprint", () => {
  main.classList.toggle("paper", good);
  if (asked) asked = false;
  else if (good) ask(location.pathname, JSON.stringify({ op: "print" }), ANSWER_WITHIN).then(({ code }) => !over && refused(code) && gone());
});
addEventListener("afterprint", () => {
  asked = false;
  main.classList.remove("paper");
});
document.addEventListener("visibilitychange", () => {
  if (over) return;
  next();
  if (!document.hidden) check();
});
addEventListener("online", () => check());
addEventListener("pagehide", () => {
  over = true;
  next();
  clear();
});
addEventListener("pageshow", (event) => { if (event.persisted) location.reload(); });

// A link inside the document: the address of the page does not know what is in the shadow root.
root.addEventListener("click", (event) => {
  const href = event.target.closest?.("a")?.getAttribute("href");
  if (!href?.startsWith("#")) return;
  event.preventDefault();
  const target = root.getElementById(href.slice(1));
  if (!target) return;
  target.tabIndex = -1;
  target.focus({ preventScroll: true });
  target.scrollIntoView();
});
check();
setInterval(tick, SECOND);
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
    ? `<main id="document" hidden></main><noscript>${e("document.noScript")}</noscript><script type="application/json" id="text">${JSON.stringify(words).replace(/</g, "\\u003c")}</script><script nonce="${nonce}">${SCRIPT}</script>`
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
