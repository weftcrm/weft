// SPDX-License-Identifier: AGPL-3.0-only
// Roles belong to the whole cluster. Two admin sessions connected to different
// databases must still provision them one after the other.
import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  provisionDatabase,
  provisionRoles,
  type RoleNames,
  withAdvisoryLock,
} from "../../src/admin.ts";

const PREFIX = `weft_l${randomBytes(4).toString("hex")}`;
const names: RoleNames = {
  migrator: `${PREFIX}_migrator`,
  runtime: `${PREFIX}_runtime`,
  jobs: `${PREFIX}_jobs`,
  business: `${PREFIX}_business`,
};
const databases = [`${PREFIX}_a`, `${PREFIX}_b`, `${PREFIX}_one`, `${PREFIX}_two`];

let admin: pg.Client;
let first: pg.Client;
let second: pg.Client;

function adminUrl(database?: string): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required for the database tests");
  if (database === undefined) return url;
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

beforeAll(async () => {
  // Both provisioning calls take their shared lock in the maintenance database.
  admin = new pg.Client({ connectionString: adminUrl("postgres") });
  await admin.connect();
  for (const database of databases.slice(0, 2)) {
    await admin.query(`create database ${admin.escapeIdentifier(database)}`);
  }
  first = new pg.Client({ connectionString: adminUrl(databases[0]) });
  second = new pg.Client({ connectionString: adminUrl(databases[1]) });
  await first.connect();
  await second.connect();
  await provisionRoles(admin, names);
});

afterAll(async () => {
  await first?.end();
  await second?.end();
  for (const database of databases) {
    await admin.query(`drop database if exists ${admin.escapeIdentifier(database)} with (force)`);
  }
  for (const role of [names.business, names.jobs, names.runtime, names.migrator]) {
    await admin.query(`drop role if exists ${admin.escapeIdentifier(role)}`);
  }
  await admin?.end();
});

it("provisions roles from two databases at the same time", async () => {
  // Hold the lock until both calls queue. Tag the new maintenance connections
  // so another suite waiting for the same lock cannot satisfy the assertion.
  vi.stubEnv("PGAPPNAME", PREFIX);
  let pending: Promise<PromiseSettledResult<void>[]> | undefined;
  try {
    await withAdvisoryLock(admin, "weft.provision", async () => {
      pending = Promise.allSettled([provisionRoles(first, names), provisionRoles(second, names)]);
      await expect
        .poll(
          async () => {
            const { rows } = await admin.query<{ waiting: number }>(
              `select count(*)::int as waiting from pg_catalog.pg_stat_activity
                where application_name = $1 and wait_event = 'advisory'
                  and pg_catalog.pg_backend_pid() = any(pg_catalog.pg_blocking_pids(pid))`,
              [PREFIX],
            );
            return rows[0]?.waiting;
          },
          { timeout: 10_000, interval: 20 },
        )
        .toBe(2);
    });
  } finally {
    vi.unstubAllEnvs();
    if (pending) {
      expect(await pending).toEqual([
        { status: "fulfilled", value: undefined },
        { status: "fulfilled", value: undefined },
      ]);
    }
  }
}, 15_000);

it("provisions two databases at the same time", async () => {
  await Promise.all([
    provisionDatabase(first, databases[2] ?? "", names),
    provisionDatabase(second, databases[3] ?? "", names),
  ]);
  const created = await admin.query<{ datname: string }>(
    "select datname from pg_catalog.pg_database where datname = any ($1) order by datname",
    [databases.slice(2)],
  );
  expect(created.rows.map((row) => row.datname)).toEqual(databases.slice(2).sort());
});
