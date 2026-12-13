// SPDX-License-Identifier: AGPL-3.0-only
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { expect, it } from "vitest";

const plugin = new URL("./release/plugin.mjs", import.meta.url);

function run(operation: unknown): Promise<{ lines: unknown[]; exit: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [plugin.pathname], { stdio: ["pipe", "pipe", "pipe"] });
    const lines: unknown[] = [];
    const reader = createInterface({ input: child.stdout });
    reader.on("line", (line) => {
      const message = JSON.parse(line) as { method?: string; id?: string };
      lines.push(message);
      if (message.method === "actions.call") {
        child.stdin.write(
          `${JSON.stringify({
            id: message.id,
            ok: false,
            error: { code: "vendite_not_ready", message: "Sales is not ready." },
          })}\n`,
        );
      }
    });
    child.on("error", reject);
    child.on("exit", (exit) => resolve({ lines, exit }));
    child.stdin.write(
      `${JSON.stringify({ type: "start", token: "a".repeat(64), input: { operation } })}\n`,
    );
    child.stdin.end();
  });
}

it("Vendite plugin.mjs denies the four sales actions and an unknown action", async () => {
  for (const operation of [
    "sales.products.list@1",
    "sales.deals.list@1",
    "sales.quotes.list@1",
    "sales.orders.list@1",
  ]) {
    const result = await run(operation);
    expect(result.exit).toBe(0);
    expect(result.lines[0]).toMatchObject({ method: "actions.call", params: { ref: operation } });
    expect(result.lines.at(-1)).toEqual({ token: "a".repeat(64), type: "done" });
  }
  const unknown = await run("a".repeat(120));
  expect(unknown.exit).toBe(0);
  expect(unknown.lines).toEqual([{ token: "a".repeat(64), type: "done" }]);
  const past = await run("a".repeat(121));
  expect(past.exit).toBe(0);
  expect(past.lines).toEqual([{ token: "a".repeat(64), type: "done" }]);
  const number = await run(1);
  expect(number.exit).toBe(0);
  expect(number.lines).toEqual([{ token: "a".repeat(64), type: "done" }]);
});
