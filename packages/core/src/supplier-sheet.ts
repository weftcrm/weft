// SPDX-License-Identifier: AGPL-3.0-only

// The document for the supplier of one checked line: what the plugin reads, what it may answer, and
// the paper that Weft makes from it. The supplier gets what to make, with a random reference: never
// the customer, the number of the order, the text of the line, a price or a note.
import { isDeepStrictEqual } from "node:util";
import type { PluginManifest } from "@weft/plugin-manifest";
import type { SupplierRow, SupplierSheetInput, SupplierSheetOutput } from "@weft/plugin-sdk";
import {
  type CheckedLine,
  type Language,
  only,
  type SheetBlock,
  sheetGroups,
  sheetNumber,
  sheetPdf,
  words,
} from "./production-sheet.ts";

type Groups = SupplierSheetOutput["groups"];
interface SupplierLine {
  quantity: number;
  version: number;
  checked: CheckedLine;
  /** The last document issued for the same line and the same supplier. */
  before:
    | ({ version: number; lang: Language; groups: Groups; quantity: number } & Pick<
        CheckedLine,
        "names"
      >)
    | null;
}
export interface SupplierSource {
  plugin: string;
  generation: string;
  digest: string;
  shop: SupplierLine;
}
export interface SupplierAnswer {
  groups: Groups;
  /** The version before this one, when it has the same content. */
  same: number | null;
}

export function supplierInput(
  { quantity, checked: { line, kind, values, parts } }: SupplierLine,
  supplierId: string,
  lang: Language,
): SupplierSheetInput {
  return { lang, supplierId, lines: [{ id: line, quantity, kind, values, parts }] };
}

/** Only approved words, and numbers with an approved label and its own unit. */
export function supplierAnswer(
  output: unknown,
  { checked, quantity, before }: SupplierLine,
  { supplierRows = [], supplierNumbers = {} }: NonNullable<PluginManifest["documents"]>,
  lang: Language,
): SupplierAnswer {
  const isRow = (row: unknown): row is SupplierRow =>
    typeof row === "string"
      ? words(row, 256) && supplierRows.includes(row)
      : only(row, ["label", "value", "unit"]) &&
        words(row.label, 120) &&
        Object.hasOwn(supplierNumbers, row.label) &&
        supplierNumbers[row.label] === (row.unit ?? "") &&
        typeof row.value === "number" &&
        // Not a number, too long, or with more decimals: refused, never rounded.
        Math.abs(row.value) < 1e6 &&
        Number(row.value.toFixed(3)) === row.value;
  const groups = sheetGroups(output, [checked], isRow);
  const { names } = checked;
  const same =
    before !== null &&
    isDeepStrictEqual(
      { lang, quantity, names, groups },
      {
        lang: before.lang,
        quantity: before.quantity,
        names: before.names,
        groups: before.groups,
      },
    );
  return { groups, same: same ? before.version : null };
}

const WORDS = {
  it: {
    title: "Documento per il fornitore",
    reference: "Riferimento",
    version: "Versione",
    same: "Stesso contenuto della versione",
    quantity: "Quantità",
    page: "pagina",
  },
  en: {
    title: "Supplier document",
    reference: "Reference",
    version: "Version",
    same: "Same content as version",
    quantity: "Quantity",
    page: "page",
  },
} as const;

/** What the paper says, block by block. */
export function supplierBlocks(
  { quantity, version, checked: { names } }: SupplierLine,
  { groups, same }: SupplierAnswer,
  reference: string,
  lang: Language,
): SheetBlock[] {
  const t = WORDS[lang];
  return [
    { kind: "text", text: `${t.reference}: ${reference}` },
    { kind: "text", text: `${t.version} ${version}` },
    ...(same === null ? [] : [{ kind: "line", text: `${t.same} ${same}` } satisfies SheetBlock]),
    { kind: "line", text: `${t.quantity}: ${quantity}` },
    ...groups.flatMap(({ part, rows }): SheetBlock[] => [
      ...(part === null
        ? []
        : [{ kind: "part", text: names?.[part]?.[lang] ?? part } satisfies SheetBlock]),
      ...rows.map(
        (row): SheetBlock =>
          typeof row === "string"
            ? { kind: "text", text: row }
            : {
                kind: "row",
                label: row.label,
                value: sheetNumber(row.value, lang) + (row.unit ? ` ${row.unit}` : ""),
              },
      ),
    ]),
  ];
}

export function supplierPdf(
  shop: SupplierLine,
  answer: SupplierAnswer,
  reference: string,
  lang: Language,
): Promise<Buffer> {
  const t = WORDS[lang];
  return sheetPdf(
    t.title,
    `${reference} · ${t.page}`,
    supplierBlocks(shop, answer, reference, lang),
  );
}
