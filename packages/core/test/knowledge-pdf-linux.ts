// SPDX-License-Identifier: AGPL-3.0-only
// Executed inside the installed Linux image, with no network or credentials.
import assert from "node:assert/strict";
import { knowledgePdf } from "../src/knowledge/pdf.ts";
import { samplePdf } from "./knowledge-pdf-fixture.ts";

assert.equal(knowledgePdf.available(), true);
const pdf = (bytes: Buffer, name = "guide.pdf", type = "application/pdf") =>
  new File([new Uint8Array(bytes)], name, { type });
const valid = samplePdf();
assert.equal(await knowledgePdf.extract(pdf(valid)), "Vasi sul ripiano rosso.");
await assert.rejects(knowledgePdf.extract(pdf(valid, "guide.png")));
await assert.rejects(knowledgePdf.extract(pdf(valid, "guide.pdf", "image/png")));
for (const mode of ["large", "overflow", "image", "recursive"] as const) {
  await assert.rejects(knowledgePdf.extract(pdf(samplePdf(mode))), mode);
}
const compressed = pdf(samplePdf("compressed"));
const start = performance.now();
assert.equal(await knowledgePdf.extract(compressed), "Vasi sul ripiano rosso.");
assert.ok(performance.now() - start < 5000);
