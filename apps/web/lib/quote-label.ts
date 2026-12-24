// SPDX-License-Identifier: AGPL-3.0-only
import type { Quote } from "@weft/core";
import type { Translate } from "../i18n/translate";

/** "PRV-2027/0001", then "· rev. 2" from the second revision on. */
export function quoteLabel(t: Translate, quote: Pick<Quote, "number" | "revision">): string {
  if (quote.number === null) return "";
  return quote.revision > 1
    ? `${quote.number} · ${t("quotes.revision.short", { n: String(quote.revision) })}`
    : quote.number;
}
