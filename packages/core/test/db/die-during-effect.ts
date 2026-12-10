// SPDX-License-Identifier: AGPL-3.0-only
// Sleeps inside effect delivery so a test can kill the process. "claim" sleeps
// after the sending commit and before the provider. "reply" writes a durable
// provider reply from the started request and sleeps before sent or failed is
// written.
import { writeFileSync } from "node:fs";
import { createPool, deliverOneEffect, JOBS_ROLE } from "../../src/index.ts";

const companyId = process.env.WEFT_COMPANY_ID ?? "";
const ready = process.env.WEFT_READY ?? "";
const reply = process.env.WEFT_REPLY ?? "";
const window = process.env.WEFT_WINDOW ?? "";

const pool = createPool(process.env.WEFT_JOBS_DATABASE_URL ?? "", { role: JOBS_ROLE });
try {
  await deliverOneEffect(
    pool,
    companyId,
    "killed-worker",
    async (effect) => ({
      start: async () => {
        writeFileSync(reply, `${effect.id}\n`);
        writeFileSync(ready, effect.id);
        await new Promise((resolve) => setTimeout(resolve, 60_000));
        return { messageId: "synthetic-1" };
      },
    }),
    window === "claim"
      ? {
          beforeCall: async (effect) => {
            writeFileSync(ready, effect.id);
            await new Promise((resolve) => setTimeout(resolve, 60_000));
          },
        }
      : {},
  );
} finally {
  await pool.end();
}
