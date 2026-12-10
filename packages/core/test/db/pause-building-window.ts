// SPDX-License-Identifier: AGPL-3.0-only
// Delivers one effect and pauses the whole process while the delivery builds
// its window, inside the Object.freeze() of { signal, deadline }: after the
// last lease check, before the check that guards the adapter. The pause is
// synchronous, like a stopped process: nothing in this process runs, the
// driver does not see a lost connection. It writes WEFT_READY when it pauses
// and resumes once WEFT_RESUME exists, or after WEFT_PAUSE_MS. It prints the
// delivery's result and how often the adapter and the request ran.
import { existsSync, writeFileSync } from "node:fs";
import { createPool, deliverOneEffect, JOBS_ROLE } from "../../src/index.ts";

const companyId = process.env.WEFT_COMPANY_ID ?? "";
const ready = process.env.WEFT_READY ?? "";
const resume = process.env.WEFT_RESUME ?? "";
const pauseMs = Number(process.env.WEFT_PAUSE_MS ?? "0");
const leaseSeconds = Number(process.env.WEFT_LEASE_SECONDS ?? "30");

const sleeper = new Int32Array(new SharedArrayBuffer(4));
const pause = (): void => {
  writeFileSync(ready, "window");
  const until = pauseMs > 0 ? Date.now() + pauseMs : Date.now() + 20_000;
  while (Date.now() < until && !(pauseMs === 0 && existsSync(resume))) {
    Atomics.wait(sleeper, 0, 0, 20);
  }
};

let armed = false;
const freeze = Object.freeze;
Object.freeze = (<T>(value: T): Readonly<T> => {
  if (
    armed &&
    typeof value === "object" &&
    value !== null &&
    Reflect.ownKeys(value).join() === "signal,deadline"
  ) {
    armed = false;
    pause();
  }
  return freeze(value);
}) as typeof Object.freeze;

let prepared = 0;
let started = 0;
const pool = createPool(process.env.WEFT_JOBS_DATABASE_URL ?? "", { role: JOBS_ROLE });
try {
  const result = await deliverOneEffect(
    pool,
    companyId,
    "worker-window",
    async () => {
      prepared++;
      return {
        start: async () => {
          started++;
          return { messageId: "late-window" };
        },
      };
    },
    {
      leaseSeconds,
      afterLastCheck: async () => {
        armed = true;
      },
    },
  );
  process.stdout.write(`${JSON.stringify({ result, prepared, started })}\n`);
} finally {
  await pool.end();
}
