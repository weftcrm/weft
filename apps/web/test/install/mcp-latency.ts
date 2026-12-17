// SPDX-License-Identifier: AGPL-3.0-only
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
    return { ms, percent: (100 * ms) / baseline, over: ms >= 5 && loaded > baseline * 1.2 };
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
