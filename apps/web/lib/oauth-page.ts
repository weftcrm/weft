// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from "node:crypto";
import type { Locale } from "../i18n/locale.ts";
import { translator } from "../i18n/translate.ts";
import { STANDALONE_BRAND, STANDALONE_STYLE } from "../ui/standalone.ts";
import { escapeHtml } from "./refusal.ts";

export function oauthPage(response: Response, locale: Locale) {
  const t = translator(locale);
  const declined = response.status === 200;
  const title = escapeHtml(t(declined ? "assist.declined" : "assist.title"));
  const text = escapeHtml(
    t(
      declined
        ? "assist.closed"
        : response.status === 429
          ? "assist.limit"
          : response.status === 503
            ? "unavailable.signIn"
            : "assist.invalid",
    ),
  );
  const styleHash = createHash("sha256").update(STANDALONE_STYLE).digest("base64");
  response.headers.set("content-type", "text/html; charset=utf-8");
  response.headers.set(
    "content-security-policy",
    `default-src 'none'; frame-ancestors 'none'; style-src 'sha256-${styleHash}'`,
  );
  return new Response(
    `<!doctype html><html lang="${locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} · Weft</title><style>${STANDALONE_STYLE}</style></head><body><main>${STANDALONE_BRAND}<h1>${title}</h1><p>${text}</p><p><a href="/">${escapeHtml(t("assist.back"))}</a></p></main></body></html>`,
    response,
  );
}
