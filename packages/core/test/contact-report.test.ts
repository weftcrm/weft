// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from "vitest";
import { isContactReport } from "../src/contact-report.ts";

it("accepts only a contact count by status with no extra instructions", () => {
  const valid = { source: "contacts", groupBy: "status", measure: "count" };
  expect(isContactReport(valid)).toBe(true);
  expect(isContactReport({ ...valid, version: 1 })).toBe(true);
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
