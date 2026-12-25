// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { parseFill, productionHref } from "../lib/production-fill";

const choice = { line: "a-line", part: "cover", values: { colour: "Verde & blu", width: 90 } };

describe("the choices of a screen in the address", () => {
  it("come back from the address as they went in", () => {
    const at = new URL(productionHref("a-quote", "an-order", [choice]), "http://weft.test");
    expect([at.pathname, at.hash]).toEqual(["/vendite/quotes/a-quote", "#production"]);
    expect(at.searchParams.get("order")).toBe("an-order");
    expect(parseFill(at.searchParams.get("fill"))).toEqual([choice]);
  });

  it("keep the notice of a save next to what is left to fill", () => {
    const at = new URL(productionHref("q", null, [choice], "part_filled"), "http://weft.test");
    expect(at.searchParams.get("code")).toBe("part_filled");
    expect(at.searchParams.has("order")).toBe(false);
    expect(parseFill(at.searchParams.get("fill"))).toEqual([choice]);
  });

  it("are nothing when somebody wrote something else", () => {
    const many = JSON.stringify(Array(65).fill({ line: "l", part: "p", values: {} }));
    const long = JSON.stringify([{ ...choice, values: { colour: "x".repeat(8_000) } }]);
    for (const text of [undefined, ["[]"], "", "{", "null", "{}", "[null, 1]", many, long])
      expect(parseFill(text), String(text).slice(0, 20)).toEqual([]);
    const odd = [{ ...choice, values: { colour: { a: 1 }, width: 90 } }, { line: 1 }];
    expect(parseFill(JSON.stringify(odd))).toEqual([{ ...choice, values: { width: 90 } }]);
  });
});
