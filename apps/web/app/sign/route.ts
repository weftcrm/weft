// SPDX-License-Identifier: AGPL-3.0-only
// The customer screen of a quote signature. It holds only the capability in the
// fragment: no CRM session, no cookie and no other route is reachable from it.
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import {
  closeSignature,
  confirmSignature,
  openSignature,
  sendSignatureCode,
  signatureDocument,
} from "@weft/core";
import { admission, sourceNetwork } from "@weft/core/mcp";
import { sameOrigin } from "../../lib/access";
import { instanceCompanyId } from "../../lib/company";
import { businessPool } from "../../lib/database";
import { edgeSecret, readBaseURL, throughEdge } from "../../lib/edge";
import { logEvent } from "../../lib/log";
import { privateHeaders } from "../consent/screen";
import { screen } from "./screen";

export const dynamic = "force-dynamic";
const enter = admission(
  new Map([["sign", { rate: 48, active: 16, networkRate: 20, networkActive: 4 }]]),
);
const OPS = new Set(["open", "send", "confirm", "close"]);

function unavailable(status = 404) {
  return new Response(null, { status, headers: privateHeaders });
}

export async function GET(request: Request) {
  if (
    !throughEdge(request.headers, edgeSecret()) ||
    request.headers.has("next-action") ||
    new URL(request.url).search !== ""
  )
    return unavailable();
  return screen();
}

export async function POST(request: Request) {
  const secret = edgeSecret();
  const base = readBaseURL(process.env.WEFT_BASE_URL);
  if (
    !throughEdge(request.headers, secret) ||
    !("origin" in base) ||
    !sameOrigin(request.headers, base.origin) ||
    request.headers.has("next-action") ||
    request.headers.get("content-type") !== "application/json" ||
    !/^[1-9][0-9]{0,2}$/.test(request.headers.get("content-length") ?? "")
  )
    return unavailable();
  const ip = request.headers.get(secret ? "x-weft-client-ip" : "x-weft-peer");
  if (!ip || !isIP(ip) || ip.includes("%")) return unavailable();
  const release = enter("sign", createHash("sha256").update(sourceNetwork(ip)).digest("hex"));
  if (!release) return unavailable(429);
  try {
    const { token, op, code } = await request.json();
    const pool = businessPool(),
      company = instanceCompanyId();
    if (
      !pool ||
      !company ||
      typeof token !== "string" ||
      typeof op !== "string" ||
      !OPS.has(op) ||
      (op === "confirm" ? typeof code !== "string" || code.length > 12 : code !== undefined)
    )
      return unavailable();
    const reply = (body: unknown) => Response.json(body, { headers: privateHeaders });
    if (op === "open") {
      const view = await openSignature(pool, company, token);
      if (!view) return unavailable();
      if (view.state === "open")
        return reply({ ...view, document: await signatureDocument(view.document, view.locale) });
      // The order stays with the salesperson: the customer screen only learns it is signed.
      return reply({ state: view.state, locale: view.locale });
    }
    if (op === "send") return reply(await sendSignatureCode(pool, company, token));
    if (op === "confirm") {
      const result = await confirmSignature(pool, company, token, code);
      return reply(result.ok ? { ok: true } : result);
    }
    await closeSignature(pool, company, token);
    return reply({ ok: true });
  } catch (error) {
    // Never log the body: it holds the capability and may hold the code.
    logEvent("sign.failed", error);
    return unavailable();
  } finally {
    release();
  }
}

export {
  unavailableMethod as DELETE,
  unavailableMethod as PUT,
  unavailableMethod as OPTIONS,
  unavailableMethod as PATCH,
};

function unavailableMethod() {
  return unavailable(405);
}
