// SPDX-License-Identifier: AGPL-3.0-only
import { pagePaths } from "./mcp-latency.ts";

// One deal and one quote per person per interval. Nine intervals stay
// within the sliding limit of ten writes per person per tool.
export const salesPeople = 12;
const groups = salesPeople * 2;
const groupSize = 10;
export type SalesWrite = (group: number) => Promise<boolean>;

// Give one legitimate request a chance at the same network budget as
// the burst. Waiting between bursts can miss every sliding-window opening.
export function salesPressure(write: SalesWrite) {
  let pending: (() => void) | undefined;
  return {
    burst() {
      pending?.();
      pending = undefined;
    },
    async during(group: number, signal: AbortSignal) {
      while (!signal.aborted) {
        const accepted = await new Promise<boolean>((resolve) => {
          const cancel = () => {
            pending = undefined;
            resolve(false);
          };
          signal.addEventListener("abort", cancel, { once: true });
          pending = () => {
            signal.removeEventListener("abort", cancel);
            resolve(write(group));
          };
        });
        // Only a 429 is retriable. Count writes completed during probes.
        if (accepted) return !signal.aborted;
      }
      return false;
    },
  };
}

// Both pages start together in every group, so the faster page is still
// being measured during writes late in the interval. Pool all 240 times
// for each p95. Never average percentiles of the smaller groups.
export async function measurePages(
  sample: (count: number) => Promise<number[][]>,
  pressure?: ReturnType<typeof salesPressure>,
) {
  const times = pagePaths.map(() => [] as number[]);
  const quarters = [0, 0, 0, 0];
  for (let group = 0; group < groups; group++) {
    const probes = new AbortController();
    const [batch, wrote] = await Promise.all([
      sample(groupSize).finally(() => probes.abort()),
      pressure?.during(group, probes.signal),
    ]);
    if (wrote) {
      const quarter = Math.floor((group * quarters.length) / groups);
      quarters[quarter] = (quarters[quarter] ?? 0) + 1;
    }
    for (const [i, values] of times.entries()) {
      const row = batch[i];
      if (!row || row.length !== groupSize || row.some((t) => !Number.isFinite(t) || t <= 0))
        throw new Error("Incomplete page measurements");
      values.push(...row);
    }
  }
  if (pressure) {
    const writes = quarters.reduce((a, b) => a + b, 0);
    console.log("Completed Sales writes", writes, "per quarter", quarters);
    // p95 is the thirteenth slowest request. Require at least that many
    // separate write opportunities, including several in every quarter.
    if (writes < 13 || quarters.some((n) => n < 2))
      throw new Error("Insufficient Sales writes during page probes");
  }
  return times.map(
    (row) => row.sort((a, b) => a - b)[Math.ceil(row.length * 0.95) - 1] ?? Infinity,
  );
}
