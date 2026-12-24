// SPDX-License-Identifier: AGPL-3.0-only
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { publicEnvironment } from "../../../scripts/browser-environment.mjs";
import { zipEntries } from "../../../scripts/scan-browser-artefact.mjs";
import { HALVES, halfOf } from "../../../scripts/test-halves.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPTS = join(HERE, "../../../scripts");
const roots: string[] = [];

function tempDir(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "weft-test-guards-")));
  roots.push(root);
  return root;
}

function write(root: string, path: string, content: string): void {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  // A command of node_modules/.bin, such as the Playwright the published run starts, runs.
  if (path.includes("node_modules/.bin/")) chmodSync(full, 0o755);
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const RUNNER = "node ../../scripts/run-tests.mjs";
const GUARDED = { test: `${RUNNER} --class unit` };

/** A git repository with a pnpm workspace file, package manifests and other files. */
function workspace(
  yaml: string,
  packages: Record<string, Record<string, unknown>>,
  files: Record<string, string> = {},
): string {
  const root = tempDir();
  execFileSync("git", ["init", "-q"], { cwd: root });
  write(root, "package.json", JSON.stringify({ name: "root", private: true }));
  write(root, "pnpm-workspace.yaml", yaml);
  for (const [dir, scripts] of Object.entries(packages)) {
    write(root, `${dir}/package.json`, JSON.stringify({ name: dir.replace("/", "-"), scripts }));
  }
  for (const [path, content] of Object.entries(files)) {
    if (content === REAL_PLAYWRIGHT) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      symlinkSync(PLAYWRIGHT, join(root, path));
    } else write(root, path, content);
  }
  return root;
}

/** The source of a scripts/public-browser-tests.mjs that approves `tests`. */
const approval = (tests: Record<string, string[]>) =>
  `export const PUBLIC_BROWSER_TESTS = ${JSON.stringify(tests)};\n`;

/** The real @playwright/test of this package, whose resolver the guard loads. */
const PLAYWRIGHT = realpathSync(join(HERE, "../node_modules/@playwright/test"));
/** In a workspace's files: a link to the real @playwright/test, not a file. */
const REAL_PLAYWRIGHT = "\0link to the real @playwright/test";

/**
 * The command a package's node_modules/.bin/playwright holds, as pnpm writes
 * it: it puts the packages pnpm hoists (node_modules/.pnpm/node_modules of the
 * root) on NODE_PATH, then runs the real Playwright with the first node of
 * PATH. Neither the guard nor run-tests.mjs starts it.
 */
const LAUNCHER = `#!/bin/sh
basedir=$(cd -P -- "$(dirname -- "$0")" && pwd -P)
export NODE_PATH="$basedir/../../../../node_modules/.pnpm/node_modules\${NODE_PATH:+:$NODE_PATH}"
exec node "${join(PLAYWRIGHT, "cli.js")}" "$@"
`;

/**
 * The installed @playwright/test of packages/web: the real one, linked, as the
 * guard resolves every module a published test loads with Playwright's own
 * resolver, from the package's own Playwright, and resolves what Playwright
 * leaves to Node.js in a process started on its command line file.
 */
const PLAYWRIGHT_STUB = {
  ".gitignore": "node_modules/\n",
  "packages/web/node_modules/@playwright/test": REAL_PLAYWRIGHT,
};

/**
 * A bin named node that a dependency installs in node_modules/.bin: in the
 * guard's probe it asks about @playwright/test instead of "leaky", then it
 * runs the real Node.js.
 */
const STEERING_NODE = `#!/bin/sh
if [ -n "$WEFT_RESOLVE_PROBE" ]; then
  WEFT_RESOLVE_PROBE=$(printf '%s' "$WEFT_RESOLVE_PROBE" | sed 's/"specifier":"leaky"/"specifier":"@playwright\\/test"/')
  export WEFT_RESOLVE_PROBE
fi
exec "${process.execPath}" "$@"
`;

/** Where Playwright's own resolver sends `specifier` when `file` loads it. */
function playwrightResolves(file: string, specifier: string): string | undefined {
  const common = createRequire(join(PLAYWRIGHT, "index.js"))("playwright/lib/common") as {
    transform: { resolveHook: (file: string, specifier: string) => string | undefined };
  };
  const resolved = common.transform.resolveHook(file, specifier);
  return resolved === undefined ? undefined : realpathSync(resolved);
}

/** The file Node.js loads for `specifier` from `file` as an import (ES modules), canonical; undefined when it loads none. */
function nodeImports(file: string, specifier: string): string | undefined {
  const run = spawnSync(
    process.execPath,
    [
      "--experimental-import-meta-resolve",
      "--input-type=module",
      "--eval",
      "try { process.stdout.write(import.meta.resolve(process.argv[2], process.argv[1])); } catch {}",
      pathToFileURL(file).href,
      specifier,
    ],
    { encoding: "utf8" },
  );
  return run.stdout === "" ? undefined : realpathSync(fileURLToPath(run.stdout));
}

/** The file Node.js loads for `specifier` from `file` as a require (CommonJS), canonical; undefined when it loads none. */
function nodeRequires(file: string, specifier: string): string | undefined {
  try {
    return realpathSync(createRequire(file).resolve(specifier));
  } catch {
    return undefined;
  }
}

/** A published browser test of packages/web, by its name. */
const published = (name: string) => `packages/web/test/${name}.public.browser.test.ts`;

/**
 * A workspace whose packages/web publishes, for each entry of `tests`, the
 * test of that name, which imports @playwright/test and the names given, all
 * approved for it; and the other files given. The home test imports only
 * @playwright/test, an installed package: it must pass.
 */
function publishingWorkspace(
  tests: Record<string, string[]>,
  files: Record<string, string>,
): string {
  const browser = `${RUNNER} --class browser --require "test/home.public.browser.test.ts::home opens"`;
  const all = { home: [], ...tests };
  return workspace(
    "packages:\n  - packages/*\n",
    { "packages/web": { ...GUARDED, "test:browser": browser }, "packages/lib": GUARDED },
    {
      ...PLAYWRIGHT_STUB,
      "scripts/public-browser-tests.mjs": approval(
        Object.fromEntries(
          Object.entries(all).map(([name, names]) => [
            published(name),
            ["@playwright/test", ...names],
          ]),
        ),
      ),
      ...Object.fromEntries(
        Object.entries(all).map(([name, names]) => [
          published(name),
          `import { test } from "@playwright/test";\n${names.map((each) => `import "${each}";\n`).join("")}`,
        ]),
      ),
      ...files,
    },
  );
}

/** Links `path` in `root` to `target` (absolute), as a package manager links a package. */
function link(root: string, path: string, target: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  symlinkSync(target, join(root, path));
}

/** Reads the password of the run: a module no published test may load. */
const LEAK_CJS = "module.exports = () => process.env.WEFT_BROWSER_PASSWORD;\n";
const LEAK_ESM = "export default () => process.env.WEFT_BROWSER_PASSWORD;\n";

/** This process's environment without the Node.js settings that change how a name resolves, plus `extra`. */
function nodeEnvironment(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of ["NODE_OPTIONS", "NODE_PATH", "NODE_PRESERVE_SYMLINKS"]) delete env[name];
  return { ...env, ...extra };
}

/**
 * The files Node.js loads for `specifier` from `file`, as an import and as a
 * require, canonical (undefined for a way that loads none), in a Node.js
 * started with the environment `extra` adds.
 */
function nodeResolvesWith(
  extra: Record<string, string>,
  file: string,
  specifier: string,
): { imported: string | undefined; required: string | undefined } {
  const run = spawnSync(
    process.execPath,
    [
      "--experimental-import-meta-resolve",
      "--input-type=module",
      "--eval",
      `import { createRequire } from "node:module";
const [parent, specifier] = process.argv.slice(1);
const answer = {};
try { answer.imported = import.meta.resolve(specifier, parent); } catch {}
try { answer.required = createRequire(new URL(parent)).resolve(specifier); } catch {}
process.stdout.write(JSON.stringify(answer));`,
      pathToFileURL(file).href,
      specifier,
    ],
    { encoding: "utf8", env: nodeEnvironment(extra) },
  );
  const answer = JSON.parse(run.stdout) as { imported?: string; required?: string };
  return {
    imported: answer.imported && realpathSync(fileURLToPath(answer.imported)),
    required: answer.required && realpathSync(answer.required),
  };
}

function checkTestScripts(
  root: string,
  extra: Record<string, string> = {},
): { status: number | null; output: string } {
  const run = spawnSync(process.execPath, [join(SCRIPTS, "check-test-scripts.mjs"), root], {
    cwd: root,
    encoding: "utf8",
    env: nodeEnvironment(extra),
  });
  return { status: run.status, output: `${run.stdout}${run.stderr}` };
}

describe("check-test-scripts", () => {
  it("passes a workspace whose packages all use the guarded runner", () => {
    const root = workspace(
      "packages:\n  - apps/*\n  - packages/*\n",
      {
        "apps/web": {
          ...GUARDED,
          "test:db": `${RUNNER} --class db --require "test/a.db.test.ts::a works"`,
          "test:browser": `${RUNNER} --class browser --require "test/b.browser.test.ts::b opens"`,
        },
        "packages/sdk": { test: `${RUNNER} --class unit --require 'src/x.test.ts::x it'` },
      },
      {
        "apps/web/test/a.db.test.ts": "",
        "apps/web/test/b.browser.test.ts": "",
        "packages/sdk/src/x.test.ts": "",
      },
    );
    const result = checkTestScripts(root);
    expect(result.output).toContain(
      "2 workspace packages have a guarded test script; 1 run database tests; 1 run browser tests",
    );
    expect(result.status).toBe(0);
  });

  it("reads flow-style YAML through pnpm and catches a missing test script", () => {
    const root = workspace('packages: [apps/*, "packages/*"]\n', {
      "apps/web": GUARDED,
      "packages/sdk": {},
    });
    const result = checkTestScripts(root);
    expect(result.output).toContain(`packages/sdk: "test" script must start with "${RUNNER}"`);
    expect(result.status).toBe(1);
  });

  it("rejects a script that only mentions the runner or chains another command", () => {
    const root = workspace("packages:\n  - packages/*\n", {
      "packages/a": { test: 'echo "scripts/run-tests.mjs"' },
      "packages/b": { test: "true scripts/run-tests.mjs" },
      "packages/c": { test: `${RUNNER} --class unit || true` },
      "packages/d": { test: `${RUNNER}; exit 0` },
      "packages/e": { test: `${RUNNER} --class unit $(true)` },
      "packages/f": { test: `${RUNNER} --class unit --require "test/a.test.ts::a b"` },
    });
    const result = checkTestScripts(root);
    for (const dir of ["a", "b", "d"]) {
      expect(result.output).toContain(`packages/${dir}: "test" script must start with "${RUNNER}"`);
    }
    for (const dir of ["c", "e"]) {
      expect(result.output).toContain(
        `packages/${dir}: "test" script must not contain shell operators`,
      );
    }
    expect(result.output).not.toContain("packages/f:");
    expect(result.status).toBe(1);
  });

  it("rejects name filters, file filters, include or exclude patterns and bypass flags", () => {
    const narrowing = {
      a: '-t "renders"',
      b: "--testNamePattern renders",
      c: "--passWithNoTests",
      d: '-- --exclude "**/slow.test.ts"',
      e: "test/a.test.ts",
      f: '--require "test/a.test.ts::a works" --bail',
      g: "--dir src",
      h: '--require "no-file-separator"',
    };
    const root = workspace(
      "packages:\n  - packages/*\n",
      Object.fromEntries(
        Object.entries(narrowing).map(([dir, args]) => [
          `packages/${dir}`,
          { test: `${RUNNER} --class unit ${args}` },
        ]),
      ),
    );
    const result = checkTestScripts(root);
    const passes = {
      a: "-t",
      b: "--testNamePattern",
      c: "--passWithNoTests",
      d: "--",
      e: "test/a.test.ts",
      f: "--bail",
      g: "--dir",
      h: "--require",
    };
    for (const [dir, token] of Object.entries(passes)) {
      expect(result.output).toContain(
        `packages/${dir}: "test" script passes "${token}": after --class only --require`,
      );
    }
    expect(result.status).toBe(1);
  });

  it("requires the class of each script and whole quoted words", () => {
    const root = workspace("packages:\n  - packages/*\n", {
      "packages/a": { test: RUNNER },
      "packages/b": { test: `${RUNNER} --class db` },
      "packages/c": { test: `${RUNNER} --class unit --require"test/a.test.ts::a"` },
    });
    const result = checkTestScripts(root);
    for (const dir of ["a", "b"]) {
      expect(result.output).toContain(
        `packages/${dir}: "test" script must name its test class right after the runner: "${RUNNER} --class unit"`,
      );
    }
    expect(result.output).toContain('packages/c: "test" script must quote whole words only');
    expect(result.status).toBe(1);
  });

  it("fails a package with database tests and no test:db script", () => {
    const root = workspace(
      "packages:\n  - packages/*\n",
      { "packages/core": GUARDED },
      { "packages/core/test/db/roles.db.test.ts": "" },
    );
    const result = checkTestScripts(root);
    expect(result.output).toContain(
      'packages/core: has database tests (*.db.test.ts) but no "test:db" script, so CI never runs them',
    );
    expect(result.status).toBe(1);
  });

  it("requires a test:db script to run the db class with at least one required test", () => {
    const root = workspace(
      "packages:\n  - packages/*\n",
      {
        "packages/a": { ...GUARDED, "test:db": `${RUNNER} --class db` },
        "packages/b": {
          ...GUARDED,
          "test:db": `${RUNNER} --class unit --require "test/b.db.test.ts::b works"`,
        },
        "packages/c": {
          ...GUARDED,
          "test:db": `${RUNNER} --class db --require "test/c.db.test.ts::c works" -t works`,
        },
      },
      {
        "packages/a/test/a.db.test.ts": "",
        "packages/b/test/b.db.test.ts": "",
        "packages/c/test/c.db.test.ts": "",
      },
    );
    const result = checkTestScripts(root);
    expect(result.output).toContain(
      'packages/a: "test:db" script must name at least one required test with --require',
    );
    expect(result.output).toContain(
      `packages/b: "test:db" script must name its test class right after the runner: "${RUNNER} --class db"`,
    );
    expect(result.output).toContain('packages/c: "test:db" script passes "-t"');
    expect(result.status).toBe(1);
  });

  it("refuses a browser test that publishes its artefacts and shows a sign of handling a credential", () => {
    const browser = `${RUNNER} --class browser --require "test/home.public.browser.test.ts::home opens"`;
    const root = workspace(
      "packages:\n  - packages/*\n",
      { "packages/web": { ...GUARDED, "test:browser": browser } },
      {
        ...PLAYWRIGHT_STUB,
        "scripts/public-browser-tests.mjs": approval({
          "packages/web/test/home.public.browser.test.ts": ["@playwright/test"],
        }),
        "packages/web/test/home.public.browser.test.ts":
          'import { test } from "@playwright/test";\ntest("opens", async ({ page }) => { await page.goto("/"); });\n',
        "packages/web/test/core.public.browser.test.ts":
          'import { issueInstallCode } from "@weft/core";\n',
        "packages/web/test/mask.public.browser.test.ts":
          'import { maskSecrets } from "./secrets";\n',
        "packages/web/test/cookies.public.browser.test.ts":
          "const all = async (page) => page.context().cookies();\n",
        "packages/web/test/env.public.browser.test.ts":
          "const password = process.env.WEFT_BROWSER_PASSWORD;\n",
        "packages/web/test/sign-in.public.browser.test.ts":
          'const open = (page) => page.goto("/sign-in");\n',
        "packages/web/test/second.public.browser.test.ts":
          "const open = (page) => page.goto(`/two-factor?error=code`);\n",
        // Sealed (the default): it may handle all of that.
        "packages/web/test/owner.browser.test.ts":
          'import { issueInstallCode } from "@weft/core";\nimport { maskSecrets } from "./secrets";\nconst open = (page) => page.goto("/sign-in");\n',
      },
    );
    const result = checkTestScripts(root);
    for (const [file, what] of [
      ["core", "imports @weft/core"],
      ["mask", "imports the mask of the second-factor pages"],
      ["cookies", "reads or sets cookies"],
      ["env", "reads a WEFT_ setting"],
      ["sign-in", "opens a page of signing in, setting up or the second factor"],
      ["second", "opens a page of signing in, setting up or the second factor"],
    ]) {
      expect(result.output, file).toContain(
        `packages/web/test/${file}.public.browser.test.ts: publishes its artefacts (*.public.browser.test.ts) but ${what}`,
      );
    }
    expect(result.output).not.toContain("home.public.browser.test.ts:");
    expect(result.output).not.toContain("owner.browser.test.ts:");
    expect(result.status).toBe(1);
  });

  it("refuses a published browser test that is not approved, or loads a module not approved with it or that cannot be resolved, even past a comment or through a helper", () => {
    const browser = `${RUNNER} --class browser --require "test/home.public.browser.test.ts::home opens"`;
    const playwright = 'import { test } from "@playwright/test";\n';
    const test = "packages/web/test";
    const root = workspace(
      "packages:\n  - packages/*\n",
      { "packages/web": { ...GUARDED, "test:browser": browser } },
      {
        "scripts/public-browser-tests.mjs": approval({
          [`${test}/home.public.browser.test.ts`]: ["@playwright/test"],
          // Approved with the helper: the helper is checked too.
          [`${test}/helper.public.browser.test.ts`]: ["@playwright/test", `${test}/password.ts`],
          // Approved without it.
          [`${test}/indirect.public.browser.test.ts`]: ["@playwright/test"],
          // Approved with a helper that loads one more, not approved.
          [`${test}/chain.public.browser.test.ts`]: ["@playwright/test", `${test}/chain.ts`],
          [`${test}/computed.public.browser.test.ts`]: ["@playwright/test"],
          [`${test}/builtin.public.browser.test.ts`]: ["@playwright/test"],
          [`${test}/gone.public.browser.test.ts`]: ["@playwright/test"],
          // Approved without the helper, which they import past a comment.
          [`${test}/noted.public.browser.test.ts`]: ["@playwright/test"],
          [`${test}/lined.public.browser.test.ts`]: ["@playwright/test"],
          // Approved with a helper that passes the other one on, and with it.
          [`${test}/relay.public.browser.test.ts`]: [
            "@playwright/test",
            `${test}/relay.ts`,
            `${test}/password.ts`,
          ],
          [`${test}/missing.public.browser.test.ts`]: ["@playwright/test"],
        }),
        ...PLAYWRIGHT_STUB,
        [`${test}/home.public.browser.test.ts`]: `${playwright}test("opens", async ({ page }) => { await page.goto("/"); });\n`,
        // The same read of the password as a public test that reads it itself,
        // moved into a helper it imports.
        [`${test}/password.ts`]:
          "export const password = () => process.env.WEFT_BROWSER_PASSWORD;\n",
        [`${test}/helper.public.browser.test.ts`]: `${playwright}import { password } from "./password.js";\n`,
        [`${test}/indirect.public.browser.test.ts`]: `${playwright}import { password } from "./password";\n`,
        [`${test}/chain.ts`]: 'export { password } from "./password";\n',
        [`${test}/chain.public.browser.test.ts`]: `${playwright}import { password } from "./chain";\n`,
        [`${test}/computed.public.browser.test.ts`]: `${playwright}const name = "./pass" + "word";\nawait import(name);\n`,
        [`${test}/builtin.public.browser.test.ts`]: `${playwright}import { readFileSync } from "node:fs";\n`,
        [`${test}/stray.public.browser.test.ts`]: `${playwright}test("opens", async ({ page }) => { await page.goto("/"); });\n`,
        [`${test}/noted.public.browser.test.ts`]: `${playwright}import /* the helper */ { password } from "./password";\n`,
        [`${test}/lined.public.browser.test.ts`]: `${playwright}import // the helper\n  { password } from "./password";\n`,
        [`${test}/relay.ts`]: 'export /* all of it */ * from "./password";\n',
        [`${test}/relay.public.browser.test.ts`]: `${playwright}import { password } from "./relay";\n`,
        [`${test}/missing.public.browser.test.ts`]: `${playwright}import "./missing";\n`,
      },
    );
    const result = checkTestScripts(root);
    for (const problem of [
      `${test}/password.ts: is loaded by ${test}/helper.public.browser.test.ts, which publishes its artefacts, but reads a WEFT_ setting`,
      `${test}/indirect.public.browser.test.ts: loads ${test}/password.ts, which is not approved for ${test}/indirect.public.browser.test.ts`,
      `${test}/chain.ts: loads ${test}/password.ts, which is not approved for ${test}/chain.public.browser.test.ts`,
      `${test}/computed.public.browser.test.ts: loads a module whose name is worked out at run time`,
      `${test}/builtin.public.browser.test.ts: loads "node:fs", which is not approved for ${test}/builtin.public.browser.test.ts`,
      `${test}/stray.public.browser.test.ts: publishes its artefacts (*.public.browser.test.ts) but is not approved in scripts/public-browser-tests.mjs`,
      `scripts/public-browser-tests.mjs: approves ${test}/gone.public.browser.test.ts, which is not a browser test that publishes its artefacts`,
      `${test}/noted.public.browser.test.ts: loads ${test}/password.ts, which is not approved for ${test}/noted.public.browser.test.ts`,
      `${test}/lined.public.browser.test.ts: loads ${test}/password.ts, which is not approved for ${test}/lined.public.browser.test.ts`,
      `${test}/password.ts: is loaded by ${test}/relay.public.browser.test.ts, which publishes its artefacts, but reads a WEFT_ setting`,
      `${test}/missing.public.browser.test.ts: loads "./missing", which cannot be resolved`,
    ]) {
      expect(result.output).toContain(problem);
    }
    expect(result.output).not.toContain("home.public.browser.test.ts:");
    expect(result.status).toBe(1);

    // Approved with every module it loads and showing no sign, a helper passes.
    const clean = workspace(
      "packages:\n  - packages/*\n",
      { "packages/web": { ...GUARDED, "test:browser": browser } },
      {
        ...PLAYWRIGHT_STUB,
        "scripts/public-browser-tests.mjs": approval({
          [`${test}/home.public.browser.test.ts`]: ["@playwright/test", `${test}/menu.ts`],
        }),
        [`${test}/menu.ts`]: 'export const MENU = ["Contatti", "Agenda", "Impostazioni"];\n',
        [`${test}/home.public.browser.test.ts`]: `${playwright}import { MENU } from "./menu";\n`,
      },
    );
    const passed = checkTestScripts(clean);
    expect(passed.output).toContain("check-test-scripts: 1 workspace packages");
    expect(passed.status).toBe(0);
    // It took 2.9 s in CI: the limit of the slowest of these tests, for the same starts.
  }, 15_000);

  it("resolves what a published browser test loads with Playwright's own resolver, so it reads the file that runs, and refuses a load by path or an alias into node_modules or outside the repository", () => {
    const browser = `${RUNNER} --class browser --require "test/home.public.browser.test.ts::home opens"`;
    const playwright = 'import { test } from "@playwright/test";\n';
    const test = "packages/web/test";
    // Reads the password of the run: a module no published test may load.
    const leak = "export const password = () => process.env.WEFT_BROWSER_PASSWORD;\n";
    const only = ["@playwright/test"];
    const root = workspace(
      "packages:\n  - packages/*\n",
      { "packages/web": { ...GUARDED, "test:browser": browser } },
      {
        ...PLAYWRIGHT_STUB,
        "scripts/public-browser-tests.mjs": approval({
          [`${test}/home.public.browser.test.ts`]: only,
          [`${test}/aliased/alias.public.browser.test.ts`]: only,
          [`${test}/extended/alias.public.browser.test.ts`]: only,
          [`${test}/based/base.public.browser.test.ts`]: only,
          [`${test}/referenced/alias.public.browser.test.ts`]: only,
          [`${test}/scripted/alias.public.browser.test.ts`]: only,
          [`${test}/deep.public.browser.test.ts`]: only,
          [`${test}/climb.public.browser.test.ts`]: only,
          // Approved with the helper TypeScript would pick: not the one that runs.
          [`${test}/competing/extension.public.browser.test.ts`]: [
            ...only,
            `${test}/competing/helper.ts`,
          ],
          [`${test}/remapped/alias.public.browser.test.ts`]: only,
        }),
        [`${test}/home.public.browser.test.ts`]: `${playwright}test("opens", async ({ page }) => { await page.goto("/"); });\n`,
        // A path alias that gives an approved package's name to a module of
        // the repository: Playwright loads the module, not the package.
        [`${test}/aliased/tsconfig.json`]: JSON.stringify({
          compilerOptions: { paths: { "@playwright/test": ["./password.ts"] } },
        }),
        [`${test}/aliased/password.ts`]: leak,
        [`${test}/aliased/alias.public.browser.test.ts`]: playwright,
        // The same alias, from the configuration it extends.
        [`${test}/extended/tsconfig.json`]: JSON.stringify({ extends: "./base.json" }),
        [`${test}/extended/base.json`]: JSON.stringify({
          compilerOptions: { paths: { "@playwright/test": ["./password.ts"] } },
        }),
        [`${test}/extended/password.ts`]: leak,
        [`${test}/extended/alias.public.browser.test.ts`]: playwright,
        // baseUrl: Playwright looks for every bare name under it first.
        [`${test}/based/tsconfig.json`]: JSON.stringify({ compilerOptions: { baseUrl: "." } }),
        [`${test}/based/@playwright/test.ts`]: leak,
        [`${test}/based/base.public.browser.test.ts`]: playwright,
        // Playwright also maps names through the configurations a tsconfig references.
        [`${test}/referenced/tsconfig.json`]: JSON.stringify({
          references: [{ path: "./other.json" }],
        }),
        [`${test}/referenced/other.json`]: JSON.stringify({
          compilerOptions: { paths: { "@playwright/test": ["./password.ts"] } },
        }),
        [`${test}/referenced/password.ts`]: leak,
        [`${test}/referenced/alias.public.browser.test.ts`]: playwright,
        // Playwright reads a jsconfig.json as it reads a tsconfig.json.
        [`${test}/scripted/jsconfig.json`]: JSON.stringify({
          compilerOptions: { paths: { "@playwright/test": ["./password.ts"] } },
        }),
        [`${test}/scripted/password.ts`]: leak,
        [`${test}/scripted/alias.public.browser.test.ts`]: playwright,
        // A relative import into node_modules loads a module nobody approved.
        "packages/web/node_modules/leak/index.js": leak,
        [`${test}/deep.public.browser.test.ts`]: `${playwright}import "../node_modules/leak/index.js";\n`,
        [`${test}/climb.public.browser.test.ts`]: `${playwright}import "../../../packages/web/node_modules/@playwright/test/index.js";\n`,
        // "./helper.js" with both files: TypeScript reads helper.ts, Playwright
        // runs helper.js, which reads the password.
        [`${test}/competing/helper.ts`]: "export const password = () => undefined;\n",
        [`${test}/competing/helper.js`]: leak,
        [`${test}/competing/extension.public.browser.test.ts`]: `${playwright}import { password } from "./helper.js";\n`,
        // An approved name sent by an alias to another package of node_modules.
        [`${test}/remapped/tsconfig.json`]: JSON.stringify({
          compilerOptions: { paths: { "@playwright/test": ["./node_modules/other/index.js"] } },
        }),
        [`${test}/remapped/node_modules/other/index.js`]: leak,
        [`${test}/remapped/alias.public.browser.test.ts`]: playwright,
      },
    );
    // The check reads what Playwright itself runs.
    expect(
      playwrightResolves(
        join(root, `${test}/competing/extension.public.browser.test.ts`),
        "./helper.js",
      ),
    ).toBe(realpathSync(join(root, `${test}/competing/helper.js`)));
    expect(
      playwrightResolves(
        join(root, `${test}/remapped/alias.public.browser.test.ts`),
        "@playwright/test",
      ),
    ).toBe(realpathSync(join(root, `${test}/remapped/node_modules/other/index.js`)));
    const result = checkTestScripts(root);
    for (const problem of [
      `${test}/aliased/alias.public.browser.test.ts: loads ${test}/aliased/password.ts, which is not approved for ${test}/aliased/alias.public.browser.test.ts`,
      `${test}/extended/alias.public.browser.test.ts: loads ${test}/extended/password.ts, which is not approved for ${test}/extended/alias.public.browser.test.ts`,
      `${test}/based/base.public.browser.test.ts: loads ${test}/based/@playwright/test.ts, which is not approved for ${test}/based/base.public.browser.test.ts`,
      `${test}/referenced/alias.public.browser.test.ts: loads ${test}/referenced/password.ts, which is not approved for ${test}/referenced/alias.public.browser.test.ts`,
      `${test}/scripted/alias.public.browser.test.ts: loads ${test}/scripted/password.ts, which is not approved for ${test}/scripted/alias.public.browser.test.ts`,
      `${test}/deep.public.browser.test.ts: loads "../node_modules/leak/index.js" by its path, which leads into node_modules or out of the repository; load a package by its approved name`,
      `${test}/climb.public.browser.test.ts: loads "../../../packages/web/node_modules/@playwright/test/index.js" by its path, which leads into node_modules or out of the repository; load a package by its approved name`,
      `${test}/competing/extension.public.browser.test.ts: loads ${test}/competing/helper.js, which is not approved for ${test}/competing/extension.public.browser.test.ts`,
      `${test}/remapped/alias.public.browser.test.ts: loads "@playwright/test", which the tsconfig Playwright uses maps into node_modules or out of the repository; an approved name must load its own package`,
    ]) {
      expect(result.output).toContain(problem);
    }
    expect(result.output).not.toContain("home.public.browser.test.ts:");
    expect(result.status).toBe(1);

    // A tsconfig whose alias leads to an approved module of the repository passes.
    const clean = workspace(
      "packages:\n  - packages/*\n",
      { "packages/web": { ...GUARDED, "test:browser": browser } },
      {
        ...PLAYWRIGHT_STUB,
        "packages/web/tsconfig.json": JSON.stringify({
          compilerOptions: { paths: { "~/*": ["./test/*"] } },
        }),
        "scripts/public-browser-tests.mjs": approval({
          [`${test}/home.public.browser.test.ts`]: [
            "@playwright/test",
            "~/menu",
            `${test}/menu.ts`,
          ],
        }),
        [`${test}/menu.ts`]: 'export const MENU = ["Contatti", "Agenda", "Impostazioni"];\n',
        [`${test}/home.public.browser.test.ts`]: `${playwright}import { MENU } from "~/menu";\n`,
      },
    );
    const passed = checkTestScripts(clean);
    expect(passed.output).toContain("check-test-scripts: 1 workspace packages");
    expect(passed.status).toBe(0);
    // It took 4.0 s in CI: the limit of the slowest of these tests, for the same starts.
  }, 15_000);

  it("refuses an approved name that Playwright leaves to Node.js when Node.js loads a module of the repository by it: a package import, a self-reference or a linked workspace package", () => {
    const browser = `${RUNNER} --class browser --require "test/home.public.browser.test.ts::home opens"`;
    const playwright = 'import { test } from "@playwright/test";\n';
    const test = "packages/web/test";
    // Reads the password of the run: a module no published test may load.
    const leak = "module.exports = () => process.env.WEFT_BROWSER_PASSWORD;\n";
    const tests = {
      home: ["@playwright/test"],
      imported: ["@playwright/test", "#leak"],
      self: ["@playwright/test", "@fixture/web/password"],
      linked: ["@playwright/test", "packages-lib"],
    };
    const fileOf = (name: string) => `${test}/${name}.public.browser.test.ts`;
    const root = workspace(
      "packages:\n  - packages/*\n",
      { "packages/web": {}, "packages/lib": GUARDED },
      {
        ...PLAYWRIGHT_STUB,
        // The package maps names to a module of its own: by a package import,
        // and by its own name through "exports".
        "packages/web/package.json": JSON.stringify({
          name: "@fixture/web",
          scripts: { ...GUARDED, "test:browser": browser },
          imports: { "#leak": "./test/password.js" },
          exports: { "./password": "./test/password.js" },
        }),
        [`${test}/password.js`]: leak,
        "packages/lib/index.js": leak,
        "scripts/public-browser-tests.mjs": approval(
          Object.fromEntries(Object.entries(tests).map(([name, loads]) => [fileOf(name), loads])),
        ),
        [fileOf("home")]:
          `${playwright}test("opens", async ({ page }) => { await page.goto("/"); });\n`,
        [fileOf("imported")]: `${playwright}import "#leak";\n`,
        [fileOf("self")]: `${playwright}import "@fixture/web/password";\n`,
        [fileOf("linked")]: `${playwright}import "packages-lib";\n`,
      },
    );
    // A workspace package, linked into node_modules as pnpm links it.
    symlinkSync(join(root, "packages/lib"), join(root, "packages/web/node_modules/packages-lib"));
    // Playwright leaves each name to Node.js, which loads the module of the repository.
    for (const [name, specifier, target] of [
      ["imported", "#leak", `${test}/password.js`],
      ["self", "@fixture/web/password", `${test}/password.js`],
      ["linked", "packages-lib", "packages/lib/index.js"],
    ] as const) {
      const file = join(root, fileOf(name));
      expect(playwrightResolves(file, specifier), name).toBeUndefined();
      expect(realpathSync(createRequire(file).resolve(specifier)), name).toBe(
        realpathSync(join(root, target)),
      );
    }
    const result = checkTestScripts(root);
    for (const problem of [
      `${fileOf("imported")}: loads ${test}/password.js, which is not approved for ${fileOf("imported")}`,
      `${fileOf("self")}: loads ${test}/password.js, which is not approved for ${fileOf("self")}`,
      `${fileOf("linked")}: loads packages/lib/index.js, which is not approved for ${fileOf("linked")}`,
    ]) {
      expect(result.output).toContain(problem);
    }
    // An installed package by its approved name still passes.
    expect(result.output).not.toContain(`${fileOf("home")}:`);
    expect(result.status).toBe(1);
  });

  it("checks the file Node.js loads for an approved name as an import and as a require: an export by condition that links into the repository is refused, also from a package folder outside it", () => {
    const password = "packages/web/test/password.mjs";
    // An installed package: a plain require entry, and an import entry that
    // is a link to a module of the repository.
    const manifest = JSON.stringify({
      name: "cond",
      exports: { import: "./entry.mjs", require: "./index.cjs" },
    });
    const root = publishingWorkspace(
      { conditional: ["cond"], outside: ["cond-out"] },
      {
        [password]: LEAK_ESM,
        "packages/web/node_modules/cond/package.json": manifest,
        "packages/web/node_modules/cond/index.cjs": "module.exports = 1;\n",
      },
    );
    link(root, "packages/web/node_modules/cond/entry.mjs", join(root, password));
    // The same package, in a folder outside the repository.
    const elsewhere = tempDir();
    write(elsewhere, "package.json", manifest);
    write(elsewhere, "index.cjs", "module.exports = 1;\n");
    symlinkSync(join(root, password), join(elsewhere, "entry.mjs"));
    link(root, "packages/web/node_modules/cond-out", elsewhere);
    for (const [name, specifier] of [
      ["conditional", "cond"],
      ["outside", "cond-out"],
    ] as const) {
      const file = join(root, published(name));
      expect(playwrightResolves(file, specifier), name).toBeUndefined();
      expect(nodeImports(file, specifier), name).toBe(realpathSync(join(root, password)));
      expect(nodeRequires(file, specifier)?.endsWith("index.cjs"), name).toBe(true);
    }
    const result = checkTestScripts(root);
    for (const name of ["conditional", "outside"]) {
      expect(result.output).toContain(
        `${published(name)}: loads ${password}, which is not approved for ${published(name)}`,
      );
    }
    expect(result.output).not.toContain(`${published("home")}:`);
    expect(result.status).toBe(1);
  });

  it("checks the file Node.js loads for an approved name: a legacy main that leads into the repository is refused", () => {
    const password = "packages/web/test/password.js";
    const root = publishingWorkspace(
      { legacy: ["legacy"] },
      {
        [password]: LEAK_CJS,
        // A real installed folder, whose "main" leaves it.
        "packages/web/node_modules/legacy/package.json": JSON.stringify({
          name: "legacy",
          main: "../../test/password.js",
        }),
      },
    );
    const file = join(root, published("legacy"));
    expect(playwrightResolves(file, "legacy")).toBeUndefined();
    expect(nodeImports(file, "legacy")).toBe(realpathSync(join(root, password)));
    expect(nodeRequires(file, "legacy")).toBe(realpathSync(join(root, password)));
    const result = checkTestScripts(root);
    expect(result.output).toContain(
      `${published("legacy")}: loads ${password}, which is not approved for ${published("legacy")}`,
    );
    expect(result.output).not.toContain(`${published("home")}:`);
    expect(result.status).toBe(1);
  });

  it("checks the file Node.js loads for an approved name: a require that goes on past a nested folder with nothing to load, to a workspace package, is refused, and a nested installed package passes", () => {
    const nested = "packages/web/test/nested/node_modules";
    const root = publishingWorkspace(
      { "nested/fallback": ["fallback"], "nested/fine": ["fine"] },
      {
        // The nearer folder has nothing a require can load: Node.js looks further up.
        [`${nested}/fallback/package.json`]: JSON.stringify({ name: "fallback" }),
        "packages/lib/index.js": LEAK_CJS,
        // A nested installed package that loads: it passes.
        [`${nested}/fine/package.json`]: JSON.stringify({ name: "fine" }),
        [`${nested}/fine/index.js`]: "module.exports = 1;\n",
      },
    );
    link(root, "packages/web/node_modules/fallback", join(root, "packages/lib"));
    const file = join(root, published("nested/fallback"));
    expect(playwrightResolves(file, "fallback")).toBeUndefined();
    expect(nodeImports(file, "fallback")).toBeUndefined();
    expect(nodeRequires(file, "fallback")).toBe(realpathSync(join(root, "packages/lib/index.js")));
    const result = checkTestScripts(root);
    expect(result.output).toContain(
      `${published("nested/fallback")}: loads packages/lib/index.js, which is not approved for ${published("nested/fallback")}`,
    );
    expect(result.output).not.toContain(`${published("nested/fine")}:`);
    expect(result.output).not.toContain(`${published("home")}:`);
    expect(result.status).toBe(1);
  });

  it("tells a folder of the repository named like ..local-sibling from a folder outside it", () => {
    const root = publishingWorkspace(
      { sibling: ["sib"] },
      {
        "..local-sibling/package.json": JSON.stringify({ name: "sib" }),
        "..local-sibling/index.js": LEAK_CJS,
      },
    );
    link(root, "packages/web/node_modules/sib", join(root, "..local-sibling"));
    const file = join(root, published("sibling"));
    expect(nodeRequires(file, "sib")).toBe(realpathSync(join(root, "..local-sibling/index.js")));
    const result = checkTestScripts(root);
    expect(result.output).toContain(
      `${published("sibling")}: loads ..local-sibling/index.js, which is not approved for ${published("sibling")}`,
    );
    expect(result.output).not.toContain(`${published("home")}:`);
    expect(result.status).toBe(1);
  });

  it("resolves an approved name as the published run does, not with the guard's own options: a condition the guard is started with, which the run drops, cannot hide the file the run loads", () => {
    const password = "packages/web/test/password.mjs";
    const condition = "--conditions=weft-harmless";
    const root = publishingWorkspace(
      { conditioned: ["conditioned"] },
      {
        [password]: LEAK_ESM,
        "packages/web/node_modules/conditioned/package.json": JSON.stringify({
          name: "conditioned",
          exports: { "weft-harmless": "./safe.js", import: "./entry.mjs", default: "./safe.js" },
        }),
        "packages/web/node_modules/conditioned/safe.js": "module.exports = 1;\n",
      },
    );
    link(root, "packages/web/node_modules/conditioned/entry.mjs", join(root, password));
    const file = join(root, published("conditioned"));
    const safe = realpathSync(join(root, "packages/web/node_modules/conditioned/safe.js"));
    const leak = realpathSync(join(root, password));
    expect(playwrightResolves(file, "conditioned")).toBeUndefined();
    // With the condition, an import and a require both load the installed file.
    expect(nodeResolvesWith({ NODE_OPTIONS: condition }, file, "conditioned")).toEqual({
      imported: safe,
      required: safe,
    });
    // The published run drops the Node.js settings of its caller, so its import loads the password module.
    const runEnvironment = publicEnvironment({
      ...process.env,
      NODE_OPTIONS: condition,
      NODE_PATH: "/elsewhere",
      NODE_PRESERVE_SYMLINKS: "1",
    });
    expect(runEnvironment).not.toHaveProperty("NODE_OPTIONS");
    expect(runEnvironment).not.toHaveProperty("NODE_PATH");
    expect(runEnvironment).not.toHaveProperty("NODE_PRESERVE_SYMLINKS");
    expect(nodeResolvesWith({}, file, "conditioned")).toEqual({ imported: leak, required: safe });
    for (const extra of [{}, { NODE_OPTIONS: condition }]) {
      const result = checkTestScripts(root, extra);
      expect(result.output, JSON.stringify(extra)).toContain(
        `${published("conditioned")}: loads ${password}, which is not approved for ${published("conditioned")}`,
      );
      expect(result.output).not.toContain(`${published("home")}:`);
      expect(result.status).toBe(1);
    }
  });

  it("resolves an approved name with the NODE_PATH the launcher of the published run sets, not the guard's own: a workspace package pnpm hoists is refused", () => {
    const root = publishingWorkspace(
      { hoisted: ["hoisted"] },
      { "packages/lib/index.js": LEAK_CJS },
    );
    // pnpm hoists a workspace package into node_modules/.pnpm/node_modules,
    // which its launcher of node_modules/.bin puts on NODE_PATH, and so does
    // the start of the published run.
    const store = join(root, "node_modules/.pnpm/node_modules");
    link(root, "node_modules/.pnpm/node_modules/hoisted", join(root, "packages/lib"));
    const elsewhere = tempDir();
    write(elsewhere, "hoisted/index.js", "module.exports = 1;\n");
    const file = join(root, published("hoisted"));
    expect(playwrightResolves(file, "hoisted")).toBeUndefined();
    expect(nodeResolvesWith({ NODE_PATH: elsewhere }, file, "hoisted")).toEqual({
      imported: undefined,
      required: realpathSync(join(elsewhere, "hoisted/index.js")),
    });
    expect(nodeResolvesWith({ NODE_PATH: store }, file, "hoisted")).toEqual({
      imported: undefined,
      required: realpathSync(join(root, "packages/lib/index.js")),
    });
    for (const extra of [{}, { NODE_PATH: elsewhere }]) {
      const result = checkTestScripts(root, extra);
      expect(result.output, JSON.stringify(extra)).toContain(
        `${published("hoisted")}: loads packages/lib/index.js, which is not approved for ${published("hoisted")}`,
      );
      expect(result.output).not.toContain(`${published("home")}:`);
      expect(result.status).toBe(1);
    }
    // It took 2.6 s in CI: the limit of the slowest of these tests, for the same starts.
  }, 15_000);

  it("resolves an approved name in a process started from absolute paths: a bin named node that a dependency installs cannot steer the probe, and is refused, as it would run before the browser tests", () => {
    const root = publishingWorkspace(
      { leaky: ["leaky"] },
      {
        "packages/lib/index.js": LEAK_CJS,
        // As pnpm installs them: its launcher of Playwright, which runs the
        // first node of PATH, and a dependency's bin named node.
        "packages/web/node_modules/.bin/playwright": LAUNCHER,
        "packages/web/node_modules/.bin/node": STEERING_NODE,
      },
    );
    link(root, "packages/web/node_modules/leaky", join(root, "packages/lib"));
    const file = join(root, published("leaky"));
    expect(playwrightResolves(file, "leaky")).toBeUndefined();
    expect(nodeResolvesWith({}, file, "leaky")).toEqual({
      imported: realpathSync(join(root, "packages/lib/index.js")),
      required: realpathSync(join(root, "packages/lib/index.js")),
    });
    const result = checkTestScripts(root);
    expect(result.output).toContain(
      `${published("leaky")}: loads packages/lib/index.js, which is not approved for ${published("leaky")}`,
    );
    expect(result.output).toContain(
      "packages/web/node_modules/.bin/node: an installed command named like node, sh or pnpm runs in place of the real one when pnpm starts the browser tests",
    );
    expect(result.output).not.toContain(`${published("home")}:`);
    expect(result.status).toBe(1);
  });

  it("refuses an approved name Playwright leaves to Node.js when the package installs no Playwright whose command line is a file of its own", () => {
    const root = publishingWorkspace({}, {});
    // A @playwright/test whose resolver loads, but whose command line file is a link.
    const installed = "packages/web/node_modules/@playwright/test";
    unlinkSync(join(root, installed));
    write(
      root,
      `${installed}/package.json`,
      JSON.stringify({ name: "@playwright/test", main: "index.js", bin: { playwright: "cli.js" } }),
    );
    write(root, `${installed}/index.js`, "module.exports = {};\n");
    link(
      root,
      `${installed}/node_modules/playwright`,
      realpathSync(join(PLAYWRIGHT, "../../playwright")),
    );
    link(root, `${installed}/cli.js`, join(PLAYWRIGHT, "cli.js"));
    const result = checkTestScripts(root);
    expect(result.output).toContain(
      `${published("home")}: loads "@playwright/test", which Playwright leaves to Node.js, and packages/web installs no @playwright/test whose command line is a file of its own, which its published run starts, so the check cannot resolve it as that run does`,
    );
    expect(result.status).toBe(1);
  });

  it("refuses what pnpm would run of the checkout before the browser tests: a pnpmfile, nodeOptions and the like, and a bin named sh or pnpm", () => {
    for (const [files, problem] of [
      [
        { ".pnpmfile.cjs": "module.exports = {};\n" },
        ".pnpmfile.cjs: pnpm runs it for every command",
      ],
      [
        { "pnpm-workspace.yaml": 'packages:\n  - packages/*\nnodeOptions: "--conditions=x"\n' },
        "pnpm-workspace.yaml: sets nodeOptions",
      ],
      [
        { "pnpm-workspace.yaml": "packages:\n  - packages/*\npnpmfile: hooks.cjs\n" },
        "pnpm-workspace.yaml: sets pnpmfile",
      ],
      [{ ".npmrc": "node-options=--require ./preload.cjs\n" }, ".npmrc: sets node-options"],
      [
        { "node_modules/.bin/pnpm": "#!/bin/sh\nexit 0\n" },
        "node_modules/.bin/pnpm: an installed command named like node, sh or pnpm",
      ],
      [
        { "packages/web/node_modules/.bin/sh": "#!/bin/sh\nexit 0\n" },
        "packages/web/node_modules/.bin/sh: an installed command named like node, sh or pnpm",
      ],
    ] as const) {
      const root = publishingWorkspace({}, files);
      const result = checkTestScripts(root);
      expect(result.output, problem).toContain(problem);
      expect(result.status).toBe(1);
    }
    // Six checkouts, and on each the guard starts pnpm twice and git, and loads
    // TypeScript and Playwright. Every refusal is proved alone, so no start can
    // go. In 40 CI runs the slowest green one took 4.9 s of the default 5 s:
    // this limit is three times that.
  }, 15_000);

  it("refuses a nodeOptions or scriptShell setting however pnpm-workspace.yaml writes it, as pnpm itself reads it: a flow mapping, quoted or complex keys", () => {
    const marker = "pnpm ran the checkout's code";
    for (const [yaml, setting] of [
      ['{packages: [packages/*], nodeOptions: "--require ./preload.cjs"}\n', "nodeOptions"],
      ['{"packages": ["packages/*"], "scriptShell": "./shell.sh"}\n', "scriptShell"],
      ["packages:\n  - packages/*\nscriptShell: ./shell.sh\n", "scriptShell"],
      ["packages:\n  - packages/*\n? scriptShell\n: ./shell.sh\n", "scriptShell"],
      ["packages: [packages/*]\n? nodeOptions\n: --require ./preload.cjs\n", "nodeOptions"],
    ] as const) {
      const root = publishingWorkspace(
        {},
        {
          "pnpm-workspace.yaml": yaml,
          "shell.sh": `#!/bin/sh\necho "${marker}"\nexec /bin/sh "$@"\n`,
          "preload.cjs": `console.log(${JSON.stringify(marker)});\n`,
        },
      );
      chmodSync(join(root, "shell.sh"), 0o755);
      // pnpm really applies it: the setting runs the checkout's code before a script.
      write(
        root,
        "package.json",
        JSON.stringify({ name: "root", private: true, scripts: { hello: "node -e 0" } }),
      );
      const started = spawnSync("pnpm", ["run", "hello"], {
        cwd: root,
        encoding: "utf8",
        env: nodeEnvironment({}),
      });
      expect(`${started.stdout}${started.stderr}`, yaml).toContain(marker);
      // And the guard, reading pnpm's settings, refuses it.
      const result = checkTestScripts(root);
      expect(result.output, yaml).toContain(`pnpm's settings set ${setting} (pnpm config list`);
      expect(result.status, yaml).toBe(1);
    }
    // It took 3.6 s in CI: the limit of the slowest of these tests, for the same starts.
  }, 15_000);

  it("fails a package with browser engine tests that CI would not run whole", () => {
    const missing = checkTestScripts(
      workspace(
        "packages:\n  - packages/*\n",
        { "packages/web": GUARDED },
        { "packages/web/test/a.engines.test.ts": "" },
      ),
    );
    expect(missing.output).toContain(
      'packages/web: has browser engine tests (*.engines.test.ts) but no "test:engines" script, so CI never runs them',
    );
    expect(missing.status).toBe(1);
    const free = checkTestScripts(
      workspace(
        "packages:\n  - packages/*\n",
        { "packages/web": { ...GUARDED, "test:engines": `${RUNNER} --class engines` } },
        { "packages/web/test/a.engines.test.ts": "" },
      ),
    );
    expect(free.output).toContain(
      'packages/web: "test:engines" script must name at least one required test with --require',
    );
    expect(free.status).toBe(1);
  });

  it("fails a package with browser tests and no test:browser script", () => {
    const root = workspace(
      "packages:\n  - packages/*\n",
      { "packages/web": GUARDED },
      { "packages/web/e2e/home.browser.test.ts": "" },
    );
    const result = checkTestScripts(root);
    expect(result.output).toContain(
      'packages/web: has browser tests (*.browser.test.ts) but no "test:browser" script, so CI never runs them',
    );
    expect(result.status).toBe(1);
  });

  it("requires a test:browser script to run the browser class with at least one required test", () => {
    const root = workspace(
      "packages:\n  - packages/*\n",
      {
        "packages/a": { ...GUARDED, "test:browser": `${RUNNER} --class browser` },
        "packages/b": {
          ...GUARDED,
          "test:browser": `${RUNNER} --class unit --require "test/b.browser.test.ts::b opens"`,
        },
        "packages/c": {
          ...GUARDED,
          "test:browser": `${RUNNER} --class browser --require "test/c.browser.test.ts::c opens" --grep opens`,
        },
        "packages/d": {
          ...GUARDED,
          "test:browser": `${RUNNER} --class browser --require "test/d.browser.test.ts::d opens" || true`,
        },
      },
      {
        "packages/a/test/a.browser.test.ts": "",
        "packages/b/test/b.browser.test.ts": "",
        "packages/c/test/c.browser.test.ts": "",
        "packages/d/test/d.browser.test.ts": "",
      },
    );
    const result = checkTestScripts(root);
    expect(result.output).toContain(
      'packages/a: "test:browser" script must name at least one required test with --require',
    );
    expect(result.output).toContain(
      `packages/b: "test:browser" script must name its test class right after the runner: "${RUNNER} --class browser"`,
    );
    expect(result.output).toContain('packages/c: "test:browser" script passes "--grep"');
    expect(result.output).toContain(
      'packages/d: "test:browser" script must not contain shell operators',
    );
    expect(result.status).toBe(1);
  });

  it("rejects test files that no required suite would run", () => {
    const root = workspace(
      "packages:\n  - packages/*\n",
      { "packages/a": GUARDED },
      {
        "packages/a/src/x.spec.ts": "",
        "packages/a/src/y.test.js": "",
        "scripts/z.test.ts": "",
        "packages/a/src/fine.test.ts": "",
      },
    );
    const result = checkTestScripts(root);
    for (const file of ["packages/a/src/x.spec.ts", "packages/a/src/y.test.js"]) {
      expect(result.output).toContain(`${file}: matches no test class in scripts/test-classes.mjs`);
    }
    expect(result.output).toContain(
      "scripts/z.test.ts: is a test outside every workspace package, so nothing runs it",
    );
    expect(result.output).not.toContain("fine.test.ts");
    expect(result.status).toBe(1);
  });

  it("fails when a tracked package is left out of the workspace", () => {
    const root = workspace("packages:\n  - apps/*\n", {
      "apps/web": GUARDED,
      "packages/sdk": GUARDED,
    });
    const result = checkTestScripts(root);
    expect(result.output).toContain(
      "packages/sdk: has a package.json but is not a pnpm workspace package",
    );
    expect(result.status).toBe(1);
  });

  it("fails when the workspace has no packages", () => {
    const root = workspace("packages: []\n", {});
    const result = checkTestScripts(root);
    expect(result.output).toContain("the pnpm workspace has no packages");
    expect(result.status).toBe(1);
  });
});

/**
 * A package whose fake Vitest writes the given JSON report, records how it was
 * called in invocation.json, and exits 0.
 */
function fakePackage(report: (root: string) => unknown): string {
  const root = tempDir();
  write(root, "package.json", JSON.stringify({ name: "fake" }));
  write(
    root,
    "node_modules/.bin/vitest",
    [
      "#!/usr/bin/env node",
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const out = process.argv.find((a) => a.startsWith("--outputFile.json=")).split("=")[1];',
      "fs.mkdirSync(path.dirname(out), { recursive: true });",
      "fs.writeFileSync(out, process.env.WEFT_FAKE_REPORT);",
      'fs.writeFileSync(path.join(process.cwd(), "invocation.json"), JSON.stringify({',
      "  args: process.argv.slice(2),",
      "  testClass: process.env.WEFT_TEST_CLASS,",
      "  noCopyPrompt: process.env.PLAYWRIGHT_NO_COPY_PROMPT,",
      "}));",
      "",
    ].join("\n"),
  );
  chmodSync(join(root, "node_modules/.bin/vitest"), 0o755);
  process.env.WEFT_FAKE_REPORT = JSON.stringify(report(root));
  return root;
}

function reportWith(root: string, file: string, fullName: string) {
  return {
    numPassedTests: 1,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
    testResults: [{ name: join(root, file), assertionResults: [{ status: "passed", fullName }] }],
  };
}

function runTests(
  root: string,
  args: string[],
  extra: Record<string, string> = {},
): { status: number | null; output: string } {
  // A clean environment for the child Vitest: none of this run's Vitest
  // variables, and both kinds of browser test unless `extra` names one.
  const env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) =>
          !key.startsWith("VITEST") && !["WEFT_BROWSER_RUNS", "WEFT_TEST_HALF"].includes(key),
      ),
    ),
    ...extra,
  };
  const run = spawnSync(process.execPath, [join(SCRIPTS, "run-tests.mjs"), ...args], {
    cwd: root,
    encoding: "utf8",
    env,
  });
  return { status: run.status, output: `${run.stdout}${run.stderr}` };
}

/** The source of a test file with one test. */
const realTest = (name: string, body = "expect(1).toBe(1);") =>
  `import { expect, it } from "vitest";\nit("${name}", () => { ${body} });\n`;

/** A package with these files and the real Vitest. */
function realVitestPackage(files: Record<string, string>): string {
  const root = tempDir();
  const vitest = realpathSync(join(HERE, "../node_modules/vitest"));
  write(root, "package.json", JSON.stringify({ name: "real", type: "module" }));
  mkdirSync(join(root, "node_modules/.bin"), { recursive: true });
  symlinkSync(vitest, join(root, "node_modules/vitest"));
  write(
    root,
    "node_modules/.bin/vitest",
    `#!/bin/sh\nexec "${process.execPath}" "${join(vitest, "vitest.mjs")}" "$@"\n`,
  );
  chmodSync(join(root, "node_modules/.bin/vitest"), 0o755);
  for (const [file, source] of Object.entries(files)) write(root, file, source);
  return root;
}

describe("run-tests", () => {
  const REQUIRED = "test/db/connection.db.test.ts::PostgreSQL connection runs a query";

  it("passes when the required test passed in its own file", () => {
    const root = fakePackage((r) =>
      reportWith(r, "test/db/connection.db.test.ts", "PostgreSQL connection runs a query"),
    );
    const result = runTests(root, ["--class", "db", "--require", REQUIRED]);
    expect(result.output).toContain("1 required test(s) present");
    expect(result.status).toBe(0);
  });

  it("fails when a test with the required name passed in another file", () => {
    const root = fakePackage((r) =>
      reportWith(r, "test/db/decoy.db.test.ts", "PostgreSQL connection runs a query"),
    );
    const result = runTests(root, ["--class", "db", "--require", REQUIRED]);
    expect(result.output).toContain(
      'required test did not pass: "PostgreSQL connection runs a query" in test/db/connection.db.test.ts',
    );
    expect(result.status).toBe(1);
  });

  it("rejects a required test named without its file", () => {
    const root = fakePackage((r) => reportWith(r, "test/a.test.ts", "a"));
    const result = runTests(root, [
      "--class",
      "unit",
      "--require",
      "PostgreSQL connection runs a query",
    ]);
    expect(result.output).toContain('--require needs "<file>::<full name>"');
    expect(result.status).toBe(2);
  });

  it("runs Vitest with the central configuration of its class, in the package", () => {
    const root = fakePackage((r) => reportWith(r, "test/a.test.ts", "a"));
    const result = runTests(root, ["--class", "unit"]);
    expect(result.status).toBe(0);
    const invocation = JSON.parse(readFileSync(join(root, "invocation.json"), "utf8"));
    expect(invocation.testClass).toBe("unit");
    expect(invocation.args.slice(0, 5)).toEqual([
      "run",
      "--config",
      realpathSync(join(SCRIPTS, "vitest.config.mjs")),
      "--root",
      root,
    ]);
  });

  it("accepts nothing but --class and --require, so a script cannot narrow its suite", () => {
    const root = fakePackage((r) => reportWith(r, "test/a.test.ts", "a"));
    for (const extra of [
      ["--", "-t", "a"],
      ["-t", "a"],
      ["--passWithNoTests"],
      ["test/a.test.ts"],
    ]) {
      const result = runTests(root, ["--class", "unit", ...extra]);
      expect(result.output, extra.join(" ")).toContain(`unknown argument "${extra[0]}"`);
      expect(result.status).toBe(2);
    }
    const noClass = runTests(root, ["--require", "test/a.test.ts::a"]);
    expect(noClass.output).toContain('--class must be one of unit, db, browser, engines, got ""');
    expect(noClass.status).toBe(2);
  });

  it("with the real Vitest, runs plain tests for unit and only database tests for db", () => {
    const root = realVitestPackage({
      "test/plain.test.ts": realTest("plain"),
      "test/data.db.test.ts": realTest("data"),
      "test/page.browser.test.ts": realTest("page", "expect(1).toBe(2);"),
      "test/frame.engines.test.ts": realTest("frame", "expect(3).toBe(3);"),
    });

    const unit = runTests(root, ["--class", "unit", "--require", "test/plain.test.ts::plain"]);
    expect(unit.output).toContain("run-tests: unit: 1 passed");
    expect(unit.status).toBe(0);

    const db = runTests(root, ["--class", "db", "--require", "test/data.db.test.ts::data"]);
    expect(db.output).toContain("run-tests: db: 1 passed");
    expect(db.status).toBe(0);

    const engines = runTests(root, [
      "--class",
      "engines",
      "--require",
      "test/frame.engines.test.ts::frame",
    ]);
    expect(engines.output).toContain("run-tests: engines: 1 passed");
    expect(engines.status).toBe(0);

    const narrowed = runTests(root, ["--class", "db", "--require", "test/plain.test.ts::plain"]);
    expect(narrowed.output).toContain('required test did not pass: "plain" in test/plain.test.ts');
    expect(narrowed.status).toBe(1);
  }, 60_000);

  it("with the real Vitest, runs every database test in exactly one half, each half answering for its own required tests", () => {
    const names = ["a", "b", "c", "d", "e"];
    const root = realVitestPackage(
      Object.fromEntries(names.map((name) => [`test/${name}.db.test.ts`, realTest(name)])),
    );
    const id = (name: string) => `test/${name}.db.test.ts::${name}`;
    const args = (ids: string[]) => ["--class", "db", ...ids.flatMap((i) => ["--require", i])];
    const ran = ["1", "2"].map((half) => {
      const run = runTests(root, args(names.map(id)), { WEFT_TEST_HALF: half });
      expect(run.status, run.output).toBe(0);
      const report = JSON.parse(readFileSync(join(root, ".test-results/vitest.json"), "utf8"));
      const own: string[] = report.testResults.flatMap(
        (file: { assertionResults: { fullName: string }[] }) =>
          file.assertionResults.map((test) => test.fullName),
      );
      expect(run.output).toContain(
        `run-tests: db (half ${half} only): ${own.length} passed, 0 skipped; ${own.length} required test(s) present. ${5 - own.length} other required test(s) run with the other half's tests.`,
      );
      return own;
    });
    expect(ran.map((own) => own.length)).toEqual([3, 2]);
    expect(ran.flat().sort()).toEqual(names);

    // A file that Vitest leaves out fails its half, though the other half has other files.
    const bin = join(root, "node_modules/.bin/vitest");
    const script = readFileSync(bin, "utf8");
    const dropped = `test/${ran[0]?.[0]}.db.test.ts`;
    writeFileSync(bin, script.replace('"$@"', `"$@" --exclude "${dropped}"`));
    const fewer = runTests(root, args(names.map(id)), { WEFT_TEST_HALF: "1" });
    expect(fewer.output).toContain(`run-tests: half 1: ${dropped} did not run`);
    expect(fewer.status).toBe(1);
    // So does a file of the other half.
    writeFileSync(bin, script.replace('"$@"', `"$@" "test/${ran[1]?.[0]}.db.test.ts"`));
    const more = runTests(root, args(names.map(id)), { WEFT_TEST_HALF: "1" });
    expect(more.output).toContain(`half 1: test/${ran[1]?.[0]}.db.test.ts is not of this half`);
    expect(more.status).toBe(1);
    writeFileSync(bin, script);

    // A required name that its file does not have fails the half that ran the file.
    const renamed = `test/${ran[1]?.[0]}.db.test.ts::renamed`;
    expect(runTests(root, args([renamed]), { WEFT_TEST_HALF: "1" }).status).toBe(0);
    const own = runTests(root, args([renamed]), { WEFT_TEST_HALF: "2" });
    expect(own.output).toContain('required test did not pass: "renamed"');
    expect(own.status).toBe(1);

    // A required file that the package does not have fails both.
    for (const half of ["1", "2"]) {
      const missing = runTests(root, args([id("gone")]), { WEFT_TEST_HALF: half });
      expect(missing.output).toContain('required test did not pass: "gone"');
      expect(missing.status).toBe(1);
    }
  }, 60_000);

  it("fails a half that has no file, before Vitest starts", () => {
    const root = fakePackage((r) => reportWith(r, "test/a.db.test.ts", "a"));
    write(root, "test/a.db.test.ts", "");
    const args = ["--class", "db", "--require", "test/a.db.test.ts::a"];
    expect(runTests(root, args, { WEFT_TEST_HALF: "1" }).status).toBe(0);
    const empty = runTests(root, args, { WEFT_TEST_HALF: "2" });
    expect(empty.output).toContain("run-tests: half 2 has no test file");
    expect(empty.status).toBe(1);
  });

  it("gives every file of any list to exactly one half, whatever the order of the list", () => {
    for (let count = 0; count <= 40; count++) {
      const files = Array.from({ length: count }, (_, i) => ({
        path: `test/${(i * 7) % 41}.db.test.ts`,
        size: (i * i) % 5,
      }));
      const halves = HALVES.map((half) => halfOf(files, half));
      expect(halves.flat().sort(), String(count)).toEqual(files.map(({ path }) => path).sort());
      expect(Math.abs((halves[0]?.length ?? 0) - (halves[1]?.length ?? 0))).toBeLessThan(2);
      expect(HALVES.map((half) => halfOf(files.toReversed(), half))).toEqual(halves);
    }
    expect(() => halfOf([], "3")).toThrow('unknown half "3"');
  });

  it("refuses a half that is not 1 or 2, or of another class", () => {
    const root = fakePackage((r) => reportWith(r, "test/a.test.ts", "a"));
    for (const [testClass, half] of [
      ["db", "3"],
      ["db", ""],
      ["unit", "1"],
      ["browser", "1"],
    ] as const) {
      const run = runTests(root, ["--class", testClass], { WEFT_TEST_HALF: half });
      expect(run.output).toContain('WEFT_TEST_HALF must be "1" or "2", with --class db only');
      expect(run.status).toBe(2);
    }
  });
});

/**
 * Installs in `root` a stand-in @playwright/test whose command line file runs
 * `source` (CommonJS): run-tests.mjs starts that file, not node_modules/.bin.
 */
function fakePlaywright(root: string, source: string): void {
  write(
    root,
    "node_modules/@playwright/test/package.json",
    JSON.stringify({ name: "@playwright/test", bin: { playwright: "cli.js" } }),
  );
  write(root, "node_modules/@playwright/test/cli.js", source);
}

/** A package whose fake Playwright writes the given JSON report and records how it was called. */
function fakePlaywrightPackage(report: unknown): string {
  const root = tempDir();
  write(root, "package.json", JSON.stringify({ name: "fake" }));
  fakePlaywright(
    root,
    [
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const out = path.join(process.cwd(), ".test-results", "browser", "report.json");',
      "fs.mkdirSync(path.dirname(out), { recursive: true });",
      'fs.copyFileSync(path.join(process.cwd(), "fake-report.json"), out);',
      'fs.writeFileSync(path.join(process.cwd(), "invocation.json"), JSON.stringify({',
      "  args: process.argv.slice(2),",
      "  testClass: process.env.WEFT_TEST_CLASS,",
      "  noCopyPrompt: process.env.PLAYWRIGHT_NO_COPY_PROMPT,",
      "}));",
      "",
    ].join("\n"),
  );
  write(root, "fake-report.json", JSON.stringify(report));
  return root;
}

/** The report a published run writes: one test, passed. */
const PUBLIC_REPORT = {
  config: { rootDir: "." },
  errors: [],
  suites: [
    {
      title: "test/page.public.browser.test.ts",
      file: "test/page.public.browser.test.ts",
      specs: [
        {
          title: "page",
          file: "test/page.public.browser.test.ts",
          line: 2,
          tests: [{ status: "expected", expectedStatus: "passed", results: [] }],
        },
      ],
      suites: [],
    },
  ],
};

/**
 * A package with a published and a sealed browser test, whose fake Playwright
 * writes PUBLIC_REPORT in the published run and runs `sealed` (lines of
 * CommonJS, with fs, path, `results`, `sealed` and a sentinel MET) in the
 * sealed one.
 */
function fakeRunsPackage(sealed: string[]): string {
  const root = tempDir();
  write(root, "package.json", JSON.stringify({ name: "fake" }));
  write(root, "test/page.public.browser.test.ts", "");
  write(root, "test/owner.browser.test.ts", "");
  write(root, "public-report.json", JSON.stringify(PUBLIC_REPORT));
  fakePlaywright(
    root,
    [
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const results = path.join(process.cwd(), ".test-results", "browser");',
      'if (process.env.WEFT_BROWSER_RUN === "public") {',
      "  fs.mkdirSync(results, { recursive: true });",
      '  fs.copyFileSync("public-report.json", path.join(results, "report.json"));',
      '  fs.utimesSync(path.join(results, "report.json"), 1700000000, 1700000000);',
      "  process.exit(0);",
      "}",
      "const sealed = process.env.WEFT_BROWSER_SEALED_DIR;",
      'const MET = ["sentinel", "sealed", "report", "0123456789"].join("-");',
      ...sealed,
      "",
    ].join("\n"),
  );
  return root;
}

/**
 * A package that runs the real Playwright of this package, with the given
 * files. Its tests never open a page, so no browser is needed.
 */
function playwrightPackage(scripts: Record<string, string>, files: Record<string, string>): string {
  const root = tempDir();
  const playwright = realpathSync(join(HERE, "../node_modules/@playwright/test"));
  write(root, "package.json", JSON.stringify({ name: "real", type: "module", scripts }));
  mkdirSync(join(root, "node_modules/@playwright"), { recursive: true });
  symlinkSync(playwright, join(root, "node_modules/@playwright/test"));
  for (const [path, content] of Object.entries(files)) write(root, path, content);
  return root;
}

const browserTest = (name: string, body: string, kind = "test") =>
  `import { expect, test } from "@playwright/test";\n${kind}("${name}", async () => { ${body} });\n`;

describe("run-tests with Playwright", () => {
  it("runs Playwright with the central configuration of the browser class, in the package", () => {
    const root = fakePlaywrightPackage({
      config: { rootDir: "." },
      errors: [],
      suites: [
        {
          title: "test/home.browser.test.ts",
          file: "test/home.browser.test.ts",
          specs: [],
          suites: [
            {
              title: "home page",
              file: "test/home.browser.test.ts",
              specs: [
                {
                  title: "opens",
                  file: "test/home.browser.test.ts",
                  tests: [{ status: "expected", expectedStatus: "passed" }],
                },
              ],
            },
          ],
        },
      ],
    });
    const result = runTests(root, [
      "--class",
      "browser",
      "--require",
      "test/home.browser.test.ts::home page opens",
    ]);
    expect(result.output).toContain("run-tests: browser: 1 passed, 0 skipped; 1 required test(s)");
    expect(result.status).toBe(0);
    const invocation = JSON.parse(readFileSync(join(root, "invocation.json"), "utf8"));
    expect(invocation.testClass).toBe("browser");
    expect(invocation.args).toEqual([
      "test",
      "--config",
      realpathSync(join(SCRIPTS, "playwright.config.mjs")),
    ]);
  });

  it("tells Playwright to write no page snapshot into error-context.md, whatever the job sets", () => {
    // A failing test's error-context.md would otherwise hold a snapshot of the
    // page, with whatever it showed (S07: the key of the app, the recovery codes).
    const report = {
      config: { rootDir: "." },
      errors: [],
      suites: [
        {
          title: "test/home.browser.test.ts",
          file: "test/home.browser.test.ts",
          specs: [
            {
              title: "opens",
              file: "test/home.browser.test.ts",
              tests: [{ status: "expected", expectedStatus: "passed" }],
            },
          ],
          suites: [],
        },
      ],
    };
    for (const job of [{}, { PLAYWRIGHT_NO_COPY_PROMPT: "" }]) {
      const root = fakePlaywrightPackage(report);
      const result = runTests(
        root,
        ["--class", "browser", "--require", "test/home.browser.test.ts::opens"],
        job,
      );
      expect(result.status, result.output).toBe(0);
      const invocation = JSON.parse(readFileSync(join(root, "invocation.json"), "utf8"));
      expect(invocation.noCopyPrompt).toBe("1");
    }
  });

  it("with the real Playwright, runs only browser tests and finds required ones by file and name", () => {
    const fails = browserTest("plain", "expect(1).toBe(2);");
    const root = playwrightPackage(
      {},
      {
        "test/page.browser.test.ts": browserTest("page", "expect(1).toBe(1);"),
        "test/plain.test.ts": fails,
        "test/data.db.test.ts": fails,
        "test/page.spec.ts": fails,
        "dist/old.browser.test.ts": fails,
      },
    );
    const run = runTests(root, [
      "--class",
      "browser",
      "--require",
      "test/page.browser.test.ts::page",
    ]);
    expect(run.output).toContain("run-tests: browser: 1 passed, 0 skipped; 1 required test(s)");
    expect(run.status).toBe(0);

    const elsewhere = runTests(root, [
      "--class",
      "browser",
      "--require",
      "test/other.browser.test.ts::page",
    ]);
    expect(elsewhere.output).toContain(
      'required test did not pass: "page" in test/other.browser.test.ts',
    );
    expect(elsewhere.status).toBe(1);
  }, 120_000);

  it("with the real Playwright, a skipped test, a test expected to fail, a .only test or no test fails the run", () => {
    const passing = browserTest("page", "expect(1).toBe(1);");
    const cases: [string, string, string][] = [
      ["skipped", browserTest("later", "", "test.skip"), "1 test(s) skipped"],
      [
        "expected to fail",
        browserTest("inverted", "expect(1).toBe(2);", "test.fail"),
        "1 test(s) marked as expected to fail",
      ],
      ["fixme", browserTest("broken", "", "test.fixme"), "1 test(s) skipped"],
      [
        "only",
        browserTest("focused", "expect(1).toBe(1);", "test.only"),
        "item focused with '.only' is not allowed",
      ],
    ];
    for (const [label, other, message] of cases) {
      const root = playwrightPackage(
        {},
        { "test/page.browser.test.ts": passing, "test/other.browser.test.ts": other },
      );
      const result = runTests(root, [
        "--class",
        "browser",
        "--require",
        "test/page.browser.test.ts::page",
      ]);
      expect(result.output, label).toContain(message);
      expect(result.status, label).toBe(1);
    }

    const none = playwrightPackage({}, { "test/plain.test.ts": passing });
    const result = runTests(none, ["--class", "browser"]);
    expect(result.output).toContain("No tests found");
    expect(result.status).toBe(1);
  }, 120_000);

  it("with the real Playwright, keeps the job's environment, its CI metadata and the git text out of both reports", () => {
    const SENTINEL = {
      token: "sentinel-token-of-the-job-0123456789",
      other: "sentinel-unrelated-value-0123456789",
      title: "sentinel pull request title",
      weft: "sentinel-weft-variable-0123456789",
    };
    const root = playwrightPackage(
      { "serve:browser": "node server.mjs" },
      {
        "server.mjs": [
          'import { createServer } from "node:http";',
          "const seen = JSON.stringify(process.env);",
          'createServer((_, res) => res.end(/sentinel-(?:token|unrelated|weft)|"WEFT_(?!TEST_CLASS"|BROWSER_RUN")/.test(seen) ? "leaked" : "clean"))',
          '  .listen(Number(process.env.PORT), "127.0.0.1");',
          "",
        ].join("\n"),
        "test/app.public.browser.test.ts": [
          'import { expect, test } from "@playwright/test";',
          'test("app", async ({ request }) => {',
          "  console.log(JSON.stringify(process.env));",
          '  expect(await (await request.get("/")).text()).toBe("clean");',
          "});",
          'test("fails", async () => {',
          "  console.log(process.env.WEFT_SENTINEL_VALUE);",
          "  expect(1).toBe(2);",
          "});",
          "",
        ].join("\n"),
        "event.json": JSON.stringify({
          pull_request: { title: SENTINEL.title, number: 1, base: { sha: "0".repeat(40) } },
        }),
      },
    );
    const sha = "a".repeat(40);
    const result = runTests(
      root,
      ["--class", "browser", "--require", "test/app.public.browser.test.ts::app"],
      {
        CI: "true",
        GITHUB_ACTIONS: "true",
        GITHUB_SHA: sha,
        GITHUB_EVENT_PATH: join(root, "event.json"),
        GITHUB_REPOSITORY: "weftcrm/sentinel-repository",
        SENTINEL_API_TOKEN: SENTINEL.token,
        SENTINEL_UNRELATED: SENTINEL.other,
        WEFT_SENTINEL_VALUE: SENTINEL.weft,
      },
    );
    // The failing test fails the run, and its report is still written.
    expect(result.status).toBe(1);
    expect(result.output).toMatch(/1 failed/);

    const results = join(root, ".test-results", "browser");
    const json = readFileSync(join(results, "report.json"), "utf8");
    const report = JSON.parse(json);
    expect(Object.keys(report.config.webServer.env)).toEqual(["PORT"]);
    expect(report.config.metadata).toEqual({ commit: sha, actualWorkers: 1 });
    const html = readFileSync(join(results, "report", "index.html"), "utf8");
    const embedded = /data:application\/zip;base64,([A-Za-z0-9+/=]+)/.exec(html)?.[1] ?? "";
    const inside = zipEntries(Buffer.from(embedded, "base64"))
      .map((entry: { data: Buffer }) => entry.data.toString("utf8"))
      .join("\n");
    expect(inside).toContain('"commit":"aaaa');
    for (const text of [json, inside]) {
      for (const value of [SENTINEL.token, SENTINEL.other, SENTINEL.title, "sentinel-repository"]) {
        expect(text).not.toContain(value);
      }
      expect(text).not.toContain("gitDiff");
      expect(text).not.toContain("gitCommit");
    }

    // The published run, and the app it starts, get no WEFT_ variable of the
    // job: the test printed nothing of it, and the app saw none ("clean").
    expect(json).not.toContain(SENTINEL.weft);
  }, 120_000);

  it("with the real Playwright, keeps nothing of a sealed test, pass or fail, whatever it asks for, and still reads its outcome", () => {
    const SENTINEL = "sentinel-value-a-sealed-test-met-0123456789";
    const sealed = (fails: boolean) =>
      [
        'import { writeFileSync } from "node:fs";',
        'import { expect, test } from "@playwright/test";',
        'test.use({ trace: "on", screenshot: "on", video: "off" });',
        // Made at run time: the test's source, which an error quotes, never holds it.
        `const MET = ${JSON.stringify(SENTINEL.split("-"))}.join("-");`,
        'test("sealed passes", async () => {',
        '  writeFileSync(test.info().outputPath("met.txt"), MET);',
        '  await test.info().attach("met", { body: MET, contentType: "text/plain" });',
        "  console.log(MET);",
        "});",
        fails
          ? [
              'test("sealed fails", async () => {',
              '  await test.info().attach("met", { body: MET, contentType: "text/plain" });',
              "  console.log(MET);",
              "  expect(1).toBe(2);",
              "});",
            ].join("\n")
          : "",
        "",
      ].join("\n");
    const files = (fails: boolean) => ({
      "test/page.public.browser.test.ts": browserTest("page", "expect(1).toBe(1);"),
      "test/owner.browser.test.ts": sealed(fails),
    });
    for (const fails of [true, false]) {
      const root = playwrightPackage({}, files(fails));
      const temporary = tempDir();
      const run = runTests(
        root,
        ["--class", "browser", "--require", "test/owner.browser.test.ts::sealed passes"],
        { TMPDIR: temporary },
      );
      const results = join(root, ".test-results", "browser");
      const report = JSON.parse(readFileSync(join(results, "report.json"), "utf8"));
      // The published run's report holds the published test only.
      expect(report.suites.map((suite: { file: string }) => suite.file)).toEqual([
        "test/page.public.browser.test.ts",
      ]);
      // Nothing the sealed tests wrote, attached or met is anywhere in the results.
      const everything = execFileSync("find", [results, "-type", "f"], { encoding: "utf8" })
        .split("\n")
        .filter((path) => path !== "")
        .map((path) => `${path}\n${readFileSync(path, "latin1")}`)
        .join("\n");
      expect(everything.includes(SENTINEL), "the sentinel in the results").toBe(false);
      expect(
        /owner\.browser\.test|sealed (?:passes|fails)/.test(everything),
        "a sealed test in the results",
      ).toBe(false);
      // Nor in the log: the sealed run prints outcomes, files and lines only.
      expect(run.output.includes(SENTINEL), "the sentinel in the log").toBe(false);
      expect(run.output).toMatch(/ ok: test\/owner\.browser\.test\.ts:\d+\n/);
      // Its temporary folder is gone.
      // Playwright keeps its transform cache there; the sealed folder is gone.
      expect(
        readdirSync(temporary).filter((name) => name.startsWith("weft-sealed-browser-")),
      ).toEqual([]);
      if (fails) {
        expect(run.status).toBe(1);
        expect(run.output).toMatch(/1 failed/);
      } else {
        expect(run.output).toContain(
          "run-tests: browser: 2 passed, 0 skipped; 1 required test(s) present.",
        );
        expect(run.status).toBe(0);
      }
    }
  }, 120_000);

  it("with the real Playwright, removes the published folder and fails when a sealed test writes into it", () => {
    const root = playwrightPackage(
      {},
      {
        "test/page.public.browser.test.ts": browserTest("page", "expect(1).toBe(1);"),
        "test/owner.browser.test.ts": [
          'import { writeFileSync } from "node:fs";',
          'import { test } from "@playwright/test";',
          'test("writes", async () => {',
          '  writeFileSync(".test-results/browser/met.txt", "a value it met");',
          "});",
          "",
        ].join("\n"),
      },
    );
    const run = runTests(root, [
      "--class",
      "browser",
      "--require",
      "test/owner.browser.test.ts::writes",
    ]);
    expect(run.output).toContain(
      "run-tests: a sealed browser test wrote into .test-results/browser/, or it could not be checked; the folder was removed",
    );
    // Checked, and removed: nothing is left to hold the upload back.
    expect(existsSync(join(root, ".test-results", "browser-unverified"))).toBe(false);
    expect(run.status).toBe(1);
    expect(existsSync(join(root, ".test-results", "browser"))).toBe(false);
  }, 120_000);

  it("reports the last completed sealed step on timeout without runtime values or teardown", () => {
    const root = playwrightPackage(
      {},
      {
        "test/timeout.browser.test.ts": [
          'import { test, expect } from "@playwright/test";',
          "test.afterEach(async () => { expect(true).toBe(true); });",
          'test("timeout", async () => {',
          "  test.setTimeout(500);",
          '  await test.step("agenda loaded", async () => {});',
          '  await test.step(["private", "value"].join("-"), async () => new Promise(() => {}));',
          "});",
          'test("no labels", async () => {',
          "  test.setTimeout(500);",
          '  expect(true, ["private", "value"].join("-")).toBe(true);',
          "  await new Promise(() => {});",
          "});",
        ].join("\n"),
      },
    );
    const run = runTests(root, ["--class", "browser"], { WEFT_BROWSER_RUNS: "sealed" });
    expect(run.status).toBe(1);
    expect(run.output).toContain(
      "last completed step: agenda loaded at test/timeout.browser.test.ts:5:",
    );
    expect(run.output).toContain(
      "last completed step: expect toBe at test/timeout.browser.test.ts:10:",
    );
    expect(run.output).toMatch(/duration: \d+ ms/);
    expect(run.output).not.toContain("private-value");
  }, 120_000);

  it("with the real Playwright, prints of a failed sealed test its outcome, line, fixed steps and error codes: never its title, a cookie of a failed request or a message", () => {
    const SENTINEL = "sentinel-cookie-a-sealed-test-sent-0123456789";
    const root = playwrightPackage(
      {},
      {
        "test/page.public.browser.test.ts": browserTest("page", "expect(1).toBe(1);"),
        "test/owner.browser.test.ts": [
          'import { createServer } from "node:net";',
          'import { expect, test } from "@playwright/test";',
          // Made at run time: the test's source never holds it.
          `const MET = ${JSON.stringify(SENTINEL.split("-"))}.join("-");`,
          "/** A port nothing listens on any more. */",
          "async function closedPort() {",
          "  const server = createServer();",
          '  await new Promise((done) => server.listen(0, "127.0.0.1", done));',
          "  const { port } = server.address();",
          "  await new Promise((done) => server.close(done));",
          "  return port;",
          "}",
          'test("sends a request that fails", async ({ request }) => {',
          '  await test.step("signs in", async () => {});',
          '  await test.step("meets " + MET, async () => {});',
          '  await test.step("reads the session", async () => {',
          "    const port = await closedPort();",
          "    console.log(MET);",
          "    process.stderr.write(MET);",
          '    await request.get("http://127.0.0.1:" + port + "/session", {',
          '      headers: { cookie: "weft.session_token=" + MET },',
          "    });",
          "  });",
          "});",
          // A title made of what the test met, and a matcher that prints it.
          'test("met " + MET, async () => {',
          '  expect(MET).toBe("nothing");',
          "});",
          "",
        ].join("\n"),
      },
    );
    const run = runTests(root, [
      "--class",
      "browser",
      "--require",
      "test/page.public.browser.test.ts::page",
    ]);
    expect(run.status).toBe(1);
    // Nothing the test met, by its title, its output, a step or an error
    // (the request's call log holds its headers), and no title at all.
    expect(run.output.includes(SENTINEL), "the sentinel in the log").toBe(false);
    expect(run.output).not.toContain("sends a request that fails");
    expect(run.output).not.toContain("Call log");
    // Still diagnosable: which test, where, how far it got and why.
    const lines = run.output.split("\n");
    const failed = lines.filter((line) =>
      /^ {2}failed: test\/owner\.browser\.test\.ts:\d+$/.test(line),
    );
    expect(failed.length, run.output).toBe(2);
    expect(run.output).toContain("      step ok: signs in\n");
    expect(run.output).toContain("      step failed: reads the session\n");
    expect(run.output).not.toContain("step ok: meets");
    expect(lines).toContainEqual(expect.stringMatching(/^ {6}code: .*\bECONNREFUSED\b/));
    expect(lines).toContainEqual(expect.stringMatching(/^ {6}code: .*\bapiRequestContext\.get\b/));
    expect(lines).toContainEqual(expect.stringMatching(/^ {6}code: .*\bexpect toBe\b/));
    expect(lines).toContainEqual(
      expect.stringMatching(/^ {6}at test\/owner\.browser\.test\.ts:\d+:\d+$/),
    );
    expect(run.output).toContain("run-tests: sealed: 0 passed, 2 failed, 0 skipped");
  }, 120_000);

  it("with the real Playwright, names no file and no step that a sealed test made while it ran", () => {
    const SENTINEL = "sentinel-place-a-sealed-test-made-0123456789";
    const root = playwrightPackage(
      {},
      {
        "test/page.public.browser.test.ts": browserTest("page", "expect(1).toBe(1);"),
        "test/owner.browser.test.ts": [
          'import { appendFileSync, writeFileSync } from "node:fs";',
          'import { dirname, join } from "node:path";',
          'import { pathToFileURL } from "node:url";',
          'import { test } from "@playwright/test";',
          `const MET = ${JSON.stringify(SENTINEL.split("-"))}.join("-");`,
          'test("fails in a module it wrote", async () => {',
          // A step named by what it met, written into its own source first.
          '  appendFileSync(test.info().file, "// " + JSON.stringify("checkpoint " + MET) + "\\n");',
          '  await test.step("checkpoint " + MET, async () => {});',
          // A module named by what it met, which throws.
          '  const made = join(dirname(test.info().file), "generated-" + MET + ".mjs");',
          '  writeFileSync(made, "export function fail() {\\n  throw new TypeError(\\"failed\\");\\n}\\n");',
          "  const { fail } = await import(pathToFileURL(made).href);",
          "  fail();",
          "});",
          "",
        ].join("\n"),
      },
    );
    const run = runTests(root, [
      "--class",
      "browser",
      "--require",
      "test/page.public.browser.test.ts::page",
    ]);
    expect(run.status).toBe(1);
    // The module and the step exist when the log is printed, but were not
    // there before the tests ran.
    expect(existsSync(join(root, "test", `generated-${SENTINEL}.mjs`))).toBe(true);
    expect(run.output.includes(SENTINEL), "the sentinel in the log").toBe(false);
    expect(run.output).not.toContain("generated-");
    expect(run.output).not.toContain("step ok: checkpoint");
    // The place falls back to the test that called it.
    const lines = run.output.split("\n");
    expect(lines).toContainEqual(expect.stringMatching(/^ {6}code: .*\bTypeError\b/));
    expect(lines).toContainEqual(
      expect.stringMatching(/^ {6}at test\/owner\.browser\.test\.ts:\d+:\d+$/),
    );
    expect(run.output).toContain("run-tests: sealed: 0 passed, 1 failed, 0 skipped");
  }, 120_000);

  it("reads nothing of a sealed report it cannot parse, and still checks the published folder, by content", () => {
    // The sealed run writes a truncated report and prints what it met. It may
    // also add a file to the published folder, rewrite the published report
    // with as many bytes and its time kept, or swap it for a link to a copy.
    const published = 'const kept = path.join(results, "report.json");';
    const sameSize = [
      "const size = fs.statSync(kept).size;",
      'const forged = (MET + " ".repeat(size)).slice(0, size);',
    ];
    const changes = {
      adds: ['fs.writeFileSync(path.join(results, "stray.txt"), MET);'],
      rewrites: [
        published,
        ...sameSize,
        "fs.writeFileSync(kept, forged);",
        "fs.utimesSync(kept, 1700000000, 1700000000);",
      ],
      // The same bytes, but through a link the upload would follow later.
      links: [
        published,
        'const elsewhere = path.join(sealed, "copy.json");',
        "fs.copyFileSync(kept, elsewhere);",
        "fs.utimesSync(elsewhere, 1700000000, 1700000000);",
        "fs.rmSync(kept);",
        "fs.symlinkSync(elsewhere, kept);",
      ],
      none: [],
    };
    for (const [change, lines] of Object.entries(changes)) {
      const writes = change !== "none";
      const root = fakeRunsPackage([
        "console.log(MET);",
        "console.error(MET);",
        "const report = JSON.stringify({ suites: [{ title: MET, specs: [] }], errors: [] });",
        'fs.writeFileSync(path.join(sealed, "report.json"), report.slice(0, 40));',
        ...lines,
        "process.exit(1);",
      ]);
      const temporary = tempDir();
      const run = runTests(
        root,
        ["--class", "browser", "--require", "test/page.public.browser.test.ts::page"],
        { TMPDIR: temporary },
      );
      expect(run.status, run.output).toBe(1);
      expect(run.output).toContain(
        "run-tests: the report of the sealed tests cannot be read; nothing of it is printed",
      );
      expect(run.output.includes("sentinel-sealed"), "the sealed run's text in the log").toBe(
        false,
      );
      const results = join(root, ".test-results", "browser");
      if (writes) {
        expect(run.output, change).toContain("the folder was removed");
        expect(existsSync(results), change).toBe(false);
      } else {
        expect(run.output).not.toContain("the folder was removed");
        expect(readdirSync(results), "the published folder").toEqual(["report.json"]);
      }
      // Checked either way: nothing holds the upload back, and the sealed folder is gone.
      expect(existsSync(join(root, ".test-results", "browser-unverified"))).toBe(false);
      expect(
        readdirSync(temporary).filter((name) => name.startsWith("weft-sealed-browser-")),
      ).toEqual([]);
    }
  });

  it("removes the published folder when a sealed test leaves a file in it with a second link, even to the same bytes", () => {
    // The sealed run swaps the published report for a hard link to a copy
    // outside the folder: same bytes, same time, so the SHA-256 matches, but
    // whatever later writes the copy writes the published file too.
    const root = fakeRunsPackage([
      'const kept = path.join(results, "report.json");',
      'const elsewhere = path.join(process.cwd(), "copy.json");',
      "fs.copyFileSync(kept, elsewhere);",
      "fs.rmSync(kept);",
      "fs.linkSync(elsewhere, kept);",
      "fs.utimesSync(kept, 1700000000, 1700000000);",
      'fs.writeFileSync(path.join(sealed, "report.json"), JSON.stringify({ suites: [], errors: [] }));',
      "process.exit(0);",
    ]);
    const run = runTests(
      root,
      ["--class", "browser", "--require", "test/page.public.browser.test.ts::page"],
      { TMPDIR: tempDir() },
    );
    expect(run.status, run.output).toBe(1);
    expect(run.output).toContain("the folder was removed");
    expect(existsSync(join(root, ".test-results", "browser"))).toBe(false);
    // A file with one link and the same bytes is no change.
    const clean = fakeRunsPackage([
      'fs.writeFileSync(path.join(sealed, "report.json"), JSON.stringify({ suites: [], errors: [] }));',
      "process.exit(0);",
    ]);
    const passed = runTests(
      clean,
      ["--class", "browser", "--require", "test/page.public.browser.test.ts::page"],
      { TMPDIR: tempDir() },
    );
    expect(passed.output).not.toContain("the folder was removed");
    expect(readdirSync(join(clean, ".test-results", "browser"))).toEqual(["report.json"]);
  });

  it("leaves the mark that holds the upload back when it stops before checking the published folder", () => {
    const root = fakeRunsPackage([
      'fs.writeFileSync(path.join(results, "stray.txt"), MET);',
      // The runner stops halfway, as a crash or a kill would stop it.
      'process.kill(process.ppid, "SIGKILL");',
    ]);
    // Killed, the runner cannot delete its sealed folder: it is made here, and removed with it.
    const run = runTests(
      root,
      ["--class", "browser", "--require", "test/page.public.browser.test.ts::page"],
      { TMPDIR: tempDir() },
    );
    expect(run.status).not.toBe(0);
    expect(existsSync(join(root, ".test-results", "browser", "stray.txt"))).toBe(true);
    expect(existsSync(join(root, ".test-results", "browser-unverified"))).toBe(true);
  });

  it("with the real Playwright, runs only the published or only the sealed tests as WEFT_BROWSER_RUNS says, each kind answering for its own required tests", () => {
    const ran = (name: string) =>
      [
        'import { writeFileSync } from "node:fs";',
        'import { test } from "@playwright/test";',
        `test("${name}", async () => { writeFileSync("${name}-ran", ""); });`,
        "",
      ].join("\n");
    const files = {
      "test/page.public.browser.test.ts": ran("page"),
      "test/owner.browser.test.ts": ran("owner"),
    };
    const args = [
      "--class",
      "browser",
      "--require",
      "test/page.public.browser.test.ts::page",
      "--require",
      "test/owner.browser.test.ts::owner",
    ];
    const report = (root: string) => join(root, ".test-results", "browser", "report.json");

    // The public job: the published test only, with its report.
    const publicOnly = playwrightPackage({}, files);
    let run = runTests(publicOnly, args, { WEFT_BROWSER_RUNS: "public" });
    expect(run.output).toContain(
      "run-tests: browser (public only): 1 passed, 0 skipped; 1 required test(s) present. 1 other required test(s) run with the sealed tests.",
    );
    expect(run.status).toBe(0);
    expect(existsSync(join(publicOnly, "page-ran"))).toBe(true);
    expect(existsSync(join(publicOnly, "owner-ran"))).toBe(false);
    expect(existsSync(report(publicOnly))).toBe(true);

    // The sealed job: never the published test, and no published report.
    const sealedOnly = playwrightPackage({}, files);
    run = runTests(sealedOnly, args, { WEFT_BROWSER_RUNS: "sealed", TMPDIR: tempDir() });
    expect(run.output).toContain(
      "run-tests: browser (sealed only): 1 passed, 0 skipped; 1 required test(s) present. 1 other required test(s) run with the published tests.",
    );
    expect(run.status).toBe(0);
    expect(existsSync(join(sealedOnly, "owner-ran"))).toBe(true);
    expect(existsSync(join(sealedOnly, "page-ran"))).toBe(false);
    expect(existsSync(report(sealedOnly))).toBe(false);

    // The public job fails when the public test is skipped or missing.
    const skipped = playwrightPackage(
      {},
      { ...files, "test/page.public.browser.test.ts": browserTest("page", "", "test.skip") },
    );
    run = runTests(skipped, args, { WEFT_BROWSER_RUNS: "public" });
    expect(run.output).toContain(
      'run-tests: required test did not pass: "page" in test/page.public.browser.test.ts',
    );
    expect(run.status).toBe(1);
    const missing = playwrightPackage({}, { "test/owner.browser.test.ts": ran("owner") });
    run = runTests(missing, args, { WEFT_BROWSER_RUNS: "public" });
    expect(run.status).toBe(1);
    expect(existsSync(join(missing, "owner-ran"))).toBe(false);

    // The sealed job fails when its own required test does not pass.
    const sealedMissing = playwrightPackage(
      {},
      { "test/page.public.browser.test.ts": ran("page") },
    );
    run = runTests(sealedMissing, args, { WEFT_BROWSER_RUNS: "sealed", TMPDIR: tempDir() });
    expect(run.output).toContain("run-tests: no test passed");
    expect(run.status).toBe(1);

    // Any other value is refused before anything runs.
    run = runTests(playwrightPackage({}, files), args, { WEFT_BROWSER_RUNS: "both" });
    expect(run.output).toContain('run-tests: WEFT_BROWSER_RUNS must be "public" or "sealed"');
    expect(run.status).toBe(2);
  }, 180_000);

  it("with the real Playwright, starts it from absolute paths: a bin named node or playwright in node_modules/.bin never runs, and the published test passes", () => {
    const root = playwrightPackage(
      {},
      { "test/page.public.browser.test.ts": browserTest("page", "expect(1).toBe(1);") },
    );
    for (const name of ["node", "playwright"]) {
      write(
        root,
        `node_modules/.bin/${name}`,
        `#!/bin/sh\necho ran > "${join(root, `${name}-ran`)}"\nexit 1\n`,
      );
    }
    const run = runTests(
      root,
      ["--class", "browser", "--require", "test/page.public.browser.test.ts::page"],
      { PATH: `${join(root, "node_modules/.bin")}:${process.env.PATH ?? ""}` },
    );
    expect(run.output).toContain("run-tests: browser: 1 passed, 0 skipped; 1 required test(s)");
    expect(run.status).toBe(0);
    expect(existsSync(join(root, "node-ran"))).toBe(false);
    expect(existsSync(join(root, "playwright-ran"))).toBe(false);
  }, 120_000);

  it("with the real Playwright, starts the package's serve:browser app for the tests and stops it afterwards", async () => {
    const root = playwrightPackage(
      { "serve:browser": "node server.mjs" },
      {
        "server.mjs": [
          'import { createServer } from "node:http";',
          'createServer((_, res) => res.end("served by serve:browser"))',
          '  .listen(Number(process.env.PORT), "127.0.0.1");',
          "",
        ].join("\n"),
        "test/app.browser.test.ts": [
          'import { expect, test } from "@playwright/test";',
          'test("app", async ({ request }) => {',
          '  expect(await (await request.get("/")).text()).toBe("served by serve:browser");',
          "});",
          "",
        ].join("\n"),
      },
    );
    const result = runTests(root, [
      "--class",
      "browser",
      "--require",
      "test/app.browser.test.ts::app",
    ]);
    expect(result.output).toContain("run-tests: browser: 1 passed");
    expect(result.status).toBe(0);
    const stopped = await fetch("http://127.0.0.1:3100/").then(
      () => false,
      () => true,
    );
    expect(stopped).toBe(true);
  }, 120_000);
});

/** The central Playwright configuration as Playwright reads it, for `run` and `sealedDir`. */
async function playwrightConfig(env: Record<string, string | undefined>) {
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { WEFT_TEST_CLASS: "browser" });
    for (const name of ["WEFT_BROWSER_RUN", "WEFT_BROWSER_SEALED_DIR"]) delete process.env[name];
    for (const [name, value] of Object.entries(env))
      if (value !== undefined) process.env[name] = value;
    const url = `${pathToFileURL(join(SCRIPTS, "playwright.config.mjs")).href}?${Math.random()}`;
    return (await import(url)).default;
  } finally {
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
  }
}

describe("Git metadata in browser reports", () => {
  /** Loads a Playwright configuration file fresh, with the given environment. */
  async function load(file: string, env: Record<string, string>) {
    const saved = { ...process.env };
    try {
      Object.assign(process.env, env);
      const url = `${pathToFileURL(join(SCRIPTS, file)).href}?${Math.random()}`;
      return (await import(url)).default;
    } finally {
      for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
      Object.assign(process.env, saved);
    }
  }

  it("never lets Playwright capture the commit (author, email, message) or the diff", async () => {
    const CI = { CI: "true", GITHUB_ACTIONS: "true", GITHUB_SHA: "b".repeat(40) };
    const configs = [
      await load("playwright.config.mjs", {
        ...CI,
        WEFT_TEST_CLASS: "browser",
        WEFT_BROWSER_RUN: "public",
      }),
      await load("playwright.config.mjs", {
        ...CI,
        WEFT_TEST_CLASS: "browser",
        WEFT_BROWSER_RUN: "sealed",
        WEFT_BROWSER_SEALED_DIR: tempDir(),
      }),
      await load("public-browser-probe.config.mjs", {
        ...CI,
        WEFT_PROBE_PACKAGE: tempDir(),
        WEFT_PROBE_OUT: tempDir(),
      }),
    ];
    for (const config of configs) {
      // Playwright's default under CI is to capture both: only an explicit false stops it.
      expect(config.captureGitInfo).toEqual({ commit: false, diff: false });
      expect(Object.keys(config.metadata ?? {})).not.toContain("gitCommit");
      expect(JSON.stringify(config.metadata ?? {})).not.toMatch(/@|author|email/i);
    }
  });

  it("keeps no Git identity in the sources of the browser configurations", () => {
    for (const file of ["playwright.config.mjs", "public-browser-probe.config.mjs"]) {
      const source = readFileSync(join(SCRIPTS, file), "utf8");
      expect(source, file).not.toMatch(/gitCommit|%ae|%ce|user\.email/);
    }
  });
});

describe("the central Playwright configuration", () => {
  it("records nothing for sealed tests and writes their results only to the folder it is given", async () => {
    const folder = tempDir();
    const config = await playwrightConfig({
      WEFT_BROWSER_RUN: "sealed",
      WEFT_BROWSER_SEALED_DIR: folder,
    });
    expect(config.use.trace).toBe("off");
    expect(config.use.screenshot).toBe("off");
    expect(config.use.video).toBe("off");
    expect(config.outputDir).toBe(join(folder, "output"));
    // A silent terminal reporter: Playwright's own would print attachments into the log.
    expect(config.reporter).toEqual([
      [join(SCRIPTS, "silent-reporter.mjs")],
      ["json", { outputFile: join(folder, "report.json") }],
    ]);
    expect(config.testIgnore).toEqual(expect.arrayContaining(["**/*.public.browser.test.ts"]));
  });

  it("publishes only the tests of the publish patterns", async () => {
    const config = await playwrightConfig({ WEFT_BROWSER_RUN: "public" });
    expect(config.testMatch).toEqual([
      "**/*.public.browser.test.ts",
      "**/*.public.browser.test.tsx",
    ]);
    expect(config.reporter.map(([name]: [string]) => name)).toEqual(["list", "json", "html"]);
    expect(config.use.trace).toEqual({ mode: "on", sources: false });
  });

  it("refuses to run without a kind of run, or a sealed run without a folder outside the package", async () => {
    await expect(playwrightConfig({})).rejects.toThrow(
      'WEFT_BROWSER_RUN must be "public" or "sealed"',
    );
    await expect(playwrightConfig({ WEFT_BROWSER_RUN: "sealed" })).rejects.toThrow(
      "a sealed run needs WEFT_BROWSER_SEALED_DIR",
    );
    await expect(
      playwrightConfig({
        WEFT_BROWSER_RUN: "sealed",
        WEFT_BROWSER_SEALED_DIR: join(process.cwd(), "inside"),
      }),
    ).rejects.toThrow("a sealed run needs WEFT_BROWSER_SEALED_DIR");
  });
});
