// SPDX-License-Identifier: AGPL-3.0-only
import { personalAccount, personalProviders } from "@weft/core";
import { sameOrigin } from "../../../../../lib/access";
import { authSettings } from "../../../../../lib/auth";
import { instanceCompanyId } from "../../../../../lib/company";
import { businessPool } from "../../../../../lib/database";
import { requirePerson } from "../../../../../lib/visitor";

/** What the executor itself reported. A sign-in the program ended without a
 * connection reads as "available" (its attempt is gone and nothing is stored). */
const STATES = ["pending", "connected", "available", "expired", "unavailable"];
/** Everything else is "retry": personalAccount's "failed" stands for a timeout, a
 * stopped or unreachable executor or an unreadable reply, and "busy" for a full
 * executor. Neither says the sign-in ended, so the card keeps asking. */
const RETRY = "retry";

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
    // requirePerson refuses a restricted session as well as an anonymous visitor.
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
      undefined,
      undefined,
      request.signal,
    );
    return new Response(JSON.stringify({ state: STATES.includes(state) ? state : RETRY }), {
      headers,
    });
  } catch {
    return new Response(null, { status: 403, headers });
  }
}
