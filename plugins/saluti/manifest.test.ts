// SPDX-License-Identifier: AGPL-3.0-only
import { checkManifest } from "@weft/plugin-manifest";
import { expect, it } from "vitest";
import manifest from "./release/manifest.json" with { type: "json" };

it("Saluti ships a valid declarative manifest", () => {
  expect(checkManifest(manifest)).toMatchObject({
    ok: true,
    manifest: {
      id: "com.example.saluti",
      publisher: "example",
      version: "1.2.0",
      data: {
        grants: [
          { resource: "core.contact", op: "read", fields: ["name", "contact_id"] },
          {
            resource: "saluti.greeting",
            op: "read",
            fields: ["record_key", "label", "value", "version"],
          },
          {
            resource: "saluti.greeting",
            op: "create",
            fields: ["record_key", "label", "value"],
          },
          {
            resource: "saluti.greeting",
            op: "update",
            fields: ["label", "value"],
          },
        ],
        search: ["saluti.greeting"],
      },
    },
  });
});
