// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained. The container imports this file after it consumes the
// leading handshake byte. A direct `node` start reads the same frames.
import { stdin, stdout } from "node:process";

const ACTIONS = new Set([
  "sales.products.list@1",
  "sales.deals.list@1",
  "sales.quotes.list@1",
  "sales.orders.list@1",
]);
const MAX_LINE = 64 * 1024;

function deny(operation) {
  if (typeof operation !== "string") return "invalid";
  if (Buffer.byteLength(operation) > 120) return "invalid";
  return ACTIONS.has(operation) ? "vendite_not_ready" : "invalid";
}

function readLine() {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    function finish(value) {
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      resolve(value);
    }
    function onEnd() {
      finish(size === 0 ? null : Buffer.concat(chunks, size).toString("utf8"));
    }
    function onData(buf) {
      const newline = buf.indexOf(10);
      const take = newline === -1 ? buf : buf.subarray(0, newline);
      if (size + take.length > MAX_LINE) {
        finish(null);
        return;
      }
      if (take.length > 0) {
        chunks.push(Buffer.from(take));
        size += take.length;
      }
      if (newline === -1) return;
      const rest = buf.subarray(newline + 1);
      if (rest.length > 0) stdin.unshift(rest);
      finish(Buffer.concat(chunks, size).toString("utf8"));
    }
    stdin.on("data", onData);
    stdin.on("end", onEnd);
    stdin.resume();
  });
}

function write(value) {
  stdout.write(`${JSON.stringify(value)}\n`);
}

const line = await readLine();
if (line !== null) {
  let start;
  try {
    start = JSON.parse(line);
  } catch {
    start = null;
  }
  const token = start && typeof start.token === "string" ? start.token : "";
  if (start && start.type === "start" && token.length > 0 && token.length <= 200) {
    const operation = start.input?.operation;
    const code = deny(operation);
    if (
      start.result === true &&
      (operation === "sales.quotes.list@1" || operation === "sales.orders.list@1")
    ) {
      write({ id: "vendite-1", token, method: "records.list", params: {} });
      const reply = JSON.parse((await readLine()) ?? "null");
      if (reply?.id === "vendite-1" && reply.ok === true && Array.isArray(reply.result)) {
        write({ token, type: "done", result: { references: reply.result.map(({ id }) => id) } });
      }
    } else if (code === "vendite_not_ready") {
      const request = {
        id: "vendite-1",
        token,
        method: "actions.call",
        params: { ref: operation, input: {} },
      };
      write(request);
      await readLine();
    }
    if (start.result !== true) write({ token, type: "done" });
  }
}
stdin.pause();
