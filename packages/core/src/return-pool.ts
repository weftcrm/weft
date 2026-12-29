// SPDX-License-Identifier: AGPL-3.0-only
import pg from "pg";
import { digest } from "./plugin-runner/report-key.ts";
import { returnApproval } from "./return-approval.ts";
import { returnSession } from "./return-check.ts";
import { returnInventoryProblems, sessionProblems, UnsafeConnectionError } from "./session.ts";

const INTERVAL = 15_000;
type Review = { users: number; until: number; running?: Promise<void> };
const REVIEWS = Symbol.for("weft.return.reviews");
const processState = globalThis as { [REVIEWS]?: Map<string, Review> };
processState[REVIEWS] ??= new Map<string, Review>();
const reviews = processState[REVIEWS];
const sessions = new WeakMap<pg.ClientBase, { retire: number; verify: () => Promise<void> }>();

// A review is shared only while connections to this database hold the migration
// lock. Separate servers, databases and signed payloads cannot share results.
export async function admitReturn(client: pg.ClientBase, role: string) {
  const approval = await returnApproval();
  const identity = await returnSession(client, role);
  const issues = await sessionProblems(client, role, true);
  if (issues.length) throw new UnsafeConnectionError(role, issues);
  const key = identity + digest(JSON.stringify(approval));
  const review: Review = reviews.get(key) ?? { users: 0, until: 0 };
  reviews.set(key, review);
  review.users++;
  client.once("end", () => {
    if (--review.users === 0) reviews.delete(key);
  });

  async function refresh() {
    // Start the interval before the scan. No grace period for slow or failed scans.
    const until = performance.now() + INTERVAL;
    const live = await returnApproval();
    if (JSON.stringify(live) !== JSON.stringify(approval))
      throw new Error("Return approval changed");
    const problems = await returnInventoryProblems(client, role, live);
    if (problems.length) throw new UnsafeConnectionError(role, problems);
    review.until = until;
  }
  async function verify() {
    if (performance.now() >= review.until) {
      review.running ??= refresh().finally(() => {
        delete review.running;
      });
      await review.running;
    }
    if (performance.now() >= review.until || Date.now() >= Date.parse(approval.expiresAt))
      throw new Error("Expired return review or approval");
  }
  await verify();
  sessions.set(client, { retire: performance.now() + 40_000 + Math.random() * 20_000, verify });
}

type Callback = Parameters<pg.Pool["connect"]>[0];

// Both pool.query (callback) and direct borrowers (promise) pass through here.
// Recheck on first use after each interval even when all connections are warm.
// An idle process does no work and never lends a stale connection on resumption.
export class ReturnPool extends pg.Pool {
  override connect(): Promise<pg.PoolClient>;
  override connect(callback: Callback): void;
  override connect(callback?: Callback) {
    const pending = this.checkout();
    if (!callback) return pending;
    void pending.then(
      (client) => callback(undefined, client, client.release),
      (error) => callback(error, undefined, () => {}),
    );
  }

  private async checkout() {
    for (;;) {
      const client = await super.connect();
      const session = sessions.get(client);
      if (session && performance.now() >= session.retire) {
        client.release(true);
        continue;
      }
      let failed: Error | undefined;
      const onError = (err: Error) => {
        failed = err;
      };
      client.on("error", onError);
      try {
        if (!session) throw new Error("Missing return session");
        await session.verify();
        if (failed) throw failed;
        return client;
      } catch (error) {
        client.release(true);
        throw error;
      } finally {
        client.off("error", onError);
      }
    }
  }
}
