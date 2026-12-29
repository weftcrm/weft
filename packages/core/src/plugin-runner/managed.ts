// SPDX-License-Identifier: AGPL-3.0-only
import { lstat, readFile } from "node:fs/promises";
import { weftVersion } from "../version.ts";
import { RunnerError } from "./errors.ts";
import type { BarrierReport } from "./gate.ts";

export const MANAGED_DIRECTORY = "/var/lib/weft-managed-barrier";
const MAX_REPORT_LIFETIME_MS = 31 * 24 * 60 * 60 * 1000;

export interface ManagedMeasurement {
  readonly bootId: string;
  readonly measuredAt: string;
  readonly expiresAt: string;
}

// An incomplete opt-in must never send a process back to the local target files.
export function managedBarrierConfigured(): boolean {
  return (
    process.env.WEFT_PLUGIN_BARRIER_MODE !== undefined ||
    process.env.WEFT_PLUGIN_BARRIER_IMAGE !== undefined
  );
}

export async function requireManagedDirectory() {
  if (
    process.env.WEFT_PLUGIN_BARRIER_MODE !== "managed" ||
    !process.env.WEFT_VERSION ||
    !process.env.WEFT_PLUGIN_BARRIER_IMAGE
  )
    throw new RunnerError("barrier_report_mismatch");
  const directory = await lstat(MANAGED_DIRECTORY).catch(() => undefined);
  if (!directory?.isDirectory() || directory.uid !== 0 || (directory.mode & 0o022) !== 0)
    throw new RunnerError("barrier_report_tampered");
}

function timestamp(value: unknown): number {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value))
    throw new RunnerError("barrier_report_time");
  const time = Date.parse(value);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== value)
    throw new RunnerError("barrier_report_time");
  return time;
}

/** The kernel identifies this boot independently of the release, plugin and signed claims. */
export async function requireManagedMeasurement(report: BarrierReport): Promise<void> {
  const measurement = report.managed;
  if (
    !measurement ||
    Object.keys(measurement).length !== 3 ||
    !["bootId", "measuredAt", "expiresAt"].every((key) => Object.hasOwn(measurement, key))
  )
    throw new RunnerError("barrier_report_tampered");
  const boot = await readFile("/proc/sys/kernel/random/boot_id", "utf8").catch(() => "");
  if (
    report.commit !== weftVersion() ||
    report.image !== process.env.WEFT_PLUGIN_BARRIER_IMAGE ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\n$/.test(boot) ||
    measurement.bootId !== boot.slice(0, -1)
  )
    throw new RunnerError("barrier_report_mismatch");
  const measured = timestamp(measurement.measuredAt);
  const expires = timestamp(measurement.expiresAt);
  const now = Date.now();
  if (!(measured <= now && now < expires) || expires - measured > MAX_REPORT_LIFETIME_MS)
    throw new RunnerError("barrier_report_time");
}
