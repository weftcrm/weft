// SPDX-License-Identifier: AGPL-3.0-only
export const pagePaths = ["/sign-in", "/contacts"];
export const salesRounds = 9;
export const latencyFloorMs = 5;

// Pair measurements taken next to each other on one runner. Independent
// medians can compare intervals with very different background activity.
type Pair = { baseline: number; loaded: number };

function overBudget(reference: number, candidate: number) {
  return candidate - reference >= latencyFloorMs && candidate > reference * 1.2;
}

export function summarizeLatency(pairs: Pair[]) {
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
      over: overBudget(baseline, loaded),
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

// A faster loaded interval has no measurable load cost. A negative reference
// would make an ordinary return to zero look like a regression.
function cost(pair: Pair) {
  return Math.max(0, pair.loaded - pair.baseline);
}

function readPage(report: Record<string, Pair[]>, page: string) {
  const pairs = report[page];
  if (!Array.isArray(pairs) || pairs.length !== salesRounds)
    throw new Error(`Invalid pair count for ${page}`);
  const capacity = summarizeLatency(pairs);
  return { costs: pairs.map(cost), capacity };
}

// Compare the same round (and thus the same probe order) within each host.
// Keep capacity separate. Existing contention on main is actionable even
// when the candidate adds no new cost.
export function checkLatencyReports(reports: string[]) {
  if (reports.length !== 3) throw new Error("Expected three install reports");
  const results = reports.map(
    (report) =>
      JSON.parse(report) as {
        base: Record<string, Pair[]>;
        head: Record<string, Pair[]>;
      },
  );
  const slow = [];
  const total = salesRounds * results.length;
  for (const page of pagePaths) {
    const counts = results.map((result, index) => {
      const base = readPage(result.base, page);
      const head = readPage(result.head, page);
      const over = head.costs.filter((value, i) => overBudget(base.costs[i] ?? NaN, value)).length;
      console.log(
        page,
        "runner",
        index + 1,
        "median load cost ms (base, head)",
        median(base.costs).toFixed(2),
        median(head.costs).toFixed(2),
        "regressions",
        over,
        "capacity breaches (base, head)",
        base.capacity.over,
        head.capacity.over,
      );
      return { over, base: base.capacity.over, head: head.capacity.over };
    });
    for (const revision of ["base", "head"] as const) {
      const count = counts.reduce((sum, item) => sum + item[revision], 0);
      const prefix = count > total / 2 ? "::warning::" : "";
      console.log(
        `${prefix}${page} ${revision} capacity budget exceeded in ${count} of ${total} pairs`,
      );
    }
    const over = counts.reduce((sum, item) => sum + item.over, 0);
    console.log(
      page,
      over,
      "of",
      total,
      "load cost regressions across runners",
      counts.map((item) => item.over),
    );
    if (over > total / 2) slow.push(page);
  }
  if (slow.length) throw new Error(`Repeated page p95 regression on ${slow.join(", ")}`);
}
