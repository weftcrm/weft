// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  readReportFile,
  reportSummary,
  runnerFingerprint,
  TARGET_REPORT,
  TARGET_SUMMARY,
} from "../../src/plugin-runner/gate.ts";

import { readReportKeys, TARGET_KEY } from "../../src/plugin-runner/report-key.ts";

const exec = promisify(execFile);
const git = async (...args: string[]) => (await exec("git", args)).stdout.trim();
const ci = process.argv[2] === "--ci";
async function optional(path: string) {
  try {
    return await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
const reportPath = ci ? "packages/core/.test-results/native-barrier/target.json" : TARGET_REPORT;
const summaryPath = ci ? "packages/core/.test-results/native-barrier/target.md" : TARGET_SUMMARY;
const [verified, summary] = await Promise.all([
  readReportFile(
    reportPath,
    ci ? "packages/core/.test-results/native-barrier/target-key.json" : TARGET_KEY,
  ).catch((error: { code?: string }) => {
    if (error.code !== "barrier_report_missing") throw error;
    return undefined;
  }),
  optional(summaryPath),
]);
if (!verified) {
  const keyExists = await lstat(TARGET_KEY).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  );
  if (keyExists) await readReportKeys(TARGET_KEY);
  assert.ok(!ci && summary === undefined, "barrier report pair is incomplete");
} else {
  const { report } = verified;
  assert.equal(summary?.toString("utf8"), reportSummary(report));
  if (ci) {
    assert.equal(report.environment, "ci");
    assert.equal(report.status, process.argv[3] === "failed" ? "failed" : "passed");
    assert.equal(report.commit, await git("rev-parse", "HEAD"));
    assert.equal(report.fingerprint, await runnerFingerprint(process.cwd()));
  } else {
    assert.equal(report.environment, "target");
    const introduction = await git("log", "-1", "--format=%H", "--", TARGET_REPORT);
    assert.match(introduction, /^[a-f0-9]{40}$/);
    assert.notEqual(introduction, report.commit);
    await git("merge-base", "--is-ancestor", report.commit, introduction);
    // Verify the measured tree even when later runner changes make it stale.
    const directory = await mkdtemp(`${tmpdir()}/weft-tested-barrier-`);
    try {
      const archive = spawn("git", ["archive", report.commit], {
        stdio: ["ignore", "pipe", "ignore"],
      });
      const unpack = spawn("tar", ["-x", "-C", directory], { stdio: ["pipe", "ignore", "ignore"] });
      const exit = (child: typeof archive | typeof unpack) =>
        new Promise<number | null>((resolve, reject) => {
          child.once("error", reject);
          child.once("exit", resolve);
        });
      archive.stdout.pipe(unpack.stdin);
      assert.deepEqual(await Promise.all([exit(archive), exit(unpack)]), [0, 0]);
      assert.equal(report.fingerprint, await runnerFingerprint(directory));
      const historical = await readReportFile(reportPath, join(directory, TARGET_KEY));
      assert.equal(historical.retired, false, "the key was not active at the measured revision");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}
