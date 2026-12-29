// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";
import { INTENDED_GRANTS } from "./grants.ts";
import { MIGRATIONS, type MigrationEntry } from "./manifest.ts";
import { digest } from "./plugin-runner/report-key.ts";
import type { ReturnApproval } from "./return-approval.ts";
import { JOBS_ROLE, ROLES, RUNTIME_ROLE } from "./roles.ts";

type Queryable = Pick<pg.ClientBase, "query">;

// This is part of the old program. A signature cannot replace the isolation rules
// or remove an old function from the inventory. See the fresh database test.
export const ISOLATION = "cb6046230989233852b28f7ffc56d0bb4c50c0c0b7052901facc83968279d2c4";

const GUARDS = `
  select 'role attributes or membership' as problem from pg_roles r
   where rolname = any($1) and (rolsuper or rolbypassrls or rolcreaterole or rolcreatedb
     or rolreplication or rolinherit or not rolcanlogin or exists (
       select from pg_auth_members m where m.member=r.oid and not (
          r.rolname='weft_migrator' and pg_get_userbyid(m.roleid)='weft_indexer'
          and m.set_option and not m.inherit_option and not m.admin_option)))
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
  limit 1`;

// Use names instead of database-local OIDs. Compute function digests on the
// server so opening a connection never transfers all the procedure bodies.
const INVENTORY = `
  select n.nspname||'.'||p.proname||'('||pg_get_function_identity_arguments(p.oid)||')' as signature,
         encode(sha256(convert_to(pg_get_functiondef(p.oid),'UTF8')),'hex') as checksum
    from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname like 'weft%'
  union all
  select 'policy',json_build_array(nspname,relname,polname,polcmd,polpermissive,
      array(select case when r=0 then 'public' else pg_get_userbyid(r) end from unnest(polroles) r),
      pg_get_expr(polqual,polrelid),pg_get_expr(polwithcheck,polrelid))::text
    from pg_policy join pg_class on polrelid=pg_class.oid join pg_namespace on relnamespace=pg_namespace.oid
   where nspname like 'weft%'
  union all
  select 'schema',json_build_array(nspname,pg_get_userbyid(nspowner),nspacl::text)::text
    from pg_namespace where nspname !~ '^pg_' and nspname <> 'information_schema'
  union all
  select 'database',datacl::text from pg_database where datname=current_database()
  union all
  select 'view',pg_get_viewdef('weft.migration_history'::regclass)
  union all
  select 'journal',pg_get_constraintdef(oid) from pg_constraint
   where conrelid='weft.person_rights'::regclass and contype='c'`;

export async function isolationDigest(db: Queryable, functions: ReturnApproval["functions"]) {
  const { rows } = await db.query<{ signature: string; checksum: string }>(INVENTORY);
  const added = new Map(functions.map((f) => [f.signature, f.checksum]));
  const base = [];
  for (const { signature, checksum } of rows) {
    if (!added.has(signature)) base.push(JSON.stringify([signature, checksum]));
    else if (added.get(signature) !== checksum)
      throw new Error(`Return function checksum mismatch: ${signature}`);
    else added.delete(signature);
  }
  if (added.size) throw new Error("Missing declared return function");
  return digest(JSON.stringify(base.sort()));
}

export function historyTable(role: string) {
  return role === RUNTIME_ROLE || role === JOBS_ROLE
    ? "weft_meta.schema_migrations"
    : "weft.migration_history";
}

export async function checkReturn(db: Queryable, role: string, approval: ReturnApproval) {
  if (!Object.hasOwn(INTENDED_GRANTS, role)) throw new Error("Invalid return runtime role");
  const session = await db.query(`select pg_catalog.current_setting('search_path') as path,
    pg_catalog.current_setting('row_security') as rls`);
  if (session.rows[0]?.path !== '"$user", public' || session.rows[0].rls !== "on")
    throw new Error("Unsafe return search_path or row_security");
  const guards = await db.query(GUARDS, [ROLES]);
  if (guards.rows.length) throw new Error(`Unsafe return ${guards.rows[0].problem}`);
  if ((await isolationDigest(db, approval.functions)) !== ISOLATION)
    throw new Error("Return isolation mismatch: policies, functions, grants or journal changed");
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
