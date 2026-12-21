// SPDX-License-Identifier: AGPL-3.0-only
import { checkManifestJson } from "@weft/plugin-manifest";
import { expect, it } from "vitest";
import manifest from "./release/manifest.json" with { type: "json" };
import { callsToday } from "./src/rules.ts";
import view from "./views/today.json" with { type: "json" };

it("orders one reason per contact by agenda day and instant", () => {
  const row = (id: string, day: string | null) => ({
    id,
    day,
    scheduled: day,
    name: id,
    today: "2026-03-10",
  });
  const rows = [
    row("f", "2026-03-11"),
    row("z", null),
    row("d", "2026-03-10"),
    row("b", "2026-03-08"),
    row("a", "2026-03-08"),
    row("c", "2026-03-07"),
  ];
  const result = callsToday(rows);
  expect(result.map((r) => [r.id, r.reason])).toEqual([
    ["c", "overdue"],
    ["a", "overdue"],
    ["b", "overdue"],
    ["d", "today"],
    ["z", "callback"],
  ]);
  expect(callsToday(rows.reverse())).toEqual(result);
});
it("ships the bilingual menu without tools or a duplicate plugin schedule", () => {
  expect(checkManifestJson(JSON.stringify(manifest))).toMatchObject({ ok: true });
  expect(manifest.ui[0]?.content).toEqual(view);
  expect(manifest.actions).toEqual([]);
  expect(manifest).not.toHaveProperty("jobs");
});
