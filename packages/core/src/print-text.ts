// SPDX-License-Identifier: AGPL-3.0-only
// Reads back the text of a quote print (S38): each run of text as it is
// drawn, with its page, face, size and box, decoded through the ToUnicode
// map pdfkit writes for each embedded font. It reads the PDFs this core
// writes (uncompressed, one font per face), not PDFs in general: the tests
// use it to check what a print shows and where, from the bytes themselves.
import { openPrintFace, type PrintFonts } from "./print.ts";

/** One run of text on a page, in points from the top left of the page. */
export interface PrintedRun {
  readonly page: number;
  readonly face: "regular" | "bold";
  readonly size: number;
  readonly x: number;
  /** The top of the run's box: its ascent above the baseline. */
  readonly top: number;
  /** The drawn width, and the height from ascent to descent. */
  readonly width: number;
  readonly height: number;
  readonly text: string;
}

export interface PrintedDocument {
  readonly pages: number;
  readonly runs: readonly PrintedRun[];
  /** The Info dictionary as written, for its title and subject. */
  readonly info: string;
}

function objectsOf(source: string): Map<number, string> {
  const objects = new Map<number, string>();
  for (const match of source.matchAll(/(\d+) 0 obj\n([\s\S]*?)\nendobj/g)) {
    objects.set(Number(match[1]), match[2] ?? "");
  }
  return objects;
}

function reference(body: string, key: string): number | undefined {
  const match = new RegExp(`/${key} (\\d+) 0 R`).exec(body);
  return match ? Number(match[1]) : undefined;
}

function streamOf(body: string): string {
  const start = body.indexOf("stream\n");
  const end = body.lastIndexOf("\nendstream");
  return start === -1 || end === -1 ? "" : body.slice(start + 7, end);
}

function unicode(hex: string): string {
  const units: number[] = [];
  for (const part of hex.trim().split(/\s+/)) {
    for (let at = 0; at + 4 <= part.length; at += 4) {
      units.push(Number.parseInt(part.slice(at, at + 4), 16));
    }
  }
  return String.fromCharCode(...units);
}

/** Glyph id to text, from a ToUnicode CMap of bfrange and bfchar entries. */
function cmapOf(cmap: string): Map<number, string> {
  const map = new Map<number, string>();
  for (const block of cmap.matchAll(/beginbfrange\n([\s\S]*?)endbfrange/g)) {
    for (const line of (block[1] ?? "").split("\n")) {
      const range = /^<([0-9a-f]+)> <([0-9a-f]+)> \[(.*)\]$/i.exec(line.trim());
      if (range) {
        const start = Number.parseInt(range[1] ?? "0", 16);
        const values = [...(range[3] ?? "").matchAll(/<([0-9a-f ]+)>/gi)];
        values.forEach((value, index) => {
          map.set(start + index, unicode(value[1] ?? ""));
        });
        continue;
      }
      const span = /^<([0-9a-f]+)> <([0-9a-f]+)> <([0-9a-f]+)>$/i.exec(line.trim());
      if (span) {
        const start = Number.parseInt(span[1] ?? "0", 16);
        const end = Number.parseInt(span[2] ?? "0", 16);
        const first = Number.parseInt(span[3] ?? "0", 16);
        for (let id = start; id <= end; id += 1) {
          map.set(id, String.fromCharCode(first + id - start));
        }
      }
    }
  }
  for (const block of cmap.matchAll(/beginbfchar\n([\s\S]*?)endbfchar/g)) {
    for (const pair of (block[1] ?? "").matchAll(/<([0-9a-f]+)> <([0-9a-f ]+)>/gi)) {
      map.set(Number.parseInt(pair[1] ?? "0", 16), unicode(pair[2] ?? ""));
    }
  }
  return map;
}

/** The runs of text of a print, page by page, and its Info dictionary. */
export function readPrintedText(bytes: Uint8Array, fonts: PrintFonts): PrintedDocument {
  const source = Buffer.from(bytes).toString("latin1");
  const objects = objectsOf(source);
  const faces = { regular: openPrintFace(fonts.regular), bold: openPrintFace(fonts.bold) };
  const pagesBody = [...objects.values()].find((body) => /\/Type \/Pages\b/.test(body)) ?? "";
  const kids = [...(/\/Kids \[([^\]]*)\]/.exec(pagesBody)?.[1] ?? "").matchAll(/(\d+) 0 R/g)].map(
    (match) => Number(match[1]),
  );
  const fontCache = new Map<
    number,
    { face: "regular" | "bold"; cmap: Map<number, string>; widths: readonly number[] }
  >();
  const fontOf = (id: number) => {
    const known = fontCache.get(id);
    if (known) return known;
    const body = objects.get(id) ?? "";
    const face: "regular" | "bold" = /\/BaseFont \/[A-Z]+\+IBMPlexSans-Bold/.test(body)
      ? "bold"
      : "regular";
    const toUnicode = reference(body, "ToUnicode");
    const cmap = cmapOf(toUnicode === undefined ? "" : streamOf(objects.get(toUnicode) ?? ""));
    // The advances of the font's own glyphs, from 0, in thousandths of the size.
    const descendant = Number(/\/DescendantFonts \[(\d+) 0 R/.exec(body)?.[1] ?? "-1");
    const table = /\/W \[0 \[([^\]]*)\]/.exec(objects.get(descendant) ?? "")?.[1] ?? "";
    const widths = table.trim().split(/\s+/).map(Number);
    const font = { face, cmap, widths };
    fontCache.set(id, font);
    return font;
  };
  const runs: PrintedRun[] = [];
  kids.forEach((pageId, index) => {
    const page = objects.get(pageId) ?? "";
    const height = Number(/\/MediaBox \[0 0 [\d.]+ ([\d.]+)\]/.exec(page)?.[1] ?? "0");
    const resourcesId = reference(page, "Resources");
    const resources = resourcesId === undefined ? page : (objects.get(resourcesId) ?? "");
    const names = new Map<string, number>();
    for (const match of (/\/Font <<([\s\S]*?)>>/.exec(resources)?.[1] ?? "").matchAll(
      /\/(F\d+) (\d+) 0 R/g,
    )) {
      names.set(match[1] ?? "", Number(match[2]));
    }
    const contentsId = reference(page, "Contents");
    const content = contentsId === undefined ? "" : streamOf(objects.get(contentsId) ?? "");
    for (const block of content.matchAll(/BT\n([\s\S]*?)\nET/g)) {
      const body = block[1] ?? "";
      const matrix = /([-\d.]+) ([-\d.]+) ([-\d.]+) ([-\d.]+) ([-\d.]+) ([-\d.]+) Tm/.exec(body);
      const selected = /\/(F\d+) ([\d.]+) Tf/.exec(body);
      if (!matrix || !selected) continue;
      const font = fontOf(names.get(selected[1] ?? "") ?? -1);
      const size = Number(selected[2]);
      const face = faces[font.face];
      let text = "";
      // The drawn width in thousandths of the size: the glyphs' own advances,
      // less the number after each group, which moves the next glyph back.
      let drawn = 0;
      for (const array of body.matchAll(/\[(.*)\] TJ/g)) {
        for (const group of (array[1] ?? "").matchAll(/<([0-9a-f]+)> ([-\d.]+)/gi)) {
          const glyphs = group[1] ?? "";
          const back = Number(group[2]);
          for (let at = 0; at + 4 <= glyphs.length; at += 4) {
            const id = Number.parseInt(glyphs.slice(at, at + 4), 16);
            const advance = font.widths[id] ?? 0;
            const char = font.cmap.get(id) ?? "\ufffd";
            // A soft hyphen that shows nothing is a space glyph with no advance.
            const hidden =
              char === " " && at + 4 === glyphs.length && Math.abs(advance - back) < 0.01;
            text += hidden ? "\u00ad" : char;
            drawn += advance;
          }
          drawn -= back;
        }
      }
      const ascent = (face.ascent / face.unitsPerEm) * size;
      const descent = (-face.descent / face.unitsPerEm) * size;
      const baseline = height - Number(matrix[6]);
      runs.push({
        page: index + 1,
        face: font.face,
        size,
        x: Number(matrix[5]),
        top: baseline - ascent,
        width: (drawn / 1000) * size,
        height: ascent + descent,
        text,
      });
    }
  });
  const infoId = reference(source.slice(source.lastIndexOf("trailer")), "Info");
  const info = (infoId === undefined ? "" : (objects.get(infoId) ?? "")).replace(
    /(\d+) 0 R/g,
    (_, id: string) => objects.get(Number(id)) ?? "",
  );
  return { pages: kids.length, runs, info };
}
