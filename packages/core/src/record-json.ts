// SPDX-License-Identifier: AGPL-3.0-only

export interface RecordJsonLimits {
  readonly schemaBytes: number;
  readonly dataBytes: number;
  readonly jsonDepth: number;
  readonly jsonInputFactor: number;
  readonly numericIntegerDigits: number;
  readonly numericScale: number;
}

export interface RecordSchemaLimits extends RecordJsonLimits {
  readonly fields: number;
  readonly depth: number;
}

export type RecordProblem =
  | "json"
  | "schema"
  | "data"
  | "limit"
  | "name"
  | "name_taken"
  | "name_reserved"
  | "non_additive"
  | "duplicate"
  | "conflict";

export class RecordInputError extends Error {
  readonly problem: RecordProblem;

  constructor(problem: RecordProblem, path?: string) {
    super(`record_${problem}${path ? ` at ${path}` : ""}`);
    this.name = "RecordInputError";
    this.problem = problem;
  }
}

// The database writes out the same characters: weft.record_type_name_clean.
const SPACES = /[\t-\r\u0085\p{Zs}\u2028\u2029]+/gu;
const UNSEEN =
  /(?![\t-\r\u0085])\p{Cc}|\u034f|[\u00ad\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufeff\uffa0\ufff0-\ufffb\u{1bca0}-\u{1bca3}\u{1d173}-\u{1d17a}\u{e0000}-\u{e00ff}\u{e01f0}-\u{e0fff}]/gu;

/**
 * The name of a type or a field as it is shown and saved: single spaces, and nothing that cannot
 * be seen. The joiners and the variation selectors stay, because they change how their neighbours
 * look. weft.record_type_name_clean does the same.
 */
export function cleanRecordName(name: string): string {
  return name
    .replace(UNSEEN, "")
    .replace(SPACES, " ")
    .replace(/^ +| +$/g, "");
}

type Fields = Readonly<Record<string, { readonly title?: string | undefined }>>;

/**
 * The key of the first new field whose name has a character that nobody sees. The published fields
 * stay as they are, and so do the names inside a group or a list. The core refuses such a field in
 * every definition that the company writes, and the page says it first.
 */
export function unseenField(published: Fields | undefined, next: Fields): string | undefined {
  return Object.keys(next).find(
    (key) =>
      !(published && Object.hasOwn(published, key)) &&
      (next[key]?.title ?? key).search(UNSEEN) !== -1,
  );
}

// The combining marks of the Latin alphabet, on its letters. For example, か and が stay distinct.
// weft.record_type_name_key has the same ranges.
const LATIN_MARKS =
  /([a-z\u00c0-\u02af\u1d00-\u1dbf\u1e00-\u1eff\u2c60-\u2c7f\ua720-\ua7ff\uab30-\uab6f])[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2f]+/gu;
const JOINERS = /\u200c|\u200d|[\u180b-\u180d\u180f\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/gu;

/** Two names with the same key read as the same one. weft.record_type_name_key does the same. */
export function recordNameKey(name: string): string {
  return cleanRecordName(
    cleanRecordName(name)
      .replace(JOINERS, "")
      .normalize("NFKC")
      .toLowerCase()
      .normalize("NFD")
      .replace(LATIN_MARKS, "$1"),
  );
}

const utf8 = new TextEncoder();
const JSON_SPACES = " \r\n\t";
const NUMBER_CHARS = "0123456789.+-eE";

function decimalBytes(token: string, limits: RecordJsonLimits): number {
  const [mantissa = "", exp = "0"] = token.split(/[eE]/);
  const exponent = Number(exp);
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > limits.numericIntegerDigits) {
    throw new RecordInputError("json");
  }

  const negative = mantissa.startsWith("-");
  const [whole = "", fraction = ""] = (negative ? mantissa.slice(1) : mantissa).split(".");
  const scale = fraction.length - exponent;
  const significant = (whole + fraction).replace(/^0+/, "");
  const integerDigits = significant.length - scale;
  if (
    scale > limits.numericScale ||
    (significant.length !== 0 && integerDigits > limits.numericIntegerDigits)
  ) {
    throw new RecordInputError("json");
  }
  if (significant.length === 0) return 1;

  let last = significant.length;
  while (significant[last - 1] === "0") last--;
  const decimals = Math.max(0, last - integerDigits);
  return Number(negative) + Math.max(1, integerDigits) + (decimals > 0 ? 1 + decimals : 0);
}

/** Counts compact UTF-8 JSON from source number tokens. */
export function recordJsonBytes(
  raw: string,
  limits: RecordJsonLimits,
  kind: "schemaBytes" | "dataBytes",
  rejectDuplicates = false,
): number {
  const inputLimit = limits[kind] * limits.jsonInputFactor;
  // CRLF normalization can remove at most half the source characters.
  if (raw.length > 2 * inputLimit) throw new RecordInputError("limit");
  const input = raw.replace(/\r\n?/g, "\n");
  if (utf8.encode(input).length > inputLimit) {
    throw new RecordInputError("limit");
  }
  // Check syntax only. The token walk below reads numbers from the source.
  try {
    JSON.parse(input);
  } catch {
    throw new RecordInputError("json");
  }

  const stack: { path: string; keys?: Set<string>; key: string; index: number }[] = [];
  function nextPath() {
    const parent = stack.at(-1);
    if (!parent) return "$";
    return parent.keys
      ? `${parent.path}[${JSON.stringify(parent.key)}]`
      : `${parent.path}[${parent.index}]`;
  }
  let bytes = 0;
  let depth = 0;
  for (let i = 0; i < input.length; ) {
    const char = input.charAt(i);
    if (JSON_SPACES.includes(char)) {
      i++;
      continue;
    }
    // A closing delimiter is part of its container, not a child value.
    if (depth >= limits.jsonDepth && char !== "]" && char !== "}" && char !== ":" && char !== ",") {
      throw new RecordInputError("limit");
    }
    if (char === '"') {
      const start = i++;
      while (input.charAt(i) !== '"') i += input.charAt(i) === "\\" ? 2 : 1;
      const string: string = JSON.parse(input.slice(start, ++i));
      if (string.includes("\0") || /[\uD800-\uDFFF]/u.test(string))
        throw new RecordInputError("json");
      if (rejectDuplicates) {
        let next = i;
        while (next < input.length && JSON_SPACES.includes(input.charAt(next))) next++;
        const object = stack.at(-1);
        if (input[next] === ":" && object?.keys) {
          object.key = string;
          if (object.keys.has(string)) throw new RecordInputError("duplicate", nextPath());
          object.keys.add(string);
        }
      }
      bytes += utf8.encode(JSON.stringify(string)).length;
    } else if ("-0123456789".includes(char)) {
      const start = i++;
      while (i < input.length && NUMBER_CHARS.includes(input.charAt(i))) i++;
      bytes += decimalBytes(input.slice(start, i), limits);
    } else {
      if (rejectDuplicates) {
        const parent = stack.at(-1);
        if (char === "{" || char === "[") {
          stack.push({
            path: nextPath(),
            key: "",
            index: 0,
            ...(char === "{" && { keys: new Set<string>() }),
          });
        } else if (char === "}" || char === "]") stack.pop();
        else if (char === "," && parent) parent.index++;
      }
      if (char === "[" || char === "{") depth++;
      else if (char === "]" || char === "}") depth--;
      bytes++;
      i++;
    }
  }
  return bytes;
}

export function recordProblemFromDatabase(error: unknown): RecordProblem | undefined {
  const issue = error as { code?: string; message?: string; hint?: string } | null;
  if (issue?.code === "54000" || issue?.code === "54001") return "limit";
  if (issue?.code !== "22023") return undefined;
  if (issue.message === "record_data" && issue.hint === "record_duplicate") return "duplicate";
  if (issue.message === "record_name" && issue.hint === "record_name_taken") return "name_taken";
  if (issue.message === "record_name" && issue.hint === "record_name_reserved")
    return "name_reserved";
  return (["json", "schema", "data", "limit", "name", "non_additive", "conflict"] as const).find(
    (problem) => issue.message === `record_${problem}`,
  );
}
