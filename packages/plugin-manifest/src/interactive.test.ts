// SPDX-License-Identifier: MIT
import type { AnySchema } from "ajv";
import Ajv2020 from "ajv/dist/2020";
import { describe, expect, it } from "vitest";
import {
  checkManifest,
  checkManifestJson,
  type InteractiveObject,
  MANIFEST_SCHEMA,
  readInteractiveValue,
} from "./index.ts";

const validate = new Ajv2020({ strict: true }).compile(MANIFEST_SCHEMA as AnySchema);
type Any = Record<string, unknown>;

const object = (properties: Any, required?: string[]) => ({
  type: "object",
  properties,
  additionalProperties: false,
  ...(required && { required }),
});
const width = { type: "number", minimum: 1, maximum: 500 };

function card(interactive: Any, action: Any = {}, patch: Any = {}, data: Any = {}): Any {
  return {
    format: 2,
    id: "com.example.panels",
    version: "1.0.0",
    publisher: "example",
    engines: { weft: ">=0.1.0 <1.0.0" },
    requiresCapabilities: {},
    providesCapabilities: {},
    data: {
      adds: { recordTypes: ["panels.answer", "panels.estimate"] },
      grants: [
        { resource: "panels.answer", op: "read", fields: ["value"] },
        { resource: "panels.answer", op: "create", fields: ["record_key", "label", "value"] },
      ],
      export: false,
      search: [],
      ...data,
    },
    actions: [
      {
        id: "panels.estimate",
        version: 1,
        risk: "read",
        effects: ["records.read"],
        interactive: {
          inputSchema: object({ width }, ["width"]),
          outputSchema: object({ total: { type: "integer", minimum: 0, maximum: 1000 } }),
          ...interactive,
        },
        ...action,
      },
    ],
    ...patch,
  };
}
const write = { risk: "internal_write", effects: ["records.read", "records.write"] };
const code = (input: Any) => {
  const checked = checkManifest(input);
  return checked.ok ? "ok" : checked.issues[0]?.code;
};

describe("interactive operations", () => {
  it("accepts one read and one write operation and explains both", () => {
    const read = checkManifest(card({}));
    expect(read.ok && read.summary.en).toContain(
      'Answers a person who waits, from one contact, with "panels.estimate@1".',
    );
    const saved = checkManifest(card({ receipt: "panels.answer" }, write));
    expect(saved.ok && saved.summary.en).toContain(
      'Keeps each answer in the contact\'s "panels.answer" records.',
    );
    expect(saved.ok && saved.summary.it).toContain('nei record "panels.answer" del contatto.');
    expect(validate(card({ receipt: "panels.answer" }, write))).toBe(true);
  });

  it("needs a contact record type that the plugin may read", () => {
    expect(code(card({}, {}, {}, { grants: [] }))).toBe("reference");
    const company = {
      adds: { recordTypes: ["panels.answer"], companyRecordTypes: ["panels.catalogue"] },
      grants: [{ resource: "panels.catalogue", op: "read", fields: ["value"] }],
    };
    expect(code(card({}, {}, {}, company))).toBe("reference");
  });

  it("keeps every other declaration of an action out of an interactive one", () => {
    for (const action of [
      { calls: ["core.contact.read@1"] },
      { effects: ["records.read", "messages.send"], risk: "external_send" },
      { risk: "internal_write" },
      { effects: ["records.read", "external.unknown"] },
      { record: { resource: "panels.answer", op: "read", key: "slot" } },
    ])
      expect(code(card({}, action)), JSON.stringify(action)).not.toBe("ok");
    const button = {
      slot: "contact.detail.tab",
      kind: "declarative",
      view: "./ui/panel.json",
      content: {
        title: { en: "Panel", it: "Pannello" },
        messages: { en: { run: "Run" }, it: { run: "Avvia" } },
        blocks: [{ component: "button", label: "run", action: "panels.estimate@1" }],
      },
    };
    expect(code(card({}, {}, { ui: [button] }))).toBe("reference");
  });

  it("asks a write operation, and only a write operation, for a receipt of its own", () => {
    expect(code(card({}, write))).toBe("value");
    expect(code(card({ receipt: "panels.answer" }))).toBe("value");
    expect(code(card({ receipt: "panels.other" }, write))).toBe("reference");
    expect(code(card({ receipt: "panels.estimate" }, write))).toBe("reference");
    expect(code(card({ receipt: "panels.answer" }, write, {}, { search: ["panels.answer"] }))).toBe(
      "reference",
    );
    // Kept for the company, the answers would be open to people who cannot see the contact.
    const catalogue = {
      adds: { recordTypes: ["panels.estimate"], companyRecordTypes: ["panels.answer"] },
      grants: [
        { resource: "panels.estimate", op: "read", fields: ["value"] },
        { resource: "panels.answer", op: "read", fields: ["value"] },
        { resource: "panels.answer", op: "create", fields: ["record_key", "label", "value"] },
      ],
    };
    expect(checkManifest(card({ receipt: "panels.answer" }, write, {}, catalogue))).toMatchObject({
      issues: [{ code: "reference", path: "manifest.actions[0].interactive.receipt" }],
    });
    for (const missing of ["read", "create"])
      expect(
        code(
          card(
            { receipt: "panels.answer" },
            write,
            {},
            {
              grants: [
                { resource: "panels.estimate", op: "read", fields: ["value"] },
                { resource: "panels.answer", op: "read", fields: ["value"] },
                {
                  resource: "panels.answer",
                  op: "create",
                  fields: ["record_key", "label", "value"],
                },
              ].filter(({ op, resource }) => op !== missing || resource === "panels.estimate"),
            },
          ),
        ),
        missing,
      ).toBe("reference");
  });

  it("names only a purpose that the plugin asks consent for", () => {
    expect(code(card({ purpose: "archive" }))).toBe("reference");
  });

  it("requires bounds on every rule and only the bounds of its type", () => {
    for (const rule of [
      { type: "string" },
      { type: "string", maxLength: 9, minimum: 1 },
      { type: "number", minimum: 1 },
      { type: "integer", minimum: 2, maximum: 1 },
      { type: "number", minimum: 1, maximum: 2, maxLength: 3 },
      { type: "boolean", maxLength: 3 },
      { type: "array", items: { type: "boolean" } },
      { type: "null" },
      { $ref: "#/$defs/interactiveValue1" },
      { type: "object", properties: {} },
      object({}, ["missing"]),
      { type: "array", maxItems: 2, items: object({ a: { type: "string" } }) },
    ])
      expect(code(card({ inputSchema: object({ rule }) })), JSON.stringify(rule)).not.toBe("ok");
    expect(code(card({ outputSchema: object({}, ["missing"]) }))).toBe("value");
    for (const name of ["constructor", "prototype", "__proto__", "Upper", "a-b"]) {
      const text = JSON.stringify(card({ inputSchema: object({ probe: width }) }));
      expect(checkManifestJson(text.replace('"probe"', JSON.stringify(name))).ok, name).toBe(false);
    }
  });

  it("nests five levels, in JSON too, and refuses a sixth and a schema that holds itself", () => {
    const nested = (levels: number) => {
      let rule: Any = { type: "string", maxLength: 4, enum: ["oak"] };
      for (let level = 1; level < levels; level++) rule = object({ next: rule });
      return card({ inputSchema: object({ next: rule }) });
    };
    for (const check of [checkManifest, (v: unknown) => checkManifestJson(JSON.stringify(v))]) {
      expect(check(nested(5))).toMatchObject({ ok: true });
      expect(check(nested(6)).ok).toBe(false);
    }
    expect(validate(nested(5))).toBe(true);
    expect(validate(nested(6))).toBe(false);
    const loop = object({}) as { properties: Any };
    loop.properties.self = loop;
    expect(checkManifest(card({ inputSchema: loop })).ok).toBe(false);
    // The allowance belongs to the operation alone.
    const deep = JSON.stringify(nested(5)).replace('"interactive"', '"record"');
    expect(checkManifestJson(deep)).toMatchObject({ issues: [{ code: "depth" }] });
  });
});

describe("readInteractiveValue", () => {
  const schema = object(
    {
      width,
      pieces: { type: "integer", minimum: 0, maximum: 9 },
      finish: { type: "string", maxLength: 3, enum: ["oak", "ash"] },
      urgent: { type: "boolean" },
      sides: {
        type: "array",
        maxItems: 2,
        items: object({ name: { type: "string", maxLength: 2 } }),
      },
    },
    ["width"],
  ) as unknown as InteractiveObject;

  it("copies a value in schema order", () => {
    const input = { sides: [{ name: "a" }], urgent: false, finish: "ash", pieces: 0, width: 1.5 };
    const read = readInteractiveValue(input, schema);
    expect(read).toEqual(input);
    expect(Object.keys(read ?? {})).toEqual(["width", "pieces", "finish", "urgent", "sides"]);
    expect(read).not.toBe(input);
  });

  it("refuses everything the schema does not name", () => {
    for (const input of [
      null,
      [],
      {},
      { width: "1" },
      { width: 501 },
      { width: Number.NaN },
      { width: 1, pieces: 1.5 },
      { width: 1, finish: "elm" },
      { width: 1, urgent: 1 },
      { width: 1, extra: true },
      { width: 1, sides: [{}, {}, {}] },
      { width: 1, sides: [{ name: "abc" }] },
      { width: 1, sides: [{ other: "a" }] },
    ])
      expect(readInteractiveValue(input, schema), JSON.stringify(input)).toBeUndefined();
  });
});
