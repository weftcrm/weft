// SPDX-License-Identifier: AGPL-3.0-only
// During an in-place upgrade this web process can serve the previous schema.
// Fall back only when these quote functions are absent. Permission failures
// and errors inside the functions still follow the normal read handling.
import {
  type Deal,
  DealDeniedError,
  ensureVendite,
  listDeals,
  listQuoteLineKinds,
  listQuotes,
  listTaxRegimes,
  mayCreateQuote,
  mayReadQuotes,
  type PersonActor,
  type Quote,
  type QuoteDocument,
  type QuoteLineKind,
  type QuoteLinePrices,
  type QuoteRule,
  quoteRule,
  quoteWritesOpen,
  readQuoteDocument,
  readQuoteLinePrices,
} from "@weft/core";
import type pg from "pg";

function quoteFunctionMissing(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    error.code === "42883" &&
    (error.message.includes("weft.quote_rule(") ||
      error.message.includes("weft.quote_document_for(") ||
      error.message.includes("weft.quotes_for(") ||
      error.message.includes("weft.quote_lines_for(") ||
      error.message.includes("weft.quote_line_kinds_for(") ||
      error.message.includes("weft.quote_line_prices(") ||
      error.message.includes("weft.quote_line_kind_register(") ||
      error.message.includes("weft.may_read_quotes(") ||
      error.message.includes("weft.may_create_quote(") ||
      error.message.includes("weft.quote_writes_open("))
  );
}

export async function linePricesWhenReady(
  pool: pg.Pool,
  companyId: string,
  person: PersonActor,
  quote: string,
): Promise<QuoteLinePrices> {
  try {
    return await readQuoteLinePrices(pool, companyId, person, quote);
  } catch (error) {
    if (quoteFunctionMissing(error)) return {};
    throw error;
  }
}

export interface ContactQuoteBundle {
  readonly quotes: readonly Quote[];
  readonly deals: readonly Deal[];
  readonly canCreate: boolean;
  readonly rule: QuoteRule | null;
  readonly includedOnly: boolean;
  readonly canRead: boolean;
  /** False while Sales is off: quotes stay readable and nothing offers a change. */
  readonly writable: boolean;
}

/** Kinds the enabled plugins already registered. A read never registers one. */
async function productKinds(
  pool: pg.Pool,
  companyId: string,
  person: PersonActor,
): Promise<readonly QuoteLineKind[]> {
  return (await listQuoteLineKinds(pool, companyId, person)) ?? [];
}

/** While Sales is off no quote offers a change, whatever the grants say. */
function readOnly(quotes: readonly Quote[], writable: boolean): readonly Quote[] {
  return writable ? quotes : quotes.map((quote) => ({ ...quote, canEdit: false }));
}

const CLOSED: ContactQuoteBundle = {
  quotes: [],
  deals: [],
  canCreate: false,
  rule: null,
  includedOnly: false,
  canRead: false,
  writable: false,
};

async function dealChoices(
  pool: pg.Pool,
  companyId: string,
  person: PersonActor,
  contactId: string,
): Promise<readonly Deal[]> {
  try {
    return await listDeals(pool, companyId, person, contactId);
  } catch (error) {
    if (error instanceof DealDeniedError) return [];
    if (error instanceof Error && "code" in error && error.code === "42883") return [];
    throw error;
  }
}

/** Quotes of one contact, or null when migration 0043 is not applied yet. */
export async function contactQuotesWhenReady(
  pool: pg.Pool,
  companyId: string,
  person: PersonActor,
  contactId: string,
): Promise<ContactQuoteBundle | null> {
  try {
    const canRead = await mayReadQuotes(pool, companyId, person);
    if (!canRead) return CLOSED;
    await ensureVendite(pool, companyId, person);
    const [quotes, canCreate, deals, writable] = await Promise.all([
      listQuotes(pool, companyId, person, contactId),
      mayCreateQuote(pool, companyId, person, contactId),
      dealChoices(pool, companyId, person, contactId),
      quoteWritesOpen(pool, companyId, person),
    ]);
    const rule = canCreate && writable ? await quoteRule(pool, companyId, person, contactId) : null;
    const includedOnly =
      rule !== null &&
      rule !== "none" &&
      (await listTaxRegimes(pool, companyId, person)).some(
        (regime) => regime.selected && regime.mode === "included_only",
      );
    return {
      quotes: readOnly(quotes, writable),
      deals,
      canCreate: canCreate && writable,
      rule,
      includedOnly,
      canRead: true,
      writable,
    };
  } catch (error) {
    if (quoteFunctionMissing(error)) return null;
    throw error;
  }
}

/** The quote list, or null when migration 0043 is not applied yet. */
export async function quotesWhenReady(
  pool: pg.Pool,
  companyId: string,
  person: PersonActor,
  contactId: string | null,
): Promise<ContactQuoteBundle | null> {
  if (contactId !== null) return contactQuotesWhenReady(pool, companyId, person, contactId);
  try {
    const canRead = await mayReadQuotes(pool, companyId, person);
    if (!canRead) return CLOSED;
    await ensureVendite(pool, companyId, person);
    const [quotes, writable] = await Promise.all([
      listQuotes(pool, companyId, person, null),
      quoteWritesOpen(pool, companyId, person),
    ]);
    return {
      quotes: readOnly(quotes, writable),
      deals: [],
      canCreate: false,
      rule: null,
      includedOnly: false,
      canRead: true,
      writable,
    };
  } catch (error) {
    if (quoteFunctionMissing(error)) return null;
    throw error;
  }
}

export type QuoteDraft =
  | { readonly status: "denied" }
  | {
      readonly status: "ready";
      readonly quote: Quote;
      readonly document: QuoteDocument;
      readonly kinds: readonly QuoteLineKind[];
      readonly writable: boolean;
      /** Every revision of this number the person may read, first to last. */
      readonly revisions: readonly Quote[];
    };

/** One quote revision, or null when migration 0044 is not applied yet. */
export async function quoteDraftWhenReady(
  pool: pg.Pool,
  companyId: string,
  person: PersonActor,
  quoteId: string,
): Promise<QuoteDraft | null> {
  try {
    const canRead = await mayReadQuotes(pool, companyId, person);
    if (!canRead) return { status: "denied" };
    await ensureVendite(pool, companyId, person);
    const quotes = await listQuotes(pool, companyId, person, null);
    const found = quotes.find((item) => item.id === quoteId);
    if (found === undefined) return { status: "denied" };
    const document = await readQuoteDocument(pool, companyId, person, quoteId);
    if (document === null) return { status: "denied" };
    const writable = await quoteWritesOpen(pool, companyId, person);
    const kinds = writable ? await productKinds(pool, companyId, person) : [];
    const [quote] = readOnly([found], writable);
    if (quote === undefined) return { status: "denied" };
    // Linked by document identity (the first revision), never by the printed number.
    const revisions = quotes
      .filter((item) => item.lineage === found.lineage)
      .sort((a, b) => a.revision - b.revision);
    return { status: "ready", quote, document, kinds, writable, revisions };
  } catch (error) {
    if (quoteFunctionMissing(error)) return null;
    throw error;
  }
}
