// SPDX-License-Identifier: MIT

/**
 * An in-process core for tests. It issues one opaque token and answers calls
 * that present it. It does not apply grants, install a plugin or start a
 * process: those belong to later slices. A plugin test uses the same client
 * the plugin will use against the real core.
 */
import { randomUUID, timingSafeEqual } from "node:crypto";
import type { RpcRequest, RpcResponse, RpcTransport } from "./rpc.ts";

export interface TestHarness {
  readonly token: string;
  readonly transport: RpcTransport;
  readonly calls: readonly RpcRequest[];
}

function sameToken(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function createTestHarness(options?: {
  handle?(request: RpcRequest): unknown | Promise<unknown>;
}): TestHarness {
  const token = randomUUID();
  const calls: RpcRequest[] = [];
  const handle = options?.handle ?? (() => ({}));
  const transport: RpcTransport = {
    async send(request) {
      calls.push(request);
      if (!sameToken(request.token, token)) {
        const denied: RpcResponse = {
          id: request.id,
          ok: false,
          error: {
            code: "unauthorized",
            message: "The context token was not issued for this call.",
          },
        };
        return denied;
      }
      try {
        return { id: request.id, ok: true, result: await handle(request) };
      } catch {
        return {
          id: request.id,
          ok: false,
          error: { code: "failed", message: "The test harness rejected the call." },
        };
      }
    },
  };
  return { token, transport, calls };
}
