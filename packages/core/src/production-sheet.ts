// SPDX-License-Identifier: AGPL-3.0-only

// The production sheet of an order: what the plugin of its checked lines may read, what it may
// answer, and the paper that Weft makes from it. The sheet is for the staff. It has the number of
// the order and never the customer. The notes of the shop are printed by Weft, no plugin reads them.
import type {
  CheckedLineData,
  ProductionDocumentInput,
  ProductionDocumentOutput,
  ProductionRow,
} from "@weft/plugin-sdk";
import { pdfOf } from "./letter.ts";
import type { LineLabel } from "./quotes.ts";

/** Markup, controls and links have no place in the text of a plugin document. */
export const UNSAFE_TEXT =
  /[<>\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|(?:[a-z][\w+.-]*:\/\/|www\.|mailto:|data:|javascript:)/iu;

/** A note of the shop on one side of a line, or on a line without sides. */
export interface ShopNote {
  line: string;
  part: string | null;
  text: string;
}
export type CheckedLine = CheckedLineData & {
  line: string;
  /** The names of the sides, from the declaration of the kind. */
  names: Record<string, LineLabel> | null;
};
interface ShopOrder {
  number: string;
  revision: number;
  version: number;
  by: string | null;
  /** YYYY-MM-DD HH:MM, in the time of the company. */
  at: string;
  notes: ShopNote[];
  checked: CheckedLine[];
  /** Every line of the order, with its description and quantity only. */
  lines: { line: string; quantity: number; text: string }[];
}
export interface ProductionSource {
  plugin: string;
  generation: string;
  digest: string;
  shop: ShopOrder;
}
type Groups = ProductionDocumentOutput["groups"];
export type Language = "en" | "it";

export function productionInput(shop: ShopOrder, lang: Language): ProductionDocumentInput {
  return {
    lang,
    order: { number: shop.number, revision: shop.revision },
    lines: shop.checked.map(({ line, kind, values, parts }) => {
      const { quantity = 1, text = "" } = shop.lines.find((one) => one.line === line) ?? {};
      return { id: line, quantity, text, kind, values, parts };
    }),
  };
}

export const only = (value: unknown, keys: readonly string[]): value is Record<string, unknown> =>
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  Object.keys(value).every((key) => keys.includes(key));
export const words = (value: unknown, limit: number): value is string =>
  typeof value === "string" &&
  value.trim() !== "" &&
  value.length <= limit &&
  !UNSAFE_TEXT.test(value);

function productionRow(row: unknown): row is ProductionRow {
  return (
    only(row, ["label", "value", "unit", "note"]) &&
    words(row.label, 120) &&
    (typeof row.value === "number"
      ? Number.isFinite(row.value) && Math.abs(row.value) <= 1e9
      : words(row.value, 300)) &&
    (row.unit === undefined || words(row.unit, 16)) &&
    (row.note === undefined || words(row.note, 300))
  );
}

export const productionGroups = (output: unknown, { checked }: ShopOrder): Groups =>
  sheetGroups(output, checked, productionRow);

/** The answer of the plugin, in the order of the lines. Every side of every line must be there. */
export function sheetGroups<Row>(
  output: unknown,
  checked: readonly CheckedLine[],
  isRow: (row: unknown) => row is Row,
) {
  type Group = { line: string; part: string | null; rows: Row[] };
  const refuse = () => Error("invalid document");
  if (!only(output, ["groups"]) || !Array.isArray(output.groups)) throw refuse();
  if (output.groups.length > 256) throw Error("document limit");
  const found = new Map<string, Group>();
  const key = (line: unknown, part: unknown) => JSON.stringify([line, part]);
  for (const group of output.groups) {
    if (!only(group, ["line", "part", "rows"]) || !Array.isArray(group.rows)) throw refuse();
    if (group.rows.length > 60) throw Error("document limit");
    if (!group.rows.length || !group.rows.every(isRow)) throw refuse();
    const { line, part, rows } = group;
    if (found.has(key(line, part))) throw refuse();
    found.set(key(line, part), { line, part, rows } as Group);
  }
  const groups = checked.flatMap(({ line, parts }) => {
    const whole = found.get(key(line, null));
    const sides = parts.map(({ part }) => found.get(key(line, part)));
    if (sides.includes(undefined) || (!parts.length && !whole)) throw refuse();
    return [whole, ...sides].filter((group) => group !== undefined);
  });
  // A group for a line or a side that the order does not have.
  if (groups.length !== found.size) throw refuse();
  return groups;
}

/** "1.234,5" or "1,234.5". No locale data of the machine. */
export function sheetNumber(value: number, lang: Language): string {
  const [whole = "0", decimals = ""] = Math.abs(value).toFixed(3).split(".");
  const [group, point] = lang === "it" ? [".", ","] : [",", "."];
  const rest = decimals.replace(/0+$/, "");
  const text = whole.replace(/\B(?=(\d{3})+$)/g, group) + (rest ? point + rest : "");
  return value < 0 && /[1-9]/.test(text) ? `-${text}` : text;
}

const WORDS = {
  it: {
    title: "Foglio di produzione",
    order: "Ordine",
    revision: "Revisione",
    version: "Versione",
    by: "Verificato dal negozio",
    note: "Nota",
    others: "Altre righe dell’ordine, non in questo foglio",
    page: "pagina",
  },
  en: {
    title: "Production sheet",
    order: "Order",
    revision: "Revision",
    version: "Version",
    by: "Checked by the shop",
    note: "Note",
    others: "Other lines of the order, not in this sheet",
    page: "page",
  },
} as const;

export type SheetBlock =
  | { kind: "line" | "part" | "text"; text: string }
  | { kind: "row"; label: string; value: string; note?: string };

/** What the paper says, block by block. */
export function productionBlocks(shop: ShopOrder, groups: Groups, lang: Language): SheetBlock[] {
  const t = WORDS[lang];
  const [day = "", hour = ""] = shop.at.split(" ");
  const at = `${lang === "it" ? day.split("-").reverse().join("/") : day} ${hour}`;
  const line = (id: string) => {
    const index = shop.lines.findIndex((one) => one.line === id);
    return `${index + 1}. ${shop.lines[index]?.quantity} × ${shop.lines[index]?.text}`;
  };
  const note = (id: string, part: string | null): SheetBlock[] =>
    shop.notes
      .filter((one) => one.line === id && one.part === part)
      .map((one) => ({ kind: "text", text: `${t.note}: ${one.text}` }));
  const others = shop.lines.filter((one) => !shop.checked.some((c) => c.line === one.line));
  return [
    { kind: "text", text: `${t.revision} ${shop.revision} · ${t.version} ${shop.version}` },
    { kind: "text", text: `${t.by}: ${shop.by ?? "-"} · ${at}` },
    ...shop.checked.flatMap(({ line: id, names }): SheetBlock[] => [
      { kind: "line", text: line(id) },
      ...groups
        .filter((group) => group.line === id)
        .flatMap(({ part, rows }): SheetBlock[] => [
          ...(part === null
            ? []
            : [{ kind: "part", text: names?.[part]?.[lang] ?? part } satisfies SheetBlock]),
          ...rows.map(
            ({ label, value, unit, note: remark }): SheetBlock => ({
              kind: "row",
              label,
              value:
                (typeof value === "number" ? sheetNumber(value, lang) : value) +
                (unit ? ` ${unit}` : ""),
              ...(remark ? { note: remark } : {}),
            }),
          ),
          ...note(id, part),
        ]),
    ]),
    ...(others.length
      ? [
          { kind: "line", text: t.others } satisfies SheetBlock,
          ...others.map((one): SheetBlock => ({ kind: "text", text: line(one.line) })),
        ]
      : []),
  ];
}

const VALUE_AT = 250;

export function productionPdf(shop: ShopOrder, groups: Groups, lang: Language): Promise<Buffer> {
  const t = WORDS[lang];
  return sheetPdf(
    `${t.title} · ${t.order} ${shop.number}`,
    t.page,
    productionBlocks(shop, groups, lang),
  );
}

/** A sheet of rows on paper. Every page repeats the title. */
export function sheetPdf(title: string, pageWord: string, blocks: SheetBlock[]): Promise<Buffer> {
  const texts = blocks.flatMap((block) =>
    block.kind === "row" ? [block.label, block.value, block.note ?? ""] : [block.text],
  );
  return pdfOf(title, [title, pageWord, ...texts], (doc) => {
    const { left } = doc.page.margins;
    const width = doc.page.width - left * 2;
    let page = 1;
    // Every page says which document it belongs to: the sheets of paper can part.
    const room = (height: number) => {
      if (doc.y + height <= doc.page.height - doc.page.margins.bottom) return;
      doc.addPage();
      page += 1;
      doc.font("regular").fontSize(9).text(`${title} · ${pageWord} ${page}`, left).moveDown();
    };
    doc.font("bold").fontSize(16).text(title, left).moveDown(0.3);
    for (const block of blocks) {
      if (block.kind !== "row") {
        const [font, size, above, after] =
          block.kind === "line"
            ? (["bold", 13, 14, 90] as const)
            : block.kind === "part"
              ? (["bold", 11, 8, 60] as const)
              : (["regular", 11, 3, 0] as const);
        doc.font(font).fontSize(size);
        room(above + doc.heightOfString(block.text, { width }) + after);
        doc.y += above;
        doc.font(font).fontSize(size).text(block.text, left, doc.y, { width });
        continue;
      }
      const value = block.note ? `${block.value} (${block.note})` : block.value;
      const label = { width: VALUE_AT - 10 };
      const own = { width: width - VALUE_AT };
      doc.font("bold").fontSize(11);
      const tall = Math.max(doc.heightOfString(block.label, label), doc.heightOfString(value, own));
      room(tall + 8);
      const top = doc.y + 4;
      doc.font("regular").fontSize(11).text(block.label, left, top, label);
      doc.font("bold").text(value, left + VALUE_AT, top, own);
      doc.y = top + tall + 4;
      doc
        .moveTo(left, doc.y)
        .lineTo(left + width, doc.y)
        .lineWidth(0.5)
        .stroke("#999999");
    }
  });
}
