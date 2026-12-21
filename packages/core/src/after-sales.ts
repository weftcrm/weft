// SPDX-License-Identifier: AGPL-3.0-only
import { type Kind, operations, type State } from "@weft/plugin-after-sales";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { asViewer } from "./contacts.ts";
import { validateSourceKey, validateSourceTable } from "./import/map.ts";
import {
  hashImportToken,
  type ImportSessionCredentials,
  validateImportUuid,
} from "./import/session.ts";

export { AFTER_SALES } from "@weft/plugin-after-sales";

interface Event {
  author: string;
  at: string;
  state: State;
  reason?: string | null;
  assignee?: string | null;
  appointment?: string | null;
}
interface Queue {
  choices: {
    contact: string;
    name: string;
    site: string;
    order: string | null;
    number: string | null;
  }[];
  people: { id: string; name: string }[];
  cases: {
    id: string;
    name: string;
    site: string;
    number: string | null;
    kind: Kind;
    state: State;
    detail: string;
    zone: string;
    person: string | null;
    appointment: string | null;
    history: Event[];
    editable: boolean;
  }[];
}
export function readAfterSales(pool: pg.Pool, company: string, actor: PersonActor) {
  return asViewer(pool, company, actor, async (client) => {
    const queue = (await client.query<{ queue: Queue }>("select weft.after_sales_queue() as queue"))
      .rows[0]?.queue;
    if (!queue) throw new Error("Missing queue");
    return {
      ...queue,
      cases: queue.cases.map((row) => ({
        ...row,
        actions: row.editable ? operations(row.kind, row.state) : [],
      })),
    };
  });
}

export function changeAfterSales(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
  input: Record<string, unknown>,
) {
  return asViewer(
    pool,
    company,
    actor,
    async (client) =>
      (
        await client.query<{ id: string }>("select weft.after_sales_change($1) as id", [
          JSON.stringify(input),
        ])
      ).rows[0]?.id,
  );
}
export function importAfterSales(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
  session: ImportSessionCredentials,
  input: {
    sourceTable: string;
    sourceKey: string;
    site: string;
    contact: string;
    order?: string;
    kind: Kind;
    detail: string;
    history: readonly Event[];
  },
) {
  const { sourceTable, sourceKey, ...row } = input;
  return asViewer(pool, company, actor, async (client) => {
    const answer = (
      await client.query<{
        answer:
          | { outcome: "applied" | "skipped"; targetId: string; receiptId: string }
          | { outcome: "conflict" };
      }>("select weft.import_after_sales($1,$2,$3,$4,$5,$6) as answer", [
        validateImportUuid(session.sessionId, "sessionId"),
        hashImportToken(session.token),
        session.batchKey,
        validateSourceTable(sourceTable),
        validateSourceKey(sourceKey),
        JSON.stringify(row),
      ])
    ).rows[0]?.answer;
    if (!answer) throw new Error("Missing case receipt");
    return answer;
  });
}

export function afterSalesDay(pool: pg.Pool, company: string, actor: PersonActor, day: string) {
  return asViewer(
    pool,
    company,
    actor,
    async (client) =>
      (
        await client.query<{ id: string; name: string; local_time: string }>(
          "select * from weft.after_sales_day($1)",
          [day],
        )
      ).rows,
  );
}
