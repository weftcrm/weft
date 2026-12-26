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
        {
          key: "width",
          name: label("Width"),
          min: 60,
          max: 120,
          ranges: [
            { min: 60, max: 80 },
            { min: 90, max: 120 },
          ],
        },
      ],
    },
    { key: "workshop.off", name: null, item: null },
  ],
};
function exam(rows: readonly unknown[], mayLink = true, of = list) {
  const file = read({ list: of, rows });
  if (typeof file === "string" || "inexact" in file) throw new Error(JSON.stringify(file));
  return examinePrices(file, { sales, link: mayLink });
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

it("takes a number only when Weft keeps the same one, and says its line", () => {
  const file = (cents: string, width = "80") =>
    `{"list":${JSON.stringify(list)},\n"rows":[\n{"product":"1e-400","variant":"Oak",\n"cents":${cents},"article":{"kind":"workshop.shelf","item":\n{"model":"oak","width":${width}}}}]}`;
  for (const cents of [
    "1e-400",
    "1000.00000000000000000001",
    "9007199254740993",
    "1e400",
    "0.10000000000000000001",
  ])
    expect(read(file(cents)), cents).toEqual({ inexact: 4 });
  expect(read(file("1000", "80.00000000000000001"))).toEqual({ inexact: 5 });
  // Another way to write the same number is that number.
  for (const cents of ["1000", "1000.0", "1e3", "10.00E+2", "0.0", "1.5"])
    expect(read(file(cents, "80.0")), cents).toHaveProperty("rows");
});

it("refuses a name with a character that a person cannot see, and says where", () => {
  // Control, format, direction, separators, blank letters, selectors and private use.
  for (const code of [
    0x0a, 0x85, 0xad, 0x200b, 0x200d, 0x202e, 0x2066, 0xfeff, 0xe0041, 0x2028, 0x2029, 0x115f,
    0x3164, 0x2800, 0x34f, 0xfe0f, 0xe000, 0xffff,
  ]) {
    const name = `Oak${String.fromCodePoint(code)}100`;
    const where = `U+${code.toString(16)}`;
    expect(refused(row, { ...row, product: name }), where).toEqual([["product", "invisible", 2]]);
    expect(refused({ ...row, variant: name }), where).toEqual([["variant", "invisible", 1]]);
    expect(exam([row], true, { ...list, name }).findings.refused, where).toEqual([
      { field: "list", code: "invisible", rows: [] },
    ]);
  }
  expect(refused({ ...row, product: "\ufeff" }), "alone").toEqual([["product", "invisible", 1]]);
  // Half of a pair stays a name that is not valid, as before.
  for (const half of ["Oak\ud83d", "\ude00"])
    expect(refused({ ...row, product: half }), "half").toEqual([["product", "invalid", 1]]);
  // Composed and combined letters, and other scripts.
  for (const name of [
    "Caffè",
    "Caffe\u0300",
    "Šárka",
    "Q\u0323\u0307",
    "किताब",
    "木 80",
    "Ø½″ – “A”",
  ])
    expect(refused({ ...row, product: name }), name).toEqual([]);
});

it("reads a space of a web page as an ordinary one, and leaves an emoji as it is", () => {
  const spaced = { ...list, name: "Show\u00a0room" };
  expect(read({ list: spaced, rows: [row] })).toMatchObject({ list: { name: "Show room" } });
  const { findings, plan } = exam([
    { ...row, product: "Book\u00a0shelf", variant: "Oak\u202f80 \u2764\ufe0f" },
    { ...row, product: "Book shelf", variant: "Oak 80 \u2764\ufe0f" },
  ]);
  expect(findings.refused).toEqual([{ field: "row", code: "repeated", rows: [2] }]);
  expect(plan).toMatchObject([{ product: "Book shelf", variant: "Oak 80 \u2764\ufe0f" }]);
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
      article("oak", 85),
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
  if (typeof file === "string" || "inexact" in file) throw new Error(JSON.stringify(file));
  const now = examinePrices(file, { sales, link: true }).digest;
  // The same findings, for another row of Sales.
  const other = sales.variants.map((one) => (one.name === "Free" ? { ...one, id: "v9" } : one));
  expect(examinePrices(file, { sales: { ...sales, variants: other }, link: true }).digest).not.toBe(
    now,
  );
});
