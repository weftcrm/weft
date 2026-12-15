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
  listQuoteLines,
  listQuotes,
  mayCreateQuote,
  mayReadQuotes,
  type PersonActor,
  type Quote,
  QuoteDeniedError,
  QuoteInputError,
  type QuoteLine,
  type QuoteLineKind,
  registerQuoteLineKind,
  SALES_QUOTES_CAPABILITY,
  VENDITE_PRODUCT_KIND,
} from "@weft/core";
import type pg from "pg";

function quoteFunctionMissing(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    error.code === "42883" &&
    (error.message.includes("weft.quotes_for(") ||
      error.message.includes("weft.quote_lines_for(") ||
      error.message.includes("weft.quote_line_kinds_for(") ||
      error.message.includes("weft.quote_line_kind_register(") ||
      error.message.includes("weft.may_read_quotes(") ||
      error.message.includes("weft.may_create_quote("))
  );
}

export interface ContactQuoteBundle {
  readonly quotes: readonly Quote[];
  readonly deals: readonly Deal[];
  readonly canCreate: boolean;
  readonly canRead: boolean;
}

/** The product kind, registered on the first draft that does not have it yet. */
async function productKinds(
  pool: pg.Pool,
  companyId: string,
  person: PersonActor,
): Promise<readonly QuoteLineKind[]> {
  const listed = async () => (await listQuoteLineKinds(pool, companyId, person)) ?? [];
  const kinds = await listed();
  if (kinds.some((kind) => kind.key === VENDITE_PRODUCT_KIND)) return kinds;
  try {
    await registerQuoteLineKind(pool, companyId, person, {
      key: VENDITE_PRODUCT_KIND,
      capability: SALES_QUOTES_CAPABILITY,
      printable: true,
      itemRef: "price",
    });
  } catch (error) {
    if (error instanceof QuoteDeniedError || error instanceof QuoteInputError) return kinds;
    if (quoteFunctionMissing(error)) return kinds;
    throw error;
  }
  return listed();
}

const CLOSED: ContactQuoteBundle = {
  quotes: [],
  deals: [],
  canCreate: false,
  canRead: false,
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
    const [quotes, canCreate, deals] = await Promise.all([
      listQuotes(pool, companyId, person, contactId),
      mayCreateQuote(pool, companyId, person, contactId),
      dealChoices(pool, companyId, person, contactId),
    ]);
    return { quotes, deals, canCreate, canRead: true };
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
    const quotes = await listQuotes(pool, companyId, person, null);
    return { quotes, deals: [], canCreate: false, canRead: true };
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
      readonly lines: readonly QuoteLine[];
      readonly kinds: readonly QuoteLineKind[];
    };

/** One draft, or null when migration 0043 is not applied yet. */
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
    const quote = quotes.find((item) => item.id === quoteId);
    if (quote === undefined) return { status: "denied" };
    const lines = await listQuoteLines(pool, companyId, person, quoteId);
    if (lines === null) return { status: "denied" };
    const kinds = await productKinds(pool, companyId, person);
    return { status: "ready", quote, lines, kinds };
  } catch (error) {
    if (quoteFunctionMissing(error)) return null;
    throw error;
  }
}
