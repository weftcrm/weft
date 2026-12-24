// SPDX-License-Identifier: AGPL-3.0-only
"use server";

import {
  createQuoteWithLines,
  type LineSummary,
  type PersonActor,
  QuoteLineRefusedError,
  QuoteTotalError,
  type SeenTotal,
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
  type UsedProposal,
  usedProposal,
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
  readonly total: SeenTotal;
}
export type SaveAnswer =
  | { readonly used: UsedProposal }
  | {
      readonly problem: string;
      readonly view?: Extract<BoxAnswer, { view: unknown }>["view"];
    };

/**
 * Saves the lines that the page shows, all or none, and opens the quote in place of this address.
 * When something has changed it answers with the box of now, and the person decides again. A
 * proposal that is saved already writes nothing: the answer says where its lines went.
 */
export async function saveProposalAction(save: BoxSave): Promise<SaveAnswer> {
  const by = await caller();
  const locale = await requestLocale();
  const t = translator(locale);
  if (!by) return { problem: t("quotes.proposal.unavailable") };
  let quote: string;
  try {
    const { target, lines } = boxInput(save, locale);
    const saved = await createQuoteWithLines(
      by.pool,
      by.company,
      by.person,
      { ...target, id: save.id, title: save.title, dealId: save.dealId, total: save.total },
      lines.map((line, index) => {
        const seen = save.seen[index] as LineSummary;
        // Without a choice the category is the one that the page showed.
        return { ...line, category: line.category ?? seen?.category, seen };
      }),
    );
    if ("used" in saved) return { used: usedProposal(t, saved.used) };
    quote = saved.quoteId;
  } catch (error) {
    if (!(error instanceof QuoteLineRefusedError || error instanceof QuoteTotalError))
      return { problem: proposalProblem(t, error) };
    const now = await showProposal(by.pool, by.company, by.person, save, locale);
    if ("problem" in now) return now;
    return { ...now, problem: t("quotes.proposal.changed") };
  }
  redirect(`/vendite/quotes/${quote}?code=proposed`, RedirectType.replace);
}
