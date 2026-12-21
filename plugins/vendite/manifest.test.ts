// SPDX-License-Identifier: AGPL-3.0-only
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { checkManifestJson } from "@weft/plugin-manifest";
import { expect, it } from "vitest";

const manifest = readFileSync(new URL("./release/manifest.json", import.meta.url), "utf8");
const bundle = readFileSync(new URL("./release/plugin.mjs", import.meta.url), "utf8");
const plugin = new URL("./release/plugin.mjs", import.meta.url);

function run(operation: string): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [plugin.pathname], { stdio: ["pipe", "pipe", "pipe"] });
    const lines: unknown[] = [];
    const reader = createInterface({ input: child.stdout });
    reader.on("line", (line) => {
      lines.push(JSON.parse(line) as unknown);
    });
    child.on("error", reject);
    child.on("exit", (exit) => {
      if (exit !== 0) reject(new Error(`plugin exited ${exit}`));
      else resolve(lines);
    });
    child.stdin.write(
      `${JSON.stringify({ type: "start", token: "a".repeat(64), input: { operation } })}\n`,
    );
    child.stdin.end();
  });
}

it("Vendite ships a valid code manifest", () => {
  const checked = checkManifestJson(manifest);
  expect(checked.ok).toBe(true);
  if (!checked.ok) return;
  expect(checked.manifest.id).toBe("com.weft.vendite");
  expect(checked.manifest.requiresCapabilities).toEqual({ "tax.regime": "^1" });
  expect(checked.manifest.providesCapabilities).toEqual({
    "sales.products": "1",
    "sales.deals": "1",
    "sales.quotes": "1",
    "sales.orders": "1",
  });
  expect(checked.manifest.data.adds.recordTypes).toEqual([
    "vendite.settings",
    "vendite.quote",
    "vendite.quote_line",
  ]);
  expect(checked.manifest.data.adds.lineKinds).toEqual([
    {
      key: "vendite.product",
      schema: "./views/menu.json",
      printable: true,
      capability: "sales.quotes",
      version: "1",
      itemRef: "price",
    },
    {
      key: "vendite.note",
      schema: "./views/menu.json",
      printable: false,
      capability: "sales.quotes",
      version: "1",
      itemRef: "text",
    },
  ]);
  expect(checked.manifest.ui.map((entry) => entry.slot)).toEqual(["app.menu"]);
  for (const action of [
    "sales.products.list@1",
    "sales.deals.list@1",
    "sales.quotes.list@1",
    "sales.orders.list@1",
  ]) {
    expect(bundle).toContain(action);
  }
});

it("Vendite denies an action of 120 bytes and one past that limit", async () => {
  const atLimit = "a".repeat(120);
  const pastLimit = "a".repeat(121);
  expect(Buffer.byteLength(atLimit)).toBe(120);
  expect(Buffer.byteLength(pastLimit)).toBe(121);
  const atLines = await run(atLimit);
  const pastLines = await run(pastLimit);
  expect(atLines).toEqual([{ token: "a".repeat(64), type: "done" }]);
  expect(pastLines).toEqual([{ token: "a".repeat(64), type: "done" }]);
  expect(atLines.some((line) => JSON.stringify(line).includes("actions.call"))).toBe(false);
  expect(pastLines.some((line) => JSON.stringify(line).includes("actions.call"))).toBe(false);
});

it("declares four read-only MCP tools with bounded schemas and summarizes their read sets", () => {
  const checked = checkManifestJson(manifest);
  if (!checked.ok) throw new Error(checked.errors.join("\n"));
  expect(checked.manifest.actions.filter((action) => action.mcp).map(({ id }) => id)).toEqual([
    "sales.products.list",
    "sales.deals.list",
    "sales.quotes.list",
    "sales.orders.list",
  ]);
  expect(checked.summary.en).toContain(
    'Offers assistants the read-only tool "sales.quotes.list@1"',
  );
  expect(checked.summary.it).toContain('lo strumento di sola lettura "sales.orders.list@1"');
  const collision = JSON.parse(manifest);
  collision.actions[0].id = "sales.quotes_list";
  expect(checkManifestJson(JSON.stringify(collision)).ok).toBe(false);
  const open = JSON.parse(manifest);
  open.actions[0].mcp.outputSchema.properties.references.items.additionalProperties = true;
  expect(checkManifestJson(JSON.stringify(open)).ok).toBe(false);
  for (const invalid of [
    (action: Record<string, unknown>, _input: Record<string, unknown>) => {
      action.risk = "internal_write";
    },
    (_action: Record<string, unknown>, input: Record<string, unknown>) => {
      input.scope = true;
    },
    (_action: Record<string, unknown>, input: Record<string, unknown>) => {
      input.maximum = 2147483648;
    },
  ]) {
    const card = JSON.parse(manifest);
    invalid(card.actions[2], card.actions[2].mcp.inputSchema.properties.limit);
    expect(checkManifestJson(JSON.stringify(card)).ok).toBe(false);
  }
});
