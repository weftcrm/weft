// SPDX-License-Identifier: AGPL-3.0-only
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Trivial connection test for the PostgreSQL CI matrix (19 default, 18 also tested).
// It needs DATABASE_URL. PG_MAJOR must match the server major version; CI must set it.
const databaseUrl = process.env.DATABASE_URL;
const expectedMajor = process.env.PG_MAJOR;

describe("PostgreSQL connection", () => {
  const client = new pg.Client({ connectionString: databaseUrl });

  beforeAll(async () => {
    if (!databaseUrl) {
      throw new Error("DATABASE_URL is required for the database tests");
    }
    if (process.env.CI && !expectedMajor) {
      throw new Error("PG_MAJOR is required in CI, so each matrix job proves its server version");
    }
    await client.connect();
  });

  afterAll(async () => {
    await client.end();
  });

  it("runs a query", async () => {
    const result = await client.query<{ value: number }>("select 1 as value");
    expect(result.rows[0]?.value).toBe(1);
  });

  it("talks to the expected major version", async () => {
    const result = await client.query<{ server_version_num: string }>("show server_version_num");
    const versionNum = Number(result.rows[0]?.server_version_num);
    const major = Math.floor(versionNum / 10000);
    expect(major).toBeGreaterThanOrEqual(18);
    if (expectedMajor) {
      expect(major).toBe(Number(expectedMajor));
    }
  });
});
