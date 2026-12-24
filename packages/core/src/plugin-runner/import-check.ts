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

/** False for a number that JavaScript cannot hold: it would be imported as another number. */
const exact = (value: unknown): boolean =>
  typeof value === "number"
    ? Number.isSafeInteger(value) || (Number.isFinite(value) && !Number.isInteger(value))
    : typeof value !== "object" || value === null || Object.values(value).every(exact);

/** The file as text and value. No error leaves here: that of JSON.parse quotes the file. */
export function readImportFile(bytes: Uint8Array) {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const parsed = parseBoundedJson(text);
    if (!("value" in parsed) || !exact(parsed.value)) return undefined;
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
