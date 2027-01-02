// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { historyActionLabel } from "../app/history/labels";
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

it.each([
  [
    "en",
    "When a record is created or changed at the selected site and version",
    "Rule paused to prevent an automation loop",
    "Record notification sent",
  ],
  [
    "it",
    "Quando una scheda viene creata o modificata nella sede e nella versione scelte",
    "Regola sospesa per evitare una ripetizione automatica",
    "Notifica interna sulla scheda inviata",
  ],
] as const)("labels the record trigger, cycle and history in %s", (lang, label, cycle, fact) => {
  const t = translator(lang);
  expect(triggerLabel("core.record.saved@1", t)).toBe(label);
  expect(t("automation.result.cycle")).toBe(cycle);
  expect(historyActionLabel(t, "core.record.notified")).toBe(fact);
});

it("distinguishes a reply from consent withdrawal in the sequence handover guide", () => {
  const guide = readFileSync(
    new URL("../../../docs/site/content/docs/crm/conversations.mdx", import.meta.url),
    "utf8",
  );
  const section = guide
    .split("## Sequence responsibility")[1]
    ?.split("## ")[0]
    ?.replace(/\s+/g, " ");
  expect(section).toContain("Any inbound reply, including STOP");
  expect(section).toContain("Ordinary sequences do not check consent");
  expect(section).toContain("Cancel the enrollment");
  expect(section).not.toContain("loss of consent");
});
