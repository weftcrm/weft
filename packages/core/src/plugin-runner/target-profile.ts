// SPDX-License-Identifier: AGPL-3.0-only
import type { Limits } from "./limits.ts";

export const CALL_TIMEOUT_MS = 1_000;
// Allow one bounded HTTPS exchange plus the normal host RPC budget.
export const CONNECTOR_CALL_MS = 5_000 + CALL_TIMEOUT_MS;
export const WORK_TIMEOUT_MS = 12_000;

export const TARGET_BASE =
  "node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8";

// Requested ceilings for the target measurement. Production reads back the
// measured ceilings from the approved report, including the fixed deadlines.
export const TARGET_LIMITS = {
  memoryMiB: 128,
  tasks: 64,
  cpuPercent: 100,
  cpuSoftSeconds: 2,
  cpuHardSeconds: 3,
  tmpMiB: 16,
  totalMemoryMiB: 256,
  totalTasks: 128,
  totalCpuPercent: 200,
} satisfies Limits;

export const LAUNCHER_RUN_MS = 16_000;
export const LAUNCHER_TIMEOUT_MS = 20_000;
export const TARGET_DEADLINES = {
  callMs: CALL_TIMEOUT_MS,
  workMs: WORK_TIMEOUT_MS,
  launcherRunMs: LAUNCHER_RUN_MS,
  launcherChannelMs: LAUNCHER_TIMEOUT_MS,
};

export function validBrokerUid(uid: number): boolean {
  return Number.isSafeInteger(uid) && uid >= 1000 && uid <= 65528;
}
