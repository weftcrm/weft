// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { readImportFile, readImportFindings } from "../src/plugin-runner/import-check.ts";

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
  it("never changes a number, and never reports its text", () => {
    for (const number of ["12345678901234567890", "1e999", "1e300"])
      expect(read(`{"version": 1, "oak": ${number}}`), number).toBeUndefined();
  });
});
