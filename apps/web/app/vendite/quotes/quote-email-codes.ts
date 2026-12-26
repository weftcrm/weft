// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Shared mapping from database quote-email failure reasons to quote notice
 * codes (`quotes.notice.<code>`), used by both the server action redirect and
 * the persisted send rows on the quote page so they can never diverge.
 */
export const QUOTE_EMAIL_FAILURE_CODES = {
  already_sent: "email_already_sent",
  no_mailbox: "email_no_mailbox",
  cancelled: "email_cancelled",
  superseded: "email_superseded",
  erased: "email_erased",
  recipient: "email_recipient",
  refused: "email_refused",
  handed_over: "email_handed_over",
  bounced: "email_bounced",
  denied: "denied",
  sales_off: "sales_off",
  mail_off: "email_mail_off",
} as const;

export type QuoteEmailFailureCode =
  (typeof QUOTE_EMAIL_FAILURE_CODES)[keyof typeof QUOTE_EMAIL_FAILURE_CODES];
