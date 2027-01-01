// SPDX-License-Identifier: AGPL-3.0-only
import { setTimeout as delay } from "node:timers/promises";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { asViewer } from "./contacts.ts";
import { performAction } from "./core-actions.ts";
import { documentName, type PrintLanguage } from "./print.ts";
import type { PaymentCall } from "./quote-actions.ts";
import { requireSalesBarrier } from "./quote-gate.ts";

export const PAYMENT_MEANS = ["cash", "card", "transfer", "cheque", "financing"] as const;
export type PaymentMeans = (typeof PAYMENT_MEANS)[number];
export const REVERSAL_REASONS = ["mistake", "refund", "uncleared"] as const;
export type ReversalReason = (typeof REVERSAL_REASONS)[number];

/** How the money moved, and on which day (YYYY-MM-DD, from 2020-01-01 to today in the shop). */
interface Moved {
  amount: string;
  revision: string;
  means: PaymentMeans;
  paidOn: string;
}
interface Reversal extends Moved {
  kind: "reversal";
  movement: string;
  reason: ReversalReason;
  /** Amounts the person reviewed, in minor units. */
  seen?: { net: string; left: string };
}
export type PaymentInput =
  | { kind: "account"; details: string }
  | { kind: "archive"; account: string }
  | ({ kind: "receipt"; account: string | null } & Moved)
  | (Reversal & { account: string | null })
  /** The day of the first instalment (YYYY-MM-DD), or null while nobody agreed on one. */
  | { kind: "plan"; count: number; revision: string; firstDue: string | null };
/** A reversal on an imported order undoes one payment, and says why. */
export type HistoricPaymentInput =
  | ({ kind: "receipt" } & Moved)
  | Reversal
  /** What was paid in all until today, also 0. It ends the doubt on an imported balance. */
  | { kind: "confirmation"; revision: string; paid: string }
  /** Takes one confirmation back, whole. The balance is to verify again. */
  | { kind: "withdrawal"; revision: string; movement: string };

export interface PaymentView {
  lineage: string;
  latest: string;
  /** Null when the order has a label given at import instead. */
  number: string | null;
  label?: string;
  total: string | null;
  currency: string | null;
  /** The currencies of an imported order that has more than one: then no total is known. */
  currencies?: string[];
  /** The currency of an imported order, when Weft does not count it in cents: it takes no money. */
  currencyWithoutCents?: string;
  net: string;
  editable: boolean;
  /**
   * The person can reverse the confirmation that holds now. On its own, because a balance that several
   * orders share since the confirmation is no longer editable, and a wrong confirmation must still go.
   */
  withdrawable?: true;
  owner: boolean;
  historical: boolean;
  /** From 0203 the database checks the reviewed amounts and links native reversals. */
  linkedReversals?: true;
  cancellation?: import("./quotes.ts").CancelledOrder;
  unknown?: boolean;
  /** The order was cancelled: nothing is left to pay, and what was received is to give back. */
  cancelled?: boolean;
  /** Today in the shop. */
  today: string | null;
  /** The contact whose history names a payment on an imported order. */
  contact: string | null;
  /** The numbers of the imported orders that share this one balance, when more than one does. */
  shared: string[] | null;
  /** The labels given at import, of the orders among them without a number. */
  sharedLabels?: string[];
  /** Of an imported document whose balance was in doubt. Without it nobody ever doubted it. */
  balance?: "to_verify" | "confirmed";
  source: unknown;
  accounts: { id: string; details: string; active: boolean }[];
  events: {
    id: string;
    kind: "receipt" | "reversal" | "plan" | "void" | "unverified" | "confirmation" | "withdrawal";
    author: string | null;
    /** The import says that the older system did not keep the author. */
    authorNotRecorded?: true;
    number: string | null;
    label?: string | null;
    revisionNumber: number;
    revision: string;
    /** Null for the mark that a balance is to verify. */
    amount: string | null;
    /** Of a confirmation: all that was paid. Its amount is the part that no other entry has. */
    paid?: string;
    /** Of a confirmation: it came with the import. */
    imported?: boolean;
    count: number | null;
    /** Of a plan. Null when there is none: Weft never works one out. */
    firstDue: string | null;
    account: string | null;
    date: string;
    means: PaymentMeans | null;
    paidOn: string | null;
    /** An imported payment whose day nobody knows. `date` is then only the day of the record. */
    dateNotRecorded?: true;
    movement: string | null;
    reason: ReversalReason | null;
  }[];
}

/** The names of the imported orders that share one balance, when more than one does. */
export function sharedNames(
  { shared, sharedLabels = [] }: Pick<PaymentView, "shared" | "sharedLabels">,
  language: PrintLanguage,
): string | null {
  if (!shared) return null;
  const labels = sharedLabels.map((label) => documentName({ label }, language));
  return [...shared, ...labels].join(", ");
}

/** The confirmation of an imported balance that holds now: the one that nobody took back. */
export function balanceConfirmation({ events }: Pick<PaymentView, "events">) {
  return events.find(
    ({ id, kind }) =>
      kind === "confirmation" &&
      !events.some((other) => other.kind === "withdrawal" && other.movement === id),
  );
}

/** The payments that a reversal can still undo, with what is left of each. */
export function reversiblePayments(
  view: Pick<PaymentView, "events" | "net" | "cancelled"> &
    Partial<Pick<PaymentView, "historical">>,
) {
  const ids = new Set(view.events.map((event) => event.id));
  if (
    ids.size !== view.events.length ||
    view.events.some((event) => !event.id?.trim()) ||
    (!view.historical &&
      view.events.some(
        (e) =>
          e.kind === "reversal" &&
          !view.events.some((other) => other.kind === "receipt" && other.id === e.movement),
      ))
  )
    return [];
  // After cancellation a confirmed amount can be refunded without reopening the balance.
  const held = balanceConfirmation(view);
  const net = BigInt(view.net) - (view.cancelled ? 0n : BigInt(held?.amount ?? 0));
  return view.events.flatMap((event) => {
    if (event.kind !== "receipt" && !(view.cancelled && event.id === held?.id)) return [];
    let left = BigInt(event.amount ?? 0);
    for (const other of view.events)
      if (other.kind === "reversal" && other.movement === event.id)
        left -= BigInt(other.amount ?? 0);
    if (left > net) left = net;
    return left > 0n ? [{ ...event, left }] : [];
  });
}

export function paymentBalance(total: bigint, net: bigint) {
  return { due: total > net ? total - net : 0n, credit: net > total ? net - total : 0n };
}

/**
 * Whether a copy of the document can ask for a payment: something is left to pay. Nothing is on a
 * cancelled order, and nobody knows it on a balance to verify. A document without a known total has a
 * copy, without any amount to pay, only while nothing was received.
 */
export function asksForPayment(
  view: Pick<PaymentView, "total" | "net" | "cancelled" | "balance">,
): boolean {
  if (view.cancelled || view.balance === "to_verify") return false;
  const net = BigInt(view.net);
  return view.total === null ? net === 0n : paymentBalance(BigInt(view.total), net).due > 0n;
}

export function instalments(amount: bigint, count: number) {
  if (!Number.isInteger(count) || count < 1 || count > 999 || amount < BigInt(count))
    throw new RangeError("Invalid instalments");
  const part = amount / BigInt(count);
  return { part, last: amount - part * BigInt(count - 1) };
}

export async function readPayments(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
  item: string,
) {
  return asViewer(pool, company, actor, async (client) => {
    const result = await client.query<{ value: PaymentView | null }>(
      "select weft.payment_view($1) as value",
      [item],
    );
    const view = result.rows[0]?.value ?? null;
    // Before 0203 a native entry never had a validated target, even on a
    // database old enough to have allowed extra fields in the request.
    if (view && !view.historical && !view.linkedReversals)
      for (const event of view.events) {
        if (event.kind !== "reversal") continue;
        event.movement = null;
        event.reason = null;
      }
    return view;
  });
}

/** An order that is still to be paid. */
export interface Receivable {
  /** The row of the ledger that holds its movements: one balance, one row. */
  root: string;
  item: string;
  latest: string;
  /** Null when the order has a label given at import instead. */
  number: string | null;
  label?: string;
  /** The total is known and nobody recorded its taxes. */
  taxesNotRecorded?: true;
  imported: boolean;
  /** An imported quote without an order, whose balance was declared. */
  quote?: true;
  /** The numbers of the imported orders that share this balance, when more than one does. */
  shared: string[] | null;
  /** The labels given at import, of the orders among them without a number. */
  sharedLabels?: string[];
  contact: string | null;
  name: string | null;
  /** Null when the order has more than one currency and its last revision has no amount. */
  total: string | null;
  net: string;
  currency: string | null;
  /** The currencies of an imported order that has more than one: its amounts have no sum. */
  currencies?: string[];
  day: string;
  /** The first instalment that is not covered yet. Null without an agreed date. */
  due: string | null;
  late: boolean;
  /** The number of instalments. */
  plan: number | null;
}
export type ReceivableCursor = Pick<Receivable, "due" | "day" | "root">;
/** An imported balance that nobody has confirmed yet: what is left to pay is not known. */
export type BalanceToVerify = Omit<Receivable, "due" | "late" | "plan">;
export type BalanceCursor = Pick<Receivable, "day" | "root">;
export interface Receivables {
  rows: Receivable[];
  next: ReceivableCursor | null;
  /** Of every order that the person can open, not of this page alone. */
  totals: { currency: string | null; due: string; orders: number }[];
  shops: { id: string; name: string }[];
  /** There may be orders that the person cannot open. */
  partial: boolean;
  /** Never in the rows or in the totals above. The count is of all of them. */
  toVerify: { rows: BalanceToVerify[]; next: BalanceCursor | null; count: number };
}

/** The orders that are still to be paid, 50 at a time: the oldest agreed date first. */
export async function readReceivables(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
  {
    shop = null,
    after = null,
    verify = null,
  }: {
    shop?: string | null;
    after?: ReceivableCursor | null;
    verify?: BalanceCursor | null;
  } = {},
): Promise<Receivables> {
  return asViewer(pool, company, actor, async (client) => {
    const result = await client.query<{
      value: Omit<Receivables, "next" | "toVerify"> & {
        toVerify?: Omit<Receivables["toVerify"], "next">;
      };
    }>("select weft.receivables($1,$2) as value", [
      shop,
      after || verify ? JSON.stringify({ ...after, ...(verify ? { verify } : {}) }) : null,
    ]);
    const found = result.rows[0]?.value;
    if (!found) throw new Error("Missing receivables");
    const rows = found.rows.slice(0, 50);
    const last = rows.at(-1);
    const next =
      found.rows.length > 50 && last ? { due: last.due, day: last.day, root: last.root } : null;
    // A database one version older has no balance to verify.
    const doubt = found.toVerify ?? { rows: [], count: 0 };
    const open = doubt.rows.slice(0, 50);
    const end = open.at(-1);
    const more = doubt.rows.length > 50 && end ? { day: end.day, root: end.root } : null;
    return { ...found, rows, next, toVerify: { rows: open, next: more, count: doubt.count } };
  });
}

/** A cancelled order with money that a person has still to give back. */
export interface Refund {
  imported?: boolean;
  root: string;
  item: string;
  latest: string;
  number: string;
  contact: string;
  name: string;
  net: string;
  currency: string | null;
  /** When the order was cancelled. */
  at: string;
}
export type RefundCursor = Pick<Refund, "at" | "root">;
export interface Refunds {
  rows: Refund[];
  next: RefundCursor | null;
  /** Of every such order that the person can open, not of this page alone. */
  totals: { currency: string | null; net: string; orders: number }[];
  shops: { id: string; name: string }[];
}

/** The money still to give back for cancelled orders, 50 at a time: the oldest cancellation first. */
export async function readRefunds(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
  { shop = null, after = null }: { shop?: string | null; after?: RefundCursor | null } = {},
): Promise<Refunds> {
  return asViewer(pool, company, actor, async (client) => {
    const { rows: ready } = await client.query<{ ready: boolean }>(
      "select to_regprocedure('weft.refunds_due(uuid,jsonb)') is not null as ready",
    );
    // A database one version older has no cancelled order.
    if (ready[0]?.ready !== true) return { rows: [], next: null, totals: [], shops: [] };
    const result = await client.query<{ value: Omit<Refunds, "next"> }>(
      "select weft.refunds_due($1,$2) as value",
      [shop, after && JSON.stringify(after)],
    );
    const found = result.rows[0]?.value;
    if (!found) throw new Error("Missing refunds");
    const rows = found.rows.slice(0, 50);
    const last = rows.at(-1);
    const next = found.rows.length > 50 && last ? { at: last.at, root: last.root } : null;
    return { ...found, rows, next };
  });
}

export async function postPayment(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
  item: string,
  request: string,
  data: PaymentInput & { confirmed: boolean },
) {
  await requireSalesBarrier();
  const entry = structuredClone(data);
  const view = await readPayments(pool, company, actor, item);
  if (!view || view.historical) throw new Error("Payment denied");
  const action =
    entry.kind === "account"
      ? "core.bank_account.added@1"
      : entry.kind === "archive"
        ? "core.bank_account.archived@1"
        : "core.payment.recorded@1";
  const target =
    action === "core.payment.recorded@1"
      ? { kind: "quote", id: view.lineage }
      : { kind: "company", id: company };
  return postEntry(pool, company, actor, action, target, { item, request, data: entry });
}

const BALANCE_ACTIONS: Partial<Record<string, string>> = {
  confirmation: "core.payment.balance_confirmed@1",
  withdrawal: "core.payment.balance_reopened@1",
};

/** A payment, the reversal of one, or a word on the balance itself, on an imported document. */
export async function postHistoricPayment(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
  item: string,
  request: string,
  data: HistoricPaymentInput & { confirmed: boolean },
) {
  await requireSalesBarrier();
  const entry = structuredClone(data);
  const view = await readPayments(pool, company, actor, item);
  // The same answer for an order that is not there and for one of another shop.
  if (!view?.contact) throw new Error("Payment denied");
  // Before 0203 an imported reversal already checks both limits but has no preview fields.
  if (entry.kind === "reversal" && !view.linkedReversals) delete entry.seen;
  const target = { kind: "contact", id: view.contact };
  const action = BALANCE_ACTIONS[entry.kind] ?? "core.payment.historic_recorded@1";
  return postEntry(pool, company, actor, action, target, {
    item,
    request,
    data: entry,
  });
}

async function postEntry(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  action: string,
  target: { kind: string; id: string },
  input: PaymentCall,
) {
  for (let retry = 0; ; retry++) {
    try {
      return await performAction<string>(pool, {
        companyId,
        actor,
        via: "web",
        action,
        target,
        input,
      });
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "P7901") || retry >= 20)
        throw error;
      await delay(Math.min(250, 10 * (retry + 1)));
    }
  }
}
