// SPDX-License-Identifier: AGPL-3.0-only
import { type Candidate, callsToday } from "@weft/plugin-active-customers";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { asViewer } from "./contacts.ts";
import { withCompany } from "./context.ts";

export { ACTIVE_CUSTOMERS } from "@weft/plugin-active-customers";

const PAGE_SIZE = 200;

export function readCallsToday(pool: pg.Pool, company: string, actor: PersonActor, page = 1) {
  if (!Number.isSafeInteger(page) || page < 1 || page > 9_999_999)
    throw new RangeError("Invalid call page");
  return asViewer(pool, company, actor, async (client) => {
    const { rows } = await client.query<Candidate>("select * from weft.calls_today($1)", [
      (page - 1) * PAGE_SIZE,
    ]);
    return { rows: callsToday(rows.slice(0, PAGE_SIZE)), hasNext: rows.length > PAGE_SIZE };
  });
}

export function refreshCalls(pool: pg.Pool, company: string) {
  return withCompany(pool, company, async (client) => {
    const check = await client.query(
      "select to_regprocedure('weft.refresh_calls()') is not null as ready",
    );
    if (!check.rows[0]?.ready) return false;
    return (await client.query<{ changed: boolean }>("select weft.refresh_calls() as changed"))
      .rows[0]?.changed;
  });
}
