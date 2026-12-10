// SPDX-License-Identifier: AGPL-3.0-only
// Sleeps inside an admitted action after the pending attempt commits, so a test
// can kill the process before the business write.
import { writeFileSync } from "node:fs";
import type { ActionDef } from "../../src/actions.ts";
import { createActionRegistry } from "../../src/audit.ts";
import { INSTALLER } from "../../src/index.ts";
import { placesPool } from "./places.ts";

const companyId = process.env.WEFT_COMPANY_ID ?? "";
const ready = process.env.WEFT_READY ?? "";

const removed: ActionDef = {
  id: "test.site.removed",
  version: 1,
  target: "company",
  allow: { system: [] },
  undo: { kind: "inverse", action: "test.site.added@1" },
  async run() {
    return {};
  },
};

const added: ActionDef = {
  id: "test.site.added",
  version: 1,
  target: "company",
  allow: { system: ["installer"] },
  undo: { kind: "inverse", action: "test.site.removed@1" },
  async run(_data, call) {
    writeFileSync(ready, call.callId);
    await new Promise((resolve) => setTimeout(resolve, 60_000));
    return { output: "added Milano" };
  },
};

const registry = createActionRegistry([removed, added]);
// The database of the test holds the places (places.ts), which createPool() refuses.
const pool = placesPool(process.env.WEFT_DATABASE_URL ?? "");
try {
  await registry.perform(pool, {
    companyId,
    actor: INSTALLER,
    via: "cli",
    action: "test.site.added@1",
    target: { kind: "company", id: companyId },
    input: { name: "Milano" },
  });
} finally {
  await pool.end();
}
