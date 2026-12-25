// SPDX-License-Identifier: MIT

import { documentName } from "./personal-documents.ts";

/**
 * An interactive operation: a person asks for a result on one contact and waits for it.
 * Its input and output have a closed schema, so the host can check both without knowing
 * what they mean.
 */

/** Containers that may be nested under the root object. The last level holds scalars only. */
export const INTERACTIVE_DEPTH = 5;
/** Input and output, each as UTF-8 JSON. The output leaves room for its own envelope. */
export const MAX_INTERACTIVE_INPUT_BYTES = 64 * 1024;
export const MAX_INTERACTIVE_OUTPUT_BYTES = 64 * 1024 - 256;

const SAFE = Number.MAX_SAFE_INTEGER;
const propertyName = {
  type: "string",
  minLength: 1,
  maxLength: 64,
  pattern: "^(?!(?:constructor|prototype)(?![\\s\\S]))[a-z][a-zA-Z0-9_]*(?![\\s\\S])",
} as const;

const scalar = {
  type: "object",
  additionalProperties: false,
  required: ["type"],
  properties: {
    type: { enum: ["string", "integer", "number", "boolean"] },
    maxLength: { type: "integer", minimum: 0, maximum: 65_536 },
    enum: {
      type: "array",
      minItems: 1,
      maxItems: 64,
      uniqueItems: true,
      items: { type: "string", minLength: 1, maxLength: 256 },
    },
    minimum: { type: "number", minimum: -SAFE, maximum: SAFE },
    maximum: { type: "number", minimum: -SAFE, maximum: SAFE },
  },
} as const;

function objectOf<T>(member: T) {
  return {
    type: "object",
    additionalProperties: false,
    required: ["type", "properties", "additionalProperties"],
    properties: {
      type: { const: "object" },
      properties: {
        type: "object",
        maxProperties: 64,
        propertyNames: propertyName,
        additionalProperties: member,
      },
      additionalProperties: { const: false },
      required: { type: "array", maxItems: 64, uniqueItems: true, items: propertyName },
    },
  } as const;
}

function ruleOf<T>(member: T) {
  return {
    type: "object",
    if: { properties: { type: { const: "object" } }, required: ["type"] },
    // biome-ignore lint/suspicious/noThenProperty: JSON Schema conditional keyword.
    then: objectOf(member),
    else: {
      type: "object",
      if: { properties: { type: { const: "array" } }, required: ["type"] },
      // biome-ignore lint/suspicious/noThenProperty: JSON Schema conditional keyword.
      then: {
        type: "object",
        additionalProperties: false,
        required: ["type", "items", "maxItems"],
        properties: {
          type: { const: "array" },
          maxItems: { type: "integer", minimum: 0, maximum: 4096 },
          items: member,
        },
      },
      else: scalar,
    },
  } as const;
}

const level = (depth: number) => ({ $ref: `#/$defs/interactiveValue${depth}` });

/** One definition per level: the depth is finite, so no walk of a schema can loop. */
export const interactiveDefs: Readonly<Record<string, object>> = Object.fromEntries(
  Array.from({ length: INTERACTIVE_DEPTH }, (_, index) => [
    `interactiveValue${index + 1}`,
    index + 1 === INTERACTIVE_DEPTH ? scalar : ruleOf(level(index + 2)),
  ]),
);

const recordTypes = (maxItems: number) =>
  ({
    type: "array",
    minItems: 1,
    maxItems,
    uniqueItems: true,
    items: {
      type: "string",
      minLength: 3,
      maxLength: 120,
      pattern: "^(?!core\\.)[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)+(?![\\s\\S])",
    },
  }) as const;

/** A closed object of declared values: one side of a call, or the scene of a screen. */
export const interactiveObject = objectOf(level(1));

/** An operation answers with values, or it hands over one personal document. Never both. */
export const interactiveSchema = {
  type: "object",
  additionalProperties: false,
  required: ["inputSchema"],
  properties: {
    inputSchema: interactiveObject,
    outputSchema: interactiveObject,
    document: documentName,
    names: { const: true },
    purpose: {
      type: "string",
      minLength: 1,
      maxLength: 64,
      pattern: "^[a-z][a-z0-9_.-]{0,63}(?![\\s\\S])",
    },
    reads: recordTypes(4),
    linked: recordTypes(8),
  },
} as const;

export type InteractiveScalar = {
  readonly type: "string" | "integer" | "number" | "boolean";
  readonly maxLength?: number;
  readonly enum?: readonly string[];
  readonly minimum?: number;
  readonly maximum?: number;
};
export type InteractiveObject = {
  readonly type: "object";
  readonly properties: Readonly<Record<string, InteractiveValue>>;
  readonly additionalProperties: false;
  readonly required?: readonly string[];
};
export type InteractiveList = {
  readonly type: "array";
  readonly maxItems: number;
  readonly items: InteractiveValue;
};
export type InteractiveValue = InteractiveScalar | InteractiveObject | InteractiveList;

export interface InteractiveCard {
  readonly inputSchema: InteractiveObject;
  /** Absent when the operation hands over a document. */
  readonly outputSchema?: InteractiveObject;
  /** The id of the personal document that this operation makes. It is saved with its writes. */
  readonly document?: string;
  /**
   * Only beside `document`: the job starts with the names of the contact, of its branch and of the
   * person who asks. The operation may not write records, so they stay inside the document.
   */
  readonly names?: true;
  /** The operation runs, and answers, only while the contact's consent for it is live. */
  readonly purpose?: string;
  /**
   * Company record types that the operation reads: catalogues of this plugin that belong to the
   * company as a whole and have no access level. It never writes them.
   */
  readonly reads?: readonly string[];
  /**
   * Company record types with subjects. The operation reads the records whose only person is the
   * contact of the call, and an operation that writes creates such records. It never changes one.
   */
  readonly linked?: readonly string[];
}

/** Every rule states its own bounds, and only the bounds of its type. */
export function validInteractiveValue(rule: InteractiveValue): boolean {
  if (rule.type === "object")
    return (
      (rule.required?.every((key) => Object.hasOwn(rule.properties, key)) ?? true) &&
      Object.values(rule.properties).every(validInteractiveValue)
    );
  if (rule.type === "array") return validInteractiveValue(rule.items);
  if (rule.type === "string")
    return rule.maxLength !== undefined && rule.minimum === undefined && rule.maximum === undefined;
  if (rule.maxLength !== undefined || rule.enum !== undefined) return false;
  if (rule.type === "boolean") return rule.minimum === undefined && rule.maximum === undefined;
  return rule.minimum !== undefined && rule.maximum !== undefined && rule.minimum <= rule.maximum;
}
