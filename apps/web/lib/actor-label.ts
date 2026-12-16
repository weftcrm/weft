// SPDX-License-Identifier: AGPL-3.0-only
import type { MessageKey, Translate } from "../i18n/translate";

export function actorLabel(
  t: Translate,
  { actorName, assistantLabel }: { actorName: string | null; assistantLabel?: string },
  hidden: MessageKey,
  label: "history.assistant" | "actor.assistant" = "actor.assistant",
): string {
  if (actorName === null) return t(hidden);
  return assistantLabel === undefined
    ? actorName
    : t(label, { person: actorName, app: assistantLabel });
}
