// SPDX-License-Identifier: AGPL-3.0-only
import { personalAccount, personalProviders } from "@weft/core";
import { sameOrigin } from "../../../../../lib/access";
import { authSettings } from "../../../../../lib/auth";
import { instanceCompanyId } from "../../../../../lib/company";
import { businessPool } from "../../../../../lib/database";
import { refuseRestricted, requirePerson } from "../../../../../lib/visitor";

/** States the sign-in card polls for. Anything else reads as failed. */
const STATES = ["pending", "connected", "available", "expired", "unavailable", "busy"];

/** The signed-in person's own connection only: the account lookup is bound to the
 * session, and the body names a provider and nothing else. No code, attempt or
 * address crosses this route in either direction. */
export async function POST(request: Request) {
  const headers = {
    "cache-control": "private, no-store",
    "content-type": "application/json",
    "x-content-type-options": "nosniff",
  };
  try {
    if (
      !sameOrigin(request.headers, authSettings().baseURL) ||
      request.headers.get("content-type") !== "application/json" ||
      Number(request.headers.get("content-length") ?? Infinity) > 256
    )
      throw Error();
    await refuseRestricted(request.headers);
    const actor = await requirePerson(request.headers);
    const business = businessPool();
    const companyId = instanceCompanyId();
    const body = await request.json();
    if (
      !body ||
      typeof body !== "object" ||
      Object.keys(body).some((key) => key !== "provider") ||
      !personalProviders.includes(body.provider) ||
      !business ||
      !companyId
    )
      throw Error();
    const { state } = await personalAccount(
      { actor, business, companyId },
      body.provider,
      "status",
    );
    return new Response(JSON.stringify({ state: STATES.includes(state) ? state : "failed" }), {
      headers,
    });
  } catch {
    return new Response(null, { status: 403, headers });
  }
}
