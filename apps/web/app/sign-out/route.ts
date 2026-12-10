// SPDX-License-Identifier: AGPL-3.0-only
// Sign out: a plain form POST, not a server action, so a session that has not
// enrolled a second factor (and may run no server action) can still end itself.
// Only a form from Weft's own pages is accepted. The answer sends the browser to
// the sign-in page with the session cookie cleared.
import { type NextRequest, NextResponse } from "next/server";
import { SIGN_IN_PATH, sameOrigin } from "../../lib/access";
import { authSettings, endSession } from "../../lib/auth";
import { logEvent } from "../../lib/log";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest): Promise<Response> {
  let origin: string;
  try {
    origin = authSettings().baseURL;
  } catch (error) {
    logEvent("sign-out.not-configured", error);
    return new Response(null, { status: 503, headers: { "cache-control": "no-store" } });
  }
  if (!sameOrigin(request.headers, origin)) {
    return new Response(null, { status: 403, headers: { "cache-control": "no-store" } });
  }
  const response = NextResponse.redirect(new URL(SIGN_IN_PATH, origin), 303);
  response.headers.set("cache-control", "no-store");
  if (!request.headers.has("cookie")) return response;
  try {
    for (const cookie of (await endSession(request.headers)).getSetCookie()) {
      response.headers.append("set-cookie", cookie);
    }
  } catch (error) {
    logEvent("sign-out.unavailable", error);
    return new Response(null, { status: 503, headers: { "cache-control": "no-store" } });
  }
  return response;
}
