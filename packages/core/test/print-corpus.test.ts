// SPDX-License-Identifier: AGPL-3.0-only
// Invented texts full of symbols, drawn and read back from the PDF bytes.
// PDFKit given a width wraps a line again with its own word-by-word sum,
// which can exceed the measure of the whole line: a word then lands on the
// line below. CI draws a small sample of the fixed seed. Set
// WEFT_PRINT_CORPUS=320 to draw the larger one.
import { describe, expect, it } from "vitest";
import {
  loadPrintFonts,
  loadPrintSample,
  loadPrintTemplate,
  type PrintInput,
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
  const word = () => {
    let value = pick(WORDS);
    for (let parts = next(3); parts > 0; parts--) value += pick(MARKS) + pick(WORDS);
    return next(3) === 0 ? value + pick(MARKS) : value;
  };
  const sentence = (words: number) => Array.from({ length: words }, word).join(" ");
  // Every third document also has words longer than a line.
  const long = () =>
    document % 3 === 0 ? ` ${Array.from({ length: 30 + next(30) }, word).join("")}` : "";
  const paragraphs = (count: number) =>
    Array.from({ length: count }, () => sentence(10 + next(50)) + long()).join("\n");
  return { sentence, paragraphs };
}

const squeezed = (value: string) => value.replace(/\s+/g, "");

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
      for (let document = 0; document < SIZE; document++) {
        const { sentence, paragraphs } = invented(document);
        const input: PrintInput = {
          ...sample,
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
          .sort((a, b) => a.page - b.page)
          .map((op) => op.text);
        const drawn = runs.map((run) => run.text);
        const body = squeezed(
          runs
            .filter((run) => run.face === "regular" && run.size === template.fontSize.body)
            .map((run) => run.text)
            .join(""),
        );
        const problems = [
          ...overlaps(runs),
          ...(JSON.stringify(drawn) === JSON.stringify(measured) ? [] : ["lines differ"]),
          ...[input.terms, input.privacy ?? ""]
            .filter((text) => !body.includes(squeezed(text)))
            .map(() => "words missing"),
        ];
        if (problems.length) failures.push(`${document}: ${problems.slice(0, 3).join("; ")}`);
      }
      expect(failures).toEqual([]);
    },
    30_000 + SIZE * 1000,
  );
});
