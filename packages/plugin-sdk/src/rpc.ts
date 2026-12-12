// SPDX-License-Identifier: MIT

/**
 * The call a plugin sends to the core. The core answers once, with the same id.
 * The runner that carries this over a socket is a later slice. This package
 * only speaks the messages.
 */
export const RPC_METHODS = ["records.read", "records.write", "actions.call"] as const;
export type RpcMethod = (typeof RPC_METHODS)[number];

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
