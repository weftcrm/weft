// SPDX-License-Identifier: AGPL-3.0-only

import { RecordInputError, type RecordSchemaLimits, recordJsonBytes } from "./record-json.ts";

// The web build also checks this module with TypeScript 6, before lib.es2026.json.
const exactJson = JSON as JSON & {
  isRawJSON(value: unknown): value is { rawJSON: string };
  rawJSON(token: string): unknown;
  parse(
    raw: string,
    revive: (key: string, value: unknown, context: { source?: string }) => unknown,
  ): unknown;
};

export const RECORD_DRAFT = "https://json-schema.org/draft/2020-12/schema";

// Numeric controls edit JSON number tokens. Even a length may use exponent notation.
export type FieldSchema = { title?: string; description?: string } & (
  | {
      type: "object";
      properties: Record<string, FieldSchema>;
      additionalProperties: false;
      required?: string[];
    }
  | { type: "array"; items: FieldSchema; minItems?: string; maxItems?: string }
  | { type: "string"; enum?: string[]; minLength?: string; maxLength?: string }
  | { type: "number" | "integer"; minimum?: string; maximum?: string }
  | { type: "boolean" | "null" }
);
export type RecordSchema = Extract<FieldSchema, { type: "object" }> & {
  $schema: typeof RECORD_DRAFT;
};

function invalid(path: string, reason: string): never {
  const error = new RecordInputError("schema");
  error.message += ` at ${path}: ${reason}`;
  throw error;
}

function checkKeys(value: object, path: string) {
  for (const key of Reflect.ownKeys(value)) {
    if (Array.isArray(value) && key === "length") continue;
    if (
      typeof key === "symbol" ||
      !Object.prototype.propertyIsEnumerable.call(value, key) ||
      (Array.isArray(value) && (Number(key) >= value.length || !/^(0|[1-9]\d*)$/.test(key)))
    )
      invalid(`${path}.${String(key)}`, "property cannot be serialized");
  }
}

function object(value: unknown, path: string): Record<string, unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    exactJson.isRawJSON(value) ||
    (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
  )
    invalid(path, "expected an object");
  checkKeys(value, path);
  return value as Record<string, unknown>;
}

function text(value: unknown, path: string): string {
  if (typeof value !== "string") invalid(path, "expected a string");
  // record_clean_json strips these from values and rejects them in keys.
  if (/\p{Cc}/u.test(value)) invalid(path, "control character");
  return value;
}

function strings(value: unknown, path: string): string[] {
  if (!Array.isArray(value)) invalid(path, "expected a list");
  checkKeys(value, path);
  const list = Array.from(value, (item, i) => text(item, `${path}[${i}]`));
  if (new Set(list).size !== list.length) invalid(path, "duplicate entry");
  return list;
}

// recordJsonBytes has bounded the exponent, scale and magnitude before expansion.
function scaled(token: string, scale: number): bigint {
  const [mantissa = "", exponent = "0"] = token.split(/[eE]/);
  const [whole, fraction = ""] = mantissa.split(".");
  return BigInt(whole + fraction) * 10n ** BigInt(scale + Number(exponent) - fraction.length);
}

/** Compares two JSON number tokens within the contract limits, without rounding. */
export function compareNumbers(a: string, b: string, limits: RecordSchemaLimits): number {
  const difference = scaled(a, limits.numericScale) - scaled(b, limits.numericScale);
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}

function check(source: unknown, limits: RecordSchemaLimits, mode: "read" | "write") {
  let fields = 0;
  function visit(value: unknown, path: string, depth: number): Record<string, unknown> {
    if (depth > limits.depth) throw new RecordInputError("limit", path);
    const node = object(value, path);
    const result = { ...node };
    const allowed = new Set(["type", "title", "description"]);
    if (depth === 1) {
      allowed.add("$schema");
      if (node.$schema !== RECORD_DRAFT) invalid("$.$schema", "expected draft 2020-12");
      if (node.type !== "object") invalid("$.type", "expected object");
    }
    for (const key of ["title", "description"]) {
      if (Object.hasOwn(node, key)) text(node[key], `${path}.${key}`);
    }

    function bound(key: string, count: boolean) {
      allowed.add(key);
      if (!Object.hasOwn(node, key)) return;
      const input = node[key];
      const token =
        mode === "read" ? (exactJson.isRawJSON(input) ? input.rawJSON : undefined) : input;
      if (typeof token !== "string" || !/^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/.test(token))
        invalid(`${path}.${key}`, "expected a JSON number");
      if (mode === "write") recordJsonBytes(token, limits, "schemaBytes");
      const n = scaled(token, limits.numericScale);
      if (count && (n < 0n || n % 10n ** BigInt(limits.numericScale) !== 0n))
        invalid(`${path}.${key}`, "expected a non-negative integer");
      result[key] = mode === "read" ? token : exactJson.rawJSON(token);
      return n;
    }

    function range(min: string, max: string, count: boolean) {
      const lower = bound(min, count);
      const upper = bound(max, count);
      if (lower !== undefined && upper !== undefined && lower > upper)
        invalid(`${path}.${min}`, `exceeds ${max}`);
    }

    switch (node.type) {
      case "object": {
        allowed.add("properties").add("additionalProperties").add("required");
        if (node.additionalProperties !== false)
          invalid(`${path}.additionalProperties`, "expected false");
        const props = object(node.properties, `${path}.properties`);

        result.properties = Object.fromEntries(
          Object.entries(props).map(([name, child]) => {
            const childPath = `${path}.properties[${JSON.stringify(name)}]`;
            if (++fields > limits.fields) throw new RecordInputError("limit", childPath);
            text(name, childPath);
            return [name, visit(child, childPath, depth + 1)];
          }),
        );
        if (Object.hasOwn(node, "required")) {
          const required = strings(node.required, `${path}.required`);
          if (required.some((key) => !Object.hasOwn(props, key)))
            invalid(`${path}.required`, "unknown property");
          result.required = required;
        }
        break;
      }
      case "array":
        allowed.add("items");
        result.items = visit(node.items, `${path}.items`, depth + 1);
        range("minItems", "maxItems", true);
        break;
      case "string":
        allowed.add("enum");
        if (Object.hasOwn(node, "enum")) {
          const list = strings(node.enum, `${path}.enum`);
          if (!list.length) invalid(`${path}.enum`, "empty list");
          result.enum = list;
        }
        range("minLength", "maxLength", true);
        break;
      case "integer":
      case "number":
        range("minimum", "maximum", false);
        break;
      case "boolean":
      case "null":
        break;
      default:
        invalid(`${path}.type`, "unsupported type");
    }
    for (const key of Object.keys(node)) {
      if (!allowed.has(key)) invalid(`${path}.${key}`, "unsupported keyword");
    }
    return result;
  }
  return visit(source, "$", 1);
}

function measure(raw: string, limits: RecordSchemaLimits) {
  if (recordJsonBytes(raw, limits, "schemaBytes", true) > limits.schemaBytes)
    throw new RecordInputError("limit");
}

export function readRecordSchema(raw: string, limits: RecordSchemaLimits): RecordSchema {
  measure(raw, limits);
  const parsed: unknown = exactJson.parse(
    raw,
    (_key: string, value: unknown, context: { source?: string }) =>
      typeof value === "number" && context.source ? exactJson.rawJSON(context.source) : value,
  );
  return check(parsed, limits, "read") as RecordSchema;
}

/** The JSON of each field of a record. The numbers keep every digit. */
export function recordValues(data: string): Readonly<Record<string, string>> {
  const values = exactJson.parse(
    data,
    (_key: string, value: unknown, context: { source?: string }) =>
      typeof value === "number" && context.source ? exactJson.rawJSON(context.source) : value,
  );
  return Object.fromEntries(
    Object.entries(object(values, "$")).map(([key, value]) => [key, JSON.stringify(value)]),
  );
}

/** Reads the definition of one field, as a contact shows it. */
export function readFieldSchema(raw: string, limits: RecordSchemaLimits): FieldSchema {
  const { field } = readRecordSchema(
    `{"$schema":"${RECORD_DRAFT}","type":"object","properties":{"field":${raw}},"additionalProperties":false}`,
    { ...limits, schemaBytes: 2 * limits.schemaBytes },
  ).properties;
  if (!field) throw new RecordInputError("schema");
  return field;
}

export function writeRecordSchema(schema: RecordSchema, limits: RecordSchemaLimits): string {
  const raw = JSON.stringify(check(schema, limits, "write"));
  measure(raw, limits);
  return raw;
}
