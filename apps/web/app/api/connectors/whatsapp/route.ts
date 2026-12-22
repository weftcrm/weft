// SPDX-License-Identifier: AGPL-3.0-only
import { whatsappWebhook } from "@weft/core";
import { instanceCompanyId } from "../../../../lib/company";
import { businessPool } from "../../../../lib/database";
import { fileEdgeError } from "../../../../lib/files";

export { DELETE, HEAD, OPTIONS, PATCH, PUT } from "../route";
export async function POST(request: Request) {
  const refusal = fileEdgeError(request.headers);
  if (refusal) return refusal;
  const headers = { "cache-control": "no-store" };
  try {
    const business = businessPool(),
      companyId = instanceCompanyId();
    if (!business || !companyId || request.headers.has("next-action")) throw Error();
    const result = await whatsappWebhook({ business, companyId }, request);
    if (result !== 503)
      return new Response(typeof result === "string" ? result : null, {
        status: typeof result === "number" ? result : 200,
        headers,
      });
  } catch {
    /* No query strings, tokens or provider payloads in logs. */
  }
  return new Response(null, { status: 503, headers: { ...headers, "Retry-After": "5" } });
}
export { POST as GET };
