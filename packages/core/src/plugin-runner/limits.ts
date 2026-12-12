// SPDX-License-Identifier: AGPL-3.0-only
import { RunnerError } from "./errors.ts";

export const DEFAULT_LIMITS = Object.freeze({
  memoryMiB: 128,
  tasks: 64,
  cpuPercent: 100,
  cpuSoftSeconds: 2,
  cpuHardSeconds: 3,
  tmpMiB: 16,
  totalMemoryMiB: 256,
  totalTasks: 128,
  totalCpuPercent: 200,
});
export type Limits = Readonly<Record<keyof typeof DEFAULT_LIMITS, number>>;

export function limitsFor(config: Partial<Limits> = {}): Limits {
  if (
    !config ||
    typeof config !== "object" ||
    Object.keys(config).some((key) => !Object.hasOwn(DEFAULT_LIMITS, key))
  ) {
    throw new RunnerError("invalid_limits");
  }
  const limits = { ...DEFAULT_LIMITS, ...config };
  for (const [key, maximum] of Object.entries(DEFAULT_LIMITS)) {
    const value = limits[key as keyof Limits];
    if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
      throw new RunnerError("invalid_limits");
    }
  }
  if (
    limits.cpuSoftSeconds >= limits.cpuHardSeconds ||
    limits.memoryMiB > limits.totalMemoryMiB ||
    limits.tasks > limits.totalTasks ||
    limits.cpuPercent > limits.totalCpuPercent
  )
    throw new RunnerError("invalid_limits");
  return limits;
}
