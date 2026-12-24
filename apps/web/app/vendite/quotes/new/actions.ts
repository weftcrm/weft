// SPDX-License-Identifier: AGPL-3.0-only
"use server";

import {
  createQuoteWithLines,
  type LineSummary,
  type PersonActor,
  QuoteLineRefusedError,
} from "@weft/core";
import { headers } from "next/headers";
import { RedirectType, redirect } from "next/navigation";
import type pg from "pg";
import { requestLocale } from "../../../../i18n/request";
import { translator } from "../../../../i18n/translate";
import { instanceCompanyId } from "../../../../lib/company";
import { businessPool } from "../../../../lib/database";
import {
  type BoxAnswer,
  type BoxRequest,
  boxInput,
  proposalProblem,
  showProposal,
} from "../../../../lib/quote-proposal";
import { refuseRestricted, requirePerson } from "../../../../lib/visitor";

type Caller = { pool: pg.Pool; company: string; person: PersonActor };

/** The person of this request. The database asks about the contact and the quote. */
async function caller(): Promise<Caller | undefined> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const company = instanceCompanyId();
  return pool && company ? { pool, company, person } : undefined;
}

/** The box again after a change. Saves nothing. */
export async function showProposalAction(request: BoxRequest): Promise<BoxAnswer> {
  const by = await caller();
  const locale = await requestLocale();
  if (!by) return { problem: translator(locale)("quotes.proposal.unavailable") };
  return showProposal(by.pool, by.company, by.person, request, locale);
}

export interface BoxSave extends BoxRequest {
  readonly title: string;
  readonly dealId: string;
  /** The summaries on the page, line by line. */
  readonly seen: readonly LineSummary[];
}

/**
 * Saves the lines that the page shows, all or none, and opens the quote in place of this address.
 * When something has changed it answers with the box of now, and the person decides again.
 */
export async function saveProposalAction(
  save: BoxSave,
): Promise<{ problem: string; view?: Extract<BoxAnswer, { view: unknown }>["view"] }> {
  const by = await caller();
  const locale = await requestLocale();
  const t = translator(locale);
  if (!by) return { problem: t("quotes.proposal.unavailable") };
  let quote: string;
  try {
    const { target, lines } = boxInput(save, locale);
    const { quoteId } = await createQuoteWithLines(
      by.pool,
      by.company,
      by.person,
      { ...target, id: save.id, title: save.title, dealId: save.dealId },
      lines.map((line, index) => {
        const seen = save.seen[index] as LineSummary;
        // Without a choice the category is the one that the page showed.
        return { ...line, category: line.category ?? seen?.category, seen };
      }),
    );
    quote = quoteId;
  } catch (error) {
    if (!(error instanceof QuoteLineRefusedError)) return { problem: proposalProblem(t, error) };
    const now = await showProposal(by.pool, by.company, by.person, save, locale);
    if ("problem" in now) return now;
    return { ...now, problem: t("quotes.proposal.changed") };
  }
  redirect(`/vendite/quotes/${quote}?code=proposed`, RedirectType.replace);
}
