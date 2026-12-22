// SPDX-License-Identifier: AGPL-3.0-only
import { webLineWebhook } from "@weft/core";
import { instanceCompanyId } from "../../../../lib/company";
import { businessPool } from "../../../../lib/database";
import { fileEdgeError } from "../../../../lib/files";

export { DELETE, GET, HEAD, OPTIONS, PATCH, PUT } from "../route";
export async function POST(request: Request) {
  const refusal = fileEdgeError(request.headers);
  if (refusal) return refusal;
  const headers = { "cache-control": "no-store" };
  try {
    const business = businessPool(),
      companyId = instanceCompanyId();
    if (!business || !companyId || request.headers.has("next-action")) throw Error();
    const result = await webLineWebhook({ business, companyId }, request);
    return new Response(null, { status: result, headers });
  } catch {
    /* No query strings, tokens or provider payloads in logs. */
  }
  return new Response(null, { status: 503, headers: { ...headers, "Retry-After": "5" } });
}
