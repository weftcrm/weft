// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from "node:fs";
import { admitContentValue, TAX_REGIME_SCHEMA } from "@weft/license-check";
import { checkManifest } from "@weft/plugin-manifest";
import { expect, it } from "vitest";
import manifest from "./release/manifest.json" with { type: "json" };

it("the included regime requires a check and has no rates", () => {
  expect(checkManifest(manifest)).toMatchObject({
    ok: true,
    manifest: {
      id: "com.weft.tax-included",
      publisher: "weft",
      providesCapabilities: { "tax.regime": "1" },
      requiresCapabilities: {},
    },
  });
  const document = JSON.parse(
    readFileSync(new URL("./content/regime.json", import.meta.url), "utf8"),
  );
  expect(document.schema).toBe(TAX_REGIME_SCHEMA);
  expect(document.regime_id).toBe("included");
  expect(document.mark).toBe("unverified");
  expect(document.mode).toBe("included_only");
  expect(document.rates).toEqual([]);
  expect(document.categories).toEqual([]);
  expect(admitContentValue(document, "regime.json")).toBeUndefined();
});
