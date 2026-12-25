// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";

/**
 * Keeps a copy of every row of a test database, and gives back the function that restores it, as
 * a backup would: rows that came later are gone, and no trigger runs. Only for the tests of what
 * happens after a restore.
 */
export async function archive(admin: pg.Client): Promise<() => Promise<void>> {
  const { rows: tables } = await admin.query<{ name: string; copy: string; columns: string }>(
    `select format('%I.%I',n.nspname,c.relname) as name, format('archive.%I',n.nspname||'.'||c.relname) as copy,
            string_agg(quote_ident(a.attname),',' order by a.attnum) as columns
       from pg_class c join pg_namespace n on n.oid=c.relnamespace join pg_attribute a on a.attrelid=c.oid
      where n.nspname in ('weft','weft_auth') and c.relkind='r' and a.attnum>0 and not a.attisdropped
        and a.attgenerated='' group by 1,2`,
  );
  await admin.query("drop schema if exists archive cascade; create schema archive");
  await admin.query(
    tables
      .map(({ name, copy, columns }) => `create table ${copy} as select ${columns} from ${name}`)
      .join(";"),
  );
  return async () => {
    await admin.query("begin");
    try {
      await admin.query("set local session_replication_role='replica'");
      await admin.query(tables.map(({ name }) => `delete from ${name}`).join(";"));
      await admin.query(
        tables
          .map(
            ({ name, copy, columns }) =>
              `insert into ${name}(${columns}) overriding system value select ${columns} from ${copy}`,
          )
          .join(";"),
      );
      await admin.query("commit");
    } catch (error) {
      await admin.query("rollback");
      throw error;
    }
  };
}
