// SPDX-License-Identifier: AGPL-3.0-only
// What the status page shows about the database, read through the connection the
// app really uses (weft_runtime in production):
// - the PostgreSQL major version;
// - how many of the migrations this code ships the database has applied, with the
//   same name and checksum;
// - whether row-level security protects the business tables against this
//   connection: every table in the weft schema has it enabled and forced, the
//   connected role does not own a table (and cannot act as an owner), and neither
//   the session role nor the current role is, or can become, a superuser or a role
//   with BYPASSRLS.
import type pg from "pg";
import { MIGRATIONS, type MigrationEntry } from "./manifest.ts";
import { missingFunctions } from "./session.ts";

export interface DatabaseStatus {
  postgresMajor: number;
  migrations: {
    /** Shipped migrations the database applied, with matching name and checksum. */
    applied: number;
    /** Migrations this code ships. */
    total: number;
    /** All shipped migrations applied, and nothing else. */
    upToDate: boolean;
  };
  rowLevelSecurity: {
    /** Tables in the weft schema. */
    tables: number;
    /** Of those, tables with row-level security enabled and forced, not owned by this role. */
    protectedTables: number;
    /** The connection can bypass row-level security. */
    roleCanBypass: boolean;
    /** At least one table, every table protected, and no bypass. */
    active: boolean;
  };
  /** Functions this code needs: absent from the database, or without their grant. */
  functions: Awaited<ReturnType<typeof missingFunctions>>;
}

type Queryable = Pick<pg.ClientBase, "query">;

/** Errors that mean "this connection cannot see any migration record yet". */
const NO_RECORDS = new Set([
  "42P01", // undefined_table: the runner never ran
  "3F000", // invalid_schema_name
  "42501", // insufficient_privilege: the first migration, which grants access, did not run
]);

export async function readDatabaseStatus(
  db: Queryable,
  shipped: readonly MigrationEntry[] = MIGRATIONS,
): Promise<DatabaseStatus> {
  const version = await db.query<{ server_version_num: string }>("show server_version_num");
  const postgresMajor = Math.floor(Number(version.rows[0]?.server_version_num) / 10000);

  let recorded: { version: number; name: string; checksum: string }[] = [];
  try {
    const result = await db.query<{ version: number; name: string; checksum: string }>(
      "select version, name, checksum from weft_meta.schema_migrations order by version",
    );
    recorded = result.rows;
  } catch (error) {
    if (!NO_RECORDS.has((error as { code?: string }).code ?? "")) throw error;
  }
  const applied = shipped.filter((entry) =>
    recorded.some(
      (row) =>
        row.version === entry.version && row.name === entry.name && row.checksum === entry.checksum,
    ),
  ).length;

  const tables = await db.query<{ tables: number; protected_tables: number }>(
    `select count(*)::int as tables,
            (count(*) filter (
              where c.relrowsecurity and c.relforcerowsecurity
                and not pg_catalog.pg_has_role(current_user, c.relowner, 'MEMBER')
            ))::int as protected_tables
       from pg_catalog.pg_class c
       join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'weft' and c.relkind in ('r', 'p')`,
  );
  const bypass = await db.query<{ can_bypass: boolean }>(
    `select exists (
       select 1 from pg_catalog.pg_roles r
        where (r.rolsuper or r.rolbypassrls)
          and (pg_catalog.pg_has_role(current_user, r.oid, 'MEMBER')
               or pg_catalog.pg_has_role(session_user, r.oid, 'MEMBER'))
     ) as can_bypass`,
  );
  const tableCount = tables.rows[0]?.tables ?? 0;
  const protectedTables = tables.rows[0]?.protected_tables ?? 0;
  const roleCanBypass = bypass.rows[0]?.can_bypass ?? true;

  return {
    postgresMajor,
    migrations: {
      applied,
      total: shipped.length,
      upToDate: applied === shipped.length && recorded.length === shipped.length,
    },
    rowLevelSecurity: {
      tables: tableCount,
      protectedTables,
      roleCanBypass,
      active: tableCount > 0 && protectedTables === tableCount && !roleCanBypass,
    },
    functions: await missingFunctions(db),
  };
}
