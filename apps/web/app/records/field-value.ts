// SPDX-License-Identifier: AGPL-3.0-only
// What a person types in a field, and the JSON that is saved. null is always a field without a
// value: it is never the same as 0, false or an empty text.
import { RecordInputError, type RecordSchemaLimits, recordJsonBytes } from "@weft/core/record-json";
import {
  compareNumbers,
  type FieldSchema,
  type ValueProblem,
  valueProblem,
} from "@weft/core/record-schema";
import type { Locale } from "../../i18n/locale";

export type FieldControlKind = "text" | "number" | "boolean" | "choice" | "json";

export type FieldProblem = {
  readonly code:
    | "required"
    | "short"
    | "long"
    | "number"
    | "integer"
    | "digits"
    | "min"
    | "max"
    | "option"
    | "json"
    | "limit"
    | "few"
    | "many"
    | "unknown"
    | "type";
  readonly limit?: string;
  readonly count?: number;
  /** The part of a list or of a group that is wrong: names, and positions from 1. */
  readonly part?: readonly (string | number)[];
  /** With `type`, what has to be there. */
  readonly kind?: FieldSchema["type"];
};

export type Written = { readonly json: string | null } | { readonly problem: FieldProblem };

export function controlKind(field: FieldSchema): FieldControlKind {
  switch (field.type) {
    case "string":
      return field.enum ? "choice" : "text";
    case "number":
    case "integer":
      return "number";
    case "boolean":
      return "boolean";
    default:
      return "json";
  }
}

const mark = (locale: Locale) => (locale === "it" ? "," : ".");

/** The digits are only copied, so a number of 30 digits stays exact. */
export function localNumber(token: string, locale: Locale): string {
  return token.replace(".", mark(locale));
}

/** The saved JSON as the control shows it. */
export function typedValue(field: FieldSchema, json: string | null, locale: Locale): string | null {
  if (json === null) return null;
  const kind = controlKind(field);
  if (kind === "number") return localNumber(json, locale);
  return kind === "text" ? JSON.parse(json) : json;
}

function numberToken(typed: string, locale: Locale): string | null {
  const match = /^(-?)(\d+)(?:([.,])(\d+))?$/.exec(typed.trim());
  if (!match) return null;
  const [, sign = "", digits = "", separator, decimals = ""] = match;
  const whole = digits.replace(/^0+(?=\d)/, "");
  // "1.000" is a thousand for an Italian reader and one for JSON. Ask instead of guessing.
  if (separator && separator !== mark(locale) && decimals.length === 3 && whole !== "0")
    return null;
  const fraction = decimals.replace(/0+$/, "");
  const token = fraction ? `${whole}.${fraction}` : whole;
  return token === "0" ? token : sign + token;
}

/** The JSON to save, or why the text cannot be saved. It checks what the database checks again. */
export function writtenValue(
  field: FieldSchema,
  typed: string | null,
  limits: RecordSchemaLimits,
  locale: Locale,
): Written {
  const refuse = (code: FieldProblem["code"], limit?: string, count?: number): Written => ({
    problem: { code, ...(limit && { limit }), ...(count !== undefined && { count }) },
  });
  if (typed === null) return { json: null };
  let json = typed;
  if (field.type === "string") {
    if (field.enum) {
      if (!field.enum.some((option) => JSON.stringify(option) === typed)) return refuse("option");
    } else {
      // The database strips control characters from every text.
      const text = typed.replace(/\p{Cc}/gu, "").replace(/[\uD800-\uDFFF]/gu, "\uFFFD");
      const size = [...text].length;
      if (field.minLength && size < Number(field.minLength))
        return refuse("short", String(Number(field.minLength)), size);
      if (field.maxLength && size > Number(field.maxLength))
        return refuse("long", String(Number(field.maxLength)), size);
      json = JSON.stringify(text);
    }
  } else if (field.type === "number" || field.type === "integer") {
    const token = numberToken(typed, locale);
    if (token === null) return refuse("number");
    json = token;
  } else if (field.type === "boolean" && typed !== "true" && typed !== "false") {
    return refuse("option");
  }
  try {
    if (recordJsonBytes(json, limits, "dataBytes") > limits.dataBytes) return refuse("limit");
  } catch (error) {
    if (!(error instanceof RecordInputError)) throw error;
    if (controlKind(field) === "number") return refuse("digits");
    return refuse(error.problem === "limit" ? "limit" : "json");
  }
  if (field.type === "number" || field.type === "integer") {
    if (field.type === "integer" && json.includes(".")) return refuse("integer");
    if (field.minimum && compareNumbers(json, field.minimum, limits) < 0)
      return refuse("min", localNumber(field.minimum, locale));
    if (field.maximum && compareNumbers(json, field.maximum, limits) > 0)
      return refuse("max", localNumber(field.maximum, locale));
  }
  if (controlKind(field) === "json") {
    const problem = valueProblem(field, json, limits);
    if (problem) return { problem: partProblem(field, problem, locale) };
  }
  return { json };
}

/** The same problem with the names that the page shows. */
function partProblem(field: FieldSchema, problem: ValueProblem, locale: Locale): FieldProblem {
  const { path, limit, ...rest } = problem;
  let inner: FieldSchema | undefined = field;
  const part = path.map((step) => {
    if (typeof step === "number") {
      inner = inner?.type === "array" ? inner.items : undefined;
      return step + 1;
    }
    const properties: Record<string, FieldSchema> =
      inner?.type === "object" ? inner.properties : {};
    inner = Object.hasOwn(properties, step) ? properties[step] : undefined;
    return inner?.title || step;
  });
  return { ...rest, part, ...(limit !== undefined && { limit: localNumber(limit, locale) }) };
}
