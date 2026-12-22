// SPDX-License-Identifier: MIT
import { FIELD_PATH_PATTERN } from "./names.ts";

const propertyNames = {
  type: "string",
  maxLength: 64,
  pattern: "^(?!scope$|constructor$|prototype$)[a-z][a-zA-Z0-9_]*$",
} as const;
const propertyList = {
  type: "array",
  maxItems: 16,
  uniqueItems: true,
  items: propertyNames,
} as const;

const scalar = {
  type: "object",
  additionalProperties: false,
  required: ["type"],
  properties: {
    type: { enum: ["string", "integer", "boolean", "number", "null"] },
    maxLength: { type: "integer", minimum: 0, maximum: 2048 },
    minimum: { type: "integer", minimum: -2147483648, maximum: 2147483647 },
    maximum: { type: "integer", minimum: -2147483648, maximum: 2147483647 },
  },
} as const;

function closedObject<T>(member: T) {
  return {
    type: "object",
    additionalProperties: false,
    required: ["type", "properties", "additionalProperties"],
    properties: {
      type: { const: "object" },
      properties: {
        type: "object",
        maxProperties: 16,
        propertyNames,
        additionalProperties: member,
      },
      additionalProperties: { const: false },
      required: propertyList,
    },
  } as const;
}

const rows = {
  type: "object",
  additionalProperties: false,
  required: ["type", "items", "maxItems"],
  properties: {
    type: { const: "array" },
    maxItems: { type: "integer", minimum: 0, maximum: 16 },
    items: closedObject(scalar),
  },
} as const;

export const responseSchema = closedObject({
  type: "object",
  if: { properties: { type: { const: "array" } }, required: ["type"] },
  // biome-ignore lint/suspicious/noThenProperty: JSON Schema conditional keyword.
  then: rows,
  else: scalar,
} as const);

export const mcpCardSchema = {
  type: "object",
  additionalProperties: false,
  required: ["description", "inputSchema", "outputSchema", "read"],
  properties: {
    description: { type: "string", minLength: 1, maxLength: 400 },
    inputSchema: closedObject(scalar),
    outputSchema: {
      ...closedObject(scalar),
      properties: {
        ...closedObject(scalar).properties,
        properties: {
          type: "object",
          additionalProperties: false,
          properties: { scalar, plugin_text: scalar, references: rows },
        },
      },
    },
    read: {
      type: "array",
      maxItems: 8,
      minItems: 1,
      uniqueItems: true,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["resource", "fields"],
        properties: {
          resource: {
            type: "string",
            minLength: 3,
            maxLength: 120,
            pattern: "^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)+$",
          },
          fields: {
            type: "array",
            minItems: 1,
            maxItems: 16,
            uniqueItems: true,
            items: { type: "string", minLength: 1, maxLength: 120, pattern: FIELD_PATH_PATTERN },
          },
        },
      },
    },
  },
} as const;

export type McpScalar = {
  readonly type: "string" | "integer" | "boolean" | "number" | "null";
  readonly maxLength?: number;
  readonly minimum?: number;
  readonly maximum?: number;
};

type Rows = {
  readonly type: "array";
  readonly maxItems: number;
  readonly items: McpObject<McpScalar>;
};

type McpObject<T> = {
  readonly type: "object";
  readonly properties: Readonly<Record<string, T>>;
  readonly additionalProperties: false;
  readonly required?: readonly string[];
};

export interface McpCard {
  readonly description: string;
  readonly inputSchema: McpObject<McpScalar>;
  readonly outputSchema: McpObject<McpScalar | Rows>;
  readonly read: readonly { readonly resource: string; readonly fields: readonly string[] }[];
}

function scalarBounds(rule: McpScalar): boolean {
  if (rule.type === "string")
    return rule.maxLength !== undefined && rule.minimum === undefined && rule.maximum === undefined;
  if (rule.maxLength !== undefined) return false;
  if (rule.type === "integer" || rule.type === "number") {
    return rule.minimum !== undefined && rule.maximum !== undefined && rule.minimum <= rule.maximum;
  }
  return rule.minimum === undefined && rule.maximum === undefined;
}

function requiredMembers(schema: McpObject<unknown>): boolean {
  return schema.required?.every((key) => Object.hasOwn(schema.properties, key)) ?? true;
}

/** MCP dispatch flattens dots, so distinct action IDs can share one public name. */
export function registerMcpName(names: Set<string>, id: string): boolean {
  const name = id.replaceAll(".", "_");
  if (names.has(name) || !/^[a-zA-Z0-9_-]{1,64}$/.test(name)) return false;
  names.add(name);
  return true;
}

export function validResponseSchema(schema: McpCard["outputSchema"]) {
  return (
    requiredMembers(schema) &&
    Object.values(schema.properties).every((rule) =>
      rule.type === "array"
        ? requiredMembers(rule.items) && Object.values(rule.items.properties).every(scalarBounds)
        : scalarBounds(rule),
    )
  );
}

export function validMcpCard(card: McpCard): boolean {
  if (!requiredMembers(card.inputSchema) || !requiredMembers(card.outputSchema)) return false;
  if (!Object.values(card.inputSchema.properties).every(scalarBounds)) return false;
  for (const [key, rule] of Object.entries(card.outputSchema.properties)) {
    if (key === "references") {
      if (
        rule.type !== "array" ||
        !requiredMembers(rule.items) ||
        !Object.values(rule.items.properties).every(scalarBounds)
      )
        return false;
    } else if (rule.type === "array" || !scalarBounds(rule)) return false;
    else if (key === "plugin_text" ? rule.type !== "string" : rule.type === "string") return false;
  }
  return new Set(card.read.map(({ resource }) => resource)).size === card.read.length;
}
