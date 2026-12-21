// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";
import { withCompany } from "../context.ts";

export function sweepMail(pool: pg.Pool, company: string) {
  return withCompany(pool, company, async (client) => {
    const ready = await client.query(
      "select to_regprocedure('weft.mail_sweep()') is not null as ok",
    );
    if (ready.rows[0]?.ok) await client.query("select weft.mail_sweep()");
  });
}
