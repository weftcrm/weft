// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it, vi } from "vitest";
import { readSettingsFile } from "../app/vendite/print/form";

vi.mock("../app/vendite/print/actions", () => ({ changePrintSettingsAction: vi.fn() }));

it("opens both old print settings and a complete bilingual draft without losing the blocking rule", () => {
  const old = { companyDetails: "Unit 1", terms: "Delivery" };
  const settings = {
    ...old,
    termsVersion: "1",
    privacy: "Example",
    privacyVersion: "2",
    requireTexts: true,
    english: { terms: "Sale", privacy: "Line 1\nLine 2", termsVersion: "A", privacyVersion: "B" },
  };
  for (const draft of [old, settings])
    expect(readSettingsFile(JSON.stringify(draft))).toEqual(draft);
  for (const extra of [
    { english: {} },
    { privacy: 1 },
    { requireTexts: "yes" },
    { privacyVersion: "First\nLast" },
    { unexpected: true },
  ]) {
    expect(() => readSettingsFile(JSON.stringify({ ...settings, ...extra }))).toThrow();
  }
});
