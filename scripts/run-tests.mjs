// SPDX-License-Identifier: AGPL-3.0-only
// Runs one approved test class (scripts/test-classes.mjs) in the current
// package, with Vitest (unit, db, engines) or Playwright (browser), and fails unless
// tests really ran: at least one test must pass, none may fail, and every
// --require'd test must have passed. A required test is named by its file
// (relative to the package) and its full name (describe blocks and title), so a
// test with the same name in another file cannot stand in for it. Skipped or
// missing required tests therefore fail the run. In the browser class every
// test must pass: a skipped test, or one marked as expected to fail, fails the
// run too.
//
// The class alone decides which files run: Vitest gets the central
// scripts/vitest.config.mjs, Playwright the central scripts/playwright.config.mjs,
// and this script accepts no other argument, so a package script cannot filter
// by name, add include or exclude patterns, or pass --passWithNoTests. To run a
// subset while developing, call Vitest or Playwright directly (see
// CONTRIBUTING.md); that is never a required suite.
//
// Playwright, and the app it starts, get only the environment they need
// (BROWSER_ENVIRONMENT, scripts/browser-environment.mjs): the system basics,
// CI, the commit SHA and the WEFT_ variables. Whatever those processes see can
// end up in the reports CI keeps, so the runner's other variables (tokens, CI
// metadata) never reach them. It
// also sets PLAYWRIGHT_NO_COPY_PROMPT, so that a failing test's
// error-context.md holds no snapshot of the page, which could show what the
// page showed (S07: the key of the authenticator app, the recovery codes).
//
// Browser tests run in two Playwright runs (scripts/playwright.config.mjs):
// first the tests whose files publish (`publish` in scripts/test-classes.mjs),
// which write their report, screenshots and traces to .test-results/browser/,
// then every other, sealed, test, whose results go to a new temporary folder
// outside the package. The published run gets no WEFT_ variable but the ones
// this script sets: no secret, no database and so no real session; its tests
// are approved one by one with every module they load
// (scripts/public-browser-tests.mjs, checked by scripts/check-test-scripts.mjs).
// The sealed run keeps everything it writes in its temporary folder: its
// report, every file a test leaves (error-context.md included), and
// Playwright's own output and errors, which go to files there instead of the
// log. That folder is deleted once its JSON report is read, pass or fail: no
// trace, screenshot, video, HAR, report or error-context.md of a sealed test is
// left for CI to keep. The log shows of a sealed test only what cannot carry a
// value it met (printSealed): its outcome, duration, file and line, the steps it
// passed whose titles are written as they are in its source, and for each
// error the codes of a closed list and the lines of the package it went
// through. Never its title, its output or a message of Playwright, whose call
// log can hold the headers of a request, cookies included.
//
// The published folder is checked after the sealed run, also when the sealed
// report cannot be read: anything a sealed test wrote there, or a folder that
// cannot be listed, removes it. Until that check is done,
// .test-results/browser-unverified exists (written before the first run, and
// again after the sealed run), so a run that stops halfway leaves it, and CI
// keeps no report while it is there. Both runs always run; the browser class
// fails when either does.
//
// WEFT_BROWSER_RUNS names one kind: "public" runs the published tests only;
// "sealed" runs the sealed tests only, as CI does in the job that holds the
// run's secrets and database. (CI's public job does not run this script: a
// trusted probe runs the trusted public test against the checkout's app, in
// scripts/public-browser-sandbox.sh.) Unset, both run, as on a developer's
// computer. Each kind then answers for its own required tests: a --require'd
// test of a file that publishes must pass where the published tests run, any
// other where the sealed tests run, and the run fails unless at least one test
// of its kind passed. So a public run fails when the public test is skipped or
// missing, and the sealed job never runs it.
//
// WEFT_TEST_HALF ("1" or "2") runs one half of the database class, as CI does
// in two parallel jobs. scripts/test-halves.mjs gives every file of the package
// to exactly one half. A half passes its own list to Vitest and fails when the
// files that Vitest reports are not exactly that list, or when it is empty. It
// answers for the required tests of its files; a required test of a file that
// the package does not have fails both. Neither half alone is the suite: CI's
// required check needs both.
//
// Usage: node ../../scripts/run-tests.mjs --class <unit|db|browser|engines> [--require "<file>::<full name>"]...
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { browserEnvironment, playwrightLaunch, publicEnvironment } from "./browser-environment.mjs";
import { inClass, publishes, TEST_CLASSES } from "./test-classes.mjs";
import { HALVES, halfOf } from "./test-halves.mjs";

const args = process.argv.slice(2);
const required = [];
let className;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--require" && args[i + 1] !== undefined) {
    const value = args[++i];
    const at = value.indexOf("::");
    if (at <= 0 || at + 2 >= value.length) {
      console.error(`run-tests: --require needs "<file>::<full name>", got "${value}"`);
      process.exit(2);
    }
    required.push({ file: value.slice(0, at), name: value.slice(at + 2) });
  } else if (args[i] === "--class" && args[i + 1] !== undefined && className === undefined) {
    className = args[++i];
  } else {
    console.error(
      `run-tests: unknown argument "${args[i]}": only --class <class> and --require "<file>::<full name>" are allowed`,
    );
    process.exit(2);
  }
}
const testClass = Object.hasOwn(TEST_CLASSES, className ?? "")
  ? TEST_CLASSES[className]
  : undefined;
if (testClass === undefined) {
  console.error(
    `run-tests: --class must be one of ${Object.keys(TEST_CLASSES).join(", ")}, got "${className ?? ""}"`,
  );
  process.exit(2);
}

/** The kinds of browser test this run starts (see the header): both unless WEFT_BROWSER_RUNS names one. */
const BROWSER_RUNS = { public: ["public"], sealed: ["sealed"] };
const browserRuns =
  testClass.runner !== "playwright"
    ? []
    : process.env.WEFT_BROWSER_RUNS === undefined
      ? ["public", "sealed"]
      : Object.hasOwn(BROWSER_RUNS, process.env.WEFT_BROWSER_RUNS)
        ? BROWSER_RUNS[process.env.WEFT_BROWSER_RUNS]
        : undefined;
if (browserRuns === undefined) {
  console.error(
    `run-tests: WEFT_BROWSER_RUNS must be "public" or "sealed", or unset for both, got "${process.env.WEFT_BROWSER_RUNS}"`,
  );
  process.exit(2);
}
const runsPublic = browserRuns.includes("public");
const runsSealed = browserRuns.includes("sealed");

/** The half of the database class to run (see the header): both unless WEFT_TEST_HALF names one. */
const half = process.env.WEFT_TEST_HALF;
if (half !== undefined && (className !== "db" || !HALVES.includes(half))) {
  console.error(
    `run-tests: WEFT_TEST_HALF must be "1" or "2", with --class db only, or unset for the whole class, got "${half}" with --class ${className}`,
  );
  process.exit(2);
}

const cwd = realpathSync(process.cwd());
const fileOf = (path) => {
  let real = path;
  try {
    real = realpathSync(path);
  } catch {}
  return relative(cwd, real).split(sep).join("/");
};
const env = { ...process.env, WEFT_TEST_CLASS: className };

const browserEnv = () => browserEnvironment(env);

/** The repository whose scripts these are: pnpm's hoisted packages are in its node_modules. */
const repository = realpathSync(fileURLToPath(new URL("..", import.meta.url)));

/**
 * Starts a test runner of the package with the central configuration of the
 * class; returns its status. Playwright starts from absolute paths, never from
 * node_modules/.bin (playwrightLaunch, scripts/browser-environment.mjs): the
 * Node.js running this script, on the command line file of the package's
 * @playwright/test, with NODE_PATH as pnpm's launcher sets it.
 */
function start(binary, runnerArgs, runnerEnv = env, stdio = "inherit") {
  let command = join(process.cwd(), "node_modules", ".bin", binary);
  let commandArgs = runnerArgs;
  let commandEnv = runnerEnv;
  if (binary === "playwright") {
    const launch = playwrightLaunch(repository, cwd);
    if (launch === undefined) {
      console.error(
        "run-tests: cannot start playwright: the package installs no @playwright/test whose command line is a file of its own",
      );
      return 1;
    }
    command = launch.command;
    commandArgs = [...launch.args, ...runnerArgs];
    commandEnv = { ...runnerEnv, NODE_PATH: launch.nodePath };
  }
  const result = spawnSync(command, commandArgs, { stdio, env: commandEnv });
  if (result.error) {
    console.error(`run-tests: cannot start ${binary}: ${result.error.message}`);
    return 1;
  }
  return result.status ?? 1;
}

/** Runs a test runner of the package, and stops here when it fails. */
function run(binary, runnerArgs, runnerEnv = env) {
  const status = start(binary, runnerArgs, runnerEnv);
  if (status !== 0) process.exit(status);
}

function readReport(path, runner) {
  if (!existsSync(path)) {
    console.error(`run-tests: ${runner} wrote no results`);
    process.exit(1);
  }
  return JSON.parse(readFileSync(path, "utf8"));
}

/** Every file of the class in the package, and those of this half: undefined without halves. */
const allFiles = half === undefined ? undefined : classFiles();
const halfFiles =
  allFiles &&
  halfOf(
    allFiles.map((path) => ({ path, size: lstatSync(join(cwd, path)).size })),
    half,
  );
if (halfFiles?.length === 0) {
  console.error(`run-tests: half ${half} has no test file`);
  process.exit(1);
}

/** What differs between the files that Vitest ran and the files of this half. */
function halfProblems(ran) {
  if (halfFiles === undefined) return [];
  return [
    ...halfFiles.filter((file) => !ran.includes(file)).map((file) => `${file} did not run`),
    ...ran.filter((file) => !halfFiles.includes(file)).map((file) => `${file} is not of this half`),
  ].map((problem) => `half ${half}: ${problem}`);
}

/** Vitest: the outcome of each test, from its JSON report. */
function runVitest() {
  const output = join(process.cwd(), ".test-results", "vitest.json");
  rmSync(output, { force: true });
  const config = fileURLToPath(new URL("./vitest.config.mjs", import.meta.url));
  run("vitest", [
    "run",
    "--config",
    config,
    "--root",
    process.cwd(),
    "--reporter=default",
    "--reporter=json",
    `--outputFile.json=${output}`,
    // Vitest reads a name as a part of a path, so each is given whole.
    ...(halfFiles ?? []).map((file) => join(cwd, file)),
  ]);
  const results = readReport(output, "Vitest");
  return {
    tests: results.testResults.flatMap((file) =>
      file.assertionResults.map((test) => ({
        id: `${fileOf(file.name)}::${test.fullName}`,
        passed: test.status === "passed",
      })),
    ),
    passed: results.numPassedTests,
    failed: results.numFailedTests,
    skipped: results.numPendingTests + results.numTodoTests,
    problems: halfProblems(results.testResults.map((file) => fileOf(file.name))),
  };
}

/** The files of the class in the package, relative to it, outside the folders no class reads. */
function classFiles(folder = cwd, prefix = "") {
  const found = [];
  for (const entry of readdirSync(join(folder, prefix), { withFileTypes: true })) {
    const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!["node_modules", ".git", ".next", "dist", ".test-results"].includes(entry.name)) {
        found.push(...classFiles(folder, path));
      }
    } else if (inClass(testClass, path)) {
      found.push(path);
    }
  }
  return found;
}

/**
 * Every file under `folder` with the SHA-256 of its content, to see whether
 * anything wrote there. It throws on an entry that is neither a folder nor a
 * regular file (a link, a socket), and on a regular file with more than one
 * link (a hard link to a file elsewhere, which can change after the check
 * with the same bytes now), neither of which can be verified.
 */
function listing(folder, prefix = "", into = new Map()) {
  if (!existsSync(join(folder, prefix))) return into;
  if (!lstatSync(join(folder, prefix)).isDirectory()) {
    throw new Error("not a folder");
  }
  for (const entry of readdirSync(join(folder, prefix), { withFileTypes: true })) {
    const path = join(prefix, entry.name);
    const stat = lstatSync(join(folder, path));
    if (stat.isDirectory()) listing(folder, path, into);
    else if (stat.isFile() && stat.nlink > 1) {
      throw new Error("a file with more than one link");
    } else if (stat.isFile()) {
      into.set(
        path,
        createHash("sha256")
          .update(readFileSync(join(folder, path)))
          .digest("hex"),
      );
    } else {
      throw new Error("an entry that is not a regular file");
    }
  }
  return into;
}

/**
 * The files of the package as they are before Playwright starts, relative to
 * it: the files git knows (tracked, or new and not ignored), or, outside a git
 * repository, every file outside the folders no class reads. A file written
 * while the tests run is never among them.
 */
function packageFiles() {
  const skipped = ["node_modules", ".git", ".next", "dist", ".test-results"];
  const git = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (git.status === 0) {
    return new Set(
      git.stdout
        .split("\0")
        .filter((file) => file !== "" && !file.split("/").some((part) => skipped.includes(part))),
    );
  }
  const found = new Set();
  const walk = (prefix) => {
    for (const entry of readdirSync(join(cwd, prefix), { withFileTypes: true })) {
      const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!skipped.includes(entry.name)) walk(path);
      } else if (entry.isFile()) found.add(path);
    }
  };
  walk("");
  return found;
}

/**
 * The labels a step of `source` may print: its string literals written in one
 * piece (no escape, no line break, no `${`), as they are before the run.
 */
function literalLabels(source) {
  const labels = new Set();
  for (const [, , label] of source.matchAll(/(["'`])([^"'`\\\r\n$]{1,120})\1/g)) {
    labels.add(label);
  }
  return labels;
}

/**
 * The outcome of each test of a Playwright JSON report. A sealed report's
 * errors outside the tests are counted, never quoted: printSealed shows their
 * codes.
 */
function playwrightOutcome(report, { sealed = false } = {}) {
  const tests = [];
  const visit = (suite, titles) => {
    for (const spec of suite.specs ?? []) {
      const file = fileOf(resolve(report.config.rootDir, spec.file));
      const fullName = [...titles, spec.title].join(" ");
      for (const test of spec.tests) tests.push({ id: `${file}::${fullName}`, ...test });
    }
    for (const child of suite.suites ?? []) visit(child, [...titles, child.title]);
  };
  // Top-level suites are files; the suites below them are describe blocks.
  for (const file of report.suites) visit(file, []);
  const count = (keep) => tests.filter(keep).length;
  const problems = sealed
    ? report.errors.length > 0
      ? [`Playwright: ${report.errors.length} error(s) outside the sealed tests (codes above)`]
      : []
    : report.errors.map((error) => `Playwright: ${error.message}`);
  const toFail = count((test) => test.expectedStatus !== "passed");
  if (toFail > 0) {
    problems.push(`${toFail} test(s) marked as expected to fail: every browser test must pass`);
  }
  const skipped = count((test) => test.status === "skipped");
  if (skipped > 0) {
    problems.push(`${skipped} test(s) skipped: a skipped browser test fails the suite`);
  }
  return {
    tests: tests.map((test) => ({
      id: test.id,
      passed: test.status === "expected" && test.expectedStatus === "passed",
    })),
    passed: count((test) => test.status === "expected" && test.expectedStatus === "passed"),
    failed: count((test) => test.status === "unexpected" || test.status === "flaky"),
    skipped,
    problems,
  };
}

/** The outcomes of a test result the log names; any other is "other". */
const RESULT_STATUSES = new Set(["passed", "failed", "timedOut", "skipped", "interrupted"]);

/** Error codes of Node.js and of Chromium's network stack that the log may name. */
const SYSTEM_CODES = [
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EADDRINUSE",
  "ERR_INVALID_URL",
  "net::ERR_ABORTED",
  "net::ERR_FAILED",
  "net::ERR_CONNECTION_REFUSED",
  "net::ERR_CONNECTION_RESET",
  "net::ERR_CONNECTION_CLOSED",
  "net::ERR_EMPTY_RESPONSE",
  "net::ERR_NAME_NOT_RESOLVED",
  "net::ERR_TIMED_OUT",
  "net::ERR_TOO_MANY_REDIRECTS",
  "net::ERR_INVALID_URL",
  "net::ERR_INVALID_RESPONSE",
];
/** Classes of error the log may name. */
const ERROR_NAMES = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "AbortError",
  "TimeoutError",
  "AssertionError",
]);
/** Matchers of expect the log may name. */
const MATCHERS = new Set([
  "toBe",
  "toEqual",
  "toStrictEqual",
  "toBeTruthy",
  "toBeFalsy",
  "toBeDefined",
  "toBeUndefined",
  "toBeNull",
  "toContain",
  "toContainEqual",
  "toHaveLength",
  "toHaveProperty",
  "toMatch",
  "toMatchObject",
  "toThrow",
  "toBeGreaterThan",
  "toBeGreaterThanOrEqual",
  "toBeLessThan",
  "toBeLessThanOrEqual",
  "toBeVisible",
  "toBeHidden",
  "toBeAttached",
  "toBeEnabled",
  "toBeDisabled",
  "toBeChecked",
  "toBeEditable",
  "toBeEmpty",
  "toBeFocused",
  "toHaveText",
  "toContainText",
  "toHaveValue",
  "toHaveValues",
  "toHaveAttribute",
  "toHaveClass",
  "toHaveCount",
  "toHaveTitle",
  "toHaveURL",
  "toHaveAccessibleName",
  "toHaveRole",
  "toBeOK",
  "toPass",
]);
/** Objects of Playwright, and their calls, the log may name when one fails. */
const PLAYWRIGHT_OBJECTS = new Set([
  "apiRequestContext",
  "apiRequest",
  "browser",
  "browserContext",
  "browserType",
  "page",
  "frame",
  "locator",
  "elementHandle",
  "route",
  "request",
  "response",
]);
const PLAYWRIGHT_CALLS = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "head",
  "fetch",
  "goto",
  "reload",
  "click",
  "fill",
  "press",
  "check",
  "selectOption",
  "evaluate",
  "waitForURL",
  "waitForResponse",
  "waitForRequest",
  "waitForEvent",
  "waitForLoadState",
  "newPage",
  "newContext",
  "route",
  "fulfill",
  "continue",
  "abort",
  "body",
  "text",
  "json",
  "content",
  "textContent",
  "inputValue",
  "screenshot",
  "storageState",
  "cookies",
  "addCookies",
  "launch",
]);

/** Fixed messages of Playwright's runner the log may name, as they are written. */
const RUNNER_MESSAGES = [
  "item focused with '.only' is not allowed",
  "No tests found",
  "from config.webServer",
  "is already used, make sure that nothing is running on the port",
  "Executable doesn't exist",
];

/**
 * The codes of a closed list that `message` shows: system and network codes,
 * the class of error, the matcher that failed, the Playwright call that
 * failed, a timeout, a fixed message of the runner. Nothing of the message itself is returned.
 */
function errorCodes(message) {
  const codes = new Set();
  for (const text of RUNNER_MESSAGES) if (message.includes(text)) codes.add(text);
  if (/^(?:\w+: )?Test timeout of \d+ms exceeded/m.test(message)) codes.add("test timeout");
  else if (/\bTimeout \d+ms exceeded\b/.test(message)) codes.add("timeout");
  const name = /^(\w+): /.exec(message)?.[1];
  if (name !== undefined && ERROR_NAMES.has(name)) codes.add(name);
  for (const code of SYSTEM_CODES) {
    if (new RegExp(`(?:^|[^\\w:])${code.replace(/[.:]/g, "\\$&")}(?![\\w])`).test(message)) {
      codes.add(code);
    }
  }
  if (/\bsocket hang up\b/.test(message)) codes.add("socket hang up");
  for (const [, matcher] of message.matchAll(
    /\bexpect\((?:received|locator|page|value|response)\)\.(?:not\.)?(\w+)\(/g,
  )) {
    if (MATCHERS.has(matcher)) codes.add(`expect ${matcher}`);
  }
  for (const [, object, call] of message.matchAll(/\b(\w+)\.(\w+): /g)) {
    if (PLAYWRIGHT_OBJECTS.has(object) && PLAYWRIGHT_CALLS.has(call))
      codes.add(`${object}.${call}`);
  }
  return [...codes];
}

/**
 * Files and lines of the package an error went through, from its location and
 * the frames of its stack: only files of the package known before Playwright
 * started (`known`), so a file a test wrote, whose name may hold a value it
 * met, is never named; the frames of the test that called it still are.
 */
function errorLines(error, known) {
  const lines = [];
  const add = (path, line, column) => {
    let file = path;
    if (file.startsWith("file://")) {
      try {
        file = fileURLToPath(file);
      } catch {
        return;
      }
    }
    const absolute = isAbsolute(file) ? file : resolve(cwd, file);
    const inside = relative(cwd, absolute);
    if (inside.startsWith("..") || isAbsolute(inside)) return;
    const shown = inside.split(sep).join("/");
    if (!/^[\w@.-]+(?:\/[\w@.-]+)*$/.test(shown) || shown.split("/").includes("node_modules")) {
      return;
    }
    if (!known.has(shown) || !/^\d+$/.test(String(line)) || !/^\d+$/.test(String(column))) {
      return;
    }
    const at = `${shown}:${line}:${column}`;
    if (!lines.includes(at)) lines.push(at);
  };
  const location = error.location;
  if (typeof location?.file === "string") add(location.file, location.line, location.column);
  for (const frame of stripVTControlCharacters(error.message ?? "").split("\n")) {
    const match = /^\s+at (?:.*\()?([^()\s][^()]*?):(\d+):(\d+)\)?\s*$/.exec(frame);
    if (match) add(match[1], match[2], match[3]);
  }
  return lines;
}

/**
 * The steps of a test result whose titles are among `labels`, the literals of
 * the test's source read before Playwright started: labels fixed in the code,
 * never a value the test met. Each with whether it passed.
 */
function checkpoints(steps, labels, into = []) {
  for (const step of steps ?? []) {
    if (typeof step.title === "string" && labels.has(step.title)) {
      into.push(`${step.error === undefined ? "ok" : "failed"}: ${step.title}`);
    }
    checkpoints(step.steps, labels, into);
  }
  return into;
}

/** Resolve the silent reporter's annotation against files read before the run.
 * Never print a live locator, matcher message, URL or dynamic step title. */
function lastCompletedStep(result, file, { literals, source }, known) {
  const last = result.annotations?.at(-1);
  const category = ["test.step", "expect", "pw:api"].find(
    (kind) => last?.type === `last-completed-${kind}`,
  );
  if (!category) return "none recorded";
  const [at] = errorLines({ location: last.location }, known);
  if (!at) return "none recorded";
  let name = category;
  if (at.startsWith(`${file}:`)) {
    if (category === "test.step" && literals.has(last.description)) name = last.description;
    const line = source[last.location.line - 1] ?? "";
    for (const [, call] of line.matchAll(/\.(\w+)\(/g)) {
      if (category === "expect" && MATCHERS.has(call)) name = `expect ${call}`;
      if (category === "pw:api" && PLAYWRIGHT_CALLS.has(call)) name = call;
    }
  }
  return `${name} at ${at}`;
}

/**
 * What the log shows of a sealed run (see the header): each test's outcome,
 * duration, file and line, fixed checkpoints, the last completed step on
 * timeout and the codes and package lines of each error. Never a test title,
 * an attachment, the test's output or a message. The sealed sources in
 * `labels` and package files in `known` are fixed before Playwright starts.
 */
function printSealed(report, sealedFiles, labels, known) {
  const lines = [];
  const describe = (error, indent) => {
    const message = stripVTControlCharacters(error.message ?? "");
    lines.push(`${indent}code: ${errorCodes(message).join(", ") || "not in the list"}`);
    for (const at of errorLines(error, known)) lines.push(`${indent}at ${at}`);
  };
  const visit = (suite) => {
    for (const spec of suite.specs ?? []) {
      const file = fileOf(resolve(report.config.rootDir, spec.file));
      const sealedFile = sealedFiles.includes(file);
      const where = `${sealedFile ? file : "a file of the package"}${sealedFile && Number.isInteger(spec.line) ? `:${spec.line}` : ""}`;
      for (const test of spec.tests) {
        for (const result of test.results ?? []) {
          const outcome =
            result.status === test.expectedStatus
              ? "ok"
              : RESULT_STATUSES.has(result.status)
                ? result.status
                : "other";
          lines.push(`  ${outcome}: ${where}`);
          if (Number.isSafeInteger(result.duration) && result.duration >= 0)
            lines.push(`      duration: ${result.duration} ms`);
          if (sealedFile && result.status === "timedOut") {
            lines.push(
              `      last completed step: ${lastCompletedStep(result, file, labels.get(file), known)}`,
            );
          }
          for (const step of sealedFile
            ? checkpoints(result.steps, labels.get(file).literals)
            : []) {
            lines.push(`      step ${step}`);
          }
          for (const error of result.errors ?? []) describe(error, "      ");
        }
      }
    }
    for (const child of suite.suites ?? []) visit(child);
  };
  for (const file of report.suites ?? []) visit(file);
  for (const error of report.errors ?? []) {
    lines.push("  error outside the tests:");
    describe(error, "      ");
  }
  console.log(
    `run-tests: sealed browser tests (nothing of them is kept; run Playwright directly for the messages):\n${lines.join("\n") || "  none"}`,
  );
}

/**
 * The JSON report of a sealed run: undefined when there is none, null when it
 * cannot be read, decoded as UTF-8 or parsed. Its text is never printed.
 */
function sealedReport(path) {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path)));
  } catch {
    return null;
  }
}

/** Playwright: the published tests, then the sealed ones, with the outcome of each test. */
function runPlaywright() {
  const results = join(process.cwd(), ".test-results");
  const output = join(results, "browser");
  // Until the published folder is checked, this file says it is not; CI keeps no report while it exists.
  const unverified = join(results, "browser-unverified");
  const markUnverified = () => {
    mkdirSync(results, { recursive: true });
    writeFileSync(unverified, "the browser report was not checked after the sealed tests\n");
  };
  rmSync(output, { recursive: true, force: true });
  markUnverified();
  const config = fileURLToPath(new URL("./playwright.config.mjs", import.meta.url));
  const files = classFiles();
  const sealedFiles = files.filter((file) => !publishes(file));
  // What the log may name of a sealed test, fixed before Playwright starts:
  // the package's files, and each sealed file's literals.
  const known = packageFiles();
  const labels = new Map(
    sealedFiles.map((file) => {
      const source = readFileSync(join(cwd, file), "utf8");
      return [file, { literals: literalLabels(source), source: source.split("\n") }];
    }),
  );
  const outcomes = [];
  let status = 0;
  // The published run also runs when the package has no browser test at all,
  // or no published one while it is the only run, so that Playwright says so.
  if (runsPublic && (sealedFiles.length < files.length || files.length === 0 || !runsSealed)) {
    const ran = start("playwright", ["test", "--config", config], publicEnvironment(env));
    status ||= ran;
    const report = join(output, "report.json");
    if (existsSync(report)) outcomes.push(playwrightOutcome(readReport(report, "Playwright")));
    else if (ran === 0) readReport(report, "Playwright");
  }
  if (runsSealed && sealedFiles.length > 0) {
    let before;
    try {
      before = listing(output);
    } catch {
      // Not listed: it cannot be compared afterwards, and is removed then.
    }
    const sealed = realpathSync(mkdtempSync(join(tmpdir(), "weft-sealed-browser-")));
    try {
      try {
        // Playwright's own output and errors stay in the sealed folder.
        const out = openSync(join(sealed, "stdout.log"), "w");
        const err = openSync(join(sealed, "stderr.log"), "w");
        let ran;
        try {
          ran = start(
            "playwright",
            ["test", "--config", config],
            { ...browserEnv(), WEFT_BROWSER_RUN: "sealed", WEFT_BROWSER_SEALED_DIR: sealed },
            ["ignore", out, err],
          );
        } finally {
          closeSync(out);
          closeSync(err);
        }
        status ||= ran;
        const read = sealedReport(join(sealed, "report.json"));
        if (read === undefined) {
          if (ran === 0) status = 1;
          console.error("run-tests: Playwright wrote no results for the sealed tests");
        } else {
          let outcome;
          try {
            if (read === null) throw new Error("unreadable");
            outcome = playwrightOutcome(read, { sealed: true });
            printSealed(read, sealedFiles, labels, known);
          } catch {
            status = 1;
            console.error(
              "run-tests: the report of the sealed tests cannot be read; nothing of it is printed",
            );
          }
          if (outcome !== undefined) {
            outcomes.push(outcome);
            console.log(
              `run-tests: sealed: ${outcome.passed} passed, ${outcome.failed} failed, ${outcome.skipped} skipped`,
            );
          }
        }
      } finally {
        rmSync(sealed, { recursive: true, force: true });
      }
    } finally {
      // Whatever happened above, the published folder is checked: a sealed
      // test that wrote into it (a screenshot or a trace saved to a path of its
      // own) loses the whole folder, as does a folder that cannot be listed.
      markUnverified();
      let changed = before === undefined;
      if (!changed) {
        try {
          const after = listing(output);
          changed =
            after.size !== before.size ||
            [...after].some(([path, seen]) => before.get(path) !== seen);
        } catch {
          changed = true;
        }
      }
      if (changed) {
        rmSync(output, { recursive: true, force: true });
        status = 1;
        console.error(
          "run-tests: a sealed browser test wrote into .test-results/browser/, or it could not be checked; the folder was removed",
        );
      }
    }
  }
  // Checked: the published folder holds only what the published run wrote.
  rmSync(unverified, { force: true });
  if (status !== 0) process.exit(status);
  return {
    tests: outcomes.flatMap((outcome) => outcome.tests),
    passed: outcomes.reduce((sum, outcome) => sum + outcome.passed, 0),
    failed: outcomes.reduce((sum, outcome) => sum + outcome.failed, 0),
    skipped: outcomes.reduce((sum, outcome) => sum + outcome.skipped, 0),
    problems: outcomes.flatMap((outcome) => outcome.problems),
  };
}

const outcome = testClass.runner === "playwright" ? runPlaywright() : runVitest();
const passed = new Set(outcome.tests.filter((test) => test.passed).map((test) => test.id));
const problems = [...outcome.problems];
if (outcome.passed < 1) problems.push("no test passed");
if (outcome.failed > 0) problems.push(`${outcome.failed} test(s) failed`);
// With one kind of browser test only, the other kind's required tests are
// the other job's to run.
const ownKind = ({ file }) =>
  browserRuns.length !== 1 || (publishes(file) ? runsPublic : runsSealed);
// With one half only, the required tests of the files of the other half are its own.
const ownHalf = ({ file }) =>
  allFiles === undefined || halfFiles.includes(file) || !allFiles.includes(file);
const own = required.filter((test) => ownKind(test) && ownHalf(test));
for (const { file, name } of own) {
  if (!passed.has(`${file}::${name}`))
    problems.push(`required test did not pass: "${name}" in ${file}`);
}
if (problems.length > 0) {
  for (const problem of problems) console.error(`run-tests: ${problem}`);
  process.exit(1);
}
const only = half === undefined ? browserRuns.length === 1 && browserRuns[0] : `half ${half}`;
const label = only ? `${className} (${only} only)` : className;
const elsewhere =
  own.length < required.length
    ? ` ${required.length - own.length} other required test(s) run with the ${half !== undefined ? "other half's" : runsPublic ? "sealed" : "published"} tests.`
    : "";
console.log(
  `run-tests: ${label}: ${outcome.passed} passed, ${outcome.skipped} skipped; ${own.length} required test(s) present.${elsewhere}`,
);
