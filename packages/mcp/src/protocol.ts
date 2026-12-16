// SPDX-License-Identifier: AGPL-3.0-only

import type { IncomingHttpHeaders } from "node:http";
import {
  ProtocolErrorCode as Code,
  classifyInboundRequest,
  isJSONRPCNotification,
  isJSONRPCRequest,
  PROTOCOL_VERSION_META_KEY,
  SERVER_INFO_META_KEY,
  specTypeSchemas,
} from "@modelcontextprotocol/server";
import { BadInput, tools } from "./reads.ts";

export const modern = "2026-07-28";
const legacy = ["2025-11-25", "2025-06-18"];
const supported = [modern, ...legacy];
const serverInfo = { name: "weft", version: "1.0.0" };
const capabilities = { tools: {} };
const cache = { ttlMs: 0, cacheScope: "private" };
const writes = new Set([
  "contact.create",
  "contact.note_add",
  "contact.activity_add",
  "contact.task_change",
  "contact.phone_change",
  "contact.status_set",
  "contact.mark_customer",
  "contact.relation_set",
  "contact.custom_set",
  "contact.private_custom_set",
  "contact.file_restore",
  "contact.merge",
  "contact.unmerge",
  "contact.status_bulk",
  "contact.file_remove",
  "person.roles_set",
  "person.sites_set",
  "history.undo",
]);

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
  call: (name: string, args: unknown) => Promise<string>,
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
  if (method === "tools/list" && !params?.cursor)
    return success({ tools, ...(current ? cache : {}) });
  if (method !== "tools/call" && method !== "tools/list")
    return fail(current ? 404 : 200, Code.MethodNotFound, "Method not found");
  const name = params?.name;
  if (typeof name === "string" && method === "tools/call") {
    if (level === "read" && writes.has(name)) return { status: 403, scope: true };
    if (tools.some((t) => t.name === name)) {
      try {
        const text = await call(name, params?.arguments === undefined ? {} : params.arguments);
        return success({ content: [{ type: "text", text }] });
      } catch (error) {
        if (!(error instanceof BadInput)) throw error;
        return success({
          isError: true,
          content: [{ type: "text", text: "Invalid arguments or expired cursor." }],
        });
      }
    }
  }
  return fail(current ? 400 : 200, Code.InvalidParams, "Unknown tool or invalid parameters");
}
