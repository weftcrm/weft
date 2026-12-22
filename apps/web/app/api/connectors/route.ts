// SPDX-License-Identifier: AGPL-3.0-only
import { receiveInbound } from "@weft/core";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool } from "../../../lib/database";
import { fileEdgeError, rejectFileMethod } from "../../../lib/files";
import { logEvent } from "../../../lib/log";

export {
  rejectFileMethod as DELETE,
  rejectFileMethod as GET,
  rejectFileMethod as HEAD,
  rejectFileMethod as OPTIONS,
  rejectFileMethod as PATCH,
  rejectFileMethod as PUT,
};
export async function POST(request: Request) {
  const refusal = fileEdgeError(request.headers);
  if (refusal) return refusal;
  let status = 403;
  try {
    const business = businessPool(),
      companyId = instanceCompanyId();
    if (!business || !companyId) throw new Error("unavailable");
    if (!request.headers.has("next-action")) {
      const result = await receiveInbound({ business, companyId }, request);
      status = result === true ? 202 : result === false ? 403 : result;
    }
  } catch (error) {
    logEvent("connectors.unavailable", error);
    status = 503;
  }
  return new Response(null, {
    status,
    headers: { "cache-control": "no-store", ...(status === 503 ? { "Retry-After": "5" } : {}) },
  });
}
