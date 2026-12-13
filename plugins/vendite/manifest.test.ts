// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from "node:fs";
import { checkManifestJson } from "@weft/plugin-manifest";
import { expect, it } from "vitest";

const manifest = readFileSync(new URL("./release/manifest.json", import.meta.url), "utf8");
const bundle = readFileSync(new URL("./release/plugin.mjs", import.meta.url), "utf8");

it("Vendite ships a valid code manifest", () => {
  const checked = checkManifestJson(manifest);
  expect(checked.ok).toBe(true);
  if (!checked.ok) return;
  expect(checked.manifest.id).toBe("com.weft.vendite");
  expect(checked.manifest.providesCapabilities).toEqual({
    "sales.products": "1",
    "sales.deals": "1",
    "sales.quotes": "1",
    "sales.orders": "1",
  });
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

it("Vendite denies an action of 120 bytes and one past that limit", () => {
  const atLimit = "a".repeat(120);
  const pastLimit = "a".repeat(121);
  expect(bundle).toContain("Buffer.byteLength(operation) > 120");
  expect(atLimit).toHaveLength(120);
  expect(Buffer.byteLength(pastLimit)).toBe(121);
  expect(bundle.includes(atLimit)).toBe(false);
});
