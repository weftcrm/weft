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
    expect(code(card({}, write))).toBe("ok");
    expect(code(card({ receipt: "panels.answer" }, write))).toBe("unknown_property");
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

  describe("reads", () => {
    const names = ["stock", "finishes", "edges", "colours", "extras"].map((n) => `panels.${n}`);
    const catalogues = (patch: Any = {}) => ({
      adds: { recordTypes: ["panels.answer"], companyRecordTypes: names },
      companySchemas: Object.fromEntries(names.map((name) => [name, { scope: "company" }])),
      grants: ["panels.answer", ...names].map((resource) => ({
        resource,
        op: "read",
        fields: ["value"],
      })),
      ...patch,
    });
    const reading = (reads: unknown, patch?: Any, action: Any = {}) =>
      card({ reads }, action, {}, catalogues(patch));

    it("names up to four company catalogues and tells them to the owner", () => {
      const checked = checkManifest(reading(names.slice(0, 2)));
      expect(checked.ok && checked.summary.en).toContain(
        'With "panels.estimate@1" it also reads the company records "panels.stock", "panels.finishes".',
      );
      expect(checked.ok && checked.summary.it).toContain(
        'Con "panels.estimate@1" legge anche i record aziendali "panels.stock", "panels.finishes".',
      );
      expect(code(reading(names.slice(0, 4), {}, write))).toBe("ok");
      expect(validate(reading(names.slice(0, 4)))).toBe(true);
      for (const reads of [[], names, ["panels.stock", "panels.stock"], "panels.stock", [1]]) {
        expect(code(reading(reads)), JSON.stringify(reads)).not.toBe("ok");
        expect(validate(reading(reads)), JSON.stringify(reads)).toBe(false);
      }
    });

    it("refuses a type of the contact, an unknown one and one it may not read", () => {
      for (const name of ["panels.answer", "panels.other", "core.contact"])
        expect(code(reading([name])), name).not.toBe("ok");
      // Company records that are linked to contacts, with a schema and without one.
      for (const companySchemas of [{}, { "panels.stock": { immutable: true } }]) {
        expect(code(card({}, {}, {}, catalogues({ companySchemas })))).toBe("ok");
        expect(checkManifest(reading(["panels.stock"], { companySchemas }))).toMatchObject({
          issues: [{ code: "reference", path: "manifest.actions[0].interactive.reads[0]" }],
        });
      }
      expect(
        checkManifest(
          reading(["panels.finishes", "panels.stock"], {
            grants: ["panels.answer", "panels.finishes"].map((resource) => ({
              resource,
              op: "read",
              fields: ["value"],
            })),
          }),
        ),
      ).toMatchObject({
        issues: [{ code: "reference", path: "manifest.actions[0].interactive.reads[1]" }],
      });
    });

    it("refuses a catalogue with an access level, whichever it is", () => {
      const leveled = (access: string) => ({
        companySchemas: {
          ...catalogues().companySchemas,
          "panels.stock": { scope: "company", access },
        },
      });
      // The same card without `reads` is fine, so the level alone refuses it.
      for (const access of ["owner", "plugin.reserved"]) {
        expect(code(card({}, {}, {}, catalogues(leveled(access)))), access).toBe("ok");
        expect(code(reading(["panels.stock"], leveled(access))), access).toBe("reference");
      }
      expect(checkManifest(reading(["panels.stock"], leveled("owner")))).toMatchObject({
        issues: [{ path: "manifest.actions[0].interactive.reads[0]" }],
      });
    });
  });

  describe("linked", () => {
    const names = Array.from({ length: 9 }, (_, n) => `panels.link${n}`);
    const text = { question: "Question", explanation: "Explanation", decline: "Decline" };
    const wording = { ...text, detail: "Detail", yes: "Yes", no: "No" };
    const links = (patch: Any = {}) => ({
      adds: {
        companyRecordTypes: [...names, "panels.stock", "panels.proof", "panels.state"],
      },
      companySchemas: {
        "panels.link0": { visibility: "all", immutable: true },
        "panels.stock": { scope: "company" },
        "panels.proof": { immutable: true },
        "panels.state": { publicFields: { use: "text", ref: "text", withdrawn: "boolean" } },
      },
      consentEvidence: {
        proof: "panels.proof",
        state: "panels.state",
        purposes: ["advice"],
        fields: { purpose: "use", proofRef: "ref", revoked: "withdrawn" },
      },
      consentRequests: {
        advice: {
          version: "1",
          self: wording,
          parent: wording,
          soleParent: wording,
          guardian: wording,
        },
      },
      grants: [...names, "panels.stock", "panels.proof", "panels.state"].map((resource) => ({
        resource,
        op: "read",
        fields: ["value"],
      })),
      ...patch,
    });
    const linking = (linked: unknown, patch?: Any, action: Any = {}, more: Any = {}) =>
      card({ linked, ...more }, action, {}, links(patch));

    it("names up to eight types and tells the owner what it reads and creates", () => {
      const summary = (action: Any) => {
        const checked = checkManifest(linking(names.slice(0, 2), {}, action));
        if (!checked.ok) throw Error(JSON.stringify(checked.issues));
        return checked.summary;
      };
      const said = '"panels.link0", "panels.link1"';
      expect(summary({}).en).toContain(
        `With "panels.estimate@1" it also reads the records ${said}, only those in which the contact is the only person.`,
      );
      expect(summary({}).it).toContain(
        `Con "panels.estimate@1" legge anche i record ${said}, solo quelli in cui il contatto è l’unica persona.`,
      );
      expect(summary(write).en).toContain(`it also reads and creates the records ${said}`);
      expect(summary(write).it).toContain(`legge e crea anche i record ${said}`);
      expect(validate(linking(names.slice(0, 8)))).toBe(true);
      expect(code(linking(names.slice(0, 8)))).toBe("ok");
      for (const linked of [[], names, ["panels.link0", "panels.link0"], "panels.link0", [1]]) {
        expect(code(linking(linked)), JSON.stringify(linked)).not.toBe("ok");
        expect(validate(linking(linked)), JSON.stringify(linked)).toBe(false);
      }
    });

    it("refuses a catalogue, evidence of consent, an unknown type and one it may not read", () => {
      const refused = {
        code: "reference",
        path: "manifest.actions[0].interactive.linked[1]",
      };
      for (const name of ["panels.stock", "panels.proof", "panels.state", "panels.other"])
        expect(checkManifest(linking(["panels.link0", name])), name).toMatchObject({
          issues: [refused],
        });
      const { grants } = links();
      const unread = { grants: grants.filter(({ resource }) => resource !== "panels.link1") };
      expect(checkManifest(linking(names.slice(0, 2), unread))).toMatchObject({
        issues: [refused],
      });
      // A type of the contact needs no name here.
      const own = {
        adds: { ...links().adds, recordTypes: ["panels.answer"] },
        grants: [...grants, { resource: "panels.answer", op: "read", fields: ["value"] }],
      };
      expect(code(linking(["panels.link0"], own))).toBe("ok");
      expect(code(linking(["panels.answer"], own))).toBe("reference");
    });

    it("names a type of a purpose only in an operation of that purpose", () => {
      const records = [...names, "panels.stock", "panels.proof", "panels.state"].map(
        (resource) => ({
          resource,
          purpose: "advice",
          erase: ["panels.link0", "panels.proof", "panels.state"].includes(resource)
            ? "record"
            : "none",
        }),
      );
      const erased = { purposeErasure: { version: 1, records } };
      expect(code(linking(["panels.link1"], erased))).toBe("ok");
      expect(code(linking(["panels.link0"], erased))).toBe("reference");
      expect(code(linking(["panels.link0"], erased, {}, { purpose: "advice" }))).toBe("ok");
    });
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
