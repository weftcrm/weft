// SPDX-License-Identifier: AGPL-3.0-only
import type { AutomationComposer, AutomationDraft } from "@weft/core";

type Rule = Pick<
  NonNullable<AutomationComposer["rule"]>,
  "paused" | "mine" | "blocked" | "hold" | "service"
>;

// No mutation on trial. Editing and activating always take separate commands.
export function commands(rule: Rule | null, dirty: boolean, tested: boolean, stale: boolean) {
  if (stale) return [];
  if (!rule) return ["try", "create"] as const;
  if (!tested) return ["try"] as const;
  if (dirty) return ["try", "edit"] as const;
  if (rule.mine && rule.paused && !rule.service && !rule.hold && !rule.blocked)
    return ["try", "activate"] as const;
  return ["try"] as const;
}

export function start(view: AutomationComposer): AutomationDraft {
  if (view.initial) return view.initial;
  const task = view.effects.find((e) => e.kind === "task");
  return {
    name: "",
    stream: view.stream,
    contactId: view.contactId ?? "",
    source: view.source ?? "",
    effect: task?.id ?? view.effects[0]?.id ?? "",
    recipient: "",
    label: "",
    fieldId: "",
    time: "",
    text: "",
  };
}
