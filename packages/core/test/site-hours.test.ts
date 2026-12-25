// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from "vitest";
import { type SiteHours, SiteHoursInputError, siteHours } from "../src/index.ts";

const base: SiteHours = {
  minutes: 60,
  gap: 0,
  notice: 0,
  daysAhead: 30,
  receivers: [],
  hours: [],
};
const row = (weekday: number | null, day: string | null, opens: unknown, closes: unknown) => ({
  weekday,
  day,
  opens: opens as string | null,
  closes: closes as string | null,
});
const problem = (change: Partial<SiteHours>) => {
  try {
    siteHours({ ...base, ...change });
    return null;
  } catch (error) {
    return error instanceof SiteHoursInputError ? error.problem : String(error);
  }
};

it("puts the hours of each day in order and names each person once", () => {
  const id = "2B3C4D5E-6F7A-4B8C-9D0E-1F2A3B4C5D6E";
  expect(
    siteHours({
      ...base,
      receivers: [id, id.toLowerCase()],
      hours: [row(1, null, "15:00", "19:00"), row(1, null, "09:00", "15:00")],
    }),
  ).toEqual({
    ...base,
    receivers: [id.toLowerCase()],
    video: false,
    hours: [row(1, null, "09:00", "15:00"), row(1, null, "15:00", "19:00")],
  });
});

it.each([
  ["number", { minutes: 4 }],
  ["number", { gap: 1.5 }],
  ["number", { notice: Number.NaN }],
  ["number", { daysAhead: 61 }],
  ["date", { hours: [row(0, null, "09:00", "10:00")] }],
  ["date", { hours: [row(null, "2031-02-30", null, null)] }],
  ["date", { hours: [row(1, "2031-02-03", null, null)] }],
  ["time", { hours: [row(1, null, null, null)] }],
  ["time", { hours: [row(1, null, "9:00", "10:00")] }],
  ["time", { hours: [row(null, "2031-02-03", "09:00", null)] }],
  ["order", { hours: [row(1, null, "10:00", "10:00")] }],
  ["overlap", { hours: [row(1, null, "09:00", "12:00"), row(1, null, "11:59", "13:00")] }],
  [
    "overlap",
    { hours: [row(null, "2031-02-03", null, null), row(null, "2031-02-03", "09:00", "10:00")] },
  ],
] as const)("says that a %s is wrong: %j", (expected, change) => {
  expect(problem(change)).toBe(expected);
});
