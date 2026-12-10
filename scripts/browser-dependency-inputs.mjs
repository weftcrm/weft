// SPDX-License-Identifier: AGPL-3.0-only
// The dependency inputs of a checkout under test, and nothing else, for the
// install sandbox of the public browser job (scripts/public-browser-sandbox.sh,
// phase prep). That sandbox reaches the registry and nothing else; what it is
// given is only what `pnpm install --frozen-lockfile` needs to read:
//
// - every package.json of the checkout (never through a link, never inside
//   node_modules or .git), each a JSON object;
// - the root pnpm-lock.yaml, whose config dependencies must be empty: they are
//   code pnpm would load before the install;
// - the root pnpm-workspace.yaml, read here with the trusted `yaml` package and
//   written back as JSON (which is YAML) with only the settings listed in
//   WORKSPACE_SETTINGS. Any other setting (a pnpmfile, config dependencies,
//   startup options, a shell for scripts, patches, …) refuses the checkout, as
//   does a `pnpm` field of the root package.json outside PACKAGE_SETTINGS.
//
// No .npmrc, no pnpmfile, no source file of the checkout reaches the install;
// the rest of the checkout is copied in after it, for the test sandbox, which
// has no network. This file runs from the trusted harness, never from the
// checkout. Exit 0 when the inputs are written, 1 when the checkout is refused
// (nothing is written then). A refusal is one line of printable ASCII with no
// command marker (`::`, `##[`) anywhere in it: a name from the checkout in it
// is quoted, escaped and cut (`shown`), and an error that is not a refusal (a
// parser's, say) is told only as such, never quoted, so nothing in the
// checkout can write a line of its own, or a command, to the Actions log.
//
// Usage: node scripts/browser-dependency-inputs.mjs --from <checkout> --to <new folder>
import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** Settings of pnpm-workspace.yaml the install may read: none runs code. */
export const WORKSPACE_SETTINGS = [
  "packages",
  "catalog",
  "catalogs",
  "overrides",
  "packageExtensions",
  "peerDependencyRules",
  "minimumReleaseAge",
  "minimumReleaseAgeExclude",
  "ignoredOptionalDependencies",
  "supportedArchitectures",
];

/** Keys of a `pnpm` field in the root package.json the install may read. */
export const PACKAGE_SETTINGS = ["overrides", "packageExtensions", "peerDependencyRules"];

/** Limits of the walk and of each file. */
export const LIMITS = {
  entries: 200_000,
  depth: 32,
  manifest: 1024 * 1024,
  lockfile: 64 * 1024 * 1024,
};

const SKIPPED = new Set(["node_modules", ".git"]);

export class Refused extends Error {}

const refuse = (message) => {
  throw new Refused(message);
};

/** How long a name from the checkout may be in a refusal, before it is cut. */
export const SHOWN_LIMIT = 80;

/**
 * A name from the checkout (a key, an importer, a path) as a refusal shows it:
 * cut to SHOWN_LIMIT characters, quoted, and with every character outside
 * printable ASCII escaped (printable: it cannot break the line or start a new
 * one), and so are `:`, `#`, `[` and `]` (command-safe: the Actions runner
 * looks for a command's marker, `::` or `##[`, anywhere in a line, so none
 * may come from the checkout).
 */
export function shown(name) {
  const text = String(name);
  const cut = text.length > SHOWN_LIMIT ? `${text.slice(0, SHOWN_LIMIT)}...` : text;
  return JSON.stringify(cut).replace(
    /[^\x20-\x7e]|[:#[\]]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/** A line as the Actions log may show it: printable ASCII, no `::` or `##[` anywhere in it. */
export function commandSafe(line) {
  return String(line)
    .replace(/[^\x20-\x7e]/g, "?")
    .replaceAll("::", ":?")
    .replaceAll("##[", "#?[");
}

/** At most five names from the checkout, each as `shown` gives it. */
const shownList = (names) =>
  names.length > 5
    ? `${names.slice(0, 5).map(shown).join(", ")} and ${names.length - 5} more`
    : names.map(shown).join(", ");

/** A regular file's bytes, opened without following a link at its last component; undefined when it does not exist. */
function readRegular(path, limit) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    if (error?.code === "ELOOP") refuse(`${shown(path)} is a link`);
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) refuse(`${shown(path)} is not a regular file`);
    if (stat.size > limit) refuse(`${shown(path)} is larger than ${limit} bytes`);
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** The settings of a pnpm-workspace.yaml, as JSON text, or a refusal. */
export function workspaceSettings(text, parse) {
  const settings = parse(text) ?? {};
  if (typeof settings !== "object" || Array.isArray(settings))
    refuse("pnpm-workspace.yaml is not a mapping");
  const unknown = Object.keys(settings).filter((key) => !WORKSPACE_SETTINGS.includes(key));
  if (unknown.length > 0) {
    refuse(
      `pnpm-workspace.yaml has settings the install sandbox does not take: ${shownList(unknown)}`,
    );
  }
  return `${JSON.stringify(settings, null, 2)}\n`;
}

/** A refusal when the lockfile names config dependencies (code pnpm loads before installing). */
export function checkLockfile(text, parseAllDocuments) {
  for (const document of parseAllDocuments(text)) {
    if (document.errors?.length > 0) refuse("pnpm-lock.yaml cannot be read");
    const importers = document.toJSON()?.importers ?? {};
    for (const [name, importer] of Object.entries(importers)) {
      const config = importer?.configDependencies;
      if (
        config !== undefined &&
        (typeof config !== "object" || Object.keys(config ?? {}).length > 0)
      ) {
        refuse(`pnpm-lock.yaml lists config dependencies for ${shown(name)}`);
      }
    }
  }
}

/** A refusal when a package.json is not a JSON object, or the root one has a `pnpm` setting outside PACKAGE_SETTINGS. */
export function checkManifest(text, isRoot, where) {
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch {
    refuse(`${shown(where)} is not JSON`);
  }
  if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) {
    refuse(`${shown(where)} is not a JSON object`);
  }
  if (isRoot && manifest.pnpm !== undefined) {
    const settings = manifest.pnpm;
    const ok = typeof settings === "object" && settings !== null && !Array.isArray(settings);
    const unknown = ok
      ? Object.keys(settings).filter((key) => !PACKAGE_SETTINGS.includes(key))
      : ["pnpm"];
    if (unknown.length > 0) {
      refuse(
        `the root package.json has pnpm settings the install sandbox does not take: ${shownList(unknown)}`,
      );
    }
  }
}

/** Every package.json of the checkout, relative to it, without following a link. */
export function manifests(from) {
  const found = [];
  let entries = 0;
  const walk = (dir, depth) => {
    if (depth > LIMITS.depth)
      refuse(
        `the checkout is deeper than ${LIMITS.depth} folders at ${shown(relative(from, dir))}`,
      );
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      entries += 1;
      if (entries > LIMITS.entries)
        refuse(`the checkout holds more than ${LIMITS.entries} entries`);
      if (SKIPPED.has(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path, depth + 1);
      else if (entry.isFile() && entry.name === "package.json") found.push(relative(from, path));
    }
  };
  walk(from, 0);
  return found.sort();
}

/** Writes the dependency inputs of checkout `from` to the new folder `to`; the paths written. */
export function dependencyInputs(from, to, yaml) {
  const root = resolve(from);
  const out = resolve(to);
  const files = new Map();
  const found = manifests(root);
  if (!found.includes("package.json")) refuse("the checkout has no root package.json");
  for (const path of found) {
    const bytes =
      readRegular(join(root, path), LIMITS.manifest) ?? refuse(`${shown(path)} went away`);
    checkManifest(bytes.toString("utf8"), path === "package.json", path);
    files.set(path, bytes);
  }
  const lockfile =
    readRegular(join(root, "pnpm-lock.yaml"), LIMITS.lockfile) ??
    refuse("the checkout has no pnpm-lock.yaml");
  checkLockfile(lockfile.toString("utf8"), yaml.parseAllDocuments);
  files.set("pnpm-lock.yaml", lockfile);
  const workspace = readRegular(join(root, "pnpm-workspace.yaml"), LIMITS.manifest);
  if (workspace !== undefined) {
    files.set(
      "pnpm-workspace.yaml",
      Buffer.from(workspaceSettings(workspace.toString("utf8"), yaml.parse)),
    );
  }
  mkdirSync(out, { mode: 0o755 });
  try {
    for (const [path, bytes] of files) {
      const dest = join(out, path);
      if (!dest.startsWith(`${out}${sep}`)) refuse(`${shown(path)} is outside the inputs`);
      mkdirSync(dirname(dest), { recursive: true, mode: 0o755 });
      writeFileSync(dest, bytes, { flag: "wx", mode: 0o644 });
    }
  } catch (error) {
    rmSync(out, { recursive: true, force: true });
    throw error;
  }
  return [...files.keys()];
}

/** The trusted `yaml` package, from the harness's own dependencies. */
export function trustedYaml() {
  const here = dirname(fileURLToPath(import.meta.url));
  return createRequire(join(here, "..", "tooling", "test-guards", "package.json"))("yaml");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const from = args[args.indexOf("--from") + 1];
  const to = args[args.indexOf("--to") + 1];
  if (args.length !== 4 || args[0] !== "--from" || args[2] !== "--to" || !from || !to) {
    console.error(
      "usage: node scripts/browser-dependency-inputs.mjs --from <checkout> --to <new folder>",
    );
    process.exit(2);
  }
  try {
    const written = dependencyInputs(from, to, trustedYaml());
    console.log(
      `browser-dependency-inputs: ${written.length} file(s) for the install: the package.json files, pnpm-lock.yaml and the allowed settings of pnpm-workspace.yaml`,
    );
  } catch (error) {
    // A refusal names what the checkout holds only as `shown` gives it; any
    // other error (a parser's, the file system's) may quote the checkout raw,
    // so only its kind is told. Either way, one line of printable ASCII.
    const message =
      error instanceof Refused
        ? `refused: ${error.message}`
        : "refused: the checkout's dependency inputs could not be read";
    console.error(commandSafe(`browser-dependency-inputs: ${message}`));
    process.exit(1);
  }
}
