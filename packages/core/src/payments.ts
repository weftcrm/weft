// SPDX-License-Identifier: AGPL-3.0-only
import { setTimeout as delay } from "node:timers/promises";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { asViewer } from "./contacts.ts";
import { performAction } from "./core-actions.ts";
import { requireSalesBarrier } from "./quote-gate.ts";

export type PaymentInput =
  | { kind: "account"; details: string }
  | { kind: "archive"; account: string }
  | { kind: "receipt" | "reversal"; amount: string; revision: string; account: string | null }
  | { kind: "plan"; count: number; revision: string };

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
  for (let retry = 0; ; retry++) {
    try {
      return await performAction<string>(pool, {
        companyId: company,
        actor,
        via: "web",
        action,
        target,
        input: { item, request, data: entry },
      });
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "P7901") || retry >= 20)
        throw error;
      await delay(Math.min(250, 10 * (retry + 1)));
    }
  }
}
