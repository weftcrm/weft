// SPDX-License-Identifier: AGPL-3.0-only
// Sales is on for quote writes only while this server has an approved barrier
// report. The database refuses a write too unless Vendite is enabled and
// provides sales.quotes. Each quote write action checks the barrier inside its call,
// so a direct call and a history undo are refused alike. Reads stay open.
// S41 extends the database check to an explicitly bound replacement.
import { stat } from "node:fs/promises";
import { join } from "node:path";
import * as gate from "./plugin-runner/gate.ts";
import { managedBarrierConfigured } from "./plugin-runner/managed.ts";
import { repositoryRoot } from "./repository-root.ts";

/** A quote write refused because Sales is off. Quotes stay readable. */
export class QuoteSalesOffError extends Error {
  readonly code = "sales_off" as const;

  constructor() {
    super("Sales is off, so quotes are read only");
    this.name = "QuoteSalesOffError";
  }
}

/** True while the live barrier report of this server is approved. */
export async function salesBarrierReady(): Promise<boolean> {
  return (await gate.targetBarrierStatus(repositoryRoot())) === "barrier_ready";
}

/** Throws QuoteSalesOffError unless the live barrier report is approved. */
export async function requireSalesBarrier(): Promise<void> {
  if (!(await salesBarrierReady())) throw new QuoteSalesOffError();
}

// Only discovery may reuse a fingerprint. Calls and confirmed writers
// check the live report, even immediately after listing the tools.
export function salesDiscoveryBarrier() {
  const report = join(repositoryRoot(), gate.TARGET_REPORT);
  let cached: { mtime: number; until: number; ready: Promise<boolean> } | undefined;
  return async () => {
    if (managedBarrierConfigured()) return salesBarrierReady();
    const mtime = await stat(report).then(
      (s) => s.mtimeMs,
      () => null,
    );
    if (mtime === null) {
      cached = undefined;
      return false;
    }
    const now = performance.now();
    if (!cached || cached.mtime !== mtime || cached.until <= now)
      cached = { mtime, until: now + 3000, ready: salesBarrierReady() };
    return cached.ready;
  };
}
