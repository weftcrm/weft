// SPDX-License-Identifier: AGPL-3.0-only
import { checkManifestJson } from "@weft/plugin-manifest";
import saluti from "@weft/plugin-saluti/manifest.json" with { type: "json" };
import { expect, it } from "vitest";
import { additiveUpgrade, supportsEngine, validSteps } from "../src/plugin-integrity/upgrade.ts";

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
