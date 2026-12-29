// SPDX-License-Identifier: AGPL-3.0-only

// Quotes of a contact (S35). A line keeps the text that is read and printed.
// A registered kind may also name a price-list item by id. A kind that is not
// registered is still stored and read as that text. Priced lines keep their own amounts and VAT.
// A quote takes the next number of the quote series when it is created (S37).
// A revision keeps that number; the revision it follows stays readable.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { ActionDeniedError, ActionFailedError } from "./audit.ts";
import { asViewer } from "./contacts.ts";
import { performAction } from "./core-actions.ts";
import { recordedSale, type SalesRevision } from "./import/sales.ts";
import {
  DELIVERY_DAYS_CHANGED,
  QUOTE_CANCELLED_REF,
  QUOTE_CREATED_REF,
  QUOTE_DISCOUNTED_REF,
  QUOTE_LINE_ADDED_REF,
  QUOTE_LINE_DISCOUNTED_REF,
  QUOTE_LINE_KIND_REGISTERED_REF,
  QUOTE_LINE_PRICED_REF,
  QUOTE_LINE_REMOVED_REF,
  QUOTE_REVISED_REF,
  QUOTE_RULE_CHANGED,
  SIGNER_RULE_CHANGED,
} from "./quote-actions.ts";
import { QuoteSalesOffError, requireSalesBarrier, salesBarrierReady } from "./quote-gate.ts";
import { divRoundHalfUp } from "./tax.ts";
import { requireSeenTrimmed } from "./unseen.ts";

// biome-ignore lint/suspicious/noControlCharactersInRegex: line text must not contain controls.
const TEXT = /^[^\u0000-\u001F\u007F]{1,500}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: titles must not contain controls.
const TITLE = /^[^\u0000-\u001F\u007F]{1,80}$/;
const MAX_MINOR = 999_999_999_999n;
const KIND = /^(?!core\.)[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const VENDITE_PRODUCT_KIND = "vendite.product";
/** Also the kind of a free line: a note with a price. */
export const VENDITE_NOTE_KIND = "vendite.note";
export const SALES_QUOTES_CAPABILITY = "sales.quotes";

export class QuoteInputError extends Error {
  readonly code = "invalid" as const;

  constructor(message: string) {
    super(message);
    this.name = "QuoteInputError";
  }
}

export class QuoteTextsMissingError extends Error {
  constructor() {
    super("Required quote texts missing");
    this.name = "QuoteTextsMissingError";
  }
}

export class QuoteReprintRequiredError extends Error {
  constructor() {
    super("A new signed print is required");
    this.name = "QuoteReprintRequiredError";
  }
}

/** Paper acceptance needs a confirmed print of this revision. */
export class QuotePrintChoiceError extends Error {
  constructor() {
    super("Choose and confirm the signed print");
    this.name = "QuotePrintChoiceError";
  }
}

export class QuoteIncompleteError extends Error {
  readonly problem: "empty" | "no_totals";

  constructor(problem: "empty" | "no_totals") {
    super("A quote needs lines and saved totals for acceptance");
    this.name = "QuoteIncompleteError";
    this.problem = problem;
  }
}

export type LineLabel = { readonly it: string; readonly en: string };

/**
 * All that sets a checked line, made by the database before the save and again by the save.
 * Amounts are minor units as text, so a page can send the summary back unchanged. `rateBps` is
 * the rate of the category in this quote, `quoteDiscountBps` the discount of the whole quote.
 */
export type LineSummary = Readonly<
  Record<"priceId" | "listId" | "currency" | "text", string> &
    Partial<Record<"category" | "netMinor" | "vatMinor", string> & { rateBps: number }> &
    Partial<{
      baseMinor: string;
      surchargeBps: number;
      surchargeGroup: string;
      customSize: string;
    }> &
    Record<"amountMinor" | "grossMinor", string> &
    Record<"quantity" | "discountBps" | "quoteDiscountBps", number> & {
      vatIncluded: boolean;
    }
>;

/**
 * A line of a kind with declared rules was refused, or keeps its quote a draft.
 * The part and the field carry the names that the plugin declares.
 */
export class QuoteLineRefusedError extends Error {
  readonly problem: string;
  /** The position of the line in its quote, when it is already there. */
  readonly line: number | null;
  readonly part: LineLabel | null;
  readonly field: LineLabel | null;
  /** summary_changed only: the summary as it is now, to show again. */
  readonly summary: LineSummary | null;

  constructor(detail: string) {
    super("the quote line was refused");
    this.name = "QuoteLineRefusedError";
    const found = JSON.parse(detail);
    this.problem = found.problem;
    this.line = found.line ?? null;
    this.part = found.part ?? null;
    this.field = found.field ?? null;
    this.summary = found.summary ?? null;
  }
}

/** The refusal in a database error, or null when the error is another one. */
export function lineRefusal(error: unknown): QuoteLineRefusedError | null {
  const cause = error instanceof ActionFailedError ? error.cause : error;
  const { code, detail } = Object(cause);
  return code === "P3941" ? new QuoteLineRefusedError(detail) : null;
}

/** A price of zero that nobody confirmed, or a free line with an emoji made of more than one character. */
export class QuotePriceError extends QuoteInputError {
  readonly problem: "zero" | "text";

  constructor(problem: "zero" | "text") {
    super(
      problem === "zero" ? "a price of zero is confirmed" : "a free line has only simple emoji",
    );
    this.name = "QuotePriceError";
    this.problem = problem;
  }
}

/** The customer already has this quote: an open link, a sent letter, a started signature, an order. */
export class QuoteHeldError extends Error {
  constructor() {
    super("the customer already has this quote");
    this.name = "QuoteHeldError";
  }
}

export class QuoteTaxError extends Error {
  constructor() {
    super("A ready tax regime is required for a new quote");
    this.name = "QuoteTaxError";
  }
}

/**
 * The quote series rendered a number this company already gave (another
 * series, or an earlier format, printed the same identifier). Nothing was
 * saved and no number was skipped; the numbering needs a different format.
 */
export class QuoteNumberTakenError extends Error {
  readonly code = "number_taken" as const;

  constructor() {
    super("the next quote number was already given in this company");
    this.name = "QuoteNumberTakenError";
  }
}

export class QuoteDeniedError extends Error {
  readonly code = "denied" as const;

  constructor() {
    super("the quote change is not allowed");
    this.name = "QuoteDeniedError";
  }
}

export class QuoteDiscountError extends QuoteDeniedError {}

export type QuoteStatus = "draft" | "superseded" | "cancelled" | "accepted";

export interface Quote {
  readonly id: string;
  readonly contactId: string;
  readonly contactName: string;
  readonly dealId: string | null;
  readonly title: string;
  /** Only a draft changes. A superseded revision and a cancelled quote are read only. */
  readonly status: QuoteStatus;
  readonly createdAt: string;
  /** Whether this person may change this draft. A hint for the form, checked again on the change. */
  readonly canEdit: boolean;
  /** The number from the quote series, shared by every revision. Null on a schema before 0045. */
  readonly number: string | null;
  readonly revision: number;
  /** The revision this one follows, or null for the first. */
  readonly revisionOf: string | null;
  /** The first revision of this quote: every revision shares it. Its own id on a schema before 0045. */
  readonly lineage: string;
  /** The order of this accepted quote was cancelled. The quote itself stays accepted. */
  readonly orderCancelled?: boolean;
}

const STATUSES: readonly QuoteStatus[] = ["draft", "superseded", "cancelled", "accepted"];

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
  readonly money: QuoteLineMoney | null;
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
  readonly custom?: {
    readonly group: string;
    readonly size: string;
    readonly language: "it" | "en";
  };
  readonly kind: unknown;
  readonly priceId: unknown;
  readonly body: unknown;
  readonly quantity: unknown;
  readonly category?: unknown;
  readonly discountBps?: unknown;
  /** A discount in the currency on the whole line, instead of the percentage. */
  readonly discountMinor?: unknown;
  /** With a price of the list, the price for this customer only. Without one, a free line. */
  readonly own?: OwnPrice | undefined;
  /** Free line only. */
  readonly vatIncluded?: unknown;
}

/** A price that a person set, in minor units. Zero needs a confirmation. */
export interface OwnPrice {
  readonly minor: unknown;
  readonly zeroConfirmed?: boolean;
}

function ownMinor({ minor, zeroConfirmed }: OwnPrice): string {
  if (typeof minor !== "bigint" || minor < 0n || minor > MAX_MINOR)
    throw new QuoteInputError("a price is zero or more minor units");
  if (minor === 0n && zeroConfirmed !== true) throw new QuotePriceError("zero");
  return minor.toString();
}

export function titleOf(value: unknown): string {
  const typed = typeof value === "string" && TITLE.test(value);
  const title = typed ? requireSeenTrimmed(value, "title") : "";
  if (title === "") {
    throw new QuoteInputError("a quote title is 1 to 80 characters without controls");
  }
  return title;
}

function bodyOf(value: unknown): string {
  const typed = typeof value === "string" && TEXT.test(value);
  const text = typed ? requireSeenTrimmed(value, "line") : "";
  if (text === "") {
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

export function uuidOf(value: unknown, name: string): string {
  if (typeof value !== "string" || !UUID.test(value)) {
    throw new QuoteInputError(`${name} is required`);
  }
  return value;
}

export function optionalUuid(value: unknown, name: string): string | null {
  if (value === null || value === undefined || value === "") return null;
  return uuidOf(value, name);
}

export function discountOf(value: unknown = 0): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 10000) {
    throw new QuoteInputError("a discount is 0 to 10000 basis points");
  }
  return value;
}

/** A discount is a percentage or an amount in the currency of the quote, never both. */
export interface Discount {
  readonly bps?: unknown;
  /** Minor units, more than zero. */
  readonly minor?: unknown;
}

function minorOf(value: unknown, least = 0n): string {
  if (typeof value !== "bigint" || value < least || value > MAX_MINOR)
    throw new QuoteInputError("an amount is in minor units");
  return value.toString();
}

function discountInput({ bps, minor }: Discount) {
  const discountMinor = minor === undefined || minor === null ? null : minorOf(minor, 1n);
  const discountBps = discountOf(bps);
  if (discountMinor && discountBps) throw new QuoteInputError("a discount is one of the two");
  return { discountBps, discountMinor };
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

export function refusal(error: unknown): never {
  const cause = error instanceof ActionFailedError ? error.cause : error;
  if (error instanceof QuotePriceError) throw error;
  if (cause instanceof QuoteSalesOffError || error instanceof QuoteSalesOffError) {
    throw new QuoteSalesOffError();
  }
  const line = lineRefusal(cause);
  if (line) throw line;
  const code =
    typeof cause === "object" && cause !== null && "code" in cause ? cause.code : undefined;
  if (code === "P3901") throw new QuoteIncompleteError("empty");
  if (code === "P3902") throw new QuoteIncompleteError("no_totals");
  // Until 0184 the database still refuses the marks inside a compound emoji.
  if (code === "22023" && cause instanceof Error && cause.message === "a free line is plain text")
    throw new QuotePriceError("text");
  if (code === "P3601") throw new QuoteTaxError();
  if (code === "P3942") throw new QuoteHeldError();
  if (code === "P3945") throw new QuoteTextsMissingError();
  if (code === "P3946") throw new QuoteReprintRequiredError();
  if (code === "P3944") throw new QuotePrintChoiceError();
  if (
    code === "23505" &&
    typeof cause === "object" &&
    cause !== null &&
    "constraint" in cause &&
    cause.constraint === "document_numbers_pkey"
  ) {
    throw new QuoteNumberTakenError();
  }
  // 55000: Vendite is not enabled for quote writes.
  if (code === "55000") throw new QuoteSalesOffError();
  if (
    code === "42501" &&
    cause instanceof Error &&
    "detail" in cause &&
    cause.detail === "discount_web_only"
  )
    throw new QuoteDiscountError();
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
  discountBps: unknown = 0,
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
        discountBps: discountOf(discountBps),
      },
    });
  } catch (error) {
    refusal(error);
  }
  return id;
}

function lineInput(line: QuoteLineInput) {
  const priceId = optionalUuid(line.priceId, "a price");
  const body = bodyOf(line.body);
  const free = line.own !== undefined && priceId === null;
  if (free && line.vatIncluded !== undefined && typeof line.vatIncluded !== "boolean")
    throw new QuoteInputError("a free line says if its price includes tax");
  const { discountBps, discountMinor } = discountInput({
    bps: line.discountBps,
    minor: line.discountMinor,
  });
  if (free && (discountBps || discountMinor))
    throw new QuoteInputError("a free line has no discount");
  return {
    ...(line.custom ? { custom: line.custom } : {}),
    ...(line.own ? { unitMinor: ownMinor(line.own) } : {}),
    ...(free && line.vatIncluded !== undefined ? { vatIncluded: line.vatIncluded === true } : {}),
    kind: kindOf(line.kind),
    priceId,
    body,
    quantity: quantityOf(line.quantity),
    category: line.category ?? null,
    discountBps,
    // Only when there is one, so that a change without it stays as it was.
    ...(discountMinor ? { discountMinor } : {}),
  };
}

export interface CheckedLineInput {
  readonly kind: unknown;
  /** The fields of the line, as the card of the plugin declares them. Never a price. */
  readonly data: unknown;
  readonly quantity: unknown;
  readonly category?: unknown;
  readonly discountBps?: unknown;
  /** The language of the saved text. */
  readonly language: "it" | "en";
}

export const offerValues = (line: CheckedLineInput) => [
  kindOf(line.kind),
  JSON.stringify(line.data ?? null),
  quantityOf(line.quantity),
  line.category,
  discountOf(line.discountBps),
  line.language,
];

/**
 * Adds a line. One of a kind with declared rules carries `seen`, the summary that the page showed:
 * the database makes it again and saves only if every part is equal.
 */
export async function addQuoteLine(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quoteId: unknown,
  line: QuoteLineInput | (CheckedLineInput & { readonly seen: LineSummary }),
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
      input:
        "seen" in line
          ? { lineId: id, checked: [...offerValues(line), JSON.stringify(line.seen ?? null)] }
          : { lineId: id, ...lineInput(line) },
    });
  } catch (error) {
    refusal(error);
  }
  return id;
}

/** The summary of a checked line as a save would write it now. Saves nothing. */
export async function previewCheckedQuoteLine(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quoteId: unknown,
  line: CheckedLineInput,
): Promise<LineSummary> {
  try {
    await requireSalesBarrier();
    const values = [uuidOf(quoteId, "a quote"), ...offerValues(line)];
    return await asViewer(pool, companyId, actor, async (client) => {
      const sql = "select weft.quote_line_offer($1, $2, $3::jsonb, $4, $5, $6, $7) as offer";
      return (await client.query(sql, values)).rows[0].offer;
    });
  } catch (error) {
    refusal(error);
  }
}

/**
 * Sets the price of a line of a draft for this customer only, or the price of a free line. With no
 * price the line goes back to the list price of the moment it was added. A price of zero, or one that
 * brings the total to zero, needs `zeroConfirmed`.
 */
export async function priceQuoteLine(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quoteId: unknown,
  line: {
    readonly id: unknown;
    readonly seenMinor: unknown;
    readonly own: OwnPrice | null;
    /** For the way back to the list price, which has no price of its own. */
    readonly zeroConfirmed?: boolean;
  },
): Promise<void> {
  try {
    await requireSalesBarrier();
    if (typeof line.seenMinor !== "string" || !/^\d{1,12}$/.test(line.seenMinor))
      throw new QuoteInputError("the price on the page is required");
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: QUOTE_LINE_PRICED_REF,
      target: { kind: "quote", id: uuidOf(quoteId, "a quote") },
      input: {
        lineId: uuidOf(line.id, "a line"),
        unitMinor: line.own && ownMinor(line.own),
        seenMinor: line.seenMinor,
        zero: (line.own ?? line).zeroConfirmed === true,
      },
    });
  } catch (error) {
    refusal(error);
  }
}

/** What the page showed, sent back unchanged. */
const seenOf = (value: unknown): string => {
  if (typeof value !== "string" || !/^\d{1,15}$/.test(value))
    throw new QuoteInputError("the amount on the page is required");
  return value;
};

/**
 * Sets the discount of a line of a draft, also of one that a plugin checks: its price stays, and
 * the database checks the line again. A total that becomes zero needs `zeroConfirmed`.
 */
export async function discountQuoteLine(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quoteId: unknown,
  line: Discount & {
    readonly id: unknown;
    readonly seen: { readonly bps: unknown; readonly minor: unknown };
    readonly zeroConfirmed?: boolean;
  },
): Promise<void> {
  try {
    await requireSalesBarrier();
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: QUOTE_LINE_DISCOUNTED_REF,
      target: { kind: "quote", id: uuidOf(quoteId, "a quote") },
      input: {
        lineId: uuidOf(line.id, "a line"),
        ...discountInput(line),
        seenBps: discountOf(line.seen.bps),
        seenMinor: line.seen.minor ? seenOf(line.seen.minor) : null,
        zero: line.zeroConfirmed === true,
      },
    });
  } catch (error) {
    refusal(error);
  }
}

/**
 * Sets the discount of the whole draft and the amount to pay. `payMinor` is that amount, written by
 * the person: it only lowers the total, and the difference is the rounding. Without it there is no
 * rounding.
 */
export async function discountQuote(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quoteId: unknown,
  change: Discount & {
    readonly payMinor?: unknown;
    /** The total that the page showed. */
    readonly seenMinor: unknown;
    readonly zeroConfirmed?: boolean;
  },
): Promise<void> {
  try {
    await requireSalesBarrier();
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: QUOTE_DISCOUNTED_REF,
      target: { kind: "quote", id: uuidOf(quoteId, "a quote") },
      input: {
        ...discountInput(change),
        payMinor:
          change.payMinor === undefined || change.payMinor === null
            ? null
            : minorOf(change.payMinor),
        seenMinor: seenOf(change.seenMinor),
        zero: change.zeroConfirmed === true,
      },
    });
  } catch (error) {
    refusal(error);
  }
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

/**
 * Supersedes the draft revision quoteId with a new draft of the same number.
 * Lines are copied with their frozen prices; the new revision takes a fresh
 * tax snapshot. Returns the id of the new revision.
 */
export async function reviseQuote(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quoteId: unknown,
): Promise<string> {
  const id = randomUUID();
  try {
    // Refused before the action, so no failed fact; the action checks again.
    await requireSalesBarrier();
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: QUOTE_REVISED_REF,
      target: { kind: "quote", id: uuidOf(quoteId, "a quote") },
      input: { id },
    });
  } catch (error) {
    refusal(error);
  }
  return id;
}

/** Cancels the draft revision. Its number stays taken. */
export async function cancelQuote(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quoteId: unknown,
): Promise<void> {
  try {
    // Refused before the action, so no failed fact; the action checks again.
    await requireSalesBarrier();
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: QUOTE_CANCELLED_REF,
      target: { kind: "quote", id: uuidOf(quoteId, "a quote") },
      input: {},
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
      number?: string | null;
      revision?: number | null;
      revision_of?: string | null;
      lineage?: string | null;
      order_cancelled?: boolean;
    }>("select * from weft.quotes_for($1)", [contactId]);
    return result.rows.flatMap((row) => {
      const status = STATUSES.find((item) => item === row.status);
      if (status === undefined) return [];
      return [
        {
          id: row.id,
          contactId: row.contact_id,
          contactName: row.contact_name,
          dealId: row.deal_id,
          title: row.title,
          status,
          createdAt: row.created_at.toISOString(),
          canEdit: row.can_edit && status === "draft",
          number: row.number ?? null,
          revision: row.revision ?? 1,
          revisionOf: row.revision_of ?? null,
          lineage: row.lineage ?? row.id,
          orderCancelled: row.order_cancelled === true,
        },
      ];
    });
  });
}

export type QuoteRule = "none" | "before_tax" | "after_tax";

export async function quoteRule(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  contact: string | null,
): Promise<QuoteRule | null> {
  return asViewer(pool, companyId, actor, async (client) => {
    const row = await client.query<{ rule: QuoteRule | null }>(
      "select weft.quote_rule($1) as rule",
      [contact],
    );
    return row.rows[0]?.rule ?? null;
  });
}

/** No setting on older databases or for non-owners. Null days means off. */
export async function deliveryDays(pool: pg.Pool, companyId: string, actor: PersonActor) {
  return asViewer(pool, companyId, actor, async (client) => {
    const { rows } = await client.query("select to_regprocedure('weft.delivery_days()') as ready");
    if (!rows[0]?.ready) return null;
    const result = await client.query<{ days: number | null }>(
      "select days from weft.delivery_days()",
    );
    return result.rows[0] ?? null;
  });
}

export async function changeDeliveryDays(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  days: number | null,
): Promise<void> {
  if (days !== null && (!Number.isInteger(days) || days < 1 || days > 365))
    throw new QuoteInputError("invalid delivery days");
  try {
    await requireSalesBarrier();
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: `${DELIVERY_DAYS_CHANGED}@1`,
      target: { kind: "catalog", id: companyId },
      input: { days },
    });
  } catch (error) {
    refusal(error);
  }
}

export async function signerRule(pool: pg.Pool, companyId: string, actor: PersonActor) {
  return asViewer(pool, companyId, actor, async (client) => {
    const row = await client.query<{ only_named: boolean | null }>(
      "select weft.signer_rule() as only_named",
    );
    return row.rows[0]?.only_named ?? null;
  });
}

export async function changeSignerRule(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  only: boolean,
): Promise<void> {
  if (typeof only !== "boolean") throw new QuoteInputError("invalid signer rule");
  try {
    await requireSalesBarrier();
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: `${SIGNER_RULE_CHANGED}@1`,
      target: { kind: "catalog", id: companyId },
      input: { only },
    });
  } catch (error) {
    refusal(error);
  }
}

export async function changeQuoteRule(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  rule: unknown,
): Promise<void> {
  if (rule !== "none" && rule !== "before_tax" && rule !== "after_tax")
    throw new QuoteInputError("invalid discount rule");
  try {
    await requireSalesBarrier();
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: `${QUOTE_RULE_CHANGED}@1`,
      target: { kind: "catalog", id: companyId },
      input: { rule },
    });
  } catch (error) {
    refusal(error);
  }
}

type TaxBreakdown =
  | { category: string; rateBps: number; netMinor: string; vatMinor: string }
  | { category?: never; rateBps?: never; netMinor?: never; vatMinor?: never; vatIncluded: true };
type QuoteLineMoney = TaxBreakdown & {
  /** An order addition may use a different rule from the signed document. */
  rule?: QuoteRule;
  unitMinor: string;
  vatIncluded: boolean;
  discountBps: number;
  /** A discount in the currency on the whole line, instead of the percentage. */
  discountMinor?: string;
  grossMinor: string;
};

interface QuoteTax {
  mode?: "split" | "included_only";
  pluginId: string;
  regimeId: string;
  version: string;
  currency: string;
  rounding: "half_up";
  rule: QuoteRule;
  categories: { id: string; label: { en: string; it: string }; rate_bps: number }[];
  legalNotes?: { en: string; it: string }[] | null;
}

interface StoredDocument {
  tax: QuoteTax | null;
  discountBps: number;
  discountMinor?: string;
  roundingMinor?: string;
  discountRemoved?: true;
  /** Worked out by the database, only with a discount in the currency or a rounding. */
  totals?: Record<"grossMinor" | "payableMinor", string> & {
    netMinor?: string;
    vatMinor?: string;
    roundingMinor: string;
    rates: (Record<"netMinor" | "vatMinor" | "grossMinor", string> & { rateBps: number })[];
  };
  lines: {
    id: string;
    quote_id: string;
    line_position: number;
    kind: string;
    price_id: string | null;
    body: string;
    quantity: number;
    printable: string;
    known: boolean;
    money: QuoteLineMoney | null;
  }[];
}

interface DiscountedRate {
  rateBps: number;
  netMinor: bigint;
  vatMinor: bigint;
  grossMinor: bigint;
}

export interface QuoteDocument {
  lines: readonly QuoteLine[];
  tax: QuoteTax | null;
  discountBps: number;
  /** A discount in the currency on the document, instead of the percentage. */
  discountMinor?: bigint;
  /** A change of the lines removed the rounding, and nobody set it again. */
  roundingRemoved?: boolean;
  /** This revision could not keep the discount or the rounding of the one before. */
  discountRemoved?: boolean;
  totals: {
    netMinor?: bigint;
    vatMinor?: bigint;
    grossMinor: bigint;
    payableMinor: bigint;
    /** What the total was lowered by, only when a person rounded it. */
    roundingMinor?: bigint;
    discountedRates?: readonly DiscountedRate[];
  } | null;
}

/** Allocate the rounded discount, never a separately rounded percentage per rate.
 * Equal remainders go to the lower rate, independent of line order. */
function discountByRate(
  groups: Map<number, bigint>,
  gross: bigint,
  discount: bigint,
): DiscountedRate[] {
  let remaining = discount;
  const shares = Array.from(groups, ([rateBps, amount]) => {
    const numerator = amount * discount;
    const share = numerator / gross;
    remaining -= share;
    return { rateBps, amount, share, remainder: numerator % gross };
  });
  shares.sort((a, b) =>
    a.remainder === b.remainder ? a.rateBps - b.rateBps : a.remainder > b.remainder ? -1 : 1,
  );
  for (const group of shares) {
    if (remaining === 0n) break;
    group.share += 1n;
    remaining -= 1n;
  }
  return shares
    .sort((a, b) => a.rateBps - b.rateBps)
    .map(({ rateBps, amount, share }) => {
      const grossMinor = amount - share;
      const netMinor = divRoundHalfUp(grossMinor * 10000n, 10000n + BigInt(rateBps));
      if (netMinor === null) throw new QuoteInputError("invalid quote rate");
      return { rateBps, netMinor, vatMinor: grossMinor - netMinor, grossMinor };
    });
}

export function storedTotals(found: NonNullable<StoredDocument["totals"]>) {
  const minor = (row: Record<"netMinor" | "vatMinor" | "grossMinor", string>) => ({
    netMinor: BigInt(row.netMinor),
    vatMinor: BigInt(row.vatMinor),
    grossMinor: BigInt(row.grossMinor),
  });
  const roundingMinor = BigInt(found.roundingMinor);
  return {
    grossMinor: BigInt(found.grossMinor),
    ...(found.netMinor !== undefined && found.vatMinor !== undefined
      ? { netMinor: BigInt(found.netMinor), vatMinor: BigInt(found.vatMinor) }
      : {}),
    payableMinor: BigInt(found.payableMinor),
    ...(roundingMinor ? { roundingMinor } : {}),
    discountedRates: found.rates.map((rate) => ({ rateBps: rate.rateBps, ...minor(rate) })),
  };
}

/** Use the frozen line splits unless a final discount changes the gross. */
function totals(doc: StoredDocument): QuoteDocument["totals"] {
  if (!doc.tax) return null;
  if (doc.tax.rounding !== "half_up") throw new QuoteInputError("invalid quote snapshot");
  if (doc.tax.mode === "included_only") {
    let grossMinor = 0n;
    let eligible = 0n;
    for (const { money } of doc.lines) {
      if (!money) continue;
      if (
        !money.vatIncluded ||
        money.rateBps !== undefined ||
        money.netMinor !== undefined ||
        money.vatMinor !== undefined ||
        money.category !== undefined
      )
        throw new QuoteInputError("unexpected tax breakdown");
      const gross = BigInt(money.grossMinor);
      grossMinor += gross;
      if ((money.rule ?? doc.tax.rule) === "after_tax") eligible += gross;
    }
    if (doc.totals) {
      if (
        doc.totals.rates.length ||
        doc.totals.netMinor !== undefined ||
        doc.totals.vatMinor !== undefined
      )
        throw new QuoteInputError("unexpected tax totals");
      return storedTotals(doc.totals);
    }
    const due = divRoundHalfUp(eligible * (10000n - BigInt(doc.discountBps)), 10000n);
    if (due === null) throw new QuoteInputError("invalid quote discount");
    return { grossMinor, payableMinor: grossMinor - eligible + due };
  }
  if (doc.totals) return storedTotals(doc.totals);
  let netMinor = 0n;
  let vatMinor = 0n;
  const groups = new Map<number, bigint>();
  const fixed = new Map<number, DiscountedRate>();
  let eligible = 0n;
  for (const { money } of doc.lines) {
    if (!money) continue;
    if (money.rateBps === undefined) throw new QuoteInputError("missing quote rate");
    const net = BigInt(money.netMinor);
    const vat = BigInt(money.vatMinor);
    const gross = BigInt(money.grossMinor);
    const rate = money.rateBps;
    netMinor += net;
    vatMinor += vat;
    if ((money.rule ?? doc.tax.rule) === "after_tax") {
      groups.set(rate, (groups.get(rate) ?? 0n) + gross);
      eligible += gross;
    } else {
      const row = fixed.get(rate) ?? { rateBps: rate, netMinor: 0n, vatMinor: 0n, grossMinor: 0n };
      row.netMinor += net;
      row.vatMinor += vat;
      row.grossMinor += gross;
      fixed.set(rate, row);
    }
  }
  const grossMinor = netMinor + vatMinor;
  if (!doc.discountBps || !eligible) {
    return { netMinor, vatMinor, grossMinor, payableMinor: grossMinor };
  }
  // Apply the signed percentage once to the eligible subtotal. Other lines
  // keep their exact net and VAT, even when they share an eligible rate.
  const due = divRoundHalfUp(eligible * (10000n - BigInt(doc.discountBps)), 10000n);
  if (due === null) throw new QuoteInputError("invalid quote discount");
  const payableMinor = grossMinor - eligible + due;
  for (const row of discountByRate(groups, eligible, eligible - due)) {
    const other = fixed.get(row.rateBps);
    if (other) {
      row.netMinor += other.netMinor;
      row.vatMinor += other.vatMinor;
      row.grossMinor += other.grossMinor;
    }
    fixed.set(row.rateBps, row);
  }
  const discountedRates = [...fixed.values()].sort((a, b) => a.rateBps - b.rateBps);
  netMinor = discountedRates.reduce((sum, group) => sum + group.netMinor, 0n);
  return { netMinor, vatMinor: payableMinor - netMinor, grossMinor, payableMinor, discountedRates };
}

/** The document weft.quote_document_for() returns, with its totals. */
export function quoteDocumentOf(stored: unknown): QuoteDocument {
  const doc = stored as StoredDocument;
  const lines = doc.lines.map((row) => ({
    id: row.id,
    quoteId: row.quote_id,
    position: row.line_position,
    kind: row.kind,
    priceId: row.price_id,
    body: row.body,
    quantity: row.quantity,
    text: row.printable,
    known: row.known,
    money: row.money,
  }));
  return {
    lines,
    tax: doc.tax,
    discountBps: doc.discountBps,
    ...(doc.discountMinor ? { discountMinor: BigInt(doc.discountMinor) } : {}),
    ...(doc.roundingMinor === "0" ? { roundingRemoved: true } : {}),
    ...(doc.discountRemoved ? { discountRemoved: true } : {}),
    totals: totals(doc),
  };
}

export async function readQuoteDocument(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quoteId: unknown,
): Promise<QuoteDocument | null> {
  if (typeof quoteId !== "string" || !UUID.test(quoteId)) return null;
  try {
    return await asViewer(pool, companyId, actor, async (client) => {
      const result = await client.query<{ doc: StoredDocument | null }>(
        "select weft.quote_document_for($1) as doc",
        [quoteId],
      );
      const doc = result.rows[0]?.doc;
      return doc ? quoteDocumentOf(doc) : null;
    });
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "42501")
      return null;
    throw error;
  }
}

/**
 * By line: if the price is for this customer only, the list price beside it for who may read the
 * price list, and if a plugin checks the price.
 */
export type QuoteLinePrices = Readonly<
  Record<
    string,
    {
      readonly list: string | null;
      readonly own: boolean;
      readonly checked: boolean;
      readonly surchargeBps?: number;
      readonly currentBps?: number;
    }
  >
>;

/** For the staff only. The documents, which the customer may get, never carry it. */
export async function readQuoteLinePrices(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quoteId: string,
): Promise<QuoteLinePrices> {
  return asViewer(pool, companyId, actor, async (client) => {
    const sql = "select weft.quote_line_prices($1) as prices";
    return (await client.query<{ prices: QuoteLinePrices }>(sql, [quoteId])).rows[0]?.prices ?? {};
  });
}

export async function listQuoteLines(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quoteId: unknown,
): Promise<readonly QuoteLine[] | null> {
  return (await readQuoteDocument(pool, companyId, actor, quoteId))?.lines ?? null;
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
 * is approved and Vendite is enabled for sales.quotes. A hint for the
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

/** Who cancelled the order, when and why. The order stays readable. */
export interface CancelledOrder {
  readonly at: string;
  /** Null for a person whose name the viewer may not read. */
  readonly by: string | null;
  readonly reason: string;
  /** Who received a document of this order. Empty for a person who cannot change orders. */
  readonly suppliers: readonly string[];
}

export interface OrderView {
  readonly delivery?: { days: number; readyOn: string | null; dueOn: string | null };
  readonly categories: QuoteTax["categories"] | null;
  readonly canEdit: boolean;
  readonly revisions: readonly { id: string; revision: number }[];
  readonly id: string | null;
  readonly number: string | null;
  readonly revision: number | null;
  readonly document: QuoteDocument | null;
  readonly cancelled: CancelledOrder | null;
}

/** Omit revision to read the latest. An accepted quote may have no order yet. */
export async function readOrder(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quote: string,
  revision?: string,
): Promise<OrderView | null> {
  if (!UUID.test(quote) || (revision !== undefined && !UUID.test(revision))) return null;
  return asViewer(pool, companyId, actor, async (client) => {
    const result = await client.query<{
      view: (Omit<OrderView, "document"> & { document: StoredDocument | null }) | null;
    }>("select weft.order_for($1,$2) as view", [quote, revision ?? null]);
    const view = result.rows[0]?.view;
    if (!view) return null;
    return {
      ...view,
      // A database one version older does not say it.
      cancelled: view.cancelled ?? null,
      document: view.document ? quoteDocumentOf(view.document) : null,
      canEdit: view.canEdit && (await salesBarrierReady()),
    };
  });
}

export async function createOrder(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quote: string,
): Promise<string> {
  try {
    await requireSalesBarrier();
    return await performAction<string>(pool, {
      companyId,
      actor,
      via: "web",
      action: "core.order.created@1",
      target: { kind: "quote", id: uuidOf(quote, "a quote") },
      input: { previous: null, change: null },
    });
  } catch (error) {
    refusal(error);
  }
}

export async function reviseOrder(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quote: string,
  previous: string,
  change: QuoteLineInput | { remove: string },
): Promise<string> {
  try {
    await requireSalesBarrier();
    return await performAction<string>(pool, {
      companyId,
      actor,
      via: "web",
      action: "core.order.revised@1",
      target: { kind: "quote", id: uuidOf(quote, "a quote") },
      input: {
        previous: uuidOf(previous, "an order"),
        change:
          "remove" in change ? { remove: uuidOf(change.remove, "a line") } : lineInput(change),
      },
    });
  } catch (error) {
    refusal(error);
  }
}

export interface SalesSummary {
  id: string;
  kind: "quote" | "order";
  /** Null for an order that has a label given at import instead. */
  number: string | null;
  label?: string;
  revision: number;
  /** The total is known and nobody recorded its taxes. */
  taxesNotRecorded?: true;
}

export async function listSalesRevisions(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
  contact: string | null = null,
  options: { number?: string; after?: Pick<SalesSummary, "number" | "label" | "revision"> } = {},
) {
  // The labels come after the numbers, by the chain key of weft.sales_revisions.
  const { after } = options;
  const key = after && (after.label ? `1${after.label}` : `0${after.number}`);
  return asViewer(pool, company, actor, async (client) => {
    const result = await client.query<{ item: SalesSummary }>(
      "select item from weft.sales_history(null,$1,$2,$3,$4) item",
      [contact, options.number ?? null, key ?? null, after?.revision ?? null],
    );
    return result.rows.map((row) => row.item);
  });
}

export async function readSalesRevision(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
  id: string,
  options: { originals?: boolean } = {},
) {
  if (!UUID.test(id)) return null;
  return asViewer(pool, company, actor, async (client) => {
    const result = await client.query<{ item: SalesRevision }>(
      "select item from weft.sales_history($1,null) item",
      [id],
    );
    const item = result.rows[0]?.item;
    if (!item) return null;
    const files = options.originals
      ? await client.query<{
          file: {
            id: string;
            name: string;
            revision: number;
            date: string;
            author: string | null;
            authorNotRecorded: boolean;
          };
        }>("select file from weft.sales_originals($1) file", [id])
      : undefined;
    const sale = recordedSale(item);
    // Never trust a list supplied in the imported payload.
    Reflect.deleteProperty(sale, "originals");
    return {
      ...sale,
      ...(files?.rows.length ? { originals: files.rows.map(({ file }) => file) } : {}),
    };
  });
}
