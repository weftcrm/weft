// SPDX-License-Identifier: AGPL-3.0-only
import { setTimeout as delay } from "node:timers/promises";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { asViewer } from "./contacts.ts";
import { performAction } from "./core-actions.ts";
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
export type PaymentInput =
  | { kind: "account"; details: string }
  | { kind: "archive"; account: string }
  | ({ kind: "receipt" | "reversal"; account: string | null } & Moved)
  | { kind: "plan"; count: number; revision: string };
/** A reversal on an imported order undoes one payment, and says why. */
export type HistoricPaymentInput =
  | ({ kind: "receipt" } & Moved)
  | ({ kind: "reversal"; movement: string; reason: ReversalReason } & Moved);

export interface PaymentView {
  lineage: string;
  latest: string;
  number: string;
  total: string | null;
  currency: string | null;
  net: string;
  editable: boolean;
  owner: boolean;
  historical: boolean;
  /** Today in the shop. */
  today: string | null;
  /** The contact whose history names a payment on an imported order. */
  contact: string | null;
  /** The numbers of the imported orders that share this one balance, when more than one does. */
  shared: string[] | null;
  source: unknown;
  accounts: { id: string; details: string; active: boolean }[];
  events: {
    id: string;
    kind: "receipt" | "reversal" | "plan" | "void";
    author: string | null;
    number: string;
    revisionNumber: number;
    revision: string;
    amount: string;
    count: number | null;
    account: string | null;
    date: string;
    means: PaymentMeans | null;
    paidOn: string | null;
    movement: string | null;
    reason: ReversalReason | null;
  }[];
}

/** The payments of an imported order that a reversal can still undo, with what is left of each. */
export function reversiblePayments(view: Pick<PaymentView, "events" | "net">) {
  const net = BigInt(view.net);
  return view.events.flatMap((event) => {
    if (event.kind !== "receipt") return [];
    let left = BigInt(event.amount);
    for (const other of view.events)
      if (other.kind === "reversal" && other.movement === event.id) left -= BigInt(other.amount);
    if (left > net) left = net;
    return left > 0n ? [{ ...event, left }] : [];
  });
}

export function paymentBalance(total: bigint, net: bigint) {
  return { due: total > net ? total - net : 0n, credit: net > total ? net - total : 0n };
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
    return result.rows[0]?.value ?? null;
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

/** A payment, or the reversal of one, on an imported order. */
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
  const target = { kind: "contact", id: view.contact };
  return postEntry(pool, company, actor, "core.payment.historic_recorded@1", target, {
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
