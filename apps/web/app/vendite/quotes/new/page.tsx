// SPDX-License-Identifier: AGPL-3.0-only
// A new quote from the lines that a plugin screen proposes.
import "./proposal.css";
import { parseProposal, proposalPlace } from "@weft/core";
import type { Metadata } from "next";
import type { ReactNode } from "react";
import { requestLocale, requestTranslator } from "../../../../i18n/request";
import { instanceCompanyId } from "../../../../lib/company";
import { businessPool } from "../../../../lib/database";
import { type BoxRequest, showProposal, usedProposal } from "../../../../lib/quote-proposal";
import { Icon } from "../../../../ui/icon";
import { Room } from "../../../../ui/room";
import { readContactFor, viewer } from "../../../contacts/read";
import { contactQuotesWhenReady } from "../available";
import { quoteLabel } from "../view";
import { ProposalBox } from "./box";
import { ProposalUsed } from "./used";

export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export async function generateMetadata(): Promise<Metadata> {
  const t = await requestTranslator();
  return { title: `${t("quotes.proposal.title")} · Weft` };
}

export default async function NewQuotePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const t = await requestTranslator();
  const locale = await requestLocale();
  const person = await viewer();
  const pool = businessPool();
  const company = instanceCompanyId();
  const { contact, proposal: named, lines: written } = await searchParams;
  const proposal = typeof named === "string" ? named.toLowerCase() : named;
  const lines = parseProposal(written);
  const uuid = (value: unknown): value is string => typeof value === "string" && UUID.test(value);
  const page = (intro: ReactNode, children: ReactNode) => (
    <Room
      variant="editor"
      title={t("quotes.proposal.title")}
      intro={intro}
      before={
        <a className="back" href="/vendite/quotes">
          <Icon name="arrow-left" size={15} />
          {t("quotes.title")}
        </a>
      }
    >
      {children}
    </Room>
  );
  const refused = (text: string) =>
    page(
      uuid(contact) ? <a href={`/contacts/${contact}`}>{t("plugins.screen.back")}</a> : null,
      <p className="form__error" role="status">
        {text}
      </p>,
    );
  if (!person || !pool || !company) return refused(t("quotes.proposal.unavailable"));
  if (!uuid(contact) || !uuid(proposal) || !lines) return refused(t("quotes.proposal.invalid"));
  // A saved proposal shows its quote to who may read it, also when nobody can add lines any more.
  const used = await proposalPlace(pool, company, person, proposal);
  if (used)
    return page(
      <a href={`/contacts/${contact}`}>{t("plugins.screen.back")}</a>,
      <ProposalUsed locale={locale} used={usedProposal(t, used)} />,
    );
  const request: BoxRequest = {
    id: proposal,
    contactId: contact,
    quoteId: "",
    discount: "",
    lines: lines.map((line) => ({ ...line, quantity: "1", category: null, discount: "" })),
  };
  // The rights on the contact and on its quotes: without them nothing else is read.
  const shown = await showProposal(pool, company, person, request, locale);
  if ("problem" in shown) return refused(shown.problem);
  const [read, quotes] = await Promise.all([
    readContactFor(person, contact),
    contactQuotesWhenReady(pool, company, person, contact),
  ]);
  return page(
    <>
      {t("quotes.proposal.for")} <a href={`/contacts/${contact}`}>{read?.name}</a>
    </>,
    <ProposalBox
      locale={locale}
      request={request}
      view={shown.view}
      title={shown.view.lines[0]?.name.slice(0, 80) ?? ""}
      discount={quotes?.rule != null && quotes.rule !== "none"}
      deals={(quotes?.deals ?? []).map(({ id, title }) => ({ value: id, label: title }))}
      drafts={(quotes?.quotes ?? [])
        .filter((quote) => quote.canEdit)
        .map((quote) => ({ value: quote.id, label: `${quoteLabel(t, quote)} · ${quote.title}` }))}
    />,
  );
}
