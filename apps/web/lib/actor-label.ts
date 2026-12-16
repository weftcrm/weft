// SPDX-License-Identifier: AGPL-3.0-only
import type { MessageKey, Translate } from "../i18n/translate";

export function actorLabel(
  t: Translate,
  {
    actorName,
    assistantLabel,
    assistantKind,
  }: { actorName: string | null; assistantLabel?: string; assistantKind?: "access" | "key" },
  hidden: MessageKey,
): string {
  if (actorName === null) return t(hidden);
  return assistantLabel === undefined
    ? actorName
    : t(assistantKind === "key" ? "actor.personalKey" : "actor.assistant", {
        person: actorName,
        app: assistantLabel,
      });
}
