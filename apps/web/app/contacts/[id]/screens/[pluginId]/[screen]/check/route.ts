// SPDX-License-Identifier: AGPL-3.0-only
// Whether the open view of a plugin screen may stay open, and whether the second contact may stay
// in it. The names of the contacts leave only from here, when a person asks for them in the bar.
// A good answer also has the look of the company, for a screen that stays open for hours.
import { openPluginScreen } from "@weft/core";
import { readThemes } from "../../../../../../../lib/plugin-screen/dress";
import { answerQuestion, reply } from "../../../../../../../lib/plugin-screen/question";
import { readContactFor } from "../../../../../read";

export const dynamic = "force-dynamic";

const BODY = /^\{"package":"([0-9a-f]{64})"(?:,"second":"([0-9a-f-]{36})")?(,"name":true)?\}$/;

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; pluginId: string; screen: string }> },
): Promise<Response> {
  return answerQuestion(request, 256, async ({ person, pool, host, company, body }) => {
    const [, packageDigest, secondId, named] = BODY.exec(body) ?? [];
    if (packageDigest === undefined) return reply("missing", 400);
    const { id: contactId, pluginId, screen } = await params;
    const live = await openPluginScreen(pool, host, company, person, {
      pluginId,
      screen,
      contactId,
      packageDigest,
      ...(secondId !== undefined && { secondId }),
    });
    if (live.status !== "ok") return reply(live.status);
    const { second } = live;
    // An open screen follows a new theme, and a new choice of the person, from here.
    const themes = await readThemes(pool, company, person);
    if (!named) return reply("ok", 200, { second, themes });
    const contact = await readContactFor(person, contactId);
    if (!contact) return reply("permission_lost");
    const other = second === "ok" && secondId ? await readContactFor(person, secondId) : null;
    return reply("ok", 200, {
      name: contact.name ?? "",
      second,
      themes,
      ...(other && { secondName: other.name ?? "" }),
    });
  });
}
