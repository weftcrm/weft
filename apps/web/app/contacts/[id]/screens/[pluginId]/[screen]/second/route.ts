// SPDX-License-Identifier: AGPL-3.0-only
// The contacts for the second place of a plugin screen, for Weft's own window. The frame never
// receives this list, nor whether a search found anybody. Without a search it holds only the
// contacts already linked to the first one: a suggestion, which a person still has to choose.
import { openPluginScreen, readContactPage, readContactRelations } from "@weft/core";
import { parseBoundedJson } from "@weft/plugin-manifest";
import { readContactFilters } from "../../../../../../../lib/contacts";
import { answerQuestion, reply } from "../../../../../../../lib/plugin-screen/question";

export const dynamic = "force-dynamic";

const ROWS = 20;

function questionOf(body: string): { packageDigest: string; search: string } | null {
  const parsed = parseBoundedJson(body);
  const value = "value" in parsed ? parsed.value : null;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { package: packageDigest, search, ...rest } = value as Record<string, unknown>;
  return typeof packageDigest === "string" &&
    /^[0-9a-f]{64}$/.test(packageDigest) &&
    typeof search === "string" &&
    !Object.keys(rest).length
    ? { packageDigest, search }
    : null;
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; pluginId: string; screen: string }> },
): Promise<Response> {
  return answerQuestion(request, 2_048, async ({ person, pool, host, company, body }) => {
    const question = questionOf(body);
    if (!question) return reply("missing", 400);
    const { id: contactId, pluginId, screen } = await params;
    const live = await openPluginScreen(pool, host, company, person, {
      pluginId,
      screen,
      contactId,
      packageDigest: question.packageDigest,
    });
    if (live.status !== "ok") return reply(live.status);
    if (live.people !== 2) return reply("missing");
    const linked = (await readContactRelations(pool, company, person, contactId))?.relations ?? [];
    const { filters } = readContactFilters({ q: question.search }, person.id);
    if (!filters.search)
      return reply("ok", 200, {
        // Without a name a person cannot tell whom they choose.
        people: linked.flatMap(({ id, name }) => (name ? [{ id, name, linked: true }] : [])),
        more: false,
      });
    // One more, for the first contact, which has its place already.
    const page = await readContactPage(pool, company, person, {
      search: filters.search,
      limit: ROWS + 1,
    });
    const known = new Set(linked.map(({ id }) => id));
    const people = page.rows.flatMap(({ id, name, siteName }) =>
      name && id !== contactId.toLowerCase()
        ? [{ id, name, site: siteName, linked: known.has(id) }]
        : [],
    );
    people.sort((a, b) => Number(b.linked) - Number(a.linked));
    return reply("ok", 200, {
      people: people.slice(0, ROWS),
      more: page.next !== null || people.length > ROWS,
    });
  });
}
