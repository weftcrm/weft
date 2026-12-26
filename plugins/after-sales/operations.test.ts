// SPDX-License-Identifier: AGPL-3.0-only
import { checkManifestJson } from "@weft/plugin-manifest";
import { expect, it } from "vitest";
import manifest from "./release/manifest.json" with { type: "json" };
import { operations } from "./src/operations.ts";
import view from "./views/queue.json" with { type: "json" };

it("limits delivery and ticket transitions", () => {
  for (const kind of ["delivery", "ticket"] as const) {
    expect(operations(kind, "open")).toEqual(["correct", "assign", "cancel"]);
    expect(operations(kind, "scheduled")).toEqual([
      "correct",
      "assign",
      "schedule",
      "unschedule",
      kind === "delivery" ? "deliver" : "resolve",
      "cancel",
    ]);
    expect(operations(kind, "cancelled")).toEqual([]);
  }
  expect(operations("delivery", "delivered")).toEqual([]);
  expect(operations("ticket", "resolved")).toEqual(["reopen"]);
  expect(operations("ticket", "assigned")).toContain("resolve");
  expect(operations("delivery", "assigned")).not.toContain("deliver");
});
it("ships the bilingual queue without agent tools", () => {
  expect(checkManifestJson(JSON.stringify(manifest))).toMatchObject({ ok: true });
  expect(manifest.ui[0]?.content).toEqual(view);
  expect(manifest.actions).toEqual([]);
});
