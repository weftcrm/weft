// SPDX-License-Identifier: AGPL-3.0-only
// Runs inside the candidate image, on disposable databases only.
//
//   node catalog.ts plan OUTPUT [EXTRA.sql...]
//     On an empty copy of the previous database (WEFT_ADMIN_DATABASE_URL and
//     WEFT_MIGRATOR_DATABASE_URL): applies the newer migrations one at a time, compares the
//     catalogs, and writes plan.json, approval.json and keys.json to OUTPUT. The key that signs
//     the approval is made here and never leaves this process.
//   node catalog.ts migrate [EXTRA.sql...]
//     Applies the shipped migrations, then the extra ones of a deliberate break.
import { generateKeyPairSync, sign } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import pg from "pg";
import { checksumOf, loadShippedMigrations, migrate } from "../../src/admin.ts";
import { INTENDED_GRANTS } from "../../src/grants.ts";
import { keyFingerprint, publicDer } from "../../src/plugin-runner/report-key.ts";
import type { ReturnApproval } from "../../src/return-approval.ts";
import { inventory } from "../../src/return-catalog.ts";
import { planReturn, type Snapshot } from "./plan.ts";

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

const need = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};
const [command, ...rest] = process.argv.slice(2);
const output = command === "plan" ? rest.shift() : undefined;

const shipped = await loadShippedMigrations();
const migrations = [...shipped];
for (const file of rest)
  migrations.push({
    version: migrations.length + 1,
    name: `${String(migrations.length + 1).padStart(4, "0")}_${basename(file, ".sql")}`,
    sql: await readFile(file, "utf8"),
  });

const migrator = new pg.Client({ connectionString: need("WEFT_MIGRATOR_DATABASE_URL") });
await migrator.connect();
try {
  if (command === "migrate") {
    const { applied } = await migrate(migrator, migrations);
    console.log(`Applied ${applied.join(", ") || "nothing"}.`);
  } else if (command === "plan" && output) await plan(output);
  else throw new Error("Usage: catalog.ts plan OUTPUT [EXTRA.sql...] | migrate [EXTRA.sql...]");
} finally {
  await migrator.end();
}

async function plan(directory: string) {
  const admin = new pg.Client({ connectionString: need("WEFT_ADMIN_DATABASE_URL") });
  await admin.connect();
  try {
    const known = async () =>
      (await admin.query("select count(*)::int as n from weft_meta.schema_migrations")).rows[0].n;
    const snapshot = async (migration: string): Promise<Snapshot> => ({
      migration,
      catalog: await inventory(admin),
      grants: (await admin.query(GRANTS, [Object.keys(INTENDED_GRANTS)])).rows.map((r) => r.entry),
    });
    const start: number = await known();
    const snapshots = [await snapshot(migrations[start - 1]?.name ?? "")];
    const newer = migrations.slice(start);
    for (const { version, name } of newer) {
      await migrate(migrator, migrations, version);
      snapshots.push(await snapshot(name));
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
      `${newer.length} newer migration(s): ${added.length} additions, ${functions.length} new functions, ${replaced.length} new bodies, ${grants.length} grants, ${result.breaks.length} breaks.`,
    );
  } finally {
    await admin.end();
  }
}
