// SPDX-License-Identifier: MIT
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseBlock, VIEW_CONTENT_SCHEMA, VIEW_LIMITS } from "@weft/plugin-ui";
import type { AnySchema } from "ajv";
import Ajv2020 from "ajv/dist/2020";
import { describe, expect, it, vi } from "vitest";
import { formatManifestIssue } from "./errors.ts";
import { checkManifestJson } from "./json.ts";
import { MANIFEST_SCHEMA } from "./schema.ts";
import { checkManifest, checkManifestView } from "./validate.ts";

const ajv = new Ajv2020({ allErrors: true, strict: true });
const validate = ajv.compile(MANIFEST_SCHEMA as AnySchema);

it("rebuilds the view character table from the pinned Unicode 17.0.0 extract", () => {
  const kit = join("..", "plugin-ui");
  const generated = execFileSync(
    "node",
    ["tools/generate-view-characters.mjs", "--snapshot", "tools/ucd-17.0.0.txt"],
    { cwd: kit, encoding: "utf8" },
  );
  expect(generated).toBe(readFileSync(join(kit, "src", "view-characters.ts"), "utf8"));
});

function greeting(component = "list") {
  return {
    slot: "contact.detail.tab",
    kind: "declarative",
    view: "./ui/greeting.json",
    content: {
      title: { en: "Greetings", it: "Saluti" },
      messages: { en: { title: "Hi" }, it: { title: "Ciao" } },
      blocks: [{ component, label: "title", empty: "title", items: [{ id: "one", title: "Hi" }] }],
    },
  };
}

it("refuses unknown slots and components with matching codes at admission and render", () => {
  for (const [view, code, path] of [
    [{ ...greeting(), slot: "contact.not.available" }, "unknown_slot", ".slot"],
    [greeting("widget"), "unknown_component", ".content.blocks[0].component"],
  ] as const) {
    const card = { ...vendite(), ui: [view] };
    expect(validate(card)).toBe(false);
    expect(checkManifestJson(JSON.stringify(card))).toMatchObject({
      ok: false,
      issues: [{ code, path: `manifest.ui[0]${path}` }],
    });
    expect(checkManifestView(view)).toEqual({ ok: false, issue: { code, path: `view${path}` } });
  }
  expect(formatManifestIssue({ code: "unknown_slot", path: "manifest.ui[0].slot" }, "it")).toBe(
    "[unknown_slot] manifest.ui[0].slot: La vista indica uno spazio di Weft sconosciuto.",
  );
});

function expectViewIssue(view: unknown, code: string, path: string, schemaAccepts = false) {
  const card = { ...vendite(), ui: [view] };
  expect(validate(card)).toBe(schemaAccepts);
  expect(checkManifestJson(JSON.stringify(card))).toMatchObject({
    ok: false,
    issues: [{ code, path: `manifest.ui[0]${path}` }],
  });
  expect(checkManifestView(view)).toEqual({ ok: false, issue: { code, path: `view${path}` } });
}

it("refuses Unicode controls and invisible plugin text at admission and render", () => {
  const tagCharacters = Array.from({ length: 0x80 }, (_, i) => 0xe0000 + i);
  for (const point of [
    0x0000,
    0x0009,
    0x000a,
    0x001f,
    0x007f,
    0x0080,
    0x0085,
    0x009f,
    0x061c,
    0x200e,
    0x200f,
    0x202a,
    0x202b,
    0x202c,
    0x202d,
    0x202e,
    0x2066,
    0x2067,
    0x2068,
    0x2069,
    0x206a,
    0x206b,
    0x206c,
    0x206d,
    0x206e,
    0x206f,
    0x00ad,
    0x034f,
    0x180e,
    0x200b,
    0x200c,
    0x200d,
    0x2060,
    0x2061,
    0x2062,
    0x2063,
    0x2064,
    0xfeff,
    0xfff9,
    0xfffa,
    0xfffb,
    0x115f,
    0x1160,
    0x3164,
    0xffa0,
    0x2800,
    0x2028,
    0x2029,
    0xd800,
    0xe000,
    0x0378,
    ...tagCharacters,
  ]) {
    const view = greeting();
    view.content.title.en = `Sample${String.fromCodePoint(point)}text`;
    expectViewIssue(view, "pattern", ".content.title.en");
  }
  for (const title of ["\u00A0 ", "\u0301", "\uFE0E", "\uFE0F", " \u{E0100}", "\u{E01EF} "]) {
    const view = greeting();
    view.content.title.en = title;
    expectViewIssue(view, "pattern", ".content.title.en");
  }
  for (const title of ["✈\uFE0F", "文字\u{E0100}", "مرحبا"]) {
    const view = greeting();
    view.content.title.en = title;
    expect(validate({ ...vendite(), ui: [view] })).toBe(true);
    expect(checkManifestView(view)).toEqual({ ok: true, view });
  }
});

it("pins Unicode 17 text and refuses a fourth consecutive combining mark", () => {
  expect(VIEW_CONTENT_SCHEMA.properties.title.properties.en.pattern).not.toContain("\\p{");
  for (const mark of ["\u030D", "\u1AD0"]) {
    const view = greeting();
    const three = mark.repeat(3);
    view.content.title.en = `a${three}b${three}`;
    const card = { ...vendite(), ui: [view] };
    expect(validate(card)).toBe(true);
    expect(checkManifestJson(JSON.stringify(card)).ok).toBe(true);
    expect(checkManifestView(view)).toEqual({ ok: true, view });

    view.content.title.en = `a${three}${mark}`;
    expectViewIssue(view, "pattern", ".content.title.en");
  }
  const view = greeting();
  view.content.title.en = "\u{1FAEA}";
  expect(validate({ ...vendite(), ui: [view] })).toBe(true);
  expect(checkManifestJson(JSON.stringify({ ...vendite(), ui: [view] })).ok).toBe(true);
  expect(checkManifestView(view)).toEqual({ ok: true, view });
});

it("checks option bounds, field names, message keys and line-kind exclusions", () => {
  const view = greeting();
  const choice = {
    component: "field",
    input: "choice",
    label: "title",
    name: "test_field",
    options: Array.from({ length: 8 }, (_, i) => ({ value: `item-${i}`, label: "title" })),
  };
  const withBlock = (block: object) => ({ ...view, content: { ...view.content, blocks: [block] } });
  const atLimit = withBlock(choice);
  expect(validate({ ...vendite(), ui: [atLimit] })).toBe(true);
  expect(checkManifestView(atLimit)).toEqual({ ok: true, view: atLimit });
  for (const options of [[], [...choice.options, { value: "item-8", label: "title" }]]) {
    expectViewIssue(withBlock({ ...choice, options }), "length", ".content.blocks[0].options");
  }
  expectViewIssue(
    withBlock({ ...choice, name: "Test-field" }),
    "pattern",
    ".content.blocks[0].name",
  );
  expectViewIssue(
    withBlock({ ...choice, label: "title..key" }),
    "pattern",
    ".content.blocks[0].label",
  );
  expectViewIssue(
    {
      ...view,
      content: {
        ...view.content,
        messages: { ...view.content.messages, en: { "bad-key": "Sample" } },
      },
    },
    "pattern",
    ".content.messages.en",
  );
  expectViewIssue({ ...view, lineKind: "sample.line" }, "value", ".lineKind", true);
});

it("keeps the manifest block schema and the standalone parser aligned on shared shapes", () => {
  const view = greeting();
  const option = { label: "title", value: "one" };
  const item = { id: "one", title: "Hi" };
  const button = { component: "button", label: "title", variant: "secondary", submit: true };
  const list = { component: "list", label: "title", empty: "title", items: [item] };
  const field = {
    component: "field",
    input: "text",
    name: "sample",
    label: "title",
    hint: "title",
    required: false,
    value: "",
  };
  const choice = { ...field, input: "choice", options: [option], value: "one" };
  const withBlock = (block: object) => ({ ...view, content: { ...view.content, blocks: [block] } });
  for (const [block, accepted] of [
    [button, true],
    [{ ...button, action: "sales.quote.draft@1" }, true],
    [{ ...button, action: "core.contact.read@1" }, false],
    [{ ...button, action: "<script>alert(1)</script>" }, false],
    [{ ...button, action: "sales.quote.draft" }, false],
    [list, true],
    [field, true],
    [choice, true],
    [{ ...button, label: "bad-key" }, false],
    [{ ...button, variant: "custom" }, false],
    [{ ...button, submit: "yes" }, false],
    [{ ...list, items: [{ ...item, style: "custom" }] }, false],
    [{ ...list, items: [{ id: "one" }] }, false],
    [{ ...field, options: [] }, false],
    [{ ...field, name: "bad-name" }, false],
    [{ ...choice, input: "other" }, false],
    [{ ...choice, options: [] }, false],
    [{ ...choice, options: [{ ...option, className: "custom" }] }, false],
    [{ ...choice, options: [{ value: "one" }] }, false],
  ] as const) {
    expect(parseBlock(block).ok).toBe(accepted);
    expect(validate({ ...vendite(), ui: [withBlock(block)] })).toBe(accepted);
    expect(checkManifestView(withBlock(block)).ok).toBe(accepted);
  }
  for (const block of [
    { ...list, items: [item, item] },
    { ...choice, options: [option, option] },
    { ...choice, value: "missing" },
  ]) {
    expect(parseBlock(block).ok).toBe(false);
    expectViewIssue(withBlock(block), "value", ".content.blocks[0]", true);
  }
});

it("bounds the static view at each boundary and accepts only plain text and known properties", () => {
  const at = greeting();
  const item = (index: number) => ({ id: `row-${index}`, title: "x".repeat(VIEW_LIMITS.text) });
  const block = {
    component: "list",
    label: "title",
    empty: "title",
    items: Array.from({ length: VIEW_LIMITS.entries }, (_, i) => item(i)),
  };
  at.content.blocks = Array.from({ length: VIEW_LIMITS.blocks }, () => block);
  const card = { ...vendite(), ui: [at] };
  expect(validate(card)).toBe(true);
  expect(checkManifestJson(JSON.stringify(card)).ok).toBe(true);
  expect(checkManifestView(at).ok).toBe(true);

  const bilingual = greeting();
  const long = "🌱".repeat(VIEW_LIMITS.text);
  bilingual.content.title.en = long;
  const labels = Object.fromEntries(
    Array.from({ length: VIEW_LIMITS.messages - 1 }, (_, index) => [`m${index}`, "Sample"]),
  );
  bilingual.content.messages.en = { ...labels, title: "Hi" };
  expect(validate({ ...card, ui: [bilingual] })).toBe(true);
  expect(checkManifestView(bilingual).ok).toBe(true);

  const check = (view: unknown, code: string, path: string, inSchema = false) => {
    expect(validate({ ...card, ui: [view] })).toBe(inSchema);
    expect(checkManifest({ ...card, ui: [view] })).toMatchObject({
      ok: false,
      issues: [{ code, path: `manifest.ui[0]${path}` }],
    });
    expect(checkManifestView(view)).toEqual({ ok: false, issue: { code, path: `view${path}` } });
  };
  check(
    { ...at, content: { ...at.content, blocks: [...at.content.blocks, block] } },
    "length",
    ".content.blocks",
  );
  const viewWith = (value: object) => ({ ...at, content: { ...at.content, blocks: [value] } });
  check(
    { ...bilingual, content: { ...bilingual.content, title: { en: `${long}🌱`, it: "Saluti" } } },
    "length",
    ".content.title.en",
  );
  check(
    {
      ...bilingual,
      content: {
        ...bilingual.content,
        messages: {
          ...bilingual.content.messages,
          en: { ...bilingual.content.messages.en, extra: "One more" },
        },
      },
    },
    "length",
    ".content.messages.en",
  );
  check(
    { ...bilingual, content: { ...bilingual.content, title: { en: " ", it: "Saluti" } } },
    "pattern",
    ".content.title.en",
  );
  check(
    viewWith({ ...block, items: [...block.items, item(VIEW_LIMITS.entries)] }),
    "length",
    ".content.blocks[0].items",
  );
  check(
    viewWith({ ...block, items: [{ id: "one", title: "x".repeat(VIEW_LIMITS.text + 1) }] }),
    "length",
    ".content.blocks[0].items[0].title",
  );
  for (const title of ["bad\u202E", "bad\u0000", "bad\u0085", "\uD800"]) {
    check(
      viewWith({ ...block, items: [{ id: "one", title }] }),
      "pattern",
      ".content.blocks[0].items[0].title",
    );
  }
  const nested = viewWith({ ...block, items: [{ id: "one", title: "Hi", child: {} }] });
  expect(checkManifestJson(JSON.stringify({ ...card, ui: [nested] }))).toMatchObject({
    ok: false,
    issues: [{ code: "depth", path: "manifest" }],
  });
  for (const property of ["children", "style", "className", "onClick", "href", "html", "script"]) {
    check(
      viewWith({ ...block, [property]: "javascript:alert(1)" }),
      "unknown_property",
      ".content.blocks[0]",
    );
  }
  check(
    { ...at, content: { ...at.content, messages: { ...at.content.messages, it: {} } } },
    "reference",
    ".content.messages.it",
    true,
  );
});

function vendite(): Record<string, unknown> {
  return JSON.parse(readFileSync("fixtures/vendite.manifest.json", "utf8")) as Record<
    string,
    unknown
  >;
}

describe("MANIFEST_SCHEMA", () => {
  it("accepts every fixture the validator accepts", () => {
    const names = readdirSync("fixtures")
      .filter((name) => name.endsWith(".json"))
      .sort();
    expect(names).toEqual(["bottega.manifest.json", "vendite.manifest.json"]);
    for (const name of names) {
      const raw: unknown = JSON.parse(readFileSync(`fixtures/${name}`, "utf8"));
      const checked = checkManifest(raw);
      expect(checked.ok, name).toBe(true);
      expect(validate(raw), `${name}: ${JSON.stringify(validate.errors)}`).toBe(true);
    }
  });

  it("rejects a wildcard field, a framed view, an unknown property and a bare action id", () => {
    const star = vendite();
    star.data = {
      grants: [{ resource: "core.contact", op: "read", fields: ["*"] }],
      export: false,
      search: [],
    };
    expect(validate(star)).toBe(false);
    expect(checkManifest(star).ok).toBe(false);

    const framed = vendite();
    framed.ui = [{ slot: "contact.detail.tab", kind: "frame", view: "./ui/detail.view.json" }];
    expect(validate(framed)).toBe(false);
    expect(checkManifest(framed).ok).toBe(false);

    const extra = vendite();
    extra.theme = "dark";
    expect(validate(extra)).toBe(false);
    expect(checkManifest(extra).ok).toBe(false);

    const bare = vendite();
    bare.actions = [
      {
        id: "sales.quote.draft",
        version: 1,
        risk: "read",
        effects: [],
        calls: ["core.contact.read"],
      },
    ];
    expect(validate(bare)).toBe(false);
    expect(checkManifest(bare).ok).toBe(false);

    const wildcardEffect = vendite();
    wildcardEffect.actions = [
      { id: "sales.quote.draft", version: 1, risk: "money", effects: ["payments.*"] },
    ];
    expect(validate(wildcardEffect)).toBe(false);
    expect(checkManifest(wildcardEffect).ok).toBe(false);

    const byPlugin = vendite();
    byPlugin.requiresCapabilities = { "com.weft.vendite": "^1" };
    expect(validate(byPlugin)).toBe(false);
    expect(checkManifest(byPlugin).ok).toBe(false);

    const duplicate = vendite();
    const data = duplicate.data as { grants: unknown[] };
    data.grants = [
      { resource: "core.contact", op: "read", fields: ["name"] },
      { resource: "core.contact", op: "read", fields: ["phone"] },
    ];
    expect(validate(duplicate)).toBe(true);
    expect(checkManifest(duplicate).ok).toBe(false);
  });

  it("agrees with the validator on an engine range, an action reference bound and a connector path limit", () => {
    function withEngine(range: string): Record<string, unknown> {
      const raw = vendite();
      raw.engines = { weft: range };
      return raw;
    }
    function actionId(length: number): string {
      return `a.b${"x".repeat(length - 3)}`;
    }
    function withCall(ref: string): Record<string, unknown> {
      const raw = vendite();
      raw.actions = [
        {
          id: "sales.quote.draft",
          version: 1,
          risk: "read",
          effects: [],
          calls: [ref],
        },
      ];
      return raw;
    }
    function withPaths(count: number): Record<string, unknown> {
      const raw = vendite();
      raw.connectors = [
        {
          id: "catalog_feed",
          baseUrl: "configured-at-install",
          methods: ["POST"],
          paths: Array.from({ length: count }, (_item, index) => `/v1/p${index}`),
          secretRef: "catalog_token",
          maxBodyKb: 512,
        },
      ];
      return raw;
    }
    const cases = [
      { name: "engine range", raw: withEngine(">=1.2.0 <2.0.0"), ok: true },
      { name: "engine text", raw: withEngine("not-a-range"), ok: false },
      { name: "action version ceiling", raw: withCall("core.contact.read@2147483647"), ok: true },
      {
        name: "action version above the ceiling",
        raw: withCall("core.contact.read@2147483648"),
        ok: false,
      },
      { name: "action id of 120 characters", raw: withCall(`${actionId(120)}@1`), ok: true },
      { name: "action id of 121 characters", raw: withCall(`${actionId(121)}@1`), ok: false },
      { name: "32 connector paths", raw: withPaths(32), ok: true },
      { name: "33 connector paths", raw: withPaths(33), ok: false },
    ];
    for (const entry of cases) {
      expect(validate(entry.raw), `${entry.name}: ${JSON.stringify(validate.errors)}`).toBe(
        entry.ok,
      );
      expect(checkManifest(entry.raw).ok, entry.name).toBe(entry.ok);
    }
  });
});

describe("manifest constraints", () => {
  function withValue(path: string, value: unknown): unknown {
    const raw = JSON.parse(readFileSync("fixtures/bottega.manifest.json", "utf8"));
    const segments = path.split("/");
    const key = segments.pop() as string;
    const target = segments.reduce((parent, segment) => parent[segment], raw);
    target[key] = value;
    return raw;
  }

  function agree(raw: unknown, ok: boolean, name: string) {
    expect(validate(raw), name).toBe(ok);
    expect(checkManifest(raw).ok, name).toBe(ok);
  }

  it("enforces string and numeric limits in both schema and validator", () => {
    const maxId = `com.${"a".repeat(63)}.${"a".repeat(52)}`;
    const cases = [
      ["id", maxId, `${maxId}a`],
      ["publisher", "a".repeat(63), "a".repeat(64)],
      ["version", "999999999.999999999.999999999", "1000000000.0.0"],
      ["version", "0.0.0", "00.0.0"],
      ["version", "1.2.3", "1.2.3-alpha"],
      ["providesCapabilities/sales.quotes", "999999999.999999999.999999999", "1000000000.0.0"],
      ["engines/weft", ">=999999999.999999999.999999997 <999999999.999999999.999999999", "*"],
      ["actions/0/id", `a.${"a".repeat(118)}`, `a.${"a".repeat(119)}`],
      ["actions/0/version", 2_147_483_647, 2_147_483_648],
      ["events/emits/0/version", 1, 0],
      ["data/grants/0/fields/0", "a".repeat(120), "a".repeat(121)],
      [
        "ui/0/view",
        "./aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "./aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      ],
      ["connectors/0/id", "a".repeat(63), "a".repeat(64)],
      ["connectors/0/baseUrl", `https://${"a".repeat(63)}.test`, `https://${"a".repeat(64)}.test`],
      ["connectors/0/paths/0", `/${"a".repeat(119)}`, `/${"a".repeat(120)}`],
      ["connectors/0/maxBodyKb", 1024, 1025],
      ["connectors/0/maxBodyKb", 1, 0],
      ["jobs/0/schedule", "59 23 31 12 *", "60 23 31 12 *"],
      ["jobs/0/schedule", "0 0 * * 6", "0 0 * * 7"],
      ["jobs/0/timezone", "Etc/GMT+12", "Etc/GMT+13"],
    ] as const;
    for (const [path, at, past] of cases) {
      agree(withValue(path, at), true, `${path} at limit`);
      agree(withValue(path, past), false, `${path} outside limit`);
      if (typeof at === "string") {
        agree(withValue(path, `${at}\n`), false, `${path} with newline`);
        agree(withValue(path, `${at}\u0085`), false, `${path} with C1 control`);
      }
    }
  });

  it("enforces array limits and explicit names in both schema and validator", () => {
    const field = (i: number) => `f${i}`;
    const action = (i: number) => ({ id: `test.a${i}`, version: 1, risk: "read", effects: [] });
    const event = (i: number) => ({ id: `test.e${i}`, version: 1, fields: ["id"] });
    const cases = [
      ["data/grants", 64, (i: number) => ({ resource: `test.r${i}`, op: "read", fields: ["id"] })],
      ["data/grants/0/fields", 64, field],
      ["data/adds/recordTypes", 64, (i: number) => (i === 0 ? "bottega.visit" : `test.r${i}`)],
      [
        "data/adds/lineKinds",
        64,
        (i: number) => ({ key: i === 0 ? "bottega.shelf" : `test.k${i}`, schema: "./k.json" }),
      ],

      ["actions", 64, action],
      ["actions/0/calls", 64, (i: number) => `test.a${i}@1`],
      ["events/emits", 64, event],
      ["events/subscribes", 64, event],
      ["events/emits/0/fields", 64, field],
      [
        "connectors",
        32,
        (i: number) => ({
          id: `c${i}`,
          baseUrl: "configured-at-install",
          methods: ["GET"],
          paths: ["/a"],
          secretRef: "ref",
          maxBodyKb: 1,
        }),
      ],
      ["connectors/0/paths", 32, (i: number) => `/p${i}`],
      [
        "jobs",
        32,
        (i: number) => ({ id: `j${i}`, schedule: "0 0 1 1 *", timezone: "site", misfire: "skip" }),
      ],
    ] as const;
    for (const [path, limit, value] of cases) {
      const items = Array.from({ length: limit }, (_, index) => value(index));
      agree(withValue(path, items), true, `${path} at limit`);
      agree(withValue(path, [...items, value(limit)]), false, `${path} above limit`);
      agree(withValue(path, [items[0], items[0]]), false, `${path} with duplicate`);
    }

    const search = Array.from({ length: 64 }, (_, index) => `test.r${index}`);
    const declarations = Array.from({ length: 64 }, (_, index) => ({
      slot: "contact.detail.tab",
      kind: "declarative",
      view: "./v.json",
      lineKind: index === 0 ? "bottega.shelf" : `test.k${index}`,
    }));
    const uiCard = withValue(
      "data/adds/lineKinds",
      declarations.map(({ lineKind }) => ({ key: lineKind, schema: "./k.json" })),
    ) as { ui: unknown[] };
    uiCard.ui = declarations;
    agree(uiCard, true, "64 line-kind declarations");
    uiCard.ui = [...declarations, { ...declarations[0], lineKind: "test.extra" }];
    agree(uiCard, false, "65 UI declarations");
    const searchCard = withValue("data/adds/recordTypes", search) as { data: { search: string[] } };
    searchCard.data.search = search;
    agree(searchCard, true, "64 searchable record types");
    searchCard.data.search = [...search, "test.extra"];
    agree(searchCard, false, "65 searchable record types");
    searchCard.data.search = ["test.r0", "test.r0"];
    agree(searchCard, false, "duplicate searchable type");

    for (const [path, value] of [
      ["data/grants/0/op", "*"],
      ["data/grants/0/fields", []],
      ["data/grants/0/fields/0", "lines[kind=*].ext"],
      ["data/grants/0/fields/0", "lines[kind=test..line].ext"],
      ["data/grants/3/scope", "all"],
      ["data/grants/3/fields", ["id"]],
      ["events/subscribes/0/id", "sales.*"],
      ["events/emits/0/fields", []],
      ["requiresCapabilities", { "sales.*": "^1" }],
      ["providesCapabilities", { "sales.unknown": "1" }],
      ["providesCapabilities/sales.quotes", "*"],
      ["actions/0/risk", "*"],
      ["actions/0/effects", ["*"]],
      ["connectors/0/methods", []],
      ["connectors/0/methods", ["GET", "GET"]],
      ["connectors/0/paths", []],
      ["connectors/0/paths/0", "/items/*"],
      ["connectors/0/baseUrl", "https://a..b"],
      ["ui/0/view", "./a/../v.json"],
      ["migrations/kind", "code"],
      ["data/adds/lineKinds/0/printable", "true"],
    ] as const) {
      agree(withValue(path, value), false, path);
    }
    agree(
      withValue("connectors/0/methods", ["GET", "POST", "PUT", "PATCH", "DELETE"]),
      true,
      "all methods",
    );
  });

  it("refuses conflicting identities even when object contents differ", () => {
    const cases = [
      [
        "data/adds/lineKinds",
        [
          { key: "test.line", schema: "./one" },
          { key: "test.line", schema: "./two" },
        ],
      ],
      [
        "actions",
        [
          { id: "test.action", version: 1, risk: "read", effects: [] },
          { id: "test.action", version: 1, risk: "money", effects: [] },
        ],
      ],
      [
        "events/emits",
        [
          { id: "test.event", version: 1, fields: ["a"] },
          { id: "test.event", version: 1, fields: ["b"] },
        ],
      ],
      [
        "events/subscribes",
        [
          { id: "core.record.created", version: 1, fields: ["id"] },
          { id: "core.record.created", version: 1, fields: ["title"] },
        ],
      ],
      [
        "connectors",
        [
          {
            id: "feed",
            baseUrl: "configured-at-install",
            methods: ["GET"],
            paths: ["/a"],
            secretRef: "ref",
            maxBodyKb: 1,
          },
          {
            id: "feed",
            baseUrl: "configured-at-install",
            methods: ["POST"],
            paths: ["/b"],
            secretRef: "ref",
            maxBodyKb: 1,
          },
        ],
      ],
      [
        "ui",
        [
          { slot: "contact.detail.tab", kind: "declarative", view: "./one" },
          { slot: "contact.detail.tab", kind: "declarative", view: "./two" },
        ],
      ],
      [
        "jobs",
        [
          { id: "job", schedule: "0 0 1 1 *", timezone: "site", misfire: "skip" },
          { id: "job", schedule: "0 0 2 1 *", timezone: "site", misfire: "skip" },
        ],
      ],
    ] as const;
    for (const [path, entries] of cases) {
      const raw = withValue(path, entries);
      expect(validate(raw), path).toBe(true);
      expect(checkManifest(raw), path).toMatchObject({
        issues: [{ code: "duplicate", path: `manifest.${path.replaceAll("/", ".")}[1]` }],
      });
    }
  });
  it("keeps connector paths at their origin and refuses nonpublic endpoint syntax", () => {
    for (const path of [
      "//other.example.test/x",
      "/items//page",
      "/items/../page",
      "/items/a..b",
      "/items/./page",
      "/items/~me",
      "/items/",
    ]) {
      agree(withValue("connectors/0/paths/0", path), false, path);
    }
    for (const path of ["/", "/items/page-1.json"]) {
      agree(withValue("connectors/0/paths/0", path), true, path);
    }
    const host = "https://api.example.test";
    const label = "a".repeat(63);
    const longest = `https://${label}.${label}.${label}.${"a".repeat(61)}`;
    agree(withValue("connectors/0/baseUrl", longest), true, "253-character host");
    agree(withValue("connectors/0/baseUrl", `${longest}a`), false, "254-character host");
    for (const baseUrl of [
      `${host}:0`,
      `${host}:65536`,
      `${host}/v1`,
      "https://localhost",
      "https://example.local",
      "https://meta.example.internal",
      "https://example.localhost",
      "https://127.0.0.1",
      "https://169.254.169.254",
      "https://10.0.0.1",
      "https://172.16.0.1",
      "https://192.168.0.1",
      "https://[::1]",
      "https://2130706433",
      "https://127.1",
      "https://0x7f.0x0.0x0.0x1",
    ]) {
      agree(withValue("connectors/0/baseUrl", baseUrl), false, baseUrl);
    }
    for (const baseUrl of [host, `${host}:1`, `${host}:65535`, "configured-at-install"]) {
      agree(withValue("connectors/0/baseUrl", baseUrl), true, baseUrl);
    }
  });

  it("reserves core declarations and accepts country suffixes and real time zones", () => {
    const rejections = [
      ["actions/0/id", "core.contact.created"],
      ["events/emits/0/id", "core.record.created"],
      ["data/adds/recordTypes/0", "core.contact"],
      ["data/adds/lineKinds/0/key", "core.quote"],
      ["id", "7t.example.addon"],
      ["id", "i.example.addon"],
      ["id", "it.example-.addon"],
      ["id", "it.ex--ample.addon"],
      ["id", "it.addon"],
      ["jobs/0/timezone", "Foo/Bar"],
      ["jobs/0/timezone", "+01:00"],
      ["providesCapabilities", { "bottega.shelves": "1" }],
    ] as const;
    for (const [path, value] of rejections) agree(withValue(path, value), false, path);
    for (const [path, value] of [
      ["id", "it.example.add-on"],
      ["events/subscribes/0/id", "core.record.created"],
      ["actions/0/calls", ["core.contact.read@1"]],
      ["jobs/0/timezone", "UTC"],
      ["jobs/0/timezone", "Etc/GMT+1"],
      ["jobs/0/timezone", "Europe/Rome"],
    ] as const) {
      agree(withValue(path, value), true, path);
    }
  });

  it("pins current and legacy IANA zone names independently of ICU", async () => {
    const lookup = vi.spyOn(Intl, "supportedValuesOf").mockImplementation(() => {
      throw new Error("Runtime zone enumeration must not run");
    });
    try {
      vi.resetModules();
      const { MANIFEST_SCHEMA: pinned } = await import("./schema.ts");
      const { checkManifest: checkPinned } = await import("./validate.ts");
      const zoneSchema = pinned.properties.jobs.items.properties.timezone;
      expect(zoneSchema.description).toContain("2026f");
      expect(zoneSchema.enum).toHaveLength(598);
      expect(new Set(zoneSchema.enum).size).toBe(598);
      const validatePinned = new Ajv2020({ strict: true }).compile(pinned as AnySchema);
      for (const zone of [
        "Europe/Kyiv",
        "Europe/Kiev",
        "Asia/Kolkata",
        "Asia/Calcutta",
        "Asia/Ho_Chi_Minh",
        "America/Nuuk",
        "Etc/GMT+1",
        "UTC",
        "site",
      ]) {
        const input = withValue("jobs/0/timezone", zone);
        expect(validatePinned(input), zone).toBe(true);
        const result = checkPinned(input);
        if (!result.ok) throw new Error(`Pinned zone refused: ${zone}`);
        expect(result.manifest.jobs[0]?.timezone).toBe(zone);
      }
      for (const zone of ["Factory", "Pacific/Example"]) {
        const unknown = withValue("jobs/0/timezone", zone);
        expect(validatePinned(unknown), zone).toBe(false);
        expect(checkPinned(unknown)).toMatchObject({
          issues: [{ code: "value", path: "manifest.jobs[0].timezone" }],
        });
      }
      expect(lookup).not.toHaveBeenCalled();
    } finally {
      lookup.mockRestore();
    }
  });

  it("requires a read grant to search a type the plugin does not add", () => {
    const raw = withValue("data/grants", [
      { resource: "core.contact", op: "create", fields: ["name"] },
      { resource: "core.contact", op: "update", fields: ["name"] },
    ]) as {
      data: { grants: { resource: string; op: string; fields: string[] }[]; search: string[] };
    };
    raw.data.search = ["core.contact"];
    expect(checkManifest(raw)).toMatchObject({
      issues: [{ code: "reference", path: "manifest.data.search[0]" }],
    });
    raw.data.grants.push({ resource: "core.contact", op: "read", fields: ["name"] });
    agree(raw, true, "the same search with explicit read");
  });

  it("checks calendar semantics and increasing version ranges", () => {
    for (const schedule of ["0 16 * * *", "* * * * *", "0 0 * 2 1", "0 0 29 2 *", "0 0 31 12 *"]) {
      agree(withValue("jobs/0/schedule", schedule), true, schedule);
    }
    for (const schedule of ["0 0 29 2 1", "0 0 30 2 *", "0 0 31 2 *", "0 0 31 4 *"]) {
      const raw = withValue("jobs/0/schedule", schedule);
      expect(checkManifest(raw), schedule).toMatchObject({
        issues: [{ code: "schedule", path: "manifest.jobs[0].schedule" }],
      });
    }
    for (const range of [">=1.2.0 <2.0.0", ">1.0.0 <=1.0.1", "^1", "1.0.0"]) {
      agree(withValue("engines/weft", range), true, range);
    }
    for (const range of [">=0.0.0 >=0.0.0", "<1.0.0 >2.0.0"]) {
      agree(withValue("engines/weft", range), false, range);
    }
    for (const range of [">=2.0.0 <1.0.0", ">=1.0.0 <=1.0.0", ">1.0.0 <1.0.1"]) {
      expect(checkManifest(withValue("engines/weft", range))).toMatchObject({
        issues: [{ code: "version_range", path: "manifest.engines.weft" }],
      });
      expect(checkManifest(withValue("requiresCapabilities/sales.quotes", range))).toMatchObject({
        issues: [{ code: "version_range", path: "manifest.requiresCapabilities.sales.quotes" }],
      });
    }
  });

  it("matches the action risk and validates references within a manifest", () => {
    for (const [effect, risk, tooLow] of [
      ["records.read", "read", null],
      ["records.write", "internal_write", "read"],
      ["messaging.send", "customer_message", "internal_write"],
      ["records.delete", "delete", "customer_message"],
      ["sales.price.set", "pricing", "delete"],
      ["payments.charge", "money", "pricing"],
      ["payments.refund", "money", "pricing"],
      ["external.unknown", "money", "pricing"],
    ] as const) {
      const action = { id: "test.action", version: 1, risk, effects: [effect] };
      agree(withValue("actions", [action]), true, effect);
      if (tooLow)
        expect(checkManifest(withValue("actions", [{ ...action, risk: tooLow }]))).toMatchObject({
          issues: [{ code: "risk", path: "manifest.actions[0].risk" }],
        });
    }
    agree(withValue("ui/0/lineKind", "bottega.shelf"), true, "declared line kind");
    agree(
      withValue("data/search", ["core.contact", "bottega.visit"]),
      true,
      "readable and declared",
    );
    for (const [field, value, path] of [
      ["ui/0/lineKind", "test.missing", "manifest.ui[0].lineKind"],
      [
        "data/grants/2/fields",
        ["lines[kind=test.missing].ext"],
        "manifest.data.grants[2].fields[0]",
      ],
      ["events/emits/0/fields", ["lines[kind=test.missing]"], "manifest.events.emits[0].fields[0]"],
      ["data/search", ["core.user"], "manifest.data.search[0]"],
    ] as const) {
      expect(checkManifest(withValue(field, value))).toMatchObject({
        issues: [{ code: "reference", path }],
      });
    }
  });
});
