// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { parseAllDocuments } from "yaml";
import { matchPolicy, type Policy } from "./policy.ts";
import { isSatisfiedBy, parseSpdx } from "./spdx.ts";
import { GNU_COPYLEFT_TITLE } from "./texts.ts";

/** Licences that MIT code may incorporate from repository paths. */
export const MIT_COMPATIBLE_POLICY = new Set(["MIT", "CC0-1.0"]);

/** Third-party licences that MIT packages may depend on. Anything else fails. */
export const PERMISSIVE_LICENSES = new Set([
  "MIT",
  "MIT-0",
  "ISC",
  "0BSD",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "Apache-2.0",
  "Zlib",
  "Unlicense",
  "CC0-1.0",
  "BlueOak-1.0.0",
  "Python-2.0",
  "CC-BY-4.0",
]);
export const PERMISSIVE_EXCEPTIONS = new Set(["LLVM-exception"]);

export type Manifest = Record<string, unknown>;

export function readManifest(path: string): Manifest {
  return JSON.parse(readFileSync(path, "utf8")) as Manifest;
}

/** The licence of a manifest as one SPDX expression; legacy arrays are combined with AND. */
export function manifestLicense(manifest: Manifest): string | undefined {
  const value = manifest.license ?? manifest.licenses;
  const typeOf = (item: unknown) =>
    typeof item === "string" ? item : String((item as { type?: unknown } | null)?.type ?? "");
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.length > 0) {
    return value.map((item) => `(${typeOf(item)})`).join(" AND ");
  }
  if (value && typeof value === "object") return typeOf(value);
  return undefined;
}

/** Package metadata from the registry, for locked packages that are not installed here. */
export type RegistryLookup = (name: string, version: string) => Promise<Manifest>;

/** True when npm or pnpm offline mode is set (`--offline` or `npm_config_offline`). */
export function offlineMode(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.npm_config_offline ?? env.NPM_CONFIG_OFFLINE ?? "";
  return value !== "" && value !== "false" && value !== "0";
}

export const npmRegistryLookup: RegistryLookup = async (name, version) => {
  if (offlineMode()) {
    // No verified metadata cache exists, so offline mode fails at once instead of fetching.
    throw new Error("offline mode is set (npm_config_offline), so the registry is not contacted");
  }
  const registry = (process.env.npm_config_registry ?? "https://registry.npmjs.org/").replace(
    /\/?$/,
    "/",
  );
  const response = await fetch(
    `${registry}${name.replace("/", "%2f")}/${encodeURIComponent(version)}`,
    {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(20_000),
    },
  );
  if (!response.ok) throw new Error(`registry answered ${response.status}`);
  return (await response.json()) as Manifest;
};

interface LockImporter {
  [field: string]: Record<string, { specifier: string; version: string }> | undefined;
}

interface Lockfile {
  importers: Record<string, LockImporter>;
  packages: Record<string, Record<string, unknown>>;
  snapshots: Record<string, Record<string, Record<string, string> | boolean | unknown>>;
}

/** Reads pnpm-lock.yaml (v9; with pnpm's leading environment document, the last one wins). */
export function readLockfile(root: string): Lockfile | undefined {
  const path = join(root, "pnpm-lock.yaml");
  if (!existsSync(path)) return undefined;
  const documents = parseAllDocuments(readFileSync(path, "utf8"));
  const list = Array.isArray(documents) ? documents : [documents];
  const data = list
    .map((document) => document.toJS() as Partial<Lockfile> | null)
    .filter((value): value is Partial<Lockfile> => !!value?.importers)
    .pop();
  if (!data) return undefined;
  return {
    importers: data.importers ?? {},
    packages: data.packages ?? {},
    snapshots: (data.snapshots ?? {}) as Lockfile["snapshots"],
  };
}

export interface DependencyContext {
  repoRoot: string;
  policy: Policy;
  errors: string[];
  lockfile: Lockfile | undefined;
  registry: RegistryLookup;
  /** Registry checks collected during the walk, run afterwards. */
  pending: { name: string; version: string; integrity: string; via: string }[];
}

function rel(context: DependencyContext, path: string): string {
  return relative(context.repoRoot, path).split(sep).join("/") || ".";
}

function insideRepoSource(context: DependencyContext, path: string): boolean {
  const relPath = relative(context.repoRoot, path);
  return !relPath.startsWith("..") && !relPath.split(sep).includes("node_modules");
}

/** The real directory linked as node_modules/<name> from a directory or one of its parents. */
function findInstalled(fromDir: string, name: string): string | undefined {
  let dir = fromDir;
  while (true) {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate);
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function licenseFilesOf(dir: string): string[] {
  return readdirSync(dir).filter(
    (entry) => /^(licen[cs]e|copying|notice)/i.test(entry) && statSync(join(dir, entry)).isFile(),
  );
}

/** Errors for a licence expression that is missing, invalid or not permissive. */
export function licenseProblem(expression: string | undefined, label: string): string | undefined {
  if (!expression) return `dependency ${label} declares no licence (cannot verify)`;
  try {
    if (isSatisfiedBy(parseSpdx(expression), PERMISSIVE_LICENSES, PERMISSIVE_EXCEPTIONS))
      return undefined;
    return `dependency ${label} is licensed "${expression}", not an allowed permissive licence`;
  } catch {
    return `dependency ${label} has licence "${expression}", not a valid SPDX expression (cannot verify)`;
  }
}

/** Checks an installed third-party package: manifest licence and licence files. */
function verifyInstalled(context: DependencyContext, dir: string, via: string): Manifest {
  const manifest = readManifest(join(dir, "package.json"));
  const label = `${String(manifest.name ?? rel(context, dir))}@${String(manifest.version ?? "?")}`;
  const problem = licenseProblem(manifestLicense(manifest), label);
  if (problem) context.errors.push(`${via}: ${problem}`);
  for (const file of licenseFilesOf(dir)) {
    if (GNU_COPYLEFT_TITLE.test(readFileSync(join(dir, file), "utf8"))) {
      context.errors.push(`${via}: dependency ${label} ships a GNU copyleft licence in ${file}`);
    }
  }
  return manifest;
}

/** "1.2.3(peer@1)" becomes "1.2.3". */
function basePart(version: string): string {
  const index = version.indexOf("(");
  return index === -1 ? version : version.slice(0, index);
}

/** Splits a locked reference into the real package name and its locked version. */
function lockedTarget(alias: string, version: string): { name: string; version: string } {
  const aliasMatch = /^(@?[^@(]+)@(.+)$/.exec(version);
  if (aliasMatch?.[1] && aliasMatch[2] && !/^(file|link|https?|git)/.test(version)) {
    return { name: aliasMatch[1], version: aliasMatch[2] };
  }
  return { name: alias, version };
}

const RUNTIME_FIELDS = ["dependencies", "optionalDependencies", "peerDependencies"] as const;

function specEntries(manifest: Manifest, field: string): [string, string][] {
  const value = manifest[field];
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  return Object.entries(value as Record<string, unknown>).map(([name, spec]) => [
    name,
    String(spec),
  ]);
}

/**
 * Verifies the dependency graph of an MIT package from pnpm-lock.yaml. With `only`, verifies
 * the graph of that one runtime dependency of any package the same way: an AGPL package uses
 * it for a part that must stay permissive (the print renderer of S38). The lockfile entry must
 * match package.json. Every locked runtime package (dependencies, optional and peer, and all
 * their locked dependencies and optional variants, installed here or not) must have a
 * verifiable permissive licence: installed packages through the real installed link (whose
 * name and version must match the lockfile), absent registry packages through registry
 * metadata, absent non-registry packages fail. Installed non-registry packages (file archives,
 * git, URLs) fail too: nothing ties the installed copy to the lock. Workspace links must point
 * to MIT or CC0 paths and the installed link must be the locked one. Optional peers of the MIT
 * workspace packages must be locked.
 * devDependencies are checked one level deep (they never ship).
 */
export function checkMitPackageGraph(
  context: DependencyContext,
  packageDir: string,
  only?: string,
): void {
  const top = rel(context, packageDir);
  const lockfile = context.lockfile;
  if (!lockfile) {
    context.errors.push(
      `${top}: pnpm-lock.yaml is missing or unreadable; dependencies cannot be verified`,
    );
    return;
  }
  const visited = new Set<string>();

  const visitImporter = (importerDir: string, via: string) => {
    const key = rel(context, importerDir);
    if (visited.has(`importer:${key}`)) return;
    visited.add(`importer:${key}`);
    const importer = lockfile.importers[key];
    const manifest = readManifest(join(importerDir, "package.json"));
    if (!importer) {
      context.errors.push(`${via}: pnpm-lock.yaml has no entry for ${key}; run pnpm install`);
      return;
    }
    const isTop = importerDir === packageDir;
    const fields =
      isTop && only === undefined
        ? [...RUNTIME_FIELDS, "devDependencies" as const]
        : RUNTIME_FIELDS;
    if (
      isTop &&
      only !== undefined &&
      !specEntries(manifest, "dependencies").some(([n]) => n === only)
    ) {
      context.errors.push(`${via}: ${only} is not a runtime dependency of ${key}`);
      return;
    }
    const meta = (manifest.peerDependenciesMeta ?? {}) as Record<string, { optional?: boolean }>;
    for (const field of fields) {
      for (const [name, spec] of specEntries(manifest, field)) {
        if (isTop && only !== undefined && name !== only) continue;
        const locked =
          importer[field]?.[name] ??
          (field === "peerDependencies"
            ? (importer.dependencies?.[name] ?? importer.optionalDependencies?.[name])
            : undefined);
        const where = `${via} -> ${name}${field === "devDependencies" ? " (devDependencies)" : ""}`;
        if (!locked) {
          if (field === "peerDependencies" && meta[name]?.optional === true) {
            // Workspace MIT packages ship, so every peer they declare, optional or not, must be
            // locked here (as a devDependency) for its licence to be checked. What a consumer
            // installs under that name later is the consumer's choice and outside this gate.
            const installed = findInstalled(importerDir, name);
            context.errors.push(
              installed
                ? `${where}: optional peer is installed at ${rel(context, installed)} but not in pnpm-lock.yaml, so its licence cannot be verified`
                : `${where}: optional peer is not in pnpm-lock.yaml; add it as a devDependency so its licence is checked`,
            );
            continue;
          }
          context.errors.push(`${where}: not in pnpm-lock.yaml; run pnpm install`);
          continue;
        }
        if (field !== "peerDependencies" && locked.specifier !== spec) {
          context.errors.push(
            `${where}: pnpm-lock.yaml locks "${locked.specifier}" but package.json says "${spec}"`,
          );
        }
        visitLocked(name, locked.version, importerDir, where, field !== "devDependencies");
      }
    }
    for (const field of Object.keys(importer)) {
      if (isTop && only !== undefined) break;
      for (const name of Object.keys(importer[field] ?? {})) {
        const declared = fields.some((f) => specEntries(manifest, f).some(([n]) => n === name));
        if (!declared && (isTop || field !== "devDependencies")) {
          context.errors.push(
            `${via}: pnpm-lock.yaml lists ${name} (${field}) that package.json does not declare`,
          );
        }
      }
    }
  };

  const visitLocked = (
    alias: string,
    version: string,
    parentDir: string | undefined,
    via: string,
    recurse: boolean,
  ) => {
    if (version.startsWith("link:")) {
      const target = resolve(parentDir ?? context.repoRoot, version.slice("link:".length));
      if (!existsSync(join(target, "package.json"))) {
        context.errors.push(`${via}: linked path ${version} does not exist`);
        return;
      }
      const real = realpathSync(target);
      if (!insideRepoSource(context, real)) {
        context.errors.push(`${via}: linked path ${version} is outside the repository sources`);
        return;
      }
      // What Node loads is the installed link, so it must be the locked target.
      const installedLink = parentDir ? findInstalled(parentDir, alias) : undefined;
      if (installedLink && installedLink !== real) {
        context.errors.push(
          `${via}: installed link points to ${rel(context, installedLink)}, but pnpm-lock.yaml links ${rel(context, real)}; run pnpm install --frozen-lockfile`,
        );
        return;
      }
      const license = matchPolicy(context.policy, rel(context, real)).license;
      if (!MIT_COMPATIBLE_POLICY.has(license)) {
        context.errors.push(`${via}: depends on ${rel(context, real)}, which is ${license}`);
        return;
      }
      if (recurse) visitImporter(real, via);
      return;
    }

    const target = lockedTarget(alias, version);
    const snapshotKey = `${target.name}@${target.version}`;
    const packageKey = `${target.name}@${basePart(target.version)}`;
    const metadata = lockfile.packages[packageKey];
    if (!metadata) {
      context.errors.push(`${via}: ${packageKey} is not in pnpm-lock.yaml packages`);
      return;
    }
    const installed = parentDir ? findInstalled(parentDir, alias) : undefined;
    const visitKey = `${snapshotKey}|${installed ?? "absent"}`;
    if (visited.has(visitKey)) return;
    visited.add(visitKey);

    if (installed && insideRepoSource(context, installed)) {
      // A locked package installed as a link into the sources (file: directory dependency).
      const license = matchPolicy(context.policy, rel(context, installed)).license;
      if (!MIT_COMPATIBLE_POLICY.has(license)) {
        context.errors.push(`${via}: depends on ${rel(context, installed)}, which is ${license}`);
        return;
      }
    } else if (installed && !/^\d/.test(basePart(target.version))) {
      // File archives, git and URL sources carry no registry identity to compare the installed
      // copy with, so a same-name package could stand in for them. MIT packages may use only
      // registry packages and workspace links.
      context.errors.push(
        `${via}: ${target.name} is locked from a non-registry source (${basePart(target.version)}); MIT packages may depend only on registry packages and workspace links`,
      );
      return;
    } else if (installed) {
      const manifest = verifyInstalled(context, installed, via);
      if (manifest.name !== target.name) {
        context.errors.push(
          `${via}: installed package is ${String(manifest.name)}, pnpm-lock.yaml locks ${target.name}`,
        );
      }
      const lockedVersion = basePart(target.version);
      if (manifest.version !== lockedVersion) {
        context.errors.push(
          `${via}: installed ${target.name}@${String(manifest.version)} differs from locked ${lockedVersion}; run pnpm install --frozen-lockfile`,
        );
      }
      for (const name of [
        ...((manifest.bundledDependencies ?? manifest.bundleDependencies ?? []) as string[]),
      ]) {
        const bundled = findInstalled(installed, name);
        if (!bundled) context.errors.push(`${via} -> ${name} (bundled): not found, cannot verify`);
        else verifyInstalled(context, bundled, `${via} -> ${name} (bundled)`);
      }
    } else {
      const resolution = (metadata.resolution ?? {}) as Record<string, unknown>;
      const fromRegistry =
        typeof resolution.integrity === "string" &&
        resolution.tarball === undefined &&
        resolution.directory === undefined &&
        resolution.repo === undefined &&
        /^\d/.test(basePart(target.version));
      if (!fromRegistry) {
        context.errors.push(
          `${via}: ${packageKey} is locked but not installed and not a registry package; its licence cannot be verified`,
        );
      } else {
        context.pending.push({
          name: target.name,
          version: basePart(target.version),
          integrity: resolution.integrity as string,
          via,
        });
      }
      if (metadata.bundledDependencies) {
        context.errors.push(
          `${via}: ${packageKey} bundles dependencies that cannot be verified while it is absent`,
        );
      }
    }

    if (!recurse) return;
    const snapshot = lockfile.snapshots[snapshotKey] ?? {};
    if (installed && !insideRepoSource(context, installed)) {
      compareInstalledEdges(context, installed, snapshot, snapshotKey, via);
    }
    for (const field of ["dependencies", "optionalDependencies"] as const) {
      const deps = snapshot[field];
      if (!deps || typeof deps !== "object") continue;
      for (const [name, depVersion] of Object.entries(deps as Record<string, string>)) {
        visitLocked(name, String(depVersion), installed, `${via} -> ${name}`, true);
      }
    }
  };

  visitImporter(packageDir, top);
}

/**
 * The runtime dependencies an installed package declares must be the ones its lock snapshot
 * lists, so a package cannot load a child that the lockfile walk never visits. Peers missing
 * from the snapshot pass only when nothing is installed under their name. Bundled dependencies
 * are verified separately.
 */
function compareInstalledEdges(
  context: DependencyContext,
  installed: string,
  snapshot: Record<string, unknown>,
  snapshotKey: string,
  via: string,
): void {
  const manifest = readManifest(join(installed, "package.json"));
  const locked = new Set<string>();
  for (const field of ["dependencies", "optionalDependencies"]) {
    const deps = snapshot[field];
    if (deps && typeof deps === "object") for (const name of Object.keys(deps)) locked.add(name);
  }
  const bundled = new Set(
    (manifest.bundledDependencies ?? manifest.bundleDependencies ?? []) as string[],
  );
  for (const field of RUNTIME_FIELDS) {
    for (const [name] of specEntries(manifest, field)) {
      if (locked.has(name) || bundled.has(name)) continue;
      const child = findInstalled(installed, name);
      if (field === "peerDependencies" && !child) continue;
      context.errors.push(
        `${via} -> ${name}: the installed ${snapshotKey} declares it (${field})${child ? ` and ${rel(context, child)} is installed` : ""}, but its pnpm-lock.yaml snapshot does not list it; run pnpm install --frozen-lockfile`,
      );
    }
  }
}

/** Integrity string of registry metadata: `dist.integrity`, or the SHA-1 `dist.shasum`. */
function registryIntegrity(manifest: Manifest): string | undefined {
  const dist = (manifest.dist ?? {}) as { integrity?: unknown; shasum?: unknown };
  if (typeof dist.integrity === "string") return dist.integrity;
  if (typeof dist.shasum === "string" && /^[0-9a-f]{40}$/i.test(dist.shasum)) {
    return `sha1-${Buffer.from(dist.shasum, "hex").toString("base64")}`;
  }
  return undefined;
}

/**
 * Registry metadata counts only when it describes the locked artefact: same name, same version
 * and the integrity that pnpm-lock.yaml pins. Otherwise its licence says nothing about it.
 */
export function registryIdentityProblem(
  manifest: Manifest,
  name: string,
  version: string,
  integrity: string,
): string | undefined {
  if (manifest.name !== name) return `the registry answered for "${String(manifest.name)}"`;
  if (manifest.version !== version)
    return `the registry answered for version "${String(manifest.version)}"`;
  const answered = registryIntegrity(manifest);
  if (answered === undefined) return "the registry metadata has no integrity";
  const lockedHashes = new Set(integrity.split(/\s+/));
  if (!answered.split(/\s+/).some((hash) => lockedHashes.has(hash)))
    return "the registry integrity differs from pnpm-lock.yaml";
  return undefined;
}

/** Runs the registry checks collected during the walk. */
export async function runRegistryChecks(context: DependencyContext): Promise<void> {
  const seen = new Map<string, Promise<string | undefined>>();
  await Promise.all(
    context.pending.map(async ({ name, version, integrity, via }) => {
      const key = `${name}@${version}`;
      let check = seen.get(`${key}|${integrity}`);
      if (!check) {
        check = context
          .registry(name, version)
          .then((manifest) => {
            const identity = registryIdentityProblem(manifest, name, version, integrity);
            if (identity)
              return `dependency ${key} cannot be verified: ${identity}, not the locked artefact`;
            return licenseProblem(manifestLicense(manifest), key);
          })
          .catch(
            (error: Error) =>
              `dependency ${key} is not installed and its registry metadata could not be read (${error.message}); cannot verify`,
          );
        seen.set(`${key}|${integrity}`, check);
      }
      const problem = await check;
      if (problem) context.errors.push(`${via}: ${problem} (locked, not installed here)`);
    }),
  );
}
