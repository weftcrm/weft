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
