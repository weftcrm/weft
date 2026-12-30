// SPDX-License-Identifier: AGPL-3.0-only
import { type FieldSchema, readFieldSchema } from "@weft/core/record-schema";
import { expect, it } from "vitest";
import { typedValue, writtenValue } from "../app/records/field-value";

const limits = {
  fields: 32,
  depth: 8,
  schemaBytes: 1024,
  dataBytes: 64,
  jsonDepth: 24,
  jsonInputFactor: 8,
  numericIntegerDigits: 15,
  numericScale: 15,
};
const field = (raw: object) => readFieldSchema(JSON.stringify(raw), limits);
const text = field({ type: "string" });
const number = field({ type: "number" });
const choice = field({ type: "string", enum: ["", "S", 'L "larga"'] });
const written = (schema: FieldSchema, typed: string | null, locale: "it" | "en" = "it") =>
  writtenValue(schema, typed, limits, locale);

it("keeps no value, 0, false and an empty text apart, both ways", () => {
  for (const schema of [text, number, choice, field({ type: "boolean" })]) {
    expect(typedValue(schema, null, "it")).toBeNull();
    expect(written(schema, null)).toEqual({ json: null });
  }
  expect(written(number, "0")).toEqual({ json: "0" });
  expect(written(number, "")).toEqual({ problem: { code: "number" } });
  expect(written(field({ type: "boolean" }), "false")).toEqual({ json: "false" });
  expect(written(text, "")).toEqual({ json: '""' });
  expect(written(choice, '""')).toEqual({ json: '""' });
  expect(typedValue(text, '""', "it")).toBe("");
  expect(typedValue(text, '"0"', "it")).toBe("0");
});

it("writes back every saved value as it was", () => {
  const nested = field({ type: "array", items: { type: "number" } });
  for (const [schema, json] of [
    [text, '"una \\"prova\\" \\\\ é 👩"'],
    [number, "-999999999999999.123456789012345"],
    [number, "0.000000000000001"],
    [choice, '"L \\"larga\\""'],
    [nested, "[999999999999999.000000000000001, 0]"],
    [field({ type: "null" }), "null"],
  ] as const)
    for (const locale of ["it", "en"] as const)
      expect(written(schema, typedValue(schema, json, locale), locale)).toEqual({ json });
});

it("reads the number a person means and asks when it could be another", () => {
  for (const [typed, json] of [
    ["1,5", "1.5"],
    ["1.5", "1.5"],
    [" 007,50 ", "7.5"],
    ["-0", "0"],
    ["0.125", "0.125"],
    ["1,250", "1.25"],
  ] as const)
    expect(written(number, typed)).toEqual({ json });
  expect(written(number, "1.250", "en")).toEqual({ json: "1.25" });
  for (const typed of ["1.250", "1.250,5", "12 €", "1e3", "--1"])
    expect(written(number, typed)).toEqual({ problem: { code: "number" } });
  expect(written(number, "1,250", "en")).toEqual({ problem: { code: "number" } });
  for (const typed of ["1000000000000000", "0,0000000000000001"])
    expect(written(number, typed)).toEqual({ problem: { code: "digits" } });
});

it("says which limit a value passes, on exact numbers and whole characters", () => {
  const near = readFieldSchema(
    '{"type":"number","minimum":0.5,"maximum":999999999999999.000000000000001}',
    limits,
  );
  expect(written(near, "999999999999999,000000000000001")).toHaveProperty("json");
  expect(written(near, "999999999999999,000000000000002")).toEqual({
    problem: { code: "max", limit: "999999999999999,000000000000001" },
  });
  expect(written(near, "0,4")).toEqual({ problem: { code: "min", limit: "0,5" } });
  expect(written(field({ type: "integer" }), "2,5")).toEqual({ problem: { code: "integer" } });
  const short = field({ type: "string", minLength: 2, maxLength: 3 });
  expect(written(short, "👩👩👩")).toHaveProperty("json");
  expect(written(short, "abcd")).toEqual({ problem: { code: "long", limit: "3", count: 4 } });
  expect(written(short, "")).toEqual({ problem: { code: "short", limit: "2", count: 0 } });
  // The database takes control characters out, so the page counts without them.
  expect(written(short, "a\tb\u0000c")).toEqual({ json: '"abc"' });
  expect(written(text, "a".repeat(63))).toEqual({ problem: { code: "limit" } });
  expect(written(choice, '"M"')).toEqual({ problem: { code: "option" } });
  expect(written(field({ type: "array", items: { type: "string" } }), "[")).toEqual({
    problem: { code: "json" },
  });
});
