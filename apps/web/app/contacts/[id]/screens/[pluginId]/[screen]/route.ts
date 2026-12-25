// SPDX-License-Identifier: AGPL-3.0-only
// The full page view of one plugin screen for one contact.
import { setTimeout as delay } from "node:timers/promises";
import { openPluginScreen, takesProposalKeys } from "@weft/core";
import { authSettings } from "../../../../../../lib/auth";
import { instanceCompanyId } from "../../../../../../lib/company";
import { businessPool, pluginHostPool } from "../../../../../../lib/database";
import { logEvent } from "../../../../../../lib/log";
import { readThemes } from "../../../../../../lib/plugin-screen/dress";
import { screenPage, screenRefusal } from "../../../../../../lib/plugin-screen/page";
import { localeOf, refusalPage } from "../../../../../../lib/refusal";
import { ForbiddenError, requirePerson } from "../../../../../../lib/visitor";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string; pluginId: string; screen: string }> },
): Promise<Response> {
  const locale = localeOf(request.headers);
  try {
    const person = await requirePerson(request.headers);
    const { baseURL: origin } = authSettings();
    const { id: contactId, pluginId, screen } = await params;
    const pool = businessPool();
    const host = pluginHostPool();
    const company = instanceCompanyId();
    if (!pool || !host || !company) return screenRefusal(locale, contactId, origin, "unavailable");
    const ask = () =>
      openPluginScreen(pool, host, company, person, { pluginId, screen, contactId });
    let live = await ask();
    // Another tab or call of this person holds the lock for a moment. Nothing was refused yet.
    for (let wait = 50; live.status === "busy" && wait <= 800; wait *= 2) {
      await delay(wait);
      live = await ask();
    }
    const themes = await readThemes(pool, company, person);
    if (live.status !== "ok") return screenRefusal(locale, contactId, origin, live.status, themes);
    const proposalKeys = await takesProposalKeys(pool);
    return screenPage({ origin, locale, pluginId, contactId, live, proposalKeys, themes });
  } catch (error) {
    if (error instanceof ForbiddenError) return refusalPage(request.headers, 403);
    logEvent("plugins.unavailable", error);
    return refusalPage(request.headers, 503);
  }
}
