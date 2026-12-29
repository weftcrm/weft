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
import { type Detail, planReturn, type Snapshot } from "./plan.ts";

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

// What can refuse or change a write, named as in return-catalog.ts.
const DETAILS = `
  with relations as (
    select c.oid, format('%I.%I',nspname,relname) as path from pg_class c
      join pg_namespace s on s.oid = relnamespace
     where nspname like 'weft%' and relkind in ('r','p','v','m','f')
  )
  select 'constraint' as kind, path||'.'||quote_ident(conname) as name, path as "table",
         pg_get_constraintdef(k.oid,true) as definition,
         -- The column says it already.
         contype = 'n' as harmless
    from relations r join pg_constraint k on conrelid = r.oid
  union all
  select 'index', path||'.'||quote_ident(i.relname), path, pg_get_indexdef(i.oid),
         -- The constraint says it already.
         exists (select from pg_constraint k where k.conindid = i.oid and k.conrelid = r.oid)
    from relations r join pg_index on indrelid = r.oid join pg_class i on indexrelid = i.oid
  union all
  select 'trigger', path||'.'||quote_ident(tgname), path, pg_get_triggerdef(t.oid), false
    from relations r join pg_trigger t on tgrelid = r.oid where not tgisinternal
  union all
  select 'rule', path||'.'||quote_ident(rulename), path, pg_get_ruledef(w.oid), false
    from relations r join pg_rewrite w on ev_class = r.oid
  union all
  select 'column', path||'.'||quote_ident(attname), path,
         format_type(atttypid,atttypmod) || case when attgenerated <> '' then ', computed on every write'
           when attnotnull and not atthasdef and attidentity = '' then ', required and without a default'
           else '' end,
         attgenerated = '' and (not attnotnull or atthasdef or attidentity <> '')
    from relations r join pg_attribute a on attrelid = r.oid where attnum > 0 and not attisdropped`;

// The counters of this session have to be out before another one reads them.
const FLUSH = "select pg_stat_force_next_flush()";
const REWRITTEN = `
  select format('%I.%I',schemaname,relname) as "table", (n_tup_upd + n_tup_del)::int as rows
    from pg_stat_user_tables where schemaname like 'weft%'`;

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
    const written = async () =>
      new Map<string, number>(
        (await admin.query(REWRITTEN)).rows.map(({ table, rows }) => [table, rows]),
      );
    const snapshot = async (migration: string): Promise<Snapshot> => ({
      migration,
      catalog: await inventory(admin),
      grants: (await admin.query(GRANTS, [Object.keys(INTENDED_GRANTS)])).rows.map((r) => r.entry),
      details: (await admin.query<Detail>(DETAILS)).rows,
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
      const before = await written();
      await migrate(migrator, migrations, version);
      await migrator.query(FLUSH);
      const rows = [...(await written())]
        .map(([table, count]) => [table, count - (before.get(table) ?? 0)] as const)
        .filter(([, count]) => count > 0);
      snapshots.push({ ...(await snapshot(name)), rows: Object.fromEntries(rows) });
    }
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
