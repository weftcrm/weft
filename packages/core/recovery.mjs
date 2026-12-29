// SPDX-License-Identifier: AGPL-3.0-only
// One-shot, network-internal admin process. Journal bytes use pipes only.
import { readFileSync } from "node:fs";
import pg from "pg";
import { withCompany } from "./src/context.ts";
import { loadFixture } from "./src/fixture.ts";
import { issueInstallCode } from "./src/owner.ts";
import { createPool } from "./src/pool.ts";
import {
  closeReview,
  inReview,
  readReview,
  renewOwner,
  reopenSetup,
  setPhase,
} from "./src/recovery-review.ts";
import {
  applyRefused,
  applySalesDecisions,
  applyState,
  currentRefused,
  currentSalesDecisions,
  currentState,
  openReviews,
} from "./src/recovery-state.ts";
import { replayRights, replicateRights } from "./src/restore.ts";
import { coreStores } from "./src/rights.ts";

import { returnRequested } from "./src/version.ts";

if (returnRequested()) throw new Error("Return mode is for startup only, recovery is disabled");
const company = process.env.WEFT_COMPANY_ID;
const command = process.argv[2];
const pool =
  command === "bootstrap"
    ? createPool(process.env.WEFT_DATABASE_URL)
    : new pg.Pool({ connectionString: process.env.WEFT_MIGRATOR_DATABASE_URL });
const print = (value) => process.stdout.write(JSON.stringify(value));
const within = (work) => withCompany(pool, company, work);
const input = () => JSON.parse(readFileSync(0, "utf8"));
const needed = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
};
try {
  if (command === "bootstrap") {
    await loadFixture(pool, company, readFileSync(0, "utf8"));
  } else if (command === "snapshot") {
    const [state, refused, sales] = await within(async (client) => [
      await currentState(client),
      await currentRefused(client),
      await currentSalesDecisions(client),
    ]);
    await replicateRights(pool, company, {
      async replicate(company, entries, declarations) {
        print({ company, head: entries.length, entries, declarations, state, refused, sales });
      },
    });
  } else if (command === "review") {
    print(
      await within(async (client) => ({
        ...(await readReview(client)),
        open: await inReview(client),
        requests: await openReviews(client),
      })),
    );
  } else if (command === "close") {
    const decision = input();
    await within((client) => closeReview(client, company, decision));
  } else if (command === "owner") {
    const { owner } = input();
    const secret = needed("WEFT_AUTH_SECRET");
    const page = `${needed("WEFT_BASE_URL")}/reset-password`;
    print(await within((client) => renewOwner(client, owner, secret, page)));
  } else if (command === "setup") {
    await within((client) => reopenSetup(client, company));
    print(await issueInstallCode(pool, company));
  } else if (command === "replay") {
    const snapshot = input();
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
          notices = [
            ...(await applyState(client, snapshot.state)),
            ...(await applyRefused(client, snapshot.refused)),
            ...(await applySalesDecisions(client, snapshot.sales)),
          ];
          await setPhase(client, "review");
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
