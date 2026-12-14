// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, expect, it } from "vitest";
import { AGPL, Fixture } from "./fixture.ts";

const ACTION = { id: "example.tax.preview", version: 1, risk: "read", effects: [] };

function taxManifest(actions: unknown[]) {
  return {
    format: 2,
    id: "com.example.tax-fy",
    version: "0.1.0",
    publisher: "example",
    providesCapabilities: { "tax.regime": "1" },
    actions,
  };
}

let fixture: Fixture | undefined;

afterEach(() => {
  fixture?.dispose();
  fixture = undefined;
});

it("a tax pack that declares executable code fails the licence gate", async () => {
  fixture = new Fixture();
  fixture.json("plugins/tax-fy/release/manifest.json", taxManifest([ACTION]));
  await fixture.expectError("a tax regime pack must not declare executable code");
  fixture.dispose();
  fixture = new Fixture();
  fixture.json("plugins/tax-fy/release/manifest.json", taxManifest([]));
  fixture.write("plugins/tax-fy/release/plugin.mjs", `${AGPL}export {}\n`);
  await fixture.expectError("a tax regime pack must not ship executable code");
});

it("a pack that does not provide a tax regime may declare actions and ship code", async () => {
  fixture = new Fixture();
  fixture.json("plugins/notes/release/manifest.json", {
    ...taxManifest([ACTION]),
    id: "com.example.notes",
    providesCapabilities: {},
  });
  fixture.write("plugins/notes/release/plugin.mjs", `${AGPL}export {}\n`);
  const errors = await fixture.errors();
  expect(errors.some((error) => error.includes("executable code"))).toBe(false);
  expect(errors.some((error) => error.includes("must not declare executable code"))).toBe(false);
});
