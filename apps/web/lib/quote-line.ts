// SPDX-License-Identifier: AGPL-3.0-only
import { QuoteLineRefusedError } from "@weft/core";
import type { Translate } from "../i18n/translate";

/** One notice for each thing a person can do about a refused line. */
const NOTICES = {
  tax_included: "line_tax_included",
  tax_mode: "line_tax_mode",
  open: "line_open",
  incomplete: "line_open",
  withdrawn: "line_withdrawn",
  size_required: "line_size_required",
  size_outside: "line_size_outside",
  standard_missing: "line_standard_missing",
  surcharge_missing: "line_surcharge_missing",
  price_overflow: "line_price_overflow",
  price_missing: "line_price_missing",
  price_withdrawn: "line_price_withdrawn",
  summary_changed: "line_summary_changed",
  article: "line_article",
  proposal: "line_proposal",
  plugin_off: "line_plugin_off",
  plugin_damaged: "line_plugin_damaged",
  plugin_changed: "line_plugin_changed",
  altered: "line_altered",
  list_price: "line_list_price",
  production: "line_production",
  order_changed: "line_order_changed",
  quote_changed: "line_quote_changed",
  confirmation_date: "line_confirmation_date",
  // What a discount or a rounding cannot do. They name no line.
  discount_over: "discount_over",
  discount_whole: "discount_whole",
  line_discount_over: "discount_line_over",
  discount_mixed: "discount_mixed",
  discount_rule: "discount_rule",
  rounding_over: "discount_rounding",
  total_zero: "discount_zero",
} as const;
const noticeOf = (problem: string) =>
  Object.hasOwn(NOTICES, problem) ? NOTICES[problem as keyof typeof NOTICES] : "line_refused";

/** The notice of a refused line and its position, as the quote page reads them. */
export function lineNotice(error: unknown): string | undefined {
  if (!(error instanceof QuoteLineRefusedError)) return undefined;
  return `${noticeOf(error.problem)}&line=${error.line ?? ""}`;
}

/** What a person can do about line number `line` of a proposal. */
export const lineSentence = (t: Translate, problem: string, line: number): string =>
  t(`quotes.notice.${noticeOf(problem)}`, { line: String(line) });
