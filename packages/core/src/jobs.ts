// SPDX-License-Identifier: AGPL-3.0-only
// One pass of the worker, the repeating pass, and the two steps of an external effect.
//
// runOnce() reconciles expired action attempts, sweeps expired leases (jobs back
// to the queue or dead, effects to unknown), deletes file bytes whose retention
// window has ended and old or read notifications (S24), fires due schedules
// into the outbox,
// turns undispatched outbox rows into jobs, and claims one job. That claim is
// committed before the handler runs. core.ping is finished and recorded in a
// second transaction, and only for the attempt count that claim stored. A kind
// with a handler in `handlers` (the reset requests of S08) is handled, then
// finished as succeeded, in one second transaction: the handler runs while the
// claim still holds the job (a database function can check that claim), and
// its writes commit only with the finish of that claim. When the claim no
// longer holds, the transaction is rolled back. When the handler throws, it is
// rolled back and the job is finished as failed, with a fixed error and no
// detail of the failure. Any other kind is finished as failed: no handler. A
// lease of 0 seconds cannot be finished; the next pass sweeps it and runs it once.
//
// runWorker() repeats that pass, with a bounded pause, until the signal aborts.
// A transient database or checkout error is logged and the loop continues after
// that same pause. Invalid configuration still stops the process. work --once is
// one pass, for diagnosis. The process that stays up uses the loop.
//
// deliverOneEffect() holds one pooled connection from the claim to the end. It
// commits sending, with a lease and a claim token, then locks the effect on that
// connection. The sweeper skips an effect it cannot lock, and it needs an expired
// lease. The provider is entered only after the locked connection answered, just
// before, that the claim still holds an unexpired lease, and only before that
// lease (less a margin) could have run out: so the row cannot have become
// unknown, even if the lock ended with its connection. The adapter only
// prepares the request; the delivery starts it itself, once, before that
// deadline. The receipt, failed, or unknown is written on the same connection,
// so a full pool cannot lose it. A connection that failed after the adapter was
// called writes nothing: the sweeper makes the row unknown. Unknown is not
// claimed again.

import { randomUUID } from "node:crypto";
import type pg from "pg";
import { refreshCalls } from "./active-customers.ts";
import { checkAiBudget } from "./ai/budget.ts";
import { cleanupPersonalAccounts } from "./ai/personal.ts";
import { runAutomation } from "./automation/engine.ts";
import { holdConnection, withCompany } from "./context.ts";
import { runConversationSequences } from "./conversations.ts";
import { sweepStoredFiles } from "./files.ts";
import {
  cleanContactIndexes,
  INDEX_BUILD_JOB,
  runContactIndexBuild,
  withIndexDdlLock,
} from "./index-build-worker.ts";
import { sweepMail } from "./mail/sweep.ts";
import { sweepNotifications } from "./notifications.ts";
import { sweepPlugins, sweepPurposeErasures } from "./plugins.ts";
import { sweepSalesReviewReminders } from "./rights.ts";

const LIMIT = 100;
const OWNER = /^[A-Za-z0-9_.:-]{1,80}$/;
const INTERVAL = /^(?:0|[1-9]\d*) (?:seconds?|minutes?)$/;

export interface WorkOptions {
  /** Lease owner. Defaults to a new id for this pass. */
  owner?: string;
  /** 0 to 3600. 0 expires immediately, so this pass cannot finish the job. */
  leaseSeconds?: number;
  /** Passed to the database as an interval. Seconds or minutes, for example "1 second". */
  backoff?: string;
  /** A next run older than this is a miss. For example "1 minute" or "0 seconds". */
  grace?: string;
  /** Claim one job and return without finishing it. The claim is already committed. */
  stopAfterClaim?: boolean;
  /**
   * Runs after the claim transaction has committed and before the job is finished.
   * A throw leaves the job leased. The next pass sweeps it once the lease expires.
   */
  afterClaim?: (job: { id: string; kind: string; attempts: number }) => Promise<void>;
  /** The handlers of job kinds other than core.ping. */
  handlers?: JobHandlers;
  /** Separate projection-owner connection for autocommit index DDL. */
  indexer?: pg.Pool;
}

export interface WorkResult {
  reconciled: number;
  sweptEffects: number;
  sweptJobs: number;
  fired: number;
  dispatched: number;
  claimed: string | null;
  finished: string | null;
}

/** What the claim committed, including the payload the provider must send. */
export interface ClaimedEffect {
  id: string;
  effectKey: string;
  idempotencyKey: string;
  payload: unknown;
}

export interface EffectOptions {
  /** 1 to 3600. A lease of 0 is refused here; the database function still allows it. */
  leaseSeconds?: number;
  /** After the claim commits, before the lock and the adapter. */
  beforeCall?: (effect: ClaimedEffect) => Promise<void>;
  /**
   * After the lock is taken and while it is still held, before the last lease
   * check and the adapter. A sweep during this pause cannot mark the row unknown.
   */
  afterFence?: (effect: ClaimedEffect) => Promise<void>;
  /**
   * After the last lease check, before the adapter is called. However long
   * this pause lasts, no request starts past the deadline that check set.
   */
  afterLastCheck?: (effect: ClaimedEffect) => Promise<void>;
  /**
   * After the adapter prepared its request, before the delivery checks the
   * deadline and starts it. A lock the adapter took through the gate is
   * still held during this pause.
   */
  afterPrepare?: (effect: ClaimedEffect) => Promise<void>;
  /** The process stopped after the claim. The adapter is not called. */
  stopAfterClaim?: boolean;
  /** The request answered and the process stopped before sent or failed was written. */
  stopAfterReply?: boolean;
}

interface JobRow {
  id: string;
  kind: string;
  attempts: number;
  payload: unknown;
}

/**
 * Handles one claimed job, in the transaction that finishes it: its writes
 * commit only with that finish. A throw rolls them back and fails the job.
 */
export type JobHandler = (client: pg.PoolClient, job: ClaimedJob) => Promise<void>;

/** A job as its handler sees it: the claim (owner and attempt) still holds it. */
export interface ClaimedJob {
  readonly id: string;
  readonly kind: string;
  readonly payload: unknown;
  /** The lease owner of this claim. */
  readonly owner: string;
  /** The attempt count this claim stored. */
  readonly attempt: number;
}

/** The claim ended before its handler's writes could be finished with it. */
class ClaimLostError extends Error {}

/** The handlers of the worker, by job kind. */
export type JobHandlers = Readonly<Record<string, JobHandler>>;

interface EffectRow {
  id: string;
  effect_key: string;
  idempotency_key: string;
  payload: unknown;
  claim_token: string;
}

/**
 * What the delivery gives the adapter and, later, the request it prepared: the
 * time limit, nothing else. The object is frozen, and nothing on it can start a
 * request.
 */
export interface EffectWindow {
  /** Aborts when the delivery connection fails or the lease ends. */
  readonly signal: AbortSignal;
  /**
   * No request may start at or after this time (the lease end, less a margin).
   * Give it to the provider as the request's expiry where the provider accepts one.
   */
  readonly deadline: Date;
}

/** What a request the delivery started returns. `failed` means the provider proved that nothing left. */
export type EffectDelivery = { messageId: string } | { failed: true };

/**
 * The delivery's own connection, lent to the adapter while it prepares, for
 * the last checks a request needs from the database. The first statement opens
 * a transaction of the effect's company; the delivery keeps it open until it
 * has called the prepared request's `start` (or decided that nothing starts),
 * and then rolls it back while the request runs: a lock taken through the gate
 * holds until the provider has been entered, not until it answers (it may
 * still be connecting), and nothing written through it stays. Each statement gets the effect's id, the
 * lease owner and the claim token of this delivery as its first three
 * parameters ($1, $2, $3), then `values`, so the database can check that the
 * claim still holds. No second connection is ever taken. After the adapter
 * has settled, the gate refuses every statement.
 */
export interface EffectGate {
  ask<R extends pg.QueryResultRow>(sql: string, values?: readonly unknown[]): Promise<R[]>;
}

/**
 * A request the adapter prepared and did not start. The delivery calls `start`
 * at most once, itself, only before the deadline and on a live connection, in
 * the same control flow that then writes the outcome.
 */
export interface PreparedRequest {
  start(window: EffectWindow): Promise<EffectDelivery>;
}

/**
 * What the adapter returns: `{ failed: true }` when it decided, without any
 * request, that nothing will leave; otherwise the request it prepared.
 */
export type EffectPlan = { failed: true } | PreparedRequest;

function assertOwner(owner: string): void {
  if (!OWNER.test(owner)) {
    throw new TypeError("owner must be 1 to 80 letters, digits, or . _ : -");
  }
}

function assertInterval(value: string, name: string): string {
  if (!INTERVAL.test(value)) {
    throw new TypeError(`${name} must be a number of seconds or minutes`);
  }
  return value;
}

function assertLease(leaseSeconds: number): void {
  if (!Number.isInteger(leaseSeconds) || leaseSeconds < 0 || leaseSeconds > 3600) {
    throw new TypeError("leaseSeconds must be an integer from 0 to 3600");
  }
}

function assertDeliveryLease(leaseSeconds: number): void {
  if (!Number.isInteger(leaseSeconds) || leaseSeconds < 1 || leaseSeconds > 3600) {
    throw new TypeError("leaseSeconds must be an integer from 1 to 3600");
  }
}

function assertIntervalMs(intervalMs: number): void {
  if (!Number.isInteger(intervalMs) || intervalMs < 50 || intervalMs > 60_000) {
    throw new TypeError("intervalMs must be an integer from 50 to 60000");
  }
}

async function count(
  client: pg.PoolClient,
  sql: string,
  values: readonly unknown[] = [],
): Promise<number> {
  const result = await client.query<{ n: number }>(sql, values as unknown[]);
  return result.rows[0]?.n ?? 0;
}

const TRANSIENT_ERRNO = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "ECONNABORTED",
]);

/**
 * A database or checkout failure the next pass may get past: no answer from the
 * server (refused or lost connection, a connection that is no longer queryable,
 * or node-postgres's own query read timeout, which has no SQLSTATE), or SQLSTATE
 * class 08, 40, 53, 57, 58, or 55P03. A TypeError is bad configuration and stops
 * the worker. Any other error of the server would happen again.
 */
function transientWorkerError(error: unknown): boolean {
  if (error instanceof TypeError) return false;
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string") {
    if (code === "55P03" || ["08", "40", "53", "57", "58"].includes(code.slice(0, 2))) {
      return true;
    }
    if (TRANSIENT_ERRNO.has(code)) return true;
    if (typeof (error as { severity?: unknown }).severity === "string") return false;
  }
  const message = error instanceof Error ? error.message : "";
  return /ECONNREFUSED|ECONNRESET|ETIMEDOUT|Connection terminated|Connection ended|socket hang up|not queryable|Query read timeout|timeout exceeded when trying to connect/.test(
    message,
  );
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", finish);
      resolve();
    }, ms);
    const finish = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", finish, { once: true });
  });
}

/** Writes one core.ping event. The worker turns it into a job. */
export async function enqueuePing(pool: pg.Pool, companyId: string): Promise<string> {
  return withCompany(pool, companyId, async (client) => {
    const result = await client.query<{ id: string }>(
      "select weft.append_outbox($1, $2::jsonb) as id",
      ["core.ping", "{}"],
    );
    const id = result.rows[0]?.id;
    if (id === undefined) throw new Error("the outbox did not return an id");
    return id;
  });
}

/** The newest ping of the company, or undefined when none has been recorded. */
export async function readLatestPing(pool: pg.Pool, companyId: string): Promise<Date | undefined> {
  return withCompany(pool, companyId, async (client) => {
    const result = await client.query<{ latest_ping: Date | null }>(
      "select weft.latest_ping() as latest_ping",
    );
    return result.rows[0]?.latest_ping ?? undefined;
  });
}

/** Independent cleanup transaction, also safe during a staged upgrade. */
export async function sweepAssistants(pool: pg.Pool, companyId: string): Promise<void> {
  await withCompany(pool, companyId, async (client) => {
    const ready = await client.query(
      "select to_regprocedure('weft.sweep_assistants()') is not null as ok",
    );
    if (ready.rows[0]?.ok) await client.query("select weft.sweep_assistants()");
  });
}

/** One pass: sweep, fire, dispatch, and at most one job. The claim commits first. */
export async function runOnce(
  pool: pg.Pool,
  companyId: string,
  options: WorkOptions = {},
): Promise<WorkResult> {
  const owner = options.owner ?? randomUUID();
  assertOwner(owner);
  const leaseSeconds = options.leaseSeconds ?? 30;
  assertLease(leaseSeconds);
  const backoff = assertInterval(options.backoff ?? "1 second", "backoff");
  const grace = assertInterval(options.grace ?? "1 minute", "grace");

  // Cleanup commits independently of dispatch, claim, and the handler.
  await withCompany(pool, companyId, (client) =>
    client.query("select weft.sweep_task_snapshots()"),
  );
  await withCompany(pool, companyId, (client) =>
    client.query("select weft.sweep_audit_retention()"),
  );
  // Old and read notifications (S24), a bounded batch in its own transaction.
  // A no-op until migration 0028 grants it.
  await sweepAssistants(pool, companyId);
  await checkAiBudget(pool, companyId);
  await sweepMail(pool, companyId);
  await cleanupPersonalAccounts(pool, companyId);
  await sweepNotifications(pool, companyId);
  await sweepSalesReviewReminders(pool, companyId);
  await sweepPlugins(pool, companyId);
  // A failing erasure batch never stops the worker; its items stay pending for
  // the next pass, and a failing item already ends in review on its own.
  try {
    await sweepPurposeErasures(pool, companyId);
  } catch (error) {
    if (transientWorkerError(error)) throw error;
    console.error("weft worker: purpose erasure could not finish");
  }
  if (!options.stopAfterClaim) {
    try {
      await runAutomation(pool, companyId);
    } catch (error) {
      if (transientWorkerError(error)) throw error;
      console.error("weft worker: automation could not finish");
    }
    try {
      await refreshCalls(pool, companyId);
    } catch (error) {
      if (transientWorkerError(error)) throw error;
      console.error("weft worker: call refresh could not finish");
    }
    try {
      await runConversationSequences(pool, companyId);
    } catch (error) {
      if (transientWorkerError(error)) throw error;
      console.error("weft worker: conversation sequences could not finish");
    }
  }
  // File bytes past their retention window (S23). Its own transaction, and a
  // no-op until migration 0024 is applied. One file that cannot be deleted
  // must not stop the jobs of this pass.
  try {
    await sweepStoredFiles(pool, companyId);
  } catch (error) {
    if (transientWorkerError(error)) throw error;
    console.error("weft worker: file retention could not finish");
  }

  const pass = await withCompany(pool, companyId, async (client) => {
    const reconciled = await count(client, "select weft.reconcile_expired_attempts() as n");
    const sweptEffects = await count(client, "select weft.sweep_effects() as n");
    const sweptJobs = await count(client, "select weft.sweep_jobs($1::interval) as n", [backoff]);
    const fired = await count(client, "select weft.fire_schedules($1::interval) as n", [grace]);
    // The duplicate checks of the company out of their window (S16).
    await client.query("select weft.sweep_duplicate_checks()");
    const dispatched = await count(client, "select weft.dispatch_outbox($1) as n", [LIMIT]);
    return { reconciled, sweptEffects, sweptJobs, fired, dispatched };
  });

  const claim = (allowIndex: boolean) =>
    withCompany(pool, companyId, async (client) => {
      if (allowIndex) {
        await client.query("select set_config('weft.claim_index_build','on',true)");
      }
      const rows = await client.query<JobRow>(
        "select id, kind, attempts, payload from weft.claim_job($1, $2)",
        [owner, leaseSeconds],
      );
      return rows.rows[0] ?? null;
    });

  // Lock before claiming an index job. A miss can still claim ordinary work.
  // Never reuse an attempt number or wait out a lease just for DDL contention.
  const locked =
    options.indexer === undefined
      ? undefined
      : await withIndexDdlLock(options.indexer, async (held) => {
          if (!options.stopAfterClaim) await cleanContactIndexes(held, companyId);
          const job = await claim(true);
          let finished = null;
          if (job?.kind === INDEX_BUILD_JOB && !options.stopAfterClaim) {
            if (options.afterClaim) await options.afterClaim(job);
            const done = await runContactIndexBuild(held, companyId, {
              id: job.id,
              owner,
              attempt: job.attempts,
            });
            if (done) {
              finished = job.id;
              await cleanContactIndexes(held, companyId);
            }
          }
          return { job, finished };
        });
  const { job, finished } = locked ?? { job: await claim(false), finished: null };
  const empty: WorkResult = { ...pass, claimed: job?.id ?? null, finished };
  if (job === null || job.kind === INDEX_BUILD_JOB || options.stopAfterClaim) return empty;

  if (options.afterClaim) await options.afterClaim(job);
  const finish = async (
    client: pg.PoolClient,
    state: "succeeded" | "failed",
    error: string | null,
  ): Promise<boolean> => {
    const finished = await client.query<{ ok: boolean }>(
      "select weft.finish_job($1, $2, $3, $4, $5) as ok",
      [job.id, owner, job.attempts, state, error],
    );
    return finished.rows[0]?.ok === true;
  };
  const handler = job.kind === "core.ping" ? undefined : options.handlers?.[job.kind];
  let ok: boolean;
  if (job.kind === "core.ping") {
    ok = await withCompany(pool, companyId, async (client) => {
      const done = await finish(client, "succeeded", null);
      if (done) await client.query("select weft.record_ping($1)", [job.id]);
      return done;
    });
  } else if (handler === undefined) {
    ok = await withCompany(pool, companyId, (client) => finish(client, "failed", "no handler"));
  } else {
    try {
      ok = await withCompany(pool, companyId, async (client) => {
        await handler(
          client,
          Object.freeze({
            id: job.id,
            kind: job.kind,
            payload: job.payload,
            owner,
            attempt: job.attempts,
          }),
        );
        // Rolls the handler's writes back when the claim no longer holds.
        if (!(await finish(client, "succeeded", null))) throw new ClaimLostError();
        return true;
      });
    } catch (error) {
      if (error instanceof ClaimLostError) return { ...empty, finished: null };
      // A lost connection leaves the job leased: the sweeper queues it again.
      if (transientWorkerError(error)) throw error;
      ok = await withCompany(pool, companyId, (client) =>
        finish(client, "failed", "the handler failed"),
      );
    }
  }
  return { ...empty, finished: ok ? job.id : null };
}

/** The adapter {@link deliverOneEffect} calls for each effect. */
export type EffectAdapter = Parameters<typeof deliverOneEffect>[3];

/** Most effects one pass delivers, so a long queue cannot hold up the jobs. */
const EFFECTS_PER_PASS = 20;

/**
 * Delivers pending effects with `adapter`, one after the other, until none is
 * pending or `max` (default 20) were claimed. Returns how many were claimed.
 */
export async function deliverPendingEffects(
  pool: pg.Pool,
  companyId: string,
  adapter: EffectAdapter,
  options: { owner?: string; max?: number } = {},
): Promise<number> {
  const owner = options.owner ?? randomUUID();
  assertOwner(owner);
  const max = options.max ?? EFFECTS_PER_PASS;
  let claimed = 0;
  while (claimed < max) {
    const state = await deliverOneEffect(pool, companyId, owner, adapter);
    if (state === "none") break;
    claimed++;
  }
  return claimed;
}

/**
 * Repeats {@link runOnce} until `signal` aborts, and after each pass delivers
 * the pending effects with `deliver` when it is given (the mail of S08). The
 * pause is `intervalMs` (50 to 60000, default 1000) and ends early when the
 * signal aborts. A transient database or checkout error is logged and the loop
 * waits that same pause, then tries again. Invalid configuration throws and
 * stops the process.
 */
export async function runWorker(
  pool: pg.Pool,
  companyId: string,
  options: WorkOptions & {
    intervalMs?: number;
    signal?: AbortSignal;
    deliver?: EffectAdapter;
  } = {},
): Promise<void> {
  const intervalMs = options.intervalMs ?? 1000;
  assertIntervalMs(intervalMs);
  while (!options.signal?.aborted) {
    try {
      await runOnce(pool, companyId, options);
      if (options.deliver !== undefined) {
        await deliverPendingEffects(pool, companyId, options.deliver);
      }
    } catch (error) {
      if (!transientWorkerError(error)) throw error;
      const message = error instanceof Error ? error.message : "the database could not be reached";
      console.error(`weft worker: ${message}`);
    }
    if (options.signal?.aborted) return;
    await sleep(intervalMs, options.signal);
  }
}

/**
 * Time kept back from the lease when deciding whether the provider may still be
 * entered: room for the adapter to start its request before the lease ends.
 */
const ENTRY_MARGIN_MS = 500;

/** The milliseconds left on this claim's lease, or null when it no longer holds the row. */
async function leaseLeft(
  client: pg.PoolClient,
  effect: EffectRow,
  owner: string,
): Promise<number | null> {
  const result = await client.query<{ left_ms: number | null }>(
    "select weft.hold_effect($1, $2, $3) as left_ms",
    [effect.id, owner, effect.claim_token],
  );
  return result.rows[0]?.left_ms ?? null;
}

/**
 * The adapter's answer: "failed" for `{ failed: true }`, the prepared start, or
 * undefined for anything else (the delivery then marks the row unknown). Each
 * property is read once. A read can throw (a getter): the caller decodes inside
 * the same catch as the adapter's own promise.
 */
function readPlan(plan: unknown): "failed" | ((window: EffectWindow) => unknown) | undefined {
  if (typeof plan !== "object" || plan === null) return undefined;
  const start: unknown = (plan as { start?: unknown }).start;
  const failed: unknown = (plan as { failed?: unknown }).failed;
  if (typeof start === "function") {
    return failed === undefined ? (start as (window: EffectWindow) => unknown) : undefined;
  }
  return start === undefined && failed === true ? "failed" : undefined;
}

/** The request's answer: a receipt with a message id, proof that nothing left, or undefined. */
function readDelivery(answer: unknown): EffectDelivery | undefined {
  if (typeof answer !== "object" || answer === null) return undefined;
  const messageId: unknown = (answer as { messageId?: unknown }).messageId;
  const failed: unknown = (answer as { failed?: unknown }).failed;
  if (typeof messageId === "string" && failed === undefined) {
    return { messageId };
  }
  return messageId === undefined && failed === true ? { failed: true } : undefined;
}

/**
 * Claims one pending effect and delivers it, on one pooled connection held from
 * the claim to the end, so a full pool cannot stop the receipt from being
 * written. `options` may be the lease in seconds.
 *
 * 1. The claim commits sending, with a lease and a claim token, before anything else.
 * 2. The same connection then locks the effect at session scope. The sweeper skips
 *    a row it cannot lock, so it cannot mark it unknown while this session lives.
 * 3. Just before the adapter, the locked session asks how much of the lease is
 *    left. The adapter is called only when that answer came, the connection has
 *    not failed, and less than that time (minus a margin) has passed since the
 *    question. The sweeper needs an expired lease too, so even a lock that ended
 *    with its session cannot let the row become unknown before the request starts.
 *    That same deadline is checked again after the signal and the window are
 *    built, just before the adapter, whatever pause came before.
 * 4. The adapter only prepares: it returns `{ failed: true }` when nothing will
 *    leave, or a prepared request. It gets the deadline and a signal, and nothing
 *    that starts a request. When it has settled, this function checks the deadline
 *    and the signal once more and, with no await in between, calls the prepared
 *    `start` itself, once: the provider is entered here, never past the deadline.
 *    What this process cannot close is the time between that start and the moment
 *    the provider accepts the request (a pause inside the adapter's request, the
 *    network): only a provider that rejects a request past the `deadline` it was
 *    given closes that window.
 *    The adapter may ask the database through the gate ({@link EffectGate}), on
 *    this same connection, with the claim: that transaction stays open, its locks
 *    held, until `start` has been called (the provider entered, perhaps still
 *    connecting), and is then rolled back while the request runs, before the
 *    outcome is written. So what the gate checked holds up to the start, and
 *    nothing waits on the provider's answer.
 * 5. The request's signal aborts when the connection fails or the lease ends. Its
 *    receipt, its proof that nothing left, or its throw is written on the same
 *    connection: sent, failed, or unknown. A plan of `{ failed: true }` is written
 *    as failed; an adapter that threw or returned anything else, an answer that
 *    throws when read, or a request refused at the deadline, leaves the row
 *    unknown. When the connection failed
 *    after the adapter was called, nothing is written and the row stays sending;
 *    the sweeper makes it unknown once the lease expires. Unknown is never sent again.
 *
 * Returns "none" when nothing was pending, and "unknown" when the claim no longer
 * held the row at step 3 (the adapter was not called). Throws, without calling
 * the adapter, when a step before the adapter fails; the row is then sending
 * and the sweeper makes it unknown. The connection goes back to the pool only
 * after the server confirmed the lock released and the company cleared;
 * otherwise it is discarded, and the server ends the session and its lock.
 */
export async function deliverOneEffect(
  pool: pg.Pool,
  companyId: string,
  owner: string,
  prepare: (effect: ClaimedEffect, window: EffectWindow, gate: EffectGate) => Promise<EffectPlan>,
  options: number | EffectOptions = {},
): Promise<"none" | "sending" | "sent" | "failed" | "unknown"> {
  const settings: EffectOptions = typeof options === "number" ? { leaseSeconds: options } : options;
  assertOwner(owner);
  const leaseSeconds = settings.leaseSeconds ?? 30;
  assertDeliveryLease(leaseSeconds);
  const held = await holdConnection(pool);
  let claimed: EffectRow | undefined;
  // From the lock call on, the lock is on this session. When its state is not
  // known (a lost answer, a failed unlock), the connection is discarded.
  let locked = false;
  let discard: unknown;
  // The transaction the gate opened, if it did: ended before anything else
  // runs on the connection.
  let gate: Promise<{ end(): Promise<void> }> | undefined;
  const endGate = async (): Promise<void> => {
    const opened = gate;
    gate = undefined;
    if (opened !== undefined) await (await opened).end();
  };

  const abandon = async (row: EffectRow): Promise<"unknown" | "sending"> => {
    try {
      await held.inCompany(companyId, (client) =>
        client.query("select weft.abandon_effect($1, $2, $3)", [row.id, owner, row.claim_token]),
      );
      return "unknown";
    } catch (error) {
      discard ??= error;
      return "sending";
    }
  };

  try {
    claimed = await held.inCompany(companyId, async (client) => {
      const result = await client.query<EffectRow>(
        "select id, effect_key, idempotency_key, payload, claim_token from weft.claim_effect($1, $2)",
        [owner, leaseSeconds],
      );
      return result.rows[0];
    });
    if (claimed === undefined) return "none";
    const row = claimed;
    const effect: ClaimedEffect = {
      id: row.id,
      effectKey: row.effect_key,
      idempotencyKey: row.idempotency_key,
      payload: row.payload,
    };
    if (settings.stopAfterClaim) return "sending";
    if (settings.beforeCall) await settings.beforeCall(effect);

    locked = true;
    const fenced = await held.inCompany(companyId, async (client) => {
      await client.query("select weft.lock_effect($1)", [row.id]);
      return leaseLeft(client, row, owner);
    });
    if (fenced === null) {
      await abandon(row);
      return "unknown";
    }
    if (settings.afterFence) await settings.afterFence(effect);

    const asked = performance.now();
    const left = await held.inCompany(companyId, (client) => leaseLeft(client, row, owner));
    const leaseEnd = asked + (left ?? 0);
    if (left === null || held.signal.aborted || performance.now() >= leaseEnd - ENTRY_MARGIN_MS) {
      await abandon(row);
      return "unknown";
    }

    if (settings.afterLastCheck) await settings.afterLastCheck(effect);

    // One absolute deadline for entry and for the start of the request.
    const entryDeadline = leaseEnd - ENTRY_MARGIN_MS;
    const signal = AbortSignal.any([
      held.signal,
      AbortSignal.timeout(Math.max(0, Math.floor(leaseEnd - performance.now()))),
    ]);
    const open = () => !signal.aborted && performance.now() < entryDeadline;
    const window: EffectWindow = Object.freeze({
      signal,
      deadline: new Date(Date.now() + (entryDeadline - performance.now())),
    });
    // Checked again after the signal and the window exist, just before the
    // adapter: a pause since the last check (a slow event loop, a stopped
    // process) may have used up the lease, and the driver may not yet have
    // reported a lost connection.
    if (!open()) {
      if (held.signal.aborted) return "sending";
      await abandon(row);
      return "unknown";
    }
    // The adapter prepares its request; it gets nothing that can start one.
    // Its answer is decoded here too: a property that throws when read (a
    // getter) counts as a failed preparation. It may ask the database through
    // the gate, on this connection, until it has settled.
    let lending = true;
    const questions: Promise<unknown>[] = [];
    const lent: EffectGate = Object.freeze({
      ask<R extends pg.QueryResultRow>(sql: string, values: readonly unknown[] = []) {
        if (!lending) {
          return Promise.reject(new Error("the gate is closed once the adapter has settled"));
        }
        const answer = (async () => {
          gate ??= held.open(companyId);
          await gate;
          const result = await held.client.query<R>(sql, [
            row.id,
            owner,
            row.claim_token,
            ...values,
          ]);
          return result.rows;
        })();
        questions.push(answer.catch(() => undefined));
        return answer;
      },
    });
    let plan: unknown;
    let step: ReturnType<typeof readPlan>;
    try {
      plan = await prepare(effect, window, lent);
      step = readPlan(plan);
    } catch {
      step = undefined;
    } finally {
      lending = false;
    }
    // A question the adapter did not wait for still ends before the connection is used again.
    await Promise.all(questions);
    // Only this code starts the prepared request, once, with no await between
    // the deadline check and the start, and the same control flow then writes
    // the outcome. A reaction the adapter queued on its own promise, before or
    // after this point, holds nothing from the delivery that can start it.
    if (held.signal.aborted) return "sending";
    let delivery: EffectDelivery | undefined;
    if (step === "failed") {
      delivery = { failed: true };
    } else if (step !== undefined) {
      if (settings.afterPrepare) await settings.afterPrepare(effect);
      if (!open()) {
        if (held.signal.aborted) return "sending";
        await endGate();
        return await abandon(row);
      }
      // The provider is entered here, once. Its answer is read when it comes,
      // so a throw is never left unhandled while the gate ends.
      let answer: Promise<EffectDelivery | undefined>;
      try {
        answer = Promise.resolve(Reflect.apply(step, plan, [window])).then(
          (reply) => readDelivery(reply),
          () => undefined,
        );
      } catch {
        answer = Promise.resolve(undefined);
      }
      answer = answer.catch(() => undefined);
      // The request is in the provider's hands: what the gate checked held up
      // to here, and its locks end now, while the request runs.
      let ended: unknown;
      try {
        await endGate();
      } catch (error) {
        ended = error;
        discard ??= error;
      }
      delivery = await answer;
      // The lock may have ended with the session, or the gate could not end:
      // whatever the provider did stays ambiguous, and no other connection
      // writes it. The row stays sending, then unknown.
      if (held.signal.aborted || ended !== undefined) return "sending";
    }
    // A plan that sends nothing: the gate ends here.
    try {
      await endGate();
    } catch (error) {
      // No receipt can be written: the row stays sending, then unknown.
      discard ??= error;
      return "sending";
    }
    if (delivery === undefined) return await abandon(row);
    if (settings.stopAfterReply) return "sending";
    const messageId = "messageId" in delivery ? delivery.messageId : null;
    try {
      const ok = await held.inCompany(companyId, async (client) => {
        const result = await client.query<{ ok: boolean }>(
          "select weft.finish_effect($1, $2, $3, $4, $5) as ok",
          [row.id, owner, row.claim_token, messageId === null ? "failed" : "sent", messageId],
        );
        return result.rows[0]?.ok === true;
      });
      if (ok) return messageId === null ? "failed" : "sent";
    } catch {
      // A receipt the database refused, or a write without an answer: unknown below.
    }
    return await abandon(row);
  } catch (error) {
    if (locked) discard ??= error;
    throw error;
  } finally {
    if (gate !== undefined) {
      try {
        await endGate();
      } catch (error) {
        discard ??= error;
      }
    }
    if (locked && discard === undefined && claimed !== undefined) {
      try {
        const result = await held.client.query<{ released: boolean }>(
          "select weft.unlock_effect($1) as released",
          [claimed.id],
        );
        if (result.rows[0]?.released !== true) {
          discard = new Error("the effect lock was not held by its delivery session");
        }
      } catch (error) {
        discard = error;
      }
    }
    await held.release(discard);
  }
}
