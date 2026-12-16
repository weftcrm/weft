// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, it } from "vitest";
import { MIGRATIONS, MIGRATOR_ROLE, RUNTIME_ROLE, readDatabaseStatus } from "../../src/index.ts";
import { createTestDatabase, type TestDatabase } from "../../src/testing.ts";

const databases: TestDatabase[] = [];

async function database(options: { migrate?: boolean } = {}): Promise<TestDatabase> {
  const created = await createTestDatabase(options);
  databases.push(created);
  return created;
}

afterEach(async () => {
  await Promise.all(databases.splice(0).map((created) => created.drop()));
});

describe("database status", () => {
  it("reports the PostgreSQL major, every migration applied and row-level security on", async () => {
    const runtime = await (await database()).connect(RUNTIME_ROLE);

    const status = await readDatabaseStatus(runtime);

    const version = await runtime.query<{ server_version_num: string }>("show server_version_num");
    expect(status.postgresMajor).toBe(
      Math.floor(Number(version.rows[0]?.server_version_num) / 10000),
    );
    if (process.env.PG_MAJOR) expect(status.postgresMajor).toBe(Number(process.env.PG_MAJOR));
    expect(status.migrations).toEqual({
      applied: MIGRATIONS.length,
      total: MIGRATIONS.length,
      upToDate: true,
    });
    const tables = (
      await runtime.query(
        "select count(*)::int as total from pg_catalog.pg_tables where schemaname = 'weft'",
      )
    ).rows[0].total;
    expect(tables).toBeGreaterThan(0);
    expect(status.rowLevelSecurity).toEqual({
      tables,
      protectedTables: tables,
      roleCanBypass: false,
      active: true,
    });
  });

  it("reports no migration and no protection on a database that was never migrated", async () => {
    const runtime = await (await database({ migrate: false })).connect(RUNTIME_ROLE);

    const status = await readDatabaseStatus(runtime);

    expect(status.migrations).toEqual({ applied: 0, total: MIGRATIONS.length, upToDate: false });
    expect(status.rowLevelSecurity.active).toBe(false);
  });

  it("counts a migration whose checksum differs as not applied", async () => {
    const runtime = await (await database()).connect(RUNTIME_ROLE);
    const changed = MIGRATIONS.map((entry) =>
      entry.version === 3 ? { ...entry, checksum: "0".repeat(64) } : entry,
    );

    const status = await readDatabaseStatus(runtime, changed);

    expect(status.migrations).toEqual({
      applied: MIGRATIONS.length - 1,
      total: MIGRATIONS.length,
      upToDate: false,
    });
  });

  it("reports protection off for a connection that can bypass it or owns the tables", async () => {
    const migrated = await database();

    const admin = await readDatabaseStatus(await migrated.connect("admin"));
    expect(admin.rowLevelSecurity).toMatchObject({ roleCanBypass: true, active: false });

    const owner = await readDatabaseStatus(await migrated.connect(MIGRATOR_ROLE));
    expect(owner.rowLevelSecurity).toMatchObject({ protectedTables: 0, active: false });
  });
});
