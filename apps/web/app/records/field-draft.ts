// SPDX-License-Identifier: AGPL-3.0-only
import { RecordInputError, type RecordSchemaLimits } from "@weft/core/record-json";
import {
  type FieldSchema,
  type RecordSchema,
  readRecordSchema,
  writeRecordSchema,
} from "@weft/core/record-schema";

export const kinds = ["text", "number", "boolean", "choice"] as const;
export type FieldKind = (typeof kinds)[number];
export type DraftField = { id: number; name: string; kind: FieldKind; choices: string };

export function blankField(id: number): DraftField {
  return { id, name: "", kind: "text", choices: "" };
}

function folded(name: string) {
  return name.trim().normalize("NFKC").toLowerCase().replace(/\s+/gu, " ");
}

// Only strip marks attached to Latin letters. For example, か and が must stay distinct.
function comparableName(name: string) {
  return folded(name)
    .normalize("NFD")
    .replace(/(\p{Script=Latin})\p{M}+/gu, "$1");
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
  const title = row.name.trim();
  if (row.kind === "choice") {
    const choices = row.choices
      .split("\n")
      .map((value) => value.trim())
      .filter(Boolean);
    return { type: "string", title, enum: choices };
  }
  return { type: row.kind === "text" ? "string" : row.kind, title };
}

export function fieldCount(field: FieldSchema): number {
  if (field.type === "array") return fieldCount(field.items);
  if (field.type !== "object") return 0;
  return Object.values(field.properties).reduce((sum, child) => sum + 1 + fieldCount(child), 0);
}

// Validate only additions. Existing keys and titles can predate today's names.
function additions(base: RecordSchema, reserved: readonly string[]) {
  const names = new Set(
    Object.entries(base.properties).map(([key, field]) => comparableName(field.title || key)),
  );
  const blocked = new Set(reserved.map(comparableName));
  return (key: string, title: string) => {
    const name = comparableName(title);
    if (!name) return "empty";
    if (blocked.has(name) || blocked.has(key)) return "reserved";
    if (names.has(name)) return "repeated";
    if (/\p{Cc}/u.test(title)) return "characters";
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
    const key = identifier(row.name, properties);
    const issue = check(key, row.name);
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
  return null;
}
