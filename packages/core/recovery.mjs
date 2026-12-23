// SPDX-License-Identifier: AGPL-3.0-only
// One-shot, network-internal admin process. Journal bytes use pipes only.
import { readFileSync } from "node:fs";
import pg from "pg";
import { withCompany } from "./src/context.ts";
import { loadFixture } from "./src/fixture.ts";
import { createPool } from "./src/pool.ts";
import { applyState, currentState, openReviews } from "./src/recovery-state.ts";
import { replayRights, replicateRights } from "./src/restore.ts";
import { coreStores } from "./src/rights.ts";

const company = process.env.WEFT_COMPANY_ID;
const command = process.argv[2];
const pool =
  command === "bootstrap"
    ? createPool(process.env.WEFT_DATABASE_URL)
    : new pg.Pool({ connectionString: process.env.WEFT_MIGRATOR_DATABASE_URL });
const print = (value) => process.stdout.write(JSON.stringify(value));
try {
  if (command === "bootstrap") {
    await loadFixture(pool, company, readFileSync(0, "utf8"));
  } else if (command === "snapshot") {
    const state = await withCompany(pool, company, currentState);
    await replicateRights(pool, company, {
      async replicate(company, entries, declarations) {
        print({ company, head: entries.length, entries, declarations, state });
      },
    });
  } else if (command === "reviews") {
    print(await withCompany(pool, company, openReviews));
  } else if (command === "replay") {
    const snapshot = JSON.parse(readFileSync(0, "utf8"));
    let notices = [];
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
      {
        keepReviews: true,
        async settle(client) {
          notices = await applyState(client, snapshot.state);
        },
      },
    );
    print(notices);
  } else {
    throw new Error("Unknown recovery command");
  }
} finally {
  await pool.end();
}
