// SPDX-License-Identifier: AGPL-3.0-only
import type { Locale } from "../../i18n/locale";
import type { Translate } from "../../i18n/translate";
import { localNumber } from "./field-value";

/** A text as it was written. A browser hides the spaces at its ends, so they get a mark. */
export function ShownText({ t, text }: { t: Translate; text: string }) {
  if (text === "") return t("custom.value.empty");
  const start = text.length - text.trimStart().length;
  const end = Math.max(start, text.trimEnd().length);
  const spaces = (count: number) =>
    count > 0 && (
      <span role="img" aria-label={t("custom.value.spaces", { count })}>
        {"␣".repeat(count)}
      </span>
    );
  return (
    <bdi className="field-shown">
      {spaces(start)}
      {text.slice(start, end)}
      {spaces(text.length - end)}
    </bdi>
  );
}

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
  if (typeof value === "string") return <ShownText t={t} text={value} />;
  if (typeof value === "boolean") return t(value ? "custom.draft.yes" : "custom.draft.no");
  if (typeof value === "number") return localNumber(json, locale);
  return <code className="field-shown">{json}</code>;
}
