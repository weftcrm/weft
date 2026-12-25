// SPDX-License-Identifier: AGPL-3.0-only
// The production sheet: what the plugin reads, which answers are refused, and what the paper says.
import { checkStoredManifest } from "@weft/plugin-manifest";
import { expect, it } from "vitest";
import { withSheets, withShelf, workshopFiles } from "../../../examples/workshop/package.ts";
import {
  type ProductionSource,
  productionBlocks,
  productionGroups,
  productionInput,
  productionPdf,
  sheetNumber,
} from "../src/production-sheet.ts";

const side = (part: string, finish: string) => ({ part, values: { finish } });
const name = (it: string, en: string) => ({ it, en });
const shop: ProductionSource["shop"] = {
  number: "ORD-2026/0007",
  revision: 2,
  version: 3,
  by: "Giulia",
  at: "2026-12-24 09:30",
  notes: [
    { line: "a", part: "right", text: "Spigolo arrotondato" },
    { line: "b", part: null, text: "Con viti" },
  ],
  checked: [
    {
      line: "a",
      kind: "workshop.shelf",
      values: { width: 95 },
      parts: [side("left", "oil"), side("right", "raw")],
      names: { left: name("Sinistra", "Left"), right: name("Destra", "Right") },
    },
    { line: "b", kind: "workshop.board", values: { width: 1234.5 }, parts: [], names: null },
  ],
  lines: [
    { line: "a", quantity: 2, text: "Mensola Rovere 95 cm" },
    { line: "x", quantity: 1, text: "Consegna al piano" },
    { line: "b", quantity: 1, text: "Asse" },
  ],
};
const row = { label: "Larghezza", value: 47.5, unit: "cm" };
const group = (line: string, part: string | null, rows: unknown[] = [row]) => ({
  line,
  part,
  rows,
});
const whole = [group("a", "right"), group("b", null), group("a", "left"), group("a", null)];
const read = (groups: unknown) => () => productionGroups({ groups }, shop);

it("gives the plugin the checked lines, without the notes, the names and who checked", () => {
  const input = productionInput(shop, "it");
  expect(input.order).toEqual({ number: "ORD-2026/0007", revision: 2 });
  expect(input.lines.map((line) => [line.id, line.quantity, line.text])).toEqual([
    ["a", 2, "Mensola Rovere 95 cm"],
    ["b", 1, "Asse"],
  ]);
  expect(JSON.stringify(input)).not.toMatch(/Spigolo|viti|Giulia|Sinistra|Consegna/);
});

it("puts the groups in the order of the lines and of their sides", () => {
  expect(read(whole)().map(({ line, part }) => [line, part])).toEqual([
    ["a", null],
    ["a", "left"],
    ["a", "right"],
    ["b", null],
  ]);
  expect(read(whole.slice(0, 3))(), "the group of the whole line is free").toHaveLength(3);
});

it("refuses an answer that misses a side, repeats one, adds one or has another shape", () => {
  for (const groups of [
    [],
    null,
    whole.slice(1),
    whole.filter(({ line }) => line === "a"),
    [...whole, group("a", "left")],
    [...whole, group("a", "top")],
    [...whole, group("x", null)],
    [...whole.slice(1), group("a", "right", [])],
    [...whole.slice(1), { ...group("a", "right"), file: "x" }],
  ])
    expect(read(groups), JSON.stringify(groups)?.slice(0, 80)).toThrow("invalid document");
  expect(() => productionGroups({ groups: whole, pages: [] }, shop)).toThrow("invalid document");
  for (const change of [
    { label: " " },
    { label: "x".repeat(121) },
    { value: null },
    { value: Number.NaN },
    { value: 1e10 },
    { value: "x".repeat(301) },
    { value: "<b>1</b>" },
    { unit: "x".repeat(17) },
    { note: "https://example.test" },
    { note: "" },
    { price: 1 },
  ])
    expect(
      read([...whole.slice(1), group("a", "right", [{ ...row, ...change }])]),
      JSON.stringify(change).slice(0, 60),
    ).toThrow("invalid document");
  expect(read(Array(257).fill(group("a", "left")))).toThrow("document limit");
  expect(read([group("a", "left", Array(61).fill(row))])).toThrow("document limit");
});

it("writes a number in the language of the sheet", () => {
  for (const [value, it, en] of [
    [95, "95", "95"],
    [47.5, "47,5", "47.5"],
    [1234567.25, "1.234.567,25", "1,234,567.25"],
    [-0.0001, "0", "0"],
    [-12.3456, "-12,346", "-12.346"],
    [100, "100", "100"],
  ] as const) {
    expect(sheetNumber(value, "it")).toBe(it);
    expect(sheetNumber(value, "en")).toBe(en);
  }
});

it("prints each side with its rows and notes, and names the lines that it does not cover", () => {
  const groups = read([
    ...whole.slice(1),
    group("a", "right", [{ label: "Finitura", value: "Olio", note: "due mani" }]),
  ])();
  const width = { kind: "row", label: "Larghezza", value: "47,5 cm" };
  expect(productionBlocks(shop, groups, "it")).toEqual([
    { kind: "text", text: "Revisione 2 · Versione 3" },
    { kind: "text", text: "Verificato dal negozio: Giulia · 24/12/2026 09:30" },
    { kind: "line", text: "1. 2 × Mensola Rovere 95 cm" },
    width,
    { kind: "part", text: "Sinistra" },
    width,
    { kind: "part", text: "Destra" },
    { kind: "row", label: "Finitura", value: "Olio", note: "due mani" },
    { kind: "text", text: "Nota: Spigolo arrotondato" },
    { kind: "line", text: "3. 1 × Asse" },
    width,
    { kind: "text", text: "Nota: Con viti" },
    { kind: "line", text: "Altre righe dell’ordine, non in questo foglio" },
    { kind: "text", text: "2. 1 × Consegna al piano" },
  ]);
  const all = { ...shop, lines: shop.lines.filter(({ line }) => line !== "x") };
  expect(JSON.stringify(productionBlocks(all, groups, "en"))).not.toContain("Other lines");
});

it("makes the same PDF from the same sheet, on as many pages as it needs", async () => {
  const pages = (file: Buffer) => file.toString("latin1").match(/\/Type \/Page\b/g)?.length;
  const groups = read(whole)();
  const file = await productionPdf(shop, groups, "it");
  expect(pages(file)).toBe(1);
  expect(await productionPdf(shop, groups, "it")).toEqual(file);
  const long = read([...whole.slice(1), group("a", "right", Array(60).fill(row))])();
  expect(pages(await productionPdf(shop, long, "it"))).toBe(3);
});

it("takes a card that declares only a production sheet, and refuses an action that is not there", () => {
  const directory = new URL("../../../examples/workshop", import.meta.url).pathname;
  const card = JSON.parse(
    withSheets(withShelf(directory, workshopFiles(directory)))["manifest.json"],
  );
  const check = (documents: object) => checkStoredManifest({ ...card, documents }).ok;
  expect(check(card.documents)).toBe(true);
  expect(check({ productionDocument: "workshop.production@1" })).toBe(true);
  expect(check({ productionDocument: "workshop.unknown@1" })).toBe(false);
  // This action writes a record.
  expect(check({ productionDocument: "workshop.sign@1" })).toBe(false);
});
