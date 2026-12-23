// SPDX-License-Identifier: AGPL-3.0-only
// One-shot, network-internal admin process. Journal bytes use pipes only.
import { readFileSync } from "node:fs";
import pg from "pg";
import { loadFixture } from "./src/fixture.ts";
import { createPool } from "./src/pool.ts";
import { replayRights, replicateRights } from "./src/restore.ts";
import { coreStores } from "./src/rights.ts";

const company = process.env.WEFT_COMPANY_ID;
const command = process.argv[2];
const pool =
  command === "bootstrap"
    ? createPool(process.env.WEFT_DATABASE_URL)
    : new pg.Pool({ connectionString: process.env.WEFT_MIGRATOR_DATABASE_URL });
try {
  if (command === "bootstrap") {
    await loadFixture(pool, company, readFileSync(0, "utf8"));
  } else if (command === "snapshot") {
    await replicateRights(pool, company, {
      async replicate(company, entries, declarations) {
        process.stdout.write(
          JSON.stringify({ company, head: entries.length, entries, declarations }),
        );
      },
    });
  } else if (command === "replay") {
    const snapshot = JSON.parse(readFileSync(0, "utf8"));
    await replayRights(
      pool,
      company,
      {
        async verifiedSnapshot(id) {
          return id === snapshot.company ? snapshot : null;
        },
      },
      coreStores,
      new Map(),
    );
  } else {
    throw new Error("Unknown recovery command");
  }
} finally {
  await pool.end();
}
