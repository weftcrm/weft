// SPDX-License-Identifier: AGPL-3.0-only
// What a migration does to the rows of the tables that were there before it. Counting rows is not
// enough: a table emptied and filled again has as many as before, and the counters of PostgreSQL do
// not count a TRUNCATE. So three things are looked at, on the copy where the approval is planned:
//
// - the statements: a trigger on each table notes INSERT, UPDATE, DELETE and TRUNCATE, also when
//   they find no row here, because a real installation can have some;
// - the file of the table, which changes with a TRUNCATE, with a rewrite by ALTER TABLE and when a
//   table is dropped and created again under its name;
// - each row: its place and version, and the values of the columns it had.
import type pg from "pg";
import type { Touched } from "./plan.ts";

type Database = Pick<pg.ClientBase, "query">;

/** The schema and the triggers of the watch. They are in no snapshot, and go away at the end. */
export const WATCH = "return_watch";
const START = `
  create schema ${WATCH};
  create table ${WATCH}.statements ("table" text, statement text);
  create function ${WATCH}.note() returns trigger language plpgsql security definer
    set search_path = '' as $$
  begin
    insert into ${WATCH}.statements values (format('%I.%I', tg_table_schema, tg_table_name), tg_op);
    return null;
  end $$;
  do $$
  declare
    path text;
  begin
    for path in select format('%I.%I', nspname, relname) from pg_class c
        join pg_namespace s on s.oid = relnamespace
       where nspname like 'weft%' and relkind in ('r', 'p') loop
      execute format('create trigger ${WATCH} before insert or update or delete or truncate on %s
        for each statement execute function ${WATCH}.note()', path);
      execute format('alter table %s enable always trigger ${WATCH}', path);
    end loop;
  end $$`;
const TABLES = `
  select format('%I.%I', nspname, relname) as "table", c.oid || ':' || relfilenode as file,
         array(select quote_ident(attname) from pg_attribute
                where attrelid = c.oid and attnum > 0 and not attisdropped order by attnum) as columns
    from pg_class c join pg_namespace s on s.oid = relnamespace
   where nspname like 'weft%' and relkind in ('r', 'm') order by 1`;

// The runner writes these two after every migration, whatever it does. Its own entry is no news,
// and in the other one only a real change counts.
const HISTORY = "weft_meta.schema_migrations";
const PLUGINS = "weft_meta.official_plugins";

interface Table {
  file: string;
  columns: string[];
  /** The values of each row, by its place and version. */
  rows: Map<string, string>;
}

async function tables(db: Database, before?: ReadonlyMap<string, Table>) {
  const all = new Map<string, Table>();
  const { rows } = await db.query<{ table: string; file: string; columns: string[] }>(TABLES);
  for (const { table, file, columns } of rows) {
    // Only the columns the table had: a new one is not a change to what was there.
    const known = before?.get(table)?.columns.filter((name) => columns.includes(name)) ?? columns;
    const found = await db.query<{ place: string; value: string }>(
      `select ctid || ':' || xmin as place, md5(row(${known.join(", ")})::text) as value from ${table}`,
    );
    all.set(table, {
      file,
      columns,
      rows: new Map(found.rows.map(({ place, value }) => [place, value])),
    });
  }
  return all;
}

export function compare(before: Table, after: Table | undefined, statements: string[]): Touched {
  const left = new Map<string, number>();
  for (const value of after?.rows.values() ?? []) left.set(value, (left.get(value) ?? 0) + 1);
  let lost = 0;
  for (const value of before.rows.values()) {
    const count = left.get(value) ?? 0;
    if (count) left.set(value, count - 1);
    else lost++;
  }
  return {
    statements,
    anew: after?.file !== before.file,
    moved: [...before.rows.keys()].filter((place) => !after?.rows.has(place)).length,
    rows: before.rows.size,
    lost,
    more: (after?.rows.size ?? 0) - before.rows.size,
  };
}

/** Runs `work`, one migration, and says what it did to each table that was there. */
export async function watch(db: Database, work: () => Promise<unknown>) {
  const before = await tables(db);
  await db.query(START);
  try {
    await work();
    const { rows } = await db.query<{ table: string; statement: string }>(
      `select distinct "table", statement from ${WATCH}.statements order by 1, 2`,
    );
    const after = await tables(db, before);
    const touched: Record<string, Touched> = {};
    for (const [table, was] of before) {
      const ran = rows.filter((row) => row.table === table).map(({ statement }) => statement);
      const found = compare(was, after.get(table), table === PLUGINS ? ["by the runner"] : ran);
      if (table === HISTORY && !found.anew && !found.moved) continue;
      if (table === PLUGINS && !found.lost && !found.more) continue;
      if (found.statements.length || found.anew || found.moved || found.more)
        touched[table] = found;
    }
    return touched;
  } finally {
    await db.query(`drop schema ${WATCH} cascade`);
  }
}
