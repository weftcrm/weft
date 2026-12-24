// SPDX-License-Identifier: MIT

/**
 * The call a plugin sends to the core. The core answers once, with the same id.
 * The engineering runner carries these messages across its broker. The SDK
 * supplies the protocol and accepts a transport from the caller.
 */
export const RPC_METHODS = [
  "records.list",
  "records.read",
  "records.series",
  "records.write",
  "connectors.call",
  "connectors.status",
  "consent.declared",
  "consent.history",
  "consent.status",
  "numbers.assign",
  "numbers.read",
  "actions.call",
] as const;
export type RpcMethod = (typeof RPC_METHODS)[number];

/** Closed list for the remainder of a web consent display session. */
export function isDisplayRead(method: RpcMethod): boolean {
  return (
    method === "records.list" ||
    method === "records.read" ||
    method === "records.series" ||
    method === "consent.status" ||
    method === "consent.declared" ||
    method === "consent.history"
  );
}

export interface RpcRequest {
  readonly id: string;
  readonly token: string;
  readonly method: RpcMethod;
  readonly params: Readonly<Record<string, unknown>>;
}

export interface RpcFailure {
  readonly code: string;
  readonly message: string;
}

export type RpcResponse =
  | { readonly id: string; readonly ok: true; readonly result: unknown }
  | { readonly id: string; readonly ok: false; readonly error: RpcFailure };

export interface RpcTransport {
  send(request: RpcRequest, signal?: AbortSignal): Promise<RpcResponse>;
}

export class PluginRpcError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "PluginRpcError";
    this.code = code;
  }
}
