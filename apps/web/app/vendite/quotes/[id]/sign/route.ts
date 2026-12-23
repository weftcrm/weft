// SPDX-License-Identifier: AGPL-3.0-only
// The salesperson hands the device to the customer (S93). The database freezes
// the revision, the signer and the number. This browser's session then ends,
// so the customer screen gives no way back into the CRM.
import { SignatureUnavailableError, startQuoteSignature } from "@weft/core";
import { sameOrigin } from "../../../../../lib/access";
import { authSettings, endSession } from "../../../../../lib/auth";
import { instanceCompanyId } from "../../../../../lib/company";
import { businessPool } from "../../../../../lib/database";
import { logEvent } from "../../../../../lib/log";
import { requirePerson } from "../../../../../lib/visitor";
import { privateHeaders } from "../../../../consent/screen";

export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const denied = (reason?: string) =>
    reason
      ? Response.json({ reason }, { status: 409, headers: privateHeaders })
      : new Response(null, { status: 403, headers: privateHeaders });
  try {
    const base = authSettings().baseURL;
    if (
      !sameOrigin(request.headers, base) ||
      request.headers.get("content-type") !== "application/json" ||
      !/^[1-9][0-9]{0,2}$/.test(request.headers.get("content-length") ?? "")
    )
      return denied();
    const { id } = await context.params;
    const actor = await requirePerson(request.headers);
    const pool = businessPool(),
      company = instanceCompanyId();
    const input = await request.json();
    if (
      !pool ||
      !company ||
      !UUID.test(id) ||
      typeof input !== "object" ||
      input === null ||
      typeof input.signer !== "string" ||
      typeof input.phone !== "string" ||
      (input.locale !== "it" && input.locale !== "en") ||
      typeof input.adult !== "boolean"
    )
      return denied();
    const started = await startQuoteSignature(pool, company, actor, {
      quote: id,
      signer: input.signer,
      phone: input.phone,
      locale: input.locale,
      adultConfirmed: input.adult,
    });
    // The token travels in the fragment only: never in a request line or a log.
    const response = Response.json(
      { url: new URL(`/sign#${started.token}`, base).href },
      { headers: privateHeaders },
    );
    for (const cookie of (await endSession(request.headers)).getSetCookie())
      response.headers.append("Set-Cookie", cookie);
    response.headers.set("Clear-Site-Data", '"cache"');
    return response;
  } catch (error) {
    if (error instanceof SignatureUnavailableError) return denied(error.reason);
    logEvent("quote.signature-failed", error);
    return denied();
  }
}
