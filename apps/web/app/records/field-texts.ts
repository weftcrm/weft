// SPDX-License-Identifier: AGPL-3.0-only
import en from "../../i18n/messages/en.json";
import type { MessageKey, Translate } from "../../i18n/translate";
import type { FieldTexts } from "./field-editor";

/** The words of the field editor. A page can say some of them in its own way. */
export function fieldTexts(
  t: Translate,
  own: Partial<Record<keyof FieldTexts, string>> = {},
): FieldTexts {
  const texts = Object.fromEntries(
    (Object.keys(en) as MessageKey[])
      .filter((key) => key.startsWith("custom.") && !key.startsWith("custom.index."))
      .map((key) => [key, t(key)]),
  ) as FieldTexts;
  return { ...texts, ...own };
}
