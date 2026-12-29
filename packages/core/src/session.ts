// SPDX-License-Identifier: AGPL-3.0-only
// The check every runtime connection passes before the app uses it. Row-level
// security protects the business tables only when the connection is a plain
// runtime role, so the runtime pool (createPool) runs this on every new connection
// and refuses one that:
// - is not the expected role, or has switched to another role (SET ROLE);
// - is a superuser, or has BYPASSRLS, CREATEROLE, CREATEDB or REPLICATION;
// - is a member of any role, so it could act as that role (an owner included);
// - owns anything, so it could act as an owner;
// - can create schemas, temporary tables, or objects in any schema of the database;
// - holds, or through PUBLIC can use, any privilege on an object of the database
//   that the migrations do not grant it (grants.ts): a table, view, sequence,
//   column or function, or default privileges for future objects;
// - starts with a tenant context: weft.company_id set by a default of the role,
//   of the database, of the role in the database, or by the connection options.
//   The policies read that setting, so a preset company would make its rows
//   visible outside withCompany().
import type pg from "pg";
import { COMPANY_SETTING } from "./context.ts";
import { INTENDED_GRANTS } from "./grants.ts";
import { MIGRATIONS } from "./manifest.ts";
import { type ReturnApproval, returnApproval } from "./return-approval.ts";
import { checkReturn, historyTable } from "./return-check.ts";
import { INDEXER_ROLE } from "./roles.ts";
import { returnRequested } from "./version.ts";

type Queryable = Pick<pg.ClientBase, "query">;

/** A connection refused by the runtime check. The problems name roles, never secrets. */
export class UnsafeConnectionError extends Error {
  readonly problems: readonly string[];

  constructor(role: string, problems: string[]) {
    super(`refused a database connection that is not a plain ${role}: ${problems.join("; ")}`);
    this.name = "UnsafeConnectionError";
    this.problems = problems;
  }
}

interface SessionFacts {
  session_user: string;
  current_user: string;
  superuser: boolean | null;
  bypassrls: boolean | null;
  createrole: boolean | null;
  createdb: boolean | null;
  replication: boolean | null;
  member_of: string[] | null;
  owned: number | null;
  create_schema: boolean;
  create_temp: boolean;
  create_in: string[];
  has_history: boolean;
}

const SESSION_FACTS = `
  select session_user::text as session_user,
         current_user::text as current_user,
         exists (select from pg_catalog.pg_class c
           join pg_catalog.pg_namespace n on n.oid=c.relnamespace
           where n.nspname='weft' and c.relname='migration_history' and c.relkind='v') as has_history,
         r.rolsuper as superuser,
         r.rolbypassrls as bypassrls,
         r.rolcreaterole as createrole,
         r.rolcreatedb as createdb,
         r.rolreplication as replication,
         array(select g.rolname::text
                 from pg_catalog.pg_auth_members m
                 join pg_catalog.pg_roles g on g.oid = m.roleid
                where m.member = r.oid order by 1) as member_of,
         (select count(*)::int from pg_catalog.pg_shdepend d
           where d.refclassid = 'pg_catalog.pg_authid'::pg_catalog.regclass
             and d.refobjid = r.oid and d.deptype = 'o'
             and not ($1 and d.classid = 'pg_catalog.pg_class'::regclass and (
               (d.dbid <> 0 and d.dbid <> (select oid from pg_catalog.pg_database
                    where datname = current_database()) and exists (
                 select from pg_catalog.pg_database db join pg_catalog.pg_roles a on a.oid = db.datdba
                   where db.oid = d.dbid and a.rolname = 'weft_migrator'
               ) and (select count(*) from pg_catalog.pg_shdepend owned
                 where owned.refclassid = d.refclassid and owned.refobjid = d.refobjid
                   and owned.dbid = d.dbid and owned.deptype = 'o') = 1) or (d.dbid = (select oid from pg_catalog.pg_database where datname = current_database())
                 and d.objid = coalesce((select c.oid from pg_catalog.pg_class c
                   join pg_catalog.pg_namespace n on n.oid = c.relnamespace
                   where c.relname = 'keys' and c.relkind = 'r' and n.nspname = 'weft_index'),0::oid))
             ))) as owned,
         pg_catalog.has_database_privilege(pg_catalog.current_database(), 'CREATE') as create_schema,
         pg_catalog.has_database_privilege(pg_catalog.current_database(), 'TEMPORARY') as create_temp,
         array(select n.nspname::text from pg_catalog.pg_namespace n
                where pg_catalog.has_schema_privilege(n.oid, 'CREATE') order by 1) as create_in
    from (select 1) as one
    left join pg_catalog.pg_roles r on r.rolname = session_user`;

/** One privilege the session role holds, directly or through PUBLIC. */
export interface SessionGrant {
  /** For example "table weft.sites: TRUNCATE" or "column weft.sites.name: UPDATE". */
  grant: string;
  /** Held through PUBLIC, so by every role. */
  public: boolean;
  /** Held with grant option. */
  grantable: boolean;
}

/** Schemas of the database's own objects: not the system catalogs, TOAST or temporary schemas. */
const USER_NAMESPACES = `
  select oid, nspname from pg_catalog.pg_namespace
   where nspname not in ('pg_catalog', 'information_schema')
     and nspname !~ '^pg_(toast|temp_|toast_temp_)'`;

/**
 * Every privilege the session role or PUBLIC holds on the objects of this database.
 * Membership is refused separately, so these are all the privileges the role can use.
 * A function without an ACL has the default one, which lets PUBLIC execute it.
 */
const SESSION_GRANTS = `
  with spaces as (${USER_NAMESPACES}
  ), grants as (
    select case c.relkind when 'r' then 'table' when 'p' then 'table' when 'v' then 'view'
                          when 'm' then 'materialized view' when 'S' then 'sequence'
                          when 'f' then 'foreign table' else 'relation' end
           || ' ' || n.nspname || '.' || c.relname as object, a.*
      from pg_catalog.pg_class c
      join spaces n on n.oid = c.relnamespace
     cross join lateral pg_catalog.aclexplode(c.relacl) a
    union all
    select 'column ' || n.nspname || '.' || c.relname || '.' || att.attname, a.*
      from pg_catalog.pg_attribute att
      join pg_catalog.pg_class c on c.oid = att.attrelid
      join spaces n on n.oid = c.relnamespace
     cross join lateral pg_catalog.aclexplode(att.attacl) a
     where not att.attisdropped
    union all
    select 'function ' || n.nspname || '.' || p.proname
           || '(' || pg_catalog.pg_get_function_identity_arguments(p.oid) || ')', a.*
      from pg_catalog.pg_proc p
      join spaces n on n.oid = p.pronamespace
     cross join lateral pg_catalog.aclexplode(
       coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
    union all
    select 'default privileges on new '
           || case d.defaclobjtype when 'r' then 'tables' when 'S' then 'sequences'
                                   when 'f' then 'functions' when 'T' then 'types'
                                   when 'n' then 'schemas' else 'objects' end
           || coalesce(' in schema ' || n.nspname, '')
           || ' created by ' || pg_catalog.pg_get_userbyid(d.defaclrole), a.*
      from pg_catalog.pg_default_acl d
      left join pg_catalog.pg_namespace n on n.oid = d.defaclnamespace
     cross join lateral pg_catalog.aclexplode(d.defaclacl) a
  )
  select object || ': ' || privilege_type as grant,
         grantee = 0 as public,
         is_grantable as grantable,
         r.rolname as role
    from grants left join pg_catalog.pg_roles r on r.oid=grantee
   where grantee = 0 or r.rolname = any(coalesce($1::text[],array[session_user::text]))
   order by 1, 2`;

/** The tenant context a session starts with, and the defaults that set weft settings. */
const SESSION_CONTEXT = `
  select coalesce(pg_catalog.current_setting($1, true), '') as company,
         array(
           select case when s.setrole = 0 and s.setdatabase = 0
                         then 'a default for every role and database'
                       when s.setrole = 0 then 'a default of the database'
                       when s.setdatabase = 0 then 'a default of the role'
                       else 'a default of the role in this database' end
                  || ' sets ' || pg_catalog.split_part(c, '=', 1)
             from pg_catalog.pg_db_role_setting s
            cross join lateral pg_catalog.unnest(s.setconfig) c
            where c ilike 'weft.%'
              and s.setrole in (0, (select oid from pg_catalog.pg_roles
                                     where rolname = session_user))
              and s.setdatabase in (0, (select oid from pg_catalog.pg_database
                                         where datname = pg_catalog.current_database()))
            order by 1) as defaults`;

/** The privileges the session role holds on this database's objects, directly or through PUBLIC. */
export async function sessionGrants(db: Queryable): Promise<SessionGrant[]> {
  return (await db.query<SessionGrant>(SESSION_GRANTS, [null])).rows.map(
    ({ grant, public: viaPublic, grantable }) => ({ grant, public: viaPublic, grantable }),
  );
}

/** What makes this connection unsafe for `role`, or nothing. */
export async function runtimeConnectionProblems(db: Queryable, role: string): Promise<string[]> {
  const approval = returnRequested() ? await returnApproval() : undefined;
  const problems = await sessionProblems(db, role, !!approval);
  if (approval) problems.push(...(await returnInventoryProblems(db, role, approval)));
  return problems;
}

export async function returnInventoryProblems(
  db: Queryable,
  role: string,
  approval: ReturnApproval,
) {
  await checkReturn(db, role, approval);
  const problems: string[] = [];
  // All five roles, in both directions. No exception for PUBLIC or grant option.
  const expected = new Set(
    Object.entries(INTENDED_GRANTS).flatMap(([name, grants]) => grants.map((g) => `${name} ${g}`)),
  );
  for (const { role, grant } of approval.grants) expected.add(`${role} ${grant}`);
  const held = await db.query<SessionGrant & { role: string }>(SESSION_GRANTS, [
    Object.keys(INTENDED_GRANTS),
  ]);
  for (const g of held.rows) {
    if (g.public) problems.push(`PUBLIC holds ${g.grant}`);
    else if (g.grantable || !expected.delete(`${g.role} ${g.grant}`))
      problems.push(`Unexpected return grant: ${g.role} ${g.grant}`);
  }
  if (expected.size) problems.push(`Missing return grant: ${expected.values().next().value}`);
  return problems;
}

export async function sessionProblems(
  db: Queryable,
  role: string,
  returning: boolean,
): Promise<string[]> {
  const result = await db.query<SessionFacts>(SESSION_FACTS, [role === INDEXER_ROLE]);
  const facts = result.rows[0];
  if (facts === undefined) return ["the session could not be inspected"];
  const problems: string[] = [];
  if (facts.session_user !== role) problems.push(`it is connected as "${facts.session_user}"`);
  if (facts.current_user !== facts.session_user) {
    problems.push(`it acts as "${facts.current_user}" (SET ROLE)`);
  }
  const attributes = [
    [facts.superuser, "is a superuser"],
    [facts.bypassrls, "has BYPASSRLS"],
    [facts.createrole, "has CREATEROLE"],
    [facts.createdb, "has CREATEDB"],
    [facts.replication, "has REPLICATION"],
  ] as const;
  for (const [present, problem] of attributes) {
    // null: the role is not in pg_roles, so nothing about it can be trusted.
    if (present !== false) problems.push(`the role ${problem}`);
  }
  const memberOf = facts.member_of ?? [];
  if (memberOf.length > 0) {
    problems.push(`the role is a member of ${memberOf.join(", ")}, so it can act as them`);
  }
  if (facts.owned !== 0) {
    problems.push(`the role owns ${facts.owned ?? "unknown"} object(s), so it can act as an owner`);
  }
  if (facts.create_schema) problems.push("the role can create schemas in the database");
  if (facts.create_temp) problems.push("the role can create temporary tables");
  const createIn = facts.create_in.filter(
    (schema) => schema !== "weft_index" || role !== INDEXER_ROLE,
  );
  if (createIn.length > 0) {
    problems.push(`the role can create objects in schema ${createIn.join(", ")}`);
  }

  if (!returning) {
    const intended = new Set(INTENDED_GRANTS[role] ?? []);
    for (const held of await sessionGrants(db)) {
      if (held.public) problems.push(`PUBLIC holds ${held.grant}, which no migration grants`);
      else if (role === INDEXER_ROLE && held.grant.startsWith("table weft_index.keys: ")) continue;
      else if (held.grantable) problems.push(`the role holds ${held.grant} with grant option`);
      else if (!intended.has(held.grant)) {
        problems.push(`the role holds ${held.grant}, which no migration grants`);
      }
    }
  }
  // Older installations can still report incomplete migrations. Once the runner
  // publishes the history, even a grant-free extension needs explicit approval.
  if (!returning && !problems.length && facts.has_history && Object.hasOwn(INTENDED_GRANTS, role)) {
    const newer = await db.query(
      `select version from ${historyTable(role)} where version > $1 limit 1`,
      [MIGRATIONS.length],
    );
    if (newer.rows.length)
      problems.push("the database is newer and needs a signed return approval");
  }
  const context = (
    await db.query<{ company: string; defaults: string[] }>(SESSION_CONTEXT, [COMPANY_SETTING])
  ).rows[0];
  for (const preset of context?.defaults ?? []) problems.push(preset);
  if (context === undefined || context.company !== "") {
    problems.push(
      `the session starts with a company context (${COMPANY_SETTING} is set${
        context?.defaults.length ? "" : " by the connection options"
      })`,
    );
  }
  return problems;
}

/** Throws UnsafeConnectionError unless this connection is a plain `role`. */
export async function assertRuntimeConnection(db: Queryable, role: string): Promise<void> {
  const problems = await runtimeConnectionProblems(db, role);
  if (problems.length > 0) throw new UnsafeConnectionError(role, problems);
}

/**
 * What the lists of all roles name and the database does not give: functions it does not have, and
 * functions without their grant. Never a reason to refuse a connection. Only `limit` are named.
 */
export async function missingFunctions(db: Queryable, limit = 10) {
  const { rows } = await db.query<{ name: string; found: boolean }>(
    `select distinct case when p.oid is null then '' else l.role || ' ' end
            || pg_catalog.split_part(g.name, ':', 1) as name, p.oid is not null as found
       from pg_catalog.jsonb_each($1) l(role, grants)
       join pg_catalog.pg_roles r on r.rolname = l.role
      cross join pg_catalog.jsonb_array_elements_text(l.grants) g(name)
       left join (select f.oid, 'function ' || n.nspname || '.' || f.proname || '('
              || pg_catalog.pg_get_function_identity_arguments(f.oid) || '): EXECUTE' as name
         from pg_catalog.pg_proc f join (${USER_NAMESPACES}) n on n.oid = f.pronamespace) p using (name)
      where g.name like 'function %'
        and pg_catalog.has_function_privilege(r.oid, p.oid, 'EXECUTE') is not true order by 1`,
    [JSON.stringify(INTENDED_GRANTS)],
  );
  const list = (found: boolean) => {
    const names = rows.filter((row) => row.found === found).map((row) => row.name);
    return (
      names.slice(0, limit).join(", ") + (names.length > limit ? ` +${names.length - limit}` : "")
    );
  };
  return { absent: list(false), noGrant: list(true) };
}
