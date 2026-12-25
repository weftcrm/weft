// SPDX-License-Identifier: AGPL-3.0-only
import {
  contactRelationCursor,
  type ExportedHolder,
  type ExportedPluginType,
  personRights,
} from "@weft/core";
import { translator } from "../../../i18n/translate";
import { historyContext } from "../../../lib/history";
import { type HeldDocument, readableText, readableTypes } from "../../../lib/person-export";
import { localeOf } from "../../../lib/refusal";
import { viewer } from "../../contacts/read";

export async function GET(request: Request) {
  const person = await viewer();
  const context = historyContext();
  const query = new URL(request.url).searchParams;
  const subject = contactRelationCursor(query.get("subject"));
  const result =
    person && context && subject
      ? await personRights(context.pool, context.companyId, person, subject, "export")
      : null;
  const headers = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
  if (!result) return new Response(null, { status: 404, headers });
  const { omitted, checking, timeZone, ...data } = {
    omitted: false,
    checking: false,
    // A database one version older does not say the zone, and each time in the file names its own.
    timeZone: "UTC",
    ...result,
  };
  const locale = localeOf(request.headers);
  const t = translator(locale);
  const held = "data" in data ? (data.data as Record<string, unknown>) : {};
  const given = held.plugins as ExportedPluginType[] | null | undefined;
  const notices = [omitted && t("rights.omitted"), checking && t("rights.checking")];
  const plugins = given ? readableTypes(given, locale, timeZone, t) : null;
  if (query.get("format") === "txt") {
    const { name } = held.contact as { name: string };
    const notice = [result.review && t("rights.copy.review"), ...notices].filter(Boolean);
    const text = readableText(
      name,
      {
        types: plugins,
        documents: (held.personalDocuments ?? []) as HeldDocument[],
        holders: (held.holders ?? null) as ExportedHolder[] | null,
      },
      notice.join("\n"),
      locale,
      timeZone,
      t,
    );
    return new Response(text, {
      headers: {
        ...headers,
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Disposition": 'attachment; filename="personal-data.txt"',
      },
    });
  }
  if (given) held.plugins = plugins;
  const notice = [...notices, given === null && t("rights.copy.older")].filter(Boolean).join(" ");
  return Response.json(notice ? { notice, ...data } : data, {
    headers: { ...headers, "Content-Disposition": 'attachment; filename="personal-data.json"' },
  });
}
