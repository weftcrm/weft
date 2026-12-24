// SPDX-License-Identifier: AGPL-3.0-only
import { documentsStillOpen } from "@weft/core";
import { parseBoundedJson } from "@weft/plugin-manifest";
import { sameOrigin } from "../../../../lib/access";
import { authSettings } from "../../../../lib/auth";
import { instanceCompanyId } from "../../../../lib/company";
import { businessPool } from "../../../../lib/database";
import { requirePerson } from "../../../../lib/visitor";
import { readBoundedText } from "../../../plugins/read-body";

const answer = (open: boolean, status: number) =>
  Response.json({ open }, { status, headers: { "Cache-Control": "private, no-store" } });

const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/** Whether an open page may keep what it shows, for the person who opened it. Anything but a
 * yes is a no. */
export async function POST(request: Request) {
  try {
    if (!sameOrigin(request.headers, authSettings().baseURL)) return answer(false, 403);
    const actor = await requirePerson(request.headers);
    const pool = businessPool(),
      companyId = instanceCompanyId();
    const raw = await readBoundedText(request, 65536);
    const parsed = raw && parseBoundedJson(raw);
    if (!pool || !companyId || !parsed || !("value" in parsed)) return answer(false, 400);
    const { quote, person, lines, originals, writes } = parsed.value as Record<string, unknown>;
    if (!strings(lines) || !strings(originals)) return answer(false, 400);
    const held = { lines, originals, writes: writes === true };
    const open =
      person === actor.id &&
      (await documentsStillOpen({ pool, companyId, actor }, String(quote), held));
    return answer(open, open ? 200 : 403);
  } catch {
    return answer(false, 403);
  }
}
