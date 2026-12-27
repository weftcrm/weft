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
  corrected?: boolean | null;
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
    /** Of an imported order without a number. */
    label?: string | null;
  }[];
  cases: {
    people: { id: string; name: string }[];
    id: string;
    name: string;
    site: string;
    number: string | null;
    /** Of an imported order without a number. */
    label?: string | null;
    kind: Kind;
    state: State;
    detail: string;
    zone: string;
    person: string | null;
    appointment: string | null;
    history: (Omit<Event, "author"> & { author: string | null })[];
    editable: boolean;
  }[];
}
export function readAfterSales(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
  options: {
    closed?: boolean;
    page?: number;
    search?: string;
    choicePage?: number;
    focus?: string;
  } = {},
) {
  return asViewer(pool, company, actor, async (client) => {
    const queue = (
      await client.query<{ queue: Queue }>(
        "select weft.after_sales_queue($1,$2,$3,$4,$5) as queue",
        [
          options.closed ?? false,
          25 * ((options.page ?? 1) - 1),
          options.search ?? null,
          50 * ((options.choicePage ?? 1) - 1),
          options.focus ?? null,
        ],
      )
    ).rows[0]?.queue;
    if (!queue) throw new Error("Missing queue");
    return {
      choices: queue.choices.slice(0, 50),
      moreChoices: queue.choices.length > 50,
      hasNext: queue.cases.length > 25,
      cases: queue.cases.slice(0, 25).map((row) => ({
        ...row,
        actions: row.editable ? operations(row.kind, row.state) : [],
      })),
    };
  });
}

export async function changeAfterSales(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
  input: Record<string, unknown>,
) {
  const id = await asViewer(
    pool,
    company,
    actor,
    async (client) =>
      (
        await client.query<{ id: string | null }>("select weft.after_sales_change($1) as id", [
          JSON.stringify(input),
        ])
      ).rows[0]?.id,
  );
  // Refusals commit their audit fact before the caller sees an error.
  if (!id) throw new Error("Case change refused");
  return id;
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

/** The visits of one day: of the reader, or of everybody in one shop with the colleague's name. */
export function afterSalesDay(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
  day: string,
  shop: string | null = null,
) {
  return asViewer(
    pool,
    company,
    actor,
    async (client) =>
      (
        await client.query<{
          id: string;
          name: string;
          local_time: string;
          colleague?: string | null;
        }>(`select * from weft.after_sales_day($1${shop ? ", $2" : ""})`, [
          day,
          ...(shop ? [shop] : []),
        ])
      ).rows,
  );
}
