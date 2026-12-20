// SPDX-License-Identifier: AGPL-3.0-only
import type { MessageKey, Translate } from "../i18n/translate";

export function actorLabel(
  t: Translate,
  {
    actorName,
    assistantLabel,
    assistantKind,
    imported,
    importSource,
  }: {
    actorName: string | null;
    assistantLabel?: string;
    assistantKind?: "access" | "key";
    imported?: boolean;
    importSource?: string;
  },
  hidden: MessageKey,
): string {
  if (imported) {
    return importSource ? t("actor.importerSource", { source: importSource }) : t("actor.importer");
  }
  if (actorName === null) return t(hidden);
  return assistantLabel === undefined
    ? actorName
    : t(assistantKind === "key" ? "actor.personalKey" : "actor.assistant", {
        person: actorName,
        app: assistantLabel,
      });
}
