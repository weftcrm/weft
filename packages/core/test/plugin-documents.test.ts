// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from "node:fs";
import { checkStoredManifest } from "@weft/plugin-manifest";
import { MAX_RPC_BYTES } from "@weft/plugin-sdk";
import { expect, it } from "vitest";
import { documentBudget, documentPages } from "../src/plugin-documents.ts";

it("requires declared, effect-free document actions and a supplier allowlist", () => {
  const sample = JSON.parse(
    readFileSync(new URL("../../../examples/workshop/manifest.json", import.meta.url), "utf8"),
  );
  const documents = {
    supplierDocument: "workshop.measure@1",
    purchaseFields: ["finish"],
    supplierRows: ["Oak"],
  };
  expect(checkStoredManifest({ ...sample, documents }).ok).toBe(true);
  for (const change of [
    { supplierRows: [] },
    { purchaseFields: [] },
    { supplierDocument: "workshop.sign@1" },
    { orderDocument: "workshop.unknown@1" },
  ]) {
    expect(checkStoredManifest({ ...sample, documents: { ...documents, ...change } }).ok).toBe(
      false,
    );
  }
});
it("refuses malformed pages, markup, links, controls, non-policy text and excess UTF-8 bytes", () => {
  const rows = new Set(["Oak"]);
  expect(documentPages({ pages: [["Oak"]] }, rows)).toEqual([["Oak"]]);
  expect(() => documentPages({ pages: [[3]] })).toThrow("invalid document");
  for (const value of [
    null,
    false,
    {},
    [],
    { pages: [] },
    { pages: [[]] },
    { pages: [["Oak"]], file: "x" },
    { pages: ["Oak"] },
    { pages: [["a\u2028b"]] },
    { pages: [["a\u2029b"]] },
    { pages: [[3]] },
    { pages: [[null]] },
    { pages: [[" "]] },
    { pages: [["<b>Oak</b>"]] },
    { pages: [["https://example.test"]] },
    { pages: [["Oak\u0000"]] },
    { pages: [["Oak\u202e"]] },
    { pages: [["x".repeat(2001)]] },
    { pages: [Array(81).fill("a")] },
    { pages: Array(33).fill(["a"]) },
  ]) {
    expect(() => documentPages(value)).toThrow();
  }
  expect(() => documentPages({ pages: [["protected"]] }, rows)).toThrow();
  expect(() => documentBudget("é".repeat(MAX_RPC_BYTES / 2))).toThrow("document limit");
  expect(() => documentBudget("x".repeat(MAX_RPC_BYTES - 2050))).not.toThrow();
  expect(() => documentBudget("x".repeat(MAX_RPC_BYTES - 2049))).toThrow("document limit");
});
