// SPDX-License-Identifier: MIT

/**
 * Kit for plugin authors: the RPC client. The in-process harness is in the testing subpath.
 * The manifest schema lives in `@weft/plugin-manifest`. The view blocks live
 * in `@weft/plugin-ui`. The process that runs a plugin is not part of this package.
 */
export const SDK_NAME = "@weft/plugin-sdk" as const;

export {
  isSequenceTriggerFilter,
  type SequenceTriggerFilter,
  type TemporalTrigger,
} from "@weft/plugin-manifest";
export type { RightsHandler, RightsRequest, RightsSubject } from "./client.ts";
export {
  createPluginClient,
  DEFAULT_MAX_RPC_CALLS,
  DEFAULT_RPC_TIMEOUT_MS,
  type ListRecordsOptions,
  MAX_RPC_CALLS,
  MAX_RPC_TIMEOUT_MS,
  type PluginClient,
  type PluginClientOptions,
  type WriteRecordOptions,
} from "./client.ts";
export {
  isDisplayRead,
  PluginRpcError,
  RPC_METHODS,
  type RpcFailure,
  type RpcMethod,
  type RpcRequest,
  type RpcResponse,
  type RpcTransport,
} from "./rpc.ts";
export {
  checkedRequest,
  checkedResponse,
  MAX_LIST_LIMIT,
  MAX_RECORD_VALUE_BYTES,
  MAX_RECORD_VERSION,
  MAX_RPC_BYTES,
  MAX_RPC_DEPTH,
} from "./wire.ts";
