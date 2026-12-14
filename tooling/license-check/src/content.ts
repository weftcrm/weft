// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from "node:fs";
import { basename, extname } from "node:path";
import { parseAllDocuments } from "yaml";

/**
 * Formats allowed in code-free (CC0 content) paths. Everything else is rejected, so new
 * formats need a deliberate decision. Markup formats (HTML, SVG, XML) are not allowed.
 */
const TEXT_FORMATS = new Set([
  ".md",
  ".txt",
  ".json",
  ".yaml",
  ".yml",
  ".csv",
  ".tsv",
  ".po",
  ".pot",
]);
const IMAGE_MAGIC: Record<string, (bytes: Buffer) => boolean> = {
  ".png": (b) =>
    b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  ".jpg": (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  ".jpeg": (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  ".gif": (b) => b.subarray(0, 4).toString("latin1") === "GIF8",
  ".webp": (b) =>
    b.subarray(0, 4).toString("latin1") === "RIFF" &&
    b.subarray(8, 12).toString("latin1") === "WEBP",
};
const NAMES_WITHOUT_EXTENSION = new Set(["LICENSE"]);
/**
 * Package, workspace and build manifests: package managers and build tools act on them by name
 * (scripts, entry points, plugins), so they are never content, whatever their format.
 */
const MANIFEST_NAMES =
  /^(package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb?|deno\.jsonc?|composer\.json|cargo\.toml|tauri\.conf\.json|(ts|js)config(\..*)?\.json|biome\.jsonc?|turbo\.json|nx\.json|project\.json|vercel\.json|babel\.config\.json|.*\.config\.(json|ya?ml)|taskfile(\.dist)?\.ya?ml|(docker-)?compose(\..*)?\.ya?ml|(bitbucket|azure)-pipelines\.ya?ml|appveyor\.ya?ml|cloudbuild\.ya?ml|buildspec\.ya?ml|serverless\.ya?ml|lefthook\.ya?ml|mkdocs\.ya?ml|chart\.ya?ml|kustomization\.ya?ml|renovate\.json5?|codecov\.ya?ml|action\.ya?ml)$/i;
/**
 * Top-level keys that make a JSON or YAML document act as a package or build manifest, whatever
 * the file is called.
 */
const MANIFEST_KEYS = [
  "scripts",
  "bin",
  "main",
  "exports",
  "imports",
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
  "workspaces",
  "packageManager",
  "compilerOptions",
  "pnpm",
];
/** Active content that Markdown renderers or text viewers could execute. */
const ACTIVE_CONTENT =
  /<\s*(script|iframe|object|embed|svg|math|style|link|meta|base|form)\b|<[^>]*\son[a-z]+\s*=|javascript\s*:|vbscript\s*:|data\s*:\s*text\/html/i;

/** A purpose document may not be larger than the value the core will store. */
export const CONTENT_BYTE_LIMIT = 16384;
/** The only structured schema admitted under content/. Later slices register more beside it. */
export const TAX_REGIME_SCHEMA = "tax.regime@1";

const SHAPE =
  "not an approved content shape (texts: nested objects of strings; purpose: a registered schema document)";
// biome-ignore lint/suspicious/noControlCharactersInRegex: labels must not contain controls.
const CONTROL = /[\u0000-\u001F\u007F]/;
const REGIME_ID = /^[a-z][a-z0-9]{0,15}$/;
const FIELD_ID = /^[a-z][a-z0-9_]{0,31}$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

type PurposeCheck = (value: Record<string, unknown>, contentRelative: string) => string | undefined;

/** Add a schema here. Do not admit a generic list of records again. */
const PURPOSE_SCHEMAS: Readonly<
  Record<string, { readonly purpose: string; readonly check: PurposeCheck }>
> = Object.freeze({
  [TAX_REGIME_SCHEMA]: Object.freeze({ purpose: "tax-regime", check: taxRegimeProblem }),
});

/** Why a file may not live in a code-free path, or undefined when it may. */
export function contentProblem(
  path: string,
  mode: number,
  contentRelativePath = "",
): string | undefined {
  if ((mode & 0o111) !== 0) return "executable file";
  const extension = extname(path).toLowerCase();
  const bytes = readFileSync(path);
  if (extension === "" && NAMES_WITHOUT_EXTENSION.has(basename(path))) return undefined;
  if (bytes.subarray(0, 2).toString("latin1") === "#!") return "script with a shebang";
  const name = basename(path);
  if (name.startsWith(".")) return "hidden files (tool configuration) are not content";
  if (MANIFEST_NAMES.test(name)) return "package or build manifest";
  if (TEXT_FORMATS.has(extension)) {
    const text = bytes.toString("utf8");
    if (text.includes("\u0000")) return "binary data in a text format";
    if (ACTIVE_CONTENT.test(text)) return "active content (script, event handler, embedded markup)";
    return structuredProblem(extension, text, contentRelativePath);
  }
  const magic = IMAGE_MAGIC[extension];
  if (magic) return magic(bytes) ? undefined : "image content does not match its extension";
  return `format "${extension || basename(path)}" is not an allowed inert format`;
}

/**
 * The same admission the licence gate uses, for a value already parsed. Install calls this so a
 * document the gate would refuse is refused again before it is stored. It never throws.
 */
export function admitContentValue(value: unknown, contentRelative: string): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (isPurposeDocument(value)) return purposeProblem(value, contentRelative);
  if (isTexts(value)) return undefined;
  return SHAPE;
}

/** True when a parsed manifest provides tax.regime@1. Anything else is not a tax pack. */
export function manifestProvidesTaxRegime(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const provides = (value as { providesCapabilities?: unknown }).providesCapabilities;
  if (!provides || typeof provides !== "object" || Array.isArray(provides)) return false;
  return (provides as { "tax.regime"?: unknown })["tax.regime"] === "1";
}

/**
 * A tax pack is data. A non-empty actions, jobs or connectors array is executable
 * code and is refused. A pack that provides no tax capability is left alone.
 */
export function taxManifestCodeProblem(value: unknown): string | undefined {
  if (!manifestProvidesTaxRegime(value)) return undefined;
  const card = value as { actions?: unknown; jobs?: unknown; connectors?: unknown };
  const declared = [card.actions, card.jobs, card.connectors].some(
    (entry) => Array.isArray(entry) && entry.length > 0,
  );
  return declared ? "a tax regime pack must not declare executable code" : undefined;
}

/**
 * JSON and YAML must parse, must not be shaped like a package or build manifest, and must be
 * texts or one registered purpose document. A list of records is not a purpose.
 */
function structuredProblem(
  extension: string,
  text: string,
  contentRelative: string,
): string | undefined {
  let values: unknown[];
  if (extension === ".json") {
    try {
      values = [JSON.parse(text) as unknown];
    } catch {
      return "invalid JSON";
    }
  } else if (extension === ".yaml" || extension === ".yml") {
    const documents = parseAllDocuments(text);
    const list = Array.isArray(documents) ? documents : [documents];
    if (list.some((document) => document.errors.length > 0)) return "invalid YAML";
    values = list.map((document) => document.toJS());
  } else {
    return undefined;
  }
  for (const value of values) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const key = MANIFEST_KEYS.find((candidate) => Object.hasOwn(value, candidate));
      if (key) return `shaped like a package or build manifest (top-level "${key}")`;
    }
  }
  for (const value of values) {
    if (value === null || value === undefined) continue;
    if (isPurposeDocument(value) && Buffer.byteLength(text) > CONTENT_BYTE_LIMIT) {
      return "content exceeds 16384 bytes";
    }
    const problem = admitContentValue(value, contentRelative);
    if (problem) return problem;
  }
  return undefined;
}

function isTexts(value: unknown): boolean {
  if (typeof value === "string") return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (isPurposeDocument(value)) return false;
  return Object.values(value).every(isTexts);
}

function isPurposeDocument(value: unknown): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    ("schema" in value || "purpose" in value || "path" in value)
  );
}

function purposeProblem(
  value: Record<string, unknown>,
  contentRelative: string,
): string | undefined {
  const schema = value.schema;
  if (typeof schema !== "string" || !Object.hasOwn(PURPOSE_SCHEMAS, schema)) {
    return "unknown content schema";
  }
  const registered = PURPOSE_SCHEMAS[schema];
  if (!registered) return "unknown content schema";
  if (value.purpose !== registered.purpose) return "content purpose does not match the schema";
  const pathProblem = relativePathProblem(value.path, contentRelative);
  if (pathProblem) return pathProblem;
  return registered.check(value, contentRelative);
}

function relativePathProblem(path: unknown, contentRelative: string): string | undefined {
  if (typeof path !== "string" || typeof contentRelative !== "string") {
    return "content path does not match the file";
  }
  if (
    path.length < 1 ||
    path.length > 120 ||
    path.startsWith("/") ||
    path.includes("\\") ||
    path.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    return "content path does not match the file";
  }
  if (path !== contentRelative) return "content path does not match the file";
  return undefined;
}

const REGIME_KEYS = [
  "categories",
  "currency",
  "document_fields",
  "legal_notes",
  "line_fields",
  "mark",
  "path",
  "purpose",
  "rates",
  "regime_id",
  "rounding",
  "schema",
] as const;

function taxRegimeProblem(value: Record<string, unknown>): string | undefined {
  const keys = Object.keys(value).sort();
  if (keys.length !== REGIME_KEYS.length || keys.some((key, index) => key !== REGIME_KEYS[index])) {
    return keys.length > REGIME_KEYS.length
      ? "tax regime document has an unexpected field"
      : "tax regime document is missing a field";
  }
  if (typeof value.regime_id !== "string" || !REGIME_ID.test(value.regime_id)) {
    return "tax regime regime_id is invalid";
  }
  if (value.mark !== "none" && value.mark !== "unverified") return "tax regime mark is invalid";
  if (value.currency !== "EUR") return "tax regime currency is invalid";
  if (value.rounding !== "half_up") return "tax regime rounding is invalid";
  const categories = categoryProblem(value.categories);
  if (typeof categories === "string") return categories;
  const rates = rateProblem(value.rates, categories);
  if (rates) return rates;
  const lines = idListProblem(value.line_fields, "line_fields");
  if (lines) return lines;
  const documents = idListProblem(value.document_fields, "document_fields");
  if (documents) return documents;
  return noteProblem(value.legal_notes);
}

function categoryProblem(value: unknown): ReadonlySet<string> | string {
  if (!Array.isArray(value) || value.length < 1 || value.length > 32) {
    return "tax regime categories are invalid";
  }
  const ids = new Set<string>();
  for (const category of value) {
    if (!category || typeof category !== "object" || Array.isArray(category)) {
      return "tax regime categories are invalid";
    }
    const record = category as Record<string, unknown>;
    if (Object.keys(record).sort().join() !== "id,label")
      return "tax regime categories are invalid";
    if (typeof record.id !== "string" || !FIELD_ID.test(record.id) || ids.has(record.id)) {
      return "tax regime categories are invalid";
    }
    if (!labels(record.label, 80)) return "tax regime categories are invalid";
    ids.add(record.id);
  }
  return ids;
}

function rateProblem(value: unknown, categories: ReadonlySet<string>): string | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > 64) {
    return "tax regime rates are invalid";
  }
  const ranges = new Map<string, { from: string; to: string }[]>();
  for (const rate of value) {
    if (!rate || typeof rate !== "object" || Array.isArray(rate))
      return "tax regime rates are invalid";
    const record = rate as Record<string, unknown>;
    if (Object.keys(record).sort().join() !== "category,rate_bps,valid_from,valid_to") {
      return "tax regime rates are invalid";
    }
    if (typeof record.category !== "string" || !categories.has(record.category)) {
      return "tax regime rates are invalid";
    }
    if (typeof record.rate_bps !== "number" || !Number.isInteger(record.rate_bps)) {
      return "tax regime rate_bps is not an integer";
    }
    if (record.rate_bps < 0 || record.rate_bps > 10000)
      return "tax regime rate_bps is out of range";
    if (!isDate(record.valid_from)) return "tax regime date is invalid";
    if (record.valid_to !== null && !isDate(record.valid_to)) return "tax regime date is invalid";
    if (typeof record.valid_to === "string" && record.valid_to < record.valid_from) {
      return "tax regime date is invalid";
    }
    const list = ranges.get(record.category) ?? [];
    const next = { from: record.valid_from, to: record.valid_to ?? "9999-12-31" };
    if (list.some((range) => range.from <= next.to && next.from <= range.to)) {
      return "tax regime rates overlap";
    }
    list.push(next);
    ranges.set(record.category, list);
  }
  return undefined;
}

function idListProblem(value: unknown, name: string): string | undefined {
  if (!Array.isArray(value) || value.length > 16) return `tax regime ${name} are invalid`;
  const seen = new Set<string>();
  for (const id of value) {
    if (typeof id !== "string" || !FIELD_ID.test(id) || seen.has(id)) {
      return `tax regime ${name} are invalid`;
    }
    seen.add(id);
  }
  return undefined;
}

function noteProblem(value: unknown): string | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > 8) {
    return "tax regime legal_notes are invalid";
  }
  for (const note of value) {
    if (!labels(note, 400)) return "tax regime legal_notes are invalid";
  }
  return undefined;
}

function labels(value: unknown, max: number): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).sort().join() !== "en,it") return false;
  return [record.en, record.it].every(
    (text) =>
      typeof text === "string" && text.length >= 1 && text.length <= max && !CONTROL.test(text),
  );
}

function isDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = DATE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}
