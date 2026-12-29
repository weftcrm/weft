// SPDX-License-Identifier: AGPL-3.0-only
import { RECORD_DRAFT, readRecordSchema } from "@weft/core/record-schema";
import { expect, it } from "vitest";
import { reserved } from "../app/contacts/custom/names";
import { appendFields, blankField, checkAdditions, fieldCount } from "../app/records/field-draft";

const limits = {
  fields: 6,
  depth: 8,
  schemaBytes: 1024,
  dataBytes: 128,
  jsonDepth: 24,
  jsonInputFactor: 8,
  numericIntegerDigits: 15,
  numericScale: 15,
};
const nested =
  '{"type":"array","title":"Prezzi","items":{"type":"object","properties":{"cost":{"type":"number","minimum":999999999999999.000000000000001}},"additionalProperties":false}}';
const original = `{"$schema":"${RECORD_DRAFT}","type":"object","properties":{"prices":${nested}},"additionalProperties":false}`;
const base = readRecordSchema(original, limits);
const row = { ...blankField(1), name: "Città di nascita" };

it("appends all four kinds without rounding or rebuilding a nested definition", () => {
  const result = appendFields(
    base,
    [
      row,
      { ...row, kind: "number", name: "Quantità" },
      { ...row, kind: "boolean", name: "Confermato" },
      { ...row, kind: "choice", name: "Taglia", choices: "S\nM\nL" },
    ],
    limits,
    reserved,
  );
  if (!result.raw) throw new Error("Missing draft");
  expect(result.raw).toContain(nested);
  const fields = readRecordSchema(result.raw, limits);
  expect(fieldCount(fields)).toBe(6);
  expect(fieldCount(base)).toBe(2);
  expect(fields.properties).toMatchObject({
    citta_di_nascita: { type: "string", title: "Città di nascita" },
    quantita: { type: "number" },
    confermato: { type: "boolean" },
    taglia: { type: "string", enum: ["S", "M", "L"] },
  });
  expect(checkAdditions(base, result.raw, limits, reserved)).toBeNull();
});

it("refuses a whole batch on collisions, ambiguous choices and nested or byte limits", () => {
  for (const name of [" Email ", "Nome", "Status", "Prezzi", "CITTÀ DI NASCITA"]) {
    const result = appendFields(base, [row, { ...row, name }], limits, reserved);
    expect(result.raw).toBeUndefined();
    expect(result.index).toBe(1);
  }
  expect(
    appendFields(base, [{ ...row, kind: "choice", choices: "Lino\n lino " }], limits, reserved)
      .issue,
  ).toBe("duplicateOption");
  expect(appendFields(base, [row], { ...limits, fields: 2 }, reserved).issue).toBe("limit");
  expect(appendFields(base, [{ ...row, name: "a".repeat(1024) }], limits, reserved).issue).toBe(
    "limit",
  );
  expect(
    checkAdditions(
      base,
      original.replace('"prices":', '"email":{"type":"string"},"prices":'),
      limits,
      reserved,
    ),
  ).toBe("reserved");
});

it("distinguishes labels even when they generate the same key", () => {
  const prefix = "a".repeat(63);
  for (const labels of [
    ["日本", "中文", "%", "?"],
    [prefix, prefix + "b", prefix + "c"],
    ["prices", "か", "が", "中文"],
  ]) {
    const result = appendFields(
      base,
      labels.map((name) => ({ ...row, name })),
      limits,
      reserved,
    );
    if (!result.raw) throw new Error("Missing draft");
    const { properties } = readRecordSchema(result.raw, limits);
    expect(Object.keys(properties).every((key) => key.length <= 63)).toBe(true);
    expect(
      Object.values(properties)
        .map((field) => field.title)
        .sort(),
    ).toEqual(["Prezzi", ...labels].sort());
    expect(checkAdditions(base, result.raw, limits, reserved)).toBeNull();
  }
});

it("ignores Latin accents in duplicates within a draft and against published labels", () => {
  const plain = { ...row, name: "Citta di nascita" };
  expect(appendFields(base, [row, plain], limits, reserved).issue).toBe("repeated");
  const published = appendFields(base, [row], limits, reserved);
  if (!published.raw) throw new Error("Missing draft");
  const existing = readRecordSchema(published.raw, limits);
  expect(appendFields(existing, [plain], limits, reserved).issue).toBe("repeated");
  const next = published.raw.replace(
    '"prices":',
    '"another":{"type":"string","title":"Citta di nascita"},"prices":',
  );
  expect(checkAdditions(existing, next, limits, reserved)).toBe("repeated");
});
