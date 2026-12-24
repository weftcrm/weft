// SPDX-License-Identifier: MIT

import { isProxy } from "node:util/types";
import { isDottedName, isFieldPath, parseActionRef } from "@weft/plugin-manifest";
import { PluginRpcError, type RpcRequest, type RpcResponse } from "./rpc.ts";

export const MAX_RPC_BYTES = 64 * 1024;
export const MAX_RPC_DEPTH = 16;
export const MAX_LIST_LIMIT = 50;
export const MAX_RECORD_VERSION = 2_147_483_647;
export const MAX_RECORD_VALUE_BYTES = 16 * 1024;
/** `records.series` returns at most this many records, or refuses. */
export const MAX_SERIES_RECORDS = 99;
const RECORD_KEY = /^[a-z0-9][a-z0-9_-]{0,62}$/;
/** The start of a key up to a separator, so `visit-1_` never matches `visit-10_`. */
const SERIES_PREFIX = /^[a-z0-9][a-z0-9_-]{0,60}[_-]$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

function allowedKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
): void {
  for (const key of required) {
    if (!Object.hasOwn(value, key)) protocol();
  }
  for (const key of Object.keys(value)) {
    if (!required.includes(key) && !optional.includes(key)) protocol();
  }
}

function positiveInteger(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= max;
}

function isRecordKey(value: unknown): value is string {
  return typeof value === "string" && RECORD_KEY.test(value);
}

export function isSeriesPrefix(value: unknown): value is string {
  return typeof value === "string" && SERIES_PREFIX.test(value);
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

function checkPluginRecordFields(op: "create" | "update", fields: Record<string, unknown>): void {
  const keys = Object.keys(fields);
  if (op === "create") {
    if (
      keys.some((key) => key !== "record_key" && key !== "label" && key !== "value") ||
      !Object.hasOwn(fields, "record_key") ||
      !Object.hasOwn(fields, "label") ||
      !Object.hasOwn(fields, "value")
    ) {
      throw new PluginRpcError(
        "fields",
        "Plugin record creation requires record_key, label and value.",
      );
    }
    if (!isRecordKey(fields.record_key)) {
      throw new PluginRpcError("fields", "A valid plugin record_key is required.");
    }
  } else if (keys.some((key) => key !== "label" && key !== "value")) {
    throw new PluginRpcError("fields", "Plugin record updates allow only label and value.");
  }
  if (Object.hasOwn(fields, "label")) {
    const label = fields.label;
    const bytes = typeof label === "string" ? Buffer.byteLength(label, "utf8") : 0;
    if (typeof label !== "string" || bytes < 1 || bytes > 256) {
      throw new PluginRpcError("fields", "Label must be 1 to 256 UTF-8 bytes.");
    }
  }
  if (Object.hasOwn(fields, "value")) {
    const serialized = JSON.stringify(fields.value);
    if (
      serialized === undefined ||
      Buffer.byteLength(serialized, "utf8") > MAX_RECORD_VALUE_BYTES
    ) {
      throw new PluginRpcError("size", "Plugin record value exceeds 16 KiB.");
    }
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
      if (Object.keys(params).length === 0) break;
      allowedKeys(params, ["resource", "fields"], ["limit", "cursor"]);
      if (!isDottedName(params.resource) || !Array.isArray(params.fields)) protocol();
      requireFields(params.fields);
      if (Object.hasOwn(params, "limit") && !positiveInteger(params.limit, MAX_LIST_LIMIT)) {
        throw new PluginRpcError("limit", `Limit must be an integer from 1 to ${MAX_LIST_LIMIT}.`);
      }
      if (Object.hasOwn(params, "cursor") && !isRecordKey(params.cursor)) protocol();
      break;
    case "consent.status":
    case "consent.declared":
    case "consent.history":
      if (request.method === "consent.status" && Object.hasOwn(params, "subject")) {
        exactKeys(params, ["purpose", "subject"]);
        if (!isUuid(params.subject)) protocol();
      } else exactKeys(params, ["purpose"]);
      if (typeof params.purpose !== "string" || !/^[a-z][a-z0-9_.-]{0,63}$/.test(params.purpose))
        protocol();
      break;
    case "connectors.status":
      exactKeys(params, ["effect"]);
      if (!isUuid(params.effect)) protocol();
      break;
    case "connectors.call": {
      allowedKeys(params, ["connector", "action", "effect", "subjects"], ["body"]);
      if (
        !isRecordKey(params.connector) ||
        !isRecordKey(params.action) ||
        !isUuid(params.effect) ||
        !Array.isArray(params.subjects) ||
        params.subjects.length < 1 ||
        params.subjects.length > 64
      )
        protocol();
      for (const entry of params.subjects) {
        const item = object(entry);
        exactKeys(item, ["subject", "proof", "proofVersion", "state", "version"]);
        if (
          !isUuid(item.subject) ||
          !isRecordKey(item.proof) ||
          !isRecordKey(item.state) ||
          !positiveInteger(item.version, MAX_RECORD_VERSION) ||
          !positiveInteger(item.proofVersion, MAX_RECORD_VERSION)
        )
          protocol();
      }
      break;
    }
    case "numbers.assign":
    case "numbers.read": {
      const assign = request.method === "numbers.assign";
      const keyed = Object.hasOwn(params, "idempotencyKey");
      exactKeys(params, [
        "series",
        ...(assign || !keyed ? ["resource", "recordId"] : []),
        ...(assign || keyed ? ["idempotencyKey"] : []),
      ]);
      if (
        !isRecordKey(params.series) ||
        ((assign || keyed) && !isUuid(params.idempotencyKey)) ||
        ((assign || !keyed) &&
          (!isDottedName(params.resource) ||
            params.resource.startsWith("core.") ||
            !isRecordKey(params.recordId)))
      )
        protocol();
      break;
    }
    case "records.read":
      exactKeys(params, ["resource", "recordId", "fields"]);
      if (
        !isDottedName(params.resource) ||
        !(params.resource.startsWith("core.")
          ? identifier(params.recordId)
          : isRecordKey(params.recordId)) ||
        !Array.isArray(params.fields)
      )
        protocol();
      requireFields(params.fields);
      break;
    case "records.series":
      exactKeys(params, ["resource", "prefix"]);
      if (!isDottedName(params.resource) || params.resource.startsWith("core.")) protocol();
      if (!isSeriesPrefix(params.prefix)) {
        throw new PluginRpcError("prefix", "A prefix is the start of a key and ends with - or _.");
      }
      break;
    case "records.write": {
      const op = params.op;
      if (op === "link" || op === "unlink" || op === "bindAsset") {
        exactKeys(params, ["resource", "op", "fields", "recordId", "expectedVersion"]);
        if (
          !isDottedName(params.resource) ||
          params.resource.startsWith("core.") ||
          !isRecordKey(params.recordId) ||
          !positiveInteger(params.expectedVersion, MAX_RECORD_VERSION)
        )
          protocol();
        const fields = object(params.fields);
        exactKeys(
          fields,
          op === "bindAsset"
            ? ["subject", "asset", "proof", "proofVersion", "purpose"]
            : ["subject"],
        );
        if (
          !isUuid(fields.subject) ||
          (op === "bindAsset" &&
            (!isUuid(fields.asset) ||
              !isRecordKey(fields.proof) ||
              !positiveInteger(fields.proofVersion, MAX_RECORD_VERSION) ||
              typeof fields.purpose !== "string" ||
              !/^[a-z][a-z0-9_.-]{0,63}$/.test(fields.purpose)))
        )
          protocol();
        break;
      }
      if (op === "create") {
        allowedKeys(params, ["resource", "op", "fields"], ["idempotencyKey", "policy"]);
        if (Object.hasOwn(params, "policy")) {
          if (typeof params.resource !== "string" || params.resource.startsWith("core."))
            protocol();
          const policy = object(params.policy);
          allowedKeys(policy, ["subjects"], ["origin", "label"]);
          const ids = policy.subjects;
          if (
            !Array.isArray(ids) ||
            ids.length === 0 ||
            ids.length > 64 ||
            !ids.every(isUuid) ||
            new Set(ids.map((id) => id.toLowerCase())).size !== ids.length
          )
            protocol();
          for (const key of ["origin", "label"]) {
            const word = policy[key];
            if (
              word !== undefined &&
              (typeof word !== "string" || !/^[a-z][a-z0-9_.-]{0,63}$/.test(word))
            )
              protocol();
          }
        }
      } else if (op === "update") {
        allowedKeys(
          params,
          ["resource", "op", "fields", "recordId", "expectedVersion"],
          ["idempotencyKey"],
        );
        if (!identifier(params.recordId)) protocol();
        if (!positiveInteger(params.expectedVersion, MAX_RECORD_VERSION)) {
          throw new PluginRpcError(
            "version",
            "Expected version must be a positive 32-bit integer.",
          );
        }
      } else protocol();
      if (Object.hasOwn(params, "idempotencyKey") && !isUuid(params.idempotencyKey)) {
        throw new PluginRpcError("idempotency", "A valid UUID idempotency key is required.");
      }
      if (!isDottedName(params.resource)) protocol();
      const fields = object(params.fields);
      requireFields(Object.keys(fields));
      if (!params.resource.startsWith("core.")) {
        if (op === "update" && !isRecordKey(params.recordId)) protocol();
        checkPluginRecordFields(op, fields);
      }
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
