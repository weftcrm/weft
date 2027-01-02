// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";
import { INTENDED_GRANTS } from "./grants.ts";
import { MIGRATIONS, type MigrationEntry } from "./manifest.ts";
import { digest } from "./plugin-runner/report-key.ts";
import type { ReturnApproval } from "./return-approval.ts";
import { inventory } from "./return-catalog.ts";
import { JOBS_ROLE, ROLES, RUNTIME_ROLE } from "./roles.ts";

type Queryable = Pick<pg.ClientBase, "query">;

// This is part of the old program. A signature cannot replace the isolation rules
// or remove an old function from the inventory. See the fresh database test.
export const ISOLATION = "c29875704587d5b0e959fd5fff9f82eb8d5a0aa3e6a7ce576d0794402d974f7c";

const GUARDS = `
  with spaces as (select oid from pg_namespace where nspname like 'weft%')
  select 'role attributes or membership' as problem from pg_roles r
   where rolname = any($1) and (rolsuper or rolbypassrls or rolcreaterole or rolcreatedb
     or rolreplication or rolinherit or not rolcanlogin or exists (
       select from pg_auth_members m where m.member=r.oid and not (
          r.rolname='weft_migrator' and pg_get_userbyid(m.roleid)='weft_indexer'
          and m.set_option and not m.inherit_option and not m.admin_option)))
  union all
  select 'external role membership' from pg_auth_members m
   where pg_get_userbyid(m.roleid)=any($1) and not pg_get_userbyid(m.member)=any($1)
  union all
  select 'parameter privilege' from pg_parameter_acl a cross join lateral aclexplode(a.paracl) g
   where g.grantee=0 or pg_get_userbyid(g.grantee)=any($1)
  union all
  select 'database or role default setting' from pg_db_role_setting s
   where (s.setdatabase=0 or s.setdatabase=(select oid from pg_database where datname=current_database()))
     and (s.setrole=0 or pg_get_userbyid(s.setrole)=any($1))
     and not (s.setdatabase=0 and pg_get_userbyid(s.setrole)='weft_assistant' and
       s.setconfig <@ array['statement_timeout=5s','lock_timeout=2s','idle_in_transaction_session_timeout=10s'])
  union all
  select 'missing assistant default setting' where not exists (
    select from pg_db_role_setting where setdatabase=0 and pg_get_userbyid(setrole)='weft_assistant'
      and setconfig @> array['statement_timeout=5s','lock_timeout=2s','idle_in_transaction_session_timeout=10s'])
  union all
  select 'external grant on Weft objects' from pg_shdepend d
   where d.dbid=(select oid from pg_database where datname=current_database())
     and d.refclassid='pg_authid'::regclass and d.deptype='a'
     and not pg_get_userbyid(d.refobjid)=any($1)
  union all
  select 'changed pg_catalog privilege' from (
    select 'pg_class'::regclass as classoid,oid as objoid,0 as subid,relacl as acl,
      acldefault(case when relkind='S' then 's'::"char" else 'r'::"char" end,relowner) as defaults
      from pg_class where relnamespace='pg_catalog'::regnamespace
    union all
    select 'pg_class'::regclass,c.oid,a.attnum,a.attacl,'{}'::aclitem[]
      from pg_attribute a join pg_class c on c.oid=a.attrelid
     where c.relnamespace='pg_catalog'::regnamespace and a.attacl is not null
    union all
    select 'pg_proc'::regclass,oid,0,proacl,acldefault('f',proowner) from pg_proc
     where pronamespace='pg_catalog'::regnamespace
    union all
    select 'pg_type'::regclass,oid,0,typacl,acldefault('T',typowner) from pg_type
     where typnamespace='pg_catalog'::regnamespace
    union all
    select 'pg_namespace'::regclass,oid,0,nspacl,acldefault('n',nspowner) from pg_namespace
     where nspname='pg_catalog'
  ) o left join pg_init_privs i on (i.classoid,i.objoid,i.objsubid)=(o.classoid,o.objoid,o.subid)
  where o.acl is distinct from i.initprivs and exists (
    select from aclexplode(coalesce(o.acl,o.defaults)) g
    full join aclexplode(coalesce(i.initprivs,o.defaults)) known
      using(grantor,grantee,privilege_type,is_grantable)
    where (g.grantee is null or known.grantee is null)
      and (grantee=0 or pg_get_userbyid(grantee)=any($1)))
  union all
  select 'database owner' from pg_database
   where datname=current_database() and pg_get_userbyid(datdba)<>'weft_migrator'
  union all
  select 'table owner or forced RLS: '||c.relname from pg_class c
    join pg_namespace n on n.oid=c.relnamespace
   where n.nspname like 'weft%' and c.relkind in ('r','p','S','v','m','f') and (
     pg_get_userbyid(c.relowner) <> case when n.nspname='weft_index' and c.relname='keys'
       then 'weft_indexer' else 'weft_migrator' end or
     (c.relkind in ('r','p') and n.nspname in ('weft','weft_index','weft_index_data')
       and not (c.relrowsecurity and c.relforcerowsecurity)))
  union all
  select 'function owner or search_path: '||p.proname from pg_proc p
    join pg_namespace n on n.oid=p.pronamespace
   where n.nspname like 'weft%' and (pg_get_userbyid(p.proowner)<>'weft_migrator'
     or (p.prosecdef and ('search_path=""'=any(p.proconfig)) is not true))
  union all
  -- Pinned predefined roles can hold grants without a pg_shdepend entry.
  select 'external grant on Weft objects' from (
    select relacl as acl from pg_class where relnamespace in (select oid from spaces)
    union all select attacl from pg_attribute join pg_class on attrelid=oid
      where attacl is not null and relnamespace in (select oid from spaces)
    union all select proacl from pg_proc where pronamespace in (select oid from spaces)
    union all select typacl from pg_type where typnamespace in (select oid from spaces)
    union all select defaclacl from pg_default_acl
  ) o cross join lateral aclexplode(o.acl) g
    where g.grantee<>0 and not pg_get_userbyid(g.grantee)=any($1)
  union all
  select 'unexpected foreign or large object grant' from (
    select fdwowner as owner, fdwacl as acl from pg_foreign_data_wrapper
    union all select srvowner,srvacl from pg_foreign_server
    union all select lomowner,lomacl from pg_largeobject_metadata
  ) o cross join lateral aclexplode(o.acl) g
    where g.grantee<>o.owner or pg_get_userbyid(g.grantee)=any($1)
  limit 1`;

export async function isolationDigest(
  db: Queryable,
  approval: Pick<ReturnApproval, "functions" | "added" | "replaced">,
) {
  const rows = await inventory(db);
  const added = new Map(approval.added.map((a) => [`${a.kind} ${a.name}`, a.checksum]));
  const functions = new Map(approval.functions.map((f) => [f.signature, f.checksum]));
  const replaced = new Map(approval.replaced.map((f) => [f.signature, f]));
  const names = new Set(approval.functions.map((f) => f.signature.split("(")[0]));
  const base = [];
  for (const { kind, name, checksum, attributes } of rows) {
    const key = `${kind} ${name}`;
    if (kind === "function" && functions.has(name)) {
      if (functions.get(name) !== checksum) throw new Error("Return function checksum mismatch");
      functions.delete(name);
      continue;
    }
    if (kind === "function" && names.has(name.split("(")[0]))
      throw new Error("New return function overloads an existing name");
    if (added.has(key)) {
      if (added.get(key) !== checksum) throw new Error("Return object checksum mismatch");
      added.delete(key);
      continue;
    }
    const change = kind === "function" ? replaced.get(name) : undefined;
    if (change) {
      if (change.to !== checksum) throw new Error("Return replacement checksum mismatch");
      replaced.delete(name);
    }
    // Substitute only the prior definition hash. Attributes are always live.
    base.push(JSON.stringify([kind, name, change?.from ?? checksum, attributes]));
  }
  if (added.size || functions.size || replaced.size)
    throw new Error("Missing declared return object");
  return digest(JSON.stringify(base.sort()));
}

export function historyTable(role: string) {
  return role === RUNTIME_ROLE || role === JOBS_ROLE
    ? "weft_meta.schema_migrations"
    : "weft.migration_history";
}

export async function returnSession(db: Queryable, role: string) {
  if (!Object.hasOwn(INTENDED_GRANTS, role)) throw new Error("Invalid return runtime role");
  const session = await db.query(`select pg_catalog.current_setting('search_path') as path,
    pg_catalog.current_setting('session_replication_role') as replication,
    pg_catalog.current_setting('row_security') as rls,
    pg_catalog.json_build_array(pg_catalog.inet_server_addr(),pg_catalog.inet_server_port(),
      pg_catalog.pg_postmaster_start_time(),d.oid,d.datname)::text as identity
    from pg_catalog.pg_database d where datname=pg_catalog.current_database()`);
  if (session.rows[0]?.path !== '"$user", public' || session.rows[0].rls !== "on")
    throw new Error("Unsafe return search_path or row_security");
  if (session.rows[0].replication !== "origin") throw new Error("Unsafe session_replication_role");
  return session.rows[0].identity as string;
}

export async function checkReturn(db: Queryable, role: string, approval: ReturnApproval) {
  await returnSession(db, role);
  const guards = await db.query(GUARDS, [ROLES]);
  if (guards.rows.length) throw new Error(`Unsafe return ${guards.rows[0].problem}`);
  if ((await isolationDigest(db, approval)) !== ISOLATION)
    throw new Error(
      "Return isolation mismatch: unexpected catalog definition, attributes or permissions",
    );
  const { rows } = await db.query<MigrationEntry & { release: string; ordered: boolean }>(`
    select version,name,checksum, obj_description('weft.migration_history'::regclass,'pg_class') as release,
      applied_at > lag(applied_at) over (order by version) as ordered from ${historyTable(role)} order by version`);
  if (rows[0]?.release !== approval.from) throw new Error("Wrong database release for return");
  const expected = [...MIGRATIONS, ...approval.migrations];
  if (rows.length !== expected.length) throw new Error("Undeclared or missing return migration");
  for (const [i, m] of expected.entries()) {
    const row = rows[i];
    if (
      row?.version !== m.version ||
      row.name !== m.name ||
      (i >= MIGRATIONS.length && !row.ordered)
    )
      throw new Error(`Return migration gap or wrong order at ${m.name}`);
    if (row.checksum !== m.checksum)
      throw new Error(`Return migration checksum mismatch at ${m.name}`);
  }
}
