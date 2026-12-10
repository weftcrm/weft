// SPDX-License-Identifier: AGPL-3.0-only
// The only Playwright configuration of the required browser suite.
// scripts/run-tests.mjs passes it with --config, names the class in
// WEFT_TEST_CLASS and runs Playwright in the package folder, so a package's own
// Playwright configuration is never read. Files come from
// scripts/test-classes.mjs; a test marked .only fails the run, and nothing is
// retried. Nothing from the environment but the commit SHA goes into this
// configuration: the reports print it. run-tests.mjs hands Playwright only the
// variables it needs.
//
// run-tests.mjs runs Playwright once for each kind of browser test, named in
// WEFT_BROWSER_RUN:
// - "public": the tests of the class's `publish` files. Every test leaves a
//   full-page screenshot and a trace in .test-results/browser/, with the JSON
//   and HTML reports, which CI keeps as an artefact.
// - "sealed": every other browser test, the ones that may meet a credential.
//   No trace, screenshot, video, HTML report or terminal report; the JSON
//   report and every file a test leaves (error-context.md included) go to
//   WEFT_BROWSER_SEALED_DIR, a
//   temporary folder outside the package that run-tests.mjs deletes once it has
//   read the outcome. Nothing of these tests reaches .test-results/browser/.
//
// When the package has the class's server script (`serve:browser`), Playwright
// starts it with PORT set, waits until the app answers, points every test at it
// and stops it afterwards. It never reuses a server that is already running:
// the suite only trusts the app it started.
import { readFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { TEST_CLASSES } from "./test-classes.mjs";

const name = process.env.WEFT_TEST_CLASS;
const testClass = Object.hasOwn(TEST_CLASSES, name ?? "") ? TEST_CLASSES[name] : undefined;
if (testClass?.runner !== "playwright") {
  throw new Error(`scripts/playwright.config.mjs: "${name}" is not a Playwright test class`);
}

/** The package under test: run-tests.mjs runs Playwright in its folder. */
const root = process.cwd();
const results = join(root, ".test-results", "browser");
/** The terminal reporter of a sealed run, which prints nothing. */
const SILENT = fileURLToPath(new URL("./silent-reporter.mjs", import.meta.url));
const PORT = 3100;
const baseURL = `http://127.0.0.1:${PORT}`;
const scripts = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts ?? {};

const run = process.env.WEFT_BROWSER_RUN;
if (run !== "public" && run !== "sealed") {
  throw new Error(
    `scripts/playwright.config.mjs: WEFT_BROWSER_RUN must be "public" or "sealed", got "${run ?? ""}"`,
  );
}
const sealed = run === "sealed";
/** Where a sealed run writes: a folder outside the package, which run-tests.mjs deletes. */
const sealedDir = process.env.WEFT_BROWSER_SEALED_DIR ?? "";
if (sealed && (!isAbsolute(sealedDir) || !relative(root, sealedDir).startsWith(".."))) {
  throw new Error(
    "scripts/playwright.config.mjs: a sealed run needs WEFT_BROWSER_SEALED_DIR, an absolute folder outside the package",
  );
}

export default {
  testDir: root,
  testMatch: sealed ? [...testClass.include] : [...testClass.publish],
  testIgnore: sealed ? [...testClass.exclude, ...testClass.publish] : [...testClass.exclude],
  outputDir: sealed ? join(sealedDir, "output") : join(results, "output"),
  // In CI Playwright would copy the change's git diff, and the commit's author
  // (name and email), subject and body, into the reports by default: none of
  // it has a place in the artefact. Only the SHA of the commit is kept, for
  // diagnosis. tooling/test-guards checks both browser configurations.
  captureGitInfo: { commit: false, diff: false },
  metadata: /^[0-9a-f]{40}$/.test(process.env.GITHUB_SHA ?? "")
    ? { commit: process.env.GITHUB_SHA }
    : {},
  forbidOnly: true,
  failOnFlakyTests: true,
  retries: 0,
  workers: 1,
  fullyParallel: false,
  reporter: sealed
    ? // A terminal reporter that prints nothing: Playwright's own would print a
      // failed test's text attachments, output and source into the log.
      // run-tests.mjs prints what the log needs from the JSON report.
      [[SILENT], ["json", { outputFile: join(sealedDir, "report.json") }]]
    : [
        ["list"],
        ["json", { outputFile: join(results, "report.json") }],
        ["html", { outputFolder: join(results, "report"), open: "never" }],
      ],
  use: sealed
    ? { baseURL, headless: true, screenshot: "off", trace: "off", video: "off" }
    : {
        baseURL,
        headless: true,
        screenshot: { mode: "on", fullPage: true },
        // No copy of the test sources inside the trace.
        trace: { mode: "on", sources: false },
        video: "off",
      },
  projects: [{ name: "chromium", use: { browserName: "chromium" } }],
  webServer:
    typeof scripts[testClass.server] === "string"
      ? {
          command: `pnpm run --silent ${testClass.server}`,
          cwd: root,
          url: baseURL,
          // Only PORT: Playwright adds process.env itself, and every value set
          // here is written into report.json and the HTML report, which CI keeps.
          env: { PORT: String(PORT) },
          reuseExistingServer: false,
          timeout: 120_000,
          stdout: "pipe",
          stderr: "pipe",
          gracefulShutdown: { signal: "SIGTERM", timeout: 5_000 },
        }
      : undefined,
};
