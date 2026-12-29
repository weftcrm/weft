// SPDX-License-Identifier: AGPL-3.0-only
import { automationTrigger } from "@weft/core";
import type { Translate } from "../../../i18n/translate";

export function triggerLabel(value: string, t: Translate) {
  const trigger = automationTrigger(value);
  if (trigger === "daily") return t("automation.daily", { time: value.slice(0, 5) });
  return t(`automation.${trigger ?? "unknown"}`);
}
