// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from "vitest";
import type { SalesRevision } from "../src/import/sales.ts";
import { layoutQuote, loadPrintTemplate, printContent } from "../src/print.ts";
import { salesPrintInput } from "../src/quote-print.ts";
import { sampleSalesRevision } from "../src/testing.ts";

it("prints the selected side snapshot and preserves a historical rounding difference", () => {
  const row = sampleSalesRevision("author", ["subject"]);
  const input = salesPrintInput(row, "en");
  expect(input.lines[0]?.text).toBe("Shelf\nA · Oak");
  expect(input.money?.vatMinor).toBe(101n);
  const old = {
    ...row,
    document: { ...row.document, money: { ...row.document.money, mode: "included_only" } },
  };
  expect(salesPrintInput(old as unknown as SalesRevision, "en")).toEqual(input);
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

it("prints a label as a label and a total without taxes, with no rate, net amount or tax", async () => {
  const base = sampleSalesRevision("author", ["subject"]);
  const { number: _number, ...document } = base.document;
  const row: SalesRevision = {
    ...base,
    document: {
      ...document,
      label: "Archive 12",
      lines: [{ id: "one", text: "Table", quantity: 1, extensions: [], money: null }],
      money: { currency: "EUR", payableMinor: "150000", taxesNotRecorded: true },
    },
  };
  const template = await loadPrintTemplate();
  const measure = (text: string, _font: unknown, size: number) => [...text].length * size * 0.5;
  for (const [language, name, taxes, total] of [
    ["en", "Archive 12 (label given at import)", "Taxes not recorded", "Total"],
    ["it", "Archive 12 (etichetta data all'importazione)", "Imposte non registrate", "Totale"],
  ] as const) {
    const input = salesPrintInput(row, language);
    expect(input.money).toBeNull();
    const content = printContent(template, input);
    expect(content.number).toBe(name);
    expect(content.sums).toEqual({
      heading: taxes,
      rows: [
        { label: total, value: expect.stringMatching(/1[.,]500[.,]00/), bold: true, gap: false },
      ],
    });
    expect(content.notes).toEqual([]);
    const printed = layoutQuote(template, input, measure).ops.flatMap((op) =>
      op.op === "text" ? [op.text] : [],
    );
    // Once in the narrow column of the heading, where it may wrap, and once at the foot of the page.
    expect(printed.filter((text) => text.includes("Archive 12"))).toHaveLength(2);
    expect(printed.join(" ").split(name)).toHaveLength(3);
    const { labels } = template;
    for (const word of ["taxable", "total_net", "total_vat", "rate_heading", "number"] as const)
      expect(printed.join("\n")).not.toContain(labels[language][word]);
    expect(printed.join("\n")).not.toContain("%");
  }
});

it("prints that the author was not recorded, also beside complete taxes", async () => {
  const { authorId: _author, ...base } = sampleSalesRevision("author", ["subject"]);
  const template = await loadPrintTemplate();
  for (const [language, words] of [
    ["en", "Author not recorded"],
    ["it", "Autore non registrato"],
  ] as const) {
    const without = printContent(template, salesPrintInput({ ...base, authorId: "one" }, language));
    expect(without.notes).not.toContain(words);
    const input = salesPrintInput({ ...base, authorNotRecorded: true }, language);
    expect(printContent(template, input).notes).toEqual([...without.notes, words]);
    const measure = (text: string, _font: unknown, size: number) => [...text].length * size * 0.5;
    const printed = layoutQuote(template, input, measure).ops.flatMap((op) =>
      op.op === "text" ? [op.text] : [],
    );
    expect(printed).toContain(words);
  }
});

it("reads the complete taxes of a document that an older version took with a declaration", () => {
  const row = sampleSalesRevision("author", ["subject"]);
  for (const taxesNotRecorded of [true, false]) {
    const money = { ...row.document.money, taxesNotRecorded };
    const old = { ...row, document: { ...row.document, money } } as unknown as SalesRevision;
    const input = salesPrintInput(old, "en");
    expect(input.money?.vatMinor).toBe(101n);
    expect(input).not.toHaveProperty("untaxed");
  }
});

it("refuses a total without taxes that is not declared, or that has a tax beside it", () => {
  const base = sampleSalesRevision("author", ["subject"]);
  const total = { currency: "EUR", payableMinor: "150000", taxesNotRecorded: true };
  const read = (money: object, lines: readonly unknown[] = []) =>
    salesPrintInput(
      { ...base, document: { ...base.document, lines, money } } as unknown as SalesRevision,
      "en",
    );
  expect(read(total).untaxed).toEqual({ currency: "EUR", payableMinor: 150000n });
  const { taxesNotRecorded: _declared, ...undeclared } = total;
  for (const money of [
    undeclared,
    { ...total, taxesNotRecorded: false },
    { ...total, currency: "euro" },
    { ...total, payableMinor: 150000 },
    { ...total, rates: [] },
    { ...total, vatMinor: "0" },
  ])
    expect(() => read(money)).toThrow(/historical/);
  expect(() => read(total, base.document.lines)).toThrow("invalid historical line");
});
