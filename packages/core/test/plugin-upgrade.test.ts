// SPDX-License-Identifier: AGPL-3.0-only
import {
  checkManifestJson,
  type PersonExportField,
  type PurposeErasureRecord,
} from "@weft/plugin-manifest";
import saluti from "@weft/plugin-saluti/manifest.json" with { type: "json" };
import { expect, it } from "vitest";
import {
  additiveUpgrade,
  erasureUpgrade,
  supportsEngine,
  validSteps,
} from "../src/plugin-integrity/upgrade.ts";

it("matches partial, caret and bounded plugin engine versions", () => {
  for (const range of [
    "0",
    "0.1",
    "0.1.1",
    "^0.1",
    "^0.1.0",
    "^0.1.1",
    ">=0.1.0 <1.0.0",
    ">0.1.0 <1.0.0",
    ">0.0.1 <=0.1.1",
  ])
    expect(supportsEngine(range), range).toBe(true);
  // The engine is 0.1.1: an exact pin to 0.1.0 or a range that ends there no longer matches.
  for (const range of [
    "1",
    "0.2",
    "0.1.0",
    "^0.0.1",
    "^0.0",
    "^1",
    ">0.1.1 <1.0.0",
    ">0.0.1 <=0.1.0",
  ])
    expect(supportsEngine(range), range).toBe(false);
});
it("only accepts additions declared by the card and preserves stable bindings", () => {
  const checked = checkManifestJson(
    JSON.stringify({ ...saluti, migrations: { kind: "declarative", steps: "./steps.json" } }),
  );
  if (!checked.ok) throw Error("invalid card");
  const card = checked.manifest;
  const shared = {
    ...card,
    data: { ...card.data, adds: { ...card.data.adds, companyRecordTypes: ["prices.list"] } },
  };
  const standalone = {
    ...shared,
    data: { ...shared.data, companySchemas: { "prices.list": { scope: "company" as const } } },
  };
  const restricted = {
    ...standalone,
    data: {
      ...standalone.data,
      companySchemas: { "prices.list": { scope: "company" as const, access: "owner" as const } },
    },
  };
  // The rules of a checked line kind may change. Whether it is checked may not.
  const lines = (check?: object, more: object = {}) =>
    ({
      ...card,
      data: {
        ...card.data,
        adds: {
          ...card.data.adds,
          lineKinds: [{ key: "a.line", ...more, ...(check && { check }) }],
        },
      },
    }) as unknown as typeof card;
  expect(additiveUpgrade(lines({ rows: [1] }), lines({ rows: [2] }))).toBe(true);
  expect(additiveUpgrade(lines({ rows: [1] }), lines({ rows: [2] }, { printable: true }))).toBe(
    false,
  );
  expect(additiveUpgrade(lines({ rows: [1] }), lines())).toBe(false);
  expect(additiveUpgrade(lines(), lines({ rows: [1] }))).toBe(false);
  expect(additiveUpgrade(standalone, restricted)).toBe(true);
  expect(additiveUpgrade(restricted, standalone)).toBe(false);
  expect(additiveUpgrade(shared, standalone)).toBe(false);
  expect(additiveUpgrade(standalone, shared)).toBe(false);
  const numbered = {
    ...card,
    data: { ...card.data, adds: { ...card.data.adds, numberSeries: ["ticket"] } },
  };
  expect(additiveUpgrade(numbered, card)).toBe(false);
  expect(additiveUpgrade(card, numbered)).toBe(true);
  expect(
    validSteps(
      card,
      Buffer.from('[{"op":"addField","resource":"saluti.greeting","field":"label"}]'),
    ),
  ).toBe(true);
  for (const text of [
    "[]",
    "bad",
    '[{"op":"drop","resource":"saluti.greeting"}]',
    '[{"op":"addField","resource":"saluti.greeting","field":"other"}]',
  ])
    expect(validSteps(card, Buffer.from(text))).toBe(false);
  const declared = (records: PurposeErasureRecord[]) => ({
    ...card,
    data: { ...card.data, purposeErasure: { version: 1 as const, records } },
  });
  const parts = declared([
    {
      resource: "saluti.greeting",
      purpose: "archive",
      erase: "parts",
      parts: [{ path: "readings[].value", owner: "readings[].person" }],
    },
  ]);
  // The declaration may change freely in an additive update; the owner reviews a weaker one.
  expect(additiveUpgrade(card, parts)).toBe(true);
  expect(erasureUpgrade(card, parts)).toBe("stricter");
  expect(erasureUpgrade(parts, parts)).toBe("same");
  expect(
    erasureUpgrade(
      parts,
      declared([{ resource: "saluti.greeting", purpose: "archive", erase: "record" }]),
    ),
  ).toBe("stricter");
  expect(
    erasureUpgrade(
      parts,
      declared([
        {
          resource: "saluti.greeting",
          purpose: "archive",
          erase: "parts",
          parts: [
            { path: "readings[].value", owner: "readings[].person" },
            { path: "scan", file: true },
          ],
        },
      ]),
    ),
  ).toBe("stricter");
  for (const weaker of [
    card,
    declared([]),
    declared([{ resource: "saluti.greeting", purpose: "archive", erase: "none" }]),
    declared([
      {
        resource: "saluti.greeting",
        purpose: "archive",
        erase: "parts",
        parts: [{ path: "readings[].value", owner: "readings[].other" }],
      },
    ]),
    declared([
      {
        resource: "saluti.greeting",
        purpose: "archive",
        erase: "parts",
        parts: [{ path: "notes" }],
      },
    ]),
  ])
    expect(erasureUpgrade(parts, weaker)).toBe("weaker");
  // A value that the export of a person showed cannot go, or change owner, without the owner.
  const shows = (fields: PersonExportField[], owner = "client") => ({
    ...parts,
    data: {
      ...parts.data,
      personExport: {
        version: 1 as const,
        records: [{ resource: "saluti.greeting", title: words, owner, fields }],
      },
    },
  });
  const words = { en: "Word", it: "Parola" };
  const [width, room] = ["width", "room"].map((path) => ({ path, name: words }));
  if (!width || !room) throw Error("missing fields");
  expect(erasureUpgrade(parts, shows([width]))).toBe("same");
  expect(erasureUpgrade(shows([width]), shows([room, { ...width, unit: "cm" }]))).toBe("same");
  for (const hidden of [
    parts,
    shows([room]),
    shows([width], "partner"),
    shows([{ ...width, when: { path: "side", is: "left" } }]),
  ])
    expect(erasureUpgrade(shows([width]), hidden)).toBe("weaker");
  expect(additiveUpgrade(card, { ...card, data: { ...card.data, grants: [] } })).toBe(false);
  expect(additiveUpgrade(card, { ...card, actions: [] })).toBe(false);
  expect(
    additiveUpgrade(card, {
      ...card,
      data: {
        ...card.data,
        adds: { ...card.data.adds, recordTypes: [...card.data.adds.recordTypes, "example.notes"] },
      },
    }),
  ).toBe(true);
});
