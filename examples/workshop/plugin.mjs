// SPDX-License-Identifier: AGPL-3.0-only
// Optional executable variant. The host supplies all authorized inputs in one frame.
import { createInterface } from "node:readline";

const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
for await (const line of lines) {
  const { token, input } = JSON.parse(line);
  const ask = async (id, method, params) => {
    process.stdout.write(JSON.stringify({ id, method, token, params }) + "\n");
    return JSON.parse((await lines.next()).value);
  };
  // One more step of a visit. A step is a company record linked to this contact alone, and it
  // never changes: the last one is the state.
  if (input.operation === "workshop.fit@1") {
    const resource = "workshop.fitting";
    const { visit, height } = input.values;
    if (!/^[a-z0-9-]{8,36}$/.test(visit)) throw Error("Invalid visit");
    const prefix = visit + "_";
    const series = await ask("steps", "records.series", { resource, prefix });
    if (!series.ok) throw Error("Steps not read");
    const { items, highest } = series.result;
    const last = items.at(-1);
    // A higher number belongs to a step that was lost, or that this contact may not see.
    if (last && last.record_key !== highest) throw Error("A step is missing");
    const number = last ? Number(last.record_key.slice(prefix.length)) + 1 : 1;
    if (number > 99) throw Error("The visit is full");
    const saved = await ask("step", "records.write", {
      resource,
      op: "create",
      fields: {
        record_key: prefix + String(number).padStart(2, "0"),
        label: "Fitting",
        // Weft names the person who asks. The page cannot choose it.
        value: { height, by: input.operatorId },
      },
      policy: { subjects: [input.recordId], origin: "plugin", label: "operational" },
    });
    if (!saved.ok) throw Error("Step not saved");
    const result = { number, ...(last && { previous: last.value.height }) };
    process.stdout.write(JSON.stringify({ type: "done", token, result }) + "\n");
    break;
  }
  // After `already_saved` the page asks this one what is saved now.
  if (input.operation === "workshop.latest@1") {
    const params = { resource: "workshop.estimate", recordId: "latest", fields: ["value"] };
    process.stdout.write(
      `${JSON.stringify({ id: "read", method: "records.read", token, params })}\n`,
    );
    const last = JSON.parse((await lines.next()).value);
    if (!last.ok && last.error.code !== "missing") throw Error("Estimate not read");
    const result = last.ok ? { millimetres: last.result.value.millimetres } : {};
    process.stdout.write(`${JSON.stringify({ type: "done", token, result })}\n`);
    break;
  }
  // A person waits for this one. It reads and writes only this plugin's records of that contact.
  if (input.operation === "workshop.estimate@1") {
    const resource = "workshop.estimate";
    const recordId = "latest";
    const { width, pieces } = input.values;
    const millimetres = width * 10 * pieces;
    const last = await ask("read", "records.read", {
      resource,
      recordId,
      fields: ["value", "version"],
    });
    if (!last.ok && last.error.code !== "missing") throw Error("Estimate not read");
    const value = { width, pieces, millimetres };
    // The host keeps this write and saves it before it answers the page.
    const saved = await ask(
      "write",
      "records.write",
      last.ok
        ? {
            resource,
            op: "update",
            recordId,
            expectedVersion: last.result.version,
            fields: { value },
          }
        : { resource, op: "create", fields: { record_key: recordId, label: "Estimate", value } },
    );
    if (!saved.ok) throw Error("Estimate not saved");
    const result = { millimetres, ...(last.ok && { previous: last.result.value.millimetres }) };
    process.stdout.write(JSON.stringify({ type: "done", token, result }) + "\n");
    break;
  }
  // The host checks this tree, freezes it and builds the page. Nothing here is HTML.
  if (input.operation === "workshop.plan@1") {
    const { lang, width, pieces } = input.values;
    const [title, intro, front, caption, piece, measure, total] =
      lang === "it"
        ? [
            "Schema dei pannelli",
            "Misure date dal cliente.",
            "Vista frontale",
            "Misure",
            "Pannello",
            "Larghezza",
            "Totale",
          ]
        : [
            "Panel plan",
            "Measurements given by the customer.",
            "Front view",
            "Measurements",
            "Panel",
            "Width",
            "Total",
          ];
    const boards = Array.from({ length: pieces }, (_, index) => index);
    const span = pieces * 44 - 4;
    const result = {
      lang,
      body: [
        [
          "article",
          ["h1", title],
          ["p", intro],
          ["h2", front],
          [
            "figure",
            [
              "svg",
              {
                viewBox: [-4, -4, span + 8, 108],
                "aria-label": `${front}: ${pieces} × ${width} cm`,
              },
              ...boards.map((n) => [
                "g",
                { transform: `translate(${n * 44} 0)` },
                ["shape", { name: "board" }],
                [
                  "text",
                  { class: "board-label", x: 20, y: 44, "text-anchor": "middle" },
                  String(n + 1),
                ],
              ]),
              ["path", { class: "measure", d: `M0 88H${span}M0 84V92M${span} 84V92` }],
            ],
            ["figcaption", `${total}: ${width * pieces} cm`],
          ],
          [
            "table",
            ["caption", caption],
            ["thead", ["tr", ["th", { scope: "col" }, piece], ["th", { scope: "col" }, measure]]],
            [
              "tbody",
              ...boards.map((n) => [
                "tr",
                ["th", { scope: "row" }, String(n + 1)],
                ["td", `${width} cm`],
              ]),
            ],
          ],
        ],
      ],
    };
    process.stdout.write(JSON.stringify({ type: "done", token, result }) + "\n");
    break;
  }
  // The owner imports the rates. This check gets the file and the last imported version, and names
  // only what the card declares: a field, a line of the file, a reason.
  if (input.operation === "workshop.check_rates@1") {
    const { file, current } = input.context;
    const lines = file.split("\n");
    const at = (field) => {
      const line = lines.findIndex((text) => text.includes(`"${field}"`)) + 1;
      return { field, ...(line && { line }) };
    };
    const { version: _, ...rates } = JSON.parse(file);
    const fields = ["oak", "ash", "hour"];
    const result = { new: [], changed: [], refused: [] };
    if (Object.keys(rates).some((name) => !fields.includes(name)))
      result.refused.push({ code: "unknown_field" });
    for (const field of fields) {
      const rate = rates[field];
      if (typeof rate !== "number" || rate <= 0)
        result.refused.push({ code: "not_a_rate", ...at(field) });
      else if (current?.[field] === undefined) result.new.push(at(field));
      else if (current[field] !== rate) result.changed.push(at(field));
    }
    process.stdout.write(JSON.stringify({ type: "done", token, result }) + "\n");
    break;
  }
  // Test packages opt in to these read-only actions on the same workshop.
  if (input.operation === "workshop.supplier@1" || input.operation === "workshop.order@1") {
    const { sheet, order } = input.context;
    const text = sheet ? sheet.payload.choices.layout.value : order.number;
    // A checked line carries its data beside its text. A line of the older flow does not.
    const shelves = order?.lines.flatMap(({ checked }) =>
      checked
        ? checked.parts.map(
            ({ part, values }) => checked.values.width + " " + part + " " + values.finish,
          )
        : [],
    );
    process.stdout.write(
      JSON.stringify({ type: "done", token, result: { pages: [[text, ...(shelves ?? [])]] } }) +
        "\n",
    );
    break;
  }
  // The rows of the production sheet: one group for the shelf and one for each side. Weft checks
  // that no side is missing, and prints the text of the line, the side and the notes of the shop.
  if (input.operation === "workshop.production@1") {
    const { lang, supplierId, lines: shelves } = input.context;
    // For a supplier: only the rows of `supplierRows`, and numbers with a label of `supplierNumbers`.
    if (supplierId) {
      const say = (it, en) => (lang === "it" ? it : en);
      const groups = shelves.flatMap(({ id, values, parts }) => [
        {
          line: id,
          part: null,
          rows: [
            values.model === "oak" ? say("Rovere", "Oak") : say("Pino", "Pine"),
            { label: say("Larghezza", "Width"), value: values.width, unit: "cm" },
          ],
        },
        ...parts.map(({ part, values: { finish } }) => ({
          line: id,
          part,
          rows: [
            finish === "oil"
              ? say("Finitura: olio", "Finish: oil")
              : say("Finitura: grezza", "Finish: raw"),
          ],
        })),
      ]);
      process.stdout.write(JSON.stringify({ type: "done", token, result: { groups } }) + "\n");
      break;
    }
    const words =
      lang === "it"
        ? { width: "Larghezza", board: "Asse", finish: "Finitura", raw: "Grezza", oil: "Olio" }
        : { width: "Width", board: "Board", finish: "Finish", raw: "Raw", oil: "Oil" };
    const coats = lang === "it" ? "due mani" : "two coats";
    const groups = shelves.flatMap(({ id, values: { width }, parts }) => [
      { line: id, part: null, rows: [{ label: words.width, value: width, unit: "cm" }] },
      ...parts.map(({ part, values: { finish } }) => ({
        line: id,
        part,
        rows: [
          { label: words.board, value: width / parts.length, unit: "cm" },
          { label: words.finish, value: words[finish], ...(finish === "oil" && { note: coats }) },
        ],
      })),
    ]);
    process.stdout.write(JSON.stringify({ type: "done", token, result: { groups } }) + "\n");
    break;
  }
  if (!["workshop.measure@1", "workshop.sign@1"].includes(input.operation))
    throw Error("Unknown operation");
  if (input.context?.phase === "propose") {
    // Propose a reference for the shown piece of step 2 from the width typed in step 1.
    const { width, layout } = input.values;
    const values =
      input.context.step === 1 && typeof width === "number"
        ? { [layout === "single" ? "piece" : "code"]: "W" + String(width) }
        : {};
    process.stdout.write(JSON.stringify({ type: "done", token, result: { values } }) + "\n");
    break;
  }
  if (input.context?.phase === "open") {
    const rows = input.context.line.extensions?.map((x) => [x.side, x.schema]) ?? [];
    process.stdout.write(
      JSON.stringify({ type: "done", token, result: { summary: [], rows } }) + "\n",
    );
    break;
  }
  const { width, finish } = input.values;
  const options = Array.isArray(finish) ? finish : [finish];
  const result = {
    summary: [["cm", String(width)]],
    rows: options.map((option) => [option, String(width * 10) + " mm"]),
  };
  process.stdout.write(JSON.stringify({ type: "done", token, result }) + "\n");
  break;
}
