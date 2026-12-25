// SPDX-License-Identifier: AGPL-3.0-only
// The document for the supplier of one checked line: what the plugin reads, which answers are
// refused, and what the paper says.
import { checkStoredManifest } from "@weft/plugin-manifest";
import { expect, it } from "vitest";
import { withSheets, withShelf, workshopFiles } from "../../../examples/workshop/package.ts";
import {
  type SupplierSource,
  supplierAnswer,
  supplierBlocks,
  supplierInput,
  supplierPdf,
} from "../src/supplier-sheet.ts";

const REFERENCE = "0b1e2f3a-4c5d-4e6f-8a7b-9c0d1e2f3a4b";
const side = (part: string, finish: string) => ({ part, values: { finish } });
const names = { left: { it: "Sinistra", en: "Left" }, right: { it: "Destra", en: "Right" } };
const shop: SupplierSource["shop"] = {
  quantity: 2,
  version: 3,
  checked: {
    line: "a",
    kind: "workshop.shelf",
    values: { model: "oak", width: 95 },
    parts: [side("left", "oil"), side("right", "raw")],
    names,
  },
  before: null,
};
const policy = {
  supplierRows: ["Rovere", "Finitura: olio", "Finitura: grezza"],
  supplierNumbers: { Larghezza: "cm", Pezzi: "" },
};
const width = { label: "Larghezza", value: 47.5, unit: "cm" };
const group = (part: string | null, rows: unknown[]) => ({ line: "a", part, rows });
const whole = [
  group("right", ["Finitura: grezza"]),
  group("left", ["Finitura: olio", { label: "Pezzi", value: 2 }]),
  group(null, ["Rovere", width]),
];
const read = (groups: unknown, more: Partial<typeof shop> = {}, lang: "en" | "it" = "it") =>
  supplierAnswer({ groups }, { ...shop, ...more }, policy, lang);

it("gives the plugin the line and the supplier, and nothing else of the order", () => {
  expect(supplierInput({ ...shop, by: "Giulia" } as typeof shop, "FAL-1", "it")).toEqual({
    lang: "it",
    supplierId: "FAL-1",
    lines: [
      {
        id: "a",
        quantity: 2,
        kind: "workshop.shelf",
        values: { model: "oak", width: 95 },
        parts: [side("left", "oil"), side("right", "raw")],
      },
    ],
  });
});

it("takes only approved words, and numbers with an approved label and its own unit", () => {
  expect(read(whole).groups.map(({ part }) => part)).toEqual([null, "left", "right"]);
  for (const row of [
    "Olmo",
    "rovere",
    "Rovere ",
    "",
    3,
    null,
    { ...width, unit: "mm" },
    { label: "Larghezza", value: 47.5 },
    { label: "Pezzi", value: 2, unit: "cm" },
    { ...width, label: "Altezza" },
    { ...width, label: "toString" },
    { ...width, value: "47,5" },
    { ...width, value: Number.NaN },
    { ...width, value: Number.POSITIVE_INFINITY },
    { ...width, value: 1_000_000 },
    { ...width, value: -1_000_000 },
    { ...width, value: 0.1234 },
    { ...width, note: "Nome" },
  ])
    expect(() => read([...whole.slice(0, 2), group(null, [row])]), JSON.stringify(row)).toThrow(
      "invalid document",
    );
  for (const value of [999_999.999, -999_999.999, 0, 0.3])
    expect(() => read([...whole.slice(0, 2), group(null, [{ ...width, value }])])).not.toThrow();
  // Without a declaration nothing passes.
  expect(() => supplierAnswer({ groups: whole }, shop, {}, "it")).toThrow("invalid document");
});

it("refuses an answer without a side, with another side or with another line", () => {
  for (const groups of [
    whole.slice(1),
    [...whole, group("top", ["Rovere"])],
    [...whole, { ...group(null, ["Rovere"]), line: "b" }],
  ])
    expect(() => read(groups)).toThrow("invalid document");
});

it("says that the content is the one of the version before, only when all of it is", () => {
  const { groups } = read(whole);
  // The database gives the keys of an object in its own order.
  const stored = JSON.parse(
    JSON.stringify(groups).replace(
      '{"label":"Larghezza","value":47.5,"unit":"cm"}',
      '{"unit":"cm","label":"Larghezza","value":47.5}',
    ),
  );
  const before = { version: 2, lang: "it" as const, quantity: 2, names, groups: stored };
  expect(read(whole, { before }).same).toBe(2);
  expect(read(whole).same, "the first version").toBeNull();
  for (const change of [
    { quantity: 3 },
    { lang: "en" as const },
    { names: { ...names, left: { it: "Alto", en: "Top" } } },
    { groups: [...groups].reverse() },
  ])
    expect(read(whole, { before: { ...before, ...change } }).same).toBeNull();
});

it("prints the reference, the version, the quantity and each side", async () => {
  const answer = read(whole);
  expect(supplierBlocks(shop, answer, REFERENCE, "it")).toEqual([
    { kind: "text", text: `Riferimento: ${REFERENCE}` },
    { kind: "text", text: "Versione 3" },
    { kind: "line", text: "Quantità: 2" },
    { kind: "text", text: "Rovere" },
    { kind: "row", label: "Larghezza", value: "47,5 cm" },
    { kind: "part", text: "Sinistra" },
    { kind: "text", text: "Finitura: olio" },
    { kind: "row", label: "Pezzi", value: "2" },
    { kind: "part", text: "Destra" },
    { kind: "text", text: "Finitura: grezza" },
  ]);
  const same = supplierBlocks(shop, { ...answer, same: 2 }, REFERENCE, "it");
  expect(same).toContainEqual({ kind: "line", text: "Stesso contenuto della versione 2" });
  const english = JSON.stringify(supplierBlocks(shop, { ...answer, same: 2 }, REFERENCE, "en"));
  expect(english).toMatch(/Reference: .*Version 3.*Same content as version 2.*47\.5 cm.*Left/);
  const file = await supplierPdf(shop, answer, REFERENCE, "it");
  expect(file.subarray(0, 5).toString()).toBe("%PDF-");
  expect(await supplierPdf(shop, answer, REFERENCE, "it"), "same bytes").toEqual(file);
});

it("takes a short declaration, only beside a production sheet and with something approved", () => {
  const directory = new URL("../../../examples/workshop", import.meta.url).pathname;
  const card = JSON.parse(
    withSheets(withShelf(directory, workshopFiles(directory)))["manifest.json"],
  );
  const made = "workshop.production@1";
  const check = (documents: object) => checkStoredManifest({ ...card, documents }).ok;
  expect(check(card.documents), "example").toBe(true);
  const least = { productionDocument: made, supplierSheet: made };
  expect(check({ ...least, supplierRows: ["Oak"] })).toBe(true);
  expect(check({ ...least, supplierNumbers: { Width: "cm", Pieces: "" } })).toBe(true);
  for (const documents of [
    least,
    { ...least, supplierRows: [] },
    { ...least, supplierNumbers: {} },
    { ...least, supplierNumbers: { Width: 1 } },
    { ...least, supplierNumbers: { Width: "<b>" } },
    { ...least, supplierNumbers: { " ": "cm" } },
    { ...least, supplierNumbers: { Width: "x".repeat(17) } },
    { ...least, supplierSheet: "workshop.unknown@1", supplierRows: ["Oak"] },
    { ...least, supplierSheet: "workshop.sign@1", supplierRows: ["Oak"] },
    { supplierSheet: made, supplierRows: ["Oak"] },
    { productionDocument: made, supplierNumbers: { Width: "cm" } },
  ])
    expect(check(documents), JSON.stringify(documents)).toBe(false);
});
