// SPDX-License-Identifier: AGPL-3.0-only
// Reads migrations from packages/core/migrations. Every file there must be named
// NNNN_name.sql (four digits, then lowercase words joined by underscores), and the
// numbers must run 0001, 0002, 0003... The shipped files must also match the
// compiled list in manifest.ts, which the app uses to know how many migrations
// exist without reading files at run time.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MIGRATIONS, type MigrationEntry } from "./manifest.ts";
import { assertSequence, checksumOf, type Migration } from "./migrate.ts";

const FILE_NAME = /^(\d{4})_[a-z0-9]+(?:_[a-z0-9]+)*\.sql$/;

/** The folder that holds the shipped migrations. */
export function migrationsDirectory(): string {
  return join(fileURLToPath(new URL(".", import.meta.url)), "..", "migrations");
}

/** Reads and orders every migration in `directory`. */
export async function loadMigrations(directory: string): Promise<Migration[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const migrations: Migration[] = [];
  for (const entry of entries) {
    const match = FILE_NAME.exec(entry.name);
    if (!entry.isFile() || !match) {
      throw new Error(
        `${directory}: "${entry.name}" is not a migration file (expected NNNN_name.sql)`,
      );
    }
    migrations.push({
      version: Number(match[1]),
      name: entry.name.slice(0, -".sql".length),
      sql: await readFile(join(directory, entry.name), "utf8"),
    });
  }
  migrations.sort((a, b) => a.version - b.version);
  assertSequence(migrations);
  return migrations;
}

/** Differences between the migrations on disk and the compiled manifest. */
export function manifestProblems(
  migrations: readonly Migration[],
  manifest: readonly MigrationEntry[] = MIGRATIONS,
): string[] {
  const problems: string[] = [];
  const count = Math.max(migrations.length, manifest.length);
  for (let index = 0; index < count; index++) {
    const file = migrations[index];
    const entry = manifest[index];
    if (file === undefined) {
      problems.push(`manifest.ts lists ${entry?.name}, which has no file`);
    } else if (entry === undefined) {
      problems.push(
        `${file.name}.sql is not in manifest.ts: add { version: ${file.version}, name: "${file.name}", checksum: "${checksumOf(file.sql)}" }`,
      );
    } else if (
      entry.version !== file.version ||
      entry.name !== file.name ||
      entry.checksum !== checksumOf(file.sql)
    ) {
      problems.push(
        `${file.name}.sql does not match manifest.ts: expected { version: ${file.version}, name: "${file.name}", checksum: "${checksumOf(file.sql)}" }`,
      );
    }
  }
  return problems;
}

/** The shipped migrations, after checking them against the compiled manifest. */
export async function loadShippedMigrations(): Promise<Migration[]> {
  const migrations = await loadMigrations(migrationsDirectory());
  const problems = manifestProblems(migrations);
  if (problems.length > 0) throw new Error(problems.join("; "));
  return migrations;
}
