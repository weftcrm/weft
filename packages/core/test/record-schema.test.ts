// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from "vitest";
import { RecordInputError } from "../src/record-json.ts";
import {
  RECORD_DRAFT,
  type RecordSchema,
  readRecordSchema,
  writeRecordSchema,
} from "../src/record-schema.ts";

// Deliberately different from production to exercise contract-driven validation.
const limits = {
  fields: 6,
  depth: 4,
  schemaBytes: 1024,
  dataBytes: 128,
  jsonDepth: 12,
  jsonInputFactor: 2,
  numericIntegerDigits: 12,
  numericScale: 10,
};
const propertyName = "__proto__";
function schema(field: string) {
  return `{"$schema":"${RECORD_DRAFT}","type":"object","properties":{"__proto__":${field}},"additionalProperties":false,"required":["__proto__"]}`;
}

it("preserves numeric tokens, annotations, property names and list order over two edits", () => {
  const raw = schema(
    '{"type":"array","minItems":-0,"maxItems":20e-1,"items":{"type":"object","additionalProperties":false,"properties":{"price":{"type":"number","minimum":999999999999.1234567890,"maximum":999999999999.1234567891},"unit":{"type":"string","enum":["€","a"],"title":"","description":"A \\"unit\\""},"constructor":{"type":"null"},"flag":{"type":"boolean"},"qty":{"type":"integer","minimum":-1.25}},"required":["unit","price"]}}',
  );
  const first = readRecordSchema(raw, limits);
  expect(first.properties[propertyName]).toMatchObject({
    items: { properties: { price: { minimum: "999999999999.1234567890" } } },
  });
  const once = writeRecordSchema(first, limits);
  expect(once).toBe(raw);
  expect(writeRecordSchema(readRecordSchema(once, limits), limits)).toBe(raw);
  expect(() => readRecordSchema(raw, { ...limits, fields: 5 })).toThrow("record_limit");
  expect(() => writeRecordSchema(first, { ...limits, depth: 3 })).toThrow("record_limit");
});

it("identifies an unsupported keyword even in an edited item", () => {
  const raw = schema('{"type":"array","items":{"type":"string","pattern":"x"}}');
  expect(() => readRecordSchema(raw, limits)).toThrow(
    /__proto__.*items.pattern.*unsupported keyword/,
  );
  const model = readRecordSchema(schema('{"type":"array","items":{"type":"string"}}'), limits);
  const field = model.properties[propertyName];
  if (field?.type !== "array") throw new Error("Missing array");
  Object.assign(field.items, { pattern: undefined });
  expect(() => writeRecordSchema(model, limits)).toThrow(/items.pattern/);
});

it("rejects ambiguous inputs and invalid edited number tokens before serialization", () => {
  for (const field of [
    String.raw`{"type":"null","\u0074ype":"string"}`,
    String.raw`{"type":"string","title":"line\nbreak"}`,
    '{"type":"number","minimum":"1"}',
    '{"type":"number","minimum":999999999999.1234567891,"maximum":999999999999.1234567890}',
    '{"type":"string","minLength":999999999999.0000000001}',
  ])
    expect(() => readRecordSchema(schema(field), limits)).toThrow(RecordInputError);
  const model = readRecordSchema(schema('{"type":"number"}'), limits);
  for (const token of ["01", "1e13", "1e-11", "1000000000000", '1,"maximum":2', "NaN"]) {
    model.properties[propertyName] = { type: "number", minimum: token };
    expect(() => writeRecordSchema(model, limits)).toThrow(RecordInputError);
  }
  model.properties[propertyName] = { type: "number", minimum: "-1e-10" };
  expect(writeRecordSchema(model, limits)).toBe(schema('{"type":"number","minimum":-1e-10}'));
});

it("reports the offending path on duplicates and contract limits", () => {
  const raw = schema('{"type":"array","items":{"type":"null"}}');
  expect(() => readRecordSchema(raw.replace('"null"', '"null","type":"null"'), limits)).toThrow(
    'record_duplicate at $["properties"]["__proto__"]["items"]["type"]',
  );
  expect(() => readRecordSchema(raw, { ...limits, fields: 0 })).toThrow(
    'record_limit at $.properties["__proto__"]',
  );
  expect(() => writeRecordSchema(readRecordSchema(raw, limits), { ...limits, depth: 2 })).toThrow(
    'record_limit at $.properties["__proto__"].items',
  );
});

it("refuses keys that JSON would silently omit from objects and lists", () => {
  for (const key of [Symbol("hidden"), "hidden"]) {
    for (const select of [
      (s: RecordSchema) => s,
      (s: RecordSchema) => s.properties,
      (s: RecordSchema) => s.required,
    ]) {
      const model = readRecordSchema(schema('{"type":"string"}'), limits);
      Object.defineProperty(select(model), key, {
        value: true,
        enumerable: typeof key === "symbol",
      });
      expect(() => writeRecordSchema(model, limits)).toThrow(/hidden.*cannot be serialized/);
    }
  }
});
