// SPDX-License-Identifier: AGPL-3.0-only
import { metaWebhook } from "@weft/core";
import { instanceCompanyId } from "../../../../lib/company";
import { businessPool } from "../../../../lib/database";
import { fileEdgeError, rejectFileMethod } from "../../../../lib/files";

export {
  rejectFileMethod as DELETE,
  rejectFileMethod as HEAD,
  rejectFileMethod as OPTIONS,
  rejectFileMethod as PATCH,
  rejectFileMethod as PUT,
};
export async function POST(request: Request) {
  const refusal = fileEdgeError(request.headers);
  if (refusal) return refusal;
  try {
    const business = businessPool(),
      company = instanceCompanyId();
    if (business && company && !request.headers.has("next-action"))
      return await metaWebhook(business, company, request);
  } catch {}
  return new Response(null, { status: 503 });
}
export { POST as GET };
