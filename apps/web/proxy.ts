// SPDX-License-Identifier: AGPL-3.0-only
// Runs before every request of the app but Better Auth's routes (Next.js
// proxy, Node.js runtime): pages, route handlers, server actions and the
// build's static files. First, a request that bypassed the edge is refused
// with 403 (lib/edge.ts; 503 while the edge is not configured). The build's
// static files then pass. Everything else gets lib/access.ts: methods other
// than GET, HEAD and POST answer 405 (OPTIONS included, which Next.js would
// otherwise answer itself); an anonymous visitor reaches only the public
// pages, is sent to sign in (303) from any other page, and is refused (403)
// any other post or server action; a restricted session (the person has not
// passed the second factor that applies to them) reaches the enrolment page
// and sign-out, and gets 403 everywhere else, server actions included.
// Better Auth's own routes (/api/auth/...) apply the same rules in
// lib/auth.ts. Requests without cookies pass without asking Better Auth. When
// a session cannot be checked (database down, or sign-in not configured while
// the cookies may hold a session) the request is refused with 503, never let
// through.
//
// An anonymous visitor sent to sign in from the page of one notification (the
// link of an email, S24) keeps that path in a short-lived cookie
// (lib/destination.ts), so sign-in and the second factor end there.
import type { NextRequest } from "next/server";
import { appAccess, SIGN_IN_PATH } from "./lib/access";
import { destinationCookie } from "./lib/destination";
import { edgeRefusal, edgeSecret, readBaseURL, throughEdge } from "./lib/edge";
import { logEvent } from "./lib/log";
import { refusalPage } from "./lib/refusal";
import { salesAcceptanceEnabled } from "./lib/sales-acceptance";
import { readVisitor } from "./lib/visitor";

/** The build's own files and the favicon (S24b), which hold no data and need no session. */
const STATIC =
  /^\/(?:_next\/static\/|_next\/image(?:\/|$)|favicon\.ico$|icon\.svg$|manifest\.webmanifest$|push\.js$)/;

/**
 * The sign-in page as an absolute address, which the runtime requires of a
 * Location header: on the origin of Weft's own address (WEFT_BASE_URL), checked
 * as sign-in checks it (readBaseURL), or on the origin of the request when that
 * address is not set or not valid (sign-in is not configured then).
 */
function signInAddress(request: NextRequest): string {
  const base = readBaseURL(process.env.WEFT_BASE_URL);
  const origin = "origin" in base ? base.origin : request.nextUrl.origin;
  return new URL(SIGN_IN_PATH, origin).toString();
}

export async function proxy(request: NextRequest): Promise<Response | undefined> {
  let secret: string | undefined;
  try {
    secret = edgeSecret();
  } catch (error) {
    logEvent("proxy.edge-unconfigured", error);
    return refusalPage(request.headers, 503);
  }
  if (!throughEdge(request.headers, secret)) return edgeRefusal();
  const path = request.nextUrl.pathname;
  const verb = request.method.toUpperCase();
  if (STATIC.test(path) && (verb === "GET" || verb === "HEAD")) return undefined;
  const serverAction = request.headers.has("next-action");
  // Each handler checks its own inputs and applies separate network limits.
  // Authorization only validates a client. Continuation and consent require a full session.
  if (
    !serverAction &&
    ((verb === "GET" &&
      (path === "/oauth/authorize" || /^\/oauth\/continue\/[\w-]{16}$/.test(path))) ||
      (verb === "POST" && (path === "/oauth/consent" || path === "/oauth/keys")))
  )
    return undefined;
  if (appAccess(request.method, path, serverAction, "anonymous") === 405) {
    return new Response(null, {
      status: 405,
      headers: { allow: "GET, HEAD, POST", "cache-control": "no-store" },
    });
  }
  let visitor: Awaited<ReturnType<typeof readVisitor>>;
  try {
    visitor = await readVisitor(request.headers);
  } catch (error) {
    logEvent("proxy.session-unchecked", error);
    return refusalPage(request.headers, 503);
  }
  if (visitor !== "anonymous" && path === "/settings/acceptance" && !salesAcceptanceEnabled()) {
    return new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
  }
  const access = appAccess(request.method, path, serverAction, visitor);
  if (access === "allow") return undefined;
  if (access === "sign-in") {
    const location = signInAddress(request);
    const response = new Response(null, {
      status: 303,
      headers: { location, "cache-control": "no-store" },
    });
    const keep =
      verb === "GET" ? destinationCookie(path, location.startsWith("https:")) : undefined;
    if (keep !== undefined) response.headers.append("set-cookie", keep);
    return response;
  }
  return refusalPage(request.headers, 403, visitor);
}

export const config = {
  // Better Auth checks the edge itself (lib/auth.ts). The file upload and the
  // download form are excluded too: the proxy copies a request body before
  // this function runs, and those routes check the edge themselves.
  // Signed webhooks also verify the edge before consuming the stream.
  // The addresses for a website call this function themselves for a key that does not open.
  // The standalone consent, signature and document link routes check the edge and their own capability.
  matcher: [
    "/((?!api/auth/|consent$|sign$|document$|api/connectors$|api/connectors/mail$|api/connectors/meta$|api/connectors/sms$|api/connectors/whatsapp$|api/connectors/openwa$|api/site/contact$|api/site/slots$|api/site/book$|plugins/conversations/[^/]+/files$|contacts/[^/]+/files$|vendite/quotes/[^/]+/accept$|files/c/download$|files/s/download$|files/s/preview$).*)",
  ],
};
