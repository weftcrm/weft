// SPDX-License-Identifier: AGPL-3.0-only
// The second window of a plugin screen, for a television. It is a page of Weft without a contact:
// the first window sends it the picture, and nothing about the picture passes through the server.
// It is only for a person who may start the operations of the plugin, as the document of the frame
// is. Every refusal is the same page, so an address says nothing about which plugins are here.
import { readPluginScreenAs } from "@weft/core";
import { authSettings } from "../../../../../../lib/auth";
import { instanceCompanyId } from "../../../../../../lib/company";
import { businessPool, pluginHostPool } from "../../../../../../lib/database";
import { logEvent } from "../../../../../../lib/log";
import { readThemes } from "../../../../../../lib/plugin-screen/dress";
import { scenePage } from "../../../../../../lib/plugin-screen/scene";
import { localeOf, refusalPage } from "../../../../../../lib/refusal";
import { ForbiddenError, requirePerson } from "../../../../../../lib/visitor";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ pluginId: string; screen: string }> },
): Promise<Response> {
  const locale = localeOf(request.headers);
  try {
    const person = await requirePerson(request.headers);
    const { baseURL: origin } = authSettings();
    const pool = businessPool();
    const host = pluginHostPool();
    const company = instanceCompanyId();
    if (!pool || !host || !company) return scenePage(locale, origin);
    const { pluginId, screen } = await params;
    const packageDigest = new URL(request.url).searchParams.get("package") ?? "";
    const live = await readPluginScreenAs(pool, host, company, person, {
      pluginId,
      screen,
      packageDigest,
    });
    const themes = await readThemes(pool, company, person);
    return live.status === "ok" && live.scene
      ? scenePage(locale, origin, pluginId, live, themes)
      : scenePage(locale, origin, undefined, undefined, themes);
  } catch (error) {
    if (error instanceof ForbiddenError) return refusalPage(request.headers, 403);
    logEvent("plugins.unavailable", error);
    return refusalPage(request.headers, 503);
  }
}
