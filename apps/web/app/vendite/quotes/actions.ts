// SPDX-License-Identifier: AGPL-3.0-only
"use server";

import {
  ActionDeniedError,
  addQuoteLine,
  cancelOrder,
  cancelQuote,
  completeOrderPart,
  completeQuoteLinePart,
  createOrder,
  createQuote,
  type Discount,
  discountQuote,
  discountQuoteLine,
  type HistoricPaymentInput,
  listQuoteLineKinds,
  OrderCancelError,
  type OwnPrice,
  PAYMENT_MEANS,
  type PartChoice,
  type PaymentInput,
  PrintGlyphError,
  postHistoricPayment,
  postPayment,
  priceQuoteLine,
  printQuote,
  QuoteDeniedError,
  QuoteHeldError,
  QuoteInputError,
  QuoteLineRefusedError,
  QuoteNumberTakenError,
  QuotePriceError,
  QuoteSalesOffError,
  QuoteTaxError,
  QuoteTextsMissingError,
  REVERSAL_REASONS,
  readOrderProduction,
  removeQuoteLine,
  requireSeenTrimmed,
  reviseOrder,
  reviseQuote,
  type UnseenField,
  UnseenTextError,
  VENDITE_NOTE_KIND,
} from "@weft/core";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { requestLocale } from "../../../i18n/request";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool } from "../../../lib/database";
import { logEvent } from "../../../lib/log";
import { parseEuros } from "../../../lib/money";
import { parseFill, productionHref } from "../../../lib/production-fill";
import { lineNotice } from "../../../lib/quote-line";
import { refuseRestricted, requirePerson } from "../../../lib/visitor";
import type { KeptAnswer } from "../../../ui/kept-forms";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function text(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === "string" ? value : "";
}

function uuid(value: string): string | undefined {
  return UUID.test(value) ? value : undefined;
}

// Percentages and euros both have two decimal places. Parse digits before
// converting the bounded integer basis points to a database integer.
function percentage(form: FormData): number {
  const raw = requireSeenTrimmed(text(form, "discount"), "discount");
  if (!raw) return 0;
  const bps = parseEuros(raw);
  if (bps === null || bps > 10000n) throw new QuoteInputError("invalid discount");
  return Number(bps);
}

/** An amount of money that a person typed. Undefined when the field is empty. */
function typedMinor(form: FormData, name: string, field: UnseenField): bigint | undefined {
  const raw = requireSeenTrimmed(text(form, name), field);
  if (!raw) return undefined;
  const minor = parseEuros(raw);
  if (minor === null) throw new QuoteInputError("invalid amount");
  return minor;
}

/** One field with its unit, so a discount is in percent or in the currency and never both. */
function discountIn(form: FormData): Discount {
  if (text(form, "unit") !== "amount") return { bps: percentage(form) };
  return { minor: typedMinor(form, "discount", "discount") || undefined };
}

/** The price a person typed. Undefined when the field is empty or not in the form. */
function ownPrice(form: FormData): OwnPrice | undefined {
  const minor = typedMinor(form, "own", "price");
  return minor === undefined ? undefined : { minor, zeroConfirmed: text(form, "zero") === "on" };
}

function count(form: FormData): number {
  const raw = text(form, "quantity").trim();
  if (raw === "") return 1;
  if (!/^\d{1,4}$/.test(raw)) return 0;
  return Number(raw);
}

/** A fixed code. Never a typed path. */
function failPath(form: FormData, code: string): string {
  const contact = uuid(text(form, "contact"));
  if (text(form, "from") === "contact" && contact) {
    return `/contacts/${contact}?quote=${code}#quotes`;
  }
  const quote = uuid(text(form, "quote"));
  if (quote) return `/vendite/quotes/${quote}?code=${code}`;
  const params = new URLSearchParams({ code });
  if (text(form, "view") === "contact") params.set("view", "contact");
  if (contact) params.set("contact", contact);
  return `/vendite/quotes?${params.toString()}`;
}

/** The refusal, and the form that has the field to type again: that of a line, or of the document. */
function refusedAt(error: unknown, place: string | undefined): string {
  const code = refused(error);
  return error instanceof UnseenTextError && place ? `${code}&at=${place}` : code;
}

function refused(error: unknown): string {
  const line = lineNotice(error);
  if (line) return line;
  if (error instanceof QuoteHeldError) return "price_held";
  if (error instanceof QuoteSalesOffError) return "sales_off";
  if (error instanceof QuoteTextsMissingError) return "missing_texts";
  if (error instanceof QuoteTaxError) return "tax_required";
  if (error instanceof QuoteNumberTakenError) return "number_taken";
  if (error instanceof QuotePriceError) return `price_${error.problem}`;
  if (error instanceof QuoteInputError) return "invalid";
  if (error instanceof UnseenTextError) return `invisible_${error.field}`;
  if (error instanceof QuoteDeniedError || error instanceof ActionDeniedError) return "denied";
  logEvent("quote.failed", error);
  return "unavailable";
}

/** Creates a draft quote. A valid one opens the editor. */
export async function createQuoteAction(form: FormData): Promise<void> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  let code = "created";
  let id = "";
  if (pool === undefined || companyId === undefined) code = "unavailable";
  else {
    const deal = text(form, "deal");
    try {
      id = await createQuote(
        pool,
        companyId,
        person,
        text(form, "contact"),
        text(form, "title"),
        deal === "" ? null : deal,
        percentage(form),
      );
    } catch (error) {
      code = refused(error);
    }
  }
  if (code === "created" && uuid(id)) redirect(`/vendite/quotes/${id}?code=created`);
  redirect(failPath(form, code));
}

/** Adds one line. A free-text kind stores no price id. */
export async function addQuoteLineAction(form: FormData): Promise<void> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const quote = uuid(text(form, "quote"));
  let code = "added";
  if (pool === undefined || companyId === undefined || quote === undefined) code = "unavailable";
  else {
    const chosen = text(form, "kind");
    // A note with a price of its own.
    const free = chosen === "free";
    let textKind = chosen === "text" || free;
    if (!textKind) {
      try {
        const kinds = await listQuoteLineKinds(pool, companyId, person);
        if (kinds?.some((kind) => kind.key === chosen && kind.itemRef === "text")) textKind = true;
      } catch {
        textKind = false;
      }
    }
    const kind = free
      ? VENDITE_NOTE_KIND
      : chosen === "text"
        ? text(form, "kindKey").trim()
        : chosen;
    const price = textKind ? "" : text(form, "price");
    try {
      const own = textKind && !free ? undefined : ownPrice(form);
      if (free && !own) throw new QuoteInputError("a free line has a price");
      const discount: Discount = textKind ? { bps: 0 } : discountIn(form);
      const line = {
        ...(form.has("custom")
          ? {
              custom: {
                group: text(form, "group"),
                size: text(form, "size").trim(),
                language: await requestLocale(),
              },
            }
          : {}),
        own,
        ...(free ? { vatIncluded: text(form, "tax") === "included" } : {}),
        kind,
        priceId: price,
        category: textKind && !free ? null : text(form, "category") || null,
        ...(discount.minor ? { discountMinor: discount.minor } : { discountBps: discount.bps }),
        body: text(form, "body"),
        quantity: count(form),
      };
      const order = text(form, "order");
      if (order) {
        const revision = await reviseOrder(pool, companyId, person, quote, order, line);
        code = `amended&order=${revision}`;
      } else await addQuoteLine(pool, companyId, person, quote, line);
    } catch (error) {
      code = orderFailure(form, error);
    }
  }
  if (quote) redirect(`/vendite/quotes/${quote}?code=${code}`);
  redirect(failPath(form, code === "added" ? "unavailable" : code));
}

/** Sets the price of a line for this customer only, or goes back to the list price. */
export async function priceQuoteLineAction(form: FormData): Promise<void> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const quote = uuid(text(form, "quote"));
  if (!pool || !companyId || !quote) redirect(failPath(form, "unavailable"));
  let code = "priced";
  try {
    const own = text(form, "back") === "list" ? null : ownPrice(form);
    if (own === undefined) throw new QuoteInputError("a price is required");
    const line = {
      id: text(form, "line"),
      seenMinor: text(form, "seen"),
      own,
      // The list price has no price of its own to confirm, and can still take the total to zero.
      ...(own ? {} : { zeroConfirmed: text(form, "zero") === "on" }),
    };
    await priceQuoteLine(pool, companyId, person, quote, line);
  } catch (error) {
    code = refusedAt(error, uuid(text(form, "line")));
  }
  redirect(`/vendite/quotes/${quote}?code=${code}`);
}

/** Sets the discount of a line, in percent or in the currency. */
export async function discountQuoteLineAction(form: FormData): Promise<void> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const quote = uuid(text(form, "quote"));
  if (!pool || !companyId || !quote) redirect(failPath(form, "unavailable"));
  let code = "discounted";
  try {
    await discountQuoteLine(pool, companyId, person, quote, {
      id: text(form, "line"),
      seen: { bps: Number(text(form, "seenBps")), minor: text(form, "seenMinor") },
      ...discountIn(form),
      zeroConfirmed: text(form, "zero") === "on",
    });
  } catch (error) {
    code = refusedAt(error, uuid(text(form, "line")));
  }
  redirect(`/vendite/quotes/${quote}?code=${code}`);
}

/** Sets the discount of the whole draft and the amount to pay that the person wrote. */
export async function discountQuoteAction(form: FormData): Promise<void> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const quote = uuid(text(form, "quote"));
  if (!pool || !companyId || !quote) redirect(failPath(form, "unavailable"));
  let code = "discounted";
  try {
    await discountQuote(pool, companyId, person, quote, {
      ...discountIn(form),
      payMinor: typedMinor(form, "pay", "pay"),
      seenMinor: text(form, "seenMinor"),
      zeroConfirmed: text(form, "zero") === "on",
    });
  } catch (error) {
    code = refusedAt(error, "document");
  }
  redirect(`/vendite/quotes/${quote}?code=${code}`);
}

/** Removes one line. Adding it again is a new line. */
export async function removeQuoteLineAction(form: FormData): Promise<void> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const quote = uuid(text(form, "quote"));
  let code = "removed";
  if (pool === undefined || companyId === undefined || quote === undefined) code = "unavailable";
  else {
    try {
      const order = text(form, "order");
      const remove = text(form, "line");
      if (order) {
        const revision = await reviseOrder(pool, companyId, person, quote, order, { remove });
        code = `amended&order=${revision}`;
      } else await removeQuoteLine(pool, companyId, person, quote, remove);
    } catch (error) {
      code = orderFailure(form, error);
    }
  }
  if (quote) redirect(`/vendite/quotes/${quote}?code=${code}`);
  redirect("/vendite/quotes?code=unavailable");
}

/** Supersedes this draft with a new revision of the same number, and opens it. */
export async function reviseQuoteAction(form: FormData): Promise<void> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const quote = uuid(text(form, "quote"));
  let code = "revised";
  let id = "";
  if (pool === undefined || companyId === undefined || quote === undefined) code = "unavailable";
  else {
    try {
      id = await reviseQuote(pool, companyId, person, quote);
    } catch (error) {
      code = refused(error);
    }
  }
  if (code === "revised" && uuid(id)) redirect(`/vendite/quotes/${id}?code=revised`);
  if (quote) redirect(`/vendite/quotes/${quote}?code=${code}`);
  redirect("/vendite/quotes?code=unavailable");
}

/** Cancels this draft. The number stays taken. */
export async function cancelQuoteAction(form: FormData): Promise<void> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const quote = uuid(text(form, "quote"));
  let code = "cancelled";
  if (pool === undefined || companyId === undefined || quote === undefined) code = "unavailable";
  else {
    try {
      await cancelQuote(pool, companyId, person, quote);
    } catch (error) {
      code = refused(error);
    }
  }
  if (quote) redirect(`/vendite/quotes/${quote}?code=${code}`);
  redirect("/vendite/quotes?code=unavailable");
}

/**
 * Prints this revision as a PDF in the language of the page and stores it.
 * Printed again with nothing it shows changed, it gives the same file.
 */
export async function printQuoteAction(form: FormData): Promise<void> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const quote = uuid(text(form, "quote"));
  let code = "printed";
  let printed = "";
  if (pool === undefined || companyId === undefined || quote === undefined) code = "unavailable";
  else {
    try {
      const print = await printQuote(pool, companyId, person, quote, await requestLocale());
      // Named in the address, so the page offers this print even when it is
      // an earlier print of the same bytes, past the newest of the list.
      printed = `&print=${print.id}`;
    } catch (error) {
      // The page reads which characters and fields from the quote itself.
      code = error instanceof PrintGlyphError ? "unprintable" : refused(error);
    }
  }
  if (quote) redirect(`/vendite/quotes/${quote}?code=${code}${printed}#prints`);
  redirect("/vendite/quotes?code=unavailable");
}

/** The words about an invisible character are the same for a quote and an order. */
function orderRefused(error: unknown): string {
  const code = refused(error);
  return error instanceof UnseenTextError ? code : `order_${code}`;
}

function orderFailure(form: FormData, error: unknown) {
  const order = uuid(text(form, "order"));
  if (!order) return refused(error);
  const found = refused(error);
  const own = /^(price|discount|invisible|line_tax)_/.test(found);
  return `${own ? found : `order_${lineNotice(error) ? "invalid" : found}`}&order=${order}`;
}

export async function createOrderAction(form: FormData): Promise<void> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const quote = uuid(text(form, "quote"));
  if (!pool || !companyId || !quote) redirect(failPath(form, "unavailable"));
  let order: string;
  try {
    order = await createOrder(pool, companyId, person, quote);
  } catch (error) {
    redirect(failPath(form, `order_${refused(error)}`));
  }
  redirect(`/vendite/quotes/${quote}?code=ordered&order=${order}`);
}

/**
 * Cancels an order. A refusal that the form can answer gives back what was typed; one that ends
 * the form goes to the page of the order.
 */
export async function cancelOrderAction(previous: KeptAnswer, form: FormData): Promise<KeptAnswer> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const quote = uuid(text(form, "quote"));
  const order = uuid(text(form, "order"));
  if (!pool || !companyId || !quote || !order) redirect(failPath(form, "unavailable"));
  const page = text(form, "history")
    ? `/vendite/quotes?${new URLSearchParams({ history: order, number: text(form, "history").slice(0, 120) })}`
    : `/vendite/quotes/${quote}?order=${order}`;
  const refuse = (problem: string): KeptAnswer => {
    revalidatePath(`/vendite/quotes/${quote}`);
    const reason = text(form, "reason").slice(0, 1000);
    return { attempt: previous.attempt + 1, problem, values: { reason } };
  };
  if (text(form, "confirmed") !== "on") return refuse("confirm");
  try {
    await cancelOrder(pool, companyId, person, quote, {
      seen: text(form, "seen"),
      reason: text(form, "reason"),
    });
  } catch (error) {
    if (error instanceof OrderCancelError) {
      const { problem } = error;
      if (problem === "changed" || problem === "reason") return refuse(problem);
      redirect(`${page}&code=order_cancel_${problem}`);
    }
    return refuse(error instanceof UnseenTextError ? "unseen" : refused(error));
  }
  redirect(`${page}&code=cancelled_order`);
}

// The card refused what the person chose for the part. The rest of the line was never at stake.
const PART = ["incomplete", "combination", "withdrawn", "value", "open"];
const partRefused = (error: unknown) =>
  error instanceof QuoteLineRefusedError && PART.includes(error.problem)
    ? `part_refused&line=${error.line ?? ""}`
    : undefined;

/** Only the fields of the part: an empty one is a field that the choice does not have. */
function partValues(form: FormData): Record<string, string | number> {
  const values: Record<string, string | number> = {};
  for (const [name, value] of form) {
    const [, type, key] = /^(field|number)\.([a-z][a-z0-9_]{0,31})$/.exec(name) ?? [];
    if (!key || typeof value !== "string" || value === "") continue;
    if (type === "number" && !/^\d{1,7}$/.test(value)) throw new QuoteInputError("invalid number");
    values[key] = type === "number" ? Number(value) : value;
  }
  return values;
}

/** The choices of a plugin screen without the one that this form saved. */
const othersOf = (form: FormData, fill: readonly PartChoice[]) =>
  fill.filter(({ line, part }) => line !== text(form, "line") || part !== text(form, "part"));

/** Fills one part that the customer signed as open for production. */
export async function completeOrderPartAction(form: FormData): Promise<void> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const quote = uuid(text(form, "quote"));
  let order = uuid(text(form, "order"));
  if (!pool || !companyId || !quote || !order) redirect(failPath(form, "unavailable"));
  let code = "part_completed";
  let fill = parseFill(text(form, "fill"));
  try {
    order = await completeOrderPart(pool, companyId, person, {
      quote,
      order,
      line: text(form, "line"),
      part: text(form, "part"),
      values: partValues(form),
      confirmedBy: text(form, "confirmedBy"),
      via: text(form, "via"),
      on: text(form, "on"),
    });
    fill = othersOf(form, fill);
  } catch (error) {
    code = partRefused(error) ?? lineNotice(error) ?? orderRefused(error);
    // Somebody else was first: the person goes on from the order as it is now.
    if (error instanceof QuoteLineRefusedError && error.problem === "order_changed")
      order =
        (await readOrderProduction(pool, companyId, person, quote).catch(() => null))?.order ??
        order;
  }
  redirect(productionHref(quote, order, fill, code));
}

/** Fills one part of a draft, as a person chose it on a plugin screen. */
export async function completeDraftPartAction(form: FormData): Promise<void> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const quote = uuid(text(form, "quote"));
  if (!pool || !companyId || !quote) redirect(failPath(form, "unavailable"));
  let code = "part_filled";
  let fill = parseFill(text(form, "fill"));
  try {
    const choice = { line: text(form, "line"), part: text(form, "part"), values: partValues(form) };
    await completeQuoteLinePart(pool, companyId, person, { quote, ...choice });
    fill = othersOf(form, fill);
  } catch (error) {
    code =
      error instanceof QuoteHeldError
        ? "line_held"
        : (partRefused(error) ?? lineNotice(error) ?? refused(error));
  }
  redirect(productionHref(quote, null, fill, code));
}

/** Amount, means and day of a movement of money. The database checks them again. */
function moved(form: FormData, revision: string) {
  const means = PAYMENT_MEANS.find((value) => value === text(form, "means"));
  const amount = parseEuros(text(form, "amount"));
  if (!means || amount === null) return undefined;
  return { revision, means, amount: amount.toString(), paidOn: text(form, "paidOn") };
}

/** The outcome of the last save of a payment form. What was typed never goes into the address. */
export interface PaymentState {
  readonly saved?: boolean;
  /** The form that was refused, with its fields and the request it carried. */
  readonly refused?: string;
  readonly values?: Readonly<Record<string, string>>;
  readonly request?: string | undefined;
  /** Counts the answers, so the form shows each draft afresh. */
  readonly attempt: number;
}

const KEPT =
  "operation amount paid paidOn means account movement reason count firstDue undated details scope".split(
    " ",
  );

function reviewedMovement(form: FormData) {
  const movement = uuid(text(form, "movement"));
  if (
    form.getAll("movement").length !== 1 ||
    form.getAll("reviewed").length !== 1 ||
    movement !== text(form, "reviewed")
  )
    return undefined;
  return movement;
}

function answered(previous: PaymentState, form: FormData, error?: unknown): PaymentState {
  // The page reads the balance again: a colleague may have changed it.
  revalidatePath("/vendite/quotes");
  revalidatePath("/vendite/quotes/[id]", "page");
  const attempt = previous.attempt + 1;
  if (error === undefined) return { saved: true, attempt };
  // The same request again cannot count twice, if the answer to it was lost on the way. One that
  // is already recorded with other values gets a new number.
  const taken = error instanceof Error && error.message === "payment conflict";
  const values = Object.fromEntries(KEPT.map((name) => [name, text(form, name)]));
  // A repeated field must never turn into a selection of its first value on retry.
  if (text(form, "form") === "reversal") values.movement = reviewedMovement(form) ?? "";
  return {
    refused: text(form, "form"),
    values,
    request: taken ? undefined : uuid(text(form, "request")),
    attempt,
  };
}

/** Only the single payment and amount shown in the final review can be submitted. */
function reviewedReversal(form: FormData, revision: string) {
  const entry = moved(form, revision);
  const movement = reviewedMovement(form);
  const reason = REVERSAL_REASONS.find((value) => value === text(form, "reason"));
  const net = text(form, "seenNet"),
    left = text(form, "seenLeft");
  if (
    !entry ||
    !movement ||
    !reason ||
    text(form, "operation") !== "reversal" ||
    [
      "operation",
      "amount",
      "quote",
      "revision",
      "reason",
      "paidOn",
      "means",
      "request",
      "confirmed",
      "seenNet",
      "seenLeft",
      "reviewedAmount",
      "scope",
    ].some((name) => form.getAll(name).length !== 1) ||
    text(form, "confirmed") !== "on" ||
    text(form, "reviewedAmount") !== entry.amount ||
    !/^[1-9]\d{0,29}$/.test(left) ||
    !/^[1-9]\d{0,29}$/.test(net) ||
    BigInt(entry.amount) <= 0n ||
    BigInt(left) > BigInt(net) ||
    (text(form, "scope") === "all"
      ? entry.amount !== left
      : text(form, "scope") !== "part" || BigInt(entry.amount) >= BigInt(left))
  )
    return undefined;
  return { kind: "reversal", movement, reason, ...entry, seen: { net, left } } as const;
}

/** A payment on an imported document, the reversal of one, or a word on its whole balance. */
export async function historicPaymentAction(
  previous: PaymentState,
  form: FormData,
): Promise<PaymentState> {
  const h = await headers();
  await refuseRestricted(h);
  const actor = await requirePerson(h);
  const pool = businessPool(),
    company = instanceCompanyId();
  const item = uuid(text(form, "quote"));
  const request = uuid(text(form, "request"));
  const revision = text(form, "revision");
  const entry = moved(form, revision);
  const movement = uuid(text(form, "movement"));
  const paid = parseEuros(text(form, "paid"));
  let input: HistoricPaymentInput | undefined;
  if (text(form, "operation") === "confirmation") {
    if (paid !== null) input = { kind: "confirmation", revision, paid: paid.toString() };
  } else if (text(form, "operation") === "withdrawal") {
    if (movement) input = { kind: "withdrawal", revision, movement };
  } else if (entry && text(form, "operation") === "receipt") input = { kind: "receipt", ...entry };
  else if (text(form, "operation") === "reversal") input = reviewedReversal(form, revision);
  if (!pool || !company || !item || !request || !input) return answered(previous, form, "invalid");
  try {
    await postHistoricPayment(pool, company, actor, item, request, {
      ...input,
      confirmed: text(form, "confirmed") === "on",
    });
  } catch (error) {
    return answered(previous, form, error);
  }
  return answered(previous, form);
}

export async function paymentAction(previous: PaymentState, form: FormData): Promise<PaymentState> {
  const h = await headers();
  await refuseRestricted(h);
  const actor = await requirePerson(h);
  const pool = businessPool(),
    company = instanceCompanyId();
  const quote = uuid(text(form, "quote")),
    revision = uuid(text(form, "revision")),
    request = uuid(text(form, "request"));
  const kind = text(form, "operation"),
    account = text(form, "account") || null;
  let input: PaymentInput | undefined;
  if (kind === "account") input = { kind, details: text(form, "details").trim() };
  else if (kind === "archive" && account) input = { kind, account };
  else if (kind === "plan" && revision) {
    const firstDue = text(form, "undated") === "on" ? null : text(form, "firstDue");
    // Without a date the person says that nobody agreed on one. An empty field is no answer.
    if (firstDue !== "") input = { kind, revision, count: Number(text(form, "count")), firstDue };
  } else if (kind === "reversal" && revision) {
    const reversal = reviewedReversal(form, revision);
    if (reversal) input = { ...reversal, account };
  } else if (kind === "receipt") {
    const entry = revision ? moved(form, revision) : undefined;
    if (entry) input = { kind, account, ...entry };
  }
  if (!pool || !company || !quote || !request || !input) return answered(previous, form, "invalid");
  try {
    await postPayment(pool, company, actor, quote, request, {
      ...input,
      confirmed: text(form, "confirmed") === "on",
    });
  } catch (error) {
    return answered(previous, form, error);
  }
  return answered(previous, form);
}
