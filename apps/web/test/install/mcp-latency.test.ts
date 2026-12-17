// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from "vitest";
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

function report(signIn: number, contacts: number) {
  return JSON.stringify({ "/sign-in": signIn, "/contacts": contacts });
}

it("pools the 27 pairs per page and fails at 14 even with only one warning", () => {
  // Both pages have 13 pairs over budget, including two hosts with five or more.
  expect(() => checkLatencyReports([report(8, 0), report(5, 6), report(0, 7)])).not.toThrow();
  expect(() => checkLatencyReports([report(9, 0), report(4, 0), report(1, 0)])).toThrow("/sign-in");
  expect(() => checkLatencyReports([report(0, 5), report(0, 5), report(0, 4)])).toThrow(
    "/contacts",
  );
});

it("never substitutes a passing measurement for an incomplete install", () => {
  const valid = [report(0, 0), report(0, 0)];
  expect(() => checkLatencyReports(valid)).toThrow();
  for (const invalid of ["", "{}", '{"/contacts":0}', report(-1, 0), report(1.5, 0), report(0, 10)])
    expect(() => checkLatencyReports([...valid, invalid])).toThrow();
});
