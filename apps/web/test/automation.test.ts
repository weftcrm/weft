// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from "vitest";
import { triggerLabel } from "../app/settings/automation/trigger-label";
import { translator } from "../i18n/translate";

it("describes events and intervals without treating them as UTC times", () => {
  const t = translator("en");
  expect(triggerLabel("core.contact.activity_completed@1", t)).toBe(t("automation.activity"));
  expect(triggerLabel("core.contact.status_changed@1", t)).toBe(t("automation.status"));
  expect(triggerLabel("every5m", t)).toBe(t("automation.interval"));
  expect(triggerLabel("09:45Z", t)).toBe("Daily at 09:45 UTC");
  expect(triggerLabel("09:45", t)).toBe(t("automation.unknown"));
});
