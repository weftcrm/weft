// SPDX-License-Identifier: AGPL-3.0-only
// The box of a proposal: what a plugin screen proposes, in the words of the signed card and with
// the summary that a save would write. The address of its page carries only fields of that card.
import {
  ActionDeniedError,
  type CheckedLineInput,
  type LineSummary,
  type PersonActor,
  type ProposedLine,
  previewQuoteProposal,
  QuoteDeniedError,
  QuoteInputError,
  QuoteNumberTakenError,
  QuoteSalesOffError,
  QuoteTaxError,
} from "@weft/core";
import type pg from "pg";
import type { Locale } from "../i18n/locale";
import { type Translate, translator } from "../i18n/translate";
import { logEvent } from "./log";
import { formatMinor, parseEuros } from "./money";
import { lineSentence } from "./quote-line";

export function proposalHref(contact: string, id: string, lines: readonly ProposedLine[]): string {
  const query = new URLSearchParams({ contact, proposal: id, lines: JSON.stringify(lines) });
  return `/vendite/quotes/new?${query}`;
}

/** One line of the box with what the person typed. */
export interface BoxLine extends ProposedLine {
  readonly quantity: string;
  readonly category: string | null;
  readonly discount: string;
}
export interface BoxRequest {
  /** The proposal, and the quote that it creates. */
  readonly id: string;
  readonly contactId: string;
  /** A draft of the contact, or empty for a new quote. */
  readonly quoteId: string;
  readonly discount: string;
  readonly lines: readonly BoxLine[];
}
export interface BoxView {
  readonly categories: readonly { value: string; label: string }[];
  readonly lines: readonly {
    readonly name: string;
    readonly choices: readonly { name: string; value: string }[];
    readonly open: boolean;
    /** Why this line cannot be saved. */
    readonly problem?: string;
    readonly price?: string;
    readonly unit?: string;
    /** Sent back unchanged with the save. */
    readonly seen?: LineSummary;
  }[];
  readonly total: string;
  readonly split: string;
}
export type BoxAnswer = { readonly view: BoxView } | { readonly problem: string };

/** Hundredths of a percent. An empty field is no discount. */
function percentage(raw: unknown): number {
  const bps = typeof raw === "string" ? parseEuros(raw.trim() || "0") : null;
  if (bps === null || bps > 10_000n) throw new RangeError("discount");
  return Number(bps);
}

/** What the database takes. A number out of its range throws a RangeError. */
export function boxInput(request: BoxRequest, language: Locale) {
  return {
    target: {
      contactId: request.contactId,
      quoteId: request.quoteId,
      discountBps: request.quoteId ? 0 : percentage(request.discount),
    },
    lines: request.lines.map((line): CheckedLineInput => {
      if (!/^[1-9]\d{0,3}$/.test(line.quantity.trim())) throw new RangeError("quantity");
      return {
        kind: line.kind,
        data: line.data,
        quantity: Number(line.quantity),
        category: line.category,
        discountBps: percentage(line.discount),
        language,
      };
    }),
  };
}

/** Why nothing can be shown or saved. An unknown error goes to the log and not to the person. */
export function proposalProblem(t: Translate, error: unknown): string {
  if (error instanceof RangeError) return t("quotes.proposal.numbers");
  if (error instanceof QuoteDeniedError || error instanceof ActionDeniedError)
    return t("quotes.proposal.denied");
  if (error instanceof QuoteSalesOffError) return t("quotes.notice.sales_off");
  if (error instanceof QuoteTaxError) return t("quotes.notice.tax_required");
  if (error instanceof QuoteNumberTakenError) return t("quotes.notice.number_taken");
  if (error instanceof QuoteInputError) return t("quotes.notice.invalid");
  logEvent("quote.failed", error);
  return t("quotes.proposal.unavailable");
}

export async function showProposal(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  request: BoxRequest,
  locale: Locale,
): Promise<BoxAnswer> {
  const t = translator(locale);
  try {
    const { target, lines } = boxInput(request, locale);
    const found = await previewQuoteProposal(pool, company, person, target, lines);
    const { currency } = found.tax;
    const amount = (minor: bigint | string) => `${formatMinor(BigInt(minor), locale)} ${currency}`;
    const { payableMinor, netMinor, vatMinor } = found.totals;
    return {
      view: {
        categories: found.tax.categories.map(({ id, label, rate_bps }) => ({
          value: id,
          label: `${label[locale]} · ${formatMinor(BigInt(rate_bps), locale).replace(/[.,]00$/, "")}%`,
        })),
        lines: found.lines.map(({ name, choices, summary, list, open, refusal }, index) => ({
          name: name?.[locale] ?? t("quotes.proposal.line"),
          choices: choices.map((choice) => ({
            name: choice.part
              ? `${choice.part[locale]} · ${choice.name[locale]}`
              : choice.name[locale],
            value: choice.value[locale],
          })),
          open: open === true,
          ...(refusal && { problem: lineSentence(t, refusal.problem, index + 1) }),
          ...(summary && {
            price: amount(summary.grossMinor),
            unit: `${list} · ${amount(summary.amountMinor)}`,
            seen: summary,
          }),
        })),
        total: amount(payableMinor),
        split: `${t("catalog.net")} ${amount(netMinor)} · ${t("catalog.vat")} ${amount(vatMinor)}`,
      },
    };
  } catch (error) {
    return { problem: proposalProblem(t, error) };
  }
}
