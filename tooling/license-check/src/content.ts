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

/** Why a file may not live in a code-free path, or undefined when it may. */
export function contentProblem(path: string, mode: number): string | undefined {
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
    return structuredProblem(extension, text);
  }
  const magic = IMAGE_MAGIC[extension];
  if (magic) return magic(bytes) ? undefined : "image content does not match its extension";
  return `format "${extension || basename(path)}" is not an allowed inert format`;
}

/**
 * JSON and YAML must parse, must not be shaped like a package or build manifest, and must have
 * one of the approved content shapes:
 * - texts (translations, template wording): objects nested to any depth whose leaves are strings;
 * - records (sample data): a list of objects.
 * Tool configuration is neither (it mixes lists, numbers and booleans in a top-level object), so
 * a build file under a name this list does not know still fails.
 */
function structuredProblem(extension: string, text: string): string | undefined {
  let values: unknown[];
  if (extension === ".json") {
    try {
      values = [JSON.parse(text)];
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
    if (isTexts(value) || isRecords(value)) continue;
    return "not an approved content shape (texts: nested objects of strings; records: a list of objects)";
  }
  return undefined;
}

function isTexts(value: unknown): boolean {
  if (typeof value === "string") return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.values(value).every(isTexts);
}

function isRecords(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every((item) => item !== null && typeof item === "object" && !Array.isArray(item))
  );
}
