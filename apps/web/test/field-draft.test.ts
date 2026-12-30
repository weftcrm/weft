// SPDX-License-Identifier: AGPL-3.0-only
import { RECORD_DRAFT, readRecordSchema } from "@weft/core/record-schema";
import { expect, it } from "vitest";
import recordNames from "../../../packages/core/test/fixtures/record-names.json" with {
  type: "json",
};
import { reserved } from "../app/contacts/custom/names";
import {
  appendFields,
  blankField,
  checkAdditions,
  composeType,
  type DraftField,
  fieldCount,
  nameIssue,
  reviewTypeJson,
  typeRows,
  unchanged,
} from "../app/records/field-draft";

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

/** The next version of a type with some of its rows changed. */
function compose(from: string, change: (rows: DraftField[]) => DraftField[]) {
  const type = readRecordSchema(from, limits);
  const rows = typeRows(type, limits, 0);
  expect(rows.slice(0, -1).every((row) => unchanged(row, limits))).toBe(true);
  return composeType(type, change(rows), limits);
}
const written = (rows: DraftField[], row: Partial<DraftField>) =>
  rows.map((field, index) => (index === rows.length - 1 ? { ...field, ...row } : field));

it("composes a type with a mandatory field and adds an optional one in the next version", () => {
  const first = composeType(null, [{ ...row, name: "Oggetto", required: true }], limits).raw;
  if (!first) throw new Error("Missing first version");
  // An empty text is a value: without a minimum length it would fill in a mandatory field.
  expect(JSON.parse(first)).toMatchObject({
    properties: { oggetto: { type: "string", title: "Oggetto", minLength: 1 } },
    required: ["oggetto"],
  });
  const second = compose(first, (rows) => written(rows, { name: "Durata", kind: "number" })).raw;
  if (!second) throw new Error("Missing second version");
  expect(JSON.parse(second)).toEqual({
    ...JSON.parse(first),
    properties: {
      ...JSON.parse(first).properties,
      durata: { type: "number", title: "Durata" },
    },
  });
  const draft = (change: (rows: DraftField[]) => DraftField[]) => {
    const { issue, index } = compose(first, change);
    return [issue, index];
  };
  const addition = { name: "Durata", kind: "number" as const };
  const published = (patch: Partial<DraftField>) => (rows: DraftField[]) =>
    written(rows, addition).map((field, at) => (at === 0 ? { ...field, ...patch } : field));
  for (const patch of [
    { kind: "number" as const },
    { name: "Titolo" },
    { required: false },
    { removed: true },
  ])
    expect(draft(published(patch))).toEqual(["published", 0]);
  expect(draft((rows) => written(rows, { ...addition, required: true }))).toEqual(["mandatory", 1]);
  expect(draft((rows) => rows.slice(0, 1))).toEqual(["unchanged", undefined]);
  for (const [name, issue] of [
    ["", "empty"],
    [" OGGETTO ", "repeated"],
    ["Sede", "reserved"],
    ["bottega.durata", "plugin"],
  ] as const)
    expect(draft((rows) => written(rows, { name }))).toEqual([issue, 1]);
});

it("keeps a published definition that the form cannot show", () => {
  const { raw } = compose(original, (rows) => written(rows, { name: "Durata" }));
  expect(raw).toContain(nested);
  expect(
    compose(original, (rows) =>
      written(rows, { name: "Durata" }).map((field, at) =>
        at === 0 ? { ...field, removed: true } : field,
      ),
    ).issue,
  ).toBe("published");
});

it("reviews a definition written as JSON like the one of the form", () => {
  const type = (properties: object, required = ["subject"]) =>
    JSON.stringify({
      $schema: RECORD_DRAFT,
      type: "object",
      properties,
      required,
      additionalProperties: false,
    });
  const subject = { type: "string", title: "Oggetto", minLength: 1 };
  const duration = { type: "integer", title: "Durata", minimum: 1 };
  const from = readRecordSchema(type({ subject }), limits);
  const review = (raw: string) => reviewTypeJson(from, raw, limits);
  // The order of the keywords and how a number is written do not matter.
  expect(
    review(
      type({ duration, subject: { minLength: 1, title: "Oggetto", type: "string" } }).replace(
        '"minLength":1',
        '"minLength":1.0',
      ),
    ),
  ).toBeNull();
  const refused = { field: "Oggetto", issue: "published" };
  expect(review(type({ subject: { type: "number", title: "Oggetto" }, duration }))).toMatchObject(
    refused,
  );
  expect(review(type({ duration }, []))).toMatchObject(refused);
  // The list of mandatory fields still names it, so this is not even a valid definition.
  expect(review(type({ duration }))).toMatchObject(refused);
  expect(review(type({ subject, duration }, ["subject", "duration"]))).toMatchObject({
    field: "Durata",
    issue: "mandatory",
  });
  expect(review(type({ subject, "bottega.durata": duration }))).toMatchObject({ issue: "plugin" });
  expect(review(type({ subject }))).toEqual({ issue: "unchanged" });
});

it("refuses the name of another type and the names of plugins", () => {
  const taken = ["Visita", "bottega.old"];
  for (const name of ["Visita", " visita ", "VISITA", "vìsita", "vi\u200bsita"])
    expect(nameIssue(name, taken)).toBe("name_taken");
  for (const name of ["bottega.visita", " Saluti.Greeting ", "a.b.c"])
    expect(nameIssue(name, taken)).toBe("name_reserved");
  for (const name of [
    "Visita\u200e",
    "\u202eVisita",
    "Vi\u2066sita",
    "Vi\u200dsita",
    "Visita\ufe0f",
  ])
    expect(nameIssue(name, taken)).toBe("name_taken");
  expect(nameIssue("bottega.\u200evisita", taken)).toBe("name_reserved");
  for (const name of ["", "  ", "\u200b", "\u200e", "\u200d", "\u3164"])
    expect(nameIssue(name, taken)).toBe("name");
  for (const name of ["Visita 2", "Dott. Rossi", "Fine.", "訪問"])
    expect(nameIssue(name, taken)).toBeNull();
});

it("ignores the same combining marks as the database", () => {
  for (const { name, issue } of recordNames.names)
    expect([name, nameIssue(name, recordNames.taken)]).toEqual([name, issue]);
});

it("takes the key of a field from the name that is saved", () => {
  const pasted = { ...row, name: "Og\u200eget\u00adto\u2028 uno " };
  for (const result of [
    composeType(null, [pasted], limits),
    appendFields(readRecordSchema(original, limits), [pasted], limits, reserved),
  ]) {
    if (!result.raw) throw new Error("Missing draft");
    expect(readRecordSchema(result.raw, limits).properties).toMatchObject({
      oggetto_uno: { title: "Oggetto uno" },
    });
  }
});

it("cleans the hidden marks of a name in the form and refuses them in JSON", () => {
  const plain = { ...row, name: "Colle" };
  const marked = { ...row, name: "Colle\u200e" };
  expect(appendFields(base, [plain, marked], limits, reserved)).toEqual({
    index: 1,
    issue: "repeated",
  });
  expect(composeType(null, [plain, marked], limits)).toEqual({ index: 1, issue: "repeated" });
  const { raw } = composeType(null, [marked], limits);
  expect(raw).toContain('"title":"Colle"');
  const hidden = raw?.replace("Colle", "Colle\u200e") ?? "";
  expect(reviewTypeJson(null, hidden, limits)).toMatchObject({ issue: "characters" });
  // A field published with such a name stays what it is, and still holds its name.
  const old = readRecordSchema(hidden, limits);
  const [before] = typeRows(old, limits, 0);
  expect(before && unchanged(before, limits)).toBe(true);
  expect(composeType(old, [...typeRows(old, limits, 0).slice(0, 1), plain], limits)).toEqual({
    index: 1,
    issue: "repeated",
  });
});
