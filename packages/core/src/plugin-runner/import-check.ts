// SPDX-License-Identifier: AGPL-3.0-only
import { type ManifestImport, parseBoundedJson } from "@weft/plugin-manifest";
import { pluginRecordJson } from "../plugin-context.ts";

const MAX_FINDINGS = 200;
const MAX_VERSION = 2_147_483_647;

/** One line of the explanation: names and numbers only, never text of the file or of the plugin. */
export interface ImportFinding {
  readonly field?: string;
  readonly line?: number;
  readonly code?: string;
}
export interface ImportFindings {
  readonly new: readonly ImportFinding[];
  readonly changed: readonly ImportFinding[];
  readonly refused: readonly ImportFinding[];
}
/** The version of an imported value. A record that no import wrote has none. */
export function importVersion(value: unknown): number | undefined {
  const version = (value as { version?: unknown } | null | undefined)?.version;
  return Number.isInteger(version) && (version as number) >= 1 && (version as number) <= MAX_VERSION
    ? (version as number)
    : undefined;
}

/** A JSON number as sign, digits without outer zeros and power of ten: equal only for equal values. */
function decimal(text: string): string | undefined {
  const parts = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!parts) return undefined;
  const [, sign, whole = "", fraction = "", power = "0"] = parts;
  const digits = whole + fraction;
  let start = 0;
  let end = digits.length;
  while (digits[start] === "0") start++;
  if (start === end) return "0";
  while (digits[end - 1] === "0") end--;
  const exponent = BigInt(power) - BigInt(fraction.length) + BigInt(digits.length - end);
  return `${sign}${digits.slice(start, end)}e${exponent}`;
}

/** The line of the first number that would be saved as another number. The text is valid JSON. */
function inexactLine(text: string): number | undefined {
  // A string is matched whole, so a number inside one is text.
  for (const { 0: token, index } of text.matchAll(/"[^"\\]*(?:\\.[^"\\]*)*"|-?\d[\d.eE+-]*/g))
    if (token[0] !== '"' && decimal(token) !== decimal(JSON.stringify(JSON.parse(token))))
      return text.slice(0, index).split("\n").length;
  return undefined;
}

/**
 * The file as text and value, or the line of a number that Weft cannot keep as it is written.
 * No error leaves here: that of JSON.parse quotes the file.
 */
export function readImportFile(bytes: Uint8Array) {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const parsed = parseBoundedJson(text);
    if (!("value" in parsed)) return undefined;
    const inexact = inexactLine(text);
    if (inexact !== undefined) return { inexact };
    const json = pluginRecordJson(parsed.value);
    const value: unknown = JSON.parse(json);
    const version = importVersion(value);
    if (version === undefined || Array.isArray(value)) return undefined;
    return { text, json, value, version, lines: text.split("\n").length };
  } catch {
    return undefined;
  }
}

/** Keep an answer of the check only when all of it is declared in the card. */
export function readImportFindings(
  raw: unknown,
  kind: Pick<ManifestImport, "fields" | "refusals">,
  lines: number,
): ImportFindings | undefined {
  const object = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  const known = (names: object, name: unknown) =>
    typeof name === "string" && Object.hasOwn(names, name);
  const valid = (entry: unknown, refused: boolean) =>
    object(entry) &&
    Object.keys(entry).every(
      (key) => key === "field" || key === "line" || (refused && key === "code"),
    ) &&
    (refused ? known(kind.refusals, entry.code) : entry.field !== undefined) &&
    (entry.field === undefined || known(kind.fields, entry.field)) &&
    (entry.line === undefined ||
      (Number.isInteger(entry.line) &&
        (entry.line as number) >= 1 &&
        (entry.line as number) <= lines));
  if (!object(raw) || Object.keys(raw).length !== 3) return undefined;
  for (const list of ["new", "changed", "refused"]) {
    const entries = raw[list];
    if (
      !Array.isArray(entries) ||
      entries.length > MAX_FINDINGS ||
      !entries.every((entry) => valid(entry, list === "refused"))
    )
      return undefined;
  }
  return raw as unknown as ImportFindings;
}
