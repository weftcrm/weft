// SPDX-License-Identifier: MIT
import type { AnySchema } from "ajv";
import Ajv2020 from "ajv/dist/2020";
import { describe, expect, it } from "vitest";
import { checkManifest, MANIFEST_SCHEMA, MAX_IMPORT_BYTES, MAX_IMPORTS } from "./index.ts";

const validate = new Ajv2020({ strict: true }).compile(MANIFEST_SCHEMA as AnySchema);
type Any = Record<string, unknown>;

const words = { en: "Boards", it: "Pannelli" };
const kind = {
  id: "boards",
  title: words,
  resource: "panels.board",
  key: "current",
  maxBytes: MAX_IMPORT_BYTES,
  check: "panels.check@1",
  fields: { depth: words },
  refusals: { too_deep: words },
};
const grants = [
  { resource: "panels.board", op: "read", fields: ["value", "version"] },
  { resource: "panels.board", op: "create", fields: ["record_key", "label", "value"] },
  { resource: "panels.board", op: "update", fields: ["value"] },
];
const action = { id: "panels.check", version: 1, risk: "read", effects: [] };

function card(imports: unknown, { schema = {}, data = {}, ...patch }: Any = {}): Any {
  return {
    format: 2,
    id: "com.example.panels",
    version: "1.0.0",
    publisher: "example",
    engines: { weft: ">=0.1.0 <1.0.0" },
    requiresCapabilities: {},
    providesCapabilities: {},
    data: {
      adds: { recordTypes: [], companyRecordTypes: ["panels.board"] },
      companySchemas: { "panels.board": { scope: "company", ...(schema as Any) } },
      grants,
      export: false,
      search: [],
      ...(data as Any),
    },
    actions: [action],
    imports,
    ...patch,
  };
}
const issue = (input: Any) => {
  const checked = checkManifest(input);
  return checked.ok ? "ok" : `${checked.issues[0]?.code} ${checked.issues[0]?.path}`;
};

describe("imports", () => {
  it("accepts a kind, also for the owner only, and explains it", () => {
    const checked = checkManifest(card([kind], { schema: { access: "owner" } }));
    expect(checked.ok && checked.summary.en).toContain(
      'The owner can import the file "Boards", which fills the company records "panels.board".',
    );
    expect(checked.ok && checked.summary.it).toContain(
      'Il titolare può importare il file "Pannelli", che riempie i record "panels.board" della società.',
    );
    expect(validate(card([kind]))).toBe(true);
  });

  it("fills only a company type of the same plugin", () => {
    const at = "reference manifest.imports[0].resource";
    for (const resource of ["panels.other", "other.board"])
      expect(issue(card([{ ...kind, resource }])), resource).toBe(at);
    const linked = { adds: { recordTypes: [], companyRecordTypes: ["panels.board"] } };
    // Without a scope, the records of a type belong to contacts and not to the company.
    for (const companySchemas of [{}, { "panels.board": { visibility: "all" } }])
      expect(issue(card([kind], { data: { ...linked, companySchemas } }))).toBe(at);
    expect(issue(card([kind], { schema: { immutable: true } }))).toBe(at);
    expect(issue(card([kind], { schema: { access: "plugin.reserved" } }))).toBe(at);
  });

  it("keeps versions only in a fixed type, where it is alone, and explains it", () => {
    const versions = { digits: 7, downFrom: 1_000_000 };
    const keeper = { ...kind, key: "version_", versions };
    const fixed = {
      schema: { immutable: true, access: "owner" },
      data: { grants: grants.filter(({ op }) => op !== "update") },
    };
    const checked = checkManifest(card([keeper], fixed));
    expect(checked.ok && checked.summary.en).toContain(
      "Every imported version stays in a record of its own, which never changes.",
    );
    expect(checked.ok && checked.summary.it).toContain(
      "Ogni versione importata resta in un record suo, che non cambia più.",
    );
    const replacing = checkManifest(card([kind]));
    expect(replacing.ok && replacing.summary.en).toContain(
      "Each import replaces the content of before.",
    );
    expect(replacing.ok && replacing.summary.it).toContain(
      "Ogni import sostituisce il contenuto di prima.",
    );
    const at = "reference manifest.imports[0].resource";
    expect(issue(card([keeper]))).toBe(at);
    expect(issue(card([kind], { schema: { immutable: true } }))).toBe(at);
    for (const op of ["read", "create"])
      expect(
        issue(card([keeper], { ...fixed, data: { grants: grants.filter((g) => g.op !== op) } })),
      ).toBe(at);
    expect(issue(card([keeper, { ...keeper, id: "other", key: "other_" }], fixed))).toBe(
      "duplicate manifest.imports[1]",
    );
  });

  it("gives every version a key that fits", () => {
    const fixed = { schema: { immutable: true } };
    const keeper = (key: string, versions: object) => card([{ ...kind, key, versions }], fixed);
    for (const [key, versions] of [
      ["v", { digits: 1 }],
      ["v", { digits: 3, downFrom: 1000 }],
      ["v".repeat(53), { digits: 10, downFrom: 10_000_000_000 }],
    ] as const)
      expect(issue(keeper(key, versions)), JSON.stringify(versions)).toBe("ok");
    for (const [key, versions] of [
      ["v", { digits: 3, downFrom: 1001 }],
      ["v".repeat(54), { digits: 10 }],
    ] as const)
      expect(issue(keeper(key, versions)), JSON.stringify(versions)).toBe(
        "value manifest.imports[0].versions",
      );
    for (const versions of [
      {},
      { digits: 0 },
      { digits: 11 },
      { digits: 2, downFrom: 0 },
      { digits: 2, last: 1 },
    ]) {
      expect(issue(keeper("v", versions)), JSON.stringify(versions)).not.toBe("ok");
      expect(validate(keeper("v", versions)), JSON.stringify(versions)).toBe(false);
    }
  });

  it("needs the grants that the import uses", () => {
    for (const { op } of grants)
      expect(issue(card([kind], { data: { grants: grants.filter((g) => g.op !== op) } })), op).toBe(
        "reference manifest.imports[0].resource",
      );
  });

  it("is checked by a read action that reaches nothing", () => {
    expect(issue(card([{ ...kind, check: "panels.other@1" }]))).toBe(
      "reference manifest.imports[0].check",
    );
    for (const patch of [
      { risk: "internal_write" },
      { effects: ["records.read"] },
      { calls: ["core.contact.read@1"] },
    ])
      expect(
        issue(card([kind], { actions: [{ ...action, ...patch }] })),
        JSON.stringify(patch),
      ).toBe("risk manifest.imports[0].check");
  });

  it("refuses two kinds with one id or one record", () => {
    for (const patch of [{ key: "other" }, { id: "other" }])
      expect(issue(card([kind, { ...kind, ...patch }]))).toBe("duplicate manifest.imports[1]");
  });

  it("is closed and bounded", () => {
    const many = Array.from({ length: MAX_IMPORTS + 1 }, (_, n) => ({
      ...kind,
      id: `k${n}`,
      key: `k${n}`,
    }));
    expect(issue(card(many.slice(1)))).toBe("ok");
    expect(issue(card(many))).not.toBe("ok");
    for (const patch of [
      { id: "Boards" },
      { key: "../x" },
      { key: "a\n" },
      { maxBytes: MAX_IMPORT_BYTES + 1 },
      { maxBytes: 0 },
      { title: { en: "x" } },
      { fields: { "Free text": words } },
      { refusals: { too_deep: { en: "x".repeat(201), it: "x" } } },
      { network: true },
    ]) {
      const input = card([{ ...kind, ...patch }]);
      expect(issue(input), JSON.stringify(patch)).not.toBe("ok");
      expect(validate(input), JSON.stringify(patch)).toBe(false);
    }
  });
});
