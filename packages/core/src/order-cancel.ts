// SPDX-License-Identifier: AGPL-3.0-only

// A person cancels an order, with a written reason. It cannot be undone, and it moves no money:
// what was received stays to give back until a person records the return.
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { ActionFailedError } from "./audit.ts";
import { asViewer } from "./contacts.ts";
import { performAction } from "./core-actions.ts";
import { ORDER_CANCELLED_REF } from "./quote-actions.ts";
import { requireSalesBarrier } from "./quote-gate.ts";
import { refusal, uuidOf } from "./quotes.ts";
import { requireSeenTrimmed } from "./unseen.ts";

/** What the cancellation does, for the confirmation of a person who may give it. */
export interface OrderCancellation {
  readonly order: string;
  readonly historical?: boolean;
  readonly unknown?: boolean;
  /** What was received and is to give back, in minor units. */
  readonly net: string;
  readonly currency: string | null;
  /** Deliveries that were not made. */
  readonly deliveries: number;
  /** Visits of a ticket that are on the agenda. */
  readonly visits: number;
  /** Who received a document of this order, and has to be told. */
  readonly suppliers: readonly string[];
  /** Something was delivered, so the order cannot be cancelled. */
  readonly delivered: boolean;
  /** The case of that delivery, or null when this person cannot open it. */
  readonly case: string | null;
  /** The digest of all of this. The confirmation gives it back. */
  readonly seen: string;
}

const PROBLEMS = ["none", "cancelled", "delivered", "changed", "reason"] as const;
export type OrderCancelProblem = (typeof PROBLEMS)[number];

export class OrderCancelError extends Error {
  readonly problem: OrderCancelProblem;

  constructor(problem: OrderCancelProblem) {
    super(`the cancellation of the order was refused: ${problem}`);
    this.name = "OrderCancelError";
    this.problem = problem;
  }
}

/** Null when this person cannot cancel the order, and when there is none to cancel. */
export async function readOrderCancellation(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quote: string,
): Promise<OrderCancellation | null> {
  const id = uuidOf(quote, "a quote");
  return asViewer(pool, companyId, actor, async (client) => {
    const { rows } = await client.query<{ ready: boolean }>(
      "select to_regprocedure('weft.order_cancel_view(uuid)') is not null as ready",
    );
    // A database one version older cancels nothing.
    if (rows[0]?.ready !== true) return null;
    const { rows: read } = await client.query<{ found: OrderCancellation | null }>(
      "select weft.order_cancel_view($1) as found",
      [id],
    );
    return read[0]?.found ?? null;
  });
}

/** Cancels the order that the person saw. `seen` is the digest of readOrderCancellation. */
export async function cancelOrder(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quote: string,
  input: { readonly seen: string; readonly reason: string },
): Promise<void> {
  const reason = requireSeenTrimmed(input.reason, "reason");
  if (!/^.{1,500}$/u.test(reason)) throw new OrderCancelError("reason");
  try {
    await requireSalesBarrier();
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: ORDER_CANCELLED_REF,
      target: { kind: "quote", id: uuidOf(quote, "a quote") },
      input: { seen: input.seen, reason },
    });
  } catch (error) {
    const cause: unknown = error instanceof ActionFailedError ? error.cause : error;
    if (cause instanceof Error && "code" in cause && cause.code === "P3943") {
      const problem = PROBLEMS.find((item) => "detail" in cause && item === cause.detail);
      throw new OrderCancelError(problem ?? "changed");
    }
    refusal(error);
  }
}
