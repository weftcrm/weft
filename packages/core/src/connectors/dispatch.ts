// SPDX-License-Identifier: AGPL-3.0-only
import { resolve4 } from "node:dns/promises";
import { request } from "node:https";
import { BlockList, isIPv4 } from "node:net";
import type { ManifestConnector } from "@weft/plugin-manifest";
import { connectorTarget, useConnector, type VaultScope } from "./vault.ts";

// Resolve only A records and pin the approved address to this socket. No redirects,
// connection reuse, environment proxy, caller headers or provider response bodies.
const blocked = new BlockList();
for (const [ip, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const)
  blocked.addSubnet(ip, prefix);
export function publicAddress(ip: string) {
  return isIPv4(ip) && !blocked.check(ip);
}

import { sendOnce } from "./effects.ts";

interface Delivery {
  effect: string;
  method: ManifestConnector["methods"][number];
  path: string;
  body?: string;
}

export async function dispatchConnector(scope: VaultScope, reference: string, input: Delivery) {
  try {
    const target = await connectorTarget(scope, reference);
    if (!target) return false;
    const { spec, origin } = target;
    const { method, path, body } = input;
    if (
      spec.responses?.some((r) => r.method === method && r.path === path) ||
      !spec.methods.includes(method) ||
      !spec.paths.includes(path) ||
      (body !== undefined &&
        (typeof body !== "string" ||
          method === "GET" ||
          Buffer.byteLength(body) > 1024 * spec.maxBodyKb))
    )
      return false;
    if (body !== undefined) JSON.parse(body);
    const url = new URL(origin);
    const signal = AbortSignal.timeout(5000);
    const addresses = await Promise.race([
      resolve4(url.hostname),
      new Promise<never>((_, reject) =>
        signal.addEventListener("abort", () => reject(new Error("timeout")), { once: true }),
      ),
    ]);
    const address = addresses[0];
    if (!address || !addresses.every(publicAddress)) return false;
    return (
      (await useConnector(scope, reference, async (live, liveOrigin, token) => {
        if (
          signal.aborted ||
          liveOrigin !== origin ||
          live.id !== spec.id ||
          live.responses?.some((r) => r.method === method && r.path === path) ||
          !live.methods.includes(method) ||
          !live.paths.includes(path) ||
          (body !== undefined && Buffer.byteLength(body) > 1024 * live.maxBodyKb)
        )
          return false;
        return sendOnce(scope, reference, input.effect, () =>
          pinnedRequest(url, address, signal, token, input),
        );
      })) ?? false
    );
  } catch (error) {
    if (error instanceof Error && error.message === "WEFT_VAULT_KEY") throw error;
    return false;
  }
}

export function pinnedRequest(
  url: URL,
  address: string,
  signal: AbortSignal,
  token: string,
  { method, path, body, effect }: Delivery,
) {
  return new Promise<boolean>((resolve) => {
    const req = request(
      {
        hostname: address,
        servername: url.hostname,
        port: url.port || 443,
        path,
        method,
        agent: false,
        signal,
        headers: {
          host: url.host,
          "idempotency-key": effect,
          authorization: "Bearer " + token,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        res.destroy();
        resolve(status >= 200 && status < 300);
      },
    );
    req.on("error", () => resolve(false));
    req.end(body);
  });
}
