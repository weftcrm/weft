// SPDX-License-Identifier: AGPL-3.0-only
import {
  importPrices,
  MAX_PRICE_FILE_BYTES,
  type PriceImportAnswer,
  priceImportGate,
} from "@weft/core";
import type { NextRequest } from "next/server";
import { sameOrigin } from "../../../../lib/access";
import { authSettings } from "../../../../lib/auth";
import { readBoundedBody } from "../../../../lib/bounded-body";
import { instanceCompanyId } from "../../../../lib/company";
import { businessPool } from "../../../../lib/database";
import { logEvent } from "../../../../lib/log";
import { ForbiddenError, refuseRestricted, requirePerson } from "../../../../lib/visitor";

export const dynamic = "force-dynamic";
const PRIVATE = { "cache-control": "no-store", "referrer-policy": "no-referrer" };
/** The file, and room for the digest and the frame of the form. */
const MAX_BODY_BYTES = MAX_PRICE_FILE_BYTES + 8 * 1024;

const reply = (answer: PriceImportAnswer, status = 200) =>
  Response.json(answer, { status, headers: PRIVATE });
const forbidden = () => new Response(null, { status: 403, headers: PRIVATE });

/**
 * Examine a file of prices, or import it with the digest of its exam. The address says nothing: the
 * file travels in the body, and no answer repeats a name or an amount of it.
 */
export async function POST(request: NextRequest): Promise<Response> {
  try {
    await refuseRestricted(request.headers);
    const person = await requirePerson(request.headers);
    if (!sameOrigin(request.headers, authSettings().baseURL)) return forbidden();
    const companyId = instanceCompanyId();
    const pool = businessPool();
    if (companyId === undefined || pool === undefined) return reply({ status: "unavailable" }, 503);
    // Before a byte of the body: the right, then Sales and the tax regime.
    const gate = await priceImportGate(pool, companyId, person);
    if (gate === null) return forbidden();
    if (gate !== "open") return reply({ status: gate });

    const type = request.headers.get("content-type") ?? "";
    if (!type.toLowerCase().startsWith("multipart/form-data"))
      return reply({ status: "file_invalid" }, 400);
    const body = await readBoundedBody(request, MAX_BODY_BYTES);
    if (body === "too_large") return reply({ status: "file_too_large" }, 413);
    const form = await new Response(new Uint8Array(body ?? []), {
      headers: { "content-type": type },
    })
      .formData()
      .catch(() => undefined);
    const file = form?.get("file");
    const digest = form?.get("digest") ?? undefined;
    if (!(file instanceof File) || digest instanceof File)
      return reply({ status: "file_invalid" }, 400);
    const bytes = new Uint8Array(await file.arrayBuffer());
    const answer = await importPrices(pool, companyId, person, bytes, digest);
    return answer ? reply(answer) : forbidden();
  } catch (error) {
    if (error instanceof ForbiddenError) return forbidden();
    logEvent("catalog.failed", error);
    return reply({ status: "unavailable" }, 500);
  }
}
