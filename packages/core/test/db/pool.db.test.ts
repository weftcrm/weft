// SPDX-License-Identifier: AGPL-3.0-only

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createPool, RUNTIME_ROLE, withCompany } from "../../src/index.ts";
import { createTestDatabase, type TestDatabase } from "../../src/testing.ts";

let database: TestDatabase;

beforeAll(async () => {
  database = await createTestDatabase();
});

afterAll(async () => {
  await database?.drop();
});

describe("runtime pool", () => {
  it("stops a statement on the server and a query on the client when they take too long", async () => {
    const url = database.urlFor(RUNTIME_ROLE);
    const onServer = createPool(url, { statementTimeoutMillis: 200 });
    const onClient = createPool(url, { statementTimeoutMillis: 0, queryTimeoutMillis: 500 });
    try {
      let started = Date.now();
      const cancelled = await onServer
        .query("select pg_catalog.pg_sleep(3)")
        .catch((caught: unknown) => caught);
      expect((cancelled as { code?: string }).code).toBe("57014"); // query_canceled
      expect(Date.now() - started).toBeLessThan(2_000);

      started = Date.now();
      const timedOut = await onClient
        .query("select pg_catalog.pg_sleep(3)")
        .catch((caught: unknown) => caught);
      expect(String(timedOut)).toMatch(/Query read timeout/);
      expect(Date.now() - started).toBeLessThan(2_000);

      // Both pools answer again: the connection that timed out was dropped.
      expect((await onServer.query("select 1 as one")).rows).toEqual([{ one: 1 }]);
      expect((await onClient.query("select 1 as one")).rows).toEqual([{ one: 1 }]);
    } finally {
      await onServer.end();
      await onClient.end();
    }
  });

  it("reports an idle connection that fails, drops it and works again", async () => {
    const failures: Error[] = [];
    const pool = createPool(database.urlFor(RUNTIME_ROLE), {
      onIdleError: (error) => failures.push(error),
    });
    try {
      await pool.query("select 1");
      expect(pool.idleCount).toBe(1);

      // What a server restart does to idle connections.
      const admin = await database.connect("admin");
      await admin.query(
        `select pg_catalog.pg_terminate_backend(pid) from pg_catalog.pg_stat_activity
          where datname = $1 and usename = $2`,
        [database.name, RUNTIME_ROLE],
      );

      await vi.waitFor(() => expect(failures).toHaveLength(1));
      expect(failures[0]?.message).toMatch(/terminating connection/);
      expect(pool.idleCount).toBe(0);
      expect((await pool.query("select 1 as one")).rows).toEqual([{ one: 1 }]);
    } finally {
      await pool.end();
    }
  });

  it("rejects the work of a connection lost inside withCompany(), drops it and works again", async () => {
    const pool = createPool(database.urlFor(RUNTIME_ROLE), { max: 1 });
    const admin = await database.connect("admin");
    try {
      const companyId = randomUUID();
      let pid = 0;
      const lost = await withCompany(pool, companyId, async (client) => {
        pid =
          (await client.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]?.pid ?? 0;
        const sleeping = client.query("select pg_catalog.pg_sleep(5)");
        // It may fail before it is awaited: mark it handled now, await it below.
        sleeping.catch(() => undefined);
        await admin.query("select pg_catalog.pg_terminate_backend($1)", [pid]);
        await sleeping;
      }).catch((caught: unknown) => caught);
      expect(lost).toBeInstanceOf(Error);
      // Let the end of the socket arrive: it must not be an unhandled error.
      await new Promise((resolve) => setTimeout(resolve, 200));
      const again = await withCompany(pool, companyId, (client) =>
        client.query<{ pid: number }>("select pg_backend_pid() as pid"),
      );
      expect(again.rows[0]?.pid).not.toBe(pid);
    } finally {
      await admin.end();
      await pool.end();
    }
  });
});
