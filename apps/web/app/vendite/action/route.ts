// SPDX-License-Identifier: AGPL-3.0-only
import { runVendite } from "../run";

const MAX_BODY = 4096;

/** The RPC boundary. It reads at most 4096 bytes, then returns one code. */
export async function POST(request: Request): Promise<Response> {
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > MAX_BODY)) {
    return Response.json({ code: "invalid" }, { status: 400 });
  }
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > MAX_BODY) return Response.json({ code: "invalid" }, { status: 400 });
  let operation: unknown = "sales.products.list@1";
  if (bytes.byteLength > 0) {
    try {
      const body = JSON.parse(new TextDecoder().decode(bytes)) as { operation?: unknown };
      if (body === null || typeof body !== "object" || Array.isArray(body)) {
        return Response.json({ code: "invalid" }, { status: 400 });
      }
      if ("operation" in body) operation = body.operation;
    } catch {
      return Response.json({ code: "invalid" }, { status: 400 });
    }
  }
  const code = await runVendite(operation);
  return Response.json({ code });
}
