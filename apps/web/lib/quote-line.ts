// SPDX-License-Identifier: AGPL-3.0-only
import { QuoteLineRefusedError } from "@weft/core";

/** One notice for each thing a person can do about a refused line. */
const NOTICES: Readonly<Record<string, string>> = {
  open: "line_open",
  incomplete: "line_open",
  withdrawn: "line_withdrawn",
  price_withdrawn: "line_price_withdrawn",
  article: "line_article",
  proposal: "line_proposal",
  plugin_off: "line_plugin_off",
  plugin_damaged: "line_plugin_damaged",
  plugin_changed: "line_plugin_changed",
};

/** The notice of a refused line and its position, as the quote page reads them. */
export function lineNotice(error: unknown): string | undefined {
  if (!(error instanceof QuoteLineRefusedError)) return undefined;
  return `${NOTICES[error.problem] ?? "line_refused"}&line=${error.line ?? ""}`;
}
