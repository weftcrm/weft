// SPDX-License-Identifier: AGPL-3.0-only
// A business table for the tests of the action log and of row-level security.
//
// Since S10 the runtime role holds no privilege on weft.sites (migration 0011):
// sites are read and changed only through the functions of the business role.
// These tests need a table the runtime role writes directly, so they build one
// in a schema of their own, the way every business table is built: company_id,
// a unique (company_id, id), forced row-level security and the tenant policy,
// owned by the migrator. The runtime role may read, add and rename places; the
// jobs role may read them when asked.
//
// No migration grants these privileges, so the runtime check of createPool()
// refuses the roles that hold them. placesPool() checks each connection the
// same way and accepts these grants only.
import pg from "pg";
import {
  JOBS_ROLE,
  POOL_TIMEOUTS,
  RUNTIME_ROLE,
  runtimeConnectionProblems,
  UnsafeConnectionError,
} from "../../src/index.ts";

/** What the places give each role, as the runtime check names a grant. */
const PLACES_GRANTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  [RUNTIME_ROLE]: [
    "table weft_fixture.places: SELECT",
    "table weft_fixture.places: INSERT",
    "column weft_fixture.places.name: UPDATE",
  ],
  [JOBS_ROLE]: ["table weft_fixture.places: SELECT"],
});

/** Creates weft_fixture.places in the database of `admin`; the jobs role reads it when `jobs`. */
export async function createPlaces(
  admin: pg.ClientBase,
  { jobs = false }: { jobs?: boolean } = {},
): Promise<void> {
  await admin.query(`
    create schema weft_fixture authorization weft_migrator;
    set role weft_migrator;
    create table weft_fixture.places (
      company_id uuid not null references weft.companies (id),
      id uuid not null default gen_random_uuid() primary key,
      name text not null,
      created_at timestamptz not null default now(),
      constraint places_company_id_id_key unique (company_id, id),
      constraint places_name_not_blank check (btrim(name) <> '')
    );
    alter table weft_fixture.places enable row level security;
    alter table weft_fixture.places force row level security;
    create policy places_tenant on weft_fixture.places
      using (company_id = weft.current_company_id())
      with check (company_id = weft.current_company_id());
    grant usage on schema weft_fixture to weft_runtime;
    grant select, insert on weft_fixture.places to weft_runtime;
    grant update (name) on weft_fixture.places to weft_runtime;
    reset role;
  `);
  if (jobs) {
    await admin.query(`
      set role weft_migrator;
      grant usage on schema weft_fixture to weft_jobs;
      grant select on weft_fixture.places to weft_jobs;
      reset role;
    `);
  }
}

/**
 * A pool of `role` (the runtime role by default) as createPool() makes it, whose
 * connections must pass the same runtime check, except for the grants of the
 * places.
 */
export function placesPool(connectionString: string, role: string = RUNTIME_ROLE): pg.Pool {
  const allowed = new Set(
    (PLACES_GRANTS[role] ?? []).map(
      (grant) => `the role holds ${grant}, which no migration grants`,
    ),
  );
  const pool = new pg.Pool({
    connectionString,
    max: 10,
    application_name: "weft",
    connectionTimeoutMillis: POOL_TIMEOUTS.connectionTimeoutMillis,
    statement_timeout: POOL_TIMEOUTS.statementTimeoutMillis,
    query_timeout: POOL_TIMEOUTS.queryTimeoutMillis,
    onConnect: async (client) => {
      const problems = (await runtimeConnectionProblems(client, role)).filter(
        (problem) => !allowed.has(problem),
      );
      if (problems.length > 0) throw new UnsafeConnectionError(role, problems);
    },
  });
  // A connection that fails while idle is replaced by the pool; the tests that
  // stop the server expect it.
  pool.on("error", () => undefined);
  return pool;
}
