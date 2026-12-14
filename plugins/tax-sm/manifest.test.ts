// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from "node:fs";
import { admitContentValue, TAX_REGIME_SCHEMA } from "@weft/license-check";
import { checkManifest } from "@weft/plugin-manifest";
import { expect, it } from "vitest";
import manifest from "./release/manifest.json" with { type: "json" };

it("San Marino ships an unverified tax regime manifest", () => {
  expect(checkManifest(manifest)).toMatchObject({
    ok: true,
    manifest: {
      id: "com.weft.tax-sm",
      publisher: "weft",
      providesCapabilities: { "tax.regime": "1" },
      requiresCapabilities: {},
    },
  });
  const document = JSON.parse(
    readFileSync(new URL("./content/regime.json", import.meta.url), "utf8"),
  );
  expect(document.schema).toBe(TAX_REGIME_SCHEMA);
  expect(document.regime_id).toBe("sm");
  expect(document.mark).toBe("unverified");
  expect(document.legal_notes[0].en.startsWith("Unverified.")).toBe(true);
  expect(admitContentValue(document, "regime.json")).toBeUndefined();
});
