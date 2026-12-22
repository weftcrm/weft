// SPDX-License-Identifier: AGPL-3.0-only
import { whatsappManage } from "@weft/core";
import { instanceCompanyId } from "../../../../lib/company";
import { businessPool } from "../../../../lib/database";
import { ForbiddenError, requirePerson } from "../../../../lib/visitor";

export async function GET(request: Request) {
  let actor: Awaited<ReturnType<typeof requirePerson>>;
  try {
    actor = await requirePerson(request.headers);
  } catch (error) {
    return new Response(null, {
      status: error instanceof ForbiddenError ? 403 : 503,
      headers: { "cache-control": "no-store" },
    });
  }
  const business = businessPool(),
    companyId = instanceCompanyId();
  if (!business || !companyId) return new Response(null, { status: 404 });
  const scope = { business, companyId, actor };
  let row = await whatsappManage(scope, "export");
  if (typeof row !== "string") return new Response(null, { status: 404 });
  let after = "";
  return new Response(
    new ReadableStream({
      async pull(controller) {
        if (after) row = await whatsappManage(scope, "export", { after });
        if (typeof row !== "string") return controller.close();
        after = row.slice(0, 64);
        controller.enqueue(
          Buffer.concat([Buffer.from(row.slice(65), "base64"), Buffer.from("\n")]),
        );
        row = null;
      },
    }),
    {
      headers: {
        "Cache-Control": "private, no-store",
        "Content-Type": "application/x-ndjson",
        "Content-Disposition": 'attachment; filename="events.ndjson"',
        "X-Content-Type-Options": "nosniff",
      },
    },
  );
}
