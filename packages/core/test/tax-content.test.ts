// SPDX-License-Identifier: AGPL-3.0-only
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { admitContentValue, contentProblem } from "@weft/license-check";
import { expect, it } from "vitest";
import { admitPluginContentDir } from "../src/tax-content.ts";

const BAD = {
  schema: "tax.regime@1",
  purpose: "tax-regime",
  path: "regime.json",
  regime_id: "fy",
  mark: "none",
  currency: "EUR",
  rounding: "half_up",
  categories: [{ id: "ordinary", label: { en: "Ordinary", it: "Ordinaria" } }],
  rates: [{ category: "ordinary", rate_bps: 10001, valid_from: "2011-01-01", valid_to: null }],
  line_fields: [],
  document_fields: [],
  legal_notes: [{ en: "Fixture.", it: "Esempio." }],
};

it("content admission refuses the same bad document the licence gate refuses", async () => {
  const root = await mkdtemp(join(tmpdir(), "weft-tax-content-"));
  const content = join(root, "content");
  await mkdir(content);
  const file = join(content, "regime.json");
  await writeFile(file, JSON.stringify(BAD));
  const gate = admitContentValue(BAD, "regime.json");
  const walked = await admitPluginContentDir(content, true);
  expect(gate).toBeDefined();
  expect("problem" in walked).toBe(true);
  const code = join(content, "run.js");
  await writeFile(code, "export {}\n");
  expect(contentProblem(code, 0o100644, "run.js")).toBeDefined();
  const withCode = await admitPluginContentDir(content, true);
  expect("problem" in withCode).toBe(true);
});
