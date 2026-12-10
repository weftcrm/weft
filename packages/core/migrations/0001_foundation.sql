-- SPDX-License-Identifier: AGPL-3.0-only
-- Foundation: the weft schema, who may use it, and the tenant context.
--
-- Runs as weft_migrator, which owns the database and every object created here.
-- The runtime roles (weft_runtime, weft_jobs) get only the privileges granted
-- explicitly in migrations; no migration grants anything to PUBLIC.

-- Nobody creates objects in the public schema.
revoke create on schema public from public;

-- Business tables live in the weft schema.
create schema weft;
revoke all on schema weft from public;
grant usage on schema weft to weft_runtime, weft_jobs;

-- The runtime roles may read which migrations ran (for the status page).
-- The migration runner creates weft_meta before it applies the first migration.
grant usage on schema weft_meta to weft_runtime, weft_jobs;
grant select on weft_meta.schema_migrations to weft_runtime, weft_jobs;

-- The company of the current transaction. The data layer sets it with
-- set_config('weft.company_id', <uuid>, true), which lasts only until the end of
-- the transaction. Without it the function returns null, and the row-level
-- security policies, which compare against it, match no row. A value that is not
-- a uuid makes the query fail. Every function and type is schema-qualified
-- (nullif is syntax, not a function), so the caller's search_path cannot change
-- what the function reads.
create function weft.current_company_id() returns pg_catalog.uuid
  language sql
  stable
  parallel safe
  as $$ select nullif(pg_catalog.current_setting('weft.company_id', true), '')::pg_catalog.uuid $$;

revoke all on function weft.current_company_id() from public;
grant execute on function weft.current_company_id() to weft_runtime, weft_jobs;
