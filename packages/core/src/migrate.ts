// SPDX-License-Identifier: AGPL-3.0-only
// The migration runner. It applies plain SQL migrations in version order, each in
// its own transaction, as weft_migrator, under an advisory lock, and records each
// one with its SHA-256 checksum in weft_meta.schema_migrations.
//
// - Idempotent: a migration that is recorded is never run again.
// - Locked: concurrent runners on one database run one after the other; the later
//   ones find everything applied and do nothing.
// - Strict: it refuses a recorded migration whose file changed, a database that has
//   migrations this code does not know, and any role other than weft_migrator.
// Migrations must not contain transaction control (begin, commit, rollback) or
// statements that cannot run in a transaction (create index concurrently).
import { createHash } from "node:crypto";
import type pg from "pg";
import { OFFICIAL_RELEASE } from "./plugin-integrity/release.ts";
import { MIGRATION_LOCK, MIGRATOR_ROLE, withAdvisoryLock } from "./roles.ts";
import { returnRequested, weftVersion } from "./version.ts";

export interface Migration {
  /** 1, 2, 3...: the order in which migrations run. */
  version: number;
  /** The file name without ".sql", for example "0001_foundation". */
  name: string;
  sql: string;
}

export interface MigrateResult {
  /** Names of the migrations this run applied, in order. */
  applied: string[];
  /** How many migrations were already recorded before this run. */
  alreadyApplied: number;
}

export { MIGRATION_LOCK };

/** SHA-256 of the migration text, in hex. */
export function checksumOf(sql: string): string {
  return createHash("sha256").update(sql, "utf8").digest("hex");
}

const BOOKKEEPING = `
create schema if not exists weft_meta;
create table if not exists weft_meta.schema_migrations (
  version integer primary key check (version > 0),
  name text not null unique,
  checksum text not null,
  applied_at timestamptz not null default now()
);`;

/** Checks that versions run 1, 2, 3... with no gap or duplicate. */
export function assertSequence(migrations: readonly Pick<Migration, "version" | "name">[]): void {
  migrations.forEach((migration, index) => {
    if (migration.version !== index + 1) {
      throw new Error(
        `migration ${migration.name} has version ${migration.version}, expected ${index + 1}: versions run 1, 2, 3... with no gap or duplicate`,
      );
    }
  });
}

export async function migrate(
  client: pg.ClientBase,
  migrations: readonly Migration[],
  through = migrations.length,
): Promise<MigrateResult> {
  if (returnRequested())
    throw new Error("Return mode is for startup only, migrations are disabled");
  assertSequence(migrations);
  const role = await client.query<{ name: string; superuser: boolean; bypassrls: boolean }>(
    `select rolname as name, rolsuper as superuser, rolbypassrls as bypassrls
       from pg_catalog.pg_roles where rolname = current_user`,
  );
  const current = role.rows[0];
  if (current?.name !== MIGRATOR_ROLE || current.superuser || current.bypassrls) {
    throw new Error(
      `migrations must run as ${MIGRATOR_ROLE} (not a superuser, no BYPASSRLS), not as "${current?.name ?? "unknown"}"`,
    );
  }

  return withAdvisoryLock(client, MIGRATION_LOCK, async () => {
    await client.query(BOOKKEEPING);
    const recorded = await client.query<{ version: number; name: string; checksum: string }>(
      "select version, name, checksum from weft_meta.schema_migrations order by version",
    );
    recorded.rows.forEach((row, index) => {
      const migration = migrations[row.version - 1];
      if (migration === undefined) {
        throw new Error(
          `the database has migration ${row.name}, which this code does not know: the database is newer than the code`,
        );
      }
      if (row.version !== index + 1) {
        throw new Error(
          `the database records migration ${row.name} but not every migration before it`,
        );
      }
      if (row.name !== migration.name || row.checksum !== checksumOf(migration.sql)) {
        throw new Error(
          `migration ${migration.name} differs from the one applied as ${row.name} (checksum ${row.checksum}): applied migrations never change, add a new one`,
        );
      }
    });

    const applied: string[] = [];
    for (const migration of migrations.slice(recorded.rows.length, through)) {
      await client.query("begin");
      try {
        if (migration.name === "0052_acceptance_version") {
          // Source archives may have no commit metadata.
          const version = weftVersion();
          if (version)
            await client.query("select set_config('weft.source_version', $1, true)", [version]);
        }
        await client.query(migration.sql);
        await client.query(
          "insert into weft_meta.schema_migrations (version, name, checksum) values ($1, $2, $3)",
          [migration.version, migration.name, checksumOf(migration.sql)],
        );
        await client.query("commit");
      } catch (error) {
        // Report the migration's error; if the rollback fails too, the connection
        // is gone and the server has rolled the transaction back already.
        await client.query("rollback").catch(() => undefined);
        throw new Error(
          `migration ${migration.name} failed and was rolled back: ${(error as Error).message}`,
          { cause: error },
        );
      }
      applied.push(migration.name);
    }
    if (through >= 37 && migrations[36]?.name === "0037_plugin_integrity") {
      await client.query(
        `with release as (
           select * from pg_catalog.jsonb_to_recordset($1::jsonb) as r(id text, publisher text)
         ), removed as (
           delete from weft_meta.official_plugins p
            where not exists (select from release r where (r.id, r.publisher) = (p.plugin_id, p.publisher))
         )
         insert into weft_meta.official_plugins (plugin_id, publisher)
           select id, publisher from release on conflict do nothing`,
        [JSON.stringify(OFFICIAL_RELEASE.map(({ id, publisher }) => ({ id, publisher })))],
      );
    }
    // Publish only the runner's bookkeeping, on the same database as each
    // connection. Business, assistant and indexer cannot read weft_meta.
    if (through >= 190 && migrations[189]?.name === "0190_contact_status_counts") {
      const commit = weftVersion();
      await client.query(`
        create or replace view weft.migration_history as
          select version, name, checksum, applied_at from weft_meta.schema_migrations;
        grant select on weft.migration_history to weft_business, weft_assistant, weft_indexer;
        comment on view weft.migration_history is ${commit ? client.escapeLiteral(commit) : "null"}`);
    }
    return { applied, alreadyApplied: recorded.rows.length };
  });
}
