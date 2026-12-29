// SPDX-License-Identifier: AGPL-3.0-only
// Invented texts full of symbols, drawn and read back from the PDF bytes.
// PDFKit given a width wraps a line again with its own word-by-word sum,
// which can exceed the measure of the whole line: a word then lands on the
// line below. A soft hyphen shows only where it breaks a word, and then counts
// in the width of its line. CI draws a small sample of the fixed seed. Set
// WEFT_PRINT_CORPUS=320 to draw the larger one, and WEFT_PRINT_CORPUS_FIRST to
// start from a later document, so that parts can run side by side.
import PDFDocument from "pdfkit";
import { describe, expect, it } from "vitest";
import {
  drawOrderTerms,
  loadPrintFonts,
  loadPrintSample,
  loadPrintTemplate,
  type PrintFonts,
  type PrintInput,
  type PrintTemplate,
  renderQuotePdf,
} from "../src/print.ts";
import { type PrintedRun, readPrintedText } from "../src/print-text.ts";

const SIZE = Number(process.env.WEFT_PRINT_CORPUS ?? 12);

const WORDS = [
  "AVVISO",
  "Tavolo",
  "Yacht",
  "WAV",
  "P.A.",
  "L'Aquila",
  "fino",
  "ufficio",
  "clausola",
  "art.",
  "n.",
  "consegna",
  "e/o",
  "IVA",
  "(vedi",
  "allegato)",
  "r,",
  "f)",
  "«sì»",
  "“no”",
  "§",
  "€",
  "1.234,56",
  "10%",
  "&",
  "–",
  "—",
  "…",
];
const ENGLISH = [
  "NOTICE",
  "Table",
  "Warranty",
  "AWAY",
  "delivery",
  "office",
  "customer's",
  "(see",
  "attached)",
  "“yes”",
  "VAT",
  "clause",
  "No.",
  "£",
  "1,234.56",
  "10%",
  "&",
  "—",
];
const SHY = "\u00ad";
const MARKS = [..."/-–—.,;:!?()[]{}\"'«»“”‘’%&@#+=*_|\\<>°§€$£"];

/** A small fixed generator: the same texts on every machine and run. */
function generator(seed: number) {
  let state = seed >>> 0;
  return (below: number) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}

function invented(document: number) {
  const next = generator(9176321 + document * 7919);
  const pick = (values: readonly string[]) => values[next(values.length)] ?? "";
  const language: "it" | "en" = Math.floor(document / 3) % 2 ? "en" : "it";
  const words = language === "en" ? ENGLISH : WORDS;
  // Three documents in four hold soft hyphens: inside words, doubled, first and last.
  const softened = (value: string) =>
    document % 4 === 3
      ? value
      : [...value, ""].map((char) => (next(4) ? "" : SHY.repeat(1 + next(2))) + char).join("");
  const word = () => {
    let value = pick(words);
    for (let parts = next(3); parts > 0; parts--) value += pick(MARKS) + pick(words);
    return softened(next(3) === 0 ? value + pick(MARKS) : value);
  };
  const sentence = (words: number) => Array.from({ length: words }, word).join(" ");
  // Every third document also has words longer than a line.
  const long = () =>
    document % 3 === 0 ? ` ${Array.from({ length: 30 + next(30) }, word).join("")}` : "";
  const paragraphs = (count: number) =>
    Array.from({ length: count }, () => sentence(10 + next(50)) + long()).join("\n");
  return { language, sentence, paragraphs };
}

/**
 * Reads `source` back from the last lines drawn. Every character must be there
 * in order, a break inside a word at a soft hyphen must show one hyphen, and
 * no other hyphen may be added. Returns the number of hyphens shown, or
 * undefined when the lines do not say the source.
 */
function readBack(source: string, lines: readonly string[]): number | undefined {
  const from = (first: number) => {
    let at = 0;
    let hyphens = 0;
    const blank = () => {
      while (/\s/.test(source[at] ?? "")) at++;
    };
    for (const line of lines.slice(first)) {
      blank();
      for (const [index, char] of [...line].entries()) {
        if (/\s/.test(char)) {
          blank();
          continue;
        }
        if (source.startsWith(char, at)) {
          at += char.length;
          continue;
        }
        const run = /^\u00ad+(?=\S)/.exec(source.slice(at, at + 9))?.[0];
        if (char !== "-" || index !== [...line].length - 1 || !run) return undefined;
        if (!/[^\s\u00ad]/.test(source[at - 1] ?? "")) return undefined;
        at += run.length;
        hyphens++;
      }
      // A word broken at a soft hyphen that does not show.
      if (source[at] === SHY) return undefined;
      if (line.endsWith(SHY) && /\S/.test(source[at] ?? "")) return undefined;
    }
    blank();
    return at === source.length ? hyphens : undefined;
  };
  for (let first = lines.length - 1; first >= 0; first--) {
    const hyphens = from(first);
    if (hyphens !== undefined) return hyphens;
  }
  return undefined;
}

/** The body lines of a print: the terms and the notice are the last ones. */
const bodyLines = (runs: readonly PrintedRun[], template: PrintTemplate) =>
  runs
    .filter((run) => run.face === "regular" && run.size === template.fontSize.body)
    .map((run) => run.text);

/** Lines drawn past the right margin. */
const outside = (runs: readonly PrintedRun[], template: PrintTemplate) =>
  runs
    .filter((run) => run.x + run.width > 595.28 - (template.marginMm * 72) / 25.4 + 0.01)
    .map((run) => `past the margin: ${run.text}`);

/** Lines of one page whose boxes cross. */
function overlaps(runs: readonly PrintedRun[]): string[] {
  const found: string[] = [];
  const ordered = [...runs].sort((a, b) => a.page - b.page || a.top - b.top);
  for (let i = 0; i < ordered.length; i++) {
    const a = ordered[i] as PrintedRun;
    for (const b of ordered.slice(i + 1)) {
      if (b.page !== a.page || b.top >= a.top + a.height - 0.01) break;
      if (a.x < b.x + b.width - 0.01 && b.x < a.x + a.width - 0.01)
        found.push(`${a.text} / ${b.text}`);
    }
  }
  return found;
}

describe("a print of texts full of symbols", () => {
  it(
    "draws every measured line once, with no line over another and no word lost",
    async () => {
      const [template, fonts, sample] = await Promise.all([
        loadPrintTemplate(),
        loadPrintFonts(),
        loadPrintSample(),
      ]);
      const failures: string[] = [];
      let hyphens = 0;
      for (let document = 0; document < SIZE; document++) {
        const { language, sentence, paragraphs } = invented(document);
        const input: PrintInput = {
          ...sample,
          language,
          title: sentence(20),
          lines: sample.lines.map((line) => ({ ...line, text: sentence(15) })),
          terms: paragraphs(12),
          // Both layouts: the sections on their own pages and the inline box.
          ...(document % 2 ? { inlineTerms: true } : { privacy: paragraphs(4) }),
        };
        const { layout, bytes } = await renderQuotePdf(template, fonts, input);
        const { runs } = readPrintedText(bytes, fonts);
        const measured = layout.ops
          .flatMap((op) => (op.op === "text" && op.text !== "" ? [op] : []))
          .sort((a, b) => a.page - b.page);
        const drawn = runs.map((run) => run.text);
        const shown = readBack(
          [input.terms, input.privacy ?? ""].join("\n"),
          bodyLines(runs, template),
        );
        hyphens += shown ?? 0;
        const problems = [
          ...overlaps(runs),
          ...(JSON.stringify(drawn) === JSON.stringify(measured.map((op) => op.text))
            ? []
            : ["lines differ"]),
          ...outside(runs, template),
          // Each line also stays in its own column.
          ...runs.flatMap((run, index) => {
            const op = measured[index];
            return op && run.x >= op.x - 0.01 && run.x + run.width <= op.x + op.width + 0.01
              ? []
              : [`past its column: ${run.text}`];
          }),
          ...(shown === undefined ? ["words missing or a wrong hyphen"] : []),
        ];
        if (problems.length) failures.push(`${document}: ${problems.slice(0, 3).join("; ")}`);
      }
      expect(failures).toEqual([]);
      expect(hyphens).toBeGreaterThan(0);
    },
    30_000 + SIZE * 1000,
  );
});

describe("a soft hyphen in a print", () => {
  const edge = `${"W".repeat(44)}${"i".repeat(61)}`;
  const long = Array.from({ length: 60 }, (_, n) => `parola${n}`).join(SHY);
  const cases: readonly [name: string, terms: string, hyphens: number][] = [
    ["at the edge of a line, where its hyphen does not fit", `${edge}${SHY}natura`, 0],
    ["at a line break the author typed", `Fiore${SHY}\nParole`, 0],
    ["before a space", `Fiore${SHY} Parole`, 0],
    ["first and last", `${SHY}Fiore${SHY}`, 0],
    ["doubled", `Fio${SHY}${SHY}re${SHY}${SHY}\nParole`, 0],
    ["alone", `Fiore\n${SHY}\nParole`, 0],
    ["between all letters of a word longer than a line", [..."W".repeat(150)].join(SHY), 2],
    ["doubled in a word longer than a line", [..."W".repeat(150)].join(SHY + SHY), 2],
    ["in a word longer than a line", long, -1],
  ];

  async function setup() {
    const [template, fonts, sample] = await Promise.all([
      loadPrintTemplate(),
      loadPrintFonts(),
      loadPrintSample(),
    ]);
    return { template, fonts, sample };
  }

  function check(
    runs: readonly PrintedRun[],
    template: PrintTemplate,
    source: string,
    hyphens: number,
  ) {
    expect(overlaps(runs)).toEqual([]);
    expect(outside(runs, template)).toEqual([]);
    const shown = readBack(source, bodyLines(runs, template));
    if (hyphens < 0) expect(shown).toBeDefined();
    else expect(shown).toBe(hyphens);
  }

  it.each(cases)("%s", async (_name, terms, hyphens) => {
    const { template, fonts, sample } = await setup();
    for (const language of ["it", "en"] as const) {
      for (const layout of [{ privacy: "Q" }, { inlineTerms: true }]) {
        const { bytes } = await renderQuotePdf(template, fonts, {
          ...sample,
          language,
          terms,
          ...layout,
        });
        const source = "privacy" in layout ? `${terms}\nQ` : terms;
        check(readPrintedText(bytes, fonts).runs, template, source, hyphens);
      }
      check(await orderTerms(template, fonts, language, terms), template, terms, hyphens);
    }
  });

  async function orderTerms(
    template: PrintTemplate,
    fonts: PrintFonts,
    language: "it" | "en",
    terms: string,
  ) {
    const doc = new PDFDocument({
      compress: false,
      autoFirstPage: false,
      font: fonts.regular as unknown as string,
    });
    doc.registerFont("regular", fonts.regular);
    doc.registerFont("bold", fonts.bold);
    const chunks: Buffer[] = [];
    const finished = new Promise<Buffer>((resolve, reject) => {
      doc.on("data", (chunk: Buffer) => chunks.push(chunk));
      doc.on("end", () => resolve(Buffer.concat(chunks)));
      doc.on("error", reject);
    });
    drawOrderTerms(doc, { template, language, number: "ORD-1", revision: 1, terms }, 0);
    doc.end();
    return readPrintedText(await finished, fonts).runs;
  }
});
