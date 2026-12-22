// SPDX-License-Identifier: AGPL-3.0-only
import { contactRelationCursor, personRights } from "@weft/core";
import { historyContext } from "../../../lib/history";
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
  return Response.json(result, {
    headers: { ...headers, "Content-Disposition": 'attachment; filename="personal-data.json"' },
  });
}
