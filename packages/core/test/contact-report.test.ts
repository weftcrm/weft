// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from "vitest";
import { isContactReport } from "../src/contact-report.ts";

it("accepts only contact counts by site or status with exact UUID filters", () => {
  const valid = { source: "contacts", groupBy: "status", measure: "count" };
  expect(isContactReport(valid)).toBe(true);
  expect(isContactReport({ ...valid, version: 1 })).toBe(true);
  const site = "00000000-0000-0000-0000-000000000001";
  const status = "00000000-0000-0000-0000-000000000002";
  for (const groupBy of ["site", "status"]) {
    for (const filter of [{ site }, { status }, { site, status }]) {
      expect(isContactReport({ ...valid, groupBy, filter })).toBe(true);
    }
  }
  for (const filter of [
    undefined,
    null,
    {},
    [],
    { site: undefined },
    { site, status: null },
    { query: "select 1" },
    { site, limit: 1 },
    { site: [site] },
    { status: { equals: status } },
    { site, [Symbol()]: true },
    Object.create({ site }),
    Object.defineProperty({ site }, "query", { value: "select 1" }),
    Object.defineProperty({}, "status", {
      enumerable: true,
      get() {
        throw new Error("must not run");
      },
    }),
  ]) {
    expect(isContactReport({ ...valid, filter })).toBe(false);
  }
  for (const invalid of [
    null,
    { ...valid, version: 2 },
    { ...valid, version: "1" },
    { ...valid, version: undefined },
    "select * from contacts",
    [valid],
    {},
    { ...valid, source: "people" },
    { ...valid, groupBy: "assignee" },
    { ...valid, measure: "sum" },
    { ...valid, query: "select 1" },
    { ...valid, limit: 1 },
    { ...valid, filter: { site: "other" } },
    Object.create(valid),
    Object.defineProperty({ ...valid }, "source", {
      get() {
        throw new Error("must not run");
      },
    }),
  ]) {
    expect(isContactReport(invalid)).toBe(false);
  }
});
