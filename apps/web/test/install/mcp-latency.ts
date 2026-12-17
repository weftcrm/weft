// SPDX-License-Identifier: AGPL-3.0-only
export const pagePaths = ["/sign-in", "/contacts"];
export const salesRounds = 9;
export const latencyFloorMs = 5;

// Pair measurements taken next to each other on one runner. Independent
// medians can compare intervals with very different background activity.
export function summarizeLatency(pairs: { baseline: number; loaded: number }[]) {
  if (!pairs.length || pairs.length % 2 !== 1) throw new Error("Expected an odd number of pairs");
  // A few milliseconds of jitter can dominate the ratio on a fast page.
  // Count a pair only when that same observation crosses both limits.
  const changes = pairs.map(({ baseline, loaded }) => {
    if (!Number.isFinite(baseline) || !Number.isFinite(loaded) || baseline <= 0 || loaded <= 0)
      throw new Error("Invalid page p95");
    const ms = loaded - baseline;
    return {
      ms,
      percent: (100 * ms) / baseline,
      over: ms >= latencyFloorMs && loaded > baseline * 1.2,
    };
  });
  const over = changes.filter((change) => change.over).length;
  return {
    ms: median(changes.map((change) => change.ms)),
    percent: median(changes.map((change) => change.percent)),
    over,
    failed: over > pairs.length / 2,
  };
}

export function median(values: number[]) {
  return values.sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? Infinity;
}

// Give each pair equal weight. A runner with five slow pairs contributes
// five observations, even if the remaining four all stayed within budget.
export function checkLatencyReports(reports: string[]) {
  if (reports.length !== 3) throw new Error("Expected three install reports");
  const results = reports.map((report) => JSON.parse(report) as Record<string, number>);
  const slow = [];
  for (const page of pagePaths) {
    const counts = results.map((result) => {
      const count = result[page];
      if (count === undefined || !Number.isInteger(count) || count < 0 || count > salesRounds)
        throw new Error(`Invalid pair count for ${page}`);
      return count;
    });
    const over = counts.reduce((sum, count) => sum + count, 0);
    const total = salesRounds * counts.length;
    console.log(page, over, "of", total, "pairs over both limits across runners", counts);
    if (over > total / 2) slow.push(page);
  }
  if (slow.length) throw new Error(`Repeated page p95 regression on ${slow.join(", ")}`);
}
