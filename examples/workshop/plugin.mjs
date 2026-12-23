// SPDX-License-Identifier: AGPL-3.0-only
// Optional executable variant. The host supplies all authorized inputs in one frame.
import { createInterface } from "node:readline";

const reader = createInterface({ input: process.stdin });
for await (const line of reader) {
  const { token, input } = JSON.parse(line);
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
