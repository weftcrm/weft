// SPDX-License-Identifier: AGPL-3.0-only
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { contentProblem, manifestProvidesTaxRegime, taxManifestCodeProblem } from "./content.ts";
import {
  checkMitPackageGraph,
  type DependencyContext,
  licenseProblem,
  type Manifest,
  MIT_COMPATIBLE_POLICY,
  manifestLicense,
  npmRegistryLookup,
  type RegistryLookup,
  readLockfile,
  readManifest,
  runRegistryChecks,
} from "./deps.ts";
import { analyzeHeader } from "./header.ts";
import {
  clearResolutionCache,
  findInstalledPackage,
  findModuleReferences,
  type ModuleReference,
  owningPackage,
  resolveReference,
} from "./imports.ts";
import {
  isCodeFree,
  loadPolicy,
  matchPolicy,
  OFFICIAL_CONTENT_PATH,
  type Policy,
  type PolicyRule,
  readNoticeMap,
} from "./policy.ts";
import { isSatisfiedBy, parseSpdx, type SpdxNode } from "./spdx.ts";
import { hasCanonicalText, verifyLicenseText } from "./texts.ts";

/**
 * Licence gate for the Weft repository. The expected licence of every tracked path comes from
 * license-policy.json, which must agree with the map documented in NOTICE; package manifests
 * must agree with the policy. See README.md for the rules.
 */

/** Files that must carry an SPDX header (source and scripts in any language we use). */
export const HEADER_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".rs",
  ".sh",
  ".py",
  ".css",
  ".scss",
  ".sass",
  ".sql",
]);
/** JavaScript and TypeScript files whose module references are resolved. */
const MODULE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
/**
 * Stylesheet formats, in any case (`.module.css` included). Until S02, MIT paths hold no
 * stylesheets at all: compilers accept forms a token scanner misses (CSS Modules `composes ...
 * from`, comment markers inside strings, Sass preludes), so the gate rejects the files instead
 * of their syntax. S02 may keep the ban; lifting it needs a declared list of supported formats,
 * a tokenizer that handles comments and strings together, and acceptance tests that compile
 * with the pinned Next.js build (plus Dart Sass if Sass is enabled).
 */
const STYLESHEET_FILE = /\.(css|scss|sass|less|styl|pcss|postcss)$/i;
const STYLESHEET_BAN =
  "stylesheets are not allowed in MIT packages until S02 (the graphics slice), which may keep this ban";
const DEPENDENCY_FIELDS = ["dependencies", "optionalDependencies", "peerDependencies"];
const PERMITTED_DATA_LICENSES = ["Unicode-3.0"];
/**
 * Third-party packages that code under another licence uses for a part that must stay
 * permissive: the dependency and its whole locked runtime graph pass the same checks as an MIT
 * package's graph. The quote print renderer (S38) is pdfkit, MIT, with fontkit, MIT, for the
 * glyph check; the web app loads both unbundled.
 */
export const PERMISSIVE_DEPENDENCIES: readonly {
  readonly packagePath: string;
  readonly dependency: string;
}[] = [
  { packagePath: "packages/core", dependency: "pdfkit" },
  { packagePath: "packages/core", dependency: "fontkit" },
  { packagePath: "apps/web", dependency: "pdfkit" },
  { packagePath: "apps/web", dependency: "fontkit" },
];
const MIT_COMPATIBLE_FILE_POLICY = new Set([
  ...MIT_COMPATIBLE_POLICY,
  "MIT AND Unicode-3.0",
  "Unicode-3.0 AND MIT",
]);

/** The package directory that owns a file under node_modules, and its manifest. */
function installedPackageOf(file: string): { dir: string; manifest: Manifest } | undefined {
  const parts = file.split(sep);
  const index = parts.lastIndexOf("node_modules");
  if (index === -1) return undefined;
  const nameLength = parts[index + 1]?.startsWith("@") ? 2 : 1;
  const dir = parts.slice(0, index + 1 + nameLength).join(sep);
  if (parts.length <= index + 1 + nameLength) return undefined;
  if (dir.split(sep).at(-1)?.startsWith(".")) return undefined; // e.g. node_modules/.pnpm/x
  const manifestPath = join(dir, "package.json");
  if (!existsSync(manifestPath)) return undefined;
  return { dir: realpathSync(dir), manifest: readManifest(manifestPath) };
}

/**
 * Why a resolved third-party file may not be used by MIT code, or undefined. The file's package
 * must be the very copy that one of the owner's declared dependencies is installed as (so an
 * alias or a path mapping cannot swap in another package), and its licence must be permissive.
 * Type-only `@types/*` packages may come from devDependencies.
 */
function thirdPartyProblem(
  path: string,
  owner: ReturnType<typeof owningPackage>,
  testFile: boolean,
  relOf: (path: string) => string,
): string | undefined {
  const manifestLabel = owner ? relOf(join(owner.dir, "package.json")) : "a package.json";
  const resolved = installedPackageOf(path);
  if (!resolved) return `resolves to ${relOf(path)}, which belongs to no installed package`;
  const name = String(resolved.manifest.name ?? "");
  const label = `${name || relOf(resolved.dir)}@${String(resolved.manifest.version ?? "?")}`;
  const typesOnly = name.startsWith("@types/");
  const fields = [...DEPENDENCY_FIELDS, ...(testFile || typesOnly ? ["devDependencies"] : [])];
  const declaredNames = owner
    ? fields.flatMap((field) => Object.keys((owner.manifest[field] as object | null) ?? {}))
    : [];
  const match = owner
    ? declaredNames.find((declared) => findInstalledPackage(owner.dir, declared) === resolved.dir)
    : undefined;
  if (match === undefined) {
    return declaredNames.includes(name) || !owner
      ? `resolves to ${label} at ${relOf(resolved.dir)}, which is not the installed copy of a dependency declared in ${manifestLabel}`
      : `is a third-party package not declared in ${manifestLabel} (it resolves to ${label})`;
  }
  const problem = licenseProblem(manifestLicense(resolved.manifest), label);
  return problem ? `resolves to a third-party package: ${problem}` : undefined;
}

export interface CheckOptions {
  /** Registry metadata for locked packages that are not installed (default: npm registry). */
  registry?: RegistryLookup;
}

export interface CheckResult {
  errors: string[];
  checkedFiles: number;
  mitRoots: string[];
}

/** Test files never ship: their third-party imports may come from devDependencies. */
export function isTestFile(file: string): boolean {
  return (
    /\.(test|spec)\.[cm]?[jt]sx?$/.test(file) ||
    file.split("/").some((segment) => segment === "test" || segment === "__tests__")
  );
}

/** Path of a file relative to the content directory that contains it. */
function contentRelative(file: string): string {
  const marker = "/content/";
  const at = file.lastIndexOf(marker);
  return at < 0 ? "" : file.slice(at + marker.length);
}

/** Tracked and untracked-but-not-ignored files, repository-relative with "/" separators. */
export function listRepositoryFiles(root: string): string[] {
  return gitFiles(root, ["--cached", "--others", "--exclude-standard"]).filter((file) => {
    try {
      lstatSync(join(root, file));
      return true;
    } catch {
      return false; // deleted in the working tree
    }
  });
}

function gitFiles(root: string, flags: string[]): string[] {
  const output = execFileSync("git", ["ls-files", "-z", ...flags], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return [...new Set(output.split("\0").filter((file) => file !== ""))];
}

function checkLicenseText(
  root: string,
  label: string,
  license: string,
  ruleRoot: string,
  errors: string[],
): void {
  const path = join(root, label);
  if (!existsSync(path)) {
    errors.push(`${label}: missing; ${license} applies to ${ruleRoot || "the repository"}`);
  } else if (!hasCanonicalText(license)) {
    errors.push(`${label}: no canonical text is known for ${license}; add it to the checker`);
  } else {
    const reason = verifyLicenseText(license, readFileSync(path, "utf8"));
    if (reason) errors.push(`${label}: ${reason}`);
  }
}

function checkPolicyAgainstNotice(root: string, policy: Policy, errors: string[]): void {
  const noticePath = join(root, "NOTICE");
  if (!existsSync(noticePath)) {
    errors.push(
      "NOTICE: missing; it documents the licence map that license-policy.json must follow",
    );
    return;
  }
  const notice = readNoticeMap(readFileSync(noticePath, "utf8"));
  if (notice.default !== policy.default) {
    errors.push(
      `NOTICE: documents the default licence "${notice.default ?? "none"}", license-policy.json says "${policy.default}"`,
    );
  }
  const policyRules = new Map(policy.rules.map((rule) => [rule.path, rule.license]));
  for (const [path, license] of notice.rules) {
    const actual = policyRules.get(path);
    if (actual === undefined)
      errors.push(
        `license-policy.json: NOTICE documents ${path} as ${license}, the policy has no rule`,
      );
    else if (actual !== license)
      errors.push(`license-policy.json: ${path} is ${actual}, NOTICE documents ${license}`);
  }
  for (const [path, license] of policyRules) {
    if (!notice.rules.has(path))
      errors.push(`NOTICE: does not document the policy rule ${path} (${license})`);
  }
}

export async function checkRepository(
  rootInput: string,
  options: CheckOptions = {},
): Promise<CheckResult> {
  const root = realpathSync(resolve(rootInput));
  const policy: Policy = loadPolicy(root);
  const errors: string[] = [];
  const files = listRepositoryFiles(root);
  const relOf = (path: string) => relative(root, path).split(sep).join("/");
  clearResolutionCache();

  // 1. The policy itself: valid expressions, agreement with NOTICE, every rule matches something.
  const expressions = new Map<string, SpdxNode>();
  for (const license of [policy.default, ...policy.rules.map((rule) => rule.license)]) {
    try {
      expressions.set(license, parseSpdx(license));
    } catch (error) {
      errors.push(`license-policy.json: ${(error as Error).message}`);
    }
  }
  checkPolicyAgainstNotice(root, policy, errors);
  const contentRule = policy.rules.find((rule) => rule.path === OFFICIAL_CONTENT_PATH);
  if (contentRule && contentRule.code !== false) {
    errors.push(
      `license-policy.json: the rule for ${OFFICIAL_CONTENT_PATH} must keep "code": false (official plugin content never holds code)`,
    );
  }
  const ruleRoots = new Map<string, PolicyRule>();
  ruleRoots.set("", { path: "", license: policy.default });
  for (const file of files) {
    const match = matchPolicy(policy, file);
    if (match.rule) ruleRoots.set(match.root, match.rule);
  }
  for (const rule of policy.rules) {
    const used = files.some((file) => matchPolicy(policy, file).rule === rule);
    if (!used) errors.push(`license-policy.json: rule "${rule.path}" matches no file`);
  }

  // 2. Directory rules need their own LICENSE. Exact file rules may use package licence texts.
  const trackedFiles = new Set(gitFiles(root, ["--cached"]));
  for (const [ruleRoot, { path, license, licenseFile }] of ruleRoots) {
    if (licenseFile === undefined) {
      checkLicenseText(
        root,
        ruleRoot ? `${ruleRoot}/LICENSE` : "LICENSE",
        license,
        ruleRoot,
        errors,
      );
      continue;
    }
    const rulePath = join(root, ruleRoot);
    if (
      path !== ruleRoot ||
      path.includes("*") ||
      !lstatSync(rulePath, { throwIfNoEntry: false })?.isFile()
    ) {
      errors.push(`${ruleRoot}: "licenseFile" is only allowed on a rule for a single file`);
      continue;
    }
    const owner = owningPackage(rulePath, root);
    const licensePath = join(root, licenseFile);
    if (
      !owner ||
      dirname(licensePath) !== owner.dir ||
      !trackedFiles.has(licenseFile) ||
      !lstatSync(licensePath, { throwIfNoEntry: false })?.isFile() ||
      realpathSync(licensePath) !== licensePath
    ) {
      errors.push(
        `${ruleRoot}: "licenseFile" must name a tracked regular file in the nearest package root (${licenseFile})`,
      );
      continue;
    }
    const expression = expressions.get(license);
    if (!expression) continue;
    const packageLicense = matchPolicy(policy, relOf(owner.dir)).license;
    const allowedLicenses = new Set([packageLicense, ...PERMITTED_DATA_LICENSES]);
    if (!isSatisfiedBy(expression, allowedLicenses)) {
      errors.push(
        `${ruleRoot}: "${license}" is not allowed in a package licensed ${packageLicense}`,
      );
      continue;
    }
    if (expression.kind === "id" && expression.exception === undefined) {
      checkLicenseText(root, licenseFile, expression.id, ruleRoot, errors);
      continue;
    }
    if (
      expression.kind !== "and" ||
      expression.left.kind !== "id" ||
      expression.right.kind !== "id" ||
      expression.left.exception !== undefined ||
      expression.right.exception !== undefined ||
      expression.left.id === expression.right.id ||
      ![expression.left.id, expression.right.id].includes(packageLicense)
    ) {
      errors.push(
        `${ruleRoot}: expected a single licence or the package licence AND one additional licence`,
      );
      continue;
    }
    const extraLicense =
      expression.left.id === packageLicense ? expression.right.id : expression.left.id;
    checkLicenseText(root, relOf(join(owner.dir, "LICENSE")), packageLicense, ruleRoot, errors);
    checkLicenseText(root, licenseFile, extraLicense, ruleRoot, errors);
  }

  // 3. Per file: symlinks, code-free paths, manifests, SPDX headers.
  const mitPackages: string[] = [];
  let checkedFiles = 0;
  for (const file of files) {
    const abs = join(root, file);
    const match = matchPolicy(policy, file);
    const stat = lstatSync(abs);

    if (stat.isSymbolicLink()) {
      let target: string;
      try {
        target = realpathSync(abs);
      } catch {
        errors.push(`${file}: broken symlink`);
        continue;
      }
      const targetRel = relOf(target);
      if (targetRel.startsWith("..")) {
        errors.push(`${file}: symlink points outside the repository`);
      } else if (matchPolicy(policy, targetRel).license !== match.license) {
        errors.push(
          `${file}: symlink (${match.license}) points to ${targetRel} (${matchPolicy(policy, targetRel).license})`,
        );
      } else if (isCodeFree(policy, file)) {
        errors.push(`${file}: symlinks are not allowed in code-free paths`);
      }
      continue;
    }
    if (!stat.isFile()) continue;

    if (basename(file) === "manifest.json") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(abs, "utf8")) as unknown;
      } catch {
        parsed = undefined;
      }
      const declared = parsed === undefined ? undefined : taxManifestCodeProblem(parsed);
      if (declared) errors.push(`${file}: ${declared}`);
    }
    if (file.endsWith("/release/plugin.mjs")) {
      const sibling = join(dirname(abs), "manifest.json");
      if (existsSync(sibling)) {
        try {
          const parsed = JSON.parse(readFileSync(sibling, "utf8")) as unknown;
          if (manifestProvidesTaxRegime(parsed)) {
            errors.push(`${file}: a tax regime pack must not ship executable code`);
          }
        } catch {
          // Invalid JSON belongs to the manifest checks.
        }
      }
    }

    if (isCodeFree(policy, file)) {
      const problem = contentProblem(abs, stat.mode, contentRelative(file));
      if (problem)
        errors.push(`${file}: not allowed in code-free path ${match.root || file} (${problem})`);
      continue;
    }

    const extension = extname(file).toLowerCase();
    if (basename(file) === "package.json") {
      const packageLicense = matchPolicy(policy, dirname(file)).license;
      if (match.license !== packageLicense) {
        errors.push(
          `${file}: the manifest must follow its package directory's ${packageLicense} licence`,
        );
      }
      const declared = manifestLicense(readManifest(abs));
      if (declared !== match.license) {
        errors.push(
          `${file}: "license" is ${declared ? `"${declared}"` : "missing"}, the policy says "${match.license}"`,
        );
      }
      if (packageLicense === "MIT") mitPackages.push(join(root, file, ".."));
      continue;
    }

    if (!HEADER_EXTENSIONS.has(extension)) continue;
    checkedFiles++;
    const header = analyzeHeader(file, readFileSync(abs, "utf8"));
    for (const problem of header.problems) errors.push(`${file}: ${problem}`);
    if (header.expression !== match.license) {
      errors.push(
        `${file}: SPDX header is ${header.expression === undefined ? "missing" : `"${header.expression}"`}, expected "${match.license}"`,
      );
    }
  }

  // 4. MIT code: no stylesheet files, and every module reference must be static and reach
  //    only MIT-compatible paths or declared, verified dependencies.
  for (const file of files) {
    const abs = join(root, file);
    if (
      matchPolicy(policy, file).license !== "MIT" &&
      matchPolicy(policy, dirname(file)).license !== "MIT"
    )
      continue;
    const extension = extname(file).toLowerCase();
    if (STYLESHEET_FILE.test(file)) {
      errors.push(`${file}: ${STYLESHEET_BAN}`);
      continue;
    }
    if (!MODULE_EXTENSIONS.has(extension) || lstatSync(abs).isSymbolicLink()) continue;
    const source = readFileSync(abs, "utf8");
    const references: ModuleReference[] = findModuleReferences(abs, source);
    const owner = owningPackage(abs, root);
    for (const reference of references) {
      const where = `${file}:${reference.line}`;
      const specifier = reference.specifier;
      if (reference.problem) {
        errors.push(`${where}: ${reference.kind}: ${reference.problem}`);
        continue;
      }
      if (reference.path && specifier !== undefined) {
        // A path, not a module: resolved from the file's directory, without extensions.
        const target = resolve(dirname(abs), specifier.replace(/[?#].*$/, ""));
        const targetRel = relative(root, target).split(sep).join("/");
        if (targetRel.startsWith("..") || isAbsolute(targetRel)) {
          errors.push(
            `${where}: MIT code names the path "${specifier}", which is outside the repository`,
          );
          continue;
        }
        const license = matchPolicy(policy, targetRel).license;
        if (!MIT_COMPATIBLE_FILE_POLICY.has(license)) {
          errors.push(
            `${where}: MIT code names the path "${specifier}", which resolves to ${targetRel} (${license})`,
          );
        }
        continue;
      }
      if (specifier === undefined) {
        errors.push(`${where}: ${reference.kind}: target cannot be verified statically`);
        continue;
      }
      const resolution = resolveReference(specifier, abs, root);
      if (resolution.kind === "builtin") continue;
      for (const problem of resolution.problems) errors.push(`${where}: ${problem}`);
      if (resolution.paths.length === 0) {
        errors.push(`${where}: cannot resolve "${specifier}" (${reference.kind})`);
        continue;
      }
      for (const path of resolution.paths) {
        const targetRel = relOf(path);
        if (targetRel.split("/").includes("node_modules")) {
          // Third-party: the resolved package itself (not the specifier's name) must be the
          // installed copy of a declared dependency, which the graph check verifies, and must
          // carry a permissive licence.
          const problem = thirdPartyProblem(path, owner, isTestFile(file), relOf);
          if (problem) errors.push(`${where}: "${specifier}" ${problem}`);
        } else if (targetRel.startsWith("..")) {
          errors.push(`${where}: "${specifier}" resolves outside the repository`);
        } else {
          const license = matchPolicy(policy, targetRel).license;
          if (!MIT_COMPATIBLE_FILE_POLICY.has(license)) {
            errors.push(
              `${where}: MIT code references "${specifier}", which resolves to ${targetRel} (${license})`,
            );
          }
        }
      }
    }
  }

  // 5. MIT packages: the locked dependency graph.
  const context: DependencyContext = {
    repoRoot: root,
    policy,
    errors,
    lockfile: readLockfile(root),
    registry: options.registry ?? npmRegistryLookup,
    pending: [],
  };
  for (const dir of mitPackages) checkMitPackageGraph(context, realpathSync(dir));
  for (const { packagePath, dependency } of PERMISSIVE_DEPENDENCIES) {
    const dir = join(root, packagePath);
    if (!existsSync(join(dir, "package.json"))) continue;
    // A package that does not name the dependency cannot load it. One that
    // names it, even only for development, has its graph checked.
    const manifest = readManifest(join(dir, "package.json"));
    const named = ["dependencies", "devDependencies", "optionalDependencies"].some((field) =>
      Object.hasOwn((manifest[field] ?? {}) as object, dependency),
    );
    if (!named) continue;
    checkMitPackageGraph(context, realpathSync(dir), dependency);
  }
  await runRegistryChecks(context);

  const mitRoots = [...ruleRoots].filter(([, { license }]) => license === "MIT").map(([r]) => r);
  return { errors: [...new Set(errors)], checkedFiles, mitRoots };
}
