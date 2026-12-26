// SPDX-License-Identifier: MIT
// Rules of a checked line kind. They are data, not code: the database reads them
// from the signed card and checks every line it saves. Fields are closed lists or
// bounded whole numbers, so a line can never carry free text.
import type { ManifestIssue } from "./errors.ts";

export interface LineName {
  readonly it: string;
  readonly en: string;
}

export interface LineField {
  readonly key: string;
  readonly name: LineName;
  /** Closed list: stored value to printed name. */
  readonly values?: Readonly<Record<string, LineName>>;
  /** Whole number between min and max, both included. */
  readonly min?: number;
  readonly max?: number;
}

/** Allowed values of a list field, or an included range of a number field. */
export type LineWhen = Readonly<
  Record<string, { readonly in?: readonly string[]; readonly min?: number; readonly max?: number }>
>;

export interface LineRow {
  readonly when: LineWhen;
  /**
   * open: kept in a draft only. withdrawn: refused, before any other row. production: the customer
   * can sign, the text says "to complete" for the part, and the supplier document waits.
   */
  readonly is?: "open" | "withdrawn" | "production";
}

export interface LineCheck {
  readonly name: LineName;
  /** Printed text. {key} stands for a field of the line. */
  readonly text: LineName;
  readonly fields: readonly LineField[];
  /** The fields that name the article of the price list. */
  readonly item: readonly string[];
  readonly customSize?: {
    readonly group: string;
    readonly baseItem: Readonly<
      Record<
        string,
        {
          readonly ranges: readonly { readonly min: number; readonly max: number }[];
          readonly ceil: readonly number[];
          readonly cap?: number;
        }
      >
    >;
  };
  readonly parts?: {
    readonly names: Readonly<Record<string, LineName>>;
    readonly fields: readonly LineField[];
    /** Which parts a line has. */
    readonly layouts: readonly { readonly parts: readonly string[]; readonly when: LineWhen }[];
  };
  /** Allowed rows: one per part, or one for the line when it has no parts. */
  readonly rows: readonly LineRow[];
}

const END = "(?![\\s\\S])";
const LABEL = "[^<>{}\\x00-\\x1f\\x7f-\\x9f\\u2028\\u2029]*";
const label = {
  type: "string",
  minLength: 1,
  maxLength: 40,
  pattern: `^(?=.*\\S)${LABEL}${END}`,
} as const;
const key = {
  type: "string",
  minLength: 1,
  maxLength: 32,
  pattern: `^[a-z][a-z0-9_]*${END}`,
} as const;
const name = {
  type: "object",
  additionalProperties: false,
  required: ["it", "en"],
  properties: { it: label, en: label },
} as const;
const template = {
  type: "string",
  minLength: 1,
  maxLength: 120,
  pattern: `^(?=.*\\S)(?:[^<>{}\\x00-\\x1f\\x7f-\\x9f\\u2028\\u2029]|\\{[a-z][a-z0-9_]*\\})*${END}`,
} as const;
const number = { type: "integer", minimum: 0, maximum: 1_000_000 } as const;
const keys = { type: "array", minItems: 1, maxItems: 32, uniqueItems: true, items: key } as const;
const names = {
  type: "object",
  maxProperties: 32,
  propertyNames: key,
  additionalProperties: name,
} as const;
const fields = {
  type: "array",
  minItems: 1,
  maxItems: 12,
  items: {
    type: "object",
    additionalProperties: false,
    required: ["key", "name"],
    properties: { key, name, values: names, min: number, max: number },
  },
} as const;
const when = {
  type: "object",
  maxProperties: 24,
  propertyNames: key,
  additionalProperties: {
    type: "object",
    additionalProperties: false,
    properties: { in: keys, min: number, max: number },
  },
} as const;

export const LINE_CHECK_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["name", "text", "fields", "item", "rows"],
  properties: {
    name,
    text: {
      type: "object",
      additionalProperties: false,
      required: ["it", "en"],
      properties: { it: template, en: template },
    },
    fields,
    item: keys,
    customSize: {
      type: "object",
      additionalProperties: false,
      required: ["group", "baseItem"],
      properties: {
        group: key,
        baseItem: {
          type: "object",
          minProperties: 1,
          maxProperties: 12,
          propertyNames: key,
          additionalProperties: {
            type: "object",
            additionalProperties: false,
            required: ["ranges", "ceil"],
            properties: {
              ranges: {
                type: "array",
                minItems: 1,
                maxItems: 32,
                items: {
                  type: "object",
                  additionalProperties: false,
                  required: ["min", "max"],
                  properties: { min: number, max: number },
                },
              },
              ceil: { type: "array", minItems: 1, maxItems: 128, items: number, uniqueItems: true },
              cap: number,
            },
          },
        },
      },
    },
    parts: {
      type: "object",
      additionalProperties: false,
      required: ["names", "fields", "layouts"],
      properties: {
        names,
        fields,
        layouts: {
          type: "array",
          minItems: 1,
          maxItems: 16,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["parts", "when"],
            properties: { parts: { ...keys, maxItems: 8 }, when },
          },
        },
      },
    },
    rows: {
      type: "array",
      minItems: 1,
      maxItems: 64,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["when"],
        properties: { when, is: { enum: ["open", "withdrawn", "production"] } },
      },
    },
  },
} as const;

/** The longest text a quote line keeps. */
const MAX_TEXT = 500;

/** What the text of a line says for a part that is open for production. As in weft.line_check. */
export const TO_COMPLETE: LineName = { it: "da completare", en: "to complete" };

/** The form in which a line's text is saved and compared: weft.quote_line_text in the database. */
export const lineText = (text: string): string => text.replace(/^ +| +$/g, "");

function validField(field: LineField): boolean {
  const { min, max } = field;
  if (field.values)
    return min === undefined && max === undefined && Object.keys(field.values).length > 0;
  return min !== undefined && max !== undefined && min <= max;
}

function validWhen(conditions: LineWhen, known: ReadonlyMap<string, LineField>): boolean {
  return Object.entries(conditions).every(([field, rule]) => {
    const found = known.get(field);
    if (!found) return false;
    const { min, max } = rule;
    if (found.values) {
      const { values } = found;
      return (
        min === undefined &&
        max === undefined &&
        rule.in?.every((value) => Object.hasOwn(values, value))
      );
    }
    return (
      rule.in === undefined &&
      min !== undefined &&
      max !== undefined &&
      min <= max &&
      min >= (found.min ?? 0) &&
      max <= (found.max ?? 0)
    );
  });
}

/** Links between the sections, which the JSON shape cannot say. */
export function checkLineRules(check: LineCheck, path: string): ManifestIssue | undefined {
  const refused = (at: string): ManifestIssue => ({ code: "value", path: `${path}.${at}` });
  const line = new Map(check.fields.map((field) => [field.key, field]));
  const parts = check.parts;
  const all = new Map([...line, ...(parts?.fields ?? []).map((f) => [f.key, f] as const)]);
  if (
    line.size !== check.fields.length ||
    all.size !== check.fields.length + (parts?.fields.length ?? 0) ||
    all.has("parts") ||
    all.has("part") ||
    ![...all.values()].every(validField)
  )
    return refused("fields");
  if (!check.item.every((field) => line.has(field))) return refused("item");
  for (const [field, rule] of Object.entries(check.customSize?.baseItem ?? {})) {
    const found = line.get(field);
    const { ranges, ceil, cap } = rule;
    if (
      !found ||
      found.values ||
      !check.item.includes(field) ||
      ranges.some(
        ({ min, max }, i) =>
          min > max ||
          min < (found.min ?? 0) ||
          max > (found.max ?? 0) ||
          min <= (ranges[i - 1]?.max ?? -1),
      ) ||
      ceil.some(
        (n, i) => n <= (ceil[i - 1] ?? -1) || !ranges.some(({ min, max }) => n >= min && n <= max),
      ) ||
      (cap !== undefined && cap !== ceil.at(-1))
    )
      return refused(`customSize.baseItem.${field}`);
  }
  for (const locale of ["it", "en"] as const)
    if ([...check.text[locale].matchAll(/\{([^}]+)\}/g)].some(([, field]) => !line.has(`${field}`)))
      return refused(`text.${locale}`);
  if (
    parts?.layouts.some(
      (layout) =>
        !layout.parts.every((part) => Object.hasOwn(parts.names, part)) ||
        !validWhen(layout.when, line),
    )
  )
    return refused("parts.layouts");
  if (!check.rows.every((row) => validWhen(row.when, all))) return refused("rows");
  // Product, size and price belong to the line, and they are signed. Only a part can wait.
  const production = check.rows.some((row) => row.is === "production");
  if (production && !parts) return refused("rows");
  // The database composes this text: refuse here a card whose text could not be saved. This is
  // the whole sentence, with the longest value in every place, in the form that the save keeps.
  const size = (text: string) => [...text].length;
  const longest = (texts: string[]) =>
    texts.reduce((best, text) => (size(text) > size(best) ? text : best), "");
  for (const locale of ["it", "en"] as const) {
    const value = (field?: LineField) =>
      "x".repeat(
        size(longest(Object.values(field?.values ?? {}).map((name) => name[locale]))) ||
          `${field?.max}`.length,
      );
    const bits = [
      ...(parts?.fields.map(value) ?? []),
      ...(production ? [TO_COMPLETE[locale]] : []),
    ].join(" · ");
    const tails = parts?.layouts.map((layout) =>
      layout.parts.map((part) => `; ${parts.names[part]?.[locale]}: ${bits}`).join(""),
    );
    const head = check.text[locale].replace(/\{([^}]+)\}/g, (_, field: string) =>
      value(line.get(field)),
    );
    const suffix = check.customSize
      ? (locale === "it" ? " · misura fuori serie " : " · custom size ") +
        check.item
          .filter((k) => Object.hasOwn(check.customSize?.baseItem ?? {}, k))
          .map((k) => value(line.get(k)))
          .join(" × ")
      : "";
    if (size(lineText(head + longest(tails ?? [])) + suffix) > MAX_TEXT)
      return refused(`text.${locale}`);
  }
  return undefined;
}
