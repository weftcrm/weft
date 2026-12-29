// SPDX-License-Identifier: AGPL-3.0-only
// Narrow entry point for the HTTP processes. Keep plugin hosts and writers
// out of the transport's module graph.
export { holdConnection, onHeldConnection } from "./context.ts";
export { proveCredential } from "./credentials.ts";
export {
  admission,
  createOAuthBackchannel,
  createOAuthResponder,
  digest,
  headers,
  origin,
  protectedResourceMetadata,
  sourceNetwork,
} from "./oauth.ts";
export { checkReturnStartup, createPool } from "./pool.ts";
export { ASSISTANT_ROLE } from "./roles.ts";
export { PAGE_BOUNDS, pageSize, readCursor, signCursor } from "./tools/cursor.ts";
export {
  MCP_TOOL_NAME,
  mcpToolName,
  mcpToolNames,
  pluginMcpToolNames,
} from "./tools/mcp-name.ts";
