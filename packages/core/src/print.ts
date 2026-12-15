// SPDX-License-Identifier: AGPL-3.0-only
// The quote print (S38). A quote revision prints as an A4 PDF from the CC0
// template of Vendite (plugins/vendite/content/print/quote.json), which holds
// the page, the type sizes, the colours and every printed label. The layout
// is computed first, as a list of placed texts and rules, then drawn with
// pdfkit (MIT). Nothing here reads a clock, a random source, the locale of
// the machine or a tax pack: the same input gives the same layout and the
// same bytes. The document date, the font subsets and the PDF file id come
// from the input, and the streams are not compressed, so the bytes do not
// depend on the zlib build of the server either.
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  admitContentValue,
  type PRINT_LABEL_KEYS,
  type PRINT_LANGUAGES,
  PRINT_SAMPLE_SCHEMA,
  PRINT_TEMPLATE_SCHEMA,
} from "@weft/license-check";
import PDFDocument from "pdfkit";
import { officialPluginPath } from "./plugin-integrity/index.ts";
import { divRoundHalfUp } from "./tax.ts";

export type PrintLanguage = (typeof PRINT_LANGUAGES)[number];
export type PrintLabel = (typeof PRINT_LABEL_KEYS)[number];
export type PrintRule = "none" | "before_tax" | "after_tax";

export const PRINT_TEMPLATE_PATH = "print/quote.json";
export const PRINT_SAMPLE_PATH = "print/sample-quote.json";

export interface PrintTemplate {
  readonly templateId: string;
  readonly version: number;
  readonly marginMm: number;
  readonly fontSize: {
    readonly title: number;
    readonly heading: number;
    readonly body: number;
    readonly small: number;
  };
  readonly colour: { readonly text: string; readonly muted: string; readonly rule: string };
  readonly labels: Readonly<Record<PrintLanguage, Readonly<Record<PrintLabel, string>>>>;
}

export interface PrintFonts {
  readonly regular: Buffer;
  readonly bold: Buffer;
}

/** One line as printed. A line without money is text only. */
export interface PrintLine {
  readonly text: string;
  readonly quantity: number;
  readonly money: {
    readonly unitMinor: bigint;
    readonly vatIncluded: boolean;
    readonly rateBps: number;
    readonly discountBps: number;
    readonly netMinor: bigint;
    readonly grossMinor: bigint;
  } | null;
}

/** The money of the document, from the quote's own snapshot. */
export interface PrintMoney {
  readonly currency: string;
  readonly regime: string;
  readonly version: string;
  readonly rule: PrintRule;
  readonly discountBps: number;
  readonly legalNotes: readonly { readonly en: string; readonly it: string }[];
  /** Taxable and VAT per rate, after a final discount when there is one. */
  readonly rates: readonly {
    readonly rateBps: number;
    readonly netMinor: bigint;
    readonly vatMinor: bigint;
  }[];
  readonly netMinor: bigint;
  readonly vatMinor: bigint;
  /** The total including VAT before a final discount. */
  readonly grossMinor: bigint;
  /** The total due: the gross less a final discount. */
  readonly payableMinor: bigint;
}

export interface PrintInput {
  readonly language: PrintLanguage;
  readonly company: { readonly name: string; readonly details: string };
  /** The terms of sale box. Empty prints nothing. */
  readonly terms: string;
  readonly contact: string;
  readonly number: string;
  readonly revision: number;
  /** The company-local date of the revision, YYYY-MM-DD. */
  readonly date: string;
  readonly title: string;
  readonly lines: readonly PrintLine[];
  /** Null for a quote saved before prices (S35): its lines print without totals. */
  readonly money: PrintMoney | null;
}

export type PrintFont = "regular" | "bold";

/** One placed piece of the layout, in points from the top left of its page. */
export type PrintOp =
  | {
      readonly op: "text";
      readonly page: number;
      readonly x: number;
      readonly y: number;
      readonly width: number;
      readonly text: string;
      readonly font: PrintFont;
      readonly size: number;
      readonly colour: string;
      readonly align: "left" | "right";
      /** Wraps within the width when true; one line otherwise. */
      readonly wrap: boolean;
    }
  | {
      readonly op: "rule";
      readonly page: number;
      readonly x: number;
      readonly y: number;
      readonly width: number;
      readonly colour: string;
    };

export interface PrintLayout {
  readonly pages: number;
  readonly ops: readonly PrintOp[];
}

export class PrintTemplateError extends Error {
  constructor(problem: string) {
    super(`the print template is refused: ${problem}`);
    this.name = "PrintTemplateError";
  }
}

const A4 = { width: 595.28, height: 841.89 } as const;
const POINTS_PER_MM = 72 / 25.4;
const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

/** Parses a template document after the licence gate's own schema admitted it. */
export function printTemplateOf(value: unknown): PrintTemplate {
  const problem = admitContentValue(value, PRINT_TEMPLATE_PATH);
  if (problem !== undefined) throw new PrintTemplateError(problem);
  const document = value as Record<string, unknown> & {
    schema: string;
    template_id: string;
    version: number;
    margin_mm: number;
    font_size: PrintTemplate["fontSize"];
    colour: PrintTemplate["colour"];
    labels: PrintTemplate["labels"];
  };
  if (document.schema !== PRINT_TEMPLATE_SCHEMA) throw new PrintTemplateError("schema");
  return Object.freeze({
    templateId: document.template_id,
    version: document.version,
    marginMm: document.margin_mm,
    fontSize: Object.freeze({ ...document.font_size }),
    colour: Object.freeze({ ...document.colour }),
    labels: Object.freeze({
      en: Object.freeze({ ...document.labels.en }),
      it: Object.freeze({ ...document.labels.it }),
    }),
  });
}

/** The quote template Vendite ships, admitted by its schema. */
export async function loadPrintTemplate(): Promise<PrintTemplate> {
  const file = await officialPluginPath("vendite", "content", ...PRINT_TEMPLATE_PATH.split("/"));
  return printTemplateOf(JSON.parse(await readFile(file, "utf8")) as unknown);
}

/**
 * IBM Plex Sans, regular and bold (OFL-1.1), shipped in the release beside the
 * official plugins: `packages/core/print-fonts` of the folder that holds
 * `plugins/` (WEFT_OFFICIAL_PLUGIN_ROOT when it is set).
 */
export async function loadPrintFonts(): Promise<PrintFonts> {
  const release = dirname(await officialPluginPath("."));
  const directory = join(release, "packages", "core", "print-fonts");
  const [regular, bold] = await Promise.all([
    readFile(join(directory, "IBMPlexSans-Regular.woff")),
    readFile(join(directory, "IBMPlexSans-Bold.woff")),
  ]);
  return { regular, bold };
}

/** "€1,234.56" or "1.234,56 €". No locale data of the machine. */
export function formatMoney(minor: bigint, currency: string, language: PrintLanguage): string {
  const negative = minor < 0n;
  const value = negative ? -minor : minor;
  const units = (value / 100n).toString();
  const cents = (value % 100n).toString().padStart(2, "0");
  const group = language === "it" ? "." : ",";
  const decimal = language === "it" ? "," : ".";
  const grouped = units.replace(/\B(?=(\d{3})+(?!\d))/g, group);
  const amount = `${grouped}${decimal}${cents}`;
  const sign = negative ? "-" : "";
  if (currency === "EUR") return language === "it" ? `${sign}${amount} €` : `${sign}€${amount}`;
  return `${sign}${currency} ${amount}`;
}

/** Basis points as a percentage: 2000 is "20%", 550 is "5,5%" or "5.5%". */
export function formatPercent(bps: number, language: PrintLanguage): string {
  const whole = Math.trunc(bps / 100);
  const rest = String(bps % 100)
    .padStart(2, "0")
    .replace(/0+$/, "");
  const decimal = language === "it" ? "," : ".";
  return rest === "" ? `${whole}%` : `${whole}${decimal}${rest}%`;
}

/** "15/03/2027" or "15 Mar 2027" from "2027-03-15". */
export function formatDate(date: string, language: PrintLanguage): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) return date;
  const [, year, month, day] = match;
  if (language === "it") return `${day}/${month}/${year}`;
  return `${Number(day)} ${MONTHS[Number(month) - 1] ?? month} ${year}`;
}

function fill(label: string, values: Readonly<Record<string, string>>): string {
  return label.replace(/\{([a-z]+)\}/g, (token, name: string) => values[name] ?? token);
}

/** Box text as printed: newlines kept, ends and line ends trimmed. */
export function boxText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trim();
}

/**
 * Places every piece of the quote on A4 pages. `measure` gives the height of
 * a wrapped text; the renderer passes pdfkit's own measure, so the layout and
 * the drawing agree.
 */
export function layoutQuote(
  template: PrintTemplate,
  input: PrintInput,
  measure: (text: string, font: PrintFont, size: number, width: number) => number,
): PrintLayout {
  const words = template.labels[input.language];
  const language = input.language;
  const size = template.fontSize;
  const colour = template.colour;
  const margin = template.marginMm * POINTS_PER_MM;
  const left = margin;
  const right = A4.width - margin;
  const width = right - left;
  const top = margin;
  // The footer keeps two small lines at the bottom of each page.
  const bottom = A4.height - margin - size.small * 3;
  const ops: PrintOp[] = [];
  let page = 1;
  let y = top;
  const money = input.money;
  const currency = money?.currency ?? "EUR";
  const amount = (minor: bigint) => formatMoney(minor, currency, language);
  const percent = (bps: number) => formatPercent(bps, language);

  const text = (
    value: string,
    x: number,
    at: number,
    w: number,
    font: PrintFont,
    points: number,
    tone: string,
    align: "left" | "right" = "left",
    wrap = false,
  ) => {
    ops.push({
      op: "text",
      page,
      x,
      y: at,
      width: w,
      text: value,
      font,
      size: points,
      colour: tone,
      align,
      wrap,
    });
  };
  const rule = (at: number) => {
    ops.push({ op: "rule", page, x: left, y: at, width, colour: colour.rule });
  };
  const lineHeight = (points: number) => points * 1.35;
  const height = (value: string, font: PrintFont, points: number, w: number) =>
    Math.max(lineHeight(points), measure(value, font, points, w));
  const newPage = () => {
    page += 1;
    y = top;
  };
  const room = (needed: number) => {
    if (y + needed > bottom) newPage();
  };

  // Header: the company on the left, the document on the right.
  const half = width * 0.55;
  const side = width - half - 12;
  const sideX = left + half + 12;
  let leftY = y;
  text(input.company.name, left, leftY, half, "bold", size.heading, colour.text, "left", true);
  leftY += height(input.company.name, "bold", size.heading, half);
  const details = boxText(input.company.details);
  if (details !== "") {
    text(details, left, leftY, half, "regular", size.small, colour.muted, "left", true);
    leftY += height(details, "regular", size.small, half);
  }
  let rightY = y;
  text(words.title, sideX, rightY, side, "bold", size.title, colour.text, "right");
  rightY += lineHeight(size.title) + 2;
  text(
    `${words.number} ${input.number}`,
    sideX,
    rightY,
    side,
    "bold",
    size.body,
    colour.text,
    "right",
  );
  rightY += lineHeight(size.body);
  text(
    fill(words.revision, { n: String(input.revision) }),
    sideX,
    rightY,
    side,
    "regular",
    size.body,
    colour.text,
    "right",
  );
  rightY += lineHeight(size.body);
  text(
    `${words.date} ${formatDate(input.date, language)}`,
    sideX,
    rightY,
    side,
    "regular",
    size.body,
    colour.text,
    "right",
  );
  rightY += lineHeight(size.body);
  y = Math.max(leftY, rightY) + 14;

  // The customer and the subject.
  text(words.to, left, y, width, "regular", size.small, colour.muted);
  y += lineHeight(size.small);
  text(input.contact, left, y, width, "bold", size.body, colour.text, "left", true);
  y += height(input.contact, "bold", size.body, width);
  text(input.title, left, y, width, "regular", size.body, colour.text, "left", true);
  y += height(input.title, "regular", size.body, width) + 12;

  // The lines.
  const columns = { quantity: 34, unit: 82, discount: 52, vat: 40, total: 82 };
  const numbersWidth =
    columns.quantity + columns.unit + columns.discount + columns.vat + columns.total;
  const itemWidth = width - numbersWidth - 8;
  const xQuantity = left + itemWidth + 8;
  const xUnit = xQuantity + columns.quantity;
  const xDiscount = xUnit + columns.unit;
  const xVat = xDiscount + columns.discount;
  const xTotal = xVat + columns.vat;
  const head = (label: string, x: number, w: number, align: "left" | "right") => {
    text(label, x, y, w, "bold", size.small, colour.muted, align);
  };
  const header = () => {
    head(words.item, left, itemWidth, "left");
    head(words.quantity, xQuantity, columns.quantity, "right");
    head(words.unit_price, xUnit, columns.unit, "right");
    head(words.discount, xDiscount, columns.discount, "right");
    head(words.vat_rate, xVat, columns.vat, "right");
    head(words.line_total, xTotal, columns.total, "right");
    y += lineHeight(size.small) + 2;
    rule(y);
    y += 4;
  };
  const cell = (value: string, x: number, w: number) => {
    text(value, x, y, w, "regular", size.body, colour.text, "right");
  };
  room(lineHeight(size.small) * 2 + lineHeight(size.body) * 2);
  header();
  for (const line of input.lines) {
    const textHeight = height(line.text, "regular", size.body, itemWidth);
    const rowHeight = Math.max(
      textHeight,
      line.money ? lineHeight(size.body) + lineHeight(size.small) : lineHeight(size.body),
    );
    if (y + rowHeight > bottom) {
      newPage();
      header();
    }
    text(line.text, left, y, itemWidth, "regular", size.body, colour.text, "left", true);
    cell(String(line.quantity), xQuantity, columns.quantity);
    if (line.money) {
      const m = line.money;
      cell(amount(m.unitMinor), xUnit, columns.unit);
      text(
        m.vatIncluded ? words.vat_included : words.vat_excluded,
        xUnit,
        y + lineHeight(size.body),
        columns.unit,
        "regular",
        size.small,
        colour.muted,
        "right",
      );
      if (m.discountBps > 0) cell(percent(m.discountBps), xDiscount, columns.discount);
      cell(percent(m.rateBps), xVat, columns.vat);
      cell(amount(m.vatIncluded ? m.grossMinor : m.netMinor), xTotal, columns.total);
    }
    y += rowHeight + 4;
  }
  rule(y);
  y += 10;

  if (money) {
    // VAT by rate, then the totals, on the right.
    const labelWidth = 150;
    const valueWidth = 90;
    const xValue = right - valueWidth;
    const xLabel = xValue - labelWidth - 8;
    const row = (label: string, value: string, font: PrintFont = "regular") => {
      room(lineHeight(size.body));
      text(label, xLabel, y, labelWidth, font, size.body, colour.text, "right");
      text(value, xValue, y, valueWidth, font, size.body, colour.text, "right");
      y += lineHeight(size.body);
    };
    room(lineHeight(size.small) * 2 + lineHeight(size.body) * (money.rates.length * 2 + 5));
    text(
      words.rate_heading,
      xLabel,
      y,
      labelWidth + 8 + valueWidth,
      "bold",
      size.small,
      colour.muted,
      "right",
    );
    y += lineHeight(size.small);
    for (const rate of money.rates) {
      row(`${words.taxable} ${percent(rate.rateBps)}`, amount(rate.netMinor));
      row(`${words.vat} ${percent(rate.rateBps)}`, amount(rate.vatMinor));
    }
    y += 6;
    row(words.total_net, amount(money.netMinor));
    row(words.total_vat, amount(money.vatMinor));
    const discounted = money.payableMinor !== money.grossMinor;
    row(words.total_gross, amount(money.grossMinor), discounted ? "regular" : "bold");
    if (discounted) {
      row(
        fill(words.document_discount, { percent: percent(money.discountBps) }),
        amount(money.payableMinor - money.grossMinor),
      );
      row(words.payable, amount(money.payableMinor), "bold");
    }
    y += 10;

    // How the discount and the VAT were computed, and the pack's notes as
    // the snapshot froze them.
    const notes: string[] = [];
    if (money.rule === "none") notes.push(words.rule_none);
    else if (money.discountBps > 0) {
      notes.push(
        fill(money.rule === "before_tax" ? words.rule_before_tax : words.rule_after_tax, {
          percent: percent(money.discountBps),
        }),
      );
    }
    notes.push(fill(words.regime, { regime: money.regime, version: money.version }));
    for (const note of money.legalNotes) notes.push(note[language]);
    for (const note of notes) {
      const h = height(note, "regular", size.small, width);
      room(h);
      text(note, left, y, width, "regular", size.small, colour.muted, "left", true);
      y += h + 2;
    }
    y += 8;
  }

  // The terms of sale: only what the company wrote, nothing when the box is empty.
  const terms = boxText(input.terms);
  if (terms !== "") {
    room(lineHeight(size.heading) + lineHeight(size.body) * 2 + 8);
    rule(y);
    y += 6;
    text(words.terms, left, y, width, "bold", size.heading, colour.text);
    y += lineHeight(size.heading) + 2;
    for (const line of terms.split("\n")) {
      if (line === "") {
        y += lineHeight(size.body) / 2;
        continue;
      }
      const h = height(line, "regular", size.body, width);
      room(h);
      text(line, left, y, width, "regular", size.body, colour.text, "left", true);
      y += h;
    }
  }

  // The footer of each page: the number, the revision and the page count.
  const pages = page;
  const footerY = A4.height - margin - lineHeight(size.small);
  for (let n = 1; n <= pages; n += 1) {
    ops.push({ op: "rule", page: n, x: left, y: footerY - 4, width, colour: colour.rule });
    ops.push({
      op: "text",
      page: n,
      x: left,
      y: footerY,
      width: width / 2,
      text: `${input.number} · ${fill(words.revision, { n: String(input.revision) })}`,
      font: "regular",
      size: size.small,
      colour: colour.muted,
      align: "left",
      wrap: false,
    });
    ops.push({
      op: "text",
      page: n,
      x: left + width / 2,
      y: footerY,
      width: width / 2,
      text: fill(words.page, { page: String(n), pages: String(pages) }),
      font: "regular",
      size: size.small,
      colour: colour.muted,
      align: "right",
      wrap: false,
    });
  }
  return { pages, ops };
}

/** The layout and the PDF bytes of one quote print. */
export async function renderQuotePdf(
  template: PrintTemplate,
  fonts: PrintFonts,
  input: PrintInput,
): Promise<{ readonly layout: PrintLayout; readonly bytes: Buffer }> {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(input.date)
    ? new Date(`${input.date}T00:00:00Z`)
    : new Date(0);
  const page = { size: [A4.width, A4.height], margin: 0 };
  const doc = new PDFDocument({
    ...page,
    compress: false,
    autoFirstPage: false,
    pdfVersion: "1.7",
    // The bundled regular face is the default font, so pdfkit opens no file of its own.
    font: fonts.regular as unknown as string,
    info: {
      Title: `${template.labels[input.language].title} ${input.number}`,
      Producer: "Weft",
      Creator: "Weft",
      CreationDate: date,
      ModDate: date,
    },
  });
  doc.registerFont("regular", fonts.regular);
  doc.registerFont("bold", fonts.bold);
  const chunks: Buffer[] = [];
  const finished = new Promise<Buffer>((resolve, reject) => {
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });
  doc.addPage(page);
  const layout = layoutQuote(template, input, (value, font, points, width) =>
    doc.font(font).fontSize(points).heightOfString(value, { width, lineGap: 0 }),
  );
  for (let n = 1; n <= layout.pages; n += 1) {
    if (n > 1) doc.addPage(page);
    for (const op of layout.ops) {
      if (op.page !== n) continue;
      if (op.op === "rule") {
        doc
          .save()
          .lineWidth(0.6)
          .strokeColor(op.colour)
          .moveTo(op.x, op.y)
          .lineTo(op.x + op.width, op.y)
          .stroke()
          .restore();
        continue;
      }
      if (op.text === "") continue;
      doc.font(op.font).fontSize(op.size).fillColor(op.colour).text(op.text, op.x, op.y, {
        width: op.width,
        align: op.align,
        lineGap: 0,
        lineBreak: op.wrap,
      });
    }
  }
  doc.end();
  return { layout, bytes: await finished };
}

interface SampleDocument {
  readonly schema: string;
  readonly language: PrintLanguage;
  readonly company: { readonly name: string; readonly details: string };
  readonly terms: string;
  readonly contact: string;
  readonly number: string;
  readonly revision: number;
  readonly date: string;
  readonly title: string;
  readonly rule: PrintRule;
  readonly discount_bps: number;
  readonly legal_notes: readonly { readonly en: string; readonly it: string }[];
  readonly lines: readonly {
    readonly text: string;
    readonly quantity: number;
    readonly unit_minor: number;
    readonly vat_included: boolean;
    readonly rate_bps: number;
    readonly discount_bps: number;
  }[];
}

function halfUp(numerator: bigint, denominator: bigint): bigint {
  const value = divRoundHalfUp(numerator, denominator);
  if (value === null) throw new PrintTemplateError("sample amount");
  return value;
}

/**
 * The demo quote Vendite ships beside the template, priced as the database
 * prices a line (S36): the line discount, then a document discount before
 * VAT, then net and VAT by the line's VAT mode, half up. A sample has no
 * final discount on the total.
 */
export function printSampleOf(value: unknown): PrintInput {
  const problem = admitContentValue(value, PRINT_SAMPLE_PATH);
  if (problem !== undefined) throw new PrintTemplateError(problem);
  const sample = value as SampleDocument;
  if (sample.schema !== PRINT_SAMPLE_SCHEMA || sample.rule === "after_tax") {
    throw new PrintTemplateError("sample");
  }
  const rates = new Map<number, { netMinor: bigint; vatMinor: bigint }>();
  const lines: PrintLine[] = sample.lines.map((line) => {
    let lineAmount = halfUp(
      BigInt(line.unit_minor) * BigInt(line.quantity) * BigInt(10000 - line.discount_bps),
      10000n,
    );
    if (sample.rule === "before_tax") {
      lineAmount = halfUp(lineAmount * BigInt(10000 - sample.discount_bps), 10000n);
    }
    const rate = BigInt(line.rate_bps);
    const netMinor = line.vat_included ? halfUp(lineAmount * 10000n, 10000n + rate) : lineAmount;
    const vatMinor = line.vat_included ? lineAmount - netMinor : halfUp(lineAmount * rate, 10000n);
    const group = rates.get(line.rate_bps) ?? { netMinor: 0n, vatMinor: 0n };
    rates.set(line.rate_bps, {
      netMinor: group.netMinor + netMinor,
      vatMinor: group.vatMinor + vatMinor,
    });
    return {
      text: line.text,
      quantity: line.quantity,
      money: {
        unitMinor: BigInt(line.unit_minor),
        vatIncluded: line.vat_included,
        rateBps: line.rate_bps,
        discountBps: line.discount_bps,
        netMinor,
        grossMinor: netMinor + vatMinor,
      },
    };
  });
  const byRate = [...rates.entries()]
    .sort(([a], [b]) => a - b)
    .map(([rateBps, group]) => ({ rateBps, ...group }));
  const netMinor = byRate.reduce((sum, group) => sum + group.netMinor, 0n);
  const vatMinor = byRate.reduce((sum, group) => sum + group.vatMinor, 0n);
  return {
    language: sample.language,
    company: sample.company,
    terms: sample.terms,
    contact: sample.contact,
    number: sample.number,
    revision: sample.revision,
    date: sample.date,
    title: sample.title,
    lines,
    money: {
      currency: "EUR",
      regime: "sample",
      version: "1",
      rule: sample.rule,
      discountBps: sample.discount_bps,
      legalNotes: sample.legal_notes,
      rates: byRate,
      netMinor,
      vatMinor,
      grossMinor: netMinor + vatMinor,
      payableMinor: netMinor + vatMinor,
    },
  };
}

/** The sample record Vendite ships, admitted by its schema. */
export async function loadPrintSample(): Promise<PrintInput> {
  const file = await officialPluginPath("vendite", "content", ...PRINT_SAMPLE_PATH.split("/"));
  return printSampleOf(JSON.parse(await readFile(file, "utf8")) as unknown);
}
