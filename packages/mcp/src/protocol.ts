// SPDX-License-Identifier: AGPL-3.0-only

import type { IncomingHttpHeaders } from "node:http";
import {
  CLIENT_CAPABILITIES_META_KEY,
  ProtocolErrorCode as Code,
  classifyInboundRequest,
  isJSONRPCNotification,
  isJSONRPCRequest,
  PROTOCOL_VERSION_META_KEY,
  SERVER_INFO_META_KEY,
  specTypeSchemas,
} from "@modelcontextprotocol/server";
import { mcpToolName, mcpToolNames, pluginMcpToolNames } from "@weft/core/mcp";
import {
  isPluginMcpTool,
  PLUGIN_MCP_TOOL_KEYS,
  type pluginMcpTools,
  type WriteBinding,
} from "@weft/core/plugin-mcp-tools";
import { operations } from "./operations.ts";
import { BadInput, notice, tools } from "./reads.ts";
import { type Prompt, Refused } from "./writes.ts";

export const modern = "2026-07-28";
const legacy = ["2025-11-25", "2025-06-18"];
const supported = [modern, ...legacy];
const serverInfo = { name: "weft", version: "1.0.0" };
const capabilities = { tools: {} };
const cache = { ttlMs: 0, cacheScope: "private" };
const reads = [
  ...tools,
  ...operations.filter((o) => o.tool.annotations.readOnlyHint).map((o) => o.tool),
];
const writes = operations.filter((o) => !o.tool.annotations.readOnlyHint).map((o) => o.tool);
// Clients see `quote_create`. Dispatch, permissions and the database keep `quote.create`.
const exposed = mcpToolNames([...reads, ...writes].map((t) => t.name));
// The server does not start when a plugin tool would take a core tool name.
pluginMcpToolNames(exposed.values(), PLUGIN_MCP_TOOL_KEYS);
const expose = <T extends { name: string }>(tool: T) => ({ ...tool, name: mcpToolName(tool.name) });

const salesTool = (name: string) => /^(catalog|deal|quote|order)\./.test(name);

function supportsUrl(capabilities: unknown) {
  if (!capabilities || typeof capabilities !== "object" || !("elicitation" in capabilities))
    return false;
  const { elicitation } = capabilities;
  if (!elicitation || typeof elicitation !== "object" || !("url" in elicitation)) return false;
  return (
    elicitation.url !== null &&
    typeof elicitation.url === "object" &&
    !Array.isArray(elicitation.url)
  );
}

function decodeName(value: string | undefined) {
  if (!value?.startsWith("=?base64?") || !value.endsWith("?=")) return value;
  const encoded = value.slice(9, -2);
  const bytes = Buffer.from(encoded, "base64");
  return bytes.toString("base64") === encoded ? bytes.toString() : undefined;
}

export type Reply = { status: number; body?: unknown; scope?: true };
export async function dispatch(
  headers: IncomingHttpHeaders,
  body: unknown,
  level: "read" | "write",
  call: (
    name: string,
    args: unknown,
    state: unknown,
    binding?: WriteBinding,
  ) => Promise<string | Prompt>,
  salesAccess: (
    includeWrites: boolean,
    listing: boolean,
  ) => Promise<"off" | "read" | "write"> = async () => "off",
  pluginTools: () => ReturnType<ReturnType<typeof pluginMcpTools>> = async () => [],
): Promise<Reply> {
  const request = isJSONRPCRequest(body);
  const oversizedId =
    request && typeof body.id === "string" && Buffer.byteLength(JSON.stringify(body.id)) > 512;
  const id = request && !oversizedId ? body.id : undefined;
  const fail = (status: number, code: number, message: string, data?: unknown) => ({
    status,
    body: { jsonrpc: "2.0", id, error: { code, message, data } },
  });
  const mismatch = () => fail(400, -32020, "Header mismatch");
  if ((!request && !isJSONRPCNotification(body)) || oversizedId)
    return fail(400, Code.InvalidRequest, "Invalid request");
  const { method, params } = body;
  const version = headers["mcp-protocol-version"];
  const current = version === modern;
  const advertised = params?._meta?.[PROTOCOL_VERSION_META_KEY];
  const methodHeader = headers["mcp-method"];
  const nameHeader = headers["mcp-name"];
  if (Array.isArray(version) || Array.isArray(methodHeader) || Array.isArray(nameHeader))
    return mismatch();
  if (
    (advertised !== undefined && version !== advertised) ||
    (methodHeader !== undefined && methodHeader !== method)
  )
    return mismatch();
  if (version && !supported.includes(version))
    return fail(400, Code.UnsupportedProtocolVersion, "Unsupported protocol version", {
      supported,
      requested: version,
    });
  if (!current && request && method === "initialize") {
    const init = specTypeSchemas.InitializeRequest["~standard"].validate(body);
    if (init.issues) return fail(400, Code.InvalidParams, "Invalid initialization");
    const wanted = init.value.params.protocolVersion;
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: legacy.includes(wanted) ? wanted : legacy[0],
          capabilities,
          serverInfo,
        },
      },
    };
  }
  if (!version || (!current && advertised !== undefined)) return mismatch();
  if (
    nameHeader !== undefined &&
    method === "tools/call" &&
    decodeName(nameHeader) !== params?.name
  )
    return mismatch();
  if (current) {
    if (methodHeader !== method || advertised !== version) return mismatch();
    if (
      method === "tools/call" &&
      (typeof params?.name !== "string" || decodeName(nameHeader) !== params.name)
    )
      return mismatch();
    const route = classifyInboundRequest({
      httpMethod: "POST",
      body,
      protocolVersionHeader: version,
      mcpMethodHeader: methodHeader,
      ...(nameHeader ? { mcpNameHeader: nameHeader } : {}),
    });
    if (route.kind === "reject")
      return fail(route.httpStatus, route.code, "Invalid protocol envelope");
    if (route.kind !== "modern") return fail(400, Code.InvalidRequest, "Invalid request");
  }
  if (!request) return { status: 202 };
  const success = (result: object) => ({
    status: 200,
    body: {
      jsonrpc: "2.0",
      id,
      result: current
        ? { resultType: "complete", _meta: { [SERVER_INFO_META_KEY]: serverInfo }, ...result }
        : result,
    },
  });
  if (current && method === "server/discover")
    return success({ supportedVersions: supported, capabilities, ...cache });
  if (method === "ping") return success({});
  const requested = params?.name;
  const name = typeof requested === "string" ? exposed.get(requested) : undefined;
  const listing = method === "tools/list" && !params?.cursor;
  const callingSales = method === "tools/call" && typeof name === "string" && salesTool(name);
  const sales =
    listing || callingSales
      ? await salesAccess(
          listing ? level === "write" : writes.some((t) => t.name === name),
          listing,
        )
      : "off";
  const available = (tool: { name: string; annotations: { readOnlyHint: boolean } }) =>
    !salesTool(tool.name) ||
    sales === "write" ||
    (sales === "read" && tool.annotations.readOnlyHint);
  // A core tool always wins. A plugin tool with a core name is dropped and logged.
  const plugins = (
    listing ||
    (method === "tools/call" &&
      name === undefined &&
      typeof requested === "string" &&
      isPluginMcpTool(requested))
      ? await pluginTools()
      : []
  ).filter(({ tool }) => {
    if (!exposed.has(tool.name)) return true;
    console.error(`Plugin tool ${tool.name} dropped: the name belongs to a core tool`);
    return false;
  });
  if (listing)
    return success({
      tools: [
        ...(level === "write" ? [...reads, ...writes] : reads).filter(available).map(expose),
        ...plugins
          .filter(({ tool }) => level === "write" || tool.annotations.readOnlyHint)
          .map(({ tool }) => tool),
      ],
      ...(current ? cache : {}),
    });
  if (method !== "tools/call" && method !== "tools/list")
    return fail(current ? 404 : 200, Code.MethodNotFound, "Method not found");
  if (typeof requested === "string" && method === "tools/call") {
    const plugin = plugins.find(({ tool }) => tool.name === requested);
    const binding = plugin && "binding" in plugin ? plugin.binding : undefined;
    const write = !!binding || writes.some((t) => t.name === name && available(t));
    if (level === "read" && write) return { status: 403, scope: true };
    if (write || plugin || reads.some((t) => t.name === name && available(t))) {
      const content = (data: object) => [
        { type: "text", text: JSON.stringify({ notice, ...data }) },
      ];
      try {
        const state = params?.requestState;
        if (
          (state !== undefined && (!current || !write)) ||
          (params?.inputResponses !== undefined && state === undefined)
        )
          throw new BadInput();
        if (plugin && !binding) {
          const result = await plugin.call(params?.arguments === undefined ? {} : params.arguments);
          if (result.error === "invalid_arguments") throw new BadInput();
          if (result.error)
            return success({ isError: true, content: content({ error: result.error }) });
          return success({ content: content(result.output) });
        }
        if (name === undefined && !binding) throw new BadInput();
        const answer = await call(
          name ?? requested,
          params?.arguments === undefined ? {} : params.arguments,
          state,
          ...(binding ? ([binding] as const) : ([] as const)),
        );
        if (typeof answer === "string")
          return success({ content: [{ type: "text", text: answer }] });
        const { confirmation, url, requestState } = answer;
        const prompt = {
          mode: "url",
          elicitationId: confirmation,
          url,
          message: "Review this request in Weft. " + notice,
        };
        if (current && supportsUrl(params?._meta?.[CLIENT_CAPABILITIES_META_KEY]))
          return success({
            resultType: "input_required",
            inputRequests: { review: { method: "elicitation/create", params: prompt } },
            requestState,
          });
        if (version === "2025-11-25")
          return fail(200, -32042, "Confirmation required", { elicitations: [prompt] });
        return success({
          content: content({ status: "confirmation_required", confirmation, url }),
        });
      } catch (error) {
        if (error instanceof Refused) {
          if (error.message === "slow_down") return fail(429, -32000, "slow_down");
          return success({ isError: true, content: content({ error: error.message }) });
        }
        if (!(error instanceof BadInput)) throw error;
        return success({
          isError: true,
          content: content({ error: "Invalid arguments or expired cursor." }),
        });
      }
    }
  }
  return fail(current ? 400 : 200, Code.InvalidParams, "Unknown tool or invalid parameters");
}
