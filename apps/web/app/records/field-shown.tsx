// SPDX-License-Identifier: AGPL-3.0-only
import type { Locale } from "../../i18n/locale";
import type { Translate } from "../../i18n/translate";
import { localNumber } from "./field-value";

/** A saved value in the words of the page. A missing value, 0, no and an empty text differ. */
export function FieldValue({
  t,
  locale,
  json,
}: {
  t: Translate;
  locale: Locale;
  json: string | null;
}) {
  if (json === null) return t("contacts.value.none");
  const value: unknown = JSON.parse(json);
  if (value === "") return t("custom.value.empty");
  if (typeof value === "string") return <bdi>{value}</bdi>;
  if (typeof value === "boolean") return t(value ? "custom.draft.yes" : "custom.draft.no");
  if (typeof value === "number") return localNumber(json, locale);
  return <code>{json}</code>;
}
