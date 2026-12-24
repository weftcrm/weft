// SPDX-License-Identifier: AGPL-3.0-only
// The document of a plugin screen, for the frame of Weft's own page and for nothing else. The
// address in a tab of its own, in another site's frame or as a file gives no document.
import { readPluginScreen, type ScreenRefusal } from "@weft/core";
import { authSettings } from "../../../../../lib/auth";
import { instanceCompanyId } from "../../../../../lib/company";
import { pluginHostPool } from "../../../../../lib/database";
import { logEvent } from "../../../../../lib/log";
import { frameDocument, SCREEN_HEADERS } from "../../../../../lib/plugin-screen/frame";
import { ForbiddenError, requirePerson } from "../../../../../lib/visitor";

export const dynamic = "force-dynamic";

const STATUS: Readonly<Record<ScreenRefusal, number>> = {
  missing: 404,
  plugin_disabled: 409,
  plugin_invalid: 409,
  plugin_updated: 409,
  unavailable: 503,
};
const nothing = (status: number) => new Response(null, { status, headers: SCREEN_HEADERS });

export async function GET(
  request: Request,
  { params }: { params: Promise<{ pluginId: string; screen: string }> },
): Promise<Response> {
  try {
    if (
      request.headers.get("sec-fetch-dest") !== "iframe" ||
      request.headers.get("sec-fetch-site") !== "same-origin"
    )
      return nothing(403);
    await requirePerson(request.headers);
    const { baseURL } = authSettings();
    const host = pluginHostPool();
    const company = instanceCompanyId();
    if (!host || !company) return nothing(503);
    const packageDigest = new URL(request.url).searchParams.get("package") ?? "";
    const live = await readPluginScreen(host, company, { ...(await params), packageDigest });
    return live.status === "ok"
      ? frameDocument(live.screen, baseURL)
      : nothing(STATUS[live.status]);
  } catch (error) {
    if (error instanceof ForbiddenError) return nothing(403);
    logEvent("plugins.unavailable", error);
    return nothing(503);
  }
}
