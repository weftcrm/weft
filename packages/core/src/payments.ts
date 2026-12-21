// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { asViewer } from "./contacts.ts";
import { requireSalesBarrier } from "./quote-gate.ts";

export type PaymentInput =
  | { kind: "account"; details: string }
  | { kind: "archive"; account: string }
  | { kind: "receipt" | "reversal"; amount: string; revision: string; account: string | null }
  | { kind: "plan"; count: number; revision: string };

export interface PaymentView {
  latest: string;
  number: string;
  total: string | null;
  currency: string | null;
  net: string;
  editable: boolean;
  owner: boolean;
  historical: boolean;
  source: unknown;
  accounts: { id: string; details: string; active: boolean }[];
  events: {
    id: string;
    kind: "receipt" | "reversal" | "plan" | "void";
    revision: string;
    amount: string;
    count: number | null;
    account: string | null;
    date: string;
  }[];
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
  return asViewer(pool, company, actor, async (client) => {
    const result = await client.query<{ id: string }>("select weft.post_payment($1,$2,$3) as id", [
      item,
      request,
      JSON.stringify(data),
    ]);
    return result.rows[0]?.id;
  });
}
