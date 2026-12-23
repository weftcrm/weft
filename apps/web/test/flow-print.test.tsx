// SPDX-License-Identifier: AGPL-3.0-only
// What a printed sheet shows for each side of a flow.
import type { FlowBlock, FlowValues } from "@weft/plugin-ui";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PrintParts, SheetList } from "../app/plugins/flow-dialog";

const text = (name: string, label = name): FlowBlock =>
  ({ component: "text", label, name, maxLength: 40 }) as FlowBlock;
const step = (label: string): FlowBlock => ({ component: "step", label }) as FlowBlock;
const side = (s: string): FlowBlock =>
  ({ component: "side", label: "side" + s, side: s, person: "person_" + s }) as FlowBlock;

// Side B in three steps: with side A in the first, alone in the second and the third.
// The first field of the second step belongs to no side.
const blocks: FlowBlock[] = [
  step("one"),
  text("shared"),
  side("A"),
  text("a_code"),
  side("B"),
  text("b_note"),
  step("two"),
  text("after_step"),
  side("B"),
  text("b_more"),
  step("three"),
  side("B"),
  text("b_last"),
];
const values: FlowValues = Object.fromEntries(
  blocks.flatMap((b) => (b.name ? [[b.name, "value of " + b.name]] : [])),
);

function print(split: boolean) {
  const html = renderToStaticMarkup(
    <PrintParts blocks={blocks} split={split}>
      {(part) => (
        <>
          <h2>{part?.label ?? "all"}</h2>
          <SheetList
            blocks={blocks}
            data={values}
            side={part?.side}
            revoked={false}
            gone={() => undefined}
            translate={(k) => k}
            show={(_, v) => String(v)}
          />
        </>
      )}
    </PrintParts>,
  );
  const sections = [...html.matchAll(/<section>(.*?)<\/section>/g)].map((m) => String(m[1]));
  return sections.map((s) => ({
    heading: /<h2>(.*?)<\/h2>/.exec(s)?.[1],
    values: [...s.matchAll(/<dd>value of (\w+)<\/dd>/g)].map((m) => m[1]),
  }));
}

describe("a printed sheet", () => {
  it("prints each side once, with its fields of every step and the fields of no side", () => {
    expect(print(true)).toEqual([
      { heading: "sideA", values: ["shared", "a_code", "after_step"] },
      { heading: "sideB", values: ["shared", "b_note", "after_step", "b_more", "b_last"] },
    ]);
  });

  it("prints every value once in a copy that is not split by side", () => {
    expect(print(false)).toEqual([
      {
        heading: "all",
        values: ["shared", "a_code", "b_note", "after_step", "b_more", "b_last"],
      },
    ]);
  });
});
