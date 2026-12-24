// SPDX-License-Identifier: AGPL-3.0-only
// Optional executable variant. The host supplies all authorized inputs in one frame.
import { createInterface } from "node:readline";

const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
for await (const line of lines) {
  const { token, input } = JSON.parse(line);
  // A person waits for this one. It reads and writes only this plugin's records of that contact.
  if (input.operation === "workshop.estimate@1") {
    const ask = async (id, method, params) => {
      process.stdout.write(JSON.stringify({ id, method, token, params }) + "\n");
      return JSON.parse((await lines.next()).value);
    };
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
    process.stdout.write(
      JSON.stringify({ type: "done", token, result: { pages: [[text]] } }) + "\n",
    );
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
