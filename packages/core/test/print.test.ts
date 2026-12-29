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
  type PrintFonts,
  PrintGlyphError,
  type PrintInput,
  type PrintOp,
  type PrintTemplate,
  PrintTemplateError,
  printContent,
  printCoverage,
  printSampleOf,
  printTemplateOf,
  renderQuotePdf,
  wrapLines,
} from "../src/print.ts";
import { type PrintedDocument, readPrintedText } from "../src/print-text.ts";
import { printBox, printFileName, printInputOf, termsExcerpts } from "../src/quote-print.ts";

it("keeps the first comparison compact and exposes later differences even with duplicate prints", () => {
  const gap = "delivery ".repeat(80);
  const a = `A ${gap}item 1 ${gap}fee 10%`;
  const texts = [a, a.replace("A ", "B "), a.replace("item 1", "item 2"), a.replace("10%", "90%")];
  const previews = termsExcerpts([...texts, a, "", null]);
  expect(previews.size).toBe(4);
  expect(new Set([...previews.values()].map(({ excerpt }) => excerpt)).size).toBe(4);
  for (const text of texts) {
    const preview = previews.get(text);
    expect(preview?.excerpt.length).toBeLessThan(260);
    expect(preview?.more).toContain(text.slice(-7));
  }
});

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** A measure that needs no font: each character half as wide as the size. */
const measure = (text: string, _font: unknown, size: number) => [...text].length * size * 0.5;

function texts(ops: readonly PrintOp[]): string[] {
  return ops.flatMap((op) => (op.op === "text" ? [op.text] : []));
}

afterEach(() => {
  vi.useRealTimers();
});

async function setup(): Promise<{
  template: PrintTemplate;
  fonts: PrintFonts;
  sample: PrintInput;
}> {
  const [template, fonts, sample] = await Promise.all([
    loadPrintTemplate(),
    loadPrintFonts(),
    loadPrintSample(),
  ]);
  return { template, fonts, sample };
}

async function printed(template: PrintTemplate, fonts: PrintFonts, input: PrintInput) {
  const { bytes, layout } = await renderQuotePdf(template, fonts, input);
  return { bytes, layout, doc: readPrintedText(bytes, fonts) };
}

/** Every run of text of the PDF, as drawn. */
function textOf(doc: PrintedDocument): string[] {
  return doc.runs.map((run) => run.text);
}

/** Whether two runs are on one line of one page. */
function sameRow(doc: PrintedDocument, a: string, b: string): boolean {
  return doc.runs.some((one) =>
    doc.runs.some(
      (two) =>
        one.text === a &&
        two.text === b &&
        one.page === two.page &&
        Math.abs(one.top - two.top) < 0.5,
    ),
  );
}

/** Pairs of runs of one page whose boxes cross. */
function overlapping(doc: PrintedDocument): string[] {
  const found: string[] = [];
  doc.runs.forEach((a, i) => {
    for (const b of doc.runs.slice(i + 1)) {
      if (a.page !== b.page) continue;
      const across = a.x < b.x + b.width - 0.01 && b.x < a.x + a.width - 0.01;
      const down = a.top < b.top + b.height - 0.01 && b.top < a.top + a.height - 0.01;
      if (across && down) found.push(`${a.text} / ${b.text}`);
    }
  });
  return found;
}

/** Runs that leave the margins of the page. */
function outside(doc: PrintedDocument, template: PrintTemplate): string[] {
  const margin = template.marginMm * (72 / 25.4);
  return doc.runs
    .filter(
      (run) =>
        run.x < margin - 0.01 ||
        run.x + run.width > 595.28 - margin + 0.01 ||
        run.top < margin - 3 ||
        run.top + run.height > 841.89 - margin + 0.01,
    )
    .map((run) => run.text);
}

describe("the print template and sample of Vendite", () => {
  it("are admitted by their own schemas and refused when a label is missing", async () => {
    const template = await loadPrintTemplate();
    expect(template).toMatchObject({ templateId: "quote", version: 2, marginMm: 18 });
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
    expect(printBox("A\u2028B\u2029C")).toBe("A\nB\nC");
    expect(printBox(42)).toBe("");
  });

  it("names the file after the number and revision, with no path in it", () => {
    expect(printFileName("PRV-2027/0001", 2)).toBe("PRV-2027-0001-r2.pdf");
    expect(printFileName("../../x", 1)).toBe("x-r1.pdf");
    expect(printFileName("///", 1)).toBe("quote-r1.pdf");
  });
});

describe("the layout of a quote", () => {
  it("shows the number, revision, company, contact, lines, tax per rate, totals, the rule and the terms in the PDF", async () => {
    const { template, fonts, sample } = await setup();
    const { doc, layout } = await printed(template, fonts, sample);
    expect(layout.pages).toBe(1);
    expect(doc.pages).toBe(1);
    const shown = textOf(doc);
    for (const expected of [
      "Preventivo",
      "Numero PRV-2027/0001",
      "Revisione 2",
      "Data 15/03/2027",
      "Bottega Esempio",
      "Anna Bianchi",
      "Sedia in faggio, naturale",
      "Imponibile 20%",
      "Imposta 20%",
      "Imposta 7%",
      "Totale imponibile",
      "750,52 €",
      "Totale imposta",
      "148,37 €",
      "Totale",
      "898,89 €",
      "Sconto documento 5% applicato a ogni riga prima dell'imposta.",
      "Imposta calcolata con il pacchetto sample, versione 1.",
      "Condizioni di vendita",
      ...sample.terms.split("\n"),
    ]) {
      expect(shown, expected).toContain(expected);
    }
    // The figures sit on the row of their label.
    expect(sameRow(doc, "Totale imponibile", "750,52 €")).toBe(true);
    expect(sameRow(doc, "Totale imposta", "148,37 €")).toBe(true);
    expect(sameRow(doc, "Totale", "898,89 €")).toBe(true);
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

  it("keeps the existing sample bytes and the inline layout up to 4,000 characters", async () => {
    const { template, fonts, sample } = await setup();
    // Generated on main before 0191 with the bundled template and fonts.
    expect(sha((await renderQuotePdf(template, fonts, sample)).bytes)).toBe(
      "60196fa1db7fff30dbd179e72900c1014b52cc1b823fbd43898f5b649ce5079d",
    );
    const terms = "Sedia ".repeat(666) + "Fine";
    const original = await printed(template, fonts, { ...sample, terms });
    const extended = await printed(template, fonts, { ...sample, terms: terms + "!" });
    const title = template.labels.it.terms;
    expect(original.doc.runs.find((r) => r.text === title)?.page).toBe(1);
    expect(extended.doc.runs.find((r) => r.text === title)?.page).toBe(2);
  });

  it("fits all 60,000 characters after the totals with a heading and footer on each page", async () => {
    const { template, fonts, sample } = await setup();
    const paragraphs = Array.from(
      { length: 950 },
      (_, i) => `Riga ${i + 1} · Una sedia in legno, un tavolo e due pannelli di colore blu.\n`,
    ).join("");
    const terms = paragraphs.slice(0, 58_998) + "\n" + "W".repeat(1000) + "Z";
    const { doc, bytes } = await printed(template, fonts, { ...sample, terms });
    expect(doc.pages).toBeGreaterThan(10);
    expect(bytes.length).toBeLessThan(8 * 1024 * 1024);
    expect(overlapping(doc)).toEqual([]);
    expect(outside(doc, template)).toEqual([]);
    const body: string[] = [];
    for (let page = 2; page <= doc.pages; page++) {
      const runs = doc.runs.filter((run) => run.page === page);
      expect(runs[0]?.text).toBe(template.labels.it.terms);
      expect(runs.at(-1)?.text).toBe(`Pagina ${page} di ${doc.pages}`);
      expect(runs.at(-2)?.text).toContain(sample.number);
      body.push(...runs.slice(1, -2).map((run) => run.text));
    }
    expect(body.join("").replaceAll(" ", "")).toBe(terms.replace(/\s/g, ""));
  });

  it("prints a separate heading and version on every notice page, including a notice without terms", async () => {
    const { template, fonts, sample } = await setup();
    for (const language of ["en", "it"] as const) {
      const privacy = "Line of the notice.\n".repeat(145) + "Last line.";
      const input = { ...sample, language, privacy, privacyVersion: "P2", termsVersion: "S1" };
      const { doc } = await printed(template, fonts, input);
      const heading = language === "it" ? "Informativa sulla privacy · P2" : "Privacy notice · P2";
      expect(overlapping(doc)).toEqual([]);
      expect(outside(doc, template)).toEqual([]);
      expect(doc.runs.find((r) => r.page === 2)?.text).toBe(
        `${template.labels[language].terms} · S1`,
      );
      expect(doc.pages).toBeGreaterThan(4);
      for (let page = 3; page <= doc.pages; page++)
        expect(doc.runs.find((r) => r.page === page)?.text).toBe(heading);
      expect(textOf(doc)).toContain("Last line.");
      const noticeOnly = await printed(template, fonts, {
        ...sample,
        language,
        terms: "",
        privacy,
        privacyVersion: "P2",
      });
      expect(textOf(noticeOnly.doc)).not.toContain(template.labels[language].terms);
      expect(noticeOnly.doc.runs.find((r) => r.page === 2)?.text).toBe(heading);
    }
  });

  it("keeps an article heading with its first line on the next page", async () => {
    const { template, fonts, sample } = await setup();
    // With the shipped font and margins a terms page fits 57 rows.
    const terms = "Riga\n".repeat(56) + "Articolo 7 - Esempio\nPrima riga\n" + "testo ".repeat(800);
    const { doc } = await printed(template, fonts, { ...sample, terms });
    for (const text of ["Articolo 7 - Esempio", "Prima riga"])
      expect(doc.runs.find((r) => r.text === text)?.page).toBe(3);
    expect(overlapping(doc)).toEqual([]);
    expect(outside(doc, template)).toEqual([]);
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

describe("the copy for a payment", () => {
  it("says the total, what was received and what is still due, and asks for the last", async () => {
    const { template, fonts, sample } = await setup();
    if (!sample.money || sample.money.mode) throw new Error("the sample has no complete taxes");
    const { payableMinor } = sample.money;
    // The total of the sample is lower than the one before its discount.
    const discounted = { ...sample.money, grossMinor: payableMinor + 1000n, discountBps: 110 };
    const words = {
      it: ["Totale del documento", "Ricevuto", "Residuo da pagare"],
      en: ["Document total", "Received", "Balance due"],
    } as const;
    for (const language of ["it", "en"] as const)
      for (const money of [sample.money, { ...discounted, rule: "after_tax" as const }]) {
        const input: PrintInput = { ...sample, language, money };
        const received = 50_000n;
        const plain = printContent(template, input);
        const copy = printContent(template, { ...input, received });
        const rows = copy.sums?.rows ?? [];
        expect(rows.slice(0, -3)).toEqual(plain.sums?.rows.slice(0, -1));
        const value = (minor: bigint) => formatMoney(minor, "EUR", language);
        const [total, paid, due] = words[language];
        expect(rows.slice(-3)).toEqual([
          { label: total, value: value(payableMinor), bold: false, gap: false },
          { label: paid, value: value(-received), bold: false, gap: false },
          { label: due, value: value(payableMinor - received), bold: true, gap: false },
        ]);
        expect(rows.filter(({ bold }) => bold)).toHaveLength(1);
        // No other line of the page asks for the whole amount.
        expect(rows.map(({ label }) => label)).not.toContain(template.labels[language].payable);
        const { doc } = await printed(template, fonts, { ...input, received });
        expect(sameRow(doc, due, value(payableMinor - received))).toBe(true);
        expect(overlapping(doc)).toEqual([]);
        expect(outside(doc, template)).toEqual([]);
        expect(printContent(template, { ...input, received: 0n })).toEqual(plain);
      }
  });

  it("does not print what was received on a document without a total", async () => {
    const { template, sample } = await setup();
    const input = { ...sample, money: null, received: 1n };
    expect(() => printContent(template, input)).toThrow("missing total");
    const untaxed = { currency: "EUR", payableMinor: 100n };
    expect(printContent(template, { ...input, untaxed }).sums?.rows.at(-1)).toMatchObject({
      value: formatMoney(99n, "EUR", sample.language),
      bold: true,
    });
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

function storedSource(rule: "after_tax" | "before_tax", discountBps: number) {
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
  return {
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
        rule,
        categories: [],
        legalNotes: [{ en: "Note", it: "Nota" }],
      },
      discountBps,
      lines: [line(2200, 12_200, 10_000), line(400, 10_400, 10_000)],
    },
  };
}

it.each(["en", "it"] as const)(
  "prints included prices without a tax column or a split in %s",
  async (language) => {
    const { template, fonts } = await setup();
    const source = storedSource("before_tax", 0);
    const input = printInputOf(
      {
        ...source,
        document: {
          ...source.document,
          tax: {
            ...source.document.tax,
            mode: "included_only",
            legalNotes: [{ en: "Taxes included", it: "Imposte incluse" }],
            regimeId: "fy",
            pluginId: "com.example.tax-fy",
          },
          lines: source.document.lines.map(({ money, ...line }) => ({
            ...line,
            money: {
              unitMinor: money.unitMinor,
              grossMinor: money.grossMinor,
              vatIncluded: true,
              discountBps: 0,
            },
          })),
        },
      },
      language,
    );
    const { doc } = await printed(template, fonts, input);
    const text = textOf(doc);
    const words = template.labels[language];
    const heading = language === "it" ? "Imposte incluse" : "Taxes included";
    expect(text.filter((word) => word === heading)).toHaveLength(1);
    for (const word of [words.vat_rate, words.rate_heading, words.total_net, words.total_vat])
      expect(text).not.toContain(word);
    expect(text.join(" ")).not.toContain("%");
    expect(overlapping(doc)).toEqual([]);
  },
);

describe("a print from the stored quote", () => {
  it("refuses to render an accepted revision even before reading its lines", () => {
    expect(() => printInputOf({ status: "accepted" }, "it")).toThrow("use the signed sheet");
  });

  it("takes the money of the quote's own snapshot, with the final discount spread per rate", () => {
    const input = printInputOf(storedSource("after_tax", 1000), "it");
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

  it("prints the totals of an after-tax discount with the total before the discount named as such", async () => {
    const { template, fonts } = await setup();
    const input = printInputOf(storedSource("after_tax", 1000), "en");
    const { doc } = await printed(template, fonts, input);
    expect(sameRow(doc, "Total net", "€180.00")).toBe(true);
    expect(sameRow(doc, "Total tax", "€23.40")).toBe(true);
    expect(sameRow(doc, "Total before discount", "€226.00")).toBe(true);
    expect(sameRow(doc, "Final discount 10%", "-€22.60")).toBe(true);
    expect(sameRow(doc, "Total due", "€203.40")).toBe(true);
    expect(textOf(doc)).toContain(
      "Final discount 10% on the total including tax, shared across the tax rates.",
    );
  });

  it("prints the document discount rule the quote froze, even at 0%", async () => {
    const { template, fonts } = await setup();
    const before = await printed(
      template,
      fonts,
      printInputOf(storedSource("before_tax", 0), "it"),
    );
    const after = await printed(template, fonts, printInputOf(storedSource("after_tax", 0), "it"));
    expect(textOf(before.doc)).toContain(
      "Sconto documento 0% applicato a ogni riga prima dell'imposta.",
    );
    expect(textOf(after.doc)).toContain(
      "Sconto finale 0% sul totale imposta inclusa, ripartito tra le aliquote.",
    );
    expect(sha(before.bytes)).not.toBe(sha(after.bytes));
  });
});

describe("characters the print fonts cannot draw", () => {
  it("are refused before anything is drawn, naming the fields and the characters", async () => {
    const { template, fonts, sample } = await setup();
    const coverage = printCoverage(fonts);
    expect(coverage("Anna Bianchi, Città, €, ½, Жанна, Ελένη")).toEqual([]);
    expect(coverage("李 and 黄")).toEqual(["李", "黄"]);
    const contact = renderQuotePdf(template, fonts, { ...sample, contact: "李" });
    await expect(contact).rejects.toBeInstanceOf(PrintGlyphError);
    await expect(contact).rejects.toMatchObject({ fields: ["contact"], characters: ["李"] });
    await expect(
      renderQuotePdf(template, fonts, {
        ...sample,
        terms: "Consegna 黄",
        lines: [...sample.lines, { text: "Sedia 😀", quantity: 1, money: null }],
      }),
    ).rejects.toMatchObject({ fields: ["terms", "line"], characters: ["黄", "😀"] });
  });

  it("are refused in the frozen tax notes and the template's wording, in the print language only", async () => {
    const { template, fonts, sample } = await setup();
    if (!sample.money) throw new Error("the sample has money");
    // A note admitted with a character only in its Italian text.
    const noted: PrintInput = {
      ...sample,
      money: {
        ...sample.money,
        legalNotes: [{ en: "Important end", it: "Importante 李 fine" }],
      },
    };
    await expect(
      renderQuotePdf(template, fonts, { ...noted, language: "it" }),
    ).rejects.toMatchObject({ fields: ["notes"], characters: ["李"] });
    const english = await printed(template, fonts, { ...noted, language: "en" });
    expect(textOf(english.doc)).toContain("Important end");
    // The regime's frozen name is printed too.
    await expect(
      renderQuotePdf(template, fonts, { ...sample, money: { ...sample.money, regime: "黄" } }),
    ).rejects.toMatchObject({ fields: ["notes"], characters: ["黄"] });
    // A label of the Italian wording only.
    const worded: PrintTemplate = {
      ...template,
      labels: { ...template.labels, it: { ...template.labels.it, total_gross: "Totale 黄" } },
    };
    await expect(
      renderQuotePdf(worded, fonts, { ...sample, language: "it" }),
    ).rejects.toMatchObject({ fields: ["labels"], characters: ["黄"] });
    const fine = await printed(worded, fonts, { ...sample, language: "en" });
    expect(textOf(fine.doc)).toContain(template.labels.en.total_gross);
  });

  it("never print two different contact names, company names or terms as the same PDF", async () => {
    const { template, fonts, sample } = await setup();
    const anna = await printed(template, fonts, { ...sample, contact: "Anna Bianchi" });
    const anne = await printed(template, fonts, { ...sample, contact: "Anne Bianchi" });
    expect(sha(anna.bytes)).not.toBe(sha(anne.bytes));
    expect(textOf(anne.doc)).toContain("Anne Bianchi");
    const before = await printed(template, fonts, sample);
    const renamed = await printed(template, fonts, {
      ...sample,
      company: { ...sample.company, name: "Bottega Esempia" },
    });
    expect(sha(renamed.bytes)).not.toBe(sha(before.bytes));
    expect(textOf(renamed.doc)).toContain("Bottega Esempia");
    const one = await printed(template, fonts, { ...sample, terms: "Consegna in 4 settimane." });
    const two = await printed(template, fonts, { ...sample, terms: "Consegna in 5 settimane." });
    expect(sha(one.bytes)).not.toBe(sha(two.bytes));
    expect(textOf(two.doc)).toContain("Consegna in 5 settimane.");
  });
});

describe("the tax wording", () => {
  it("calls the tax neither VAT nor IVA, in English and in Italian, whatever the regime", async () => {
    const { template, fonts, sample } = await setup();
    const money = sample.money;
    if (!money || money.mode) throw new Error("the sample has no split");
    const sm: PrintInput = {
      ...sample,
      company: { name: "Bottega", details: "" },
      lines: [
        {
          text: "Sedia",
          quantity: 1,
          money: {
            unitMinor: 10_000n,
            vatIncluded: false,
            rateBps: 1700,
            discountBps: 0,
            netMinor: 10_000n,
            grossMinor: 11_700n,
          },
        },
      ],
      money: {
        ...money,
        regime: "sm",
        version: "1.0.0",
        rule: "none",
        discountBps: 0,
        legalNotes: [],
        rates: [{ rateBps: 1700, netMinor: 10_000n, vatMinor: 1_700n }],
        netMinor: 10_000n,
        vatMinor: 1_700n,
        grossMinor: 11_700n,
        payableMinor: 11_700n,
      },
    };
    for (const language of ["en", "it"] as const) {
      const { doc } = await printed(template, fonts, { ...sm, language });
      const shown = textOf(doc).join("\n");
      expect(shown).not.toMatch(/\bVAT\b|\bIVA\b/);
      if (language === "en") {
        expect(sameRow(doc, "Tax 17%", "€17.00")).toBe(true);
        expect(shown).toContain("Tax computed with the sm pack, version 1.0.0.");
      } else {
        expect(sameRow(doc, "Imposta 17%", "17,00 €")).toBe(true);
        expect(shown).toContain("Imposta calcolata con il pacchetto sm, versione 1.0.0.");
      }
    }
  });
});

describe("long values", () => {
  it("keeps every figure whole and apart at the largest amounts and a long number", async () => {
    const { template, fonts, sample } = await setup();
    const money = sample.money;
    if (!money || money.mode) throw new Error("the sample has no split");
    const unit = 999_999_999_999n;
    const tax = 220_000_000_000n;
    const line = {
      text: "Sedia",
      quantity: 1,
      money: {
        unitMinor: unit,
        vatIncluded: false,
        rateBps: 2200,
        discountBps: 0,
        netMinor: unit,
        grossMinor: unit + tax,
      },
    };
    const input: PrintInput = {
      ...sample,
      language: "en",
      number: "PRV-2027/ABCDEFGHIJKLMNOPQRSTUVWXYZ-ABCDEFGHIJKLMNOPQRSTUVWXYZ-000001",
      lines: Array.from({ length: 12 }, () => line),
      money: {
        ...money,
        rule: "none",
        discountBps: 0,
        rates: [{ rateBps: 2200, netMinor: unit * 12n, vatMinor: tax * 12n }],
        netMinor: unit * 12n,
        vatMinor: tax * 12n,
        grossMinor: (unit + tax) * 12n,
        payableMinor: (unit + tax) * 12n,
      },
    };
    const { doc, layout } = await printed(template, fonts, input);
    expect(doc.pages).toBe(layout.pages);
    expect(overlapping(doc)).toEqual([]);
    expect(outside(doc, template)).toEqual([]);
    expect(sameRow(doc, "Total net", "€119,999,999,999.88")).toBe(true);
    expect(sameRow(doc, "Total tax", "€26,400,000,000.00")).toBe(true);
    expect(sameRow(doc, "Total", "€146,399,999,999.88")).toBe(true);
    // The unit price and the amount of each of the 12 lines.
    expect(textOf(doc).filter((text) => text === "€9,999,999,999.99")).toHaveLength(24);
    expect(textOf(doc).join("")).toContain(input.number);
  });

  it("continues long company details and terms on new pages, each with its footer, and keeps every line", async () => {
    const { template, fonts, sample } = await setup();
    const terms = `${"parola ".repeat(700)}${"x".repeat(900)}`;
    const input: PrintInput = {
      ...sample,
      company: { name: "Bottega", details: `${"D\n".repeat(250)}Last` },
      terms,
    };
    const { doc, layout } = await printed(template, fonts, input);
    expect(layout.pages).toBeGreaterThan(2);
    expect(doc.pages).toBe(layout.pages);
    expect(overlapping(doc)).toEqual([]);
    expect(outside(doc, template)).toEqual([]);
    for (let page = 1; page <= doc.pages; page += 1) {
      const runs = doc.runs.filter((run) => run.page === page);
      const footer = runs.find((run) => run.text === `Pagina ${page} di ${doc.pages}`);
      expect(footer, `footer of page ${page}`).toBeDefined();
      // Nothing of the page is drawn below its footer.
      const lowest = Math.max(...runs.map((run) => run.top));
      expect(footer?.top).toBe(lowest);
    }
    const body = doc.runs.filter(
      (run) =>
        run.text !== template.labels.it.terms &&
        !run.text.startsWith("Pagina ") &&
        !run.text.startsWith(`${sample.number} ·`),
    );
    expect(body.filter((run) => run.text === "D")).toHaveLength(250);
    expect(textOf(doc)).toContain("Last");
    const joined = body.map((run) => run.text).join(" ");
    expect(joined.replace(/\s+/g, "")).toContain(terms.replace(/\s+/g, ""));
  });

  it("wraps between words and inside a word too long for a line, keeping every character", () => {
    const lines = wrapLines("uno due tre\n\nquattrocinquesei", "regular", 2, 6, measure);
    expect(lines).toEqual(["uno", "due", "tre", "", "quattr", "ocinqu", "esei"]);
  });
});

describe("the template of a print", () => {
  it("is in the bytes: a new template version prints a new PDF", async () => {
    const { template, fonts, sample } = await setup();
    const two = await printed(template, fonts, sample);
    const three = await printed({ ...template, version: 3 }, fonts, sample);
    expect(two.doc.info).toContain("weft print template quote version 2");
    expect(three.doc.info).toContain("weft print template quote version 3");
    expect(sha(two.bytes)).not.toBe(sha(three.bytes));
  });
});

/** Every string a value holds, at any depth. */
function stringsOf(value: unknown): string[] {
  if (typeof value === "string") return value === "" ? [] : [value];
  if (Array.isArray(value)) return value.flatMap(stringsOf);
  if (value && typeof value === "object") return Object.values(value).flatMap(stringsOf);
  return [];
}

/** The sample with a line discount, a price with VAT, a legal note and a second line. */
async function richSample(): Promise<PrintInput> {
  const sample = await loadPrintSample();
  const [first, ...rest] = sample.lines;
  if (!first?.money || !sample.money) throw new Error("the sample has no money");
  return {
    ...sample,
    lines: [
      { ...first, quantity: 2, money: { ...first.money, discountBps: 1250, vatIncluded: true } },
      ...rest,
    ],
    money: {
      ...sample.money,
      legalNotes: [
        ...sample.money.legalNotes,
        { it: "Nota legale di prova.", en: "A test legal note." },
      ],
    },
  };
}

describe("one source for the print and the signature screen", () => {
  it("places in the PDF only words the shared content holds, in both languages", async () => {
    const template = await loadPrintTemplate();
    const rich = await richSample();
    for (const language of ["it", "en"] as const) {
      const input = { ...rich, language };
      const content = printContent(template, input);
      const held = stringsOf(content).map((text) => text.replace(/\s+/g, " "));
      const layout = layoutQuote(template, input, measure);
      const footer = Math.max(...layout.ops.map((op) => ("y" in op ? op.y : 0)));
      const placed = layout.ops.flatMap((op) =>
        op.op === "text" && op.y !== footer ? [op.text.trim()] : [],
      );
      expect(placed.length).toBeGreaterThan(20);
      const missing = placed.filter((text) => !held.some((value) => value.includes(text)));
      expect(missing, language).toEqual([]);
      // The fields the screen once lacked are in the content.
      expect(content.lines[0]).toMatchObject({ quantity: "2" });
      expect(content.lines[0]?.discount).toMatch(/12,5|12\.5/);
      expect(content.lines[0]?.vat).toBeTruthy();
      expect(content.lines[0]?.unit).toBeTruthy();
      expect(content.notes.join(" ")).toContain(
        language === "it" ? "Nota legale di prova." : "A test legal note.",
      );
    }
  });
});
