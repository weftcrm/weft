// SPDX-License-Identifier: AGPL-3.0-only
// The door of a page that anyone can open with a secret in the fragment of its address. The secret
// comes in the body of a POST from Weft's own page, never in an address. The limits are for each
// network and for all together, by the second: many wrong tries never close the link of another.
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { admission, sourceNetwork } from "@weft/core/mcp";
import { sameOrigin } from "./access";
import { edgeSecret, readBaseURL, throughEdge } from "./edge";

/** Gives what ends the request, or the status of its refusal. */
export function capabilityDoor(name: string, networkRate: number) {
  const enter = admission(
    new Map([[name, { rate: 48, active: 16, networkRate, networkActive: 4 }]]),
  );
  return (request: Request): (() => void) | 404 | 429 => {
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
      return 404;
    const ip = request.headers.get(secret ? "x-weft-client-ip" : "x-weft-peer");
    if (!ip || !isIP(ip) || ip.includes("%")) return 404;
    return enter(name, createHash("sha256").update(sourceNetwork(ip)).digest("hex")) ?? 429;
  };
}
