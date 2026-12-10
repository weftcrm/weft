// SPDX-License-Identifier: AGPL-3.0-only
// Better Auth's routes. The proxy does not run here (proxy.ts), so every method
// first checks the edge itself (authIngress), before Better Auth does any work:
// 403 for a request that bypassed it, 503 while it is not configured. Every
// route and method is then closed unless lib/access.ts lists it; see
// lib/auth.ts. OPTIONS is never listed: without this export, Next.js would
// answer it itself, with 204, outside those rules. HEAD is answered by GET.
import { authIngress, authRefusal, handleAuthRequest } from "../../../../lib/auth";
import { logEvent } from "../../../../lib/log";

export const dynamic = "force-dynamic";

function unavailable(error: unknown): Response {
  logEvent("sign-in-routes.unavailable", error);
  return Response.json(
    { code: "UNAVAILABLE" },
    { status: 503, headers: { "cache-control": "no-store" } },
  );
}

async function handle(request: Request): Promise<Response> {
  let answer: Response;
  try {
    answer = await handleAuthRequest(request);
  } catch (error) {
    return unavailable(error);
  }
  // Better Auth answers an error of its own, such as a store that stops
  // answering in the middle of a sign-in, with 500: unavailable, as a thrown one.
  if (answer.status >= 500) return unavailable({ status: answer.status });
  return answer;
}

export function OPTIONS(request: Request): Response {
  try {
    return authIngress(request) ?? authRefusal(404);
  } catch (error) {
    return unavailable(error);
  }
}

export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const PATCH = handle;
export const DELETE = handle;
