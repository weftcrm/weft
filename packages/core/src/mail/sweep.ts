// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";
import { withCompany } from "../context.ts";

import { collectWhatsAppMedia } from "../whatsapp.ts";
export async function sweepMail(pool: pg.Pool, company: string) {
  const media = await withCompany(pool, company, async (client) => {
    const ready = await client.query(
      "select to_regprocedure('weft.mail_sweep()') is not null as ok",
    );
    if (ready.rows[0]?.ok) await client.query("select weft.mail_sweep()");
    return (
      await client.query(
        "select to_regprocedure('weft.wa_worker(uuid,bytea,text,text)') is not null as ok",
      )
    ).rows[0]?.ok;
  });
  if (media) await collectWhatsAppMedia(pool, company);
}
