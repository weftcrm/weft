// SPDX-License-Identifier: MIT

/**
 * RPC client for a plugin process. Every call carries the context token the
 * core issued. The token is opaque: this client does not read it, and it does
 * not check grants. The core does that on receipt.
 *
 * A reference to a core action must be `<id>@<version>`, the form from S03.
 */
import { randomUUID } from "node:crypto";
import { isFieldPath, parseActionRef } from "@weft/plugin-manifest";
import { PluginRpcError, type RpcMethod, type RpcRequest, type RpcTransport } from "./rpc.ts";

const TOKEN = /^[^\s]{1,200}$/;

export interface PluginClient {
  readRecord(resource: string, recordId: string, fields: readonly string[]): Promise<unknown>;
  writeRecord(
    resource: string,
    op: "create" | "update",
    fields: Readonly<Record<string, unknown>>,
    recordId?: string,
  ): Promise<unknown>;
  callAction(ref: string, input: Readonly<Record<string, unknown>>): Promise<unknown>;
}

function requireFields(fields: readonly string[]): void {
  for (const field of fields) {
    if (!isFieldPath(field)) {
      throw new PluginRpcError("fields", 'Name each field. "*" is not a field.');
    }
  }
}

function plainInput(input: Readonly<Record<string, unknown>>): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new PluginRpcError("input", "The action input must be an object.");
  }
  return { ...input };
}

export function createPluginClient(transport: RpcTransport, token: string): PluginClient {
  // The pattern would coerce a missing value to the text "undefined" and let it through.
  if (typeof token !== "string" || !TOKEN.test(token)) {
    throw new PluginRpcError("token", "The context token is missing.");
  }

  async function send(
    method: RpcMethod,
    params: Readonly<Record<string, unknown>>,
  ): Promise<unknown> {
    const request: RpcRequest = { id: randomUUID(), token, method, params };
    const response = await transport.send(request);
    if (response.id !== request.id) {
      throw new PluginRpcError("protocol", "The reply did not match the call.");
    }
    if (!response.ok) throw new PluginRpcError(response.error.code, response.error.message);
    return response.result;
  }

  return {
    async readRecord(resource, recordId, fields) {
      requireFields(fields);
      return send("records.read", { resource, recordId, fields: [...fields] });
    },
    async writeRecord(resource, op, fields, recordId) {
      requireFields(Object.keys(fields));
      const params: Record<string, unknown> = { resource, op, fields: { ...fields } };
      if (recordId !== undefined) params.recordId = recordId;
      return send("records.write", params);
    },
    async callAction(ref, input) {
      const parsed = parseActionRef(ref);
      if (parsed === undefined) {
        throw new PluginRpcError(
          "action_ref",
          'A core action is named "<id>@<version>", such as "core.contact.read@1".',
        );
      }
      return send("actions.call", {
        ref: `${parsed.id}@${parsed.version}`,
        input: plainInput(input),
      });
    },
  };
}
