// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, resolve } from "node:path";
import ts from "typescript";

/** A module reference found in a source file. */
export interface ModuleReference {
  /** The literal specifier, or undefined when the target is not statically known. */
  specifier: string | undefined;
  line: number;
  /** Short description of the construct, for error messages. */
  kind: string;
  /**
   * A relative path string literal (`./x` or `../x`, also a template literal without
   * expressions) passed to any API: the specifier is a filesystem path, resolved from the
   * file's directory, not a module specifier.
   */
  path?: boolean;
  /** A construct that is rejected outright in MIT paths; the reason for the error message. */
  problem?: string;
}

/**
 * MIT code may name only paths inside MIT paths. The APIs that turn a path or URL into a file
 * at build or run time are rejected until a slice needs them.
 */
export const PATH_RULE =
  "not allowed in MIT paths until a slice needs it (rule: MIT code names no file outside MIT paths)";
const RELATIVE_PATH = /^\.\.?\//;

/** Objects through which code can reach a module loader by computed name. */
const LOADER_HOSTS = new Set([
  "module",
  "require",
  "globalThis",
  "global",
  "window",
  "self",
  "process",
]);
/** Property names that load code or native modules. */
const LOADER_NAMES = new Set([
  "require",
  "resolve",
  "createRequire",
  "dlopen",
  "_load",
  "import",
  "getBuiltinModule",
  "binding",
  "_linkedBinding",
  "mainModule",
  "constructor",
]);
/**
 * Properties of `module` and `process` that MIT code may use. Anything else on these objects,
 * or the objects themselves used as values (aliased, passed, destructured), can reach a loader
 * by a path the checker cannot follow, so it fails.
 */
const ALLOWED_MEMBERS: Record<string, Set<string>> = {
  module: new Set(["exports"]),
  process: new Set([
    "env",
    "argv",
    "platform",
    "arch",
    "version",
    "versions",
    "cwd",
    "exit",
    "exitCode",
    "nextTick",
    "stdout",
    "stderr",
    "stdin",
    "on",
    "once",
    "off",
    "emitWarning",
    "hrtime",
    "pid",
    "uptime",
    "memoryUsage",
  ]),
};
/** Global objects: static members are fine unless they name a loader or a loader host. */
const GLOBAL_OBJECTS = new Set(["globalThis", "global", "window", "self"]);
const FORBIDDEN_GLOBAL_MEMBERS = new Set([...LOADER_NAMES, "module", "process"]);
/**
 * `import.meta` members that MIT code may use. `url`, `dirname` and `filename` locate files
 * relative to the module and `resolve` resolves them, so they fail under the path rule
 * (`resolve` is reported by the call branch).
 */
const IMPORT_META_MEMBERS = new Set(["env", "resolve"]);

export function scriptKind(fileName: string): ts.ScriptKind {
  if (/\.tsx$/.test(fileName)) return ts.ScriptKind.TSX;
  if (/\.jsx$/.test(fileName)) return ts.ScriptKind.JSX;
  if (/\.(js|mjs|cjs)$/.test(fileName)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

export function parseSource(fileName: string, source: string): ts.SourceFile {
  return ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, scriptKind(fileName));
}

function literalText(node: ts.Node | undefined): string | undefined {
  if (node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))) {
    return node.text;
  }
  return undefined;
}

function isCallee(node: ts.Node): boolean {
  return ts.isCallExpression(node.parent) && node.parent.expression === node;
}

/** The static member name of `node.parent` when `node` is its object, else undefined. */
function staticMember(node: ts.Node): string | undefined {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === node) return parent.name.text;
  if (ts.isElementAccessExpression(parent) && parent.expression === node) {
    return literalText(parent.argumentExpression);
  }
  return undefined;
}

/**
 * True when an identifier is a reference to a (possibly global) binding in value position:
 * not a property name, not a declared name, not a type, not the operand of `typeof`.
 */
function isValueReference(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  if (ts.isQualifiedName(parent) || ts.isTypeReferenceNode(parent) || ts.isTypeQueryNode(parent))
    return false;
  if (ts.isTypeOfExpression(parent)) return false;
  if (ts.isShorthandPropertyAssignment(parent)) return true;
  if (
    (ts.isPropertyAssignment(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isMethodSignature(parent) ||
      ts.isGetAccessorDeclaration(parent) ||
      ts.isSetAccessorDeclaration(parent) ||
      ts.isEnumMember(parent) ||
      ts.isVariableDeclaration(parent) ||
      ts.isParameter(parent) ||
      ts.isBindingElement(parent) ||
      ts.isFunctionDeclaration(parent) ||
      ts.isFunctionExpression(parent) ||
      ts.isClassDeclaration(parent) ||
      ts.isClassExpression(parent) ||
      ts.isInterfaceDeclaration(parent) ||
      ts.isTypeAliasDeclaration(parent) ||
      ts.isImportSpecifier(parent) ||
      ts.isExportSpecifier(parent) ||
      ts.isImportClause(parent) ||
      ts.isNamespaceImport(parent) ||
      ts.isLabeledStatement(parent) ||
      ts.isBreakOrContinueStatement(parent)) &&
    (parent as { name?: ts.Node; label?: ts.Node }).name === node
  )
    return false;
  if (ts.isBindingElement(parent) && parent.propertyName === node) return false;
  if (
    (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) &&
    parent.propertyName === node
  )
    return false;
  if (
    (ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent)) &&
    parent.label === node
  )
    return false;
  return true;
}

/**
 * Every module reference in a file, parsed with the TypeScript compiler: imports, re-exports,
 * import-equals, `import()` (expressions and types), `require()`, `x.require()`,
 * `require.resolve()`, `import.meta.resolve()` and triple-slash path references. Comments and
 * formatting cannot hide a reference. Forms whose target cannot be verified are reported with
 * `specifier` undefined: non-literal targets, `require` or loaders used as values or through
 * computed names (`module["require"]`), `createRequire`, `process.dlopen`.
 */
export function findModuleReferences(fileName: string, source: string): ModuleReference[] {
  const sourceFile = parseSource(fileName, source);
  const references: ModuleReference[] = [];
  /** Literal nodes already reported as module specifiers, so they are not paths too. */
  const specifierNodes = new Set<ts.Node>();
  const add = (
    node: ts.Node,
    specifier: string | undefined,
    kind: string,
    specifierNode?: ts.Node,
    extra: Partial<ModuleReference> = {},
  ) => {
    const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    references.push({ specifier, line: line + 1, kind, ...extra });
    if (specifierNode) specifierNodes.add(specifierNode);
  };
  const reject = (node: ts.Node, kind: string) =>
    add(node, undefined, kind, undefined, { problem: PATH_RULE });

  for (const reference of sourceFile.referencedFiles) {
    const { line } = sourceFile.getLineAndCharacterOfPosition(reference.pos);
    references.push({ specifier: reference.fileName, line: line + 1, kind: "reference path" });
  }

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier) {
        add(
          node,
          literalText(node.moduleSpecifier),
          ts.isImportDeclaration(node) ? "import" : "export",
          node.moduleSpecifier,
        );
      }
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      add(
        node,
        literalText(node.moduleReference.expression),
        "import =",
        node.moduleReference.expression,
      );
    } else if (ts.isImportTypeNode(node)) {
      const argument = node.argument;
      const text = ts.isLiteralTypeNode(argument) ? literalText(argument.literal) : undefined;
      add(node, text, "import type", ts.isLiteralTypeNode(argument) ? argument.literal : undefined);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      add(node, literalText(node.arguments[0]), "import()", node.arguments[0]);
    } else if (ts.isIdentifier(node) && node.text === "require") {
      const parent = node.parent;
      if (isCallee(node)) {
        const argument = (node.parent as ts.CallExpression).arguments[0];
        add(node.parent, literalText(argument), "require()", argument);
      } else if (
        ts.isPropertyAccessExpression(parent) &&
        parent.expression === node &&
        parent.name.text === "resolve" &&
        isCallee(parent)
      ) {
        reject(parent.parent, "require.resolve()");
      } else if (!(ts.isPropertyAccessExpression(parent) && parent.name === node)) {
        add(node, undefined, "require used as a value");
      }
    } else if (ts.isPropertyAccessExpression(node)) {
      const name = node.name.text;
      if (name === "require") {
        if (isCallee(node)) {
          const argument = (node.parent as ts.CallExpression).arguments[0];
          add(node.parent, literalText(argument), `${node.getText(sourceFile)}()`, argument);
        } else {
          add(node, undefined, `${node.getText(sourceFile)} used as a value`);
        }
      } else if (ts.isMetaProperty(node.expression) && name === "resolve") {
        reject(
          node,
          isCallee(node) ? "import.meta.resolve()" : "import.meta.resolve used as a value",
        );
      } else if (name === "dlopen" || name === "_load") {
        add(node, undefined, node.getText(sourceFile));
      }
    } else if (ts.isElementAccessExpression(node)) {
      const key = literalText(node.argumentExpression);
      const host = ts.isIdentifier(node.expression) ? node.expression.text : undefined;
      if (
        (key !== undefined && LOADER_NAMES.has(key)) ||
        (host && LOADER_HOSTS.has(host) && key === undefined)
      ) {
        add(node, undefined, `computed access ${node.getText(sourceFile)}`);
      }
    } else if (
      ts.isIdentifier(node) &&
      (node.text === "createRequire" || node.text === "getBuiltinModule")
    ) {
      add(node, undefined, node.text);
    } else if (ts.isIdentifier(node) && isValueReference(node)) {
      const allowed = ALLOWED_MEMBERS[node.text];
      if (allowed) {
        const member = staticMember(node);
        // module.require("x") is reported above as a checked reference.
        const checkedCall = node.text === "module" && member === "require";
        if (!checkedCall && (member === undefined || !allowed.has(member))) {
          add(
            node,
            undefined,
            member === undefined
              ? `${node.text} used as a value`
              : `${node.text}.${member} (not an allowed member of ${node.text})`,
          );
        }
      } else if (GLOBAL_OBJECTS.has(node.text)) {
        const member = staticMember(node);
        const parent = node.parent;
        const computed = ts.isElementAccessExpression(parent) && parent.expression === node;
        if (member === undefined && !computed) add(node, undefined, `${node.text} used as a value`);
        else if (member !== undefined && FORBIDDEN_GLOBAL_MEMBERS.has(member))
          add(node, undefined, `${node.text}.${member}`);
        // A computed member with a non-literal key is reported by the element-access branch.
      }
    } else if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) {
      const member = staticMember(node);
      if (member === "url" || member === "dirname" || member === "filename") {
        reject(node, `import.meta.${member}`);
      } else if (member === undefined || !IMPORT_META_MEMBERS.has(member)) {
        add(
          node,
          undefined,
          member === undefined ? "import.meta used as a value" : `import.meta.${member}`,
        );
      }
    } else if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "URL" &&
      literalText(node.arguments?.[0]) === undefined
    ) {
      reject(node, "new URL() with a non-literal first argument");
    } else if (
      (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
      !specifierNodes.has(node) &&
      RELATIVE_PATH.test(node.text)
    ) {
      add(node, node.text, "relative path", undefined, { path: true });
    } else if (ts.isTemplateExpression(node) && RELATIVE_PATH.test(node.head.text)) {
      add(node, undefined, "relative path built at run time");
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return references;
}

/**
 * `@import`, `@use`, `@forward`, `url()`, `src()` and `image-set()` targets of a stylesheet,
 * comments removed. CSS keywords are case-insensitive, so matching is too. A backslash outside
 * a string (a CSS escape such as `@\69mport`) could spell any keyword, so it is reported as a
 * reference that cannot be verified.
 */
export function findStylesheetReferences(source: string): ModuleReference[] {
  const references: ModuleReference[] = [];
  const text = source.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
  const lineOf = (index: number) => text.slice(0, index).split("\n").length;
  const outsideStrings = text.replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, (string) =>
    string.replace(/[^\n]/g, " "),
  );
  for (const match of outsideStrings.matchAll(/\\/g)) {
    references.push({
      specifier: undefined,
      line: lineOf(match.index ?? 0),
      kind: "CSS escape outside a string",
    });
  }
  // At-rules are matched by grammar, not by spacing: CSS allows `@import"x"` and
  // `@import url(x)` alike. A prelude that is neither a string nor url() cannot be verified.
  for (const match of outsideStrings.matchAll(/@(import|use|forward)(?![\w-])/gi)) {
    const keyword = (match[1] ?? "").toLowerCase();
    const start = (match.index ?? 0) + match[0].length;
    for (const specifier of atRuleTargets(text.slice(start))) {
      references.push({ specifier, line: lineOf(match.index ?? 0), kind: `@${keyword}` });
    }
  }
  for (const match of text.matchAll(/\b(url|src)\(\s*["']?([^"')]+?)["']?\s*\)/gi)) {
    const name = (match[1] ?? "").toLowerCase();
    references.push({ specifier: match[2], line: lineOf(match.index ?? 0), kind: `${name}()` });
  }
  for (const match of text.matchAll(/\b(?:-webkit-)?image(?:-set)?\(([^)]*)\)/gi)) {
    for (const string of (match[1] ?? "").matchAll(/"([^"]*)"|'([^']*)'/g)) {
      references.push({
        specifier: string[1] ?? string[2],
        line: lineOf(match.index ?? 0),
        kind: "image-set()",
      });
    }
  }
  return references;
}

/**
 * Every target of an `@import`/`@use`/`@forward` prelude. Sass allows a comma-separated list
 * (`@import "a", "b";`), so each target is returned. A target that is neither a string nor a
 * `url()`, including one after a comma, is returned as `undefined` (cannot be verified). A
 * plain-CSS media list after the target (`@import "a" screen, print;`) ends the list.
 */
export function atRuleTargets(prelude: string): (string | undefined)[] {
  const targets: (string | undefined)[] = [];
  let rest = prelude;
  while (true) {
    rest = rest.replace(/^\s+/, "");
    const string = /^(["'])((?:(?!\1)[^\\\n])*)\1/.exec(rest);
    const url = string
      ? null
      : /^url\(\s*(?:(["'])((?:(?!\1)[^\\\n])*)\1|([^"'()\s\\]+))\s*\)/i.exec(rest);
    const found = string ?? url;
    if (!found) {
      targets.push(undefined);
      return targets;
    }
    targets.push(string ? string[2] : (url?.[2] ?? url?.[3]));
    rest = rest.slice(found[0].length).replace(/^\s+/, "");
    if (!rest.startsWith(",")) return targets;
    rest = rest.slice(1);
  }
}

const optionsCache = new Map<string, ts.CompilerOptions>();

/** The effective compiler options for a file: its nearest tsconfig.json, plus JS and JSON. */
export function compilerOptionsFor(fileName: string, stopAt: string): ts.CompilerOptions {
  const configPath = ts.findConfigFile(dirname(fileName), ts.sys.fileExists, "tsconfig.json");
  const usable =
    configPath !== undefined && resolve(configPath).startsWith(resolve(stopAt))
      ? configPath
      : undefined;
  const key = usable ?? "<default>";
  const cached = optionsCache.get(key);
  if (cached) return cached;
  let options: ts.CompilerOptions = {
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
  };
  if (usable) {
    const parsed = ts.getParsedCommandLineOfConfigFile(
      usable,
      {},
      {
        ...ts.sys,
        onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
          throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
        },
      },
    );
    if (parsed) options = parsed.options;
  }
  options = { ...options, allowJs: true, resolveJsonModule: true };
  optionsCache.set(key, options);
  return options;
}

export function clearResolutionCache(): void {
  optionsCache.clear();
}

/** True when a tsconfig `paths` pattern matches the specifier. */
export function matchesPathAlias(specifier: string, options: ts.CompilerOptions): boolean {
  return Object.keys(options.paths ?? {}).some((pattern) => {
    const star = pattern.indexOf("*");
    if (star === -1) return pattern === specifier;
    return (
      specifier.length >= pattern.length - 1 &&
      specifier.startsWith(pattern.slice(0, star)) &&
      specifier.endsWith(pattern.slice(star + 1))
    );
  });
}

/** All leaf targets of a package `exports` or `imports` value, under every condition. */
export function conditionLeaves(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(conditionLeaves);
  if (value && typeof value === "object") return Object.values(value).flatMap(conditionLeaves);
  return [];
}

/**
 * Targets that a subpath maps to in an `exports` or `imports` map, under every condition.
 * `undefined` means the map does not define the subpath.
 */
export function mapTargets(map: unknown, subpath: string): string[] | undefined {
  const isSubpathMap =
    map !== null &&
    typeof map === "object" &&
    !Array.isArray(map) &&
    Object.keys(map).some((key) => key.startsWith(".") || key.startsWith("#"));
  if (!isSubpathMap) return subpath === "." ? conditionLeaves(map) : undefined;
  const entries = Object.entries(map as Record<string, unknown>);
  const exact = entries.find(([key]) => key === subpath);
  if (exact) return conditionLeaves(exact[1]);
  const found: string[] = [];
  let matched = false;
  for (const [key, value] of entries) {
    const star = key.indexOf("*");
    if (star === -1) continue;
    const prefix = key.slice(0, star);
    const suffix = key.slice(star + 1);
    if (
      subpath.length >= key.length - 1 &&
      subpath.startsWith(prefix) &&
      subpath.endsWith(suffix)
    ) {
      matched = true;
      const middle = subpath.slice(prefix.length, subpath.length - suffix.length);
      found.push(...conditionLeaves(value).map((target) => target.split("*").join(middle)));
    }
  }
  return matched ? found : undefined;
}

export interface PackageInfo {
  dir: string;
  manifest: Record<string, unknown>;
}

/** The nearest package.json above a file, if any. */
export function owningPackage(file: string, stopAt: string): PackageInfo | undefined {
  let dir = dirname(file);
  while (true) {
    const manifestPath = join(dir, "package.json");
    if (existsSync(manifestPath)) {
      return {
        dir,
        manifest: JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>,
      };
    }
    const parent = dirname(dir);
    if (dir === stopAt || parent === dir) return undefined;
    dir = parent;
  }
}

/** Splits "@scope/name/sub" into ["@scope/name", "./sub"], "name" into ["name", "."]. */
export function splitBareSpecifier(specifier: string): [string, string] {
  const parts = specifier.split("/");
  const nameLength = specifier.startsWith("@") ? 2 : 1;
  const name = parts.slice(0, nameLength).join("/");
  const rest = parts.slice(nameLength).join("/");
  return [name, rest ? `./${rest}` : "."];
}

export type Resolution =
  | { kind: "builtin" }
  | { kind: "files"; paths: string[]; problems: string[] };

const EXTENSIONS = [
  "",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".mjs",
  ".cjs",
  ".jsx",
  ".json",
  ".d.ts",
];

function existingFile(candidate: string): string | undefined {
  for (const extension of EXTENSIONS) {
    const path = candidate + extension;
    if (existsSync(path) && statSync(path).isFile()) return realpathSync(path);
  }
  for (const index of ["index.ts", "index.tsx", "index.js", "index.mjs", "index.cjs"]) {
    const path = join(candidate, index);
    if (existsSync(path)) return realpathSync(path);
  }
  return undefined;
}

export function findInstalledPackage(fromDir: string, name: string): string | undefined {
  let dir = fromDir;
  while (true) {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate);
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * Every file a specifier can load from this file: TypeScript resolution in both ESM and
 * CommonJS modes (tsconfig paths, types), plus every target of the package `exports` or
 * `imports` entry under every condition (runtime targets that types would hide). Symlinks are
 * followed. A tsconfig alias always wins over the builtin exemption, and never replaces the
 * native Node targets: both are returned.
 */
export function resolveReference(
  specifier: string,
  containingFile: string,
  repoRoot: string,
  depth = 0,
): Resolution {
  const options = compilerOptionsFor(containingFile, repoRoot);
  const aliased = matchesPathAlias(specifier, options);
  if (!aliased && isBuiltin(specifier)) return { kind: "builtin" };
  if (depth > 8) return { kind: "files", paths: [], problems: [`"${specifier}": resolution loop`] };

  const paths = new Set<string>();
  const problems: string[] = [];
  for (const mode of [ts.ModuleKind.ESNext, ts.ModuleKind.CommonJS] as const) {
    const result = ts.resolveModuleName(
      specifier,
      containingFile,
      options,
      ts.sys,
      undefined,
      undefined,
      mode,
    );
    const file = result.resolvedModule?.resolvedFileName;
    if (file) paths.add(realpathSync(file));
  }

  const addTarget = (target: string, baseDir: string, origin: string) => {
    if (target.startsWith("./") || target.startsWith("../") || target.startsWith("/")) {
      const file = existingFile(resolve(baseDir, target));
      if (file) paths.add(file);
      else problems.push(`${origin} target "${target}" does not exist`);
    } else {
      const nested = resolveReference(target, join(baseDir, "package.json"), repoRoot, depth + 1);
      if (nested.kind === "files") {
        for (const path of nested.paths) paths.add(path);
        problems.push(...nested.problems);
      }
    }
  };

  // A tsconfig alias covers what bundlers load. Node ignores tsconfig, so the native targets
  // below are checked as well: an alias must not hide what Node would load at run time.
  if (specifier.startsWith("#")) {
    const owner = owningPackage(containingFile, repoRoot);
    const targets = owner ? mapTargets(owner.manifest.imports, specifier) : undefined;
    if (owner && targets !== undefined) {
      for (const target of targets) addTarget(target, owner.dir, `"imports" ${specifier}`);
    } else if (!aliased) {
      problems.push(`"${specifier}" is not in the package "imports" map`);
    }
  } else if (specifier.startsWith(".") || specifier.startsWith("/")) {
    const file = existingFile(resolve(dirname(containingFile), specifier));
    if (file) paths.add(file);
  } else {
    const [name, subpath] = splitBareSpecifier(specifier);
    const dir = findInstalledPackage(dirname(containingFile), name);
    if (dir && !dir.split("/").includes("node_modules")) {
      // A workspace package: check every runtime target, not just the one TypeScript picks.
      const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Record<
        string,
        unknown
      >;
      if (manifest.exports !== undefined) {
        const targets = mapTargets(manifest.exports, subpath);
        if (targets === undefined) problems.push(`"${specifier}" is not exported by ${name}`);
        else for (const target of targets) addTarget(target, dir, `"exports" ${subpath}`);
      } else if (subpath === ".") {
        for (const field of ["main", "module", "browser", "types", "typings"]) {
          const value = manifest[field];
          if (typeof value === "string") addTarget(`./${value.replace(/^\.\//, "")}`, dir, field);
        }
      } else {
        addTarget(subpath, dir, "subpath");
      }
    }
  }
  return { kind: "files", paths: [...paths], problems };
}
