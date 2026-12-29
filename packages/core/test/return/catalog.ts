// SPDX-License-Identifier: AGPL-3.0-only
// Runs inside the candidate image, on disposable databases only.
//
//   node catalog.ts plan OUTPUT [BREAK.sql]
//     On a copy of the previous database, with its data (WEFT_ADMIN_DATABASE_URL and
//     WEFT_MIGRATOR_DATABASE_URL): applies the newer migrations one at a time, compares the
//     catalogs, and writes plan.json, approval.json and keys.json to OUTPUT. The key that signs
//     the approval is made here and never leaves this process.
//   node catalog.ts migrate
//     Applies the shipped migrations.
//
// With BREAK.sql the newer migrations are left out and that file is the only one: a deliberate
// break is tried on the schema of the previous program alone.
import { generateKeyPairSync, sign } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import pg from "pg";
import { checksumOf, loadShippedMigrations, migrate } from "../../src/admin.ts";
import { INTENDED_GRANTS } from "../../src/grants.ts";
import { keyFingerprint, publicDer } from "../../src/plugin-runner/report-key.ts";
import type { ReturnApproval } from "../../src/return-approval.ts";
import { inventory } from "../../src/return-catalog.ts";
import { type Detail, type Hidden, planReturn, type Snapshot } from "./plan.ts";
import { type Column, fits } from "./sizes.ts";
import { watch } from "./watch.ts";

// What the five roles and PUBLIC hold, named as in grants.ts.
const GRANTS = `
  with spaces as (
    select oid, nspname from pg_namespace
     where nspname !~ '^pg_' and nspname <> 'information_schema'
  ), held as (
    select case c.relkind when 'v' then 'view' when 'S' then 'sequence'
             when 'm' then 'materialized view' when 'f' then 'foreign table' else 'table' end
           || ' ' || nspname || '.' || relname as object, a.*
      from pg_class c join spaces s on s.oid = relnamespace cross join lateral aclexplode(relacl) a
    union all
    select 'column ' || nspname || '.' || relname || '.' || attname, a.*
      from pg_attribute t join pg_class c on c.oid = attrelid join spaces s on s.oid = relnamespace
     cross join lateral aclexplode(attacl) a where not attisdropped
    union all
    select 'function ' || nspname || '.' || proname || '(' || pg_get_function_identity_arguments(p.oid) || ')', a.*
      from pg_proc p join spaces s on s.oid = pronamespace
     cross join lateral aclexplode(coalesce(proacl, acldefault('f', proowner))) a
  )
  select distinct case when grantee = 0 then 'PUBLIC' else pg_get_userbyid(grantee) end
         || ' ' || object || ': ' || privilege_type
         || case when is_grantable then ' with grant option' else '' end as entry
    from held where grantee = 0 or pg_get_userbyid(grantee) = any($1) order by 1`;

const RELATIONS = `
  relations as (
    select c.oid, format('%I.%I',nspname,relname) as path from pg_class c
      join pg_namespace s on s.oid = relnamespace
     where nspname like 'weft%' and relkind in ('r','p','S','v','m','f')
  )`;

// What can refuse or change a write, named as in return-catalog.ts. "plain" is a rule that may be
// harmless, depending on its columns: see harmless(). The answer of such a check never changes.
const DETAILS = `
  with ${RELATIONS}
  select 'constraint' as kind, path||'.'||quote_ident(conname) as name, path as "table",
         pg_get_constraintdef(k.oid,true) as definition,
         -- The column says it already.
         contype = 'n' as harmless,
         contype = 'c' and not 0 = any(conkey) and pg_get_expr(conbin,conrelid)
           !~* '(weft|now\\(|timestamp\\(|timeofday|random|current_|localtime)' as plain,
         array(select path||'.'||quote_ident(attname) from pg_attribute
                where attrelid = r.oid and attnum = any(conkey)) as columns,
         pg_get_expr(conbin,conrelid) as expression
    from relations r join pg_constraint k on conrelid = r.oid
  union all
  select 'index', path||'.'||quote_ident(i.relname), path, pg_get_indexdef(i.oid),
         -- The constraint says it already.
         exists (select from pg_constraint k where k.conindid = i.oid and k.conrelid = r.oid),
         not indisunique and indpred is null and indexprs is null and indnatts = indnkeyatts
           and (select amname = 'btree' from pg_am a where a.oid = i.relam)
           and not exists (select from pg_opclass o where o.oid = any(indclass)
                            and opcnamespace <> 'pg_catalog'::regnamespace),
         -- Each position: an entry holds a repeated column twice.
         array(select path||'.'||quote_ident(attname) from unnest(indkey::int2[]) as position
                 join pg_attribute on attrelid = r.oid and attnum = position), null
    from relations r join pg_index on indrelid = r.oid join pg_class i on indexrelid = i.oid
  union all
  select 'trigger', path||'.'||quote_ident(tgname), path, pg_get_triggerdef(t.oid), false, false, '{}', null
    from relations r join pg_trigger t on tgrelid = r.oid where not tgisinternal
  union all
  select 'rule', path||'.'||quote_ident(rulename), path, pg_get_ruledef(w.oid), false, false, '{}', null
    from relations r join pg_rewrite w on ev_class = r.oid
  union all
  select 'policy', path||'.'||quote_ident(polname), path,
         concat_ws(' ', 'using', pg_get_expr(polqual,polrelid), 'with check', pg_get_expr(polwithcheck,polrelid)),
         false, false, '{}', null
    from relations r join pg_policy on polrelid = r.oid
  union all
  select 'column', path||'.'||quote_ident(attname), path,
         format_type(atttypid,atttypmod) || case when attgenerated <> '' then ', computed on every write'
           when attnotnull and not atthasdef and attidentity = '' then ', required and without a default'
           when atthasdef then ', default ' || pg_get_expr(adbin,adrelid)
           else '' end,
         attgenerated = '' and (not attnotnull or atthasdef or attidentity <> ''), false, '{}', null
    from relations r join pg_attribute a on attrelid = r.oid
    left join pg_attrdef on adrelid = r.oid and adnum = attnum where attnum > 0 and not attisdropped`;
interface Rule extends Detail {
  plain: boolean;
  /** Named as in the catalog: "weft.contacts.source". Of an index, one for each position. */
  columns: string[];
  /** Of a check. */
  expression: string | null;
}

// For sizes.ts. A reference over several columns says nothing when another one of them is null.
const COLUMNS = `
  with ${RELATIONS}, rules as (
    select * from pg_constraint where convalidated and conenforced
  )
  select path||'.'||quote_ident(attname) as name, format_type(atttypid,atttypmod) as type, attlen::int as length,
         array(select pg_get_expr(conbin,conrelid) from rules
                where conrelid = r.oid and contype = 'c' and attnum = any(conkey)) as checks,
         array(select f.path||'.'||quote_ident(o.attname) from rules
                 join relations f on f.oid = confrelid
                 join pg_attribute o on o.attrelid = confrelid and o.attnum = confkey[array_position(conkey,a.attnum)]
                where conrelid = r.oid and contype = 'f' and a.attnum = any(conkey)
                  and not exists (select from pg_attribute n where n.attrelid = r.oid and n.attnum = any(conkey)
                                     and n.attnum <> a.attnum and not n.attnotnull)) as "references",
         quote_ident(attname) as own, not attnotnull and not atthasdef and attgenerated = '' as empty
    from relations r join pg_attribute a on attrelid = r.oid where attnum > 0 and not attisdropped`;

// What the inventory of the approval leaves out (return-catalog.ts), so that the previous program
// starts whatever happened to it. "quiet" is no news when it is new.
const HIDDEN = `
  with ${RELATIONS}, spaces as (
    select oid, nspname from pg_namespace where nspname !~ '^pg_' and nspname <> 'information_schema'
  )
  select 'type' as kind, format('%I.%I',nspname,typname) as name, null as "table", true as quiet, null as last,
         json_build_array(typtype, format_type(typbasetype,typtypmod), typnotnull, typdefault,
           array(select enumlabel::text from pg_enum where enumtypid = t.oid order by enumsortorder),
           array(select pg_get_constraintdef(oid) from pg_constraint where contypid = t.oid order by 1),
           array(select attname||' '||format_type(atttypid,atttypmod) from pg_attribute
                  where attrelid = typrelid and attnum > 0 and not attisdropped order by attnum),
           (select format_type(rngsubtype,null) from pg_range where rngtypid = t.oid))::text as definition
    from pg_type t join spaces s on s.oid = typnamespace
   where typtype in ('e','d','r') or (typtype = 'c' and (select relkind = 'c' from pg_class where oid = typrelid))
  union all
  select 'sequence', format('%I.%I',schemaname,sequencename),
         (select path from pg_depend join relations r on r.oid = refobjid
           where objid = c.oid and classid = 'pg_class'::regclass and refclassid = 'pg_class'::regclass
             and deptype in ('a','i')),
         true, last_value::text,
         -- A restart gives the sequence a new file, even when nobody has used it yet.
         json_build_array(data_type::text, start_value, min_value, max_value, increment_by, cycle, cache_size,
           c.oid, relfilenode)::text
    from pg_sequences q join pg_class c on c.oid = format('%I.%I',schemaname,sequencename)::regclass
   where schemaname in (select nspname from spaces)
  union all
  select 'inheritance', p.path||' from '||c.path, p.path, false, null, inhseqno::text
    from pg_inherits join relations c on c.oid = inhrelid join relations p on p.oid = inhparent
  union all
  select 'operator', oid::regoperator::text, null, false, null, json_build_array(oprcode::text, oprresult::regtype::text)::text
    from pg_operator where oid >= 16384
  union all
  select 'cast', castsource::regtype||' to '||casttarget::regtype, null, false, null,
         json_build_array(castfunc::regprocedure::text, castcontext, castmethod)::text
    from pg_cast where oid >= 16384
  union all
  select 'extension', extname, null, false, null, extversion from pg_extension
  union all
  select 'privileges', concat_ws(' ', pg_get_userbyid(defaclrole), nspname, defaclobjtype), null, false, null,
         array(select a::text from unnest(defaclacl) a order by 1)::text
    from pg_default_acl left join pg_namespace s on s.oid = defaclnamespace
  union all
  -- An unqualified name can reach it.
  select 'outside', format('%I.%I',nspname,relname), null, false, null, relkind::text
    from pg_class c join spaces s on s.oid = relnamespace
   where nspname not like 'weft%' and relkind in ('r','p','v','m','f','S')`;

const need = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};
const [command, ...rest] = process.argv.slice(2);
const output = command === "plan" ? rest.shift() : undefined;

const migrations = await loadShippedMigrations();

const migrator = new pg.Client({ connectionString: need("WEFT_MIGRATOR_DATABASE_URL") });
await migrator.connect();
try {
  if (command === "migrate") {
    const { applied } = await migrate(migrator, migrations);
    console.log(`Applied ${applied.join(", ") || "nothing"}.`);
  } else if (command === "plan" && output) await plan(output, rest[0]);
  else throw new Error("Usage: catalog.ts plan OUTPUT [BREAK.sql] | migrate");
} finally {
  await migrator.end();
}

async function plan(directory: string, broken?: string) {
  const admin = new pg.Client({ connectionString: need("WEFT_ADMIN_DATABASE_URL") });
  await admin.connect();
  try {
    const known = async () =>
      (await admin.query("select count(*)::int as n from weft_meta.schema_migrations")).rows[0].n;
    const snapshot = async (migration: string): Promise<Snapshot> => ({
      migration,
      catalog: await inventory(admin),
      grants: (await admin.query(GRANTS, [Object.keys(INTENDED_GRANTS)])).rows.map((r) => r.entry),
      details: (await admin.query<Rule>(DETAILS)).rows,
      hidden: (await admin.query<Hidden>(HIDDEN)).rows,
    });
    const start: number = await known();
    if (broken)
      migrations.splice(start, migrations.length, {
        version: start + 1,
        name: `${String(start + 1).padStart(4, "0")}_${basename(broken, ".sql")}`,
        sql: await readFile(broken, "utf8"),
      });
    const snapshots = [await snapshot(migrations[start - 1]?.name ?? "")];
    const newer = migrations.slice(start);
    for (const { version, name } of newer) {
      const rows = await watch(admin, () => migrate(migrator, migrations, version));
      snapshots.push({ ...(await snapshot(name)), rows });
    }
    await harmless(admin, snapshots);
    const result = planReturn(snapshots);
    const { added, functions, replaced, grants } = result;
    const approval: ReturnApproval = {
      schema: "weft.return.v1",
      from: need("WEFT_VERSION"),
      to: need("RETURN_TO"),
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      added,
      replaced,
      journal: { state: 1, operations: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] },
      migrations: newer.map(({ version, name, sql }) => ({
        version,
        name,
        checksum: checksumOf(sql),
      })),
      functions,
      grants,
    };
    const signer = generateKeyPairSync("ed25519");
    await writeFile(
      join(directory, "keys.json"),
      JSON.stringify({ active: publicDer(signer.publicKey).toString("base64"), retired: [] }),
    );
    await writeFile(
      join(directory, "approval.json"),
      JSON.stringify({
        approval,
        reviewerKey: keyFingerprint(signer.publicKey),
        signature: sign(null, Buffer.from(JSON.stringify(approval)), signer.privateKey).toString(
          "base64",
        ),
      }),
    );
    await writeFile(
      join(directory, "plan.json"),
      JSON.stringify({ ...result, newer: newer.map(({ name }) => name) }),
    );
    console.log(
      `${newer.length} newer migration(s): ${added.length} additions, ${functions.length} new functions, ${replaced.length} new bodies, ${grants.length} grants, ${result.breaks.length} breaks, ${result.reviews.length} to review.`,
    );
  } finally {
    await admin.end();
  }
}

/**
 * Two rules that cannot refuse what the previous program writes, whatever it writes. An ordinary
 * index, when its columns always fit. A check on nothing but new optional columns, which that
 * program leaves empty, when it accepts them empty.
 */
async function harmless(admin: pg.Client, snapshots: readonly Snapshot[]) {
  const [first, last] = [snapshots[0], snapshots.at(-1)];
  const known = new Set(first?.catalog.filter((e) => e.kind === "column").map((e) => e.name));
  const { rows } = await admin.query<Column & { own: string; empty: boolean }>(COLUMNS);
  const columns = new Map(rows.map((column) => [column.name, column]));
  const old = new Set(first?.details?.map(({ kind, name }) => `${kind} ${name}`));
  for (const rule of (last?.details ?? []) as Rule[]) {
    if (!rule.plain || old.has(`${rule.kind} ${rule.name}`)) continue;
    if (rule.kind === "index") rule.harmless ||= fits(rule.columns, columns);
    else {
      const on = rule.columns.map((name) => columns.get(name));
      if (!on.every((column) => column?.empty && !known.has(column.name))) continue;
      const empty = on.map((column) => `null::${column?.type} as ${column?.own}`).join(", ");
      const answer = await admin.query<{ taken: boolean }>(
        `select (${rule.expression}) is distinct from false as taken from (select ${empty}) as empty`,
      );
      rule.harmless = answer.rows[0]?.taken === true;
    }
  }
}
