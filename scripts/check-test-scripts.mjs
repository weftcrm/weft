// SPDX-License-Identifier: AGPL-3.0-only
// Keeps every required test suite whole. It fails when:
// - a tracked package.json is not a pnpm workspace package (membership comes
//   from pnpm itself, whatever YAML syntax pnpm-workspace.yaml uses), so a package
//   cannot leave the workspace unnoticed;
// - a workspace package has no "test" script that invokes scripts/run-tests.mjs
//   directly (not merely mentions it), so it cannot drop out of `pnpm -r test`;
// - a package has database tests (*.db.test.ts) but no "test:db" script that
//   runs them with at least one --require'd test, so they cannot drop out of
//   `pnpm -r test:db`;
// - a package has browser tests (*.browser.test.ts) but no "test:browser"
//   script that runs them with at least one --require'd test, so they cannot
//   drop out of `pnpm -r test:browser`;
// - a package has browser engine tests (*.engines.test.ts) but no
//   "test:engines" script that runs them, in the same way;
// - a "test", "test:db", "test:browser" or "test:engines" script passes anything but its class
//   and --require'd tests: name filters (-t, --testNamePattern, --grep),
//   include or exclude patterns, file filters, --passWithNoTests or any other
//   flag would narrow a required suite. The files of each class are fixed in
//   scripts/test-classes.mjs;
// - a file that looks like a test belongs to no class (so nothing would run it)
//   or sits outside every package;
// - a browser test that publishes its artefacts (`publish` in
//   scripts/test-classes.mjs: CI keeps its report, screenshots and traces) is
//   not approved in scripts/public-browser-tests.mjs (of the repository it
//   checks), or loads a module, directly or through a module of its own, that
//   is not approved with it, that Playwright's own resolver (of the package's
//   installed @playwright/test) cannot resolve, that a tsconfig alias sends into
//   node_modules, whose file the check cannot tell, or by a name worked out at
//   run time. A bare name Playwright leaves to Node.js is resolved as Node.js
//   resolves it, as an import and as a require, to the real file it loads,
//   in a process started as run-tests.mjs starts Playwright (this Node.js, on
//   the real command line file of the package's @playwright/test, with
//   pnpm's NODE_PATH, never a command found through PATH or node_modules/.bin)
//   with an environment built from nothing, so the guard's own Node.js
//   options and NODE_PATH change nothing: a file of the repository must be
//   approved like any other, and is read. What each module loads
//   is read with TypeScript's parser, so comments between `import` and its name
//   hide nothing, and resolved by Playwright's resolver, so the check reads
//   the file that runs;
// - such a test, or a module of the repository it loads, shows a sign of
//   handling a credential: it imports @weft/core (install codes, codes of the
//   app, the database) or the mask of the second-factor pages, reads or sets
//   cookies or the storage state, reads a WEFT_ setting (the password of the
//   run, the sign-in secret), or opens a page or route of signing in, setting
//   up or the second factor. Such a test must be sealed: run-tests.mjs then
//   keeps nothing of it;
// - pnpm would run something of the checkout before the browser tests: an
//   installed command named node, sh or pnpm in a node_modules/.bin that pnpm
//   puts ahead of PATH (the root's, and those of each package with browser
//   tests and of its parent folders), a pnpmfile, or a nodeOptions,
//   scriptShell, pnpmfile, globalPnpmfile or configDependencies setting. The
//   settings are read as pnpm reads them (`pnpm config list`), so a flow-style
//   mapping or a quoted key in pnpm-workspace.yaml, or the user's own
//   settings, hide nothing; pnpm-workspace.yaml, .npmrc and the "pnpm" of the
//   root package.json are also read as text. Or scripts/browser-environment.mjs
//   would pass a Node.js setting that changes how a name resolves to the
//   browser runs. This check is a second layer: the published browser test
//   runs in CI in a sandbox with no secret and no network
//   (scripts/public-browser-sandbox.sh).
//
// Usage: node scripts/check-test-scripts.mjs [repository root]
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "@typescript/typescript6";
import { BROWSER_ENVIRONMENT, playwrightLaunch } from "./browser-environment.mjs";
import { words } from "./script-words.mjs";
import { classesOf, LOOKS_LIKE_A_TEST, publishes, TEST_CLASSES } from "./test-classes.mjs";

const root = realpathSync(resolve(process.argv[2] ?? process.cwd()));
const rel = (path) => relative(root, path).split(sep).join("/") || ".";

let projects;
try {
  projects = JSON.parse(
    // --ignore-pnpmfile: listing the workspace runs no hook of the checkout.
    execFileSync("pnpm", ["ls", "--recursive", "--depth", "-1", "--json", "--ignore-pnpmfile"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    }),
  );
} catch (error) {
  console.error(`check-test-scripts: cannot list the pnpm workspace: ${error.message}`);
  process.exit(1);
}
const members = new Set(
  projects.map((project) => rel(realpathSync(project.path))).filter((path) => path !== "."),
);

const files = execFileSync(
  "git",
  ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
  {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  },
)
  .split("\0")
  .filter((file) => file !== "")
  .map((file) => file.split(sep).join("/"));

const tracked = files
  .filter((file) => file === "package.json" || file.endsWith("/package.json"))
  .map((file) => dirname(file))
  .filter((dir) => dir !== ".");

/**
 * The script must invoke the runner itself, not merely mention it: exactly
 * `node <relative path to scripts/run-tests.mjs> --class <class>`, followed only
 * by `--require "<file>::<full name>"` pairs, with no shell operators that could
 * run something else instead.
 */
function scriptProblem(script, dir, className, { needsRequire }) {
  const runner = relative(join(root, dir), join(root, "scripts", "run-tests.mjs"))
    .split(sep)
    .join("/");
  const expected = `node ${runner}`;
  if (script !== expected && !script.startsWith(`${expected} `)) {
    return `must start with "${expected}"`;
  }
  const outsideQuotes = script.replace(/"[^"]*"|'[^']*'/g, "");
  if (/[;&|<>`$\n\t\\]|["']/.test(outsideQuotes) || /[`$\\\n\t]/.test(script)) {
    return "must not contain shell operators, substitutions or unbalanced quotes";
  }
  const args = words(script.slice(expected.length));
  if (args === undefined) return "must quote whole words only";
  if (args[0] !== "--class" || args[1] !== className) {
    return `must name its test class right after the runner: "${expected} --class ${className}"`;
  }
  let requires = 0;
  for (let i = 2; i < args.length; i += 2) {
    const value = args[i + 1] ?? "";
    const at = value.indexOf("::");
    if (args[i] !== "--require" || at <= 0 || at + 2 >= value.length) {
      return `passes "${args[i]}": after --class only --require "<file>::<full name>" may follow; name filters (-t, --testNamePattern), include or exclude patterns, file filters, --passWithNoTests and other flags would narrow a required suite (the files of each class are in scripts/test-classes.mjs)`;
    }
    requires++;
  }
  if (needsRequire && requires === 0) {
    return 'must name at least one required test with --require "<file>::<full name>"';
  }
  return undefined;
}

/** Signs that a browser test handles a credential, which a test that publishes may not show. */
const CREDENTIAL_SIGNS = Object.freeze([
  [/\bfrom\s*["']@weft\/core(?:\/[^"']*)?["']|\bimport\(\s*["']@weft\/core/, "imports @weft/core"],
  [
    /\bfrom\s*["'][^"']*\/secrets(?:\.[cm]?[jt]s)?["']/,
    "imports the mask of the second-factor pages",
  ],
  [/\.(?:cookies|addCookies|clearCookies|storageState)\s*\(/, "reads or sets cookies"],
  [/process\.env(?:\.|\[\s*["'`])WEFT_/, "reads a WEFT_ setting"],
  [
    /["'`]\/(?:sign-in|sign-out|setup|two-factor|api\/auth)(?![\w-])/,
    "opens a page of signing in, setting up or the second factor",
  ],
]);

/** The approved public browser tests of the repository, with the modules each may load. */
const APPROVAL = "scripts/public-browser-tests.mjs";
let approved = {};
if (existsSync(join(root, APPROVAL))) {
  try {
    approved = (await import(pathToFileURL(join(root, APPROVAL)).href)).PUBLIC_BROWSER_TESTS ?? {};
  } catch (error) {
    console.error(`check-test-scripts: cannot read ${APPROVAL}: ${error.message}`);
    process.exit(1);
  }
}

/**
 * Playwright's own resolver (`resolveHook` of the playwright package), loaded
 * from the @playwright/test that the package `dir` installs: the one that runs
 * its browser tests. It resolves a relative or absolute path as the loader does
 * (the file itself when it exists, then its other extensions, then a folder's
 * package.json or index), and a bare name through the `paths` and `baseUrl` of
 * the tsconfig.json or jsconfig.json Playwright finds for the module, with what
 * it extends or references; it returns undefined for a bare name it leaves to
 * Node.js. So the check reads exactly the file that runs. Undefined when the
 * package has no such Playwright.
 */
const resolvers = new Map();
function playwrightResolver(dir) {
  if (!resolvers.has(dir)) {
    let hook;
    try {
      const entry = createRequire(join(root, dir ?? "", "package.json")).resolve(
        "@playwright/test",
      );
      hook = createRequire(entry)("playwright/lib/common").transform?.resolveHook;
    } catch {
      hook = undefined;
    }
    resolvers.set(dir, typeof hook === "function" ? hook : undefined);
  }
  return resolvers.get(dir);
}

/** Files whose source is parsed for what it loads; other local files are only read for signs. */
const CODE = /\.[cm]?[jt]sx?$/;

/** Names through which code can load a module the parser cannot see as an import. */
const LOADERS = new Set(["require", "createRequire", "eval"]);

/**
 * What `source` (the module `module`) loads, read with TypeScript's parser,
 * so comments and strings hide nothing: the specifier of every import,
 * export ... from, import x = require(), import() (also as a type) and
 * require(), or null for one that is not a plain string. `hidden` is a way of
 * loading it cannot follow (require or eval used other than as a call with a
 * plain string, createRequire), and `parsed` is false when the source does not
 * parse.
 */
function loadsOf(module, source) {
  const kind = /\.[cm]?jsx?$/.test(module)
    ? module.endsWith("x")
      ? ts.ScriptKind.JSX
      : ts.ScriptKind.JS
    : module.endsWith("x")
      ? ts.ScriptKind.TSX
      : ts.ScriptKind.TS;
  const file = ts.createSourceFile(module, source, ts.ScriptTarget.Latest, true, kind);
  const loads = [];
  const hidden = new Set();
  const plain = (node) =>
    node !== undefined && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
      ? node.text
      : null;
  const visit = (node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      loads.push(plain(node.moduleSpecifier));
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      loads.push(plain(node.moduleReference.expression));
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      loads.push(plain(node.arguments[0]));
      for (const argument of node.arguments) visit(argument);
      return;
    } else if (ts.isImportTypeNode(node)) {
      loads.push(ts.isLiteralTypeNode(node.argument) ? plain(node.argument.literal) : null);
    } else if (ts.isIdentifier(node) && LOADERS.has(node.text)) {
      hidden.add(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return { loads, hidden: [...hidden], parsed: (file.parseDiagnostics ?? []).length === 0 };
}

/**
 * Whether the canonical path `real` lies inside the repository, compared by
 * path components: a folder of the repository named "..x" is inside.
 */
function insideRoot(real) {
  const path = relative(root, real);
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

/**
 * Where the canonical file `real` stands: `local` (its path from the root) for
 * a file of the repository outside node_modules, `external` otherwise.
 */
function placeOf(real) {
  if (!insideRoot(real)) return { external: true };
  const path = rel(real);
  return path.split("/").includes("node_modules") ? { external: true } : { local: path };
}

/** Errors by which Node.js's resolver says a name loads nothing in that mode (loading it throws the same). */
const LOADS_NOTHING = new Set([
  "ERR_MODULE_NOT_FOUND",
  "MODULE_NOT_FOUND",
  "ERR_PACKAGE_PATH_NOT_EXPORTED",
  "ERR_PACKAGE_IMPORT_NOT_DEFINED",
  "ERR_UNSUPPORTED_DIR_IMPORT",
  "ERR_INVALID_PACKAGE_TARGET",
  "ERR_INVALID_MODULE_SPECIFIER",
  "ERR_INVALID_PACKAGE_CONFIG",
]);

/** The probe the published run's process loads to resolve a name (scripts/node-resolve-probe.mjs). */
const PROBE = pathToFileURL(
  fileURLToPath(new URL("./node-resolve-probe.mjs", import.meta.url)),
).href;

/**
 * The files Node.js loads for a bare name that Playwright's resolver leaves to
 * it (`specifier`, loaded by `module`) in the published run of the package
 * `dir`, in each mode Playwright's loader may use: as an import (ES modules)
 * and as a require (CommonJS). Both are resolved in a process started exactly
 * as run-tests.mjs starts Playwright (playwrightLaunch,
 * scripts/browser-environment.mjs): this Node.js (process.execPath), on the
 * real command line file of the package's @playwright/test, with the NODE_PATH
 * of pnpm's launcher, and no command looked up in PATH or node_modules/.bin.
 * Its environment is built here from nothing: the published run gives
 * Playwright no other variable that changes how a name resolves (no
 * NODE_OPTIONS, no NODE_PRESERVE_SYMLINKS; the check fails if the list of
 * scripts/browser-environment.mjs ever lets one through). There
 * scripts/node-resolve-probe.mjs, preloaded, answers and exits before
 * Playwright starts. So nothing of this process's own options or environment
 * decides, and no installed bin runs before the probe. Resolving reads
 * package.json files and follows links, and runs nothing; each file is
 * canonical, its links resolved. So whatever leads there (a package import
 * "#...", a self-reference, "exports" by condition, a legacy "main", a link, a
 * lookup that goes on past a folder with nothing to load, NODE_PATH), the check
 * sees the file that runs. A mode in which the name does not resolve loads
 * nothing. `noLauncher` when the package installs no such Playwright,
 * `uncertain` when the check cannot tell.
 */
const probes = new Map();
function nodeLoads(module, specifier, dir) {
  const key = JSON.stringify([module, specifier, dir]);
  if (!probes.has(key)) probes.set(key, probeNode(module, specifier, dir));
  return probes.get(key);
}
function probeNode(module, specifier, dir) {
  const parent = join(root, module);
  const packageDir = join(root, dir);
  const launch = playwrightLaunch(root, packageDir);
  if (launch === undefined) return { noLauncher: true };
  const files = new Set();
  const add = (found) => {
    if (found.startsWith("node:") || isBuiltin(found)) return true;
    try {
      files.add(realpathSync(found.startsWith("file:") ? fileURLToPath(found) : found));
      return true;
    } catch {
      return false;
    }
  };
  const run = spawnSync(
    launch.command,
    ["--experimental-import-meta-resolve", `--import=${PROBE}`, ...launch.args, "--version"],
    {
      cwd: packageDir,
      env: {
        NODE_PATH: launch.nodePath,
        WEFT_RESOLVE_PROBE: JSON.stringify({ parent, specifier }),
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 60_000,
    },
  );
  let answer;
  try {
    answer = run.status === 0 ? JSON.parse(run.stdout) : undefined;
  } catch {
    answer = undefined;
  }
  if (answer?.probe !== true) return { uncertain: true };
  const imported = answer.import;
  if (typeof imported?.url === "string") {
    if (!(imported.url.startsWith("file:") || imported.url.startsWith("node:"))) {
      return { uncertain: true };
    }
    if (!add(imported.url)) return { uncertain: true };
  } else if (!LOADS_NOTHING.has(imported?.code)) {
    return { uncertain: true };
  }
  const required = answer.require;
  if (typeof required?.path === "string") {
    if (!add(required.path)) return { uncertain: true };
  } else if (!LOADS_NOTHING.has(required?.code)) {
    return { uncertain: true };
  }
  return { files: [...files] };
}

/**
 * Where `specifier`, loaded by `module`, leads, as Playwright resolves it: a
 * Node.js built-in, the files Node.js loads for a bare name Playwright leaves
 * to it (`node`, each `local` or `external` as placeOf says), `uncertain` when
 * the check cannot tell which file Node.js loads, a file outside the
 * repository or in node_modules (`external`, and `mapped` when a tsconfig
 * alias led a bare name there), a file of the repository (relative to the
 * root), `noResolver` when Playwright's resolver cannot be loaded,
 * `noLauncher` when the package `launcherDir`, whose published run loads it,
 * installs no Playwright to start, or undefined when nothing is found.
 */
function resolveLoad(module, specifier, launcherDir) {
  if (isBuiltin(specifier)) return { builtin: true };
  const hook = playwrightResolver(packageOf(module));
  if (hook === undefined) return { noResolver: true };
  const byPath = specifier.startsWith(".") || isAbsolute(specifier);
  let resolved;
  try {
    resolved = hook(join(root, module), specifier);
  } catch {
    return undefined;
  }
  if (resolved === undefined) {
    if (byPath) return undefined;
    const loaded = nodeLoads(module, specifier, launcherDir);
    if (loaded.noLauncher) return { noLauncher: true };
    if (loaded.uncertain) return { uncertain: true };
    return loaded.files.length === 0 ? undefined : { node: loaded.files.map(placeOf) };
  }
  let real;
  try {
    real = realpathSync(resolved);
  } catch {
    return undefined;
  }
  const place = placeOf(real);
  return place.external ? { external: true, mapped: !byPath } : place;
}

/**
 * The problems of a published browser test `file`: it must be approved, load
 * only what is approved with it, and neither it nor any module of the
 * repository it loads may show a sign of handling a credential.
 */
function publishedProblems(file) {
  const found = [];
  const signs = (source, prefix) => {
    for (const [sign, what] of CREDENTIAL_SIGNS) {
      if (sign.test(source)) {
        found.push(
          `${prefix} ${what}; a browser test that may meet a credential must be sealed (drop ".public" from its name)`,
        );
      }
    }
  };
  const allowed = Object.hasOwn(approved, file) ? approved[file] : undefined;
  if (allowed === undefined) {
    found.push(
      `${file}: publishes its artefacts (*.public.browser.test.ts) but is not approved in ${APPROVAL}; list it there with every module it loads, or seal it (drop ".public" from its name)`,
    );
  }
  // Every module of the test loads in the one Playwright the package of the test starts.
  const launcherDir = packageOf(file);
  const seen = new Set([file]);
  const queue = [file];
  while (queue.length > 0) {
    const module = queue.shift();
    const source = readFileSync(join(root, module), "utf8");
    signs(
      source,
      module === file
        ? `${file}: publishes its artefacts (*.public.browser.test.ts) but`
        : `${module}: is loaded by ${file}, which publishes its artefacts, but`,
    );
    if (!CODE.test(module)) continue;
    const { loads, hidden, parsed } = loadsOf(module, source);
    if (!parsed) {
      found.push(`${module}: does not parse, so what it loads cannot be checked for ${file}`);
    }
    for (const name of hidden) {
      found.push(
        `${module}: uses ${name}, which can load a module the check cannot follow; ${file}, a published browser test, may not`,
      );
    }
    for (const specifier of loads) {
      if (specifier === null) {
        found.push(
          `${module}: loads a module whose name is worked out at run time, which ${file}, a published browser test, may not`,
        );
        continue;
      }
      const byPath = specifier.startsWith(".") || isAbsolute(specifier);
      if (!byPath && !allowed?.includes(specifier)) {
        found.push(
          `${module}: loads "${specifier}", which is not approved for ${file} in ${APPROVAL}`,
        );
        continue;
      }
      const target = resolveLoad(module, specifier, launcherDir);
      if (target === undefined) {
        found.push(`${module}: loads "${specifier}", which cannot be resolved`);
        continue;
      }
      if (target.noResolver) {
        found.push(
          `${module}: loads "${specifier}", which cannot be resolved as Playwright resolves it: its package installs no @playwright/test whose resolver the check can load`,
        );
        continue;
      }
      if (target.noLauncher) {
        found.push(
          `${module}: loads "${specifier}", which Playwright leaves to Node.js, and ${launcherDir} installs no @playwright/test whose command line is a file of its own, which its published run starts, so the check cannot resolve it as that run does`,
        );
        continue;
      }
      if (target.uncertain) {
        found.push(
          `${module}: loads "${specifier}", and the check cannot tell which file Node.js loads for it; ${file}, a published browser test, may load only what the check can follow`,
        );
        continue;
      }
      if (target.mapped) {
        // An approved name stands for its own package; a tsconfig alias that
        // sends it to another file of node_modules loads code nobody approved.
        found.push(
          `${module}: loads "${specifier}", which the tsconfig Playwright uses maps into node_modules or out of the repository; an approved name must load its own package`,
        );
        continue;
      }
      if (target.external && byPath) {
        // A package is approved by its name; a path into node_modules (or out
        // of the repository) would load one of its files that nobody approved.
        found.push(
          `${module}: loads "${specifier}" by its path, which leads into node_modules or out of the repository; load a package by its approved name`,
        );
        continue;
      }
      // The files of the repository it loads (Node.js may load one as an
      // import and another as a require): each must be approved, and is read.
      for (const { local } of target.node ?? [target]) {
        if (local === undefined) continue;
        if (/\.d\.[cm]?ts$/.test(local)) {
          found.push(
            `${module}: loads "${specifier}", which resolves to a declaration file, not to the code that runs`,
          );
          continue;
        }
        if (!allowed?.includes(local)) {
          found.push(`${module}: loads ${local}, which is not approved for ${file} in ${APPROVAL}`);
          continue;
        }
        if (!seen.has(local)) {
          seen.add(local);
          queue.push(local);
        }
      }
    }
  }
  return found;
}

/** The deepest workspace package that contains `file`. */
function packageOf(file) {
  let best;
  for (const dir of members) {
    if (file.startsWith(`${dir}/`) && (best === undefined || dir.length > best.length)) best = dir;
  }
  return best;
}

const problems = [];
for (const dir of tracked) {
  if (!members.has(dir)) {
    problems.push(`${dir}: has a package.json but is not a pnpm workspace package`);
  }
}

/** Packages with files of each class that needs its own script, by class name. */
const withTests = { db: new Set(), browser: new Set(), engines: new Set() };
for (const file of files) {
  if (!LOOKS_LIKE_A_TEST.test(basename(file))) continue;
  const dir = packageOf(file);
  if (dir === undefined) {
    problems.push(`${file}: is a test outside every workspace package, so nothing runs it`);
    continue;
  }
  const classes = classesOf(file.slice(dir.length + 1));
  if (classes.length === 0) {
    const patterns = Object.entries(TEST_CLASSES)
      .map(([name, testClass]) => `${name}: ${testClass.include.join(", ")}`)
      .join("; ");
    problems.push(
      `${file}: matches no test class in scripts/test-classes.mjs, so no required suite runs it (${patterns})`,
    );
  } else {
    for (const name of classes) withTests[name]?.add(dir);
    if (publishes(file.slice(dir.length + 1))) problems.push(...publishedProblems(file));
  }
}

for (const dir of [...members].sort()) {
  const manifest = JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8"));
  const scripts = manifest.scripts ?? {};
  const test = scriptProblem(scripts.test ?? "", dir, "unit", { needsRequire: false });
  if (test) problems.push(`${dir}: "test" script ${test}`);
  for (const [name, kind, files] of [
    ["db", "database", "*.db.test.ts"],
    ["browser", "browser", "*.browser.test.ts"],
    ["engines", "browser engine", "*.engines.test.ts"],
  ]) {
    const script = TEST_CLASSES[name].script;
    if (scripts[script] === undefined && !withTests[name].has(dir)) continue;
    if (scripts[script] === undefined) {
      problems.push(
        `${dir}: has ${kind} tests (${files}) but no "${script}" script, so CI never runs them`,
      );
    } else {
      const problem = scriptProblem(scripts[script], dir, name, { needsRequire: true });
      if (problem) problems.push(`${dir}: "${script}" script ${problem}`);
    }
  }
}
for (const file of Object.keys(approved)) {
  if (!files.includes(file) || !publishes(file.slice((packageOf(file) ?? "").length + 1))) {
    problems.push(
      `${APPROVAL}: approves ${file}, which is not a browser test that publishes its artefacts`,
    );
  }
}

/*
 * What runs before Playwright when pnpm starts the browser tests (a package
 * script runs `sh -c`, the package's "test:browser" runs `node`, the root's
 * runs `pnpm`): the real commands only, with no code or option of the
 * checkout. Playwright itself starts from absolute paths (playwrightLaunch);
 * these would run earlier, in the runner, which holds the job's settings.
 */
// A resolution setting the browser runs pass on would decide what a published test loads.
for (const name of [
  "NODE_OPTIONS",
  "NODE_PATH",
  "NODE_PRESERVE_SYMLINKS",
  "NODE_PRESERVE_SYMLINKS_MAIN",
]) {
  if (BROWSER_ENVIRONMENT.test(name)) {
    problems.push(
      `scripts/browser-environment.mjs: passes ${name} to the browser runs, which changes what a published test loads`,
    );
  }
}
// pnpm puts the package's node_modules/.bin, and the root's, ahead of PATH:
// an installed bin named like a command of that chain would run instead of it.
const COMMANDS = /^(?:node|sh|pnpm)(?:\.(?:cmd|exe|ps1))?$/i;
for (const dir of [...new Set([".", ...withTests.browser])].sort()) {
  for (let at = join(root, dir); ; at = dirname(at)) {
    const bins = join(at, "node_modules", ".bin");
    let names = [];
    try {
      names = readdirSync(bins);
    } catch {}
    for (const name of names.filter((each) => COMMANDS.test(each))) {
      problems.push(
        `${rel(join(bins, name))}: an installed command named like node, sh or pnpm runs in place of the real one when pnpm starts the browser tests; remove the package that installs it`,
      );
    }
    if (at === root) break;
  }
}
// pnpm runs a pnpmfile, passes nodeOptions to every script and runs every
// script with scriptShell, for every command, the browser tests too.
const STARTUP_SETTINGS = [
  "nodeOptions",
  "scriptShell",
  "pnpmfile",
  "globalPnpmfile",
  "configDependencies",
];
// As pnpm itself reads them, from every source and in any YAML syntax.
let settings;
try {
  settings = JSON.parse(
    execFileSync("pnpm", ["config", "list", "--json", "--ignore-pnpmfile"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    }),
  );
} catch (error) {
  problems.push(`cannot read pnpm's settings (pnpm config list): ${error.message}`);
}
for (const name of STARTUP_SETTINGS) {
  if (settings !== null && typeof settings === "object" && Object.hasOwn(settings, name)) {
    problems.push(
      `pnpm's settings set ${name} (pnpm config list: pnpm-workspace.yaml, the user's settings or the environment), with which pnpm runs code or Node.js options of the checkout for every script, the browser tests too; the browser job runs none`,
    );
  }
}
for (const file of [".pnpmfile.cjs", ".pnpmfile.mjs"]) {
  if (existsSync(join(root, file))) {
    problems.push(
      `${file}: pnpm runs it for every command, the browser tests too; the browser job runs no hook of the checkout`,
    );
  }
}
for (const [file, setting] of [
  [
    "pnpm-workspace.yaml",
    /^\s*["']?(nodeOptions|scriptShell|pnpmfile|globalPnpmfile|configDependencies)["']?\s*:/m,
  ],
  [".npmrc", /^\s*(node-options|script-shell|pnpmfile|global-pnpmfile)\s*=/m],
]) {
  let text = "";
  try {
    text = readFileSync(join(root, file), "utf8");
  } catch {}
  const found = setting.exec(text);
  if (found) {
    problems.push(
      `${file}: sets ${found[1]}, with which pnpm runs code or Node.js options of the checkout for every script, the browser tests too; the browser job runs none`,
    );
  }
}
const rootManifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
for (const name of STARTUP_SETTINGS) {
  if (rootManifest?.pnpm && Object.hasOwn(rootManifest.pnpm, name)) {
    problems.push(
      `package.json: sets pnpm.${name}, with which pnpm runs code or Node.js options of the checkout for every script, the browser tests too; the browser job runs none`,
    );
  }
}

if (members.size === 0) problems.push("the pnpm workspace has no packages");
if (problems.length > 0) {
  for (const problem of problems) console.error(`check-test-scripts: ${problem}`);
  process.exit(1);
}
console.log(
  `check-test-scripts: ${members.size} workspace packages have a guarded test script; ${withTests.db.size} run database tests; ${withTests.browser.size} run browser tests.`,
);
