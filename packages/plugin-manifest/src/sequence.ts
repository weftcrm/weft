// SPDX-License-Identifier: MIT
import { isPluginId } from "./names.ts";

export const ANCHOR_KINDS = ["call", "meeting", "task", "delivery", "ticket"] as const;
export interface SequenceTriggerFilter {
  readonly kind?: (typeof ANCHOR_KINDS)[number];
  readonly plugin?: string;
  readonly type?: string;
  readonly line?: string;
  readonly outcome?: string;
}
export interface TemporalTrigger {
  readonly triggerKind: "before_appointment" | "after_activity";
  readonly triggerFilter?: SequenceTriggerFilter;
}

export function isSequenceTriggerFilter(
  trigger: string,
  value: unknown,
): value is SequenceTriggerFilter {
  if (
    (trigger !== "before_appointment" && trigger !== "after_activity") ||
    !value ||
    typeof value !== "object" ||
    Array.isArray(value)
  )
    return false;
  const entries = Object.entries(value);
  return (
    entries.length > 0 &&
    entries.every(([key, field]) => {
      if (typeof field !== "string") return false;
      switch (key) {
        case "kind":
          return (
            ANCHOR_KINDS.some((k) => k === field) &&
            !(trigger === "before_appointment" && field === "task")
          );
        case "plugin":
          return isPluginId(field);
        case "type":
        case "line":
          return Object.hasOwn(value, "plugin") && /^[a-z][a-z0-9_.-]{0,63}$/.test(field);
        case "outcome":
          return trigger === "after_activity" && /^[a-z][a-z0-9_.-]{0,63}$/.test(field);
        default:
          return false;
      }
    })
  );
}
