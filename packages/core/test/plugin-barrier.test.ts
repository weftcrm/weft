// SPDX-License-Identifier: AGPL-3.0-only
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  type BarrierReport,
  MAX_REPORT_BYTES,
  openReport,
  requireTargetBarrier,
  runnerFingerprint,
  sealReport,
  TARGET_REPORT,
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
