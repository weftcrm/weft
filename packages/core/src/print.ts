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
import * as fontkit from "fontkit";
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
    /** A discount in the currency on the line, instead of the percentage. */
    readonly discountMinor?: bigint;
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
  /** A discount in the currency on the document, instead of the percentage. */
  readonly discountMinor?: bigint;
  /** What the total was lowered by, after every discount. */
  readonly roundingMinor?: bigint;
  readonly legalNotes: readonly { readonly en: string; readonly it: string }[];
  /** Taxable and VAT per rate, after a final discount when there is one. */
  readonly rates: readonly {
    readonly rateBps: number;
    readonly netMinor: bigint;
    readonly vatMinor: bigint;
  }[];
  readonly mode?: never;
  readonly netMinor: bigint;
  readonly vatMinor: bigint;
  /** The total including VAT before a final discount. */
  readonly grossMinor: bigint;
  /** The total due: the gross less a final discount and the rounding. */
  readonly payableMinor: bigint;
}

type IncludedLineMoney = Omit<
  NonNullable<PrintLine["money"]>,
  "rateBps" | "netMinor" | "vatIncluded"
> & { vatIncluded: true; rateBps?: never; netMinor?: never };
type IncludedMoney = Omit<PrintMoney, "mode" | "netMinor" | "vatMinor" | "rates"> & {
  mode: "included_only";
  netMinor?: never;
  vatMinor?: never;
  rates: readonly [];
};
export interface PrintExtras {
  readonly privacy?: string;
  readonly termsVersion?: string;
  readonly privacyVersion?: string;
}

export interface PrintInput extends PrintExtras {
  /** Visible reference of a protected publication. */
  readonly reference?: string;
  readonly language: PrintLanguage;
  readonly company: { readonly name: string; readonly details: string };
  /** The terms of sale box. Empty prints nothing. */
  readonly terms: string;
  /** A legacy copy may have proof or payment details joined to short terms. */
  readonly inlineTerms?: boolean;
  /** Payment instructions alongside the balance when terms have their own pages. */
  readonly bank?: string;
  readonly evidence?: { readonly heading: string; readonly body: string };
  readonly contact: string;
  readonly number: string;
  /** The name in `number` is a label given at import: it prints without the word for a number. */
  readonly labelled?: boolean;
  readonly revision: number;
  /** The company-local date of the revision, YYYY-MM-DD. */
  readonly date: string;
  readonly title: string;
  readonly lines: readonly (Omit<PrintLine, "money"> & {
    money: PrintLine["money"] | IncludedLineMoney;
  })[];
  /** Null for a quote saved before prices (S35): its lines print without totals. */
  readonly money: PrintMoney | IncludedMoney | null;
  /** The total of an imported document whose taxes nobody recorded. Only when `money` is null. */
  readonly untaxed?: { readonly currency: string; readonly payableMinor: bigint };
  /** An imported document that says its author was not recorded. */
  readonly authorNotRecorded?: boolean;
  /** Of a copy for payment: what was already received. The amount to pay is then what is still due. */
  readonly received?: bigint;
}

/** The template has no word for a payment. */
const PAYMENT_WORDS = {
  en: { total: "Document total", received: "Received", due: "Balance due" },
  it: { total: "Totale del documento", received: "Ricevuto", due: "Residuo da pagare" },
} as const;

/** The template has no word for what only an imported document can say. */
const IMPORTED_WORDS = {
  en: {
    label: "label given at import",
    taxes: "Taxes not recorded",
    author: "Author not recorded",
  },
  it: {
    label: "etichetta data all'importazione",
    taxes: "Imposte non registrate",
    author: "Autore non registrato",
  },
} as const;

/** The number of a document, or its label with the words that keep it apart from a number. */
export function documentName(
  item: { readonly number?: string | null; readonly label?: string | null },
  language: PrintLanguage,
): string {
  return item.label ? `${item.label} (${IMPORTED_WORDS[language].label})` : (item.number ?? "");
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

/** Measures the width in points of one line of text. */
export type PrintMeasure = (text: string, font: PrintFont, size: number) => number;

const SOFT_HYPHEN = "\u00ad";

/**
 * The printed text of a line that ends inside a word. A soft hyphen shows only
 * where it breaks a word. Everywhere else the fonts draw it as nothing. Lines
 * are measured and drawn with this text, so the hyphen counts in the width.
 */
function brokenLine(line: string): string {
  return line.replace(/(?<=[^\s\u00ad])\u00ad+$/, "-");
}

/**
 * Where a word whose first `end` characters fit a line breaks: there, or
 * before the last letter when the hyphen a soft hyphen shows does not fit.
 */
function wordBreak(chars: readonly string[], end: number, fits: (line: string) => boolean): number {
  let at = end;
  while (chars[at - 1] === SOFT_HYPHEN) {
    const line = chars.slice(0, at).join("");
    if (fits(brokenLine(line))) return at;
    while (chars[at - 1] === SOFT_HYPHEN) at -= 1;
    at -= 1;
    // Not even one letter fits with its hyphen.
    if (!/[^\s\u00ad]/.test(chars.slice(0, Math.max(at, 0)).join(""))) return end;
  }
  return at;
}

/**
 * Breaks a text into lines no wider than `width`: at the line breaks it
 * holds, between words, and inside a word too long for a line. Every
 * character is kept, except that a soft hyphen breaking a word becomes a
 * hyphen. An empty paragraph is an empty line.
 */
export function wrapLines(
  value: string,
  font: PrintFont,
  size: number,
  width: number,
  measure: PrintMeasure,
): string[] {
  const out: string[] = [];
  const fits = (line: string) => measure(line.trimEnd(), font, size) <= width;
  for (const paragraph of value.split("\n")) {
    let line = "";
    for (const word of paragraph.split(/(?<= )/)) {
      const joined = line + word;
      if (fits(joined)) {
        line = joined;
        continue;
      }
      if (line !== "") out.push(line.trimEnd());
      line = "";
      // A word longer than a line breaks between its characters.
      for (const char of word) {
        // A soft hyphen stays with the letter before it.
        if (line !== "" && char !== SOFT_HYPHEN && !fits(line + char)) {
          const chars = [...line];
          const at = wordBreak(chars, chars.length, fits);
          out.push(brokenLine(chars.slice(0, at).join("")).trimEnd());
          line = chars.slice(at).join("");
        }
        line += char;
      }
    }
    out.push(line.trimEnd());
  }
  return out;
}

/** One line of the document, every figure formatted as printed. */
export interface PrintContentLine {
  readonly text: string;
  readonly quantity: string;
  /** Null for a line saved before prices. */
  readonly unit: string | null;
  /** Whether the unit price includes VAT, in words. */
  readonly mode: string | null;
  readonly discount: string | null;
  readonly vat: string | null;
  readonly total: string | null;
}

/**
 * Everything a quote document says, formatted for its language: the print
 * lays it out on A4 and the signature screen (S93) shows it, so both read
 * one source and the customer sees every amount, rate, note and term the
 * signed copy holds.
 */
export interface PrintContent {
  readonly language: PrintLanguage;
  readonly heading: string;
  readonly number: string;
  readonly revision: string;
  readonly date: string;
  readonly company: string;
  readonly details: string;
  readonly to: string;
  readonly contact: string;
  readonly title: string;
  readonly columns: {
    readonly item: string;
    readonly quantity: string;
    readonly unit: string;
    readonly discount: string;
    readonly vat: string;
    readonly total: string;
  };
  readonly lines: readonly PrintContentLine[];
  /** Null without prices. */
  readonly sums: {
    readonly heading: string;
    readonly rows: readonly {
      readonly label: string;
      readonly value: string;
      readonly bold: boolean;
      readonly gap: boolean;
    }[];
  } | null;
  /** The discount rule, the tax regime and its legal notes. */
  readonly notes: readonly string[];
  readonly termsHeading: string;
  readonly privacyHeading?: string;
  readonly privacy?: string;
  /** Empty prints nothing. */
  readonly terms: string;
}

function sectionHeading(title: string, version?: string) {
  return version ? `${title} · ${version}` : title;
}

function privacyHeading(language: PrintLanguage, version?: string) {
  return sectionHeading(
    language === "it" ? "Informativa sulla privacy" : "Privacy notice",
    version,
  );
}

export function printContent(template: PrintTemplate, input: PrintInput): PrintContent {
  const words = template.labels[input.language];
  const language = input.language;
  const money = input.money;
  const included = money?.mode === "included_only";
  const currency = (money ?? input.untaxed)?.currency ?? "EUR";
  const amount = (minor: bigint) => formatMoney(minor, currency, language);
  const percent = (bps: number) => formatPercent(bps, language);
  let sums: PrintContent["sums"] = null;
  const notes: string[] = [];
  if (money) {
    // With a final discount after tax, the net and the tax above are already
    // discounted: the gross is the total before that discount.
    const rounding = money.roundingMinor ?? 0n;
    const lowered = money.payableMinor !== money.grossMinor;
    const discounted = money.payableMinor + rounding !== money.grossMinor;
    const rows: { label: string; value: string; bold: boolean; gap: boolean }[] = [];
    if (!included) {
      if (money.netMinor === undefined || money.vatMinor === undefined)
        throw Error("missing tax breakdown");
      for (const rate of money.rates) {
        rows.push({
          label: `${words.taxable} ${percent(rate.rateBps)}`,
          value: amount(rate.netMinor),
          bold: false,
          gap: false,
        });
        rows.push({
          label: `${words.vat} ${percent(rate.rateBps)}`,
          value: amount(rate.vatMinor),
          bold: false,
          gap: false,
        });
      }
      rows.push({ label: words.total_net, value: amount(money.netMinor), bold: false, gap: true });
      rows.push({ label: words.total_vat, value: amount(money.vatMinor), bold: false, gap: false });
    }
    rows.push({
      label: discounted ? words.total_before_discount : words.total_gross,
      value: amount(money.grossMinor),
      bold: !lowered,
      gap: false,
    });
    if (discounted) {
      rows.push({
        label: money.discountMinor
          ? words.document_discount_amount
          : fill(words.document_discount, { percent: percent(money.discountBps) }),
        value: amount(money.payableMinor + rounding - money.grossMinor),
        bold: false,
        gap: false,
      });
    }
    if (rounding) {
      rows.push({ label: words.rounding, value: amount(-rounding), bold: false, gap: false });
    }
    if (lowered) {
      rows.push({
        label: words.payable,
        value: amount(money.payableMinor),
        bold: true,
        gap: false,
      });
    }
    sums = {
      heading: included
        ? language === "it"
          ? "Imposte incluse"
          : "Taxes included"
        : words.rate_heading,
      rows,
    };
    // How the discount and the tax were computed, as the snapshot froze
    // them: the document discount rule is printed even at 0%.
    if (included) {
      if (money.rule === "before_tax" && (money.discountMinor || money.discountBps)) {
        const value = money.discountMinor
          ? amount(money.discountMinor)
          : percent(money.discountBps);
        notes.push(
          language === "it"
            ? `Sconto documento sulle righe · ${value}`
            : `Document discount on lines · ${value}`,
        );
      }
    } else if (money.rule === "none") notes.push(words.rule_none);
    else if (money.discountMinor) {
      notes.push(
        fill(
          money.rule === "before_tax" ? words.rule_before_tax_amount : words.rule_after_tax_amount,
          { amount: amount(money.discountMinor) },
        ),
      );
    } else {
      notes.push(
        fill(money.rule === "before_tax" ? words.rule_before_tax : words.rule_after_tax, {
          percent: percent(money.discountBps),
        }),
      );
    }
    if (!included && rounding) notes.push(fill(words.rule_rounding, { amount: amount(rounding) }));
    if (!included) notes.push(fill(words.regime, { regime: money.regime, version: money.version }));
    for (const note of money.legalNotes) {
      if (!included || note[language] !== sums.heading) notes.push(note[language]);
    }
  } else if (input.untaxed) {
    const value = amount(input.untaxed.payableMinor);
    sums = {
      heading: IMPORTED_WORDS[language].taxes,
      rows: [{ label: words.total_gross, value, bold: true, gap: false }],
    };
  }
  if (input.received) {
    const total = (money ?? input.untaxed)?.payableMinor;
    const last = sums?.rows.at(-1);
    if (!sums || !last || total === undefined) throw new Error("missing total");
    const paid = PAYMENT_WORDS[language];
    const row = (label: string, minor: bigint, bold: boolean) => ({
      label,
      value: amount(minor),
      bold,
      gap: false,
    });
    sums = {
      ...sums,
      rows: [
        ...sums.rows.slice(0, -1),
        { ...last, label: paid.total, bold: false },
        row(paid.received, -input.received, false),
        row(paid.due, total - input.received, true),
      ],
    };
  }
  if (input.authorNotRecorded) notes.push(IMPORTED_WORDS[language].author);
  return {
    language,
    heading: words.title,
    number: input.labelled ? input.number : `${words.number} ${input.number}`,
    revision: fill(words.revision, { n: String(input.revision) }),
    date: `${words.date} ${formatDate(input.date, language)}`,
    company: input.company.name,
    details: boxText(input.company.details),
    to: words.to,
    contact: input.contact,
    title: input.title,
    columns: {
      item: words.item,
      quantity: words.quantity,
      unit: words.unit_price,
      discount: words.discount,
      vat: included ? "" : words.vat_rate,
      total: words.line_total,
    },
    lines: input.lines.map((line) => {
      const m = line.money;
      return {
        text: line.text,
        quantity: String(line.quantity),
        unit: m ? amount(m.unitMinor) : null,
        mode: m && !included ? (m.vatIncluded ? words.vat_included : words.vat_excluded) : null,
        discount: m?.discountMinor
          ? amount(m.discountMinor)
          : m && m.discountBps > 0
            ? percent(m.discountBps)
            : null,
        vat: !included && m?.rateBps !== undefined ? percent(m.rateBps) : null,
        total: m ? amount(m.vatIncluded ? m.grossMinor : m.netMinor) : null,
      };
    }),
    sums,
    notes,
    termsHeading: sectionHeading(words.terms, input.termsVersion),
    ...(input.privacy
      ? {
          privacyHeading: privacyHeading(language, input.privacyVersion),
          privacy: boxText(input.privacy),
        }
      : {}),
    terms: boxText(input.terms),
  };
}

/** Everything that could already be saved keeps the original inline layout. */
export const INLINE_TERMS_MAX = 4000;
export function separateSections(input: PrintInput): boolean {
  return !input.inlineTerms && (!!input.privacy || !!input.termsVersion || longTerms(input.terms));
}

export function longTerms(value: string): boolean {
  return [...value].length > INLINE_TERMS_MAX;
}

/**
 * Measure only a line at a time. PDFKit caches each measured word, so measuring
 * every prefix of an unbroken paragraph could retain millions of glyphs.
 * Find the longest fitting prefix and prefer its last word boundary.
 */
function appendixLines(value: string, width: number, measure: (line: string) => number): string[] {
  const lines: string[] = [];
  for (const paragraph of value.split("\n")) {
    if (!paragraph) {
      lines.push("");
      continue;
    }
    const chars = [...paragraph];
    let start = 0;
    while (start < chars.length) {
      const slice = (end: number) => chars.slice(start, end).join("");
      let low = start + 1;
      let high = Math.min(start + 128, chars.length);
      let measured = measure(slice(high));
      while (measured <= width && high < chars.length) {
        low = high;
        high = Math.min(start + (high - start) * 2, chars.length);
        measured = measure(slice(high));
      }
      if (measured <= width) low = high;
      // Try the proportional estimate first. Fall back to bisection when
      // character widths vary enough to throw the estimate off.
      const predict = (end: number) => start + Math.floor(((end - start) * width) / measured);
      let estimate = predict(high);
      for (let trial = 0; high - low > 1; trial++) {
        const mid =
          trial < 3 && estimate > low && estimate < high ? estimate : Math.floor((low + high) / 2);
        measured = measure(slice(mid));
        if (measured <= width) low = mid;
        else high = mid;
        estimate = predict(mid);
        if (estimate === low) estimate++;
      }
      // A soft hyphen stays with the letter before it.
      while (chars[low] === SOFT_HYPHEN) low++;
      let line: string | undefined;
      if (low < chars.length && chars[low] !== " ") {
        const space = chars.slice(start, low).lastIndexOf(" ");
        if (space > 0) low = start + space + 1;
        else if (/\S/.test(chars[low] ?? "")) {
          const fits = (value: string) => measure(value) <= width;
          low = start + wordBreak(chars.slice(start, low), low - start, fits);
          line = brokenLine(slice(low));
        }
      }
      lines.push((line ?? slice(low)).trimEnd());
      start = low;
      while (chars[start] === " ") start++;
    }
  }
  return lines;
}

/** The host lays out the same A4 sections after a quote or a plugin's order. */
function appendixPages(template: PrintTemplate, value: string, measure: PrintMeasure) {
  const margin = template.marginMm * POINTS_PER_MM;
  const width = A4.width - 2 * margin;
  const size = template.fontSize;
  const footer = A4.height - margin - size.small * 1.35;
  const top = margin + size.heading * 1.35 + 8;
  const step = size.body * 1.35;
  const capacity = Math.max(1, Math.floor((footer - 8 - top) / step));
  const rows = appendixLines(value, width, (line) => measure(line, "regular", size.body));
  const pages: string[][] = [];
  for (let start = 0; start < rows.length; ) {
    let end = Math.min(start + capacity, rows.length);
    // Plain text has no heading style. Keep a numbered article heading
    // and the first line below it together, including a separating blank.
    if (end < rows.length) {
      let last = end - 1;
      while (last > start && !rows[last]) last--;
      if (last > start && /^(?:art(?:icolo|icle)?\.?|§)\s*\d+/i.test(rows[last]!.trimStart()))
        end = last;
    }
    pages.push(rows.slice(start, end));
    start = end;
  }
  return { pages, margin, width, top, step, footer };
}

/** PDFKit caches shaped words for the lifetime of a document. Measure long
 * unbroken trial strings without retaining each prefix and all its glyphs.
 * An explicit empty feature list still uses the default font features. */
function pdfMeasure(doc: PDFKit.PDFDocument, extended = true): PrintMeasure {
  const widths = new Map<string, number>();
  return (value, font, points) => {
    doc.font(font).fontSize(points);
    if (!extended || !/^\S{32,}$/.test(value)) return doc.widthOfString(value);
    const key = `${font} ${points} ${value}`;
    const known = widths.get(key);
    if (known !== undefined) return known;
    const width = doc.widthOfString(value, { features: [] });
    if (widths.size >= 64) widths.clear();
    widths.set(key, width);
    return width;
  };
}

/** Orders keep the plugin's pages and add the frozen terms on the host. */
export interface OrderTerms extends PrintExtras {
  template: PrintTemplate;
  language: PrintLanguage;
  number: string;
  revision: number;
  terms: string;
}

export function drawOrderTerms(doc: PDFKit.PDFDocument, order: OrderTerms, preceding: number) {
  const { template, language, number, revision, terms } = order;
  const { fontSize: size, colour } = template;
  const words = template.labels[language];
  const measure = pdfMeasure(doc);
  const pages = [
    { heading: sectionHeading(words.terms, order.termsVersion), value: terms },
    { heading: privacyHeading(language, order.privacyVersion), value: order.privacy },
  ].flatMap(({ heading, value }) => {
    if (!value) return [];
    const { pages, ...layout } = appendixPages(template, boxText(value), measure);
    return pages.map((rows) => ({ ...layout, rows, heading }));
  });
  const reference = `${number} · ${fill(words.revision, { n: String(revision) })}`;
  for (const [index, { rows, heading, margin, width, top, step, footer }] of pages.entries()) {
    doc.addPage({ size: "A4", margin: 0 });
    doc.font("bold").fontSize(size.heading);
    doc
      .fontSize(size.heading * Math.min(1, width / doc.widthOfString(heading)))
      .fillColor(colour.text)
      .text(heading, margin, margin, { lineBreak: false });
    doc.font("regular").fontSize(size.body);
    for (const [i, row] of rows.entries()) {
      if (row) doc.text(row, margin, top + i * step, { lineBreak: false });
    }
    const label = fill(words.page, {
      page: String(preceding + index + 1),
      pages: String(preceding + pages.length),
    });
    doc
      .lineWidth(0.6)
      .strokeColor(colour.rule)
      .moveTo(margin, footer - 4)
      .lineTo(margin + width, footer - 4)
      .stroke();
    doc.fontSize(size.small).fillColor(colour.muted);
    const labelWidth = doc.widthOfString(label);
    doc.text(label, margin + width - labelWidth, footer, { lineBreak: false });
    const scale = Math.min(1, (width - labelWidth - 12) / doc.widthOfString(reference));
    doc.fontSize(size.small * scale).text(reference, margin, footer, { lineBreak: false });
  }
}

/**
 * Places every piece of the quote on A4 pages. Each placed text is one line
 * that fits its width: the layout wraps the texts itself and starts a page
 * when a line would cross the footer, so the pages it counts are the pages
 * drawn. An amount wider than its column is set smaller, never cut.
 */
export function layoutQuote(
  template: PrintTemplate,
  input: PrintInput,
  measure: PrintMeasure,
): PrintLayout {
  const words = template.labels[input.language];
  // Every word placed below comes from the content, as the signature screen shows it.
  const content = printContent(template, input);
  const size = template.fontSize;
  const colour = template.colour;
  const margin = template.marginMm * POINTS_PER_MM;
  const left = margin;
  const right = A4.width - margin;
  const width = right - left;
  const top = margin;
  const lineHeight = (points: number) => points * 1.35;
  const footerY = A4.height - margin - lineHeight(size.small);
  // Every line ends above the rule of the footer.
  const bottom = footerY - 8;
  const ops: PrintOp[] = [];
  let page = 1;
  let y = top;

  /** One line at (x, at): set smaller when it is wider than `w`. */
  const text = (
    value: string,
    x: number,
    at: number,
    w: number,
    font: PrintFont,
    points: number,
    tone: string,
    align: "left" | "right" = "left",
  ) => {
    const measured = measure(value, font, points);
    const fitted = measured > w ? Math.floor(((points * w) / measured) * 100) / 100 : points;
    ops.push({
      op: "text",
      page,
      x,
      y: at,
      width: w,
      text: value,
      font,
      size: fitted,
      colour: tone,
      align,
      wrap: false,
    });
  };
  const rule = (at: number) => {
    ops.push({ op: "rule", page, x: left, y: at, width, colour: colour.rule });
  };
  let onNewPage: (() => void) | undefined;
  const newPage = () => {
    page += 1;
    y = top;
    onNewPage?.();
  };
  const room = (needed: number) => {
    if (y + needed > bottom) newPage();
  };
  /** A wrapped text, one line at a time, starting pages as it goes. */
  const block = (
    value: string,
    x: number,
    w: number,
    font: PrintFont,
    points: number,
    tone: string,
  ) => {
    for (const line of wrapLines(value, font, points, w, measure)) {
      room(lineHeight(points));
      if (line !== "") text(line, x, y, w, font, points, tone);
      y += lineHeight(points);
    }
  };
  const widest = (values: readonly string[], font: PrintFont, points: number) =>
    values.reduce((most, value) => Math.max(most, measure(value, font, points)), 0);

  // Header. The document on the right, on the first page only; the company
  // on the left, its details as long as they are.
  const side = width * 0.4;
  const sideX = right - side;
  const half = width - side - 12;
  let rightY = top;
  const sideLine = (value: string, font: PrintFont, points: number) => {
    for (const line of wrapLines(value, font, points, side, measure)) {
      text(line, sideX, rightY, side, font, points, colour.text, "right");
      rightY += lineHeight(points);
    }
  };
  sideLine(content.heading, "bold", size.title);
  rightY += 2;
  sideLine(content.number, "bold", size.body);
  sideLine(content.revision, "regular", size.body);
  sideLine(content.date, "regular", size.body);
  block(content.company, left, half, "bold", size.heading, colour.text);
  if (content.details !== "")
    block(content.details, left, half, "regular", size.small, colour.muted);
  y = (page === 1 ? Math.max(y, rightY) : y) + 14;

  // The customer and the subject.
  room(lineHeight(size.small) + lineHeight(size.body));
  text(content.to, left, y, width, "regular", size.small, colour.muted);
  y += lineHeight(size.small);
  block(content.contact, left, width, "bold", size.body, colour.text);
  block(content.title, left, width, "regular", size.body, colour.text);
  y += 12;

  // The lines. Each column of figures is as wide as its widest figure, up to
  // the room the descriptions need; a figure still too wide is set smaller.
  const heads = content.columns;
  const all = (pick: (line: PrintContentLine) => string | null) =>
    content.lines.flatMap((line) => {
      const value = pick(line);
      return value === null ? [] : [value];
    });
  const column = (header: string, values: readonly string[], least: number) =>
    Math.max(least, widest([header], "bold", size.small), widest(values, "regular", size.body)) + 4;
  const columns = {
    quantity: column(
      heads.quantity,
      all((line) => line.quantity),
      30,
    ),
    unit: column(
      heads.unit,
      all((line) => line.unit),
      Math.max(78, widest([words.vat_included, words.vat_excluded], "regular", size.small)),
    ),
    discount: column(
      heads.discount,
      all((line) => line.discount),
      44,
    ),
    vat: !heads.vat
      ? 0
      : column(
          heads.vat,
          all((line) => line.vat),
          36,
        ),
    total: column(
      heads.total,
      all((line) => line.total),
      78,
    ),
  };
  const leastItem = width * 0.3;
  const figures = columns.quantity + columns.unit + columns.discount + columns.vat + columns.total;
  const squeeze = Math.min(1, (width - leastItem - 8) / figures);
  for (const key of Object.keys(columns) as (keyof typeof columns)[]) {
    columns[key] = Math.floor(columns[key] * squeeze * 100) / 100;
  }
  const itemWidth =
    width - 8 - (columns.quantity + columns.unit + columns.discount + columns.vat + columns.total);
  const xQuantity = left + itemWidth + 8;
  const xUnit = xQuantity + columns.quantity;
  const xDiscount = xUnit + columns.unit;
  const xVat = xDiscount + columns.discount;
  const xTotal = xVat + columns.vat;
  const header = () => {
    const head = (label: string, x: number, w: number, align: "left" | "right") =>
      text(label, x, y, w, "bold", size.small, colour.muted, align);
    head(heads.item, left, itemWidth, "left");
    head(heads.quantity, xQuantity, columns.quantity, "right");
    head(heads.unit, xUnit, columns.unit, "right");
    head(heads.discount, xDiscount, columns.discount, "right");
    if (heads.vat) head(heads.vat, xVat, columns.vat, "right");
    head(heads.total, xTotal, columns.total, "right");
    y += lineHeight(size.small) + 2;
    rule(y);
    y += 4;
  };
  const cell = (value: string, x: number, w: number) => {
    text(value, x, y, w, "regular", size.body, colour.text, "right");
  };
  room(lineHeight(size.small) + 6 + lineHeight(size.body) * 2);
  header();
  onNewPage = header;
  for (const line of content.lines) {
    const rows = wrapLines(line.text, "regular", size.body, itemWidth, measure);
    const priced = line.unit !== null;
    // The figures of a priced line take two lines: the price and its mode.
    room(lineHeight(size.body) + (priced ? lineHeight(size.small) : 0));
    const start = y;
    cell(line.quantity, xQuantity, columns.quantity);
    if (line.unit !== null) {
      cell(line.unit, xUnit, columns.unit);
      text(
        line.mode ?? "",
        xUnit,
        y + lineHeight(size.body),
        columns.unit,
        "regular",
        size.small,
        colour.muted,
        "right",
      );
      if (line.discount !== null) cell(line.discount, xDiscount, columns.discount);
      if (heads.vat) cell(line.vat ?? "", xVat, columns.vat);
      cell(line.total ?? "", xTotal, columns.total);
    }
    const startPage = page;
    for (const [index, row] of rows.entries()) {
      if (index > 0) room(lineHeight(size.body));
      if (row !== "") text(row, left, y, itemWidth, "regular", size.body, colour.text);
      y += lineHeight(size.body);
    }
    if (priced && page === startPage) {
      y = Math.max(y, start + lineHeight(size.body) + lineHeight(size.small));
    }
    y += 4;
  }
  onNewPage = undefined;
  room(10);
  rule(y);
  y += 10;

  const bank = input.bank ? wrapLines(input.bank, "regular", size.body, width, measure) : [];
  const bankHeight = bank.length ? 10 + bank.length * lineHeight(size.body) : 0;
  if (content.sums) {
    // Tax by rate, then the totals, on the right. The amounts take the
    // width of the widest of them.
    const rows = content.sums.rows;
    const valueWidth = Math.min(
      width * 0.45,
      Math.max(
        90,
        widest(
          rows.filter((r) => !r.bold).map((r) => r.value),
          "regular",
          size.body,
        ),
        widest(
          rows.filter((r) => r.bold).map((r) => r.value),
          "bold",
          size.body,
        ),
      ) + 4,
    );
    const xValue = right - valueWidth;
    const labelWidth = Math.min(
      xValue - 8 - left,
      Math.max(
        150,
        widest(
          rows.map((r) => r.label),
          "bold",
          size.body,
        ) + 4,
      ),
    );
    const xLabel = xValue - 8 - labelWidth;
    room(lineHeight(size.small) + lineHeight(size.body) * 2);
    text(
      content.sums.heading,
      xLabel,
      y,
      labelWidth + 8 + valueWidth,
      "bold",
      size.small,
      colour.muted,
      "right",
    );
    y += lineHeight(size.small);
    for (const row of rows) {
      y += row.gap ? 6 : 0;
      room(lineHeight(size.body) + (row === rows.at(-1) ? bankHeight : 0));
      const font: PrintFont = row.bold ? "bold" : "regular";
      text(row.label, xLabel, y, labelWidth, font, size.body, colour.text, "right");
      text(row.value, xValue, y, valueWidth, font, size.body, colour.text, "right");
      y += lineHeight(size.body);
    }
    y += 10;
    if (input.bank) {
      block(input.bank, left, width, "regular", size.body, colour.text);
      y += 8;
    }
    for (const note of content.notes) {
      block(note, left, width, "regular", size.small, colour.muted);
      y += 2;
    }
    y += 8;
  }

  if (input.bank && !content.sums)
    block(input.bank, left, width, "regular", size.body, colour.text);

  if (input.reference) block(input.reference, left, width, "regular", size.small, colour.muted);

  // The terms of sale: only what the company wrote, nothing when the box is empty.
  const terms = content.terms;
  if (separateSections(input)) {
    const section = (heading: string, body: string) => {
      const appendix = appendixPages(template, body, measure);
      for (const rows of appendix.pages) {
        newPage();
        text(heading, left, top, width, "bold", size.heading, colour.text);
        y = appendix.top;
        for (const row of rows) {
          if (row) text(row, left, y, width, "regular", size.body, colour.text);
          y += appendix.step;
        }
      }
    };
    if (terms) section(content.termsHeading, terms);
    if (content.privacy && content.privacyHeading) section(content.privacyHeading, content.privacy);
    if (input.evidence) section(input.evidence.heading, input.evidence.body);
  } else if (terms !== "") {
    room(6 + lineHeight(size.heading) + 2 + lineHeight(size.body));
    rule(y);
    y += 6;
    text(content.termsHeading, left, y, width, "bold", size.heading, colour.text);
    y += lineHeight(size.heading) + 2;
    block(terms, left, width, "regular", size.body, colour.text);
  }

  // The footer of each page: the number, the revision and the page count.
  const pages = page;
  for (let n = 1; n <= pages; n += 1) {
    page = n;
    ops.push({ op: "rule", page: n, x: left, y: footerY - 4, width, colour: colour.rule });
    const pageLabel = fill(words.page, { page: String(n), pages: String(pages) });
    const pageWidth = measure(pageLabel, "regular", size.small) + 4;
    text(
      `${input.number} · ${fill(words.revision, { n: String(input.revision) })}`,
      left,
      footerY,
      width - pageWidth - 8,
      "regular",
      size.small,
      colour.muted,
    );
    text(
      pageLabel,
      right - pageWidth,
      footerY,
      pageWidth,
      "regular",
      size.small,
      colour.muted,
      "right",
    );
  }
  return { pages, ops };
}

/** The characters of a text the print fonts have no glyph for, each once. */
export type PrintCoverage = (value: string) => string[];

/** Each bundled print face is a single font, not a font collection. */
export function openPrintFace(bytes: Buffer): fontkit.Font {
  const face = fontkit.create(bytes);
  if ("fonts" in face) throw new Error("Expected a single print font");
  return face;
}

/** What the bundled faces can print: a character both faces draw. */
export function printCoverage(fonts: PrintFonts): PrintCoverage {
  const faces = [openPrintFace(fonts.regular), openPrintFace(fonts.bold)];
  return (value) => {
    const missing = new Set<string>();
    for (const char of value) {
      if (char === "\n") continue;
      const point = char.codePointAt(0) ?? 0;
      if (!faces.every((face) => face.hasGlyphForCodePoint(point))) missing.add(char);
    }
    return [...missing];
  };
}

/**
 * A printed field. `notes` is the tax regime's name and version and its legal
 * notes, as the snapshot froze them; `labels` is the wording of the template
 * in the print language.
 */
export type PrintField =
  "company" | "details" | "terms" | "contact" | "title" | "number" | "line" | "notes" | "labels";

export class PrintGlyphError extends Error {
  readonly fields: readonly PrintField[];
  readonly characters: readonly string[];

  constructor(fields: readonly PrintField[], characters: readonly string[]) {
    super(`the print fonts have no glyph for some characters of: ${fields.join(", ")}`);
    this.name = "PrintGlyphError";
    this.fields = fields;
    this.characters = characters;
  }
}

/**
 * Refuses an input with a character the print fonts cannot draw: such a
 * character would print as nothing, and the PDF would lose it. Every source of
 * printed text is checked: the quote's fields, the frozen tax notes and the
 * template's wording in the print language.
 */
export function assertPrintable(
  coverage: PrintCoverage,
  template: PrintTemplate,
  input: PrintInput,
): void {
  const fields: PrintField[] = [];
  const characters = new Set<string>();
  const check = (field: PrintField, value: string) => {
    const missing = coverage(value);
    if (missing.length === 0) return;
    if (!fields.includes(field)) fields.push(field);
    for (const char of missing) characters.add(char);
  };
  check("company", input.company.name);
  check("details", input.company.details);
  check("terms", input.terms);
  if (input.termsVersion) check("terms", input.termsVersion);
  if (input.privacy) check("terms", input.privacy);
  if (input.privacyVersion) check("terms", input.privacyVersion);
  if (input.bank) check("terms", input.bank);
  if (input.evidence) {
    check("terms", input.evidence.heading);
    check("terms", input.evidence.body);
  }
  check("contact", input.contact);
  check("title", input.title);
  check("number", input.number);
  for (const line of input.lines) check("line", line.text);
  if (input.money) {
    check("notes", `${input.money.regime} ${input.money.version}`);
    for (const note of input.money.legalNotes) check("notes", note[input.language]);
  }
  for (const label of Object.values(template.labels[input.language])) check("labels", label);
  if (fields.length > 0) throw new PrintGlyphError(fields, [...characters]);
}

/**
 * The last guard: no placed text holds a character the fonts cannot draw,
 * whatever its source. Nothing reaches it that assertPrintable passed, unless
 * a new source of text is added without a check of its own.
 */
function assertLaidOut(coverage: PrintCoverage, layout: PrintLayout): void {
  const characters = new Set<string>();
  for (const op of layout.ops) {
    if (op.op !== "text") continue;
    for (const char of coverage(op.text)) characters.add(char);
  }
  if (characters.size > 0) throw new PrintGlyphError(["labels"], [...characters]);
}

/** The layout and the PDF bytes of one quote print. */
export async function renderQuotePdf(
  template: PrintTemplate,
  fonts: PrintFonts,
  input: PrintInput,
): Promise<{ readonly layout: PrintLayout; readonly bytes: Buffer }> {
  const coverage = printCoverage(fonts);
  assertPrintable(coverage, template, input);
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
      // The template and its version are part of the bytes: a new template
      // version gives a new print.
      Subject: `weft print template ${template.templateId} version ${template.version}`,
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
  const layout = layoutQuote(template, input, pdfMeasure(doc, separateSections(input)));
  assertLaidOut(coverage, layout);
  const byPage: PrintOp[][] = [];
  for (const op of layout.ops) {
    const bucket = byPage[op.page];
    if (bucket) bucket.push(op);
    else byPage[op.page] = [op];
  }
  for (let n = 1; n <= layout.pages; n += 1) {
    if (n > 1) doc.addPage(page);
    for (const op of byPage[n] ?? []) {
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
      // One line, already measured as a whole. Never give pdfkit a width: it
      // would wrap again with its own word by word sum, which drops the
      // kerning between words and can put the last word over the next line.
      const value = op.text;
      doc.font(op.font).fontSize(op.size).fillColor(op.colour);
      const x =
        op.align === "right"
          ? op.x + (op.width - doc.widthOfString(value.replace(/\s+$/, "")))
          : op.x;
      doc.text(value, x, op.y, { lineGap: 0, lineBreak: false });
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
