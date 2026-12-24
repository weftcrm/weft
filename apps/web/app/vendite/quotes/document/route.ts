// SPDX-License-Identifier: AGPL-3.0-only
import { documentStillReadable } from "@weft/core";
import { parseBoundedJson } from "@weft/plugin-manifest";
import { sameOrigin } from "../../../../lib/access";
import { authSettings } from "../../../../lib/auth";
import { instanceCompanyId } from "../../../../lib/company";
import { businessPool } from "../../../../lib/database";
import { requirePerson } from "../../../../lib/visitor";
import { readBoundedText } from "../../../plugins/read-body";

const answer = (open: boolean, status: number) =>
  Response.json({ open }, { status, headers: { "Cache-Control": "private, no-store" } });

/** Whether an open page may keep the document it shows. Anything but a yes is a no. */
export async function POST(request: Request) {
  try {
    if (!sameOrigin(request.headers, authSettings().baseURL)) return answer(false, 403);
    const actor = await requirePerson(request.headers);
    const pool = businessPool(),
      companyId = instanceCompanyId();
    const raw = await readBoundedText(request, 1024);
    const parsed = raw && parseBoundedJson(raw);
    if (!pool || !companyId || !parsed || !("value" in parsed)) return answer(false, 400);
    const { quote, id } = parsed.value as { quote?: unknown; id?: unknown };
    const open = await documentStillReadable({ pool, companyId, actor }, String(quote), String(id));
    return answer(open, open ? 200 : 403);
  } catch {
    return answer(false, 403);
  }
}
