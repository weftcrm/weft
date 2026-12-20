// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it, vi } from "vitest";
import { checkLatencyReports, summarizeLatency } from "./mcp-latency.ts";

const pair = (baseline: number, loaded: number) => ({ baseline, loaded });

it("keeps the 20% threshold and reports small absolute changes on fast pages", () => {
  expect(summarizeLatency([pair(10, 14)])).toEqual({ ms: 4, percent: 40, over: 0, failed: false });
  expect(summarizeLatency([pair(10, 15)]).failed).toBe(true);
  expect(summarizeLatency([pair(80, 96)]).failed).toBe(false);
  expect(summarizeLatency([pair(80, 96.01)]).failed).toBe(true);
});

it("compares nearby intervals even when idle and loaded p95 rank differently", () => {
  // The two marginal medians are both 100 ms. Two of three pairs slowed down.
  expect(summarizeLatency([pair(80, 100), pair(100, 125), pair(150, 90)])).toEqual({
    ms: 20,
    percent: 25,
    over: 2,
    failed: true,
  });
  // Conversely, comparing 12 with 18 would flag a slowdown the pairs do not support.
  expect(summarizeLatency([pair(10, 18), pair(12, 13), pair(20, 21)]).failed).toBe(false);
});

it("requires both limits on the same pair and rejects sustained slowdowns", () => {
  const noisy = [pair(10, 14), pair(15, 19), pair(90, 99), pair(70, 80)];
  const slow = Array.from({ length: 5 }, () => pair(80, 100));
  expect(summarizeLatency([...noisy, ...slow])).toMatchObject({ over: 5, failed: true });
  expect(summarizeLatency([...noisy, pair(11, 12), ...slow.slice(1)])).toMatchObject({
    over: 4,
    failed: false,
  });
});

it("fails closed on missing or invalid p95 measurements", () => {
  for (const measurements of [
    [],
    [pair(1, 1), pair(1, 1)],
    [pair(0, 20)],
    [pair(10, NaN)],
    [pair(Infinity, 10)],
  ])
    expect(() => summarizeLatency(measurements)).toThrow();
});

function report(signIn: number, contacts: number, reference = 25, candidate = 31) {
  function series(over: number) {
    return Array.from({ length: 9 }, (_, i) => pair(80, 80 + (i < over ? candidate : reference)));
  }
  return JSON.stringify({
    base: { "/sign-in": series(0), "/contacts": series(0) },
    head: { "/sign-in": series(signIn), "/contacts": series(contacts) },
  });
}

it("warns about capacity on both revisions without failing an identical build", () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    checkLatencyReports(Array(3).fill(report(0, 0)));
    for (const revision of ["base", "head"])
      expect(log).toHaveBeenCalledWith(
        `::warning::/contacts ${revision} capacity budget exceeded in 27 of 27 pairs`,
      );
  } finally {
    log.mockRestore();
  }
});

it("requires both limits on the added cost, including at a zero reference", () => {
  for (const [base, head] of [
    [25, 30],
    [10, 14],
    [-10, 4],
  ] as const)
    expect(() => checkLatencyReports(Array(3).fill(report(9, 9, base, head)))).not.toThrow();
  for (const base of [0, 10])
    expect(() => checkLatencyReports(Array(3).fill(report(9, 0, base, base + 5)))).toThrow(
      "/sign-in",
    );
});

it("matches round and runner before pooling 27 comparisons, failing at 14", () => {
  expect(() => checkLatencyReports([report(8, 0), report(5, 6), report(0, 7)])).not.toThrow();
  expect(() => checkLatencyReports([report(9, 0), report(4, 0), report(1, 0)])).toThrow("/sign-in");
  expect(() => checkLatencyReports([report(0, 5), report(0, 5), report(0, 4)])).toThrow(
    "/contacts",
  );
  const mixed = JSON.parse(report(0, 0));
  mixed.base["/contacts"] = Array.from({ length: 9 }, (_, i) => pair(50, 50 + 10 * i));
  mixed.head["/contacts"] = Array.from({ length: 9 }, (_, i) => pair(80, 80 + 10 * ((i + 3) % 9)));
  expect(() => checkLatencyReports(Array(3).fill(JSON.stringify(mixed)))).toThrow("/contacts");
});

it("never substitutes a passing measurement for an incomplete install", () => {
  const valid = [report(0, 0), report(0, 0)];
  expect(() => checkLatencyReports(valid)).toThrow();
  for (const revision of ["base", "head"]) {
    for (const invalid of [
      undefined,
      0,
      [],
      Array(8).fill(pair(1, 2)),
      Array(9).fill(pair(0, 2)),
    ]) {
      const bad = JSON.parse(report(0, 0));
      bad[revision]["/contacts"] = invalid;
      expect(() => checkLatencyReports([...valid, JSON.stringify(bad)])).toThrow();
    }
  }
});
