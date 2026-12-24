// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { readImportFile, readImportFindings } from "../src/plugin-runner/import-check.ts";
import { generatedNumbers } from "./generated-numbers.ts";

const words = { en: "Oak", it: "Rovere" };
const kind = { fields: { oak: words }, refusals: { not_a_rate: words } };
const empty = { new: [], changed: [], refused: [] };

describe("answer of the check of a settings file", () => {
  it("is kept when the card declares all of it", () => {
    for (const answer of [
      empty,
      { ...empty, new: [{ field: "oak", line: 6 }], changed: [{ field: "oak" }] },
      {
        ...empty,
        refused: [{ code: "not_a_rate" }, { code: "not_a_rate", field: "oak", line: 1 }],
      },
    ])
      expect(readImportFindings(answer, kind, 6)).toEqual(answer);
  });

  it("is dropped whole for any other text, field, code or number", () => {
    for (const answer of [
      undefined,
      "Everything is fine",
      null,
      [],
      { new: [], changed: [] },
      { ...empty, note: "42.5" },
      { ...empty, new: "oak" },
      { ...empty, new: [{ field: "Oak costs 42.5" }] },
      { ...empty, new: [{ field: "toString" }] },
      { ...empty, new: [{}] },
      { ...empty, new: [{ field: "oak", line: 0 }] },
      { ...empty, new: [{ field: "oak", line: 1.5 }] },
      { ...empty, new: [{ field: "oak", line: 7 }] },
      { ...empty, new: [{ field: "oak", line: "3" }] },
      { ...empty, changed: [{ field: "oak", was: 42.5 }] },
      { ...empty, changed: [{ field: "oak", code: "not_a_rate" }] },
      { ...empty, refused: [{ field: "oak" }] },
      { ...empty, refused: [{ code: "too_expensive", field: "oak" }] },
      { ...empty, refused: [{ code: "not_a_rate", field: "x".repeat(4096) }] },
      { ...empty, new: Array.from({ length: 201 }, () => ({ field: "oak" })) },
    ])
      expect(readImportFindings(answer, kind, 6), JSON.stringify(answer)?.slice(0, 80)).toBe(
        undefined,
      );
  });
});

describe("settings file", () => {
  const read = (text: string) => readImportFile(Buffer.from(text));
  it("is one JSON object with a version", () => {
    expect(read('{"version": 2,\n"oak": -0}\n')).toEqual({
      text: '{"version": 2,\n"oak": -0}\n',
      json: '{"version":2,"oak":0}',
      value: { version: 2, oak: 0 },
      version: 2,
      lines: 3,
    });
  });
  it("gives the line of a number that would be saved as another one, and never its text", () => {
    for (const number of [
      "0.1234567890123456789",
      "1.00000000000000000001",
      "12345678901234567890",
      "9007199254740993",
      "-9007199254740993",
      "1e999",
      "1e-999",
    ]) {
      expect(read(`{"version": 1,\n"oak": ${number}}`), number).toEqual({ inexact: 2 });
      expect(read(`{"a": "\\"\\\\", "b": [\n{"c":\n${number}}], "version": 1}`), number).toEqual({
        inexact: 3,
      });
    }
    expect(read('{\n"version": 1.00000000000000000001}')).toEqual({ inexact: 2 });
    // Digits in a string or in a name are text.
    const text = '{"version": 1, "0.1234567890123456789": "a \\" 0.1234567890123456789"}';
    expect(read(text)).toMatchObject({ version: 1 });
  });
  it("accepts another way to write the same number", () => {
    for (const [number, value] of [
      ["1.0", 1],
      ["1e3", 1000],
      ["1E+3", 1000],
      ["1200e-2", 12],
      ["0.10", 0.1],
      ["0e999", 0],
      ["1e300", 1e300],
      ["9007199254740992", 2 ** 53],
    ] as const)
      expect(read(`{"version": 1.0, "oak": ${number}}`), number).toMatchObject({
        version: 1,
        value: { version: 1, oak: value },
      });
  });
  it("saves every number that it accepts as the number of the file", () => {
    // The value as a whole number of units of 10^-400, so two texts are compared without rounding.
    const units = (text: string) => {
      const [number = "", power = "0"] = text.toLowerCase().split("e");
      const [whole = "", fraction = ""] = number.split(".");
      return BigInt(whole + fraction) * 10n ** BigInt(400 + Number(power) - fraction.length);
    };
    let accepted = 0;
    const numbers = generatedNumbers(4000);
    for (const number of numbers) {
      const file = read(`{"version": 1, "oak": ${number}}`);
      const saved = JSON.stringify(JSON.parse(number));
      const same = saved !== "null" && units(saved) === units(number);
      expect(file, number).toEqual(
        same ? expect.objectContaining({ json: `{"version":1,"oak":${saved}}` }) : { inexact: 1 },
      );
      if (same) accepted++;
    }
    expect(accepted).toBeGreaterThan(1000);
    expect(numbers.length - accepted).toBeGreaterThan(300);
  });
});
