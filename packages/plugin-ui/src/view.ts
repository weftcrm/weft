// SPDX-License-Identifier: MIT
import {
  BLOCK_COMPONENTS,
  type Block,
  MODEL_FORMATS,
  PLUGIN_ACTION_REF_PATTERN,
} from "./blocks.ts";
import { MARK, SPACE, VISIBLE } from "./view-characters.ts";

/** Slot names are assigned by the core and shared with its manifest validator. */
export const CONTACT_SLOTS = Object.freeze(["contact.detail.tab"] as const);
export const MENU_SLOTS = Object.freeze(["app.menu"] as const);
export const VIEW_SLOTS = Object.freeze([...CONTACT_SLOTS, ...MENU_SLOTS] as const);
export type ViewSlot = (typeof VIEW_SLOTS)[number];

export interface ViewContent {
  readonly title: { readonly en: string; readonly it: string };
  readonly messages: {
    readonly en: Readonly<Record<string, string>>;
    readonly it: Readonly<Record<string, string>>;
  };
  readonly blocks: readonly Block[];
}

export const VIEW_LIMITS = Object.freeze({ blocks: 8, entries: 8, text: 256, messages: 64 });

/** Byte and geometry bounds enforced by the core 3D model viewer. */
export const MODEL_LIMITS = Object.freeze({
  maxBytes: 8_388_608,
  maxVertices: 100_000,
  maxTriangles: 100_000,
  maxPoints: 100_000,
});

export const VIEW_SLOT_SCHEMA = { enum: VIEW_SLOTS } as const;
export const VIEW_COMPONENT_SCHEMA = { enum: BLOCK_COMPONENTS } as const;
export const MODEL_FORMAT_SCHEMA = { enum: MODEL_FORMATS } as const;

// Bound each run of marks, including variation selectors, and require visible text.
const visibleText = `(?![\\s\\S]*${MARK}{4})(?=[\\s\\S]*${VISIBLE})(?:${VISIBLE}|${MARK}|${SPACE})+`;
const text = {
  type: "string",
  minLength: 1,
  maxLength: VIEW_LIMITS.text,
  pattern: `^${visibleText}(?![\\s\\S])`,
} as const;
const key = {
  ...text,
  pattern: "^[a-z][a-zA-Z0-9]*(?:\\.[a-zA-Z0-9]+)*(?![\\s\\S])",
} as const;
const boolean = { type: "boolean" } as const;

function object<const Props extends object>(properties: Props, required: readonly (keyof Props)[]) {
  return { type: "object", properties, required, additionalProperties: false } as const;
}

const item = object({ id: text, title: text, detail: text }, ["id", "title"]);
const option = object({ label: key, value: text }, ["label", "value"]);
const actionRef = {
  type: "string",
  minLength: 5,
  maxLength: 131,
  pattern: PLUGIN_ACTION_REF_PATTERN,
} as const;
const button = object(
  {
    component: { const: "button" },
    label: key,
    variant: { enum: ["primary", "secondary"] },
    submit: boolean,
    action: actionRef,
  },
  ["component", "label"],
);
const list = object(
  {
    component: { const: "list" },
    label: key,
    empty: key,
    items: { type: "array", maxItems: VIEW_LIMITS.entries, items: item },
  },
  ["component", "label", "empty", "items"],
);
const field = {
  component: { const: "field" },
  label: key,
  name: { ...text, pattern: "^[a-z][a-z0-9_]*(?![\\s\\S])" },
  value: { ...text, minLength: 0, pattern: `^(?:${visibleText})?(?![\\s\\S])` },
  hint: key,
  required: boolean,
} as const;
const fieldRequired = ["component", "label", "name", "input"] as const;
const fieldSchema = {
  type: "object",
  if: { properties: { input: { const: "text" } }, required: ["input"] },
  // biome-ignore lint/suspicious/noThenProperty: JSON Schema conditional keyword.
  then: object({ ...field, input: { const: "text" } }, fieldRequired),
  else: object(
    {
      ...field,
      input: { const: "choice" },
      options: { type: "array", minItems: 1, maxItems: VIEW_LIMITS.entries, items: option },
    },
    [...fieldRequired, "options"],
  ),
} as const;
const uuid = {
  type: "string",
  minLength: 36,
  maxLength: 36,
  pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![\\s\\S])",
} as const;
const model = object(
  {
    component: { const: "model" },
    label: key,
    description: key,
    empty: key,
    format: MODEL_FORMAT_SCHEMA,
    assetId: uuid,
  },
  ["component", "label", "description", "empty", "format"],
);
const block = {
  type: "object",
  properties: { component: VIEW_COMPONENT_SCHEMA },
  required: ["component"],
  if: { properties: { component: { const: "button" } }, required: ["component"] },
  // biome-ignore lint/suspicious/noThenProperty: JSON Schema conditional keyword.
  then: button,
  else: {
    type: "object",
    if: { properties: { component: { const: "list" } }, required: ["component"] },
    // biome-ignore lint/suspicious/noThenProperty: JSON Schema conditional keyword.
    then: list,
    else: {
      type: "object",
      if: { properties: { component: { const: "field" } }, required: ["component"] },
      // biome-ignore lint/suspicious/noThenProperty: JSON Schema conditional keyword.
      then: fieldSchema,
      else: model,
    },
  },
} as const;
const catalog = {
  type: "object",
  maxProperties: VIEW_LIMITS.messages,
  propertyNames: key,
  additionalProperties: text,
} as const;

/** Fixed depth. Even a full view has at most eight blocks and 64 rows or options. */
export const VIEW_CONTENT_SCHEMA = object(
  {
    title: object({ en: text, it: text }, ["en", "it"]),
    messages: object({ en: catalog, it: catalog }, ["en", "it"]),
    blocks: { type: "array", minItems: 1, maxItems: VIEW_LIMITS.blocks, items: block },
  },
  ["title", "messages", "blocks"],
);
