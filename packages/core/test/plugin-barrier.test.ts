// SPDX-License-Identifier: AGPL-3.0-only
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  type BarrierReport,
  MAX_REPORT_BYTES,
  openReport,
  reportSummary,
  requireTargetBarrier,
  runnerFingerprint,
  sealReport,
  TARGET_REPORT,
  TARGET_SUMMARY,
  targetBarrierStatus,
} from "../src/plugin-runner/gate.ts";
import {
  TARGET_BASE,
  TARGET_DEADLINES,
  TARGET_LIMITS,
} from "../src/plugin-runner/target-profile.ts";

const runner = "packages/core/src/plugin-runner/broker.ts";
let root: string;
let report: BarrierReport;
let path: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "weft-target-report-"));
  path = join(root, TARGET_REPORT);
  for (const entry of [
    "deploy/test-server/plugin-barrier.sh",
    "packages/core/migrations/0035_plugin_context.sql",
    "packages/core/migrations/0036_plugin_runner.sql",
    "packages/core/migrations/0037_plugin_integrity.sql",
    "packages/core/src/plugin-context.ts",
    "packages/core/src/plugin-integrity/index.ts",
    "packages/core/src/plugins.ts",
    runner,
    "packages/core/test/barrier/run.ts",
    "packages/plugin-manifest/src/index.ts",
    "packages/plugin-sdk/src/index.ts",
    "pnpm-lock.yaml",
  ]) {
    await mkdir(dirname(join(root, entry)), { recursive: true });
    await writeFile(join(root, entry), "fixture\n");
  }
  await mkdir(dirname(path), { recursive: true });
  report = {
    schema: 1,
    environment: "target",
    commit: "a".repeat(40),
    fingerprint: await runnerFingerprint(root),
    host: {
      os: "Ubuntu 26.04 LTS",
      kernel: "7.0.0",
      arch: "x64",
      docker: "29.0.0",
      compose: "5.0.0",
      cgroup: "v2 systemd",
      controllers: "cpu memory pids",
      apparmor: "enabled",
      seccomp: "builtin",
      noNewPrivileges: "daemon default",
      yama: "1",
      unprivilegedUserns: "1",
      node: "24.0.0",
    },
    runtimeBase: TARGET_BASE,
    image: `sha256:${"b".repeat(64)}`,
    brokerUid: 61000,
    limits: TARGET_LIMITS,
    deadlines: TARGET_DEADLINES,
    status: "passed",
    failed_check: null,
    results: {
      wall_deadline: "wall_timeout",
      aggregate_memory: "oom_kill",
      aggregate_pids: "limit_hit",
      aggregate_cpu: "throttled",
      broker_network: "isolated",
      core_death: "lease_recovered_empty_cgroup",
      settings_deviations: "verified",
    },
  };
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it("opens the target gate with the measured image and limits", async () => {
  await writeFile(path, sealReport(report));
  await expect(requireTargetBarrier(root)).resolves.toMatchObject({
    image: report.image,
    limits: report.limits,
    brokerUid: 61000,
    deadlines: TARGET_DEADLINES,
  });
  await expect(targetBarrierStatus(root)).resolves.toBe("barrier_ready");
});

it("keeps coded plugins off with a missing target report", async () => {
  await expect(targetBarrierStatus(root)).resolves.toBe("barrier_report_missing");
});

it("keeps coded plugins off with a failing target report", async () => {
  await writeFile(
    path,
    sealReport({ ...report, status: "failed", failed_check: "network", limits: null }),
  );
  await expect(targetBarrierStatus(root)).resolves.toBe("barrier_report_failed");
});

it("keeps coded plugins off after a runner source change", async () => {
  await writeFile(path, sealReport(report));
  await writeFile(join(root, runner), "changed runner\n");
  await expect(targetBarrierStatus(root)).resolves.toBe("barrier_report_stale");
});

it("detects a hand-edited target report", async () => {
  await writeFile(path, sealReport(report).replace("wall_timeout", "stopped"));
  await expect(targetBarrierStatus(root)).resolves.toBe("barrier_report_tampered");
});

it("refuses a passing CI report and unmeasured target settings", async () => {
  await writeFile(path, sealReport({ ...report, environment: "ci" }));
  await expect(targetBarrierStatus(root)).resolves.toBe("barrier_report_mismatch");
  await writeFile(path, sealReport({ ...report, deadlines: { ...TARGET_DEADLINES, callMs: 999 } }));
  await expect(targetBarrierStatus(root)).resolves.toBe("barrier_report_mismatch");
  await writeFile(path, sealReport({ ...report, limits: { ...TARGET_LIMITS, tasks: 63 } }));
  await expect(targetBarrierStatus(root)).resolves.toBe("barrier_report_mismatch");
  await writeFile(path, sealReport({ ...report, runtimeBase: `sha256:${"0".repeat(64)}` }));
  await expect(targetBarrierStatus(root)).resolves.toBe("barrier_report_mismatch");
});

it("accepts a 65536 byte report and refuses byte 65537", async () => {
  const results: Record<string, string> = { ...report.results, padding: "" };
  const sized = { ...report, results };
  for (let index = 0; ; index++) {
    const gap = MAX_REPORT_BYTES - Buffer.byteLength(sealReport(sized));
    if (gap <= 120) {
      results.padding = "a".repeat(gap);
      break;
    }
    results[`fixture_${index}`] = "a".repeat(Math.min(gap - 23, 100));
  }
  const bytes = Buffer.from(sealReport(sized));
  expect(bytes.byteLength).toBe(MAX_REPORT_BYTES);
  expect(openReport(bytes)).toEqual(sized);
  await writeFile(path, Buffer.concat([bytes, Buffer.from(" ")]));
  await expect(targetBarrierStatus(root)).resolves.toBe("barrier_report_tampered");
});

it("verifies the reported tree and refuses a measured commit outside its history", async () => {
  const exec = promisify(execFile);
  const git = async (...args: string[]) => (await exec("git", args, { cwd: root })).stdout.trim();
  const check = () =>
    exec(
      process.execPath,
      [fileURLToPath(new URL("./barrier/verify-report.ts", import.meta.url))],
      { cwd: root },
    );
  const publish = async (evidence: BarrierReport) => {
    await writeFile(path, sealReport(evidence));
    await writeFile(join(root, TARGET_SUMMARY), reportSummary(evidence));
    await git("add", TARGET_REPORT, TARGET_SUMMARY);
    await git("commit", "-m", "docs: add fixture evidence");
  };
  await git("init", "--quiet");
  await git("config", "user.name", "Weft fixture");
  await git("config", "user.email", "fixture@example.test");
  await git("config", "commit.gpgsign", "false");
  await git("config", "core.hooksPath", "/dev/null");
  await git("add", ".");
  await git("commit", "-m", "test: create measured fixture");
  const measured = await git("rev-parse", "HEAD");
  await publish({ ...report, commit: measured });
  await expect(check()).resolves.toMatchObject({ stdout: "" });

  const tree = await git("rev-parse", `${measured}^{tree}`);
  const unrelated = await git("commit-tree", tree, "-m", "test: create unrelated measured fixture");
  await publish({ ...report, commit: unrelated });
  await expect(check()).rejects.toMatchObject({ code: 1 });
});
