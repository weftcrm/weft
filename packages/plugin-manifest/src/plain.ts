// SPDX-License-Identifier: MIT

import { isProxy } from "node:util/types";
import { VIEW_COMPONENT_SCHEMA, VIEW_SLOT_SCHEMA } from "@weft/plugin-ui";
import type { ManifestIssue } from "./errors.ts";
import type { InteractiveObject } from "./interactive.ts";
import type { McpCard } from "./mcp-schema.ts";
import { MANIFEST_SCHEMA, PERSON_EXPORT_FILE_SCHEMA } from "./schema.ts";

type Scalar = string | number | boolean | null;
type Json = Scalar | Json[] | { [key: string]: Json };
type Schema = {
  /** A name under $defs. No definition leads back to itself. */
  readonly $ref?: string;
  readonly type?: "object" | "array" | "integer" | "number" | "boolean" | "string" | "null";
  readonly const?: Scalar;
  readonly enum?: readonly Scalar[];
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly pattern?: string;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly uniqueItems?: boolean;
  readonly items?: Schema;
  readonly required?: readonly string[];
  readonly properties?: Readonly<Record<string, Schema>>;
  readonly additionalProperties?: false | Schema;
  readonly maxProperties?: number;
  readonly propertyNames?: Schema;
  readonly if?: Schema;
  readonly then?: Schema;
  readonly else?: Schema;
  /** The first alternative that reads the value. Used only where shapes cannot overlap. */
  readonly anyOf?: readonly Schema[];
};

const patterns = new Map<string, RegExp>();

function matches(pattern: string, value: string): boolean {
  let regex = patterns.get(pattern);
  if (!regex) {
    regex = new RegExp(pattern, "u");
    patterns.set(pattern, regex);
  }
  return regex.test(value);
}

function issue(code: ManifestIssue["code"], path: string): ManifestIssue {
  return { code, path };
}

function validLength(value: string, minimum: number, maximum: number): boolean {
  if (value.length < minimum || value.length > maximum * 2) return false;
  if (value.length >= minimum * 2 && value.length <= maximum) return true;
  let length = 0;
  for (const _character of value) length++;
  return length >= minimum && length <= maximum;
}

function isIssue(value: unknown): value is ManifestIssue {
  return typeof value === "object" && value !== null && Object.hasOwn(value, "code");
}

/** Copy only validated own data properties. Accessors and proxies never run. */
function read(value: unknown, schema: Schema, path: string): { value: Json } | ManifestIssue {
  if (schema.$ref) {
    const defs = MANIFEST_SCHEMA.$defs as Readonly<Record<string, Schema>>;
    return read(value, defs[schema.$ref.slice("#/$defs/".length)] as Schema, path);
  }
  if (schema.anyOf) {
    let first: ManifestIssue | undefined;
    for (const option of schema.anyOf) {
      const found = read(value, option, path);
      if (!isIssue(found)) return found;
      first ??= found;
    }
    return first ?? issue("type", path);
  }
  if (schema.const !== undefined && schema.const !== value) return issue("value", path);
  if (schema.enum && !schema.enum.some((item) => item === value)) {
    if (schema === VIEW_SLOT_SCHEMA) return issue("unknown_slot", path);
    if (schema === VIEW_COMPONENT_SCHEMA) return issue("unknown_component", path);
    return issue("value", path);
  }

  switch (schema.type) {
    case "string":
      if (typeof value !== "string") return issue("type", path);
      if (!validLength(value, schema.minLength ?? 0, schema.maxLength ?? 0)) {
        return issue("length", path);
      }
      if (schema.pattern && !matches(schema.pattern, value)) return issue("pattern", path);
      return { value };
    case "null":
      return value === null ? { value } : issue("type", path);
    case "number":
    case "integer":
      if (
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        (schema.type === "integer" && !Number.isInteger(value))
      )
        return issue("type", path);
      if (value < (schema.minimum ?? 0) || value > (schema.maximum ?? 0))
        return issue("value", path);
      return { value };
    case "boolean":
      return typeof value === "boolean" ? { value } : issue("type", path);
    case "array":
      return readList(value, schema, path);
    case "object":
      return readObject(value, schema, path);
    default:
      // Untyped leaves are literal or enum values.
      return { value: value as Scalar };
  }
}

function readList(value: unknown, schema: Schema, path: string): { value: Json[] } | ManifestIssue {
  if (isProxy(value)) return issue("plain_value", path);
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) {
    return issue("type", path);
  }
  if (value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? 0)) {
    return issue("length", path);
  }
  if (Reflect.ownKeys(value).length !== value.length + 1) return issue("plain_value", path);
  const items: Json[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < value.length; index++) {
    const itemPath = `${path}[${index}]`;
    const descriptor = Object.getOwnPropertyDescriptor(value, index);
    if (!descriptor || !Object.hasOwn(descriptor, "value")) return issue("plain_value", itemPath);
    // Every array in the manifest schema declares its item schema.
    const result = read(descriptor.value, schema.items as Schema, itemPath);
    if (isIssue(result)) return result;
    if (schema.uniqueItems) {
      // Objects are copied in schema order, so reordered keys compare equally.
      const key = JSON.stringify(result.value);
      if (seen.has(key)) return issue("duplicate", itemPath);
      seen.add(key);
    }
    items.push(result.value);
  }
  return { value: items };
}

function readObject(
  value: unknown,
  schema: Schema,
  path: string,
): { value: Record<string, Json> } | ManifestIssue {
  if (isProxy(value)) return issue("plain_value", path);
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return issue("type", path);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return issue("plain_value", path);
  if (schema.if) {
    // The common constraints on a discriminator apply before choosing its shape.
    for (const [key, property] of Object.entries(schema.properties ?? {})) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor) return issue("required", `${path}.${key}`);
      if (!("value" in descriptor)) return issue("plain_value", `${path}.${key}`);
      const found = read(descriptor.value, property, `${path}.${key}`);
      if (isIssue(found)) return found;
    }
    const [key, rule] = Object.entries(schema.if.properties ?? {})[0] ?? [];
    const discriminator =
      key === undefined ? undefined : Object.getOwnPropertyDescriptor(value, key);
    const branch = discriminator?.value === rule?.const ? schema.then : schema.else;
    return read(value, branch as Schema, path) as { value: Record<string, Json> } | ManifestIssue;
  }
  const keys = Reflect.ownKeys(value);
  const properties = schema.properties ?? {};
  if (schema.maxProperties !== undefined && keys.length > schema.maxProperties) {
    return issue("length", path);
  }
  for (const key of keys) {
    if (typeof key !== "string") return issue("unknown_property", path);
    if (schema.propertyNames) {
      if (isIssue(read(key, schema.propertyNames, path))) {
        if (
          schema !== MANIFEST_SCHEMA.properties.requiresCapabilities &&
          schema !== MANIFEST_SCHEMA.properties.providesCapabilities
        )
          return issue("pattern", path);
        const safePath =
          key.length <= 120 && /^[a-z][a-z0-9_.-]*$/.test(key)
            ? `${path}[${JSON.stringify(key)}]`
            : path;
        return issue("capability", safePath);
      }
    } else if (!Object.hasOwn(properties, key)) {
      return issue("unknown_property", path);
    }
  }
  for (const key of schema.required ?? []) {
    if (!Object.hasOwn(value, key)) return issue("required", `${path}.${key}`);
  }
  const result: Record<string, Json> = {};
  const orderedKeys = schema.propertyNames ? (keys as string[]) : Object.keys(properties);
  for (const key of orderedKeys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor) continue;
    const itemPath = `${path}.${key}`;
    if (!Object.hasOwn(descriptor, "value")) return issue("plain_value", itemPath);
    const child = Object.hasOwn(properties, key) ? properties[key] : schema.additionalProperties;
    const item = read(descriptor.value, child as Schema, itemPath);
    if (isIssue(item)) return item;
    result[key] = item.value;
  }
  return { value: result };
}

export function readManifestShape(input: unknown): { value: Json } | ManifestIssue {
  return read(input, MANIFEST_SCHEMA, "manifest");
}

/** The description of an export in its own file. */
export function readPersonExportShape(input: unknown): { value: Json } | ManifestIssue {
  return read(input, PERSON_EXPORT_FILE_SCHEMA, "personExport");
}

export function readViewShape(input: unknown, path: string): { value: Json } | ManifestIssue {
  return read(input, MANIFEST_SCHEMA.properties.ui.items, path);
}

/** The schema is a checked card member. Validate and copy only its declared values. */
export function readMcpValue(
  value: unknown,
  schema: McpCard["inputSchema"] | McpCard["outputSchema"],
) {
  const checked = read(value, schema, "value");
  return isIssue(checked) ? undefined : checked.value;
}

/** Validate and copy one side of an interactive call. Nothing outside its schema passes. */
export function readInteractiveValue(
  value: unknown,
  schema: InteractiveObject,
): Readonly<Record<string, unknown>> | undefined {
  const checked = read(value, schema, "value");
  return isIssue(checked) ? undefined : (checked.value as Record<string, unknown>);
}
