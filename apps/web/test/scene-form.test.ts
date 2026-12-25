// SPDX-License-Identifier: AGPL-3.0-only
// Weft's page checks a scene in the browser, where the check of the server cannot run. The two
// must say the same about every value.
import { type InteractiveObject, readInteractiveValue } from "@weft/plugin-manifest";
import { describe, expect, it } from "vitest";
import { SUITS } from "../lib/plugin-screen/suits";

// The page runs this same text.
const suits = new Function(`${SUITS} return suits;`)() as (value: unknown, rule: object) => boolean;

const text = { type: "string", maxLength: 4, enum: ["oak", "pine", "walnut", "🪵🪵🪵"] } as const;
const integer = { type: "integer", minimum: -3, maximum: 500 } as const;
const number = { type: "number", minimum: 0.5, maximum: 2 } as const;
const inner = {
  type: "object",
  additionalProperties: false,
  required: ["width"],
  properties: { width: integer, ratio: number },
} as const;
const RULE: InteractiveObject = {
  type: "object",
  additionalProperties: false,
  required: ["model"],
  properties: {
    model: text,
    open: { type: "boolean" },
    size: integer,
    ratio: number,
    panels: { type: "array", maxItems: 2, items: inner },
    rows: { type: "array", maxItems: 2, items: { type: "array", maxItems: 1, items: text } },
  },
};
/** Every kind of value that JSON has, at the ends of the rules and beyond. */
const VALUES = [
  '"oak"',
  '"walnut"',
  '"Anna"',
  '"🪵🪵🪵"',
  '""',
  "null",
  "true",
  "0",
  "-0",
  "-3",
  "-4",
  "500",
  "500.0",
  "501",
  "0.5",
  "0.49",
  "1.5",
  "2.01",
  "1e400",
  '"1"',
  "[]",
  "[null]",
  '["oak"]',
  '[["oak"],[]]',
  '[["oak","oak"]]',
  "[[],[],[]]",
  "{}",
  '{"width":1}',
  '[{"width":1}]',
  '[{"width":1,"ratio":1}]',
  '[{"width":1,"name":"Anna"}]',
  '[{"ratio":1}]',
  '[{"width":1},{"width":2},{"width":3}]',
  '{"__proto__":{"width":1}}',
];
const FIELDS = [...Object.keys(RULE.properties), "name", "__proto__", "toString", "constructor"];

describe("the form of a scene", () => {
  it("is read in the browser as on the server", () => {
    const texts = [
      ...VALUES,
      ...FIELDS.flatMap((field) => [
        ...VALUES.map((value) => `{"${field}":${value}}`),
        ...VALUES.map((value) => `{"model":"oak","${field}":${value}}`),
      ]),
    ];
    let good = 0;
    for (const each of texts) {
      const right = readInteractiveValue(JSON.parse(each), RULE) !== undefined;
      expect(suits(JSON.parse(each), RULE), each).toBe(right);
      if (right) good++;
    }
    // The comparison saw both answers often enough to mean something.
    expect(good).toBeGreaterThan(15);
    expect(texts.length - good).toBeGreaterThan(300);
  });
});
