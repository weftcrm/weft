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
