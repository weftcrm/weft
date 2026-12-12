// SPDX-License-Identifier: MIT

/**
 * Kit for plugin authors: the RPC client and an in-process test harness.
 * The manifest schema lives in `@weft/plugin-manifest`. The view blocks live
 * in `@weft/plugin-ui`. The process that runs a plugin is not part of this package.
 */
export const SDK_NAME = "@weft/plugin-sdk" as const;

export {
  createPluginClient,
  DEFAULT_RPC_TIMEOUT_MS,
  MAX_RPC_TIMEOUT_MS,
  type PluginClient,
} from "./client.ts";
export { createTestHarness, type TestHarness } from "./harness.ts";
export {
  PluginRpcError,
  RPC_METHODS,
  type RpcFailure,
  type RpcMethod,
  type RpcRequest,
  type RpcResponse,
  type RpcTransport,
} from "./rpc.ts";
export { MAX_RPC_BYTES, MAX_RPC_DEPTH } from "./wire.ts";
