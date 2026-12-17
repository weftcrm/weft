// SPDX-License-Identifier: MIT

/**
 * Each call carries the explicitly supplied context token. Only the core
 * decides whether the token and the actor's current grants allow the call.
 */
import { randomUUID } from "node:crypto";
import { PluginRpcError, type RpcMethod, type RpcResponse, type RpcTransport } from "./rpc.ts";
import { checkedRequest, checkedResponse, requireToken } from "./wire.ts";

export const DEFAULT_RPC_TIMEOUT_MS = 5_000;
export const MAX_RPC_TIMEOUT_MS = 30_000;

export interface PluginClient {
  listRecords(): Promise<unknown>;
  readRecord(resource: string, recordId: string, fields: readonly string[]): Promise<unknown>;
  writeRecord(
    resource: string,
    op: "create" | "update",
    fields: Readonly<Record<string, unknown>>,
    recordId?: string,
  ): Promise<unknown>;
  callAction(ref: string, input: Readonly<Record<string, unknown>>): Promise<unknown>;
}

export function createPluginClient(
  transport: RpcTransport,
  token: string,
  options?: { readonly timeoutMs?: number },
): PluginClient {
  requireToken(token);
  const timeoutMs = options?.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_RPC_TIMEOUT_MS) {
    throw new PluginRpcError("timeout", "Invalid RPC timeout.");
  }

  async function send(
    method: RpcMethod,
    params: Readonly<Record<string, unknown>>,
  ): Promise<unknown> {
    const id = randomUUID();
    const request = checkedRequest({ id, token, method, params });
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new PluginRpcError("timeout", "The RPC call timed out."));
        abort.abort();
      }, timeoutMs);
    });
    let raw: RpcResponse;
    try {
      raw = await Promise.race([
        timeout,
        Promise.resolve()
          .then(() => transport.send(request, abort.signal))
          .catch(() => {
            throw new PluginRpcError("transport", "The RPC transport failed.");
          }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    const response = checkedResponse(raw, id);
    if (!response.ok) throw new PluginRpcError(response.error.code, response.error.message);
    return response.result;
  }

  return {
    listRecords() {
      return send("records.list", {});
    },
    readRecord(resource, recordId, fields) {
      return send("records.read", { resource, recordId, fields });
    },
    writeRecord(resource, op, fields, recordId) {
      return send("records.write", {
        resource,
        op,
        fields,
        ...(recordId === undefined ? {} : { recordId }),
      });
    },
    callAction(ref, input) {
      return send("actions.call", { ref, input });
    },
  };
}
