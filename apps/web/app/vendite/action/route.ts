// SPDX-License-Identifier: AGPL-3.0-only
import { isJson } from "../../plugins/read-body";
import { runVendite } from "../run";

const MAX_BODY = 4096;
export const dynamic = "force-dynamic";
const cacheHeaders = { "Cache-Control": "private, no-store" };

function statusFor(code: string): number {
  if (code === "vendite_not_ready" || code === "listed") return 200;
  if (code === "invalid" || code === "unsupported_platform" || code === "invalid_artefact") {
    return 400;
  }
  return 403;
}

function answer(code: string, status = statusFor(code)): Response {
  return Response.json({ code }, { status, headers: cacheHeaders });
}

/** The RPC boundary. It reads at most 4096 bytes, then returns one code. */
export async function POST(request: Request): Promise<Response> {
  if (!isJson(request)) return answer("invalid", 415);
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > MAX_BODY)) {
    return answer("invalid", 400);
  }
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > MAX_BODY) return answer("invalid", 400);
  let operation: unknown = "sales.products.list@1";
  if (bytes.byteLength > 0) {
    try {
      const body = JSON.parse(new TextDecoder().decode(bytes)) as { operation?: unknown };
      if (body === null || typeof body !== "object" || Array.isArray(body)) {
        return answer("invalid", 400);
      }
      if ("operation" in body) operation = body.operation;
    } catch {
      return answer("invalid", 400);
    }
  }
  return answer(await runVendite(operation));
}
