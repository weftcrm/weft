// SPDX-License-Identifier: AGPL-3.0-only
import { contactRelationCursor, personRights } from "@weft/core";
import { translator } from "../../../i18n/translate";
import { historyContext } from "../../../lib/history";
import { localeOf } from "../../../lib/refusal";
import { viewer } from "../../contacts/read";

export async function GET(request: Request) {
  const person = await viewer();
  const context = historyContext();
  const subject = contactRelationCursor(new URL(request.url).searchParams.get("subject"));
  const result =
    person && context && subject
      ? await personRights(context.pool, context.companyId, person, subject, "export")
      : null;
  const headers = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
  if (!result) return new Response(null, { status: 404, headers });
  const { omitted, ...data } = "omitted" in result ? result : { ...result, omitted: false };
  const notice = omitted && translator(localeOf(request.headers))("rights.omitted");
  return Response.json(notice ? { notice, ...data } : data, {
    headers: { ...headers, "Content-Disposition": 'attachment; filename="personal-data.json"' },
  });
}
