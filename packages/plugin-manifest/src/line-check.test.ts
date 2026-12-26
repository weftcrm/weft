// SPDX-License-Identifier: MIT
import type { AnySchema } from "ajv";
import Ajv2020 from "ajv/dist/2020";
import { expect, it } from "vitest";
import { checkManifestJson, lineText, summarize } from "./index.ts";
import { MANIFEST_SCHEMA } from "./schema.ts";

const validate = new Ajv2020({ allErrors: true, strict: true }).compile(
  MANIFEST_SCHEMA as AnySchema,
);
const both = (text: string) => ({ it: text, en: text });
const RULES = {
  name: both("Shelf"),
  text: both("Shelf {model} {width} cm"),
  fields: [
    { key: "model", name: both("Model"), values: { oak: both("Oak"), pine: both("Pine") } },
    { key: "width", name: both("Width"), min: 60, max: 120 },
  ],
  item: ["model", "width"],
  parts: {
    names: { left: both("Left"), right: both("Right") },
    fields: [{ key: "finish", name: both("Finish"), values: { raw: both("Raw") } }],
    layouts: [{ parts: ["left", "right"], when: { width: { min: 91, max: 120 } } }],
  },
  rows: [{ when: { finish: { in: ["raw"] }, model: { in: ["oak"] } } }],
};

function card(change: (rules: any, kind: any, manifest: any) => void = () => undefined) {
  const check = structuredClone(RULES);
  const kind = {
    key: "carpentry.shelf",
    schema: "./shelf.json",
    capability: "sales.quotes",
    version: "1.0.0",
    printable: true,
    itemRef: "price",
    check,
  };
  const manifest = {
    format: 2,
    id: "com.example.shelves",
    version: "1.0.0",
    publisher: "bottega",
    engines: { weft: ">=0.1.0 <1.0.0" },
    requiresCapabilities: { "sales.quotes": "1.0.0" },
    providesCapabilities: {},
    data: {
      adds: { recordTypes: [], lineKinds: [kind] },
      grants: [],
      export: false,
      search: [],
    },
    actions: [],
  };
  change(check, kind, manifest);
  return manifest;
}
const issue = (change: Parameters<typeof card>[0]) => {
  const checked = checkManifestJson(JSON.stringify(card(change)));
  return checked.ok
    ? "accepted"
    : checked.issues[0]?.path.replace("manifest.data.adds.lineKinds[0].check", "");
};

it("accepts the rules of a line kind and tells the owner what each line keeps", () => {
  expect(validate(card())).toBe(true);
  const checked = checkManifestJson(JSON.stringify(card()));
  if (!checked.ok) throw Error(JSON.stringify(checked.issues));
  expect(JSON.stringify(summarize(checked.manifest, "en"))).toMatch(
    /Weft checks every line .*carpentry\.shelf.* Each line keeps only this data: .*Model.*Width.*Finish/,
  );
  expect(JSON.stringify(summarize(checked.manifest, "it"))).toContain("Weft controlla ogni riga");
});

it("refuses rules that name something the card does not declare", () => {
  const cases: [string, Parameters<typeof card>[0]][] = [
    ["", (_, kind) => delete kind.capability],
    ["", (_, kind) => delete kind.version],
    ["", (_, kind) => (kind.itemRef = "text")],
    ["", (_, __, manifest) => (manifest.requiresCapabilities = {})],
    ["", (_, __, manifest) => (manifest.providesCapabilities = { "sales.quotes": "1.0.0" })],
    [".fields", (r) => r.fields.push(r.fields[0])],
    [".fields", (r) => (r.parts.fields[0].key = "model")],
    [".fields", (r) => (r.parts.fields[0].key = "part")],
    [".fields", (r) => (r.fields[1].key = "parts")],
    [".fields", (r) => (r.fields[0].min = 1)],
    [".fields", (r) => delete r.fields[1].max],
    [".fields", (r) => (r.fields[1].min = 121)],
    [".fields", (r) => (r.fields[0].values = {})],
    [".item", (r) => (r.item = ["finish"])],
    [".text.en", (r) => (r.text.en = "Shelf {finish}")],
    [".parts.layouts", (r) => (r.parts.layouts[0].parts = ["left", "middle"])],
    [".parts.layouts", (r) => (r.parts.layouts[0].when = { finish: { in: ["raw"] } })],
    [".rows", (r) => (r.rows[0].when = { colour: { in: ["red"] } })],
    [".rows", (r) => (r.rows[0].when = { finish: { in: ["gold"] } })],
    [".rows", (r) => (r.rows[0].when = { finish: { min: 1, max: 2 } })],
    [".rows", (r) => (r.rows[0].when = { width: { in: ["oak"] } })],
    [".rows", (r) => (r.rows[0].when = { width: { min: 10, max: 70 } })],
  ];
  for (const [index, [path, change]] of cases.entries())
    expect(issue(change), `${index} ${path}`).toBe(path);
});

it("measures the text in the form in which it is saved", () => {
  expect(lineText("  Shelf  {model} ")).toBe("Shelf  {model}");
  const spaced = (text: string) => issue((r) => (r.text = both(text)));
  expect(spaced(" Shelf {model} ")).toBe("accepted");
  expect(spaced(" ")).not.toBe("accepted");
  expect(spaced("Shelf\u2028")).not.toBe("accepted");
});

it("measures the whole sentence, with the longest value in every place", () => {
  /** A sentence of 500 characters with these spaces around the text of the line, plus `extra`. */
  const sized = (extra: number, before = "", after = "") =>
    issue((r) => {
      const name = both("N".repeat(40));
      r.fields[0].values.pine = name;
      r.fields[1].max = 1_000;
      r.parts.names = { left: name, right: name, one: both("One") };
      r.parts.fields = ["finish", "colour"].map((key) => ({
        key,
        name: both(key),
        values: { raw: both("Raw"), long: name },
      }));
      // The longest layout counts, wherever it is. Two parts with the longest names: 254.
      r.parts.layouts = [{ parts: ["one"] }, { parts: ["left", "right"] }, { parts: ["one"] }].map(
        (layout) => ({ ...layout, when: { width: { min: 60, max: 90 } } }),
      );
      // Four times the model, 160, with the width, 4. The rest is text, and 🪵 is one character.
      const rest = `🪵${"T".repeat(81 + extra - after.length)}`;
      r.text = both(`${before}${rest}${"{model}".repeat(4)}{width}${after}`);
    });
  // Spaces at the two ends are not saved. Spaces before the first part are in the sentence.
  for (const [before, after] of [
    ["", ""],
    ["   ", ""],
    ["", "   "],
  ] as const) {
    expect(sized(0, before, after), JSON.stringify([500, before, after])).toBe("accepted");
    expect(sized(1, before, after), JSON.stringify([501, before, after])).toBe(".text.it");
  }
});

it("refuses free text, prices and a printed text that a quote line cannot hold", () => {
  for (const change of [
    (r) => (r.fields[0].pattern = ".*"),
    (r) => (r.price = 100),
    (r) => (r.rows[0].is = "allowed"),
    (r) => (r.fields[1].max = 1.5),
    (r) => (r.name.en = "<b>"),
  ] as Parameters<typeof card>[0][]) {
    expect(validate(card(change))).toBe(false);
    expect(issue(change)).not.toBe("accepted");
  }
  const long = both("x".repeat(40));
  const names = Object.fromEntries(["a", "b", "c", "d", "e", "f"].map((key) => [key, long]));
  expect(
    issue((r) => {
      r.parts.names = names;
      r.parts.layouts[0].parts = Object.keys(names);
      r.parts.fields[0].values = { raw: long };
    }),
  ).toBe(".text.it");
});

it("accepts a part that is open for production, and tells the owner what it means", () => {
  const later = (rules: any) => {
    rules.parts.fields[0].values.later = both("Later");
    rules.rows.push({ when: { finish: { in: ["later"] } }, is: "production" });
  };
  expect(validate(card(later))).toBe(true);
  const told = (change: Parameters<typeof card>[0], lang: "en" | "it") => {
    const checked = checkManifestJson(JSON.stringify(card(change)));
    if (!checked.ok) throw Error(JSON.stringify(checked.issues));
    return JSON.stringify(summarize(checked.manifest, lang));
  };
  expect(told(later, "en")).toContain("with a part that is still to complete");
  expect(told(later, "it")).toContain("con una parte ancora da completare");
  // A card without the statement says nothing new.
  expect(told(() => undefined, "en")).not.toContain("still to complete");
  // Product, size and price are signed, so a line without parts has nothing to leave open.
  expect(
    issue((r) => {
      delete r.parts;
      r.rows = [{ when: {} }, { when: { model: { in: ["oak"] } }, is: "production" }];
    }),
  ).toBe(".rows");
});

it("counts the words of an open part in the longest text", () => {
  /** Two parts with the longest names and values, and `length` characters of text. */
  const sized = (length: number, is?: string) =>
    issue((r) => {
      const name = both("N".repeat(40));
      r.fields[0].values = { oak: name };
      r.text = both(`${"T".repeat(length)}${"{model}".repeat(4)}`);
      r.parts.names = { left: name, right: name };
      r.parts.fields = ["finish", "colour"].map((key) => ({
        key,
        name: both(key),
        values: { raw: name },
      }));
      r.rows.push({ when: { finish: { in: ["raw"] } }, ...(is && { is }) });
    });
  const fits = (is?: string) => {
    let length = 1;
    while (sized(length, is) === "accepted") length++;
    return length;
  };
  // " · da completare" for each of the two parts.
  expect(fits() - fits("production")).toBe(2 * " · da completare".length);
});

it("accepts disjoint size ranges and a ceiling, but no price or percentage", () => {
  const width = {
    ranges: [
      { min: 60, max: 80 },
      { min: 90, max: 120 },
    ],
    ceil: [80, 100],
    cap: 100,
  };
  const custom = { group: "shelves", baseItem: { width } };
  expect(issue((r) => (r.customSize = custom))).toBe("accepted");
  for (const bad of [
    { ...custom, bps: 20 },
    { ...custom, price: 200 },
    { ...custom, group: "" },
    { ...custom, baseItem: { model: width } },
    { ...custom, baseItem: { finish: width } },
    ...[
      { ceil: [100, 80] },
      { ceil: [80, 80] },
      { cap: 101 },
      { ranges: [{ min: 59, max: 80 }] },
      { ranges: [{ min: 80, max: 60 }] },
      {
        ranges: [
          { min: 60, max: 90 },
          { min: 80, max: 120 },
        ],
      },
    ].map((change) => ({ ...custom, baseItem: { width: { ...width, ...change } } })),
  ])
    expect(issue((r) => (r.customSize = bad))).not.toBe("accepted");
});
