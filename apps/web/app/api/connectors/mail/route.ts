// SPDX-License-Identifier: AGPL-3.0-only
import { POST as receive, GET as reject } from "../route";

export { DELETE, HEAD, OPTIONS, PATCH, POST, PUT } from "../route";

// Only the edge error handler sets this marker. The normal proxy strips it.
// The shared handler verifies the edge secret and the live gateway binding.
export async function GET(request: Request) {
  if (request.headers.get("x-weft-mail-overflow") !== "1") return reject(request);
  const response = await receive(request);
  return response.status === 503
    ? response
    : new Response(null, { status: 413, headers: { "cache-control": "no-store" } });
}
