// SPDX-License-Identifier: AGPL-3.0-only
// The page a refused request gets from the proxy: a 403 that says why and links
// to the enrolment page (to the sign-in page for a visitor who is not signed
// in), or a 503 when sign-in cannot be checked. Plain HTML, in the visitor's
// language, with no script.

import { LOCALE_COOKIE, resolveLocale } from "../i18n/locale.ts";
import { translator } from "../i18n/translate.ts";
import { STANDALONE_BRAND, STANDALONE_STYLE } from "../ui/standalone.ts";
import { ENROLMENT_PATH, SIGN_IN_PATH, type Visitor } from "./access.ts";

function cookieValue(header: string | null, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return undefined;
}

/** `text` safe to put in HTML, also inside a quoted attribute. */
export const escapeHtml = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The language of a request that has no page of Next.js around it: its cookie, then its browser. */
export function localeOf(headers: Headers) {
  return resolveLocale({
    cookie: cookieValue(headers.get("cookie"), LOCALE_COOKIE),
    acceptLanguage: headers.get("accept-language"),
  });
}

/**
 * The refusal page: 403 for a restricted session (`visitor`, the default),
 * which links to the enrolment page, or for an anonymous visitor, which links
 * to the sign-in page (S12); or 503.
 */
export function refusalPage(
  headers: Headers,
  status: 403 | 503,
  visitor: Visitor = "restricted",
): Response {
  const locale = localeOf(headers);
  const t = translator(locale);
  const anonymous = visitor === "anonymous";
  const [title, text] =
    status === 403
      ? [t("forbidden.title"), t(anonymous ? "forbidden.anonymous" : "forbidden.restricted")]
      : [t("unavailable.title"), t("unavailable.signIn")];
  const [href, label] = anonymous
    ? [SIGN_IN_PATH, t("forbidden.signIn")]
    : [ENROLMENT_PATH, t("forbidden.enrol")];
  const link = status === 403 ? `<p><a href="${href}">${escapeHtml(label)}</a></p>` : "";
  const html = `<!doctype html><html lang="${locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)} · Weft</title><style>${STANDALONE_STYLE}</style></head><body><main>${STANDALONE_BRAND}<h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p>${link}</main></body></html>`;
  return new Response(html, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}
