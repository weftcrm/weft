// SPDX-License-Identifier: AGPL-3.0-only
// The CI workflow itself: the required browser suite cannot drop out of CI, or
// be narrowed, unnoticed, and the published browser test runs only in its
// sandboxed job. browserCiProblems() reads the repository's
// .github/workflows/ci.yml and package manifests; the first test runs it on the
// real repository, the others weaken one thing at a time and expect a problem.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { words } from "../../../scripts/script-words.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "../../..");

/** The root script: every package's guarded test:browser, one package at a time, none missing. */
const ROOT_SCRIPT = "pnpm -r --workspace-concurrency=1 --fail-if-no-match test:browser";
/** The S05 smoke test, by file and full name, required in apps/web. */
const SMOKE_TEST =
  "test/browser/home.public.browser.test.ts::home page in a real browser opens in Italian with the main menu";
/** The script that keeps credentials out of the browser report before it is uploaded. */
const SCANNER = "scripts/scan-browser-artefact.mjs";
/** The sandbox of the published browser test. */
const SANDBOX = "scripts/public-browser-sandbox.sh";
/** The check names GitHub publishes for the sealed browser job, which the owner verifies before merging. */
const CHECK_NAMES = ["Browser tests, PostgreSQL 19", "Browser tests, PostgreSQL 18"];
/** The check name of the public browser job. */
const PUBLIC_CHECK_NAME = "Public browser test, sandboxed";
/** The folder pnpm and Chromium are installed in for the sandbox, outside the runner's home. */
const SANDBOX_TOOLS = "/opt/weft-sandbox/tools";
/** The root-owned, read-only copy of the trusted harness the public job runs from. */
const HARNESS = "/opt/weft-sandbox/harness";
/** The launcher of the public job: the trusted harness's own copy. */
const LAUNCHER = `${HARNESS}/${SANDBOX}`;
/** The script that checks the approved browser tests and reads the probe's verdict. */
const INVENTORY = "scripts/browser-inventory.mjs";

/** A GitHub Actions expression as the workflow writes it, `${{ text }}`. */
const expression = (text: string) => `\${{ ${text} }}`;

/** The checkout under test: with its history, which holds the trusted commit, and no credential. */
const CHECKOUT = { "fetch-depth": 0, "persist-credentials": false };
/** The environment of the step that exports the trusted copy, but its REQUIRED list. */
const EXPORT_ENV = {
  EVENT: expression("github.event_name"),
  BASE_SHA: expression("github.event.pull_request.base.sha"),
  PUSHED_SHA: expression("github.sha"),
};
/** The files the sealed jobs' trusted copy must hold. */
const SEALED_REQUIRED = [
  INVENTORY,
  "scripts/script-words.mjs",
  "scripts/test-classes.mjs",
  "apps/web/package.json",
];
/** The files the public job's trusted copy must hold: everything that runs on the runner or decides. */
const PUBLIC_REQUIRED = [
  SANDBOX,
  "scripts/collect-browser-report.py",
  INVENTORY,
  "scripts/script-words.mjs",
  "scripts/test-classes.mjs",
  "scripts/browser-dependency-inputs.mjs",
  "scripts/public-browser-probe.config.mjs",
  SCANNER,
  "tooling/test-guards/fixtures/public-browser-sandbox/hostile-workload.sh",
  "package.json",
  "pnpm-lock.yaml",
  "apps/web/package.json",
  "tooling/test-guards/package.json",
];
/**
 * What the step that exports the trusted copy runs, line by line: the trusted
 * commit (the base commit of a pull request, with no exception, or the commit
 * pushed to main), named in the log and exported with git into a new
 * folder of the runner's temporary folder, outside the checkout, and every
 * required file in it, with no fallback to the checkout's copy.
 */
const EXPORT_LINES = [
  "set -euo pipefail",
  'if [ "$EVENT" = pull_request ]; then',
  'sha="$BASE_SHA"',
  'what="the base commit of the pull request"',
  "else",
  'sha="$PUSHED_SHA"',
  'what="the pushed commit"',
  "fi",
  'if ! [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || ! git cat-file -e "$sha^{commit}"; then',
  `echo "::error title=No trusted commit::the trusted commit '$sha' is not in the checkout's history"`,
  "exit 1",
  "fi",
  'dir="$(mktemp -d "$RUNNER_TEMP/weft-trusted.XXXXXX")"',
  'if [ ! -d "$dir" ] || [ -L "$dir" ]; then',
  'echo "::error title=No trusted folder::$dir is not a new folder"',
  "exit 1",
  "fi",
  'git archive --format=tar "$sha" | tar -x -C "$dir"',
  "for file in $REQUIRED; do",
  'if [ ! -f "$dir/$file" ] || [ -L "$dir/$file" ]; then',
  `echo "::error title=Trusted harness incomplete::$file is not a file of the trusted commit $sha; nothing falls back to the checkout's copy"`,
  "exit 1",
  "fi",
  "done",
  'node_version="$(cat "$dir/.node-version" 2>/dev/null || true)"',
  String.raw`if ! [[ "$node_version" =~ ^[0-9]+(\.[0-9]+){0,2}$ ]]; then`,
  'echo "::error title=Trusted harness incomplete::.node-version of the trusted commit $sha is not a Node.js version"',
  "exit 1",
  "fi",
  'echo "The trusted copy: $what, commit $sha, exported to $dir"',
  "{",
  'echo "dir=$dir"',
  'echo "sha=$sha"',
  'echo "node-version=$node_version"',
  'echo "package-json=$(realpath --relative-to="$GITHUB_WORKSPACE" "$dir/package.json")"',
  '} >>"$GITHUB_OUTPUT"',
];
/** The trusted copy's folder, as the export step outputs it. */
const TRUSTED_DIR = expression("steps.trusted.outputs.dir");
/** The setup of the public job: the trusted copy's launcher, on the trusted copy. */
const SETUP = `bash "$TRUSTED/${SANDBOX}" setup "$TRUSTED"`;
/** The sealed jobs' check of the approved sealed tests, from the trusted copy. */
const SEALED_CHECK = `node "$TRUSTED/${INVENTORY}" sealed --trusted "$TRUSTED" --checkout "$GITHUB_WORKSPACE"`;

/** The test-script guard of the sealed jobs. */
const GUARD = "scripts/check-test-scripts.mjs";

/** The folder, under the runner's temporary folder, the trusted collector copies the report to. */
const REPORT = "weft-browser-report/";
/** The scan's condition: unless cancelled, whenever the trusted collector copied the report out. */
const SCAN_CONDITION = expression("!cancelled() && steps.sandbox.outputs.export == 'ok'");
/** The upload's condition: unless cancelled, only after the copy-out and the scan succeeded. */
const UPLOAD_CONDITION = expression(
  "!cancelled() && steps.sandbox.outputs.export == 'ok' && steps.scan.outcome == 'success'",
);
/** The steps of the public job, in order, and nothing else. */
const PUBLIC_LAYOUT = [
  "checkout",
  "trusted",
  "setup",
  "pnpm",
  "node",
  "harness",
  "selftest",
  "sandbox",
  "scan",
  "upload",
  "verdict",
];

interface Step {
  id?: string;
  name?: string;
  run?: string;
  shell?: unknown;
  uses?: string;
  if?: unknown;
  "continue-on-error"?: unknown;
  "working-directory"?: unknown;
  env?: Record<string, unknown>;
  with?: Record<string, unknown>;
}

interface Job {
  name?: unknown;
  "runs-on"?: unknown;
  if?: unknown;
  "continue-on-error"?: unknown;
  needs?: unknown;
  defaults?: unknown;
  permissions?: unknown;
  container?: unknown;
  env?: Record<string, unknown>;
  outputs?: Record<string, unknown>;
  strategy?: { matrix?: unknown };
  services?: Record<string, { image?: string }>;
  steps?: Step[];
}

interface Workflow {
  on?: unknown;
  defaults?: unknown;
  env?: Record<string, unknown>;
  jobs: Record<string, Job>;
}

interface Repository {
  workflow: Workflow;
  /** Package manifests by folder; "." is the root. */
  packages: Record<string, { scripts?: Record<string, string> }>;
}

const runsTheSuite = (step: Step) => step.run?.trim() === "pnpm test:browser";
const runsTheSandbox = (step: Step) => step.run?.trim() === `bash ${LAUNCHER} run`;
const isUpload = (step: Step) => step.uses?.startsWith("actions/upload-artifact@") === true;
const isCheckout = (step: Step) => step.uses?.startsWith("actions/checkout@") === true;
const isPublicTest = (id: string) => (id.split("::")[0] ?? "").endsWith(".public.browser.test.ts");

/** What a step of the public job is, as PUBLIC_LAYOUT names it. */
function publicKind(step: Step): string {
  const run = step.run?.trim() ?? "";
  if (isCheckout(step)) return "checkout";
  if (step.id === "trusted") return "trusted";
  if (run === SETUP) return "setup";
  if (step.uses?.startsWith("pnpm/action-setup@")) return "pnpm";
  if (step.uses?.startsWith("actions/setup-node@")) return "node";
  if (isUpload(step)) return "upload";
  if (run === `bash ${LAUNCHER} harness`) return "harness";
  if (run === `bash ${LAUNCHER} selftest`) return "selftest";
  if (runsTheSandbox(step)) return "sandbox";
  if (step.id === "scan" || run.includes(SCANNER)) return "scan";
  if (step.env?.VERDICT !== undefined) return "verdict";
  return `other (${step.name ?? step.uses ?? run})`;
}

/** A step's script, line by line, trimmed, without blank lines. */
const lines = (run: string | undefined) =>
  (run ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");

/**
 * What is wrong with a job's step that exports the trusted copy, if anything:
 * it must be step "trusted", run by bash, unconditional, with EXPORT_ENV and
 * the job's REQUIRED files, and run EXPORT_LINES exactly.
 */
function exportProblem(step: Step | undefined, required: readonly string[]): string | undefined {
  if (step === undefined) return 'there is no step with the id "trusted" that exports it';
  const { REQUIRED, ...env } = step.env ?? {};
  if (
    step.shell !== "bash" ||
    !plain(step, ["if", "continue-on-error", "working-directory", "with", "uses"]) ||
    !isDeepStrictEqual(env, EXPORT_ENV) ||
    !isDeepStrictEqual(
      String(REQUIRED ?? "")
        .split(/\s+/)
        .filter(Boolean),
      required,
    ) ||
    !isDeepStrictEqual(lines(step.run), EXPORT_LINES)
  ) {
    return `the trusted copy must be exported by step "trusted" (bash, unconditional) as the test lists it: the base commit of every pull request (its own head never) or the pushed commit, with git into a new folder of $RUNNER_TEMP, requiring ${required.join(", ")}, with no fallback to the checkout`;
  }
  return undefined;
}

/** Whether a step sets none of `keys`. */
const plain = (step: Step | undefined, keys: readonly (keyof Step)[]) =>
  step !== undefined && keys.every((key) => step[key] === undefined);

/**
 * The --require values a browser test script passes to the runner, read with
 * the words the test-script guard reads: `node <runner> --class browser`
 * followed only by `--require <value>` pairs. Anything else requires nothing.
 */
function requiredBrowserTests(script: string | undefined): string[] {
  const args = script === undefined ? undefined : words(script);
  if (args === undefined || args[0] !== "node" || args[2] !== "--class" || args[3] !== "browser") {
    return [];
  }
  const values: string[] = [];
  for (let i = 4; i < args.length; i += 2) {
    const value = args[i + 1];
    if (args[i] !== "--require" || value === undefined) return [];
    values.push(value);
  }
  return values;
}

/**
 * The problem, if any, of the test-script guard in a browser job's `steps`: it
 * runs once, as step "guard", before the step at `before`, with no argument,
 * condition or excuse.
 */
function guardProblem(steps: Step[], before: number, where: string): string | undefined {
  const guards = steps
    .map((step, index) => ({ step, index, words: words(step.run ?? "") ?? [] }))
    .filter(({ words }) => words[0] === "node" && words[1] === GUARD);
  const guard = guards[0];
  if (
    guards.length !== 1 ||
    guard === undefined ||
    before < 0 ||
    guard.index > before ||
    guard.step.id !== "guard" ||
    guard.words.length !== 2 ||
    guard.step.if !== undefined ||
    guard.step["continue-on-error"] !== undefined ||
    guard.step["working-directory"] !== undefined
  ) {
    return `guard: ${GUARD} must run once in ${where}, as step "guard", before the browser tests, with no argument, condition or excuse`;
  }
  return undefined;
}

/** Everything that keeps the browser suite from running in full, and the public test sandboxed, on every change. */
function browserCiProblems({ workflow, packages }: Repository): string[] {
  const problems: string[] = [];

  // Every pull request and every push to main, with no filter that could leave a change out.
  const on = workflow.on as Record<string, unknown> | undefined;
  if (
    typeof on !== "object" ||
    on === null ||
    !isDeepStrictEqual(Object.keys(on).sort(), ["pull_request", "push"])
  ) {
    problems.push("triggers: the workflow must run on pull_request and push, and only those");
  } else {
    if (on.pull_request !== null && !isDeepStrictEqual(on.pull_request, {})) {
      problems.push("triggers: pull_request must run for every pull request, with no filter");
    }
    if (!isDeepStrictEqual(on.push, { branches: ["main"] })) {
      problems.push("triggers: push must run for every push to main, with no other filter");
    }
  }
  if (workflow.defaults !== undefined) {
    problems.push('job: the workflow must not set "defaults": the suite runs from the root');
  }
  if (Object.keys(workflow.env ?? {}).length > 0) {
    problems.push(
      "job: the workflow must set no env: each browser job is given only what it needs",
    );
  }

  // --- The sealed browser tests: job "browser". ---
  const jobs = Object.entries(workflow.jobs ?? {}).filter(([, job]) =>
    (job.steps ?? []).some(runsTheSuite),
  );
  if (jobs.length !== 1 || jobs[0]?.[0] !== "browser") {
    problems.push(
      `job: exactly one job, "browser", must run pnpm test:browser; found ${jobs.map(([id]) => id).join(", ") || "none"}`,
    );
  }
  const job = jobs[0]?.[1];
  if (job !== undefined) {
    // Both majors, under the names GitHub publishes and the owner checks.
    if (!isDeepStrictEqual(job.strategy?.matrix, { postgres: ["19", "18"] })) {
      problems.push("job: the matrix must be postgres 19 and 18, and nothing else");
    }
    const names = ["19", "18"].map((major) =>
      String(job.name ?? "").replaceAll(expression("matrix.postgres"), major),
    );
    if (!isDeepStrictEqual(names, CHECK_NAMES)) {
      problems.push(
        `job: its checks must be named ${CHECK_NAMES.map((name) => `"${name}"`).join(" and ")}, not ${names.map((name) => `"${name}"`).join(" and ")}`,
      );
    }
    if (job.services?.postgres?.image !== `postgres:${expression("matrix.postgres")}`) {
      problems.push("job: the postgres service must run the matrix major");
    }
    for (const key of ["if", "continue-on-error", "needs", "defaults"] as const) {
      if (job[key] !== undefined)
        problems.push(`job: "${key}" could skip, excuse or move the suite`);
    }

    const steps = job.steps ?? [];
    const at = (find: (step: Step) => boolean) => steps.findIndex(find);
    const test = at(runsTheSuite);
    for (const key of ["if", "continue-on-error", "working-directory"] as const) {
      if (steps[test]?.[key] !== undefined) {
        problems.push(`step: "${key}" could skip, excuse or move the suite`);
      }
    }

    // The sealed tests only: the published test runs in its sandbox, never here.
    if (job.env?.WEFT_BROWSER_RUNS !== "sealed") {
      problems.push(
        "sealed: the job must set WEFT_BROWSER_RUNS: sealed, for the job, so it never runs the published browser test",
      );
    }
    if (steps.some((step) => step.env?.WEFT_BROWSER_RUNS !== undefined)) {
      problems.push("sealed: no step may set WEFT_BROWSER_RUNS: the job sets it once");
    }
    // Nothing of the sealed tests leaves the job.
    if (steps.some(isUpload)) {
      problems.push(
        "sealed: the job keeps no artefact; the published report is kept by browser-public",
      );
    }

    // Chromium is installed in this job, before the suite runs.
    const install = at((step) => /playwright install .*chromium/.test(step.run ?? ""));
    if (install < 0 || install > test || steps[install]?.if !== undefined) {
      problems.push("step: Chromium must be installed before the suite even on a cache hit");
    }
    const cache = at((step) => step.id === "chromium");
    if (
      cache < 0 ||
      cache > install ||
      !steps[cache]?.uses?.startsWith("actions/cache@") ||
      steps[cache]?.with?.key !== expression("steps.playwright.outputs.key") ||
      steps[cache]?.with?.["restore-keys"] !== undefined
    ) {
      problems.push("step: restore only the exact Playwright cache before installing Chromium");
    }

    const guard = guardProblem(steps, test, 'job "browser"');
    if (guard) problems.push(guard);

    // Before any tool reads the checkout (pnpm's setup, setup-node's store
    // cache, the install), the checkout must still require every sealed
    // browser test the trusted copy requires, checked by the trusted copy's
    // own inventory: the checkout's manifest cannot narrow the sealed suite.
    const checkouts = steps.filter(isCheckout);
    const trusted = at((step) => step.id === "trusted");
    if (
      checkouts.length !== 1 ||
      !isDeepStrictEqual(checkouts[0]?.with, CHECKOUT) ||
      at(isCheckout) > trusted
    ) {
      problems.push(
        "sealed: the job must check out the commit under test once, with its history and no credential, before it exports the trusted copy",
      );
    }
    const exported = exportProblem(steps[trusted], SEALED_REQUIRED);
    if (exported) problems.push(`sealed: ${exported}`);
    const inventory = at((step) =>
      isDeepStrictEqual(lines(step.run), [SEALED_CHECK, 'rm -rf "$TRUSTED"']),
    );
    const reader = at(
      (step) =>
        step.uses?.startsWith("pnpm/action-setup@") === true ||
        step.uses?.startsWith("actions/setup-node@") === true ||
        /^pnpm\b/.test(step.run?.trim() ?? ""),
    );
    if (
      steps.filter((step) => step.run?.includes(INVENTORY)).length !== 1 ||
      inventory < 0 ||
      inventory < trusted ||
      reader < 0 ||
      inventory > reader ||
      !isDeepStrictEqual(steps[inventory]?.env, { TRUSTED: TRUSTED_DIR }) ||
      !plain(steps[inventory], ["if", "continue-on-error", "working-directory", "uses", "with"])
    ) {
      problems.push(
        `sealed: "${SEALED_CHECK}" must run once, on the exported trusted copy, before pnpm's setup, setup-node and the install, with no condition or excuse`,
      );
    }
  }

  // --- The published browser test: job "browser-public", in its sandbox. ---
  const sandboxed = Object.entries(workflow.jobs ?? {}).filter(([, each]) =>
    (each.steps ?? []).some((step) => step.run?.includes(SANDBOX)),
  );
  if (sandboxed.length !== 1 || sandboxed[0]?.[0] !== "browser-public") {
    problems.push(
      `public: exactly one job, "browser-public", must use ${SANDBOX}; found ${sandboxed.map(([id]) => id).join(", ") || "none"}`,
    );
  }
  const pub = workflow.jobs["browser-public"];
  if (pub === undefined) {
    problems.push('public: the workflow has no job "browser-public"');
  } else {
    if (pub.name !== PUBLIC_CHECK_NAME) {
      problems.push(`public: the job's check must be named "${PUBLIC_CHECK_NAME}"`);
    }
    if (typeof pub["runs-on"] !== "string" || !/^ubuntu-/.test(pub["runs-on"])) {
      problems.push(
        "public: the job must run on a GitHub-hosted Ubuntu runner, where the sandbox works",
      );
    }
    for (const key of ["if", "continue-on-error", "needs", "defaults", "strategy"] as const) {
      if (pub[key] !== undefined) {
        problems.push(`public: "${key}" could skip, excuse, move or multiply the public test`);
      }
    }
    // No secret, no database, no sealed app: nothing of the sealed jobs.
    if (pub.services !== undefined || pub.container !== undefined) {
      problems.push("public: the job runs no service and no container: no database, no sealed app");
    }
    if (
      !isDeepStrictEqual(pub.permissions, {}) &&
      !isDeepStrictEqual(pub.permissions, { contents: "read" })
    ) {
      problems.push("public: the job's token may at most read the repository (permissions)");
    }
    if (/\bsecrets\./.test(JSON.stringify(pub))) {
      problems.push("public: the job may use no secret");
    }
    const steps = pub.steps ?? [];
    const named = [pub.env ?? {}, ...steps.map((step) => step.env ?? {})].flatMap((env) =>
      Object.keys(env),
    );
    if (named.some((name) => name.startsWith("WEFT_"))) {
      problems.push(
        "public: no WEFT_ variable at any level: the sealed tests' settings stay with them",
      );
    }
    if (!isDeepStrictEqual(Object.keys(pub.env ?? {}), ["PLAYWRIGHT_BROWSERS_PATH"])) {
      problems.push("public: the job's env is PLAYWRIGHT_BROWSERS_PATH alone");
    }
    if (!String(pub.env?.PLAYWRIGHT_BROWSERS_PATH ?? "").startsWith(`${SANDBOX_TOOLS}/`)) {
      problems.push(
        `public: Chromium must be installed in ${SANDBOX_TOOLS}, which the probe reads`,
      );
    }
    const caches = steps.filter(
      (step) =>
        step.uses?.startsWith("actions/cache") === true ||
        (step.with !== undefined &&
          Object.hasOwn(step.with, "cache") &&
          step.with.cache !== false &&
          step.with.cache !== "false"),
    );
    if (caches.length > 0) {
      problems.push("public: the job uses no cache, so nothing it writes is read by another job");
    }

    // These steps, in this order, and nothing else: nothing of the checkout
    // runs on the runner, and everything that runs there or decides the
    // result comes from the trusted copy.
    const kinds = steps.map(publicKind);
    if (!isDeepStrictEqual(kinds, PUBLIC_LAYOUT)) {
      problems.push(
        `public: the job's steps must be, in order, ${PUBLIC_LAYOUT.join(", ")}, and nothing else; found ${kinds.join(", ")}`,
      );
    }
    const find = (kind: string) => {
      const index = kinds.indexOf(kind);
      return index < 0 ? undefined : steps[index];
    };
    const unconditional = ["if", "continue-on-error", "working-directory"] as const;

    // The checkout under test keeps no credential and holds the trusted
    // commit in its history; the trusted copy is exported from git, outside
    // the checkout, with every file of the harness and no fallback.
    if (!isDeepStrictEqual(find("checkout")?.with, CHECKOUT)) {
      problems.push(
        "public: the checkout under test must be the commit under test, with its history, keeping no credential (persist-credentials: false)",
      );
    }
    const exported = exportProblem(find("trusted"), PUBLIC_REQUIRED);
    if (exported) problems.push(`public: ${exported}`);
    const setup = find("setup");
    if (
      !plain(setup, [...unconditional, "with"]) ||
      !isDeepStrictEqual(setup?.env, { TRUSTED: TRUSTED_DIR })
    ) {
      problems.push(
        `public: the setup must run "${SETUP}" on the exported trusted copy, with no condition or excuse`,
      );
    }
    // pnpm and Node.js of the trusted copy, pnpm installed outside the runner's home.
    const pnpm = find("pnpm");
    if (
      !String(pnpm?.with?.dest ?? "").startsWith(`${SANDBOX_TOOLS}/`) ||
      pnpm?.with?.package_json_file !== expression("steps.trusted.outputs.package-json") ||
      Object.keys(pnpm?.with ?? {}).length !== 2
    ) {
      problems.push(
        `public: pnpm must be the version of the trusted copy's package.json, installed in ${SANDBOX_TOOLS}, which the sandbox reads`,
      );
    }
    if (
      !isDeepStrictEqual(find("node")?.with, {
        "node-version": expression("steps.trusted.outputs.node-version"),
      })
    ) {
      problems.push(
        "public: Node.js must be the version of the trusted copy's .node-version, with no cache",
      );
    }
    // The launcher of the trusted harness, unconditional and unchanged.
    for (const kind of ["harness", "selftest", "sandbox"]) {
      if (!plain(find(kind), [...unconditional, "env", "with"])) {
        problems.push(
          `public: the ${kind} step must run "bash ${LAUNCHER} ${kind === "sandbox" ? "run" : kind}" with no condition, excuse, env or setting`,
        );
      }
    }
    if (find("sandbox")?.id !== "sandbox") {
      problems.push(
        'public: the sandbox step must have the id "sandbox", whose outputs gate the report',
      );
    }

    // Whenever the trusted collector copied the report out, pass or fail, the
    // trusted scanner searches it for credentials.
    const scan = find("scan");
    if (
      scan?.id !== "scan" ||
      scan.if !== SCAN_CONDITION ||
      scan["working-directory"] !== HARNESS ||
      scan["continue-on-error"] !== undefined ||
      scan.env !== undefined ||
      scan.run?.trim() !== `node ${SCANNER} "$RUNNER_TEMP/${REPORT}"`
    ) {
      problems.push(
        `scan: the trusted ${SCANNER} must run once, as step "scan", in ${HARNESS}, right after the sandbox, whenever the report was copied out, on $RUNNER_TEMP/${REPORT}`,
      );
    }
    // Then the report is kept, only when the copy-out and the scan succeeded.
    const upload = find("upload");
    const settings = upload?.with ?? {};
    if (
      steps.filter(isUpload).length !== 1 ||
      upload?.if !== UPLOAD_CONDITION ||
      settings.name !== "browser-tests-public" ||
      settings.path !== `${expression("runner.temp")}/${REPORT}` ||
      settings["include-hidden-files"] !== true ||
      settings["if-no-files-found"] !== "error"
    ) {
      problems.push(
        "report: the copied report must be uploaded once, right after the scan, unless cancelled and only when the copy-out and the scan succeeded, as browser-tests-public, failing when missing",
      );
    }
    // The result is the trusted probe's verdict, read last, pass or fail.
    const verdict = find("verdict");
    if (
      !plain(verdict, ["continue-on-error", "working-directory", "with"]) ||
      verdict?.if !== expression("!cancelled()") ||
      !isDeepStrictEqual(verdict.env, { VERDICT: expression("steps.sandbox.outputs.verdict") })
    ) {
      problems.push(
        "verdict: the last step must fail the job unless the trusted probe's verdict is passed, unless cancelled, with no excuse",
      );
    }
  }
  // The probe runs apps/web's public tests: another package may require none.
  for (const [dir, manifest] of Object.entries(packages)) {
    if (dir === "apps/web") continue;
    if (requiredBrowserTests(manifest.scripts?.["test:browser"]).some(isPublicTest)) {
      problems.push(
        `public: only apps/web's public browser tests are probed, but ${dir} requires one`,
      );
    }
  }
  // No other job keeps an artefact.
  for (const [id, each] of Object.entries(workflow.jobs ?? {})) {
    if (id !== "browser-public" && id !== "browser" && (each.steps ?? []).some(isUpload)) {
      problems.push(`report: job "${id}" uploads an artefact; only browser-public keeps one`);
    }
  }

  // `pnpm test:browser` reaches every package's guarded script.
  if (packages["."]?.scripts?.["test:browser"] !== ROOT_SCRIPT) {
    problems.push(`root: "test:browser" must be "${ROOT_SCRIPT}"`);
  }

  // The S05 smoke test itself, not merely some browser test, must pass.
  if (!requiredBrowserTests(packages["apps/web"]?.scripts?.["test:browser"]).includes(SMOKE_TEST)) {
    problems.push(`apps/web: "test:browser" must require the S05 smoke test "${SMOKE_TEST}"`);
  }
  return problems;
}

/** The repository as it is: the workflow and every tracked package manifest. */
const REPOSITORY: Repository = {
  workflow: parse(readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8")),
  packages: Object.fromEntries(
    execFileSync("git", ["ls-files", "-z", "package.json", "*/package.json"], {
      cwd: ROOT,
      encoding: "utf8",
    })
      .split("\0")
      .filter((file) => file !== "")
      .map((file) => [dirname(file), JSON.parse(readFileSync(join(ROOT, file), "utf8"))]),
  ),
};

/** The problems of a copy of the repository after `change`. */
function weakened(change: (repository: Repository) => void): string[] {
  const copy = structuredClone(REPOSITORY);
  change(copy);
  return browserCiProblems(copy);
}

function browserJob(repository: Repository): Job {
  const job = repository.workflow.jobs.browser;
  if (job === undefined) throw new Error("the workflow has no browser job");
  return job;
}

function publicJob(repository: Repository): Job {
  const job = repository.workflow.jobs["browser-public"];
  if (job === undefined) throw new Error("the workflow has no browser-public job");
  return job;
}

function stepOf(job: Job, find: (step: Step) => boolean, what: string): Step {
  const step = job.steps?.find(find);
  if (step === undefined) throw new Error(`the job has no ${what} step`);
  return step;
}

const suiteStep = (repository: Repository) =>
  stepOf(browserJob(repository), runsTheSuite, "pnpm test:browser");
const sandboxStep = (repository: Repository) =>
  stepOf(publicJob(repository), runsTheSandbox, "sandbox");

function webScripts(repository: Repository): Record<string, string> {
  const web = repository.packages["apps/web"];
  if (web?.scripts === undefined) throw new Error("apps/web has no scripts");
  return web.scripts;
}

/** Every change must produce a problem that starts with `prefix`. */
function expectEachCaught(
  prefix: string,
  changes: Record<string, (repository: Repository) => void>,
): void {
  for (const [label, change] of Object.entries(changes)) {
    expect(
      weakened(change).some((problem) => problem.startsWith(prefix)),
      label,
    ).toBe(true);
  }
}

/** Changes that weaken a job's trusted copy, each of which the guard must catch. */
function trustedCopyChanges(job: (r: Repository) => Job): Record<string, (r: Repository) => void> {
  const all = (r: Repository) => job(r).steps ?? [];
  const exporting = (r: Repository) => stepOf(job(r), (s) => s.id === "trusted", "trusted");
  const edit = (r: Repository, from: string, to: string) => {
    const step = exporting(r);
    if (!step.run?.includes(from)) throw new Error(`the export step has no "${from}"`);
    step.run = step.run.replace(from, to);
  };
  const checkout = (r: Repository) => stepOf(job(r), isCheckout, "checkout");
  return {
    "no trusted copy": (r) => {
      job(r).steps = all(r).filter((step) => step.id !== "trusted");
    },
    "a second checkout, at a path of the checkout": (r) => {
      all(r).splice(1, 0, {
        uses: "actions/checkout@v7.0.1",
        with: {
          ref: expression("github.event.pull_request.base.sha"),
          path: ".weft-trusted",
          "persist-credentials": false,
        },
      });
    },
    "a persisted credential": (r) => {
      checkout(r).with = { ...checkout(r).with, "persist-credentials": true };
    },
    "the checkout without its history": (r) => {
      checkout(r).with = { "persist-credentials": false };
    },
    "a seed restored: one pull request decided by its own head": (r) => {
      exporting(r).env = {
        ...exporting(r).env,
        PR_NUMBER: expression("github.event.pull_request.number"),
        HEAD_SHA: expression("github.event.pull_request.head.sha"),
      };
      edit(
        r,
        'if [ "$EVENT" = pull_request ]; then',
        'if [ "$EVENT" = pull_request ] && [ "$PR_NUMBER" = "38" ]; then\n  sha="$HEAD_SHA"\nelif [ "$EVENT" = pull_request ]; then',
      );
    },
    "the head of every pull request": (r) => {
      exporting(r).env = {
        ...exporting(r).env,
        HEAD_SHA: expression("github.event.pull_request.head.sha"),
      };
      edit(r, 'sha="$BASE_SHA"', 'sha="$HEAD_SHA"');
    },
    "the head of every pull request, under the base's name": (r) => {
      exporting(r).env = {
        ...exporting(r).env,
        BASE_SHA: expression("github.event.pull_request.head.sha"),
      };
    },
    "the trusted copy inside the checkout": (r) => {
      edit(r, '"$RUNNER_TEMP/weft-trusted.XXXXXX"', '".weft-trusted.XXXXXX"');
    },
    "the trusted copy from the checkout's files": (r) => {
      edit(r, 'git archive --format=tar "$sha" | tar -x -C "$dir"', 'cp -R . "$dir"');
    },
    "a fallback to the checkout's copy": (r) => {
      edit(r, "exit 1\n  fi\ndone", 'install -D -m 0644 "$file" "$dir/$file"\n  fi\ndone');
    },
    "a file of the harness no longer required": (r) => {
      const env = exporting(r).env ?? {};
      exporting(r).env = { ...env, REQUIRED: String(env.REQUIRED).replace(INVENTORY, "") };
    },
    "the export excused": (r) => {
      exporting(r)["continue-on-error"] = true;
    },
    "the export skipped": (r) => {
      exporting(r).if = "false";
    },
    "the export without pipefail": (r) => {
      edit(r, "set -euo pipefail", "set -eu");
    },
  };
}

describe("CI workflow", () => {
  it("runs the sealed browser tests on PostgreSQL 19 and 18, and the public one in its sandbox, keeping only its report", () => {
    expect(browserCiProblems(REPOSITORY)).toEqual([]);
  });

  it("pins every action to a full commit SHA, with its version beside it, and never runs on pull_request_target", () => {
    const text = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
    const uses = text.split("\n").filter((line) => /^\s*(-\s+)?uses:/.test(line));
    expect(uses.length).toBeGreaterThan(0);
    for (const line of uses) {
      expect(line).toMatch(/uses:\s+[\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+(\.\d+)*$/);
    }
    expect(text).not.toMatch(/pull_request_target|workflow_run/);
    const workflow = parse(text);
    expect(workflow.permissions).toEqual({ contents: "read" });
    for (const job of Object.values(workflow.jobs) as { steps?: Step[] }[]) {
      for (const step of job.steps ?? []) {
        if (isCheckout(step)) expect(step.with?.["persist-credentials"]).toBe(false);
      }
    }
  });

  it("guard fails when a trigger is narrowed to some pull requests or pushes", () => {
    expectEachCaught("triggers:", {
      "pull_request paths": (r) => {
        r.workflow.on = { pull_request: { paths: ["apps/**"] }, push: { branches: ["main"] } };
      },
      "pull_request branches": (r) => {
        r.workflow.on = { pull_request: { branches: ["main"] }, push: { branches: ["main"] } };
      },
      "pull_request types": (r) => {
        r.workflow.on = { pull_request: { types: ["opened"] }, push: { branches: ["main"] } };
      },
      "push paths": (r) => {
        r.workflow.on = { pull_request: null, push: { branches: ["main"], paths: ["apps/**"] } };
      },
      "push to another branch": (r) => {
        r.workflow.on = { pull_request: null, push: { branches: ["release"] } };
      },
      "no push": (r) => {
        r.workflow.on = { pull_request: null };
      },
      "no pull_request": (r) => {
        r.workflow.on = { push: { branches: ["main"] } };
      },
      "manual only": (r) => {
        r.workflow.on = "workflow_dispatch";
      },
    });
  });

  it("guard fails when the browser checks lose their published names or a major", () => {
    expectEachCaught("job:", {
      renamed: (r) => {
        browserJob(r).name = `Browser, PostgreSQL ${expression("matrix.postgres")}`;
      },
      "fixed name": (r) => {
        browserJob(r).name = "Browser tests, PostgreSQL 19";
      },
      "no name": (r) => {
        delete browserJob(r).name;
      },
      "one major": (r) => {
        browserJob(r).strategy = { matrix: { postgres: ["19"] } };
      },
      "matrix exclude": (r) => {
        browserJob(r).strategy = {
          matrix: { postgres: ["19", "18"], exclude: [{ postgres: "18" }] },
        };
      },
      "fixed service": (r) => {
        const services = browserJob(r).services;
        if (services?.postgres) services.postgres.image = "postgres:19";
      },
      "another job id": (r) => {
        r.workflow.jobs.e2e = browserJob(r);
        delete r.workflow.jobs.browser;
      },
      "suite in two jobs": (r) => {
        r.workflow.jobs.again = structuredClone(browserJob(r));
      },
      "suite also in the public job": (r) => {
        publicJob(r).steps?.push({ run: "pnpm test:browser" });
      },
    });
    expectEachCaught("public:", {
      "public check renamed": (r) => {
        publicJob(r).name = "Public browser test";
      },
    });
  });

  it("guard fails when the root test:browser script no longer reaches every package", () => {
    expectEachCaught("root:", {
      "one package": (r) => {
        const scripts = r.packages["."]?.scripts ?? {};
        scripts["test:browser"] = "pnpm --filter @weft/web test:browser";
      },
      "no fail-if-no-match": (r) => {
        const scripts = r.packages["."]?.scripts ?? {};
        scripts["test:browser"] = "pnpm -r --workspace-concurrency=1 test:browser";
      },
      excused: (r) => {
        const scripts = r.packages["."]?.scripts ?? {};
        scripts["test:browser"] = `${ROOT_SCRIPT} || true`;
      },
      removed: (r) => {
        delete r.packages["."]?.scripts?.["test:browser"];
      },
    });
    expectEachCaught("job:", {
      "step calls one package": (r) => {
        suiteStep(r).run = "pnpm --filter @weft/web test:browser";
      },
    });
  });

  it("guard fails when the S05 smoke test is no longer required by file and name", () => {
    const [file, title] = SMOKE_TEST.split("::");
    const runner = "node ../../scripts/run-tests.mjs --class browser";
    expectEachCaught("apps/web:", {
      "another test": (r) => {
        webScripts(r)["test:browser"] =
          `${runner} --require "test/browser/other.browser.test.ts::other"`;
      },
      "same title, another file": (r) => {
        webScripts(r)["test:browser"] =
          `${runner} --require "test/browser/other.browser.test.ts::${title}"`;
      },
      "same title, sealed instead of published": (r) => {
        webScripts(r)["test:browser"] =
          `${runner} --require "test/browser/home.browser.test.ts::${title}"`;
      },
      "same file, another title": (r) => {
        webScripts(r)["test:browser"] = `${runner} --require "${file}::home page opens"`;
      },
      "title without its describe block": (r) => {
        webScripts(r)["test:browser"] =
          `${runner} --require "${file}::opens in Italian with the main menu"`;
      },
      "mentioned only inside another argument": (r) => {
        webScripts(r)["test:browser"] =
          `${runner} --require 'test/browser/other.browser.test.ts::other --require "${SMOKE_TEST}"'`;
      },
      "after an argument that is not a requirement": (r) => {
        webScripts(r)["test:browser"] = `${runner} --grep x --require "${SMOKE_TEST}"`;
      },
      "not passed to the runner": (r) => {
        webScripts(r)["test:browser"] = `echo --require "${SMOKE_TEST}"`;
      },
      "no test:browser script": (r) => {
        delete webScripts(r)["test:browser"];
      },
    });
  });

  it("guard accepts the S05 smoke test required in double or single quotes", () => {
    const runner = "node ../../scripts/run-tests.mjs --class browser";
    for (const quote of ['"', "'"]) {
      const problems = weakened((r) => {
        webScripts(r)["test:browser"] =
          `${runner} --require ${quote}test/browser/other.browser.test.ts::other${quote} --require ${quote}${SMOKE_TEST}${quote}`;
      });
      expect(problems, quote).toEqual([]);
    }
  });

  it("guard fails when the job or the suite step can be skipped, excused or moved", () => {
    expectEachCaught("job:", {
      "job if": (r) => {
        browserJob(r).if = "github.event_name == 'push'";
      },
      "job continue-on-error": (r) => {
        browserJob(r)["continue-on-error"] = true;
      },
      "job needs": (r) => {
        browserJob(r).needs = "checks";
      },
      "job defaults": (r) => {
        browserJob(r).defaults = { run: { "working-directory": "apps/web" } };
      },
      "workflow defaults": (r) => {
        r.workflow.defaults = { run: { "working-directory": "apps/web" } };
      },
    });
    expectEachCaught("step:", {
      "step if": (r) => {
        suiteStep(r).if = "false";
      },
      "step continue-on-error": (r) => {
        suiteStep(r)["continue-on-error"] = true;
      },
      "step working-directory": (r) => {
        suiteStep(r)["working-directory"] = "apps/web";
      },
      "install only on a cache miss": (r) => {
        const install = browserJob(r).steps?.find((step) =>
          step.run?.includes("playwright install"),
        );
        if (install) install.if = expression("steps.chromium.outputs.cache-hit != 'true'");
      },
      "restore another browser version": (r) => {
        const cache = browserJob(r).steps?.find((step) => step.id === "chromium");
        if (cache?.with) cache.with["restore-keys"] = "sealed-chromium-";
      },
      "no Chromium install": (r) => {
        const job = browserJob(r);
        job.steps = (job.steps ?? []).filter((step) => !step.run?.includes("playwright install"));
      },
    });
  });

  it("guard fails when the sealed job may run the published test or keep an artefact", () => {
    expectEachCaught("sealed:", {
      "both kinds": (r) => {
        delete browserJob(r).env?.WEFT_BROWSER_RUNS;
      },
      "the public kind": (r) => {
        browserJob(r).env = { ...browserJob(r).env, WEFT_BROWSER_RUNS: "public" };
      },
      "set on the step instead": (r) => {
        delete browserJob(r).env?.WEFT_BROWSER_RUNS;
        suiteStep(r).env = { WEFT_BROWSER_RUNS: "sealed" };
      },
      "overridden on the step": (r) => {
        suiteStep(r).env = { WEFT_BROWSER_RUNS: "public" };
      },
      "an upload": (r) => {
        browserJob(r).steps?.push({
          uses: "actions/upload-artifact@v7.0.2",
          with: { name: "x", path: "apps/web/.test-results/browser/" },
        });
      },
    });
    expectEachCaught("job:", {
      "workflow env": (r) => {
        r.workflow.env = { WEFT_BROWSER_RUNS: "sealed" };
      },
    });
  });

  it("guard fails when the sealed job does not check the approved sealed tests from the trusted copy before installing the checkout", () => {
    const steps = (r: Repository) => browserJob(r).steps ?? [];
    const inventoryStep = (r: Repository) =>
      stepOf(browserJob(r), (s) => s.run?.includes(INVENTORY) === true, "inventory");
    const moveAfter = (r: Repository, step: Step, after: (each: Step) => boolean) => {
      const rest = steps(r).filter((each) => each !== step);
      const at = rest.findIndex(after);
      browserJob(r).steps = [...rest.slice(0, at + 1), step, ...rest.slice(at + 1)];
    };
    expectEachCaught("sealed:", {
      "no inventory check": (r) => {
        browserJob(r).steps = steps(r).filter((step) => !step.run?.includes(INVENTORY));
      },
      "after the install": (r) => {
        moveAfter(
          r,
          inventoryStep(r),
          (each) => each.run?.trim().startsWith("pnpm install") === true,
        );
      },
      "after setup-node's store cache reads the checkout": (r) => {
        moveAfter(
          r,
          inventoryStep(r),
          (each) => each.uses?.startsWith("actions/setup-node@") === true,
        );
      },
      "after pnpm's setup reads the checkout": (r) => {
        moveAfter(
          r,
          inventoryStep(r),
          (each) => each.uses?.startsWith("pnpm/action-setup@") === true,
        );
      },
      "the checkout's own inventory": (r) => {
        inventoryStep(r).run =
          `node ${INVENTORY} sealed --trusted "$TRUSTED" --checkout "$GITHUB_WORKSPACE"`;
      },
      "checked against the checkout itself": (r) => {
        inventoryStep(r).run = `node "$TRUSTED/${INVENTORY}" sealed --trusted . --checkout .`;
      },
      "on another folder": (r) => {
        inventoryStep(r).env = { TRUSTED: "." };
      },
      excused: (r) => {
        inventoryStep(r)["continue-on-error"] = true;
      },
      skipped: (r) => {
        inventoryStep(r).if = "false";
      },
      ...trustedCopyChanges((r) => browserJob(r)),
    });
  });

  it("guard fails when the public job can reach a secret, a database or the sealed app, keeps a credential or shares a cache", () => {
    expectEachCaught("public:", {
      "a secret in the job env": (r) => {
        publicJob(r).env = { ...publicJob(r).env, TOKEN: expression("secrets.GITHUB_TOKEN") };
      },
      "a secret given to a step": (r) => {
        sandboxStep(r).with = { token: expression("secrets.NPM_TOKEN") };
      },
      "a WEFT_ variable for the job": (r) => {
        publicJob(r).env = { ...publicJob(r).env, WEFT_AUTH_SECRET: "x" };
      },
      "a WEFT_ variable on a step": (r) => {
        stepOf(publicJob(r), (step) => publicKind(step) === "selftest", "selftest").env = {
          WEFT_DATABASE_URL: "postgres://localhost/weft",
        };
      },
      "a database": (r) => {
        publicJob(r).services = { postgres: { image: "postgres:19" } };
      },
      "a container": (r) => {
        publicJob(r).container = "node:24";
      },
      "a token that can write": (r) => {
        publicJob(r).permissions = { contents: "write" };
      },
      "the workflow's token": (r) => {
        delete publicJob(r).permissions;
      },
      "a persisted credential": (r) => {
        delete stepOf(publicJob(r), (s) => publicKind(s) === "checkout", "checkout").with?.[
          "persist-credentials"
        ];
      },
      "a cache of setup-node": (r) => {
        const node = stepOf(publicJob(r), (step) => publicKind(step) === "node", "setup-node");
        node.with = { ...node.with, cache: "pnpm" };
      },
      "a cache of its own": (r) => {
        publicJob(r).steps?.unshift({
          uses: "actions/cache@v5",
          with: { path: "~/.local/share/pnpm", key: "pnpm" },
        });
      },
      "a matrix": (r) => {
        publicJob(r).strategy = { matrix: { postgres: ["19", "18"] } };
      },
      "a condition": (r) => {
        publicJob(r).if = "github.event_name == 'push'";
      },
      excused: (r) => {
        publicJob(r)["continue-on-error"] = true;
      },
    });
  });

  it("guard fails when code of the checkout can run outside the sandbox, or the sandbox can be skipped or loosened", () => {
    const steps = (r: Repository) => publicJob(r).steps ?? [];
    const ofKind = (r: Repository, kind: string) =>
      stepOf(publicJob(r), (step) => publicKind(step) === kind, kind);
    const insertBefore = (r: Repository, kind: string, step: Step) => {
      steps(r).splice(steps(r).indexOf(ofKind(r, kind)), 0, step);
    };
    expectEachCaught("public:", {
      "no sandbox": (r) => {
        publicJob(r).steps = steps(r).filter((step) => !runsTheSandbox(step));
      },
      "the checkout's own launcher": (r) => {
        sandboxStep(r).run = `bash ${SANDBOX} run`;
      },
      "the checkout's own harness install": (r) => {
        ofKind(r, "harness").run = `bash ${SANDBOX} harness`;
      },
      "no self-test": (r) => {
        publicJob(r).steps = steps(r).filter((step) => publicKind(step) !== "selftest");
      },
      "self-test after the run": (r) => {
        const step = ofKind(r, "selftest");
        const rest = steps(r).filter((each) => each !== step);
        rest.splice(rest.findIndex(runsTheSandbox) + 1, 0, step);
        publicJob(r).steps = rest;
      },
      "the suite outside the sandbox": (r) => {
        sandboxStep(r).run = "pnpm test:browser";
      },
      "an install of the checkout on the runner": (r) => {
        insertBefore(r, "harness", { run: "pnpm install --frozen-lockfile" });
      },
      "a build outside the sandbox": (r) => {
        insertBefore(r, "sandbox", { run: "pnpm --filter @weft/web build" });
      },
      "the app started outside the sandbox": (r) => {
        insertBefore(r, "sandbox", { run: "pnpm --filter @weft/web serve:browser &" });
      },
      "a script of the checkout": (r) => {
        insertBefore(r, "sandbox", { run: "node scripts/anything.mjs" });
      },
      "sandbox step skipped": (r) => {
        sandboxStep(r).if = "false";
      },
      "sandbox step excused": (r) => {
        sandboxStep(r)["continue-on-error"] = true;
      },
      "sandbox step with env": (r) => {
        sandboxStep(r).env = { PLAYWRIGHT_BROWSERS_PATH: "/home/runner/.cache" };
      },
      "sandbox step with another id": (r) => {
        sandboxStep(r).id = "run";
      },
      "harness step excused": (r) => {
        ofKind(r, "harness")["continue-on-error"] = true;
      },
      "the setup from the checkout's launcher": (r) => {
        ofKind(r, "setup").run = `bash ${SANDBOX} setup "$TRUSTED"`;
      },
      "the setup on the checkout": (r) => {
        ofKind(r, "setup").env = { TRUSTED: "." };
      },
      "no setup": (r) => {
        publicJob(r).steps = steps(r).filter((step) => publicKind(step) !== "setup");
      },
      ...trustedCopyChanges(publicJob),
      "pnpm of the checkout": (r) => {
        delete ofKind(r, "pnpm").with?.package_json_file;
      },
      "pnpm in the runner's home": (r) => {
        delete ofKind(r, "pnpm").with?.dest;
      },
      "Node.js of the checkout": (r) => {
        ofKind(r, "node").with = { "node-version-file": ".node-version" };
      },
      "pnpm of the checkout, by path": (r) => {
        const pnpm = ofKind(r, "pnpm");
        pnpm.with = { ...pnpm.with, package_json_file: "package.json" };
      },
      "Chromium in the runner's home": (r) => {
        delete publicJob(r).env?.PLAYWRIGHT_BROWSERS_PATH;
      },
      "a second sandboxed job": (r) => {
        r.workflow.jobs.again = structuredClone(publicJob(r));
      },
      "on a runner the sandbox was not made for": (r) => {
        publicJob(r)["runs-on"] = "macos-latest";
      },
      "a public test in another package": (r) => {
        r.packages["packages/plugin-ui"] = {
          scripts: {
            "test:browser": `node ../../scripts/run-tests.mjs --class browser --require "test/x.public.browser.test.ts::x"`,
          },
        };
      },
    });
  });

  it("guard fails when the report is not searched for credentials before the upload", () => {
    const scanStep = (r: Repository) =>
      stepOf(publicJob(r), (s) => s.run?.includes(SCANNER) === true, "scan");
    const steps = (r: Repository) => publicJob(r).steps ?? [];
    expectEachCaught("scan:", {
      "no scan": (r) => {
        publicJob(r).steps = steps(r).filter((step) => !step.run?.includes(SCANNER));
      },
      "only on success": (r) => {
        delete scanStep(r).if;
      },
      "also when nothing was copied out": (r) => {
        scanStep(r).if = expression("!cancelled()");
      },
      "failure excused": (r) => {
        scanStep(r)["continue-on-error"] = true;
      },
      "the checkout's scanner": (r) => {
        delete scanStep(r)["working-directory"];
      },
      "another id": (r) => {
        scanStep(r).id = "check";
      },
      "another folder": (r) => {
        scanStep(r).run = `node ${SCANNER} apps/web/.test-results/`;
      },
      "an env of its own": (r) => {
        scanStep(r).env = { PATH: "/usr/bin" };
      },
    });
    expectEachCaught("public:", {
      "after the upload": (r) => {
        const step = scanStep(r);
        const rest = steps(r).filter((each) => each !== step);
        rest.splice(rest.findIndex(isUpload) + 1, 0, step);
        publicJob(r).steps = rest;
      },
      "before the sandbox": (r) => {
        const step = scanStep(r);
        publicJob(r).steps = [step, ...steps(r).filter((each) => each !== step)];
      },
      "a step between the sandbox and the scan": (r) => {
        steps(r).splice(steps(r).indexOf(sandboxStep(r)) + 1, 0, {
          name: "Touch the report",
          run: "true",
        });
      },
      "a step between the scan and the upload": (r) => {
        steps(r).splice(steps(r).indexOf(scanStep(r)) + 1, 0, {
          name: "Rebuild the report",
          run: "true",
        });
      },
    });
  });

  it("guard fails when the report is not kept as the artefact", () => {
    const upload = (r: Repository) => {
      const step = stepOf(publicJob(r), isUpload, "upload");
      if (step.with === undefined) throw new Error("the upload has no settings");
      return step;
    };
    expectEachCaught("report:", {
      "no upload": (r) => {
        publicJob(r).steps = (publicJob(r).steps ?? []).filter((step) => !isUpload(step));
      },
      "only on success": (r) => {
        delete upload(r).if;
      },
      "also after a failed scan": (r) => {
        upload(r).if = expression("!cancelled() && steps.sandbox.outputs.export == 'ok'");
      },
      "also when nothing was copied out": (r) => {
        upload(r).if = expression("!cancelled() && steps.scan.outcome == 'success'");
      },
      always: (r) => {
        upload(r).if = expression("always() && steps.scan.outcome == 'success'");
      },
      "a second upload": (r) => {
        publicJob(r).steps?.push({
          ...upload(r),
          if: expression("failure()"),
          with: { ...upload(r).with, name: "x" },
        });
      },
      "missing report allowed": (r) => {
        const step = upload(r);
        if (step.with) step.with["if-no-files-found"] = "warn";
      },
      "another name": (r) => {
        const step = upload(r);
        if (step.with) step.with.name = "report";
      },
      "the probe's folder in the sandbox": (r) => {
        const step = upload(r);
        if (step.with) step.with.path = "/opt/weft-sandbox/run/probe-out/";
      },
      "kept by another job": (r) => {
        r.workflow.jobs.checks?.steps?.push(structuredClone(upload(r)));
      },
    });
  });

  it("guard fails when the job's result is not the trusted probe's verdict", () => {
    const verdict = (r: Repository) =>
      stepOf(publicJob(r), (step) => publicKind(step) === "verdict", "verdict");
    expectEachCaught("verdict:", {
      "no verdict": (r) => {
        publicJob(r).steps = (publicJob(r).steps ?? []).filter(
          (step) => publicKind(step) !== "verdict",
        );
      },
      "only on success": (r) => {
        delete verdict(r).if;
      },
      excused: (r) => {
        verdict(r)["continue-on-error"] = true;
      },
      "read from elsewhere": (r) => {
        verdict(r).env = { VERDICT: "passed" };
      },
    });
  });
});

describe("CI workflow, test-script guard", () => {
  it("guard fails when the sealed job does not run the guard before its browser tests, or excuses it", () => {
    const guardStep = (r: Repository) =>
      stepOf(browserJob(r), (s) => s.run?.includes(GUARD) === true, "guard");
    const steps = (r: Repository) => browserJob(r).steps ?? [];
    expectEachCaught("guard:", {
      "no guard": (r) => {
        browserJob(r).steps = steps(r).filter((step) => !step.run?.includes(GUARD));
      },
      "another id": (r) => {
        guardStep(r).id = "check";
      },
      "after the tests": (r) => {
        const step = guardStep(r);
        const rest = steps(r).filter((each) => each !== step);
        const at = rest.findIndex(runsTheSuite);
        browserJob(r).steps = [...rest.slice(0, at + 1), step, ...rest.slice(at + 1)];
      },
      "a condition": (r) => {
        guardStep(r).if = "false";
      },
      "failure excused": (r) => {
        guardStep(r)["continue-on-error"] = true;
      },
      "another root": (r) => {
        guardStep(r).run = `node ${GUARD} apps/web`;
      },
    });
  });
});

describe("public browser sandbox", () => {
  const script = readFileSync(join(ROOT, SANDBOX), "utf8");

  it("is valid bash, as is its hostile workload", () => {
    for (const file of [SANDBOX, PUBLIC_REQUIRED[8] ?? ""]) {
      const result = spawnSync("bash", ["-n", join(ROOT, file)], { encoding: "utf8" });
      expect(result.stderr, file).toBe("");
      expect(result.status, file).toBe(0);
    }
  });

  it("runs the checkout in its own namespaces and private root, as users with no privilege, only after a check that must fail every connection it must not open", () => {
    // Only the harness's own copy runs, from its read-only folder.
    expect(script).toContain('[ "$SELF" = "$OWN" ] || die "run the harness\'s own copy: $OWN"');
    // The namespaces, a private root with a fresh /proc, and the users.
    expect(script).toContain(
      "local enter=(unshare --mount --pid --ipc --uts --net --fork --kill-child --)",
    );
    expect(script).toContain(
      'enter=(nsenter "--net=/run/netns/$NETNS" unshare --mount --pid --ipc --uts --fork --kill-child --)',
    );
    expect(script).toContain("pivot_root . .old");
    expect(script).toContain("hidepid=2");
    for (const user of ["SANDBOX", "PROBE"]) {
      expect(script).toContain(
        `setpriv --reuid="$${user}_USER" --regid="$${user}_USER" --clear-groups --inh-caps=-all \\\n      --bounding-set=-all --no-new-privs -- /usr/bin/env -i HOME="$${user}_HOME"`,
      );
    }
    // The install's network: TCP 443 to the registry's addresses only, nothing
    // to the runner itself, first in their chains.
    expect(script).toContain(
      'sudo iptables -w -A WEFT_PREP_FWD -i "$VETH_HOST" -s "$PREP_SANDBOX_ADDR" -d "$addr" -p tcp --dport 443 -j ACCEPT',
    );
    expect(script).toContain('sudo iptables -w -A WEFT_PREP_FWD -i "$VETH_HOST" -j REJECT');
    expect(script).toContain('sudo iptables -w -A WEFT_PREP_IN -i "$VETH_HOST" -j DROP');
    expect(script).toContain("sudo iptables -w -I FORWARD 1 -j WEFT_PREP_FWD");
    expect(script).toContain("sudo iptables -w -I INPUT 1 -j WEFT_PREP_IN");
    expect(script).not.toContain("--uid-owner");
    // The checkout's dependencies are installed from its dependency inputs
    // alone, with no lifecycle script and no pnpmfile, in the sandbox; the
    // trusted copy's, with no lifecycle script, on the runner.
    expect(script).toContain(
      'node "$HARNESS/scripts/browser-dependency-inputs.mjs" --from "$checkout" --to "$inputs/work"',
    );
    expect(script).toContain(
      "as_sandbox /bin/bash -c 'cd \"$1\" && exec pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile'",
    );
    expect(script).toContain("managePackageManagerVersions: false");
    expect(script).toContain(
      'pnpm_config_store_dir="$TOOLS/harness-store" pnpm install --frozen-lockfile --ignore-scripts',
    );
    // The check comes first; when it fails, nothing of the checkout runs or is unpacked.
    const check = script.indexOf('as_sandbox /bin/bash "$OWN" _check');
    const stop = script.indexOf("record check=failed\n    exit 1", check);
    const install = script.indexOf(
      "exec pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile'",
    );
    const unpack = script.indexOf('as_sandbox tar -x -f "$SOURCE/checkout.tar"');
    const build = script.indexOf("--fail-if-no-match build'");
    expect(check).toBeGreaterThan(0);
    expect(stop).toBeGreaterThan(check);
    expect(install).toBeGreaterThan(stop);
    expect(unpack).toBeGreaterThan(stop);
    expect(build).toBeGreaterThan(unpack);
    // Only the test sandbox sees the checkout's source.
    expect(script).toMatch(/if \[ "\$phase" = test \]; then\n(?:\s*#.*\n)*\s*bind "\$SOURCE" ro\n/);
    // Green only when the build, the app, the probe and its report all pass.
    expect(script).toContain(
      'if [ "$judged" = passed ] && [ "$unpack" = 0 ] && [ "$build" = 0 ] && [ "$server" = answered ] && [ "$probe" = 0 ] && [ -z "$drain" ]; then',
    );
    // The verdict comes from the trusted probe, not from the checkout's tests.
    expect(script).toContain(
      '"$HARNESS/apps/web" "$HARNESS/scripts/public-browser-probe.config.mjs"',
    );
    expect(script).not.toContain("test:browser");
    // A check that cannot connect from outside cannot pass for a closed sandbox.
    expect(script).toContain("connects github.com 443 ||");
  });

  it("bounds each sandbox while it runs: processes per user, the run's folders on a filesystem of their own, and every workload's output capped as it comes", async () => {
    expect(script).toContain("\nNPROC_LIMIT=4096\n");
    expect(script).toContain("\nRUN_KIB=8388608\n");
    expect(script).toContain("\nLOG_CAP=1048576\n");
    // The limit is set, soft and hard, before the user changes.
    for (const user of ["SANDBOX", "PROBE"]) {
      expect(script).toContain(
        `prlimit --nproc="$NPROC_LIMIT:$NPROC_LIMIT" -- setpriv --reuid="$${user}_USER"`,
      );
    }
    // The run's folders: a new ext4 image, mounted nosuid and nodev, each run.
    expect(script).toContain(`sudo truncate -s "\${RUN_KIB}K" "$RUN_IMAGE"`);
    expect(script).toContain('sudo mkfs.ext4 -q -F -m 0 -E root_owner=0:0 "$RUN_IMAGE"');
    expect(script).toContain('sudo mount -o loop,nosuid,nodev,noinit_itable "$RUN_IMAGE" "$RUN"');
    // The check confirms both before any workload.
    expect(script).toContain(
      'if [ "$(ulimit -Hu)" = "$NPROC_LIMIT" ] && [ "$(ulimit -Su)" = "$NPROC_LIMIT" ]; then',
    );
    expect(script).toContain('[ "$size" -le "$RUN_KIB" ]');
    // Every workload's output goes through the drain, none to a log directly.
    expect(script).toContain(
      '"$@" </dev/null 2>&1 | python3 -I -c "$DRAIN" "$LOGS/$log" "$LOG_CAP"',
    );
    for (const log of ["install", "unpack", "build", "server", "probe"]) {
      expect(script).toMatch(new RegExp(`\\blogged ${log}\\.log as_(sandbox|probe) `));
    }
    expect(script).not.toMatch(/>>?\s*"\$LOGS\//);
    // The drain itself, run for real: it keeps the last bytes only, and
    // writes them while its input is still open.
    const drain = /^DRAIN='\n([\s\S]*?)\n'$/m.exec(script)?.[1];
    expect(drain).toBeDefined();
    const dir = mkdtempSync(join(tmpdir(), "weft-drain-"));
    try {
      const log = join(dir, "build.log");
      const child = spawn("python3", ["-I", "-c", drain ?? "", log, "1000"], {
        stdio: ["pipe", "ignore", "inherit"],
      });
      const closed = new Promise<number | null>((done) => child.on("close", done));
      child.stdin.write(Buffer.concat([Buffer.alloc(5000, "a"), Buffer.from("MIDDLE")]));
      let live = "";
      for (let tries = 0; tries < 40 && !live.endsWith("MIDDLE"); tries++) {
        await new Promise((done) => setTimeout(done, 100));
        try {
          live = readFileSync(log, "latin1");
        } catch {
          live = "";
        }
      }
      expect(live.endsWith("MIDDLE")).toBe(true);
      expect(live.length).toBeLessThanOrEqual(1100);
      child.stdin.end(Buffer.concat([Buffer.alloc(5000, "b"), Buffer.from("THE-END")]));
      expect(await closed).toBe(0);
      const kept = readFileSync(log, "latin1");
      expect(kept).toBe(
        `[the first 9013 bytes were dropped: only the last 1000 are kept]\n${"b".repeat(993)}THE-END`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lets what the dependency inputs helper prints reach the job's log only as prefixed lines of printable ASCII with no command marker anywhere in them", () => {
    const filter = /LC_ALL=C tr [^\n]*\|\n\s*sed [^\n]*/.exec(script)?.[0];
    expect(filter).toBeDefined();
    const dir = mkdtempSync(join(tmpdir(), "weft-said-"));
    try {
      const said = join(dir, "said");
      writeFileSync(
        said,
        [
          "browser-dependency-inputs: refused: x",
          "::error::forged",
          "##[error]forged\r",
          // Mid-line, as the runner's legacy parser finds them.
          'browser-dependency-inputs: refused: "a ##[error]mid" and ##[warning]x',
          "x ::error::mid :: and :::: and ###[[ and #::#[",
          "\u2028::warning::forged\u001b[31m",
          "z".repeat(1000),
          ...Array.from({ length: 30 }, (_, i) => `line ${i}`),
        ].join("\n"),
      );
      const out = execFileSync(
        "bash",
        ["-c", (filter ?? "").replace('"$inputs/said"', '"$1"'), "filter", said],
        { encoding: "utf8" },
      );
      const lines = out.split("\n").filter((line) => line !== "");
      expect(lines).toHaveLength(20);
      for (const line of lines) {
        expect(line).toMatch(/^dependency inputs\| [\x20-\x7e]*$/);
        expect(line.length).toBeLessThanOrEqual(319);
      }
      // Command-safe: no marker anywhere in a line, not only at its start.
      expect(out).not.toContain("::");
      expect(out).not.toContain("##[");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("releases the run's folders and their image on exit, after a success or a failure, keeping the exit status", () => {
    const body = (name: string) => {
      const found = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}\\n`, "m").exec(script)?.[0];
      expect(found, name).toBeDefined();
      return found ?? "";
    };
    expect(script).toContain("  trap cleanup EXIT\n");
    expect(body("cleanup")).toContain("  run_off >/dev/null 2>&1 || true\n");
    const dir = mkdtempSync(join(tmpdir(), "weft-teardown-"));
    try {
      // The commands run_off and cleanup call, stubbed: sudo logs what it is
      // asked and fails umount when told to; the run counts as mounted.
      const stubs = [
        'sudo() { echo "$*" >>"$TRACE"; case "$1" in umount) [ "$UMOUNT_FAILS" != yes ] ;; rm) shift; command rm "$@" ;; *) return 0 ;; esac; }',
        "mountpoint() { return 0; }",
        'net_off() { echo net_off >>"$TRACE"; }',
      ].join("\n");
      const run = (status: number, umountFails: boolean) => {
        const root = mkdtempSync(join(dir, "case-"));
        const trace = join(root, "trace");
        writeFileSync(join(root, "run.img"), "image");
        const result = spawnSync(
          "bash",
          [
            "-c",
            `set -euo pipefail\n${stubs}\n${body("run_off")}${body("cleanup")}` +
              `RUN="$1/run"; RUN_IMAGE="$1/run.img"; SANDBOX_USER=s; PROBE_USER=p; LISTENER_PID=; EMPTY=\n` +
              `mkdir -p "$RUN/logs"\ntrap cleanup EXIT\nexit "$2"`,
            "teardown",
            root,
            String(status),
          ],
          {
            encoding: "utf8",
            env: { ...process.env, TRACE: trace, UMOUNT_FAILS: umountFails ? "yes" : "no" },
          },
        );
        return { result, root, trace: readFileSync(trace, "utf8") };
      };
      for (const [status, umountFails] of [
        [0, false],
        [1, false],
        [0, true],
        [3, true],
      ] as const) {
        const { result, root, trace } = run(status, umountFails);
        const label = `exit ${status}, umount ${umountFails ? "fails" : "works"}`;
        expect(result.status, label).toBe(status);
        expect(trace, label).toContain(`umount ${root}/run\n`);
        if (umountFails) expect(trace, label).toContain(`umount -l ${root}/run\n`);
        expect(trace, label).toContain("pkill -KILL -u s\n");
        expect(trace, label).toContain("pkill -KILL -u p\n");
        expect(trace.indexOf("pkill -KILL -u p"), label).toBeLessThan(trace.indexOf("umount"));
        expect(spawnSync("ls", [join(root, "run"), join(root, "run.img")]).status, label).not.toBe(
          0,
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails the run when a log's drain fails, the app's included, whose own status is not read", () => {
    expect(script).toContain('      record "drain=failed:$log"\n      return 70\n');
    expect(script).toContain('  drain="$(state drain)"\n');
    // The app's drain is waited for before the namespace ends.
    expect(script).toMatch(
      /pkill -KILL -u "\$SANDBOX_USER" 2>\/dev\/null \|\| true\n\s*wait \|\| true\n\s*exit 0\n/,
    );
  });
});

/**
 * Whether a step's `if:` lets it run, by GitHub's rules, for the few functions
 * the browser jobs use: terms joined by &&, each !cancelled(), always(),
 * success(), failure(), steps.<id>.outcome == '<outcome>' or
 * steps.<id>.outputs.<name> == '<value>'.
 */
function runs(
  condition: unknown,
  state: {
    cancelled: boolean;
    failed: boolean;
    outcomes: Record<string, string>;
    outputs?: Record<string, string>;
  },
): boolean {
  const text = String(condition ?? "success()")
    .replace(/^\$\{\{\s*/, "")
    .replace(/\s*\}\}$/, "");
  return text.split("&&").every((raw) => {
    const term = raw.trim();
    if (term === "!cancelled()") return !state.cancelled;
    if (term === "always()") return true;
    if (term === "success()") return !state.cancelled && !state.failed;
    if (term === "failure()") return state.failed;
    const step = /^steps\.([\w-]+)\.outcome == '(\w+)'$/.exec(term);
    if (step) return state.outcomes[step[1] ?? ""] === step[2];
    const output = /^steps\.([\w-]+)\.outputs\.([\w-]+) == '(\w+)'$/.exec(term);
    if (output) return state.outputs?.[`${output[1]}.${output[2]}`] === output[3];
    throw new Error(`a condition this check does not read: ${term}`);
  });
}

describe("browser report upload", () => {
  const job = REPOSITORY.workflow.jobs["browser-public"];
  const steps = job?.steps ?? [];
  const scanStep = steps.find((step) => step.id === "scan");
  const uploadStep = steps.find(isUpload);
  const verdictStep = steps.find((step) => publicKind(step) === "verdict");

  /** Runs the real scanner on an artefact folder and returns the scan step's outcome. */
  function scanOutcome(
    files: Record<string, string> | undefined,
    env: Record<string, string> = { WEFT_AUTH_SECRET: "sentinel-secret-of-the-job" },
  ): string {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "weft-upload-gate-")));
    try {
      const folder = join(root, "browser");
      if (files !== undefined) {
        execFileSync("mkdir", ["-p", folder]);
        for (const [name, content] of Object.entries(files))
          writeFileSync(join(folder, name), content);
      }
      const result = spawnSync(process.execPath, [join(ROOT, SCANNER), folder], {
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "", ...env },
      });
      return result.status === 0 ? "success" : "failure";
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  const state = (exported: string | undefined, scan?: string, cancelled = false) => ({
    cancelled,
    failed: true,
    outcomes: scan === undefined ? {} : { scan },
    outputs: exported === undefined ? {} : { "sandbox.export": exported },
  });

  it("is kept after failed tests when the scan is clean, and never after a finding, a scan error or a skipped scan", () => {
    const uploads = (outcome: string, cancelled = false) =>
      runs(uploadStep?.if, state("ok", outcome, cancelled));
    // The tests failed; the scan still runs, since the report was copied out.
    expect(runs(scanStep?.if, state("ok"))).toBe(true);

    expect(uploads(scanOutcome({ "report.json": '{"errors":["expected 1 to be 2"]}' }))).toBe(true);
    expect(uploads(scanOutcome({ "report.json": '{"stdout":"sentinel-secret-of-the-job"}' }))).toBe(
      false,
    );
    // Nothing to scan.
    expect(uploads(scanOutcome(undefined))).toBe(false);
    expect(uploads("skipped")).toBe(false);
    expect(uploads("success", true)).toBe(false);
  });

  it("is never kept, nor scanned, when the trusted collector did not copy the report out", () => {
    for (const exported of ["failed", undefined]) {
      expect(runs(scanStep?.if, state(exported)), String(exported)).toBe(false);
      expect(runs(uploadStep?.if, state(exported, "success")), String(exported)).toBe(false);
    }
  });

  it("fails the job unless the trusted probe's verdict is passed, whatever the steps before it did", () => {
    expect(runs(verdictStep?.if, state(undefined))).toBe(true);
    const status = (verdict: string) =>
      spawnSync(
        "bash",
        ["--noprofile", "--norc", "-eo", "pipefail", "-c", verdictStep?.run ?? "exit 0"],
        {
          encoding: "utf8",
          env: { PATH: process.env.PATH ?? "", VERDICT: verdict },
        },
      ).status;
    expect(status("passed")).toBe(0);
    for (const verdict of ["failed", "", "PASSED", "passed ", "passed\n"]) {
      expect(status(verdict), JSON.stringify(verdict)).not.toBe(0);
    }
  });
});

/** What would let the required database checks pass without the whole suite. */
function databaseCiProblems({ workflow, packages }: Repository): string[] {
  const problems: string[] = [];
  const expected = (what: string, found: unknown, wanted: unknown) => {
    if (!isDeepStrictEqual(found, wanted)) problems.push(what);
  };
  const running = Object.entries(workflow.jobs).filter(([, job]) =>
    (job.steps ?? []).some((step) => step.run?.includes("test:db")),
  );
  expected(
    "one job runs the suite",
    running.map(([id]) => id),
    ["postgres-half"],
  );
  const half: Job = workflow.jobs["postgres-half"] ?? {};
  expected("halves: matrix", half.strategy?.matrix, { postgres: ["19", "18"], half: ["1", "2"] });
  expected("halves: env", half.env?.WEFT_TEST_HALF, expression("matrix.half"));
  expected(
    "halves: image",
    half.services?.postgres?.image,
    `postgres:${expression("matrix.postgres")}`,
  );
  // The last step says that the half passed, and the suite is the step before it.
  expected("halves: last steps", half.steps?.slice(-2), [
    { name: "Database tests", run: "pnpm test:db" },
    {
      name: "Say that this half passed",
      id: "passed",
      run: 'echo "half_${PG_MAJOR}_${WEFT_TEST_HALF}=PostgreSQL $PG_MAJOR, half $WEFT_TEST_HALF" >> "$GITHUB_OUTPUT"',
    },
  ]);
  expected("halves: major", half.env?.PG_MAJOR, expression("matrix.postgres"));
  expected(
    "halves: outputs",
    half.outputs,
    Object.fromEntries(
      ["half_19_1", "half_19_2", "half_18_1", "half_18_2"].map((name) => [
        name,
        expression(`steps.passed.outputs.${name}`),
      ]),
    ),
  );
  for (const key of ["if", "continue-on-error", "needs", "defaults"] as const) {
    expected(`halves: ${key}`, half[key], undefined);
  }
  // The required checks, whole: they run whatever the halves did.
  expected("checks", workflow.jobs.postgres, {
    name: `PostgreSQL ${expression("matrix.postgres")}`,
    needs: "postgres-half",
    if: expression("always()"),
    "runs-on": "ubuntu-latest",
    "timeout-minutes": 5,
    strategy: { "fail-fast": false, matrix: { postgres: ["19", "18"] } },
    steps: [
      {
        name: "Require both halves of the database tests",
        env: {
          PG_MAJOR: expression("matrix.postgres"),
          HALF_1: expression("needs.postgres-half.outputs[format('half_{0}_1', matrix.postgres)]"),
          HALF_2: expression("needs.postgres-half.outputs[format('half_{0}_2', matrix.postgres)]"),
        },
        run: 'test "$HALF_1" = "PostgreSQL $PG_MAJOR, half 1"\ntest "$HALF_2" = "PostgreSQL $PG_MAJOR, half 2"\n',
      },
    ],
  });
  expected(
    "root script",
    packages["."]?.scripts?.["test:db"],
    "pnpm -r --no-bail --no-sort --workspace-concurrency=1 --fail-if-no-match test:db",
  );
  return problems;
}

describe("the database tests in CI", () => {
  const job = (r: Repository, id: string): Job => {
    const found = r.workflow.jobs[id];
    if (found === undefined) throw new Error(`the workflow has no ${id} job`);
    return found;
  };

  it("run whole, in two halves for each major, behind the two required checks", () => {
    expect(databaseCiProblems(REPOSITORY)).toEqual([]);
  });

  it("guard fails when a half is dropped, excused or no longer needed", () => {
    const changes: Record<string, [string, (r: Repository) => void]> = {
      "one half only": [
        "halves: matrix",
        (r) => {
          job(r, "postgres-half").strategy = { matrix: { postgres: ["19", "18"], half: ["1"] } };
        },
      ],
      "the same half twice": [
        "halves: env",
        (r) => {
          job(r, "postgres-half").env = {
            ...job(r, "postgres-half").env,
            WEFT_TEST_HALF: "1",
          };
        },
      ],
      "an excused half": [
        "halves: continue-on-error",
        (r) => {
          job(r, "postgres-half")["continue-on-error"] = true;
        },
      ],
      "an excused suite": [
        "halves: last steps",
        (r) => {
          const step = stepOf(
            job(r, "postgres-half"),
            (s) => s.run === "pnpm test:db",
            "database tests",
          );
          step["continue-on-error"] = true;
        },
      ],
      "a half that says it passed whatever happened": [
        "halves: last steps",
        (r) => {
          const step = stepOf(job(r, "postgres-half"), (s) => s.id === "passed", "passed");
          step.if = expression("always()");
        },
      ],
      "a half that says it passed before its tests": [
        "halves: last steps",
        (r) => {
          job(r, "postgres-half").steps?.reverse();
        },
      ],
      "an output that is always there": [
        "halves: outputs",
        (r) => {
          job(r, "postgres-half").outputs = { half_19_1: "PostgreSQL 19, half 1" };
        },
      ],
      "checks that read the result of all the halves together": [
        "checks",
        (r) => {
          const step = stepOf(job(r, "postgres"), () => true, "check");
          step.env = { HALVES: expression("needs.postgres-half.result") };
          step.run = 'test "$HALVES" = success';
        },
      ],
      "checks that are skipped when a half fails": [
        "checks",
        (r) => {
          delete job(r, "postgres").if;
        },
      ],
      "checks that need no half": [
        "checks",
        (r) => {
          delete job(r, "postgres").needs;
        },
      ],
      "a check renamed": [
        "checks",
        (r) => {
          job(r, "postgres").name = "Database";
        },
      ],
    };
    for (const [label, [problem, change]] of Object.entries(changes)) {
      const copy = structuredClone(REPOSITORY);
      change(copy);
      expect(databaseCiProblems(copy), label).toEqual([problem]);
    }
  });

  it("each required check passes only with what both halves of its major wrote", () => {
    const folder = mkdtempSync(join(tmpdir(), "weft-halves-"));
    const bash = (run: string | undefined, env: Record<string, string>) =>
      spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", run ?? "exit 0"], {
        env: { PATH: process.env.PATH ?? "", ...env },
      }).status;
    try {
      // The outputs of the halves that passed, as their own last step writes them.
      const outputs = (halves: readonly (readonly [string, string])[]) => {
        const file = join(folder, "output");
        writeFileSync(file, "");
        const say = job(REPOSITORY, "postgres-half").steps?.at(-1)?.run;
        for (const [PG_MAJOR, WEFT_TEST_HALF] of halves)
          expect(bash(say, { PG_MAJOR, WEFT_TEST_HALF, GITHUB_OUTPUT: file })).toBe(0);
        const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
        return Object.fromEntries(lines.map((line) => line.split("=") as [string, string]));
      };
      const passes = (PG_MAJOR: string, written: Record<string, string>) =>
        bash(job(REPOSITORY, "postgres").steps?.[0]?.run, {
          PG_MAJOR,
          HALF_1: written[`half_${PG_MAJOR}_1`] ?? "",
          HALF_2: written[`half_${PG_MAJOR}_2`] ?? "",
        }) === 0;
      const all = [
        ["19", "1"],
        ["19", "2"],
        ["18", "1"],
        ["18", "2"],
      ] as const;
      expect(["19", "18"].map((major) => passes(major, outputs(all)))).toEqual([true, true]);
      // One half that failed, was cancelled or never started writes nothing.
      for (const missing of all) {
        const written = outputs(all.filter((half) => half !== missing));
        for (const major of ["19", "18"])
          expect(passes(major, written), `${major} without ${missing}`).toBe(major !== missing[0]);
      }
      expect(passes("19", {})).toBe(false);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
