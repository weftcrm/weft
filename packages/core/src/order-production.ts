// SPDX-License-Identifier: AGPL-3.0-only

// The parts of a signed line that were left open for production. A person fills them on the order,
// one at a time, and writes who confirmed the choice. The signed document never changes.
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { asViewer } from "./contacts.ts";
import { performAction } from "./core-actions.ts";
import { ORDER_COMPLETED_REF, QUOTE_LINE_COMPLETED_REF } from "./quote-actions.ts";
import { requireSalesBarrier } from "./quote-gate.ts";
import { type LineLabel, QuoteInputError, refusal, uuidOf } from "./quotes.ts";
import { requireSeenTrimmed } from "./unseen.ts";

export const CONFIRMATION_WAYS = ["in_person", "phone", "email", "message"] as const;
export type ConfirmationWay = (typeof CONFIRMATION_WAYS)[number];

/** A field of an open part, with only the choices that the card allows for this line. */
export type PartField = {
  readonly key: string;
  readonly name: LineLabel;
  readonly required: boolean;
} & (
  | { readonly values: Readonly<Record<string, LineLabel>> }
  | { readonly min: number; readonly max: number }
);

export interface WaitingPart {
  readonly line: string;
  readonly position: number;
  readonly part: string;
  readonly name: LineLabel;
  /** Null for a person who cannot complete the part now. */
  readonly fields: readonly PartField[] | null;
  /** Why the card cannot be read now: its plugin is off, damaged or changed. */
  readonly problem: string | null;
}

/** The seller's note of a confirmation. It is not a signature. */
export interface FilledPart {
  readonly revision: number;
  readonly position: number;
  readonly name: LineLabel;
  readonly text: LineLabel;
  readonly by: string;
  readonly via: ConfirmationWay;
  /** The day of the confirmation, as YYYY-MM-DD. */
  readonly on: string;
  readonly at: string;
  readonly writer: string | null;
}

export interface OrderProduction {
  /** The latest revision of the order, or null when there is none. */
  readonly order: string | null;
  readonly canComplete: boolean;
  /** The days that a confirmation may have: from the acceptance to today. Null for a draft. */
  readonly window: { readonly from: string; readonly to: string } | null;
  readonly waiting: readonly WaitingPart[];
  readonly filled: readonly FilledPart[];
}

/** Null for a person who may not read the quote, and on a database one version older. */
export async function readOrderProduction(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quote: string,
): Promise<OrderProduction | null> {
  const id = uuidOf(quote, "a quote");
  return asViewer(pool, companyId, actor, async (client) => {
    const { rows } = await client.query<{ ready: boolean }>(
      "select to_regprocedure('weft.order_production(uuid)') is not null as ready",
    );
    if (rows[0]?.ready !== true) return null;
    const sql = "select weft.order_production($1) as found";
    const { rows: read } = await client.query<{ found: OrderProduction | null }>(sql, [id]);
    return read[0]?.found ?? null;
  });
}

/** The fields of one part. The database takes nothing else of the line. */
export interface PartChoice {
  readonly line: string;
  readonly part: string;
  readonly values: Readonly<Record<string, string | number>>;
}

export interface PartCompletion extends PartChoice {
  readonly quote: string;
  /** The revision of the order that the person saw. */
  readonly order: string;
  readonly confirmedBy: string;
  readonly via: string;
  readonly on: string;
}

/** Fills one part in a new revision of the order, and gives its identifier. */
export async function completeOrderPart(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  completion: PartCompletion,
): Promise<string> {
  try {
    const { quote, order, line, part, values, via, on } = completion;
    if (/\p{Cc}/u.test(completion.confirmedBy.trim())) throw new QuoteInputError("invalid name");
    const confirmedBy = requireSeenTrimmed(completion.confirmedBy, "confirmed");
    if (!/^.{1,120}$/u.test(confirmedBy)) throw new QuoteInputError("invalid name");
    if (!CONFIRMATION_WAYS.some((way) => way === via)) throw new QuoteInputError("invalid way");
    const day = new Date(`${on}T00:00:00Z`);
    if (
      !/^\d{4}-\d\d-\d\d$/.test(on) ||
      Number.isNaN(day.getTime()) ||
      day.toISOString().slice(0, 10) !== on
    )
      throw new QuoteInputError("invalid date");
    await requireSalesBarrier();
    return await performAction<string>(pool, {
      companyId,
      actor,
      via: "web",
      action: ORDER_COMPLETED_REF,
      target: { kind: "quote", id: uuidOf(quote, "a quote") },
      input: {
        order: uuidOf(order, "an order"),
        line: uuidOf(line, "a line"),
        part,
        values,
        confirmedBy,
        via,
        on,
      },
    });
  } catch (error) {
    refusal(error);
  }
}

/** Fills one part of a line of a draft. No customer has signed it, so nobody confirms it. */
export async function completeQuoteLinePart(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  { quote, line, part, values }: PartChoice & { readonly quote: string },
): Promise<void> {
  try {
    await requireSalesBarrier();
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: QUOTE_LINE_COMPLETED_REF,
      target: { kind: "quote", id: uuidOf(quote, "a quote") },
      input: { line: uuidOf(line, "a line"), part, values },
    });
  } catch (error) {
    refusal(error);
  }
}
