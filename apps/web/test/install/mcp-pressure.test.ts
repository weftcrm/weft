// SPDX-License-Identifier: AGPL-3.0-only
import { setImmediate } from "node:timers/promises";
import { expect, it } from "vitest";
import { checkLatencyReports, salesRounds } from "./mcp-latency.ts";
import { measureLoadPairs, measurePages, salesPressure } from "./mcp-pressure.ts";

it("retries a refusal and spreads completed writes across both page samples", async () => {
  const writes: number[] = [];
  let attempts = 0;
  let stalled = false;
  const pressure = salesPressure(async (group) => {
    if (++attempts % 2 === 1) return false;
    writes.push(group);
    stalled = true;
    return true;
  });
  const result = await measurePages(async (count) => {
    stalled = false;
    for (let i = 0; i < 3; i++) {
      await setImmediate();
      pressure.burst();
    }
    await setImmediate();
    // A single affected probe per group can now move the interval p95.
    return [10, 80].map((ms) => [stalled ? ms + 30 : ms, ...Array(count - 1).fill(ms)]);
  }, pressure);
  expect(writes).toEqual(Array.from({ length: 24 }, (_, i) => i));
  expect(attempts).toBe(48);
  expect(result).toEqual([40, 110]);
});

it("rejects too few writes or a missing quarter even when other groups succeed", async () => {
  for (const admit of [(group: number) => group % 2 === 0, (group: number) => group >= 6]) {
    const pressure = salesPressure(async (group) => admit(group));
    await expect(
      measurePages(async (count) => {
        await setImmediate();
        pressure.burst();
        await setImmediate();
        return [Array(count).fill(10), Array(count).fill(80)];
      }, pressure),
    ).rejects.toThrow("Insufficient Sales writes");
  }
});

it("drops a queued attempt when probes end and excludes late completions", async () => {
  let attempts = 0;
  const pressure = salesPressure(async () => {
    attempts++;
    await setImmediate();
    return true;
  });
  const probes = new AbortController();
  const first = pressure.during(0, probes.signal);
  probes.abort();
  pressure.burst();
  expect(await first).toBe(false);
  expect(attempts).toBe(0);
  const next = new AbortController();
  const late = pressure.during(1, next.signal);
  pressure.burst();
  next.abort();
  expect(await late).toBe(false);
  expect(attempts).toBe(1);
});

it("rejects an incomplete page sample and propagates a failed write", async () => {
  await expect(measurePages(async () => [[]])).rejects.toThrow("Incomplete page");
  const pressure = salesPressure(async () => {
    throw new Error("Write failed");
  });
  await expect(
    measurePages(async () => {
      await setImmediate();
      pressure.burst();
      return [];
    }, pressure),
  ).rejects.toThrow("Write failed");
});

it("cancels drift in both directions but blocks a slowdown in 14 of 27 rounds", async () => {
  async function series(drift: number, slow: number) {
    let time = 0;
    let loads = 0;
    const intervals: string[] = [];
    async function sample(loaded: boolean) {
      intervals.push(loaded ? "load" : "idle");
      const duration = time < 4 ? 2 : 4;
      const idle = 300 + drift * (time + duration / 2);
      time += duration;
      // Delay one contact probe in each group, before computing the p95.
      const extra = loaded && loads++ < slow ? 5 : 0;
      const contacts = idle + (loaded ? 20 : 0);
      return measurePages(async (count) => [
        Array(count).fill(10),
        [contacts + extra, ...Array(count - 1).fill(contacts)],
      ]);
    }
    const contacts = [];
    for await (const { baseline, loaded } of measureLoadPairs(
      salesRounds,
      () => sample(false),
      () => sample(true),
      () => time,
    )) {
      expect((loaded[1] ?? NaN) - (baseline[1] ?? NaN)).toBe(loads <= slow ? 25 : 20);
      contacts.push({ baseline: baseline[1], loaded: loaded[1] });
    }
    expect(intervals.join(" ")).toBe(`idle idle${" load idle idle".repeat(salesRounds)}`);
    return {
      "/contacts": contacts,
      "/sign-in": contacts.map(() => ({ baseline: 10, loaded: 10 })),
    };
  }
  const base = await series(0, 0);
  for (const drift of [-2, 2]) {
    const run = async (slow: number) => JSON.stringify({ base, head: await series(drift, slow) });
    const clean = await run(0);
    expect(() => checkLatencyReports([clean, clean, clean])).not.toThrow();
    const five = await run(5);
    const three = await run(3);
    const four = await run(4);
    expect(() => checkLatencyReports([five, five, three])).not.toThrow();
    expect(() => checkLatencyReports([five, five, four])).toThrow("/contacts");
  }
});

it.each([
  [8, 15],
  [8, 30],
  [12, 30],
])("detects an extra %i ms under load that fades over %i seconds", async (extra, tail) => {
  // 240 probes in 24 seconds. The extra delay decays linearly after each
  // load, so a 30-second tail still affects the start of the retained sample.
  let time = 0;
  let loadEndedAt = -Infinity;
  async function interval(loaded: boolean) {
    const values = await measurePages(async (count) => {
      const contacts = Array.from({ length: count }, () => {
        const remaining = loaded ? 1 : Math.max(0, 1 - (time - loadEndedAt) / (tail * 1000));
        time += 100;
        return 80 + (loaded ? 20 : 0) + extra * remaining;
      });
      return [Array(count).fill(10), contacts];
    });
    if (loaded) loadEndedAt = time;
    return values;
  }
  const contacts = [];
  for await (const { baseline, loaded } of measureLoadPairs(
    salesRounds,
    () => interval(false),
    () => interval(true),
    () => time,
  )) {
    // Every round must still cross both limits against the 20 ms reference.
    expect((loaded[1] ?? NaN) - (baseline[1] ?? NaN)).toBeGreaterThanOrEqual(25);
    contacts.push({ baseline: baseline[1], loaded: loaded[1] });
  }
  const signIn = contacts.map(() => ({ baseline: 10, loaded: 10 }));
  const report = JSON.stringify({
    base: { "/sign-in": signIn, "/contacts": contacts.map(() => ({ baseline: 80, loaded: 100 })) },
    head: { "/sign-in": signIn, "/contacts": contacts },
  });
  expect(() => checkLatencyReports(Array(3).fill(report))).toThrow("/contacts");
});

it("rejects invalid measurements even in discarded idle intervals", async () => {
  for (const bad of [0, 1, 2, 3, 4]) {
    let time = 0;
    const sample = async () => [10, time++ === bad ? 0 : 80];
    const pairs = measureLoadPairs(1, sample, sample, () => time);
    await expect(pairs.next()).rejects.toThrow("Incomplete page measurements");
  }
});
