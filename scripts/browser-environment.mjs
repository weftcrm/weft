// SPDX-License-Identifier: AGPL-3.0-only
// How run-tests.mjs starts Playwright for the browser tests, and the
// environment it gives it, in one place: run-tests.mjs starts both Playwright
// runs this way, and check-test-scripts.mjs resolves what a published test
// loads in a process started the same way, with the published run's settings.

import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, relative, sep } from "node:path";

/** Variables Playwright and the app under test may see; every other one is dropped. */
export const BROWSER_ENVIRONMENT =
  /^(?:PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|TMP|TEMP|LANG|LANGUAGE|LC_[A-Z]+|TZ|CI|GITHUB_SHA|PLAYWRIGHT_BROWSERS_PATH|XDG_[A-Z_]+|PNPM_HOME|COREPACK_[A-Z_]+|NODE_EXTRA_CA_CERTS|SYSTEMROOT|WEFT_[A-Z0-9_]+)$/;

/** The environment of a browser run, from the runner's environment `env`. */
export const browserEnvironment = (env) => ({
  ...Object.fromEntries(Object.entries(env).filter(([name]) => BROWSER_ENVIRONMENT.test(name))),
  // Playwright then writes no page snapshot into error-context.md.
  PLAYWRIGHT_NO_COPY_PROMPT: "1",
});

/**
 * The environment of the published run, from the runner's environment `env`:
 * the browser's, without a WEFT_ variable of the job (the database, the
 * sign-in secret, the password of the run). Only the class is left, and the
 * name of the run.
 */
export const publicEnvironment = (env) => ({
  ...Object.fromEntries(
    Object.entries(browserEnvironment(env)).filter(
      ([name]) => !name.startsWith("WEFT_") || name === "WEFT_TEST_CLASS",
    ),
  ),
  WEFT_BROWSER_RUN: "public",
});

/**
 * How Playwright starts for the browser tests of the package `packageDir`, in
 * the repository `root`: the Node.js running this script (process.execPath),
 * on the real command line file (bin "playwright", a plain file inside the
 * package, not a link) of the @playwright/test the package installs (the first
 * node_modules/@playwright/test from the package up, as Node.js finds it, the
 * version the lockfile pins), with NODE_PATH as pnpm's launcher of
 * node_modules/.bin sets it (the package's own node_modules, the folder that
 * holds it, and the packages pnpm hoists). No command is looked up in PATH or
 * node_modules/.bin, so no installed bin, such as one named node, can take
 * over the start. Undefined when the package installs no such Playwright.
 */
export function playwrightLaunch(root, packageDir) {
  let dir = packageDir;
  let installed;
  for (;;) {
    const candidate = join(dir, "node_modules", "@playwright", "test");
    if (existsSync(join(candidate, "package.json"))) {
      installed = candidate;
      break;
    }
    if (dirname(dir) === dir) return undefined;
    dir = dirname(dir);
  }
  let real;
  let manifest;
  try {
    real = realpathSync(installed);
    manifest = JSON.parse(readFileSync(join(real, "package.json"), "utf8"));
  } catch {
    return undefined;
  }
  if (manifest?.name !== "@playwright/test") return undefined;
  const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.playwright;
  if (typeof bin !== "string") return undefined;
  const cli = join(real, bin);
  const inside = relative(real, cli);
  if (inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    return undefined;
  }
  try {
    // A plain file, reached through no link.
    if (!lstatSync(cli).isFile() || realpathSync(cli) !== cli) return undefined;
  } catch {
    return undefined;
  }
  return {
    command: process.execPath,
    args: [cli],
    nodePath: [
      join(real, "node_modules"),
      dirname(dirname(real)),
      join(root, "node_modules", ".pnpm", "node_modules"),
    ].join(delimiter),
  };
}
