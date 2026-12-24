// SPDX-License-Identifier: AGPL-3.0-only
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  blockSides,
  checkManifestJson,
  checkValues,
  FLOW_LIMITS,
  type Flow,
  fieldPersons,
  invalidField,
  MAX_MANIFEST_BYTES,
  printedParts,
  shownValues,
  visibleBlocks,
} from "@weft/plugin-manifest";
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

type Block = Flow["blocks"][number] & Record<string, unknown>;
function line() {
  const value = fixture() as unknown as {
    engines: { weft: string };
    ui: {
      content: {
        flow: Flow & Record<string, unknown>;
        messages: Record<string, Record<string, string>>;
      };
    }[];
  };
  const flow = value.ui[1]?.content.flow;
  if (!flow) throw Error("Missing line");
  const block = (name: string) => {
    const b = flow.blocks.find((x) => (x.name ?? x.label) === name) as Block | undefined;
    if (!b) throw Error("Missing block " + name);
    return b;
  };
  return { value, flow, block, check: () => checkManifestJson(JSON.stringify(value)) };
}

it("accepts only declared, earlier and exclusive structure and asks for the new engine", () => {
  expect(line().check()).toMatchObject({ ok: true });
  const refused: ((l: ReturnType<typeof line>) => void)[] = [
    // A condition reads an earlier single choice and only its options.
    (l) => Object.assign(l.block("origin"), { when: { field: "layout", in: ["two"] } }),
    (l) => Object.assign(l.block("edge"), { when: { field: "width", in: ["plus"] } }),
    (l) => Object.assign(l.block("edge"), { when: { field: "model", in: ["gold"] } }),
    (l) => Object.assign(l.block("summary"), { when: { field: "model", in: ["plus"] } }),
    // A proposal comes from an earlier sheet field or picked record only.
    (l) => Object.assign(l.block("width"), { prefill: { from: "stock", field: "depth" } }),
    (l) => Object.assign(l.block("width"), { prefill: { from: "survey", field: "code" } }),
    (l) => Object.assign(l.block("width"), { prefill: { from: "model", field: "x" } }),
    // A sheet reads a flow of this plugin that confirms sheets and declares those fields.
    (l) => Object.assign(l.block("survey"), { fields: ["width", "secret"] }),
    (l) => delete l.block("survey").from,
    // A pick needs a catalogue; a side person must be an earlier person field.
    (l) => delete l.flow.catalog,
    (l) => delete l.block("stock").show,
    (l) => Object.assign(l.block("sideA"), { person: "width" }),
    (l) => Object.assign(l.block("sideA"), { person: "piece" }),
    // A single piece beside A and B needs conditions that exclude each other.
    (l) => delete l.block("sideSingle").when,
    (l) => Object.assign(l.block("sideSingle"), { when: { field: "layout", in: ["two"] } }),
    // A data-only flow has no plugin to propose values.
    (l) => Object.assign(l.flow, { propose: "workshop.measure@1" }),
    (l) => Object.assign(l.block("origin"), { script: "x" }),
    (l) => {
      l.value.engines.weft = ">=0.1.0 <1.0.0";
    },
  ];
  for (const change of refused) {
    const l = line();
    change(l);
    expect(l.check().ok, String(change)).toBe(false);
  }
  const old = line();
  old.value.engines.weft = ">=0.1.0 <1.0.0";
  expect(old.check()).toMatchObject({ ok: false, issues: [{ code: "flow_engine" }] });
  // The same flow without the new parts still validates on the old engine range.
  old.flow.blocks = old.flow.blocks
    .filter((b) => !["sheet", "pick", "person"].includes(b.component))
    .map((b) => {
      const { when, person, prefill, ...rest } = b as Block;
      return rest as Flow["blocks"][number];
    })
    .filter((b) => b.label !== "sideSingle" && b.name !== "piece");
  delete old.flow.catalog;
  expect(old.check()).toMatchObject({ ok: true });
});

it("shows, hides and prunes answers from declared conditions only", () => {
  const { flow } = line();
  const shown = (values: Record<string, unknown>) =>
    visibleBlocks(flow, values as never).map((b) => b.name ?? b.label);
  expect(shown({ layout: "single" })).toContain("piece");
  expect(shown({ layout: "single" })).not.toContain("code");
  expect(shown({ layout: "two" })).toEqual(expect.arrayContaining(["person_a", "code", "note"]));
  expect(shown({ layout: "two" })).not.toContain("piece");
  expect(shown({})).not.toContain("survey");
  // Hidden answers go, also when a hidden answer would have shown another block.
  expect(
    shownValues(flow, false, {
      origin: "typed",
      survey: "00000000-0000-4000-8000-000000000000",
      model: "basic",
      edge: "round",
      layout: "single",
      person_a: "00000000-0000-4000-8000-000000000001",
      piece: "P",
      code: "C",
    }),
  ).toEqual({ origin: "typed", model: "basic", layout: "single", piece: "P" });
  expect(fieldPersons(flow).get("note")).toBe("person_b");
  expect(fieldPersons(flow).get("piece")).toBeNull();
  expect(
    invalidField({ component: "pick", label: "stock", name: "stock" } as never, "a\u0000"),
  ).toBe(true);
});

it("fits a five step line with two sides of twelve fields in the manifest limits", async () => {
  // The executable package declares the consent purpose that protected fields need.
  const { workshopFiles } = await import("../../../examples/workshop/package.ts");
  const files = workshopFiles(fileURLToPath(directory));
  const l = {
    value: JSON.parse(String(files["manifest.json"])) as ReturnType<typeof line>["value"],
  };
  const flow = l.value.ui[1]?.content.flow;
  const messages = l.value.ui[1]?.content.messages ?? {};
  const label = (key: string) => {
    for (const lang of ["en", "it"]) if (messages[lang]) messages[lang][key] = key;
    return key;
  };
  const blocks: Record<string, unknown>[] = [
    { component: "step", label: label("s1") },
    {
      component: "choice",
      label: label("layout"),
      name: "layout",
      options: ["single", "two"],
      required: true,
      multiple: false,
    },
    {
      component: "person",
      label: label("pa"),
      name: "person_a",
      when: { field: "layout", in: ["two"] },
    },
    {
      component: "person",
      label: label("pb"),
      name: "person_b",
      when: { field: "layout", in: ["two"] },
    },
    { component: "pick", label: label("stock"), name: "stock", show: "name", order: "asc" },
  ];
  for (const s of [2, 3, 4]) {
    blocks.push({ component: "step", label: label("s" + s) });
    for (let i = 0; i < 4; i++)
      blocks.push({
        component: "number",
        label: label(`f${s}${i}`),
        name: `f${s}${i}`,
        unit: "mm",
        min: 0,
        max: 5000,
        step: 1,
        prefill: { from: "stock", field: "depth" },
      });
  }
  blocks.push({ component: "step", label: label("s5") });
  const sides: [string, string][] = [
    ["A", "person_a"],
    ["B", "person_b"],
  ];
  for (const [side, person] of sides) {
    blocks.push({
      component: "side",
      label: label("side" + side),
      side,
      person,
      when: { field: "layout", in: ["two"] },
    });
    for (let i = 0; i < 12; i++) {
      const name = `${side.toLowerCase()}${i}`;
      blocks.push(
        i % 3 === 0
          ? {
              component: "text",
              label: label(name),
              name,
              maxLength: 80,
              review: "mandatory",
              protected: i === 0,
            }
          : i % 3 === 1
            ? {
                component: "choice",
                label: label(name),
                name,
                options: ["soft", "medium", "firm"],
                multiple: false,
                when: { field: "layout", in: ["two"] },
              }
            : {
                component: "number",
                label: label(name),
                name,
                unit: "mm",
                min: 0,
                max: 5000,
                step: 1,
              },
      );
    }
    blocks.push({
      component: "note",
      label: label("n" + side),
      name: "n" + side.toLowerCase(),
      maxLength: 300,
      review: "optional",
      protected: true,
    });
  }
  blocks.push(
    { component: "summary", label: "summary" },
    { component: "table", label: "table", columns: ["item", "value"] },
    { component: "preview", label: "preview" },
  );
  if (!flow) throw Error("Missing line");
  flow.blocks = blocks as unknown as Flow["blocks"];
  for (const option of ["soft", "medium", "firm"]) label(option);
  const json = JSON.stringify(l.value);
  expect(checkManifestJson(json)).toMatchObject({ ok: true });
  const started = performance.now();
  const rounds = 50;
  for (let i = 0; i < rounds; i++) checkManifestJson(json);
  const each = (performance.now() - started) / rounds;
  const bytes = Buffer.byteLength(json);
  // Measured on the reference machine: see the plugin documentation for the figures.
  console.info(
    `line manifest: ${blocks.length} blocks, ${bytes} bytes, ${each.toFixed(2)} ms per check`,
  );
  expect(blocks.length).toBeLessThanOrEqual(FLOW_LIMITS.blocks / 2);
  expect(bytes).toBeLessThan(MAX_MANIFEST_BYTES / 4);
  expect(each).toBeLessThan(50);
});

/** The executable line, with the structure the database review suite installs. */
async function structured() {
  const { workshopFiles } = await import("../../../examples/workshop/package.ts");
  const files = workshopFiles(fileURLToPath(directory));
  const value = JSON.parse(String(files["manifest.json"])) as ReturnType<typeof line>["value"] & {
    ui: { content: { flow: Flow & Record<string, unknown> } }[];
  };
  const content = value.ui[1]?.content;
  if (!content) throw Error("Missing line");
  const { flow, messages } = content;
  const blocks = flow.blocks as unknown as Block[];
  const at = (name: string) => blocks.findIndex((b) => (b.name ?? b.label) === name);
  const block = (name: string) => {
    const b = blocks[at(name)];
    if (!b) throw Error("Missing block " + name);
    return b;
  };
  const label = (key: string) => {
    for (const lang of ["en", "it"]) if (messages[lang]) messages[lang][key] = key;
    return key;
  };
  const survey = block("survey") as Block & { fields: string[] };
  survey.fields = ["width", "finish", "note"];
  const two = { field: "layout", in: ["two"] };
  blocks.splice(
    at("note"),
    1,
    {
      component: "sheet",
      label: label("surveyB"),
      name: "survey_b",
      from: { slot: "contact.detail.tab" },
      fields: ["note"],
    } as never,
    {
      component: "note",
      label: "note",
      name: "note",
      maxLength: 300,
      review: "optional",
      protected: true,
      prefill: { from: "survey_b", field: "note" },
    } as never,
    { component: "step", label: label("notes") } as never,
    {
      component: "note",
      label: label("subjectNote"),
      name: "subject_note",
      maxLength: 300,
      review: "optional",
      protected: true,
      prefill: { from: "survey", field: "note" },
    } as never,
    { component: "step", label: label("extra") } as never,
    {
      component: "text",
      label: label("global"),
      name: "global",
      maxLength: 40,
      review: "optional",
    } as never,
    { component: "side", label: "sideB", side: "B", when: two, person: "person_b" } as never,
    {
      component: "text",
      label: label("bMore"),
      name: "b_more",
      maxLength: 40,
      review: "optional",
    } as never,
  );
  return {
    value,
    flow,
    blocks,
    at,
    block,
    label,
    check: () => checkManifestJson(JSON.stringify(value)),
  };
}

it("ends each side at its step, lets a side return with its person and lists conditions", async () => {
  const s = await structured();
  expect(s.check()).toMatchObject({ ok: true });
  // A step ends the side before it: the next step belongs to the subject again.
  const persons = fieldPersons(s.flow);
  expect(persons.get("note")).toBe("person_b");
  expect(persons.get("subject_note")).toBeNull();
  expect(persons.get("global")).toBeNull();
  expect(persons.get("b_more")).toBe("person_b");
  const shown = (values: Record<string, unknown>) =>
    visibleBlocks(s.flow, values as never).map((b) => b.name ?? b.label);
  expect(shown({ layout: "single" })).toEqual(expect.arrayContaining(["subject_note", "global"]));
  expect(shown({ layout: "single" })).not.toContain("b_more");
  expect(shown({ layout: "two" })).toEqual(expect.arrayContaining(["note", "global", "b_more"]));
  // A person may be chosen again in a step after a side with a person.
  s.blocks.splice(s.at("global") + 1, 0, {
    component: "person",
    label: s.label("personC"),
    name: "person_c",
  } as never);
  expect(s.check()).toMatchObject({ ok: true });
  s.blocks.splice(s.at("person_c"), 1);
  // Every condition of a list must hold; a list is one to four conditions.
  s.block("edge").when = [
    { field: "model", in: ["plus"] },
    { field: "origin", in: ["typed"] },
  ];
  expect(s.check()).toMatchObject({ ok: true });
  expect(shown({ model: "plus", origin: "typed" })).toContain("edge");
  expect(shown({ model: "plus", origin: "survey" })).not.toContain("edge");
  expect(shown({ model: "basic", origin: "typed" })).not.toContain("edge");
});

it("prints a side that returns in three steps once, with its fields of every step", async () => {
  const s = await structured();
  const two = { field: "layout", in: ["two"] };
  // Side B in step 2, step 4 and a last step of its own; step 3 starts with no side.
  s.blocks.push(
    { component: "step", label: s.label("bOnly") } as never,
    { component: "side", label: "sideB", side: "B", when: two, person: "person_b" } as never,
    {
      component: "text",
      label: s.label("bLast"),
      name: "b_last",
      maxLength: 40,
      review: "optional",
    } as never,
  );
  expect(s.check()).toMatchObject({ ok: true });
  const shown = visibleBlocks(s.flow, { layout: "two" });
  const sides = blockSides(shown);
  const side = (name: string) => sides[shown.findIndex((b) => b.name === name)];
  // A step ends the side before it, and a field after a step belongs to no side.
  expect([side("code"), side("note"), side("subject_note"), side("global")]).toEqual([
    "A",
    "B",
    undefined,
    undefined,
  ]);
  expect([side("b_more"), side("b_last")]).toEqual(["B", "B"]);
  // What each printed part holds: one part per side, each side once.
  const printed = printedParts(shown).map((p) => [
    p.head.side,
    p.blocks.flatMap((b) => (b.name && b.component !== "side" ? [b.name] : [])),
  ]);
  expect(printed.map(([head]) => head)).toEqual(["A", "B"]);
  const [a, b] = printed.map(([, names]) => names as string[]);
  expect(a).toEqual(expect.arrayContaining(["code", "subject_note", "global"]));
  for (const n of ["note", "b_more", "b_last"]) expect(a).not.toContain(n);
  expect(b).toEqual(expect.arrayContaining(["note", "subject_note", "global", "b_more", "b_last"]));
  expect(b).not.toContain("code");
  // The keys of the printed sections are unique.
  expect(new Set(printed.map(([head]) => head)).size).toBe(printed.length);
});

it("refuses a side twice in a step, a returning side with another person and wider conditions", async () => {
  const refused: ((s: Awaited<ReturnType<typeof structured>>) => void)[] = [
    // The same side twice in one step.
    (s) =>
      s.blocks.splice(
        s.at("subject_note") + 1,
        0,
        {
          component: "side",
          label: "sideB",
          side: "B",
          when: { field: "layout", in: ["two"] },
          person: "person_b",
        } as never,
        {
          component: "side",
          label: "sideA",
          side: "A",
          when: { field: "layout", in: ["two"] },
          person: "person_a",
        } as never,
        {
          component: "side",
          label: "sideA",
          side: "A",
          when: { field: "layout", in: ["two"] },
          person: "person_a",
        } as never,
      ),
    // A side that returns names the same person.
    (s) => Object.assign(s.blocks[s.at("b_more") - 1] as Block, { person: "person_a" }),
    // A list holds one to four conditions, each an earlier single choice; no nesting.
    (s) => Object.assign(s.block("edge"), { when: [] }),
    (s) =>
      Object.assign(s.block("edge"), { when: Array(5).fill({ field: "model", in: ["plus"] }) }),
    (s) =>
      Object.assign(s.block("edge"), {
        when: [
          { field: "model", in: ["plus"] },
          { field: "layout", in: ["two"] },
        ],
      }),
    (s) => Object.assign(s.block("edge"), { when: [[{ field: "model", in: ["plus"] }]] }),
    (s) => Object.assign(s.block("edge"), { when: [{ field: "model", in: ["gold"] }] }),
  ];
  for (const change of refused) {
    const s = await structured();
    change(s);
    expect(s.check().ok, String(change)).toBe(false);
  }
});

it("proposes a protected value only for a protected field of the same person and purpose", async () => {
  const refused: ((s: Awaited<ReturnType<typeof structured>>) => void)[] = [
    // Into a field that is not protected.
    (s) => delete s.block("note").protected,
    (s) => delete s.block("subject_note").protected,
    // Into a field of another person: the subject's survey into side B, B's into the subject.
    (s) => Object.assign(s.block("note"), { prefill: { from: "survey", field: "note" } }),
    (s) => Object.assign(s.block("subject_note"), { prefill: { from: "survey_b", field: "note" } }),
    // From a flow of another purpose.
    (s) => {
      const data = (s.value as unknown as { data: { consentEvidence: { purposes: string[] } } })
        .data;
      data.consentEvidence.purposes.push("other");
      (s.value.ui[0]?.content.flow as Record<string, unknown>).purpose = "other";
    },
  ];
  for (const change of refused) {
    const s = await structured();
    change(s);
    expect(s.check().ok, String(change)).toBe(false);
  }
  // A source value that another person owns in its own flow is never proposed.
  const helped = async (proposed: boolean) => {
    const s = await structured();
    const survey = s.value.ui[0]?.content;
    if (!survey) throw Error("Missing survey");
    for (const lang of ["en", "it"])
      Object.assign(survey.messages[lang] ?? {}, { helper: "Helper", sideH: "Helper" });
    const blocks = survey.flow.blocks as unknown as Block[];
    blocks.splice(
      blocks.findIndex((b) => b.name === "note"),
      0,
      { component: "person", label: "helper", name: "helper" } as never,
      { component: "side", label: "sideH", side: "A", person: "helper" } as never,
    );
    if (!proposed) for (const b of s.blocks) if (b.prefill?.field === "note") delete b.prefill;
    return s.check();
  };
  expect(await helped(false)).toMatchObject({ ok: true });
  expect((await helped(true)).ok).toBe(false);
});
