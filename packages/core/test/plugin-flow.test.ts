// SPDX-License-Identifier: AGPL-3.0-only
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { checkManifestJson, checkValues, type Flow } from "@weft/plugin-manifest";
import { expect, it } from "vitest";

const directory = new URL("../../../examples/workshop/", import.meta.url);
const sample = readFileSync(new URL("manifest.json", directory), "utf8");
const fixture = () => JSON.parse(sample) as { ui: { content: { flow: Flow } }[] };
function contract() {
  const f = fixture().ui[0]?.content.flow;
  if (!f) throw Error("Missing workshop");
  return f;
}

it("validates the three workshop slots and closes the flow vocabulary", () => {
  expect(checkManifestJson(sample)).toMatchObject({ ok: true });
  for (const patch of [
    { calculate: "workshop.sign@1" },
    { confirm: "workshop.measure@1" },
    { resource: "unknown.record" },
    { series: "unlisted" },
    { catalog: "unknown.catalog" },
    { manual: "note" },
    { script: "anything" },
    { access: "anyone" },
    { blocks: [...contract().blocks, { component: "text", label: "note", name: "comment" }] },
    { blocks: [...contract().blocks, { component: "model", label: "note" }] },
    {
      blocks: [
        ...contract().blocks,
        { component: "side", label: "sideA", side: "A" },
        { component: "side", label: "sideB", side: "A" },
      ],
    },
  ]) {
    const value = fixture();
    Object.assign(value.ui[0]?.content.flow ?? {}, patch);
    expect(checkManifestJson(JSON.stringify(value)).ok).toBe(false);
  }
  for (const kind of ["text", "note"]) {
    const unreviewed = fixture();
    const block = unreviewed.ui[0]?.content.flow.blocks.find((b) => b.component === kind);
    if (!block) throw Error("Missing field");
    delete block.review;
    expect(checkManifestJson(JSON.stringify(unreviewed)).ok).toBe(false);
  }
  const value = fixture();
  Object.assign(value.ui[2]?.content.flow ?? {}, { resource: "workshop.sheet" });
  expect(checkManifestJson(JSON.stringify(value)).ok).toBe(false);
});
it("checks private fields, limits and mandatory review on the server boundary", () => {
  const flow = contract();
  const values = { width: 42.5, finish: "oak", code: "A", note: "first\nsecond" };
  const decisions = {
    code: { action: "correct", text: "A42" },
    note: { action: "exclude" },
  } as const;
  expect(checkValues(flow, false, values, decisions, true)).toBeUndefined();
  for (const patch of [
    { width: 42.25 },
    { width: 0 },
    { finish: "faux" },
    { code: "A".repeat(41) },
    { note: "x".repeat(301) },
    { total: 10 },
  ])
    expect(checkValues(flow, false, { ...values, ...patch }, decisions, true)).toBeTruthy();
  for (const decision of [
    { action: "exclude" },
    { action: "correct", text: " " },
    { action: "include", text: "altered" },
  ] as const)
    expect(checkValues(flow, false, values, { ...decisions, code: decision }, true)).toBe("code");
  const protectedField = flow.blocks.find((b) => b.name === "code");
  if (!protectedField) throw Error("Missing reference");
  protectedField.protected = true;
  expect(checkValues(flow, true, values, {}, false)).toBe("invalid");
  expect(checkValues(flow, true, { width: 42, finish: "oak" }, {}, false)).toBeUndefined();
});
it("runs the executable workshop variant over the runner wire format", () => {
  const input = { operation: "workshop.measure@1", values: { width: 42, finish: ["oak", "ash"] } };
  const reply = execFileSync(process.execPath, [fileURLToPath(new URL("plugin.mjs", directory))], {
    input: JSON.stringify({ type: "start", token: "sample", input, result: true }) + "\n",
    encoding: "utf8",
  });
  expect(JSON.parse(reply)).toEqual({
    type: "done",
    token: "sample",
    result: {
      summary: [["cm", "42"]],
      rows: [
        ["oak", "420 mm"],
        ["ash", "420 mm"],
      ],
    },
  });
});
