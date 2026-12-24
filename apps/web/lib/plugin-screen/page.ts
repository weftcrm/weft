// SPDX-License-Identifier: AGPL-3.0-only
// Weft's page around a plugin screen: a low bar that belongs to Weft, and the frame. It loads
// nothing of the app's shell. The frame says what it wants through one message port; every
// decision is made here and, for each call, on the server.
import { randomBytes } from "node:crypto";
import type { LivePluginScreen, ScreenRefusal } from "@weft/core";
import type { Locale } from "../../i18n/locale";
import { translator } from "../../i18n/translate";
import { STANDALONE_COLORS } from "../../ui/standalone";
import { escapeHtml } from "../refusal";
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

const STYLE = `${STANDALONE_COLORS}
*{box-sizing:border-box}
html,body{height:100%;margin:0}
body{display:flex;flex-direction:column;height:100dvh;background:var(--bg-surface);color:var(--text-primary);font:.875rem/1.3 system-ui,sans-serif}
header{display:flex;flex-wrap:wrap;align-items:center;gap:0 .875rem;min-height:48px;padding:0 max(.875rem,env(safe-area-inset-right)) 0 max(.875rem,env(safe-area-inset-left));padding-top:env(safe-area-inset-top);background:var(--bg-chrome);border-bottom:1px solid var(--line-default);color:var(--text-secondary)}
header strong,h1{color:var(--text-primary);font-size:.875rem;font-weight:600;margin:0}
h1,#who{overflow:hidden;max-width:16rem;text-overflow:ellipsis;white-space:nowrap}
#who{color:var(--text-primary)}
h1:focus,h2:focus{outline:none}
header button{margin-left:auto}
button,a{display:inline-flex;align-items:center;min-height:44px;padding:0 .75rem;border:1px solid transparent;border-radius:var(--corner);background:none;color:var(--text-primary);font:inherit;text-decoration:underline;text-underline-offset:.2em;cursor:pointer}
:focus-visible{outline:3px solid var(--focus-ring);outline-offset:-3px}
#status,#note{margin:0;background:var(--warning-soft);color:var(--warning-text);text-align:center}
:is(#status,#note):not(:empty){padding:.5rem}
main{display:flex;flex:1 0 60%;position:relative}
#stage{flex:1;display:flex}
#cover{position:absolute;inset:0;display:grid;place-content:center;margin:0;background:var(--bg-surface);font-size:1.125rem}
iframe{flex:1;width:100%;border:0;background:var(--bg-surface)}
#ended{margin:auto;padding:1.5rem;max-width:34rem}
h2{margin:0 0 1.25rem;font-size:1.5rem;line-height:1.25;font-weight:600}
#ended button{background:var(--accent-default);color:var(--accent-on);text-decoration:none}
.last{position:absolute;left:-999rem}
.last:focus{position:fixed;left:.5rem;bottom:.5rem;background:var(--bg-surface)}
[hidden]{display:none!important}
@media print{#who{display:none}}
`;

export interface ScreenPage {
  readonly origin: string;
  readonly locale: Locale;
  readonly pluginId: string;
  readonly contactId: string;
  readonly live: LivePluginScreen;
}

function html(
  locale: Locale,
  contactId: string,
  origin: string,
  parts: { title: string; bar: string; config?: object; frame?: string; ending?: Ending },
  status: number,
): Response {
  const t = translator(locale);
  const e = (key: Parameters<typeof t>[0]) => escapeHtml(t(key));
  const nonce = randomBytes(20).toString("base64");
  const back = `/contacts/${encodeURIComponent(contactId)}`;
  const { config, ending } = parts;
  const script = config
    ? `<script type="application/json" id="config">${JSON.stringify(config).replace(/</g, "\\u003c")}</script><script nonce="${nonce}">${PAGE_SCRIPT}</script>`
    : "";
  const body = `<!doctype html><html lang="${locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content"><title>${escapeHtml(parts.title)} · Weft</title><style nonce="${nonce}">${STYLE}</style></head><body>
<header><strong>Weft</strong>${parts.bar}<a href="${back}">${e("plugins.screen.leave")}</a></header>
<p id="status" role="status"></p><p id="note" role="status"></p>
<main><section id="stage"${ending ? " hidden" : ""}><p id="cover">${e("plugins.screen.opening")}</p><noscript>${e("plugins.screen.noScript")}</noscript></section>
<section id="ended"${ending ? "" : " hidden"}><h2 id="reason" tabindex="-1">${ending ? e(`plugins.screen.ended.${ending}`) : ""}</h2>${config ? `<button id="again" type="button">${e("plugins.screen.again")}</button>` : ""}<a href="${back}">${e("plugins.screen.back")}</a></section></main>
<a class="last" href="${back}">${e("plugins.screen.leave")}</a>
${script}</body></html>`;
  return new Response(body, {
    status,
    headers: {
      ...SCREEN_HEADERS,
      "Content-Type": "text/html; charset=utf-8",
      "Cross-Origin-Opener-Policy": "same-origin",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-src ${parts.frame ? origin + parts.frame : "'none'"}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
    },
  });
}

/** The open page. The script opens the frame. */
export function screenPage(page: ScreenPage): Response {
  const { locale, pluginId, contactId, live, origin } = page;
  const t = translator(locale);
  const title = live.screen.title[locale];
  const frame = framePath(pluginId, live.screen.id);
  const here = `/contacts/${encodeURIComponent(contactId)}/screens/${encodeURIComponent(pluginId)}/${encodeURIComponent(live.screen.id)}`;
  const bar =
    `<span>${escapeHtml(t("plugins.screen.label"))}</span><h1 id="title" tabindex="-1">${escapeHtml(title)}</h1>` +
    `<span>${escapeHtml(t("plugins.screen.publisher", { publisher: live.publisher }))}</span>` +
    // The name is not in this page. The script asks for it when a person presses the button.
    `<bdi id="who" aria-live="polite">${escapeHtml(t("plugins.screen.contact"))}</bdi>` +
    `<span>${escapeHtml(t("plugins.screen.password"))}</span>` +
    `<button id="name" type="button">${escapeHtml(t("plugins.screen.showName"))}</button>`;
  const config = {
    frame: `${frame}?package=${live.packageDigest}`,
    frameTitle: t("plugins.screen.frame", { title }),
    check: `${here}/check`,
    propose: `${here}/propose`,
    call: `/plugins/${encodeURIComponent(pluginId)}/interactive`,
    contactId,
    locale,
    screen: { id: live.screen.id, packageDigest: live.packageDigest },
    operations: live.operations,
    lines: live.lines,
    text: {
      contact: t("plugins.screen.contact"),
      showName: t("plugins.screen.showName"),
      shared: t("plugins.screen.shared"),
      sharedHint: t("plugins.screen.sharedHint"),
      checking: t("plugins.screen.checking"),
      lost: t("plugins.screen.lost"),
      ended: Object.fromEntries(ENDINGS.map((key) => [key, t(`plugins.screen.ended.${key}`)])),
    },
  };
  return html(locale, contactId, origin, { title, bar, config, frame }, 200);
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
  );
}
