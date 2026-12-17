// SPDX-License-Identifier: AGPL-3.0-only
import { createOAuthBrowser } from "@weft/core/assistants";
import { requestLocale } from "../i18n/request";
import { visitorOf } from "./access";
import { authSettings } from "./auth";
import { instanceCompanyId } from "./company";
import { businessPool, runtimePool } from "./database";
import { edgeSecret } from "./edge";
import { oauthPage } from "./oauth-page";
import { refusalPage } from "./refusal";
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
    return oauthPage(response, locale);
  } catch {
    return refusalPage(request.headers, 503);
  }
}
