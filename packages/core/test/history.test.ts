// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from "vitest";
import { HistoryInputError, historyKind, securityReason } from "../src/index.ts";

it("normalizes the security reason and counts the browser's UTF-16 limit", () => {
  expect(securityReason("  Verifica\t della scheda\u009f  ")).toBe("Verifica della scheda");
  expect(securityReason("😀".repeat(150)).length).toBe(300);
  expect(() => securityReason("😀".repeat(151))).toThrow(new HistoryInputError("reason"));
  expect(() => securityReason(" \r\n\u00a0\ufeff")).toThrow(new HistoryInputError("reason"));
  expect(historyKind("contact_status")).toBe("contact_status");
  expect(historyKind("company")).toBeNull();
});
