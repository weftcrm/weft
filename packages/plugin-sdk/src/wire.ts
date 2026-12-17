// SPDX-License-Identifier: MIT

import { isProxy } from "node:util/types";
import { isDottedName, isFieldPath, parseActionRef } from "@weft/plugin-manifest";
import { PluginRpcError, type RpcRequest, type RpcResponse } from "./rpc.ts";

export const MAX_RPC_BYTES = 64 * 1024;
export const MAX_RPC_DEPTH = 16;

export function requireToken(token: unknown): asserts token is string {
  if (typeof token !== "string" || token.length > 200 || !/^[^\s\p{Cc}]+$/u.test(token)) {
    throw new PluginRpcError("token", "A valid context token is required.");
  }
}

function protocol(): never {
  throw new PluginRpcError("protocol", "Invalid RPC message.");
}

function oversized(): never {
  throw new PluginRpcError("size", "The RPC message exceeds 64 KiB.");
}

function copyMessage(value: unknown): unknown {
  let remaining = MAX_RPC_BYTES;
  const parents = new Set<object>();

  function spend(bytes: number): void {
    remaining -= bytes;
    if (remaining < 0) oversized();
  }

  function spendString(text: string): void {
    if (text.length > remaining) oversized();
    spend(2 + Buffer.byteLength(text));
    // Account for JSON escapes without allocating a serialized copy.
    for (let index = 0; index < text.length; index++) {
      const code = text.charCodeAt(index);
      if (code === 34 || code === 92) {
        spend(1);
      } else if (code < 32) {
        spend(code === 8 || code === 9 || code === 10 || code === 12 || code === 13 ? 1 : 5);
      } else if (code >= 0xd800 && code <= 0xdbff) {
        const low = text.charCodeAt(index + 1);
        if (low >= 0xdc00 && low <= 0xdfff) index++;
        else spend(3);
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        spend(3);
      }
    }
  }

  function visit(input: unknown, depth: number): unknown {
    if (depth > MAX_RPC_DEPTH) {
      throw new PluginRpcError("depth", "The RPC message is nested too deeply.");
    }
    if (typeof input === "string") {
      spendString(input);
      return input;
    }
    if (
      input === null ||
      typeof input === "boolean" ||
      (typeof input === "number" && Number.isFinite(input))
    ) {
      spend(JSON.stringify(input).length);
      return input;
    }
    if (typeof input !== "object" || isProxy(input) || parents.has(input)) protocol();
    const array = Array.isArray(input);
    const prototype = Object.getPrototypeOf(input);
    if (
      array ? prototype !== Array.prototype : prototype !== null && prototype !== Object.prototype
    ) {
      protocol();
    }

    spend(2);
    if (array && input.length > remaining) oversized();
    const keys = Reflect.ownKeys(input);
    const count = array ? input.length : keys.length;
    if (array && keys.length !== count + 1) protocol();
    if (count > 0) spend(count - 1);

    parents.add(input);
    const copy: Record<string, unknown> = {};
    const entries: unknown[] = [];
    for (let index = 0; index < count; index++) {
      const key = array ? String(index) : keys[index];
      if (typeof key !== "string") protocol();
      if (!array) {
        spendString(key);
        spend(1);
      }
      const descriptor = Object.getOwnPropertyDescriptor(input, key);
      if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) protocol();
      const child = visit(descriptor.value, depth + 1);
      if (array) entries.push(child);
      else
        Object.defineProperty(copy, key, {
          value: child,
          enumerable: true,
          writable: true,
          configurable: true,
        });
    }
    parents.delete(input);
    return array ? entries : copy;
  }

  return visit(value, 0);
}

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) protocol();
  return value as Record<string, unknown>;
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): void {
  if (Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) {
    protocol();
  }
}

function identifier(value: unknown): value is string {
  return (
    typeof value === "string" && value.length <= 120 && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/.test(value)
  );
}

function requireFields(fields: readonly unknown[]): void {
  if (
    fields.length < 1 ||
    fields.length > 64 ||
    new Set(fields).size !== fields.length ||
    !fields.every(isFieldPath)
  ) {
    throw new PluginRpcError("fields", "Name between 1 and 64 distinct fields without wildcards.");
  }
}

export function checkedRequest(input: unknown): RpcRequest {
  const request = object(copyMessage(input));
  exactKeys(request, ["id", "token", "method", "params"]);
  if (!identifier(request.id)) protocol();
  requireToken(request.token);
  const params = object(request.params);
  switch (request.method) {
    case "records.list":
      exactKeys(params, []);
      break;
    case "records.read":
      exactKeys(params, ["resource", "recordId", "fields"]);
      if (
        !isDottedName(params.resource) ||
        !identifier(params.recordId) ||
        !Array.isArray(params.fields)
      )
        protocol();
      requireFields(params.fields);
      break;
    case "records.write": {
      const op = params.op;
      if (op === "create") exactKeys(params, ["resource", "op", "fields"]);
      else if (op === "update") {
        exactKeys(params, ["resource", "op", "fields", "recordId"]);
        if (!identifier(params.recordId)) protocol();
      } else protocol();
      if (!isDottedName(params.resource)) protocol();
      requireFields(Object.keys(object(params.fields)));
      break;
    }
    case "actions.call":
      exactKeys(params, ["ref", "input"]);
      if (!parseActionRef(params.ref)) {
        throw new PluginRpcError("action_ref", 'Name an action as "<id>@<version>".');
      }
      object(params.input);
      break;
    default:
      protocol();
  }
  return { id: request.id, token: request.token, method: request.method, params };
}

export function checkedResponse(input: unknown, id: string): RpcResponse {
  const response = object(copyMessage(input));
  if (response.id !== id) protocol();
  if (response.ok === true) {
    exactKeys(response, ["id", "ok", "result"]);
    return { id, ok: true, result: response.result };
  }
  if (response.ok !== false) protocol();
  exactKeys(response, ["id", "ok", "error"]);
  const error = object(response.error);
  exactKeys(error, ["code", "message"]);
  if (!identifier(error.code) || typeof error.message !== "string" || /\p{Cc}/u.test(error.message))
    protocol();
  return { id, ok: false, error: { code: error.code, message: error.message } };
}
