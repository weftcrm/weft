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
  "json" | "schema" | "data" | "limit" | "name" | "non_additive" | "duplicate";

export class RecordInputError extends Error {
  readonly problem: RecordProblem;

  constructor(problem: RecordProblem) {
    super(`record_${problem}`);
    this.name = "RecordInputError";
    this.problem = problem;
  }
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

  const keys: Set<string>[] = [];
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
        const object = keys.at(-1);
        if (input[next] === ":" && object) {
          if (object.has(string)) throw new RecordInputError("duplicate");
          object.add(string);
        }
      }
      bytes += utf8.encode(JSON.stringify(string)).length;
    } else if ("-0123456789".includes(char)) {
      const start = i++;
      while (i < input.length && NUMBER_CHARS.includes(input.charAt(i))) i++;
      bytes += decimalBytes(input.slice(start, i), limits);
    } else {
      if (rejectDuplicates && char === "{") keys.push(new Set());
      if (rejectDuplicates && char === "}") keys.pop();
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
  return (["json", "schema", "data", "limit", "name", "non_additive"] as const).find(
    (problem) => issue.message === `record_${problem}`,
  );
}
