// SPDX-License-Identifier: AGPL-3.0-only
import { checkManifestJson, type PurposeErasureRecord } from "@weft/plugin-manifest";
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
  expect(additiveUpgrade(standalone, restricted)).toBe(true);
  expect(additiveUpgrade(restricted, standalone)).toBe(false);
  // The database asks the owner before a permission admits new readers.
  const reserved = {
    ...standalone,
    data: {
      ...standalone.data,
      companySchemas: {
        "prices.list": { scope: "company" as const, access: "plugin.reserved" },
      },
    },
  };
  expect(additiveUpgrade(standalone, reserved)).toBe(true);
  expect(additiveUpgrade(reserved, restricted)).toBe(true);
  expect(additiveUpgrade(restricted, reserved)).toBe(true);
  expect(additiveUpgrade(reserved, standalone)).toBe(false);
  const named = {
    ...standalone,
    data: {
      ...standalone.data,
      companySchemas: { "prices.list": { scope: "company" as const, access: "contact.name" } },
    },
  };
  expect(additiveUpgrade(standalone, named)).toBe(true);
  expect(additiveUpgrade(named, restricted)).toBe(true);
  for (const before of [restricted, reserved]) expect(additiveUpgrade(before, named)).toBe(false);
  expect(additiveUpgrade(named, reserved)).toBe(false);
  expect(additiveUpgrade(shared, reserved)).toBe(false);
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
