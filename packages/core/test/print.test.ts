// SPDX-License-Identifier: AGPL-3.0-only
// The quote print of S38 without a database: the CC0 template and the
// sample record of Vendite, the layout of a quote, the boxes of the Sales
// settings, and PDF bytes that depend on the quote alone.
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  formatDate,
  formatMoney,
  formatPercent,
  layoutQuote,
  loadPrintFonts,
  loadPrintSample,
  loadPrintTemplate,
  type PrintInput,
  type PrintOp,
  PrintTemplateError,
  printSampleOf,
  printTemplateOf,
  renderQuotePdf,
} from "../src/print.ts";
import { printBox, printFileName, printInputOf } from "../src/quote-print.ts";

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** A measure that needs no font: one line of `size` points per 80 characters. */
const measure = (text: string, _font: unknown, size: number) =>
  text.split("\n").reduce((lines, line) => lines + Math.max(1, Math.ceil(line.length / 80)), 0) *
  size;

function texts(ops: readonly PrintOp[]): string[] {
  return ops.flatMap((op) => (op.op === "text" ? [op.text] : []));
}

afterEach(() => {
  vi.useRealTimers();
});

describe("the print template and sample of Vendite", () => {
  it("are admitted by their own schemas and refused when a label is missing", async () => {
    const template = await loadPrintTemplate();
    expect(template).toMatchObject({ templateId: "quote", version: 1, marginMm: 18 });
    expect(template.labels.it.title).toBe("Preventivo");
    expect(template.labels.en.terms).toBe("Terms of sale");
    const sample = await loadPrintSample();
    expect(sample.number).toBe("PRV-2027/0001");
    const raw = {
      schema: "print.template@1",
      purpose: "print-template",
      path: "print/quote.json",
      template_id: "quote",
      version: 1,
      page: "A4",
      margin_mm: 18,
      font_size: { title: 18, heading: 10, body: 9, small: 7.5 },
      colour: { text: "#1f2328", muted: "#59636e", rule: "#d1d9e0" },
      labels: { en: {}, it: {} },
    };
    expect(() => printTemplateOf(raw)).toThrow(PrintTemplateError);
    expect(() => printSampleOf({ schema: "print.sample@1" })).toThrow(PrintTemplateError);
  });
});

describe("formats", () => {
  it("writes money, rates and dates the same on every machine", () => {
    expect(formatMoney(123_456n, "EUR", "it")).toBe("1.234,56 €");
    expect(formatMoney(123_456n, "EUR", "en")).toBe("€1,234.56");
    expect(formatMoney(-5n, "EUR", "it")).toBe("-0,05 €");
    expect(formatMoney(100n, "CHF", "en")).toBe("CHF 1.00");
    expect(formatPercent(2200, "it")).toBe("22%");
    expect(formatPercent(550, "it")).toBe("5,5%");
    expect(formatPercent(1025, "en")).toBe("10.25%");
    expect(formatDate("2027-03-15", "it")).toBe("15/03/2027");
    expect(formatDate("2027-03-15", "en")).toBe("15 Mar 2027");
  });

  it("keeps the line breaks of a box and drops blank lines and trailing spaces", () => {
    expect(printBox("\r\n  Riga uno  \r\nRiga\tdue\n\n")).toBe("  Riga uno\nRiga due");
    expect(printBox(42)).toBe("");
  });

  it("names the file after the number and revision, with no path in it", () => {
    expect(printFileName("PRV-2027/0001", 2)).toBe("PRV-2027-0001-r2.pdf");
    expect(printFileName("../../x", 1)).toBe("x-r1.pdf");
    expect(printFileName("///", 1)).toBe("quote-r1.pdf");
  });
});

describe("the layout of a quote", () => {
  it("shows the number, revision, company, contact, lines, VAT per rate, totals and the terms", async () => {
    const template = await loadPrintTemplate();
    const sample = await loadPrintSample();
    const layout = layoutQuote(template, sample, measure);
    const words = texts(layout.ops);
    expect(layout.pages).toBe(1);
    for (const expected of [
      "Preventivo",
      "PRV-2027/0001",
      "Bottega Esempio",
      "Anna Bianchi",
      "Sedia in faggio",
      "20%",
      "7%",
      "Condizioni di vendita",
    ]) {
      expect(
        words.some((text) => text.includes(expected)),
        expected,
      ).toBe(true);
    }
    expect(words.some((text) => /Revisione 2/.test(text))).toBe(true);
    expect(words.some((text) => text.includes(sample.terms.split("\n")[0] ?? "?"))).toBe(true);
  });

  it("prints no terms box and no legal text of its own when the boxes are empty", async () => {
    const template = await loadPrintTemplate();
    const sample = await loadPrintSample();
    const empty: PrintInput = {
      ...sample,
      terms: "",
      company: { name: "Bottega", details: "" },
      money: sample.money ? { ...sample.money, legalNotes: [] } : null,
    };
    const words = texts(layoutQuote(template, empty, measure).ops);
    expect(words).not.toContain(template.labels.it.terms);
    expect(words.some((text) => text.includes(sample.terms.split("\n")[0] ?? "?"))).toBe(false);
  });

  it("goes on to a second page with every page numbered", async () => {
    const template = await loadPrintTemplate();
    const sample = await loadPrintSample();
    const line = sample.lines[0];
    if (!line) throw new Error("the sample has no line");
    const long: PrintInput = { ...sample, lines: Array.from({ length: 50 }, () => line) };
    const layout = layoutQuote(template, long, measure);
    expect(layout.pages).toBeGreaterThan(1);
    const words = texts(layout.ops);
    for (let page = 1; page <= layout.pages; page += 1) {
      expect(words).toContain(`Pagina ${page} di ${layout.pages}`);
    }
  });
});

describe("the PDF of a quote", () => {
  it("is the same bytes for the same quote, whenever it is printed", async () => {
    const [template, fonts, sample] = await Promise.all([
      loadPrintTemplate(),
      loadPrintFonts(),
      loadPrintSample(),
    ]);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-03-15T08:00:00Z"));
    const one = await renderQuotePdf(template, fonts, sample);
    vi.setSystemTime(new Date("2031-11-02T23:59:59Z"));
    const two = await renderQuotePdf(template, fonts, sample);
    expect(sha(two.bytes)).toBe(sha(one.bytes));
    expect(one.bytes.subarray(0, 8).toString("latin1")).toBe("%PDF-1.7");
    const text = one.bytes.toString("latin1");
    expect(text).toContain("/MediaBox [0 0 595.28 841.89]");
    expect(text).not.toMatch(/\/Users\/|\/home\/|\/tmp\//);
    const english = await renderQuotePdf(template, fonts, { ...sample, language: "en" });
    expect(sha(english.bytes)).not.toBe(sha(one.bytes));
    const revised = await renderQuotePdf(template, fonts, { ...sample, revision: 3 });
    expect(sha(revised.bytes)).not.toBe(sha(one.bytes));
  });
});

describe("a print from the stored quote", () => {
  it("takes the money of the quote's own snapshot, with the final discount spread per rate", () => {
    const line = (rateBps: number, gross: number, net: number) => ({
      id: "00000000-0000-4000-8000-000000000001",
      quote_id: "00000000-0000-4000-8000-000000000002",
      line_position: 1,
      kind: "vendite.product",
      price_id: null,
      body: "Sedia",
      quantity: 1,
      printable: "Sedia",
      known: true,
      money: {
        unitMinor: String(gross),
        vatIncluded: true,
        category: "standard",
        rateBps,
        discountBps: 0,
        netMinor: String(net),
        vatMinor: String(gross - net),
        grossMinor: String(gross),
      },
    });
    const input = printInputOf(
      {
        number: "PRV-2027/0004",
        revision: 1,
        title: "Sedie",
        status: "draft",
        date: "2027-03-15",
        contact: "Anna Bianchi",
        company: "Bottega",
        details: "",
        terms: "",
        document: {
          tax: {
            pluginId: "com.weft.tax-it",
            regimeId: "it",
            version: "1.0.0",
            currency: "EUR",
            rounding: "half_up",
            rule: "after_tax",
            categories: [],
            legalNotes: [{ en: "Note", it: "Nota" }],
          },
          discountBps: 1000,
          lines: [line(2200, 12_200, 10_000), line(400, 10_400, 10_000)],
        },
      },
      "it",
    );
    expect(input.money).toMatchObject({
      rule: "after_tax",
      regime: "it",
      grossMinor: 22_600n,
      payableMinor: 20_340n,
      legalNotes: [{ en: "Note", it: "Nota" }],
    });
    const rates = input.money?.rates ?? [];
    expect(rates.map((rate) => rate.rateBps)).toEqual([400, 2200]);
    expect(rates.reduce((sum, rate) => sum + rate.netMinor + rate.vatMinor, 0n)).toBe(20_340n);
    expect(input.lines[0]?.money?.grossMinor).toBe(12_200n);
  });
});
