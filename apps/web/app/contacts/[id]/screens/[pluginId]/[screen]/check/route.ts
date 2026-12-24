// SPDX-License-Identifier: AGPL-3.0-only
// Whether the open view of a plugin screen may stay open. A POST, so a session that ended is
// refused in place of being sent to the sign-in page. The name of the contact leaves only from here,
// when a person asks for it in the bar.
import { openPluginScreen } from "@weft/core";
import { sameOrigin } from "../../../../../../../lib/access";
import { authSettings } from "../../../../../../../lib/auth";
import { instanceCompanyId } from "../../../../../../../lib/company";
import { businessPool, pluginHostPool } from "../../../../../../../lib/database";
import { logEvent } from "../../../../../../../lib/log";
import { ForbiddenError, requirePerson } from "../../../../../../../lib/visitor";
import { readBoundedText } from "../../../../../../plugins/read-body";
import { readContactFor } from "../../../../../read";

export const dynamic = "force-dynamic";

const reply = (status: string, code = 200, more: { name?: string } = {}) =>
  Response.json(
    { status, ...more },
    { status: code, headers: { "Cache-Control": "private, no-store" } },
  );

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; pluginId: string; screen: string }> },
): Promise<Response> {
  try {
    if (!sameOrigin(request.headers, authSettings().baseURL)) return reply("session", 403);
    const person = await requirePerson(request.headers);
    const pool = businessPool();
    const host = pluginHostPool();
    const company = instanceCompanyId();
    if (!pool || !host || !company) return reply("unavailable", 503);
    const [, packageDigest, named] =
      /^\{"package":"([0-9a-f]{64})"(,"name":true)?\}$/.exec(
        (await readBoundedText(request, 128)) ?? "",
      ) ?? [];
    if (packageDigest === undefined) return reply("missing", 400);
    const { id: contactId, pluginId, screen } = await params;
    const live = await openPluginScreen(pool, host, company, person, {
      pluginId,
      screen,
      contactId,
      packageDigest,
    });
    if (live.status === "ok" && named) {
      const contact = await readContactFor(person, contactId);
      return contact ? reply("ok", 200, { name: contact.name ?? "" }) : reply("permission_lost");
    }
    // The decision is the body. The page asks often, and a refusal is not an error of the server.
    return reply(live.status);
  } catch (error) {
    if (error instanceof ForbiddenError) return reply("session", 403);
    if ((error as { code?: string } | null)?.code === "42501") return reply("permission_lost");
    logEvent("plugins.unavailable", error);
    return reply("unavailable", 503);
  }
}
