// SPDX-License-Identifier: AGPL-3.0-only
// The database roles of Weft and the admin step that creates them.
//
// - weft_migrator owns the database and business objects, and applies migrations.
// - weft_runtime is what the app connects as for sign-in and setup: Better Auth's
//   tables, the install code, the first owner and the second factor.
// - weft_jobs is what background jobs connect as (from S04).
// - weft_business is what the app connects as to read and change business data
//   for a person (from S10). It holds no privilege on any table, and cannot read
//   the sign-in tables: it reaches data only through functions that answer for
//   the person whose session the transaction proved (migration 0011).
//
// - weft_assistant runs selected functions for a delegated person.
// - weft_indexer owns only the disposable index build table and its indexes.
//   The migrator can SET ROLE to transfer that ownership during installation.
// None of the logins is a superuser or has BYPASSRLS, CREATEDB, CREATEROLE or
// REPLICATION. The four ordinary runtime roles are members of no role and own
// nothing, so forced row-level security binds every query they make.
//
// Provisioning needs a superuser connection: that is the only bootstrap Weft
// supports and tests. The app never holds one. Provisioning refuses to reuse an
// existing role that is a member of another role, or a runtime role that owns
// something or holds privileges outside the Weft databases (databases owned by
// weft_migrator), or more than CONNECT on a Weft database. It never repairs such a
// role: an operator must look at it. Privileges inside a Weft database are checked
// by the runtime connection check (session.ts) on every new connection.
//
// Roles are created without a password: the install script sets passwords on the
// target (S13), and local and CI servers trust local connections.
import pg from "pg";

/** Exclusive while migrating, shared for the lifetime of a return connection. */
export const MIGRATION_LOCK = "weft.migrations";
export const MIGRATOR_ROLE = "weft_migrator";
export const RUNTIME_ROLE = "weft_runtime";
export const JOBS_ROLE = "weft_jobs";
export const ASSISTANT_ROLE = "weft_assistant";
export const BUSINESS_ROLE = "weft_business";
export const INDEXER_ROLE = "weft_indexer";

export const ROLES = [
  MIGRATOR_ROLE,
  RUNTIME_ROLE,
  JOBS_ROLE,
  BUSINESS_ROLE,
  INDEXER_ROLE,
  ASSISTANT_ROLE,
] as const;

/** The schema of the sign-in tables (users, accounts, sessions), outside the tenant schema weft. */
export const AUTH_SCHEMA = "weft_auth";
export type WeftRole = (typeof ROLES)[number];

/**
 * Provisioning uses the Weft names. Tests pass separate names to check
 * unsafe roles without touching other tests' shared roles.
 */
export interface RoleNames {
  migrator: string;
  runtime: string;
  jobs: string;
  business: string;
  assistant?: string;
  indexer?: string;
}

export const WEFT_ROLE_NAMES: Readonly<RoleNames> = Object.freeze({
  migrator: MIGRATOR_ROLE,
  runtime: RUNTIME_ROLE,
  jobs: JOBS_ROLE,
  business: BUSINESS_ROLE,
  assistant: ASSISTANT_ROLE,
  indexer: INDEXER_ROLE,
});

function roleNames(names: RoleNames): string[] {
  const ordinary = [names.migrator, names.runtime, names.jobs, names.business];
  if (names.assistant) ordinary.push(names.assistant);
  return names.indexer === undefined ? ordinary : [...ordinary, names.indexer];
}

/** Role attributes, asserted on every provisioning run. */
const ATTRIBUTES = "LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT";

/** Key of the advisory lock that serialises concurrent provisioning runs. */
const PROVISION_LOCK = "weft.provision";

/**
 * Advisory locks belong to one database, and roles belong to the whole cluster.
 * Every provisioning run takes the lock in this database when the server lets
 * the admin connection reach it. A managed or self-hosted server can name the
 * maintenance database differently, or refuse the connection: then the lock
 * stays on the caller connection, as before, and provisioning still runs.
 */
const SHARED_LOCK_DATABASE = "postgres";

const DATABASE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

const DUPLICATE_OBJECT = "42710";

/**
 * Everything that makes the existing roles unsafe to reuse, across the whole server.
 * pg_shdepend records, for every database, which objects a role owns ('o') and on
 * which objects it holds privileges or appears in a policy (the other types).
 * $1 is the migrator, $2 through $4 the ordinary runtime roles, and $5 the
 * index owner. $6 is the assistant. Shared catalogs give
 * object counts in other databases. In the current DB check the names too.
 */
const ROLE_PROBLEMS = `
  with weft as (
    select oid, rolname from pg_catalog.pg_roles where rolname in ($1, $2, $3, $4, $5, $6)
  ), runtime as (
    select oid, rolname from weft where rolname in ($2, $3, $4, $5, $6)
  ), weft_databases as (
    select d.oid from pg_catalog.pg_database d
      join pg_catalog.pg_roles o on o.oid = d.datdba
     where o.rolname = $1
  ), local_database as (
    select oid from pg_catalog.pg_database where datname = current_database()
  ), dependencies as (
    select r.rolname, d.deptype, d.dbid, d.classid, d.objid, db.datname,
      count(*) filter (where d.deptype = 'o') over (partition by r.rolname,d.dbid) as owned
      from pg_catalog.pg_shdepend d
      join runtime r on r.oid = d.refobjid
      left join pg_catalog.pg_database db on db.oid = d.dbid
     where d.refclassid = 'pg_catalog.pg_authid'::pg_catalog.regclass
  )
  select pg_catalog.format('%s is a member of %s', r.rolname, g.rolname) as problem
    from pg_catalog.pg_auth_members m
    join weft r on r.oid = m.member
    join pg_catalog.pg_roles g on g.oid = m.roleid
    where not (r.rolname = $1 and g.rolname = coalesce($5,'') and m.set_option
               and not m.inherit_option and not m.admin_option)
  union all
  select pg_catalog.format('%s owns %s object(s) %s', rolname, count(*),
           case when dbid = 0 then 'shared by the whole server, such as a database'
                else pg_catalog.format('in database "%s"', datname) end)
    from dependencies
   where deptype = 'o'
     and not (dbid in (select oid from weft_databases) and rolname = coalesce($5,'')
       and classid = 'pg_catalog.pg_class'::regclass and owned = 1
       and (dbid <> (select oid from local_database) or exists (
         select from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
          where c.oid = objid and c.relname = 'keys' and c.relkind = 'r' and n.nspname = 'weft_index'
       )))
   group by rolname, dbid, datname
  union all
  select pg_catalog.format('%s holds privileges %s', rolname,
           case when dbid = 0 then 'on an object shared by the whole server'
                else pg_catalog.format('in database "%s", which is not a Weft database', datname) end)
    from dependencies
   where deptype <> 'o'
     and case when dbid = 0
              then not (classid = 'pg_catalog.pg_database'::pg_catalog.regclass
                        and objid in (select oid from weft_databases))
              else dbid not in (select oid from weft_databases) end
   group by rolname, dbid, datname
  union all
  select pg_catalog.format('%s has %s%s on database "%s"', r.rolname, a.privilege_type,
           case when a.is_grantable then ' with grant option' else '' end, db.datname)
    from pg_catalog.pg_database db
   cross join lateral pg_catalog.aclexplode(db.datacl) a
    join runtime r on r.oid = a.grantee
   where db.oid in (select oid from weft_databases)
     and (a.privilege_type <> 'CONNECT' or a.is_grantable)
   order by 1`;

/** Refuses an admin connection that is not a superuser. */
async function assertSuperuser(admin: pg.ClientBase): Promise<void> {
  const result = await admin.query<{ superuser: string; user: string }>(
    "select pg_catalog.current_setting('is_superuser') as superuser, current_user::text as user",
  );
  const row = result.rows[0];
  if (row?.superuser !== "on") {
    throw new Error(`provisioning needs a superuser connection, and "${row?.user}" is not one`);
  }
}

/** Throws when an existing role cannot be reused safely; changes nothing. */
async function assertRolesReusable(admin: pg.ClientBase, names: RoleNames): Promise<void> {
  const result = await admin.query<{ problem: string }>(ROLE_PROBLEMS, [
    names.migrator,
    names.runtime,
    names.jobs,
    names.business,
    names.indexer ?? null,
    names.assistant ?? null,
  ]);
  if (result.rows.length > 0) {
    throw new Error(
      `the existing roles cannot be reused safely: ${result.rows.map((row) => row.problem).join("; ")}. ` +
        "Remove these memberships, objects and privileges, or drop the roles, then provision again",
    );
  }
}

/**
 * Creates the roles, or resets their attributes when they exist. Idempotent.
 * Refuses, before changing anything, roles that cannot be reused safely.
 */
export async function provisionRoles(
  admin: pg.ClientBase,
  names: RoleNames = WEFT_ROLE_NAMES,
): Promise<void> {
  await assertSuperuser(admin);
  await withProvisionLock(admin, async () => {
    await assertRolesReusable(admin, names);
    for (const role of roleNames(names)) {
      const name = admin.escapeIdentifier(role);
      const exists = await admin.query("select 1 from pg_catalog.pg_roles where rolname = $1", [
        role,
      ]);
      if (exists.rowCount === 0) {
        try {
          await admin.query(`create role ${name} ${ATTRIBUTES}`);
          continue;
        } catch (error) {
          // Another server session created it between the check and here.
          if ((error as { code?: string }).code !== DUPLICATE_OBJECT) throw error;
        }
      }
      await admin.query(`alter role ${name} ${ATTRIBUTES}`);
    }
    if (names.assistant) {
      const role = admin.escapeIdentifier(names.assistant);
      await admin.query(`alter role ${role} set statement_timeout = '5s'`);
      await admin.query(`alter role ${role} set lock_timeout = '2s'`);
      await admin.query(`alter role ${role} set idle_in_transaction_session_timeout = '10s'`);
    }
    if (names.indexer !== undefined) {
      await admin.query(
        `grant ${admin.escapeIdentifier(names.indexer)} to ${admin.escapeIdentifier(names.migrator)}
         with set true, inherit false, admin false`,
      );
    }
  });
}

/**
 * Creates the database owned by the migrator, or checks the owner of an existing
 * one, and lets only the Weft roles connect. The roles must exist. Refuses, before
 * changing anything, roles that cannot be reused safely.
 */
export async function provisionDatabase(
  admin: pg.ClientBase,
  database: string,
  names: RoleNames = WEFT_ROLE_NAMES,
): Promise<void> {
  if (!DATABASE_NAME.test(database)) {
    throw new Error(
      `database name "${database}" must be lowercase letters, digits and underscores (at most 63)`,
    );
  }
  await assertSuperuser(admin);
  const name = admin.escapeIdentifier(database);
  await withProvisionLock(admin, async () => {
    const existing = await admin.query<{ owner: string }>(
      `select pg_catalog.pg_get_userbyid(datdba) as owner
         from pg_catalog.pg_database where datname = $1`,
      [database],
    );
    const owner = existing.rows[0]?.owner;
    if (owner !== undefined && owner !== names.migrator) {
      throw new Error(`database "${database}" is owned by "${owner}", not by ${names.migrator}`);
    }
    await assertRolesReusable(admin, names);
    if (owner === undefined) {
      await admin.query(`create database ${name} owner ${admin.escapeIdentifier(names.migrator)}`);
    }
    // Only the Weft roles may connect, and nobody may create temporary objects
    // except the owner (temporary objects could shadow names in the search path).
    await admin.query(`revoke all on database ${name} from public`);
    await admin.query(
      `grant connect on database ${name} to ${roleNames(names)
        .map((role) => admin.escapeIdentifier(role))
        .join(", ")}`,
    );
  });
}

/**
 * Holds the provisioning lock in one database shared by every caller, so two
 * admin sessions conflict even when they are connected to different databases.
 * The migration lock stays on the migrator connection of the database being
 * migrated, and provisioning never takes that lock.
 */
async function withProvisionLock<T>(admin: pg.ClientBase, work: () => Promise<T>): Promise<T> {
  const current = await admin.query<{ database: string }>(
    "select pg_catalog.current_database() as database",
  );
  if (current.rows[0]?.database === SHARED_LOCK_DATABASE) {
    return withAdvisoryLock(admin, PROVISION_LOCK, work);
  }
  const shared = await connectSharedLockDatabase(admin);
  if (shared === undefined) {
    return withAdvisoryLock(admin, PROVISION_LOCK, work);
  }
  try {
    return await withAdvisoryLock(shared, PROVISION_LOCK, work);
  } finally {
    await shared.end().catch(() => undefined);
  }
}

/** Opens the shared lock database, or returns undefined when that database cannot be reached. */
async function connectSharedLockDatabase(admin: pg.ClientBase): Promise<pg.Client | undefined> {
  const source = admin as pg.Client;
  if (
    typeof source.host !== "string" ||
    source.host.length === 0 ||
    typeof source.user !== "string"
  ) {
    return undefined;
  }
  const shared = new pg.Client({
    host: source.host,
    port: source.port,
    user: source.user,
    password: source.password,
    database: SHARED_LOCK_DATABASE,
    ssl: source.ssl,
  });
  try {
    await shared.connect();
    return shared;
  } catch {
    await shared.end().catch(() => undefined);
    return undefined;
  }
}

/**
 * Runs `work` while holding a session-level advisory lock on `key`. Advisory locks
 * belong to one database: two sessions conflict only when they are connected to
 * the same one. A second caller waits until the first releases the lock.
 */
export async function withAdvisoryLock<T>(
  client: pg.ClientBase,
  key: string,
  work: () => Promise<T>,
): Promise<T> {
  const unlock = () =>
    client.query("select pg_catalog.pg_advisory_unlock(pg_catalog.hashtextextended($1, 0))", [key]);
  await client.query("select pg_catalog.pg_advisory_lock(pg_catalog.hashtextextended($1, 0))", [
    key,
  ]);
  let result: T;
  try {
    result = await work();
  } catch (error) {
    // Report the error of `work`, not a failed unlock: when the connection is
    // broken the server has already released the session's locks.
    await unlock().catch(() => undefined);
    throw error;
  }
  await unlock();
  return result;
}
