// SPDX-License-Identifier: AGPL-3.0-only
// The approved browser tests, as the trusted copy of the repository (the base
// of a pull request, never its head, or the commit pushed to main: see
// .github/workflows/ci.yml) lists them, and the two checks CI makes with them
// from that copy, never from the checkout under test:
//
// - `probe`: the public job's verdict. The trusted smoke test ran outside the
//   checkout's reach (scripts/public-browser-sandbox.sh, as its own user,
//   against the app the sandbox serves); its Playwright JSON report must hold
//   every approved public test (a --require of apps/web's test:browser whose
//   file publishes, *.public.browser.test.ts), each passed, and no test that
//   failed, was skipped, or was expected to fail. It prints a summary made of
//   counts and the approved names only: nothing of the report's messages,
//   which carry text of the page under test. Exit 0 when the probe passed, 1
//   when it did not, 2 when the report cannot be read.
// - `sealed`: before the sealed browser jobs install anything, every approved
//   sealed test (every other --require of the trusted apps/web test:browser)
//   must still be required by the checkout, so a pull request cannot narrow
//   the sealed suite by editing its own manifest. Both manifests are read as
//   scripts/check-test-scripts.mjs reads them, word by word: a test named only
//   inside another argument is not required, and a script that is not the plain
//   runner fails the check. It also names, as a warning,
//   the files of the browser harness the checkout changes: the sealed result
//   relies on them, and they run with the job's secrets by design.
//
// Usage:
//   node scripts/browser-inventory.mjs probe --trusted <repo> --report <report.json>
//   node scripts/browser-inventory.mjs sealed --trusted <repo> --checkout <repo>
import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { words } from "./script-words.mjs";
import { publishes } from "./test-classes.mjs";

/** The package whose test:browser lists the approved browser tests. */
export const BROWSER_PACKAGE = "apps/web";

/** Files of the sealed browser run's harness, compared with the trusted copy. */
export const HARNESS_FILES = [
  "scripts/run-tests.mjs",
  "scripts/playwright.config.mjs",
  "scripts/test-classes.mjs",
  "scripts/browser-environment.mjs",
  "scripts/silent-reporter.mjs",
  "scripts/check-test-scripts.mjs",
];

/** A required test whose file publishes its results: a public browser test (scripts/test-classes.mjs). */
export const isPublic = (id) => publishes(id.split("::")[0] ?? "");

/**
 * The tests a package.json's test:browser script passes to the runner, as
 * "<file>::<full name>", in order, read exactly as scripts/check-test-scripts.mjs
 * reads the script and the shell passes its words (scripts/script-words.mjs):
 * `node <relative path>/scripts/run-tests.mjs --class browser` followed only by
 * `--require "<file>::<full name>"` pairs, with no shell operator. Undefined
 * when there is no such script, or when it is anything else: a mention of a
 * test inside another argument is not a requirement.
 */
export function requiredBrowserTests(manifestText, dir = BROWSER_PACKAGE) {
  const script = JSON.parse(manifestText)?.scripts?.["test:browser"];
  if (typeof script !== "string") return undefined;
  const runner = `node ${relative(join("/", dir), "/scripts/run-tests.mjs").split(sep).join("/")}`;
  if (!script.startsWith(`${runner} `)) return undefined;
  const outsideQuotes = script.replace(/"[^"]*"|'[^']*'/g, "");
  if (/[;&|<>`$\n\t\\]|["']/.test(outsideQuotes) || /[`$\\\n\t]/.test(script)) return undefined;
  const args = words(script.slice(runner.length));
  if (args === undefined || args[0] !== "--class" || args[1] !== "browser") return undefined;
  const required = [];
  for (let i = 2; i < args.length; i += 2) {
    const value = args[i + 1] ?? "";
    const at = value.indexOf("::");
    if (args[i] !== "--require" || at <= 0 || at + 2 >= value.length) return undefined;
    required.push(value);
  }
  return required;
}

function readRequired(repo) {
  const path = join(repo, BROWSER_PACKAGE, "package.json");
  if (!existsSync(path)) return undefined;
  return requiredBrowserTests(readFileSync(path, "utf8"));
}

/** The tests of a Playwright JSON report, keyed as test:browser requires them. */
export function probeTests(report, packageDir) {
  const tests = [];
  const visit = (suite, titles) => {
    for (const spec of suite.specs ?? []) {
      const file = relative(packageDir, resolve(report.config.rootDir, spec.file))
        .split(sep)
        .join("/");
      const id = `${file}::${[...titles, spec.title].join(" ")}`;
      for (const test of spec.tests ?? []) {
        tests.push({ id, status: test.status, expectedStatus: test.expectedStatus });
      }
    }
    for (const child of suite.suites ?? []) visit(child, [...titles, child.title]);
  };
  for (const file of report.suites ?? []) visit(file, []);
  return tests;
}

/** The verdict of the trusted probe: { passed, lines }, lines being safe to print. */
export function probeVerdict(report, required, packageDir) {
  const tests = probeTests(report, packageDir);
  const passed = (test) => test.status === "expected" && test.expectedStatus === "passed";
  const lines = [];
  const problems = [];
  const count = (keep) => tests.filter(keep).length;
  lines.push(
    `public browser probe: ${count(passed)} passed, ${count((test) => test.status === "unexpected" || test.status === "flaky")} failed, ${count((test) => test.status === "skipped")} skipped`,
  );
  if (required.length === 0) problems.push("the trusted manifest requires no public browser test");
  if (tests.length === 0) problems.push("the probe ran no test");
  if ((report.errors ?? []).length > 0) {
    problems.push(`Playwright reported ${report.errors.length} error(s) outside the tests`);
  }
  if (tests.some((test) => !passed(test))) problems.push("a test of the probe did not pass");
  for (const id of required) {
    const runs = tests.filter((test) => test.id === id);
    const state = runs.length === 0 ? "missing" : runs.every(passed) ? "passed" : "did not pass";
    if (state !== "passed") problems.push(`a required public test ${state}`);
    lines.push(`  ${state}: ${id}`);
  }
  for (const problem of problems) lines.push(`public browser probe: ${problem}`);
  return { passed: problems.length === 0, lines };
}

/** The approved sealed tests the checkout no longer requires. */
export function missingSealed(trusted, checkout) {
  const kept = new Set(checkout);
  return trusted.filter((id) => !isPublic(id) && !kept.has(id));
}

/** The harness files that differ between the trusted copy and the checkout. */
export function changedHarness(trustedRepo, checkoutRepo) {
  const read = (repo, file) => {
    const path = join(repo, file);
    return existsSync(path) ? readFileSync(path) : undefined;
  };
  return HARNESS_FILES.filter((file) => {
    const a = read(trustedRepo, file);
    const b = read(checkoutRepo, file);
    return a === undefined || b === undefined || !a.equals(b);
  });
}

function option(args, name) {
  const at = args.indexOf(name);
  const value = at >= 0 ? args[at + 1] : undefined;
  if (value === undefined) {
    console.error(`browser-inventory: ${name} <path> is required`);
    process.exit(2);
  }
  return resolve(value);
}

function probeCommand(args) {
  const trusted = option(args, "--trusted");
  const required = (readRequired(trusted) ?? []).filter(isPublic);
  let report;
  try {
    report = JSON.parse(readFileSync(option(args, "--report"), "utf8"));
  } catch {
    console.error("browser-inventory: the probe's report cannot be read");
    return 2;
  }
  let verdict;
  try {
    verdict = probeVerdict(report, required, join(trusted, BROWSER_PACKAGE));
  } catch {
    console.error("browser-inventory: the probe's report is not a Playwright JSON report");
    return 2;
  }
  for (const line of verdict.lines) console.log(line);
  return verdict.passed ? 0 : 1;
}

function sealedCommand(args) {
  const trustedRepo = option(args, "--trusted");
  const checkoutRepo = option(args, "--checkout");
  const trusted = readRequired(trustedRepo);
  const sealed = (trusted ?? []).filter((id) => !isPublic(id));
  if (sealed.length === 0) {
    console.error(
      `browser-inventory: the trusted ${BROWSER_PACKAGE}/package.json requires no sealed browser test`,
    );
    return 1;
  }
  const checkout = readRequired(checkoutRepo);
  if (checkout === undefined) {
    console.error(
      `browser-inventory: the checkout's ${BROWSER_PACKAGE} test:browser is not the runner with --class browser and --require pairs only`,
    );
    return 1;
  }
  const missing = missingSealed(trusted, checkout);
  for (const file of changedHarness(trustedRepo, checkoutRepo)) {
    console.log(
      `::warning title=Browser harness changed::${file} differs from the trusted copy; the sealed result relies on the checkout's version`,
    );
  }
  if (missing.length > 0) {
    console.error(
      `browser-inventory: the checkout no longer requires ${missing.length} of the ${sealed.length} approved sealed browser tests:`,
    );
    for (const id of missing) console.error(`  missing: ${id}`);
    return 1;
  }
  console.log(
    `browser-inventory: the checkout requires all ${sealed.length} approved sealed browser tests`,
  );
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, ...args] = process.argv.slice(2);
  const commands = { probe: probeCommand, sealed: sealedCommand };
  if (!Object.hasOwn(commands, command ?? "")) {
    console.error("usage: node scripts/browser-inventory.mjs probe|sealed ...");
    process.exit(2);
  }
  process.exit(commands[command](args));
}
