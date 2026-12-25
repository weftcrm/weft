// SPDX-License-Identifier: AGPL-3.0-only
// A visitor books a free hour from a website. Its server sends the request with the key of the site.
// Every other request gets the answer of an address that does not exist, as in ../contact.
import { bookSiteVisit } from "@weft/core";
import type { NextRequest } from "next/server";
import { instanceCompanyId } from "../../../../lib/company";
import { businessPool } from "../../../../lib/database";
import { fileEdgeError } from "../../../../lib/files";
import { logEvent } from "../../../../lib/log";
import { proxy } from "../../../../proxy";

async function answer(request: NextRequest): Promise<Response> {
  const refusal = fileEdgeError(request.headers);
  if (refusal) return refusal;
  const pool = businessPool();
  const companyId = instanceCompanyId();
  if (request.method === "POST" && pool && companyId) {
    try {
      const reply = await bookSiteVisit(pool, companyId, request);
      if (reply) return reply;
    } catch (error) {
      logEvent("site-booking.failed", error);
      return Response.json(
        { error: "unavailable" },
        { status: 503, headers: { "cache-control": "no-store", "retry-after": "60" } },
      );
    }
  }
  return (await proxy(request)) ?? new Response(null, { status: 404 });
}

export {
  answer as DELETE,
  answer as GET,
  answer as HEAD,
  answer as OPTIONS,
  answer as PATCH,
  answer as POST,
  answer as PUT,
};
