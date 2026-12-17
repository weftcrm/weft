// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from "node:crypto";
import { createOAuthBrowser } from "@weft/core/assistants";
import { requestLocale } from "../i18n/request";
import { translator } from "../i18n/translate";
import { STANDALONE_BRAND, STANDALONE_STYLE } from "../ui/standalone";
import { visitorOf } from "./access";
import { authSettings } from "./auth";
import { instanceCompanyId } from "./company";
import { businessPool, runtimePool } from "./database";
import { edgeSecret } from "./edge";
import { escapeHtml, refusalPage } from "./refusal";
import { personOf, readSession } from "./visitor";

let browser: ReturnType<typeof createOAuthBrowser> | undefined;

export async function oauthBrowser(request: Request) {
  try {
    if (!browser) {
      const company = instanceCompanyId(),
        runtime = runtimePool(),
        business = businessPool(),
        edge = edgeSecret();
      const { secret, baseURL: issuer } = authSettings();
      if (!company || !runtime || !business || !edge)
        throw new Error("Missing browser configuration");
      browser = createOAuthBrowser({ company, runtime, business, secret, issuer, edge });
    }
    const locale = await requestLocale();
    const response = await browser(request, {
      locale,
      actor: async () => {
        const session = await readSession(request.headers);
        return visitorOf(session) === "restricted" ? "restricted" : personOf(session);
      },
    });
    if (response.status === 303 || response.headers.get("content-type") === "application/json")
      return response;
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
  } catch {
    return refusalPage(request.headers, 503);
  }
}
