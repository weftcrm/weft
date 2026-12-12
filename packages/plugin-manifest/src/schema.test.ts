// SPDX-License-Identifier: MIT
import { readdirSync, readFileSync } from "node:fs";
import type { AnySchema } from "ajv";
import Ajv2020 from "ajv/dist/2020";
import { describe, expect, it } from "vitest";
import { MANIFEST_SCHEMA } from "./schema.ts";
import { checkManifest } from "./validate.ts";

const ajv = new Ajv2020({ allErrors: true, strict: true });
const validate = ajv.compile(MANIFEST_SCHEMA as AnySchema);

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
    const cases = [
      ["id", `com.example.${"a".repeat(108)}`, `com.example.${"a".repeat(109)}`],
      ["publisher", "a".repeat(63), "a".repeat(64)],
      ["version", "999999999.999999999.999999999", "1000000000.0.0"],
      ["version", "0.0.0", "00.0.0"],
      ["version", "1.2.3", "1.2.3-alpha"],
      ["providesCapabilities/bottega.shelves", "999999999.999999999.999999999", "1000000000.0.0"],
      ["engines/weft", ">=999999999.999999999.999999999 <999999999.999999999.999999999", "*"],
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
      ["connectors/0/baseUrl", `https://a/${"a".repeat(290)}`, `https://a/${"a".repeat(291)}`],
      ["connectors/0/paths/0", `/${"a".repeat(119)}`, `/${"a".repeat(120)}`],
      ["connectors/0/maxBodyKb", 1024, 1025],
      ["connectors/0/maxBodyKb", 1, 0],
      ["jobs/0/schedule", "59 23 31 12 6", "60 23 31 12 6"],
      ["jobs/0/schedule", "0 0 1 1 0", "0 0 * * *"],
      ["jobs/0/timezone", `A/${"b".repeat(118)}`, `A/${"b".repeat(119)}`],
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
      ["data/adds/recordTypes", 64, (i: number) => `test.r${i}`],
      ["data/adds/lineKinds", 64, (i: number) => ({ key: `test.k${i}`, schema: "./k.json" })],
      ["data/search", 64, (i: number) => `test.r${i}`],
      ["actions", 64, action],
      ["actions/0/calls", 64, (i: number) => `test.a${i}@1`],
      ["events/emits", 64, event],
      ["events/subscribes", 64, event],
      ["events/emits/0/fields", 64, field],
      ["ui", 64, (i: number) => ({ slot: `test.s${i}`, kind: "declarative", view: "./v.json" })],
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
        (i: number) => ({ id: `j${i}`, schedule: "0 0 1 1 0", timezone: "site", misfire: "skip" }),
      ],
    ] as const;
    for (const [path, limit, value] of cases) {
      const items = Array.from({ length: limit }, (_, index) => value(index));
      agree(withValue(path, items), true, `${path} at limit`);
      agree(withValue(path, [...items, value(limit)]), false, `${path} above limit`);
      agree(withValue(path, [items[0], items[0]]), false, `${path} with duplicate`);
    }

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
      ["providesCapabilities/bottega.shelves", "*"],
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
        "ui",
        [
          { slot: "test.slot", kind: "declarative", view: "./one" },
          { slot: "test.slot", kind: "declarative", view: "./two" },
        ],
      ],
      [
        "jobs",
        [
          { id: "job", schedule: "0 0 1 1 0", timezone: "site", misfire: "skip" },
          { id: "job", schedule: "0 0 2 1 0", timezone: "site", misfire: "skip" },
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
});
