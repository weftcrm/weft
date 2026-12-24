// SPDX-License-Identifier: AGPL-3.0-only
// The exam of a file of prices, without a database: what is a file, and what each row says.
import { expect, it } from "vitest";
import {
  examinePrices,
  MAX_PRICE_FILE_BYTES,
  MAX_PRICE_FILE_ROWS,
  readPriceFile,
  type SalesPrices,
} from "../src/price-exam.ts";
import { MONEY_CAP } from "../src/tax.ts";

const CAP = Number(MONEY_CAP);
const list = { name: "Showroom", currency: "EUR", vatIncluded: true };
const row = { product: "Shelf", variant: "Oak", cents: 12_200 };
const read = (file: unknown) =>
  readPriceFile(new TextEncoder().encode(typeof file === "string" ? file : JSON.stringify(file)));
const article = (model: unknown, width: unknown = 80, kind = "workshop.shelf") => ({
  kind,
  item: { model, width },
});
const label = (en: string) => ({ en, it: en });
const price = (id: string, variant: string, more = {}) => ({
  id,
  price_list_id: "l1",
  variant_id: variant,
  amount_minor: 12_200,
  withdrawn: false,
  line_kind: null,
  line_item: null,
  ...more,
});
const sales: SalesPrices = {
  lists: [
    { id: "l1", name: "Showroom", vat_included: true },
    { id: "l2", name: "Twice", vat_included: true },
    { id: "l3", name: "Twice", vat_included: true },
  ],
  products: [
    { id: "p1", name: "Shelf" },
    { id: "p2", name: "Chair" },
    { id: "p3", name: "Chair" },
  ],
  variants: ["Oak", "Free", "Gone", "Tied", "Same", "Same"].map((name, index) => ({
    id: `v${index}`,
    product_id: "p1",
    name,
  })),
  prices: [
    price("oak", "v0"),
    price("gone", "v2", { withdrawn: true }),
    price("tied", "v3", { line_kind: "workshop.shelf", line_item: { width: 90, model: "oak" } }),
  ],
  kinds: [
    {
      key: "workshop.shelf",
      name: label("Shelf"),
      item: [
        { key: "model", name: label("Model"), values: { oak: label("Oak") } },
        { key: "width", name: label("Width"), min: 60, max: 120 },
      ],
    },
    { key: "workshop.off", name: null, item: null },
  ],
};
function exam(rows: readonly unknown[], mayLink = true, of = list) {
  const file = read({ list: of, rows });
  if (typeof file === "string") throw new Error(file);
  return examinePrices(file, sales, mayLink);
}
const refused = (...rows: unknown[]) =>
  exam(rows).findings.refused.map(({ field, code, rows: at }) => [field, code, ...at]);

it("takes only one closed object with a list in euro and rows, inside its limits", () => {
  const rows = [row];
  expect(read({ list, rows })).toEqual({ list: { name: "Showroom", vatIncluded: true }, rows });
  for (const file of [
    "",
    "[]",
    "null",
    "{",
    { rows },
    { list },
    { list, rows: [] },
    { list, rows: {} },
    { list, rows, note: "x" },
    { list: { ...list, note: "x" }, rows },
    { list: { ...list, currency: "USD" }, rows },
    { list: { ...list, vatIncluded: "yes" }, rows },
    { list: { ...list, name: " " }, rows },
    { list: { ...list, name: "x".repeat(81) }, rows },
    { list: { ...list, name: "a\nb" }, rows },
    { list: { ...list, name: "\ud800" }, rows },
    `{"list":${JSON.stringify(list)},"rows":[{"product":"a","product":"b"}]}`,
  ])
    expect(read(file), JSON.stringify(file)).toBe("file_invalid");
  expect(readPriceFile(new Uint8Array([0x7b, 0xff, 0x7d]))).toBe("file_invalid");
  const many = (count: number) => ({ list, rows: Array(count).fill(row) });
  expect(read(many(MAX_PRICE_FILE_ROWS))).toHaveProperty("rows");
  expect(read(many(MAX_PRICE_FILE_ROWS + 1))).toBe("too_many_rows");
  const text = JSON.stringify({ list, rows });
  expect(read(text.padEnd(MAX_PRICE_FILE_BYTES))).toHaveProperty("rows");
  expect(read(text.padEnd(MAX_PRICE_FILE_BYTES + 1))).toBe("file_too_large");
});

it("says what is new and what is equal, and plans only what is new", () => {
  const { findings, plan, listId } = exam([
    row,
    { ...row, variant: "Free", article: null },
    { ...row, variant: "Gone" },
    { ...row, variant: "Tied", article: article("oak", 90) },
    { product: "Bench", variant: "Short", cents: 0, article: article("oak", 60) },
    { product: "Bench", variant: "Long", cents: CAP },
    { ...row, variant: "Oak 2" },
  ]);
  expect(findings).toEqual({
    new: [
      { field: "price", rows: [2, 5, 6, 7] },
      { field: "article", rows: [5] },
      { field: "variant", rows: [5, 6, 7] },
      { field: "product", rows: [5] },
    ],
    equal: [
      { field: "price", rows: [1, 3, 4] },
      { field: "withdrawn", rows: [3] },
    ],
    refused: [],
  });
  expect(listId).toBe("l1");
  expect(plan.map(({ productId, variantId }) => [productId, variantId])).toEqual([
    ["p1", "v1"],
    [null, null],
    [null, null],
    ["p1", null],
  ]);
  const linked = exam([{ ...row, article: article("oak") }]);
  expect(linked.findings.new).toEqual([{ field: "article", rows: [1] }]);
  expect(linked.plan).toMatchObject([{ priceId: "oak", variantId: "v0" }]);
  expect(exam([row], true, { ...list, name: "Winter" })).toMatchObject({
    listId: null,
    findings: { new: [{ field: "list", rows: [] }, { field: "price" }], equal: [] },
  });
});

it("refuses each wrong row with its field and its number", () => {
  const wrong: [unknown, string, string][] = [
    [null, "row", "invalid"],
    [{ ...row, euro: 1 }, "row", "invalid"],
    [{ ...row, product: "" }, "product", "invalid"],
    [{ ...row, variant: 7 }, "variant", "invalid"],
    ...[-1, 1.5, "12200", null, CAP + 1].map((cents): [unknown, string, string] => [
      { ...row, cents },
      "price",
      "invalid",
    ]),
    ...[[], "oak", { kind: "workshop.shelf" }, { ...article("oak"), note: 1 }].map(
      (one): [unknown, string, string] => [{ ...row, article: one }, "article", "invalid"],
    ),
    [{ ...row, cents: 12_201 }, "price", "amount"],
    [{ ...row, product: "Chair" }, "product", "ambiguous"],
    [{ ...row, variant: "Same" }, "variant", "ambiguous"],
    [{ ...row, variant: "Tied" }, "article", "other_article"],
    [{ ...row, variant: "Tied", article: article("oak", 91) }, "article", "other_article"],
    ...[
      article("oak", 80, "workshop.table"),
      article("pine"),
      article("toString"),
      article("oak", 59),
      article("oak", 121),
      article("oak", "80"),
      { kind: "workshop.shelf", item: { model: "oak" } },
      { kind: "workshop.shelf", item: { model: "oak", width: 80, depth: 1 } },
    ].map((one): [unknown, string, string] => [
      { ...row, article: one },
      "article",
      "unknown_article",
    ]),
    [{ ...row, article: article("oak", 80, "workshop.off") }, "article", "plugin_off"],
    [{ ...row, article: article("oak", 90) }, "article", "article_taken"],
    [{ ...row, variant: "Gone", article: article("oak") }, "article", "article_withdrawn"],
  ];
  for (const [one, field, code] of wrong)
    expect(refused(one), JSON.stringify(one)).toEqual([[field, code, 1]]);
  expect(refused(row, { ...row, variant: "Free" }, row)).toEqual([["row", "repeated", 3]]);
  const tie = (variant: string) => ({ ...row, variant, article: article("oak") });
  expect(refused(tie("Oak"), tie("Free"))).toEqual([["article", "repeated", 2]]);
  expect(exam([{ ...row, article: article("oak") }], false).findings.refused).toEqual([
    { field: "article", code: "article_right", rows: [1] },
  ]);
  const vat = exam([row], true, { ...list, vatIncluded: false });
  expect(vat.findings.refused).toEqual([{ field: "list", code: "vat", rows: [] }]);
  const twice = exam([row], true, { ...list, name: "Twice" });
  expect(twice.findings.refused).toEqual([{ field: "list", code: "ambiguous", rows: [] }]);
});

it("gives another digest when the file or Sales is another one, and never a value", () => {
  const first = exam([row, { ...row, variant: "Private 77", cents: 987_654 }]);
  expect(JSON.stringify([first.findings, first.digest])).not.toMatch(/Private|987654|Shelf/);
  expect(exam([row, { ...row, variant: "Private 77", cents: 987_654 }]).digest).toBe(first.digest);
  expect(exam([row, { ...row, variant: "Private 77", cents: 987_655 }]).digest).not.toBe(
    first.digest,
  );
  const file = read({ list, rows: [{ ...row, variant: "Free" }] });
  if (typeof file === "string") throw new Error(file);
  const now = examinePrices(file, sales, true).digest;
  // The same findings, for another row of Sales.
  const other = sales.variants.map((one) => (one.name === "Free" ? { ...one, id: "v9" } : one));
  expect(examinePrices(file, { ...sales, variants: other }, true).digest).not.toBe(now);
});
