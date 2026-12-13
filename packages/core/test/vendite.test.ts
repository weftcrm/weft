// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from "vitest";
import { VENDITE_ACTIONS, venditeMenuVisible, venditeOutcome } from "../src/vendite.ts";

const AT_LIMIT = "a".repeat(120);
const PAST_LIMIT = "a".repeat(121);

it("treats a sales action as not ready and refuses 120 bytes and one past that", () => {
  for (const action of VENDITE_ACTIONS) expect(venditeOutcome(action)).toBe("vendite_not_ready");
  expect(AT_LIMIT).toHaveLength(120);
  expect(Buffer.byteLength(PAST_LIMIT)).toBe(121);
  expect(venditeOutcome(AT_LIMIT)).toBe("invalid");
  expect(venditeOutcome(PAST_LIMIT)).toBe("invalid");
  expect(venditeOutcome(1)).toBe("invalid");
  expect(venditeOutcome("")).toBe("invalid");
});

it("shows the Sales menu only when the plugin is enabled and the barrier is ready", () => {
  expect(venditeMenuVisible("enabled", "barrier_ready")).toBe(true);
  expect(venditeMenuVisible("enabled", "barrier_report_missing")).toBe(false);
  expect(venditeMenuVisible("disabled", "barrier_ready")).toBe(false);
  expect(venditeMenuVisible("paused", "barrier_ready")).toBe(false);
});
