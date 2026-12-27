// SPDX-License-Identifier: AGPL-3.0-only
// Weft's page around a plugin screen: a low bar that belongs to Weft, and the frame. It loads
// nothing of the app's shell. The frame says what it wants through one message port; every
// decision is made here and, for each call, on the server.
import { randomBytes } from "node:crypto";
import type { LivePluginScreen, PluginThemes, ScreenRefusal } from "@weft/core";
import type { Locale } from "../../i18n/locale";
import { translator } from "../../i18n/translate";
import { escapeHtml } from "../refusal";
import { dress, WEFT_THEMES } from "./dress";
import { framePath, SCREEN_HEADERS } from "./frame";
import { PAGE_SCRIPT } from "./page-script";

const ENDINGS = [
  "closed",
  "interrupted",
  "session",
  "permission_lost",
  "plugin_disabled",
  "plugin_invalid",
  "plugin_updated",
  "missing",
  "unavailable",
  "offline",
  "stuck",
  "failed",
  "insecure",
] as const;
export type Ending = (typeof ENDINGS)[number];

/** What the script writes about the second contact. */
const SECOND = [
  "open",
  "named",
  "lost",
  "linked",
  "searching",
  "more",
  "nobody",
  "none",
  "refused",
  "failed",
] as const;

/** What the script writes about a consent question. */
const CONSENT = [
  "forFirst",
  "forSecond",
  "loading",
  "nobody",
  "answered",
  "change",
  "renew",
  "cannot",
  "refused",
  "failed",
  "retry",
] as const;

// A wide window keeps the bar in one row, with any font of the computer: there the names get
// shorter, and never the notice about the password or a button.
const STYLE = `
:root{font-size:calc(100%*var(--text-scale))}
*{box-sizing:border-box}
html,body{height:100%;margin:0}
body{display:flex;flex-direction:column;height:100dvh;background:var(--bg-surface);color:var(--text-primary);font:.875rem/1.3 var(--letters)}
header{display:flex;flex-wrap:wrap;align-items:center;gap:0 .875rem;min-height:48px;padding:0 max(.875rem,env(safe-area-inset-right)) 0 max(.875rem,env(safe-area-inset-left));padding-top:env(safe-area-inset-top);background:var(--bg-chrome);border-bottom:1px solid var(--line-default);color:var(--text-secondary)}
header strong,h1{color:var(--text-primary);font-size:.875rem;font-weight:600;margin:0}
h1,#by,#who,#other{overflow:hidden;max-width:16rem;text-overflow:ellipsis;white-space:nowrap}
#who,#other{color:var(--text-primary)}
h1:focus,h2:focus{outline:none}
header div{display:flex;gap:inherit;margin-left:auto}
button,a{display:inline-flex;align-items:center;min-height:44px;padding:0 .75rem;border:1px solid transparent;border-radius:var(--corner);background:none;color:var(--text-primary);font:inherit;text-decoration:underline;text-underline-offset:.2em;cursor:pointer}
:focus-visible{outline:3px solid var(--focus-ring);outline-offset:-3px}
@media(min-width:64em){header{flex-wrap:var(--bar-wrap);column-gap:.5rem}header>*{flex:none}h1,#by,#who,#other{flex:0 1 auto;min-width:2rem}header button,header a{padding-inline:.5rem}}
#window{gap:.4rem}
#window svg{flex:none;width:1.25rem;height:1.25rem;fill:none;stroke:currentColor;stroke-width:1.5}
@media(min-width:64em) and (max-width:80em){#window span{display:none}}
#status,#note{margin:0;background:var(--warning-soft);color:var(--warning-text);text-align:center}
:is(#status,#note):not(:empty){padding:.5rem}
main{display:flex;flex:1 0 60%;position:relative}
#stage{flex:1;display:flex}
#cover{position:absolute;inset:0;display:grid;place-content:center;margin:0;background:var(--bg-surface);font-size:1.125rem}
iframe{flex:1;width:100%;border:0;background:var(--bg-surface)}
#cover{z-index:1}
:is(#choose,#consent){position:absolute;inset:0;overflow:auto;padding:1.5rem max(1.5rem,calc(50% - 17rem));background:var(--bg-surface);font-size:1rem}
:is(#choose,#consent) p{margin:0 0 1rem}
#find label{display:flex;flex-wrap:wrap;align-items:center;gap:0 .5rem;min-height:44px}
#find input:not([type=search]){width:1.25rem;height:1.25rem;margin:0}
#people{margin:1rem 0;padding:0;border:0}
#search{flex:1 1 12rem;min-height:44px;padding:0 .75rem;border:1px solid var(--line-default);border-radius:var(--corner);background:var(--bg-surface);color:inherit;font:inherit}
#consent-heading{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.5rem;margin-bottom:1.25rem}
#consent-title{margin:0}
#consent-form{display:grid;justify-items:start;gap:1rem;margin:0 0 1rem}
#consent-minor{display:grid;gap:1rem}
#consent label{display:grid;gap:.25rem}
#consent :is(select,input){max-width:100%;min-height:44px;padding:0 .75rem;border:1px solid var(--line-default);border-radius:var(--corner);background:var(--bg-surface);color:inherit;font:inherit}
#consent-code{margin:0 0 1rem}
#consent-code svg{display:block;width:min(18rem,100%,55vh);margin-bottom:.75rem;background:#fff}
small{color:var(--text-secondary)}
#ended{margin:auto;padding:1.5rem;max-width:34rem}
h2{margin:0 0 1.25rem;font-size:1.5rem;line-height:1.25;font-weight:600}
#ended button,#show,#take,#consent-show{background:var(--accent-default);color:var(--accent-on);text-decoration:none}
.last{position:absolute;left:-999rem}
.last:focus{position:fixed;left:.5rem;bottom:.5rem;background:var(--bg-surface)}
[hidden]{display:none!important}
@media print{#who,#other,#choose,#consent{display:none}}
`;

export interface ScreenPage {
  readonly origin: string;
  readonly locale: Locale;
  readonly pluginId: string;
  readonly contactId: string;
  readonly live: LivePluginScreen;
  /** Whether this Weft can answer about the key of a proposal. */
  readonly proposalKeys: boolean;
  /** The look of the company. Weft's own when it cannot be read. */
  readonly themes?: PluginThemes | undefined;
}

/** A page of Weft with its own style, one script and at most one frame. */
export function shell(
  locale: Locale,
  parts: {
    title: string;
    style: string;
    body: string;
    /** The script and what it needs to know. */
    script?: { readonly code: string; readonly config: object } | undefined;
    /** The one address that a frame may load. */
    frame?: string | undefined;
  },
  status: number,
  headers: Readonly<Record<string, string>> = {},
): Response {
  const nonce = randomBytes(20).toString("base64");
  const { script } = parts;
  const code = script
    ? `<script type="application/json" id="config">${JSON.stringify(script.config).replace(/</g, "\\u003c")}</script><script nonce="${nonce}">${script.code}</script>`
    : "";
  return new Response(
    `<!doctype html><html lang="${locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content"><title>${escapeHtml(parts.title)} · Weft</title><style nonce="${nonce}">${parts.style}</style></head><body>
${parts.body}
${code}</body></html>`,
    {
      status,
      headers: {
        ...SCREEN_HEADERS,
        "Content-Type": "text/html; charset=utf-8",
        "Cross-Origin-Opener-Policy": "same-origin",
        "X-Frame-Options": "DENY",
        "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-src ${parts.frame ?? "'none'"}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
        ...headers,
      },
    },
  );
}

function html(
  locale: Locale,
  contactId: string,
  origin: string,
  parts: {
    title: string;
    bar: string;
    /** Beside the way back, at the end of the bar. */
    button?: string;
    window?: string;
    config?: object;
    frame?: string;
    ending?: Ending;
  },
  status: number,
  themes: PluginThemes = WEFT_THEMES,
): Response {
  const t = translator(locale);
  const e = (key: Parameters<typeof t>[0]) => escapeHtml(t(key));
  const back = `/contacts/${encodeURIComponent(contactId)}`;
  const { config, ending } = parts;
  const body = `<header><strong>Weft</strong>${parts.bar}<div>${parts.button ?? ""}<a href="${back}">${e("plugins.screen.leave")}</a></div></header>
<p id="status" role="status"></p><p id="note" role="status"></p>
<main><section id="stage"${ending ? " hidden" : ""}><p id="cover">${e("plugins.screen.opening")}</p><noscript>${e("plugins.screen.noScript")}</noscript></section>${parts.window ?? ""}
<section id="ended"${ending ? "" : " hidden"}><h2 id="reason" tabindex="-1">${ending ? e(`plugins.screen.ended.${ending}`) : ""}</h2>${config ? `<button id="again" type="button">${e("plugins.screen.again")}</button>` : ""}<a href="${back}">${e("plugins.screen.back")}</a></section></main>
<a class="last" href="${back}">${e("plugins.screen.leave")}</a>`;
  return shell(
    locale,
    {
      title: parts.title,
      style: dress(themes) + STYLE,
      body,
      script: config && { code: PAGE_SCRIPT, config },
      frame: parts.frame && origin + parts.frame,
    },
    status,
  );
}

/** Weft's own window for the second contact of a screen for two. It holds no name. */
function secondWindow(t: ReturnType<typeof translator>): string {
  const e = (key: Parameters<typeof t>[0]) => escapeHtml(t(key));
  return `<section id="choose" hidden aria-labelledby="choose-title"><h2 id="choose-title" tabindex="-1">${e("plugins.screen.second.title")}</h2>
<div id="veil"><p>${e("plugins.screen.second.warning")}</p><button id="show" type="button">${e("plugins.screen.second.show")}</button></div>
<form id="find" hidden autocomplete="off"><label>${e("plugins.screen.second.search")} <input id="search" type="search" maxlength="200" autocomplete="off" spellcheck="false"><button>${e("plugins.screen.second.find")}</button></label>
<fieldset id="people" aria-label="${e("plugins.screen.second.people")}"></fieldset><p id="found" role="status"></p><button id="take" type="button">${e("plugins.screen.second.take")}</button></form>
<button id="cancel" type="button">${e("plugins.screen.second.cancel")}</button></section>`;
}

/** Weft's own card for a consent question. Its words come later, and the frame gets none of them. */
function consentCard(t: ReturnType<typeof translator>): string {
  const e = (key: Parameters<typeof t>[0]) => escapeHtml(t(key));
  const role = (value: string, key: Parameters<typeof t>[0]) =>
    `<option value="${value}">${e(key)}</option>`;
  return `<section id="consent" hidden aria-labelledby="consent-title"><div id="consent-heading"><h2 id="consent-title" tabindex="-1">${e("plugins.screen.consent.title")}</h2><button id="consent-close" type="button">${e("plugins.screen.consent.close")}</button></div>
<p id="consent-for"></p><p id="consent-question"></p><p id="consent-say" role="status"></p>
<form id="consent-form" hidden autocomplete="off"><label>${e("plugins.screen.consent.role")} <select id="consent-role" required>${role("", "plugins.screen.consent.choose")}${role("self", "plugins.screen.consent.self")}${role("parent", "plugins.screen.consent.parent")}${role("soleParent", "plugins.screen.consent.soleParent")}${role("guardian", "plugins.screen.consent.guardian")}</select></label>
<div id="consent-minor" hidden><label>${e("plugins.screen.consent.responder")} <select id="consent-responder"></select></label><label>${e("plugins.screen.consent.birth")} <input id="consent-birth" type="date"></label></div>
<button id="consent-show">${e("plugins.screen.consent.show")}</button></form>
<figure id="consent-code" hidden><svg role="img" aria-label="${e("plugins.screen.consent.alt")}"><path/></svg><figcaption>${e("plugins.screen.consent.code")}</figcaption></figure>
<button id="consent-more" type="button" hidden></button></section>`;
}

/** The open page. The script opens the frame. */
export function screenPage(page: ScreenPage): Response {
  const { locale, pluginId, contactId, live, origin, proposalKeys, themes = WEFT_THEMES } = page;
  const t = translator(locale);
  const title = live.screen.title[locale];
  const frame = framePath(pluginId, live.screen.id);
  const two = live.people === 2;
  const here = `/contacts/${encodeURIComponent(contactId)}/screens/${encodeURIComponent(pluginId)}/${encodeURIComponent(live.screen.id)}`;
  const bar =
    `<span>${escapeHtml(t("plugins.screen.label"))}</span><h1 id="title" tabindex="-1">${escapeHtml(title)}</h1>` +
    `<span id="by">${escapeHtml(t("plugins.screen.publisher", { publisher: live.publisher }))}</span>` +
    // The name is not in this page. The script asks for it when a person presses the button.
    `<bdi id="who" aria-live="polite">${escapeHtml(t("plugins.screen.contact"))}</bdi>` +
    (two
      ? `<bdi id="other" aria-live="polite" hidden></bdi><button id="add" type="button" hidden>${escapeHtml(t("plugins.screen.second.add"))}</button>`
      : "") +
    `<span>${escapeHtml(t("plugins.screen.password"))}</span>`;
  const name = escapeHtml(t("plugins.screen.scene.open"));
  const button =
    (live.scene
      ? // Between a tablet on its side and a wide display the bar has room for the picture only.
        `<button id="window" type="button" aria-label="${name}" title="${escapeHtml(t("plugins.screen.scene.hint"))}" hidden><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M2 3.5h16v10H2zM7 17h6M10 13.5V17"/></svg><span>${name}</span></button>`
      : "") +
    `<button id="name" type="button">${escapeHtml(t("plugins.screen.showName"))}</button>`;
  const config = {
    frame: `${frame}?package=${live.packageDigest}`,
    frameTitle: t("plugins.screen.frame", { title }),
    check: `${here}/check`,
    propose: `${here}/propose`,
    contacts: `${here}/second`,
    consent: `${here}/consent`,
    consents: live.consents,
    call: `/plugins/${encodeURIComponent(pluginId)}/interactive`,
    contactId,
    locale,
    screen: { id: live.screen.id, packageDigest: live.packageDigest },
    operations: live.operations,
    lines: live.lines,
    proposalKeys,
    ...(live.scene && {
      scene: live.scene,
      sceneWindow: `${frame}/scene?package=${live.packageDigest}`,
    }),
    themes,
    text: {
      contact: t("plugins.screen.contact"),
      showName: t("plugins.screen.showName"),
      shared: t("plugins.screen.shared"),
      sharedHint: t("plugins.screen.sharedHint"),
      checking: t("plugins.screen.checking"),
      lost: t("plugins.screen.lost"),
      blocked: t("plugins.screen.scene.blocked"),
      second: Object.fromEntries(SECOND.map((key) => [key, t(`plugins.screen.second.${key}`)])),
      consent: Object.fromEntries(CONSENT.map((key) => [key, t(`plugins.screen.consent.${key}`)])),
      ended: Object.fromEntries(ENDINGS.map((key) => [key, t(`plugins.screen.ended.${key}`)])),
    },
  };
  return html(
    locale,
    contactId,
    origin,
    {
      title,
      bar,
      button,
      config,
      frame,
      window: (two ? secondWindow(t) : "") + (live.consents.length ? consentCard(t) : ""),
    },
    200,
    themes,
  );
}

const STATUS: Readonly<Record<ScreenRefusal, number>> = {
  missing: 404,
  permission_lost: 403,
  plugin_disabled: 409,
  plugin_invalid: 409,
  plugin_updated: 409,
  busy: 503,
  unavailable: 503,
};

/** The page of a screen that does not open: why, and the way back. */
export function screenRefusal(
  locale: Locale,
  contactId: string,
  origin: string,
  refusal: ScreenRefusal,
  themes?: PluginThemes,
): Response {
  const label = translator(locale)("plugins.screen.label");
  return html(
    locale,
    contactId,
    origin,
    {
      title: label,
      bar: `<h1>${escapeHtml(label)}</h1>`,
      ending: refusal === "busy" ? "unavailable" : refusal,
    },
    STATUS[refusal],
    themes,
  );
}
