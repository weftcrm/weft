// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from "vitest";
import { salesPrintInput } from "../src/quote-print.ts";
import { sampleSalesRevision } from "../src/testing.ts";

it("prints the selected side snapshot and preserves a historical rounding difference", () => {
  const row = sampleSalesRevision("author", ["subject"]);
  const input = salesPrintInput(row, "en");
  expect(input.lines[0]?.text).toBe("Shelf\nA · Oak");
  expect(input.money?.vatMinor).toBe(101n);
  expect(input.money?.payableMinor).toBe(1102n);
  expect(JSON.stringify(input.lines[0]?.text)).not.toContain("finish");
});

it("refuses malformed percentages, VAT mode, rate rows and inconsistent totals before printing", () => {
  const row = sampleSalesRevision("author", ["subject"]);
  const line = row.document.lines[0];
  const money = row.document.money;
  if (!line?.money || !money) throw new Error("Missing priced sample");
  for (const patch of [
    { rateBps: -1 },
    { discountBps: 10001 },
    { rateBps: 0.1 },
    { vatIncluded: "true" },
  ]) {
    const bad = {
      ...row,
      document: { ...row.document, lines: [{ ...line, money: { ...line.money, ...patch } }] },
    };
    expect(() => salesPrintInput(bad as typeof row, "en")).toThrow("invalid historical line");
  }
  for (const patch of [
    { discountBps: 1.2 },
    { version: 2 },
    { currency: "eur" },
    { rates: [{ rateBps: "bad" }] },
    { payableMinor: "-99999" },
    { vatMinor: "100" },
  ]) {
    const bad = { ...row, document: { ...row.document, money: { ...money, ...patch } } };
    expect(() => salesPrintInput(bad as typeof row, "en")).toThrow(/historical/);
  }
  const discounted = {
    ...money,
    rule: "after_tax" as const,
    discountBps: 5000,
    payableMinor: "551",
    netMinor: "501",
    vatMinor: "50",
    rates: [{ rateBps: 1000, netMinor: "501", vatMinor: "50" }],
  };
  expect(
    salesPrintInput({ ...row, document: { ...row.document, money: discounted } }, "it").money
      ?.payableMinor,
  ).toBe(551n);
});
