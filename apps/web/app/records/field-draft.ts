// SPDX-License-Identifier: AGPL-3.0-only
import {
  cleanRecordName,
  RecordInputError,
  type RecordSchemaLimits,
  recordNameKey,
  unseenField,
} from "@weft/core/record-json";
import {
  compareNumbers,
  type FieldSchema,
  RECORD_DRAFT,
  type RecordSchema,
  readRecordSchema,
  writeRecordSchema,
} from "@weft/core/record-schema";

export const kinds = ["text", "number", "boolean", "choice"] as const;
export type FieldKind = (typeof kinds)[number];
/** A published field in the draft of the next version. */
export type PublishedField = {
  key: string;
  field: FieldSchema;
  required: boolean;
  /** The form cannot show this definition. It stays as it is. */
  complex: boolean;
};
export type DraftField = {
  id: number;
  name: string;
  kind: FieldKind;
  choices: string;
  required?: boolean;
  published?: PublishedField;
  removed?: boolean;
};

export function blankField(id: number): DraftField {
  return { id, name: "", kind: "text", choices: "" };
}

/** Whether nothing is written in the row. It is then no field yet. */
export function isBlank(row: DraftField): boolean {
  return !row.published && !fieldName(row) && row.kind === "text" && !row.required;
}

function folded(name: string) {
  return name.trim().normalize("NFKC").toLowerCase().replace(/\s+/gu, " ");
}

/**
 * The name of the row as it is shown and saved. The form reads it only here, so the key, the
 * preview and the schema start from one text. A published name stays as it is, also when a new one
 * could not be written so.
 */
export function fieldName(row: DraftField): string {
  const shown = row.published && (row.published.field.title ?? row.published.key);
  return row.name === shown ? shown : cleanRecordName(row.name);
}

// Keep the label intact. Only the internal identifier needs to be ASCII.
function identifier(name: string, properties: RecordSchema["properties"]) {
  const words = folded(name)
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
  const stem = (/^[a-z]/.test(words) ? words : `field_${words}`).slice(0, 63);
  let key = stem;
  for (let n = 2; Object.hasOwn(properties, key); n++) {
    const suffix = `_${n}`;
    key = stem.slice(0, 63 - suffix.length) + suffix;
  }
  return key;
}

export function definition(row: DraftField): FieldSchema {
  if (row.published?.complex) return row.published.field;
  const title = fieldName(row);
  if (row.kind === "choice") {
    const choices = row.choices
      .split("\n")
      .map((value) => value.trim())
      .filter(Boolean);
    return { type: "string", title, enum: choices };
  }
  // A text without characters is a value, so a mandatory text asks for one character too.
  if (row.kind === "text")
    return { type: "string", title, ...(row.required && { minLength: "1" }) };
  return { type: row.kind, title };
}

export function fieldCount(field: FieldSchema): number {
  if (field.type === "array") return fieldCount(field.items);
  if (field.type !== "object") return 0;
  return Object.values(field.properties).reduce((sum, child) => sum + 1 + fieldCount(child), 0);
}

/** How many more fields fit in the draft: in its rows, or in the JSON once that is the draft. */
export function fieldsLeft(
  base: RecordSchema | null,
  rows: readonly DraftField[],
  limits: RecordSchemaLimits,
  raw: string | null = null,
): number {
  try {
    if (raw !== null) return limits.fields - fieldCount(readRecordSchema(raw, limits));
  } catch {
    // Nothing to count until it is a definition again.
  }
  const added = rows.filter((row) => !row.published && !isBlank(row)).length;
  return Math.max(0, limits.fields - (base ? fieldCount(base) : 0) - added);
}

// Validate only additions. Existing keys and titles can predate today's names.
function additions(base: RecordSchema, reserved: readonly string[]) {
  const names = new Set(
    Object.entries(base.properties).map(([key, field]) => recordNameKey(field.title || key)),
  );
  const blocked = new Set(reserved.map(recordNameKey));
  return (key: string, title: string) => {
    const name = recordNameKey(title);
    if (!name) return "empty";
    if (blocked.has(name) || blocked.has(key)) return "reserved";
    if (names.has(name)) return "repeated";
    names.add(name);
    return null;
  };
}

export function appendFields(
  base: RecordSchema,
  rows: readonly DraftField[],
  limits: RecordSchemaLimits,
  reserved: readonly string[],
) {
  const check = additions(base, reserved);
  const properties = { ...base.properties };
  for (const [index, row] of rows.entries()) {
    const key = identifier(fieldName(row), properties);
    const issue = check(key, fieldName(row));
    if (issue) return { index, issue } as const;
    const field = definition(row);
    if (field.type === "string" && field.enum) {
      if (field.enum.length < 2) return { index, issue: "options" } as const;
      if (new Set(field.enum.map(folded)).size !== field.enum.length)
        return { index, issue: "duplicateOption" } as const;
    }
    properties[key] = field;
  }
  try {
    return { raw: writeRecordSchema({ ...base, properties }, limits) };
  } catch (error) {
    return {
      issue:
        error instanceof RecordInputError && error.problem === "limit" ? "limit" : "characters",
    } as const;
  }
}

export function checkAdditions(
  base: RecordSchema,
  raw: string,
  limits: RecordSchemaLimits,
  reserved: readonly string[],
) {
  const next = readRecordSchema(raw, limits);
  const check = additions(base, reserved);
  for (const [key, field] of Object.entries(next.properties)) {
    if (Object.hasOwn(base.properties, key)) continue;
    if (!/^[a-z][a-z0-9_]{0,62}$/.test(key)) return "schema";
    const issue = check(key, field.title ?? key);
    if (issue) return issue;
  }
  return unseenField(base.properties, next.properties) === undefined ? null : "characters";
}

const BOUNDS = ["minLength", "maxLength", "minItems", "maxItems", "minimum", "maximum"];

function same(a: unknown, b: unknown, limits: RecordSchemaLimits, key = ""): boolean {
  if (typeof a === "string" && typeof b === "string")
    return a === b || (BOUNDS.includes(key) && compareNumbers(a, b, limits) === 0);
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return a === b;
  const [left, right] = [a, b] as Record<string, unknown>[];
  const keys = Object.keys(left ?? {});
  return (
    Array.isArray(a) === Array.isArray(b) &&
    keys.length === Object.keys(right ?? {}).length &&
    keys.every(
      (name) =>
        Object.hasOwn(right ?? {}, name) &&
        // The names of the fields inside a group are not keywords.
        same(left?.[name], right?.[name], limits, key === "properties" ? "" : name),
    )
  );
}

/** Whether the row still says what is published. */
export function unchanged(row: DraftField, limits: RecordSchemaLimits): boolean {
  const { published } = row;
  return (
    !!published &&
    !row.removed &&
    !!row.required === published.required &&
    same(definition(row), published.field, limits)
  );
}

export function publishedRow(
  id: number,
  published: Omit<PublishedField, "complex">,
  limits: RecordSchemaLimits,
): DraftField {
  const { key, field, required } = published;
  const row: DraftField = {
    id,
    name: field.title ?? key,
    kind:
      field.type === "number" || field.type === "boolean"
        ? field.type
        : field.type === "string" && field.enum
          ? "choice"
          : "text",
    choices: field.type === "string" ? (field.enum?.join("\n") ?? "") : "",
    required,
  };
  const simple = { ...published, complex: false };
  return {
    ...row,
    published: { ...simple, complex: !unchanged({ ...row, published: simple }, limits) },
  };
}

/** The rows of a type: its published fields, then an empty one to write in. */
export function typeRows(
  base: RecordSchema | null,
  limits: RecordSchemaLimits,
  first: number,
): DraftField[] {
  const published = Object.entries(base?.properties ?? {}).map(([key, field], index) =>
    publishedRow(first + index, { key, field, required: !!base?.required?.includes(key) }, limits),
  );
  return [...published, blankField(first + published.length)];
}

const EMPTY: RecordSchema = {
  $schema: RECORD_DRAFT,
  type: "object",
  properties: {},
  additionalProperties: false,
};

// A record already shows its site beside the fields.
const RESERVED = ["id", "site", "sede", "constructor", "prototype", "__proto__"];

/** Every name that a plugin declares has this form. */
export const PLUGIN_NAME = /^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)+$/;

/** Why a new type cannot take this name. The database decides again. */
export function nameIssue(name: string, taken: readonly string[]) {
  const key = recordNameKey(name);
  if (!key) return "name";
  if (PLUGIN_NAME.test(key)) return "name_reserved";
  return taken.some((other) => recordNameKey(other) === key) ? "name_taken" : null;
}

/**
 * Why a definition cannot be the next version of a type, and the field that is the reason. A new
 * type has no `base`: only there a field may be mandatory. The database checks it all again.
 */
export function reviewType(
  base: RecordSchema | null,
  next: RecordSchema,
  limits: RecordSchemaLimits,
) {
  const mandatory = next.required ?? [];
  for (const [key, field] of Object.entries(base?.properties ?? {})) {
    const now = Object.hasOwn(next.properties, key) ? next.properties[key] : undefined;
    if (!same(field, now, limits) || mandatory.includes(key) !== !!base?.required?.includes(key))
      return { key, field: field.title || key, issue: "published" } as const;
  }
  const check = additions(base ?? EMPTY, RESERVED);
  let added = false;
  for (const [key, field] of Object.entries(next.properties)) {
    if (base && Object.hasOwn(base.properties, key)) continue;
    added = true;
    const name = field.title ?? key;
    const about = { key, field: name };
    if ([name, key].some((text) => PLUGIN_NAME.test(recordNameKey(text))))
      return { ...about, issue: "plugin" } as const;
    if (!/^[a-z][a-z0-9_]{0,62}$/.test(key)) return { ...about, issue: "schema" } as const;
    const issue = check(key, name);
    if (issue) return { ...about, issue } as const;
    if (base && mandatory.includes(key)) return { ...about, issue: "mandatory" } as const;
  }
  // The form cleans the names. A name written as JSON is refused, not changed.
  const key = unseenField(base?.properties, next.properties);
  if (key !== undefined)
    return { key, field: next.properties[key]?.title ?? key, issue: "characters" } as const;
  return added ? null : ({ issue: "unchanged" } as const);
}

/** The same for a definition written as JSON. It throws when that is not one. */
export function reviewTypeJson(base: RecordSchema | null, raw: string, limits: RecordSchemaLimits) {
  try {
    return reviewType(base, readRecordSchema(raw, limits), limits);
  } catch (error) {
    // A mandatory field taken out of the properties alone is still in the list of those.
    if (!(error instanceof RecordInputError) || error.problem !== "schema") throw error;
    const { properties } = Object(JSON.parse(raw)) as { properties?: unknown };
    for (const [key, field] of Object.entries(base?.properties ?? {}))
      if (properties && typeof properties === "object" && !Object.hasOwn(properties, key))
        return { key, field: field.title || key, issue: "published" } as const;
    throw error;
  }
}

/** The definition that the rows describe, or the first problem and its row. */
export function composeType(
  base: RecordSchema | null,
  rows: readonly DraftField[],
  limits: RecordSchemaLimits,
) {
  const properties: RecordSchema["properties"] = { ...base?.properties };
  const taken = { ...properties };
  const keys: (string | undefined)[] = [];
  const required: string[] = [];
  for (const [index, row] of rows.entries()) {
    const key = row.published?.key ?? identifier(fieldName(row), taken);
    keys.push(key);
    if (row.removed) {
      delete properties[key];
      continue;
    }
    const field = definition(row);
    if (!row.published && fieldName(row) && field.type === "string" && field.enum) {
      if (field.enum.length < 2) return { index, issue: "options" } as const;
      if (new Set(field.enum.map(folded)).size !== field.enum.length)
        return { index, issue: "duplicateOption" } as const;
    }
    properties[key] = taken[key] = field;
    if (row.required) required.push(key);
  }
  // The order of the published ones is part of the published definition.
  const was = base?.required?.filter((key) => required.includes(key)) ?? [];
  const next: RecordSchema = { ...(base ?? EMPTY), properties };
  if (base?.required || required.length)
    next.required = [...was, ...required.filter((key) => !was.includes(key))];
  const problem = reviewType(base, next, limits);
  if (problem)
    return {
      issue: problem.issue,
      ...("key" in problem && { index: keys.indexOf(problem.key) }),
    };
  try {
    return { raw: writeRecordSchema(next, limits) };
  } catch (error) {
    return {
      issue:
        error instanceof RecordInputError && error.problem === "limit" ? "limit" : "characters",
    } as const;
  }
}
