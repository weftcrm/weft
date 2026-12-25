// SPDX-License-Identifier: AGPL-3.0-only
// The page of one personal document, for who works on the contact and, with the secret of a link,
// for the person of the document. It is a page of its own: a low bar of Weft and the document,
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
// holds two identifiers and nothing else, or the secret of the link after the `#`.
import { randomBytes } from "node:crypto";
import { DOCUMENT_BASE, DOCUMENT_SHEET, DOCUMENT_TITLE, type PluginThemes } from "@weft/core";
import type { Locale } from "../../i18n/locale";
import { translator } from "../../i18n/translate";
import { ASK } from "../plugin-screen/ask";
import { DRESS, dress, WEFT_THEMES } from "../plugin-screen/dress";
import { SCREEN_HEADERS } from "../plugin-screen/frame";
import { escapeHtml } from "../refusal";

export const DOCUMENT_HEADERS = {
  ...SCREEN_HEADERS,
  "Cross-Origin-Opener-Policy": "same-origin",
  "X-Frame-Options": "DENY",
};

// `contain` keeps every box of the document inside its own place, and the bar and the part of the
// link are painted above it. No font of a document can take the name of the font of the bar. Both
// have the look of the company as it is today, with its text size: the document keeps its own.
const STYLE = `
*{box-sizing:border-box}
html{background:#fff}
body{margin:0;min-height:100vh;color:var(--text-primary);font:1rem/1.4 var(--letters)}
header,#share{font-size:calc(1rem*var(--text-scale))}
header{position:sticky;top:0;left:0;z-index:2;display:flex;flex-wrap:wrap;align-items:center;gap:0 1rem;min-height:48px;padding:0 max(.875rem,env(safe-area-inset-right)) 0 max(.875rem,env(safe-area-inset-left));background:var(--bg-chrome);border-bottom:1px solid var(--line-default)}
header>:first-child{margin-right:auto}
a,button{display:inline-flex;align-items:center;min-height:44px;padding:0 .75rem;border:1px solid transparent;border-radius:var(--corner);background:none;color:var(--text-primary);font:inherit;text-decoration:underline;text-underline-offset:.2em;cursor:pointer}
button{background:var(--accent-default);color:var(--accent-on);text-decoration:none;font-weight:600}
button:disabled{opacity:.5;cursor:default}
:focus-visible{outline:3px solid var(--focus-ring);outline-offset:-3px}
#status{margin:0;padding:0 .875rem;flex-basis:100%}
#status:not(:empty){padding-block:.5rem}
#share{position:relative;z-index:1;display:grid;gap:.75rem;justify-items:start;padding:1.25rem .875rem;background:var(--bg-surface);border-bottom:1px solid var(--line-default)}
#share h2,#share p{margin:0;max-width:42rem}
#share h2{font-size:1.25em}
#shown{display:grid;gap:.75rem;width:100%}
#code{display:block;width:min(34rem,100%,80vh);background:#fff}
#until{font-size:1.25em;font-weight:600}
#about{display:grid;gap:.75rem;align-content:center}
@media(min-width:62rem){#shown{grid-template-columns:min(34rem,80vh) minmax(0,34rem)}}
#shown label{display:grid;gap:.25rem;max-width:34rem}
#address{min-height:44px;width:100%;padding:0 .75rem;border:1px solid var(--line-control);border-radius:var(--corner);background:var(--bg-surface);color:inherit;font:inherit}
.row{display:flex;flex-wrap:wrap;gap:.5rem}
.plain{background:none;border-color:var(--line-control);color:var(--text-primary)}
main{color-scheme:light;position:relative;z-index:0;isolation:isolate;contain:layout;padding:1.25rem;${DOCUMENT_BASE}}
[hidden]{display:none!important}
${DOCUMENT_SHEET}
@media print{header,#share{display:none}}@media print{main{contain:none;padding:0}main.paper{display:block!important}}
`;

/**
 * The link of the document, in the page of who works on the contact. Its code and its address come
 * once, when a link is made. The page forgets them after a few minutes, and when it closes.
 */
const SHARE = `
const SHOWN_FOR = 180 * SECOND;
const share = el("share"), opener = el("link"), shown = el("shown"), address = el("address");
const acts = ["make", "renew", "close", "retry"];
let shareOpen = false, sharing = false, shownUntil = 0;
function forget() {
  if (!shownUntil) return;
  shownUntil = 0;
  shown.hidden = true;
  address.value = "";
  el("dark").removeAttribute("d");
}
// Says one thing, with the buttons that go with it. The focus never stays on a button that left.
function offer(words, ...names) {
  const inside = share.contains(document.activeElement);
  el("state").textContent = words;
  for (const name of acts) el(name).hidden = !names.includes(name);
  if (inside && !document.activeElement.checkVisibility()) el("share-title").focus();
}
const until = (words, date) =>
  words.replace("{date}", new Date(date).toLocaleDateString(document.documentElement.lang, { dateStyle: "long" }));
drawShare = () => {
  if (shownUntil && Date.now() >= shownUntil) {
    forget();
    offer(text.forgotten, "renew", "close");
  }
  share.hidden = !good || !shareOpen;
  opener.disabled = !good;
  opener.setAttribute("aria-expanded", String(shareOpen));
};
closeShare = () => {
  forget();
  shareOpen = false;
};
async function work(op) {
  if (sharing || !good) return;
  sharing = true;
  const { mine, reply, code } = await ask(location.pathname, JSON.stringify({ op }), ANSWER_WITHIN);
  sharing = false;
  if (over || !shareOpen) return;
  // The right to work on the link can go while the document stays. The page asks about both.
  if (refused(code)) {
    closeShare();
    opener.hidden = true;
    draw();
    return check();
  }
  // Without an answer in time nobody knows what happened to the link: the page asks again.
  if (!reply || mine !== period) return offer(text.unsure, "retry");
  forget();
  if (reply.url) {
    shownUntil = Date.now() + SHOWN_FOR;
    el("code").setAttribute("viewBox", [-4, -4, reply.code.size + 8, reply.code.size + 8].join(" "));
    el("dark").setAttribute("d", reply.code.path);
    el("until").textContent = until(text.until, reply.until);
    address.value = reply.url;
    el("copied").textContent = "";
    shown.hidden = false;
    offer(text.once, "renew", "close");
  } else if (reply.until) offer(until(text.active, reply.until), "renew", "close");
  else offer(op === "close" ? text.closed : text.none, "make");
}
opener.onclick = () => {
  if (shareOpen) {
    closeShare();
    return draw();
  }
  shareOpen = true;
  offer(text.asking);
  draw();
  scrollTo(0, 0);
  el("share-title").focus();
  work("link");
};
for (const name of ["make", "renew", "close"]) el(name).onclick = () => work(name);
el("retry").onclick = () => work("link");
// The policy of the page closes the clipboard to scripts. The copy of a selection is still open.
el("copy").onclick = () => {
  address.select();
  el("copied").textContent = document.execCommand("copy") ? text.copied : text.copyByHand;
};`;

/** Plain browser JavaScript, with nothing written into it but the part above. */
const script = (share: string) => `(() => {
"use strict";
const SECOND = 1000, CHECK_EVERY = 30 * SECOND, RETRY_AFTER = 5 * SECOND;
// How long an answer may take: the document itself, and the word that it may stay or be printed.
const OPEN_WITHIN = 20 * SECOND, ANSWER_WITHIN = 5 * SECOND;
const nonce = document.currentScript.nonce;
const el = (id) => document.getElementById(id);
const text = JSON.parse(el("text").textContent);
// The bar follows the theme. The document has the values that were frozen with it.
${DRESS}
const changed = () => {};
const say = (words) => { if (el("status").textContent !== words) el("status").textContent = words; };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const main = el("document"), print = el("print"), again = el("again");
const root = main.attachShadow({ mode: "closed" });
// The page of a link. Its secret goes only in the body of a question, and stays in the address,
// so a page that was kept opens again. Another secret in the address is another page.
const token = text.link ? location.hash.slice(1) : undefined;
const question = (op) => JSON.stringify({ op, token });
if (text.link) addEventListener("hashchange", () => location.reload());

// \`built\` says that the document is in the page, and \`good\` that it may be seen in this period.
let period = 0, good = false, stop = new AbortController(), over = false;
let built = false, asking = false, printing = false, asked = false, notice = "", place = [0, 0];
let drawShare = () => {}, closeShare = () => {};
let goodAt = 0, nextCheck = 0, askedAt = -SECOND, lastTick = Date.now();
${ASK}
const refused = (code) => code === 403 || code === 404;
function draw() {
  if (!good && !main.hidden) place = [scrollX, scrollY];
  const back = good && main.hidden;
  main.hidden = !good;
  print.disabled = !good || printing;
  drawShare();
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
  if (face) document.fonts.add(face);
}
function gone() {
  over = true;
  closeShare();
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
  for (const [name, value] of Object.entries(made.vars)) body.style.setProperty(name, value);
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
    answer = await ask(location.pathname, question(built ? "check" : "open"), within);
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
    // Without a theme in the answer the bar keeps the one it has.
    if (answer.reply && answer.reply.themes) dress(answer.reply.themes);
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
  drawShare();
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
  const { mine, code } = await ask(location.pathname, question(text.link ? "check" : "print"), ANSWER_WITHIN);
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
  else if (good && !text.link) ask(location.pathname, question("print"), ANSWER_WITHIN).then(({ code }) => !over && refused(code) && gone());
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
  closeShare();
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
if (text.themes) dress(text.themes);
${share}
check();
setInterval(tick, SECOND);
})();`;

const WORDS = ["opening", "gone", "failed", "printFailed"] as const;
const SHARE_WORDS = [
  "asking",
  "none",
  "once",
  "until",
  "active",
  "forgotten",
  "closed",
  "unsure",
  "copied",
  "copyByHand",
] as const;

/** `start` is the left end of the bar. Without `words` the page is a refusal and has no script. */
function page(
  locale: Locale,
  start: string,
  {
    words,
    themes,
    share = false,
  }: { words?: Record<string, unknown>; themes?: PluginThemes | undefined; share?: boolean },
): Response {
  const t = translator(locale);
  const e = (key: Parameters<typeof t>[0]) => escapeHtml(t(key));
  const nonce = randomBytes(20).toString("base64");
  const button = (id: string, key: Parameters<typeof t>[0], more = "") =>
    `<button id="${id}" type="button"${more}>${e(key)}</button>`;
  const controls = words
    ? `${button("again", "document.again", " hidden")}${share ? button("link", "document.share.open", ' class="plain" aria-expanded="false" aria-controls="share" disabled') : ""}${button("print", "document.print", " disabled")}`
    : "";
  const panel = share
    ? `<section id="share" aria-labelledby="share-title" hidden><h2 id="share-title" tabindex="-1">${e("document.share.title")}</h2><p>${e("document.share.about")}</p><p id="state" role="status"></p><div id="shown" hidden><svg id="code" role="img" aria-label="${e("document.share.code")}" shape-rendering="crispEdges"><path id="dark" fill="#000"/></svg><div id="about"><p id="until"></p><label>${e("document.share.address")}<input id="address" readonly autocomplete="off" spellcheck="false"></label><div class="row">${button("copy", "document.share.copy", ' class="plain"')}</div><p id="copied" role="status"></p></div></div><div class="row">${button("make", "document.share.make", " hidden")}${button("renew", "document.share.renew", ' class="plain" hidden')}${button("close", "document.share.close", ' class="plain" hidden')}${button("retry", "document.again", " hidden")}</div></section>`
    : "";
  const rest = words
    ? `${panel}<main id="document" hidden></main><noscript>${e("document.noScript")}</noscript><script type="application/json" id="text">${JSON.stringify(words).replace(/</g, "\\u003c")}</script><script nonce="${nonce}">${script(share ? SHARE : "")}</script>`
    : "";
  return new Response(
    `<!doctype html><html lang="${locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><title>${escapeHtml(DOCUMENT_TITLE[locale])}</title><style nonce="${nonce}">${dress(themes ?? WEFT_THEMES)}${STYLE}</style></head><body><header>${start}${controls}<p id="status" role="status">${words ? "" : e("document.gone")}</p></header>${rest}</body></html>`,
    {
      status: words ? 200 : 404,
      headers: {
        ...DOCUMENT_HEADERS,
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
      },
    },
  );
}

const back = (locale: Locale, contactId: string) =>
  `<a href="/contacts/${encodeURIComponent(contactId)}">${escapeHtml(translator(locale)("document.back"))}</a>`;

/** The page without the document: its script asks for it. `share` adds the controls of the link. */
export function documentPage(
  locale: Locale,
  contactId: string,
  { themes = WEFT_THEMES, share = false }: { themes?: PluginThemes | undefined; share?: boolean },
): Response {
  const t = translator(locale);
  const words = Object.fromEntries([
    ...WORDS.map((name) => [name, t(`document.${name}`)]),
    ...(share ? SHARE_WORDS.map((name) => [name, t(`document.share.${name}`)]) : []),
  ]);
  return page(locale, back(locale, contactId), { words: { ...words, themes }, themes, share });
}
/** The same bar for a document that does not open, whatever the reason. */
export const documentRefusal = (locale: Locale, contactId: string, themes?: PluginThemes) =>
  page(locale, back(locale, contactId), { themes });

/**
 * The page of a link, the same for every link: only its script knows the secret. Nobody signed in
 * here, so the bar has the look of Weft, and its script asks for no theme and no font.
 */
export function linkPage(locale: Locale): Response {
  const t = translator(locale);
  const words = Object.fromEntries(WORDS.map((name) => [name, t(`document.link.${name}`)]));
  return page(locale, `<strong>${escapeHtml(DOCUMENT_TITLE[locale])}</strong>`, {
    words: { ...words, link: true },
  });
}
