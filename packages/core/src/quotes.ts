// SPDX-License-Identifier: AGPL-3.0-only
// Quotes of a contact (S35). A line keeps the text that is read and printed.
// A registered kind may also name a price-list item by id. A kind that is not
// registered is still stored and read as that text. Discounts, VAT, totals
// and numbering are later slices.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { ActionDeniedError, ActionFailedError } from "./audit.ts";
import { asViewer } from "./contacts.ts";
import { performAction } from "./core-actions.ts";
import {
  QUOTE_CREATED_REF,
  QUOTE_LINE_ADDED_REF,
  QUOTE_LINE_KIND_REGISTERED_REF,
  QUOTE_LINE_REMOVED_REF,
} from "./quote-actions.ts";
import { QuoteSalesOffError, requireSalesBarrier, salesBarrierReady } from "./quote-gate.ts";

// biome-ignore lint/suspicious/noControlCharactersInRegex: line text must not contain controls.
const TEXT = /^[^\u0000-\u001F\u007F]{1,500}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: titles must not contain controls.
const TITLE = /^[^\u0000-\u001F\u007F]{1,80}$/;
const KIND = /^(?!core\.)[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const VENDITE_PRODUCT_KIND = "vendite.product";
export const SALES_QUOTES_CAPABILITY = "sales.quotes";

export class QuoteInputError extends Error {
  readonly code = "invalid" as const;

  constructor(message: string) {
    super(message);
    this.name = "QuoteInputError";
  }
}

export class QuoteDeniedError extends Error {
  readonly code = "denied" as const;

  constructor() {
    super("the quote change is not allowed");
    this.name = "QuoteDeniedError";
  }
}

export interface Quote {
  readonly id: string;
  readonly contactId: string;
  readonly contactName: string;
  readonly dealId: string | null;
  readonly title: string;
  readonly status: "draft";
  readonly createdAt: string;
  /** Whether this person may add or remove a line. A hint for the form, checked again on the change. */
  readonly canEdit: boolean;
}

export interface QuoteLine {
  readonly id: string;
  readonly quoteId: string;
  readonly position: number;
  readonly kind: string;
  readonly priceId: string | null;
  readonly body: string;
  readonly quantity: number;
  /** The text a reader prints. An unknown kind uses the same text. */
  readonly text: string;
  readonly known: boolean;
}

export interface QuoteLineKind {
  readonly id: string;
  readonly key: string;
  /** The plugin that declared this kind. Only that plugin keeps it live. */
  readonly provider: string;
  readonly capability: string;
  /** The capability version the provider declared the kind for. */
  readonly capabilityVersion: string;
  readonly printable: boolean;
  readonly itemRef: "price" | "text";
}

export interface QuoteLineInput {
  readonly kind: unknown;
  readonly priceId: unknown;
  readonly body: unknown;
  readonly quantity: unknown;
}

function titleOf(value: unknown): string {
  if (typeof value !== "string" || !TITLE.test(value) || value.trim() === "") {
    throw new QuoteInputError("a quote title is 1 to 80 characters without controls");
  }
  return value.trim();
}

function bodyOf(value: unknown): string {
  if (typeof value !== "string") {
    throw new QuoteInputError("a line is 1 to 500 characters without controls");
  }
  const text = value.trim();
  if (!TEXT.test(value) || text === "" || text.length > 500) {
    throw new QuoteInputError("a line is 1 to 500 characters without controls");
  }
  return text;
}

function kindOf(value: unknown): string {
  if (typeof value !== "string" || !KIND.test(value)) {
    throw new QuoteInputError("a line kind is a plugin name");
  }
  return value;
}

function uuidOf(value: unknown, name: string): string {
  if (typeof value !== "string" || !UUID.test(value)) {
    throw new QuoteInputError(`${name} is required`);
  }
  return value;
}

function optionalUuid(value: unknown, name: string): string | null {
  if (value === null || value === undefined || value === "") return null;
  return uuidOf(value, name);
}

function quantityOf(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 9999) {
    throw new QuoteInputError("a quantity is a whole number from 1 to 9999");
  }
  return value;
}

function itemRefOf(value: unknown): "price" | "text" {
  if (value === "price" || value === "text") return value;
  throw new QuoteInputError("a line kind is text or a price");
}

function refusal(error: unknown): never {
  const cause = error instanceof ActionFailedError ? error.cause : error;
  if (cause instanceof QuoteSalesOffError || error instanceof QuoteSalesOffError) {
    throw new QuoteSalesOffError();
  }
  const code =
    typeof cause === "object" && cause !== null && "code" in cause ? cause.code : undefined;
  // 55000: the database has no enabled plugin that provides sales.quotes.
  if (code === "55000") throw new QuoteSalesOffError();
  if (
    code === "42501" ||
    error instanceof ActionDeniedError ||
    cause instanceof ActionDeniedError
  ) {
    throw new QuoteDeniedError();
  }
  if (
    code === "22023" ||
    code === "P0002" ||
    code === "23514" ||
    error instanceof QuoteInputError
  ) {
    throw new QuoteInputError("the quote change was refused");
  }
  throw error;
}

export async function createQuote(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  contactId: unknown,
  title: unknown,
  dealId: unknown = null,
): Promise<string> {
  const id = randomUUID();
  try {
    // Refused before the action, so no failed fact; the action checks again.
    await requireSalesBarrier();
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: QUOTE_CREATED_REF,
      target: { kind: "quote", id },
      input: {
        id,
        contactId: uuidOf(contactId, "a contact"),
        dealId: optionalUuid(dealId, "a deal"),
        title: titleOf(title),
      },
    });
  } catch (error) {
    refusal(error);
  }
  return id;
}

export async function addQuoteLine(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quoteId: unknown,
  line: QuoteLineInput,
): Promise<string> {
  const id = randomUUID();
  try {
    // Refused before the action, so no failed fact; the action checks again.
    await requireSalesBarrier();
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: QUOTE_LINE_ADDED_REF,
      target: { kind: "quote", id: uuidOf(quoteId, "a quote") },
      input: {
        lineId: id,
        kind: kindOf(line.kind),
        priceId: optionalUuid(line.priceId, "a price"),
        body: bodyOf(line.body),
        quantity: quantityOf(line.quantity),
      },
    });
  } catch (error) {
    refusal(error);
  }
  return id;
}

export async function removeQuoteLine(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quoteId: unknown,
  lineId: unknown,
): Promise<void> {
  try {
    // Refused before the action, so no failed fact; the action checks again.
    await requireSalesBarrier();
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: QUOTE_LINE_REMOVED_REF,
      target: { kind: "quote", id: uuidOf(quoteId, "a quote") },
      input: { lineId: uuidOf(lineId, "a line") },
    });
  } catch (error) {
    refusal(error);
  }
}

/** Registers a kind for a capability an enabled plugin provides. The same kind again returns its id. */
export async function registerQuoteLineKind(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  input: {
    readonly key: unknown;
    readonly capability: unknown;
    readonly printable: unknown;
    readonly itemRef: unknown;
  },
): Promise<string> {
  const id = randomUUID();
  const key = kindOf(input.key);
  const capability = kindOf(input.capability);
  if (typeof input.printable !== "boolean") {
    throw new QuoteInputError("a line kind says whether it is printable");
  }
  try {
    const stored = await performAction<string>(pool, {
      companyId,
      actor,
      via: "web",
      action: QUOTE_LINE_KIND_REGISTERED_REF,
      target: { kind: "quote_line_kind", id },
      input: {
        id,
        key,
        capability,
        printable: input.printable,
        itemRef: itemRefOf(input.itemRef),
      },
    });
    return stored === "" ? id : stored;
  } catch (error) {
    refusal(error);
  }
}

export async function listQuotes(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  contactId: string | null,
): Promise<readonly Quote[]> {
  return asViewer(pool, companyId, actor, async (client) => {
    const result = await client.query<{
      id: string;
      contact_id: string;
      contact_name: string;
      deal_id: string | null;
      title: string;
      status: string;
      created_at: Date;
      can_edit: boolean;
    }>("select * from weft.quotes_for($1)", [contactId]);
    return result.rows.flatMap((row) => {
      if (row.status !== "draft") return [];
      return [
        {
          id: row.id,
          contactId: row.contact_id,
          contactName: row.contact_name,
          dealId: row.deal_id,
          title: row.title,
          status: "draft" as const,
          createdAt: row.created_at.toISOString(),
          canEdit: row.can_edit,
        },
      ];
    });
  });
}

export async function listQuoteLines(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quoteId: unknown,
): Promise<readonly QuoteLine[] | null> {
  const id = typeof quoteId === "string" && UUID.test(quoteId) ? quoteId : null;
  if (id === null) return null;
  try {
    return await asViewer(pool, companyId, actor, async (client) => {
      const result = await client.query<{
        id: string;
        quote_id: string;
        line_position: number;
        kind: string;
        price_id: string | null;
        body: string;
        quantity: number;
        printable: string;
        known: boolean;
      }>("select * from weft.quote_lines_for($1)", [id]);
      return result.rows.map((row) => ({
        id: row.id,
        quoteId: row.quote_id,
        position: row.line_position,
        kind: row.kind,
        priceId: row.price_id,
        body: row.body,
        quantity: row.quantity,
        text: row.printable,
        known: row.known,
      }));
    });
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    if (code === "42501") return null;
    throw error;
  }
}

export async function listQuoteLineKinds(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
): Promise<readonly QuoteLineKind[] | null> {
  try {
    return await asViewer(pool, companyId, actor, async (client) => {
      const result = await client.query<{
        id: string;
        key: string;
        provider: string;
        capability: string;
        capability_version: string;
        printable: boolean;
        item_ref: string;
      }>("select * from weft.quote_line_kinds_for()");
      return result.rows.flatMap((row) => {
        if (row.item_ref !== "price" && row.item_ref !== "text") return [];
        return [
          {
            id: row.id,
            key: row.key,
            provider: row.provider,
            capability: row.capability,
            capabilityVersion: row.capability_version,
            printable: row.printable,
            itemRef: row.item_ref,
          },
        ];
      });
    });
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    if (code === "42501") return null;
    throw error;
  }
}

export async function mayReadQuotes(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
): Promise<boolean> {
  return asViewer(pool, companyId, actor, async (client) => {
    const result = await client.query<{ may: boolean }>("select weft.may_read_quotes() as may");
    return result.rows[0]?.may === true;
  });
}

export async function mayCreateQuote(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  contactId: string,
): Promise<boolean> {
  return asViewer(pool, companyId, actor, async (client) => {
    const result = await client.query<{ may: boolean }>("select weft.may_create_quote($1) as may", [
      contactId,
    ]);
    return result.rows[0]?.may === true;
  });
}

/**
 * Whether quote writes are open for this person now: the live barrier report
 * is approved and an enabled plugin provides sales.quotes. A hint for the
 * page; every write checks both again.
 */
export async function quoteWritesOpen(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
): Promise<boolean> {
  if (!(await salesBarrierReady())) return false;
  return asViewer(pool, companyId, actor, async (client) => {
    const result = await client.query<{ open: boolean }>("select weft.quote_writes_open() as open");
    return result.rows[0]?.open === true;
  });
}
