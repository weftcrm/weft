// SPDX-License-Identifier: AGPL-3.0-only
// The document of a plugin screen, for the frame of Weft's own page and for nothing else. The
// address in a tab of its own, in another site's frame or as a file gives no document. It is only
// for a person who may start the operations of a plugin (readPluginScreenAs).
//
// Every refusal is the same answer, so an address says nothing about which plugins are here. The
// owner reads the reason in Settings, Plugins. The route never redirects: the policy of the page
// around the frame binds this one path, and a browser does not compare the path after a redirect.
import { readPluginScreenAs } from "@weft/core";
import { authSettings } from "../../../../../lib/auth";
import { instanceCompanyId } from "../../../../../lib/company";
import { businessPool, pluginHostPool } from "../../../../../lib/database";
import { logEvent, logSettings } from "../../../../../lib/log";
import { frameDocument, SCREEN_HEADERS } from "../../../../../lib/plugin-screen/frame";
import { ForbiddenError, requirePerson } from "../../../../../lib/visitor";

export const dynamic = "force-dynamic";

const nothing = () => new Response(null, { status: 404, headers: SCREEN_HEADERS });

export async function GET(
  request: Request,
  { params }: { params: Promise<{ pluginId: string; screen: string }> },
): Promise<Response> {
  try {
    if (
      request.headers.get("sec-fetch-dest") !== "iframe" ||
      request.headers.get("sec-fetch-site") !== "same-origin"
    )
      return nothing();
    const person = await requirePerson(request.headers);
    const { baseURL } = authSettings();
    const pool = businessPool();
    const host = pluginHostPool();
    const company = instanceCompanyId();
    if (!pool || !host || !company) {
      logSettings("plugins.unavailable", {
        WEFT_BUSINESS_DATABASE_URL: pool,
        WEFT_JOBS_DATABASE_URL: host,
        WEFT_COMPANY_ID: company,
      });
      return nothing();
    }
    const packageDigest = new URL(request.url).searchParams.get("package") ?? "";
    const live = await readPluginScreenAs(pool, host, company, person, {
      ...(await params),
      packageDigest,
    });
    return live.status === "ok" ? frameDocument(live.screen, baseURL) : nothing();
  } catch (error) {
    if (!(error instanceof ForbiddenError)) logEvent("plugins.unavailable", error);
    return nothing();
  }
}
