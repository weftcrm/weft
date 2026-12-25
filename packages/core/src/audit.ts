// SPDX-License-Identifier: AGPL-3.0-only
// The registry that carries out actions, and the fact every allowed call leaves
// in the action log.
//
// createActionRegistry() checks a set of definitions (actions.ts) and keeps their
// handlers in a closure: what it returns can describe an action, decide on a call
// and carry out an allowed one, and nothing more. No handler, and no lookup that
// returns one, leaves the registry. The package exports only the registry of the
// core (core-actions.ts), so an action that is not registered there cannot run
// through any entry point of the package.
//
// perform() decides on the call (authorize.ts), then asks the registry of the
// database (weft.admit_action(), migration 0004) whether it admits the same call;
// a call either one denies ends there, runs nothing and leaves no fact and no
// attempt. An allowed call gets an id, commits a pending attempt, then runs its handler,
// which may run only the statements its definition declares, by name, with its
// values (ActionData): the registry owns the transaction and its company
// context, and a handler can neither end it nor use it after returning. Then the
// audit writer of the database (weft.record_action()) writes the call's fact as
// "succeeded", with the body the action keeps, and the transaction commits: the
// effect and its fact are kept together or not at all. A handler may name
// follow-up actions. The registry runs each one in that same transaction, on
// an attempt of its own, before the call's fact is written. A follow that
// fails rolls the call back with it. Nested follows stop at three levels.
// Follow is core-internal. A plugin action cannot return one; opening that
// to plugins is a later decision.
//
// When that transaction does not commit (the handler throws, a statement fails,
// the commit fails), perform() writes the fact again under the same id as
// "failed", in a transaction of its own, with no body; nothing of the effect was
// kept. When the answer to the commit is lost, perform() cannot know whether the
// commit happened, and does the same: the id is the primary key of the facts, so
// if the commit did happen its "succeeded" fact already holds the id, the
// "failed" write changes nothing, and the database answers "succeeded". Either
// way the call has exactly one fact, and it says what really happened. A
// recovery that fails for a reason that may pass (no connection, a lost answer, a
// transient error of the server, a lock timeout) is tried again on another
// connection, under the same id, a bounded number of times (RECOVERY_DELAYS_MS).
//
// Before the handler runs, perform() commits a pending row in weft.action_attempts
// (migration 0006) under the call id, with a lease. The effect transaction extends
// that lease, runs the handler, writes "succeeded" and marks the attempt
// reconciled, then commits: the effect and its fact are still kept together.
// A denied call never commits an attempt. When the effect transaction does not
// commit, the failed fact and the reconciled attempt commit together. If every
// recovery attempt fails for a reason that may pass, perform() reconciles the
// pending row itself, through weft.reconcile_action_attempt(), which writes
// "failed" via the audit writer unless a fact is already stored. A refusal that
// would happen again is not reconciled here: the pending row stays, and a later
// pass of the worker reconciles it once its lease has expired. If the process
// dies first, that same pass writes the one missing fact. A recovery that cannot
// be reconciled either (the database never answers) still reports recorded
// "unknown"; the pending row is what a restart reconciles.
//
// A person's call (S10) proves the person's session to the database in each of
// its transactions through the credential adapter before the call is
// admitted: the database admits it, and records its fact, only for the person
// of that session, never for whoever the actor's id names. A person's call
// reaches the log only through the functions of the person (migration 0011):
// weft.admit_person_action(), weft.open_person_attempt(),
// weft.touch_person_attempt(), then weft.finish_person_call(), which writes the
// "succeeded" fact and closes the attempt in one step, or
// weft.fail_person_call(), which ends a failed call of this process. Its
// pending row is never reconciled by this process with
// weft.reconcile_action_attempt(): the worker does it once the lease expires.
//
// The app cannot read the log: no route lists audit rows yet. readInstallation()
// asks the database for one time only, when Weft was installed.

import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type pg from "pg";
import {
  type ActionData,
  type ActionDef,
  type ActionFollow,
  type ActionInfo,
  type ActionOutcome,
  type Actor,
  actorName,
  type CheckedAction,
  checkDefinitions,
  parseActionRef,
  type Target,
  VIAS,
  type Via,
} from "./actions.ts";
import {
  type AuthorizationContext,
  type Decision,
  type DenialReason,
  decide,
} from "./authorize.ts";
import { COMPANY_SETTING, withCompany } from "./context.ts";
import { type Credential, proveCredential } from "./credentials.ts";
import type { PaymentCall } from "./quote-actions.ts";

/** A call that was denied. It ran nothing and left no fact. */
export class ActionDeniedError extends Error {
  readonly action: string;
  readonly reason: DenialReason;

  constructor(action: string, reason: DenialReason) {
    const why: Record<DenialReason, string> = {
      malformed: 'it is not named as "<id>@<version>"',
      unregistered: "no such action is registered",
      target: "the target is not a record of the kind the action applies to",
      actor: "the action does not allow this actor",
      database: "the registry of the database does not admit the call",
      disk: "the disk cap of the instance is reached, and only the owner can authorise a larger one",
      disk_stale:
        "the server has no recent measurement of the disk: nothing new is admitted until it measures again",
    };
    const name = parseActionRef(action) === undefined ? "an action" : `action ${action}`;
    super(`denied ${name}: ${why[reason]}`);
    this.name = "ActionDeniedError";
    this.action = action;
    this.reason = reason;
  }
}

/**
 * An allowed call whose transaction did not commit. `recorded` says what the
 * action log holds for `callId`: "failed" (nothing of the call was kept), or
 * "unknown" when no attempt to record the failure got an answer. "unknown" says
 * nothing about the log: the fact of the call may be missing, or the log may hold
 * either outcome, "failed" (a recovery committed but its answer was lost) or
 * "succeeded" (the call's own commit happened but its answer was lost).
 */
export class ActionFailedError extends Error {
  readonly action: string;
  readonly callId: string;
  readonly recorded: "failed" | "unknown";
  /** Why the outcome could not be recorded, when `recorded` is "unknown". */
  readonly recordingError?: unknown;

  constructor(
    action: string,
    callId: string,
    recorded: "failed" | "unknown",
    cause: unknown,
    recordingError?: unknown,
  ) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(
      recorded === "failed"
        ? `action ${action} failed and nothing of it was kept; call ${callId} is in the action log as failed: ${reason}`
        : `action ${action} failed and the action log could not record call ${callId}: ${reason}`,
      { cause },
    );
    this.name = "ActionFailedError";
    this.action = action;
    this.callId = callId;
    this.recorded = recorded;
    if (recordingError !== undefined) this.recordingError = recordingError;
  }
}

export interface ActionRequest {
  /** The company the call works for. */
  readonly companyId: string;
  readonly actor: Actor;
  readonly via: Via;
  /** "<id>@<version>" of a registered action. */
  readonly action: string;
  readonly target: Target;
  readonly input?: unknown;
  /** A record-scoped source fact. The database supplies the inverse input in the write transaction. */
  readonly undo?: { readonly kind: string; readonly id: string; readonly fact: string };
}

/** A set of checked definitions that can describe, decide on and carry out its own actions. */
export interface ActionRegistry {
  /** Every registered "<id>@<version>", sorted. */
  readonly refs: readonly string[];
  /** What the action registered as `ref` is, without its handler; undefined when there is none. */
  describe(ref: string): ActionInfo | undefined;
  /**
   * The decision on a call, deny by default. It describes the action and carries
   * no code. A person is allowed only when `pool` is given and the database,
   * with the person's session, admits the call now; otherwise the answer is
   * "database". It is an answer for this moment: perform() asks again.
   */
  authorize(
    ctx: AuthorizationContext,
    action: string,
    target: Target,
    pool?: pg.Pool,
  ): Promise<Decision>;
  /**
   * Decides on `request` and, when it is allowed, carries it out and records its
   * fact; returns the action's output. Throws ActionDeniedError when the call is
   * denied (nothing ran, no fact), and ActionFailedError when it was allowed but
   * its transaction did not commit (nothing kept; a "failed" fact, or "unknown").
   */
  perform<Output = unknown>(pool: pg.Pool, request: ActionRequest): Promise<Output>;
}

/** pg runs a query with the extended protocol, one statement only, when asked (pg 8.13 and later). */
interface ExtendedQuery extends pg.QueryConfig {
  queryMode: "extended";
}

/** The data operations of one call: its declared statements, open until the handler returns. */
function openData(client: pg.ClientBase, action: CheckedAction) {
  const ref = action.info.ref;
  const state = { open: true, refused: false };
  const data: ActionData = Object.freeze({
    async run<Row extends pg.QueryResultRow = pg.QueryResultRow>(
      statement: string,
      values: readonly unknown[] = [],
    ): Promise<pg.QueryResult<Row>> {
      if (!state.open) {
        state.refused = true;
        throw new Error(`${ref} has returned: its transaction is no longer open to it`);
      }
      const text = typeof statement === "string" ? action.statements.get(statement) : undefined;
      if (text === undefined) {
        state.refused = true;
        throw new Error(
          `${ref} declares no statement ${String(statement)}: a handler runs only the statements its definition declares`,
        );
      }
      const config: ExtendedQuery = { text, values: Array.from(values), queryMode: "extended" };
      return client.query<Row>(config);
    },
  });
  return {
    data,
    close: () => {
      state.open = false;
    },
    refused: () => state.refused,
  };
}

/** A frozen copy of `keys` of `value`, or `value` itself when it is not an object. */
function snapshot<T>(value: unknown, keys: readonly string[]): T {
  if (typeof value !== "object" || value === null) return value as T;
  const source = value as Record<string, unknown>;
  return Object.freeze(Object.fromEntries(keys.map((key) => [key, source[key]]))) as T;
}

/**
 * A frozen copy of the actor, read once: a component by name, or a person by
 * id in lowercase, the form the action log stores, with their session. Anything
 * else is kept as it came, for authorize() to deny.
 */
function copyActor(value: unknown): Actor {
  if (typeof value !== "object" || value === null) return value as Actor;
  const { kind, name, id, credential } = value as {
    kind?: unknown;
    name?: unknown;
    id?: unknown;
    credential?: Credential;
  };
  if (kind === "user") {
    return Object.freeze({
      kind,
      id: typeof id === "string" ? id.toLowerCase() : (id as string),
      credential: Object.freeze({ ...credential }) as Credential,
    });
  }
  return Object.freeze({ kind, name }) as Actor;
}

interface Call {
  readonly id: string;
  readonly actor: Actor;
  readonly via: Via;
  readonly action: ActionInfo;
  readonly target: Target;
}

/** Writes the fact of `call` through the audit writer; returns the outcome the log holds for it. */
async function record(
  client: pg.ClientBase,
  call: Call,
  outcome: "succeeded" | "failed",
  body: string | null,
): Promise<string | undefined> {
  const { id, actor, via, action, target } = call;
  const result = await client.query<{ outcome: string | null }>(
    "select weft.record_action($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb) as outcome",
    [
      id,
      outcome,
      actor.kind,
      actorName(actor),
      via,
      action.id,
      action.version,
      target.kind,
      target.id,
      body,
    ],
  );
  return result.rows[0]?.outcome ?? undefined;
}

/**
 * Refuses a call the registry of the database does not admit, before its
 * handler runs. A person's session is proved first, in the same transaction:
 * the database admits a person's call only for the person it proved. An
 * admitted call is then refused when it would grow an instance at its disk
 * cap (admitGrowth).
 */
async function admit(client: pg.ClientBase, actor: Actor, action: ActionInfo, target: Target) {
  try {
    if (actor.kind === "user") {
      if ((await proveCredential(client, actor.credential)) !== actor.id)
        throw new ActionDeniedError(action.ref, "database");
      await client.query("select weft.admit_person_action($1, $2, $3, $4)", [
        action.id,
        action.version,
        target.kind,
        target.id,
      ]);
    } else {
      await client.query("select weft.admit_action($1, $2, $3, $4, $5, $6)", [
        actor.kind,
        actorName(actor),
        action.id,
        action.version,
        target.kind,
        target.id,
      ]);
    }
  } catch (error) {
    if ((error as { code?: unknown }).code === "42501") {
      throw new ActionDeniedError(action.ref, "database");
    }
    throw error;
  }
  await admitGrowth(client, action);
}

/**
 * The SQLSTATEs of a refusal of the disk cap (migration 0014): full, beyond
 * the reserved margin, and a stale measurement.
 */
export const DISK_REFUSALS: readonly string[] = Object.freeze(["WFD01", "WFD02", "WFD03"]);

/** The reason of a denial for a refusal of the disk cap: a stale measurement is not the cap. */
function diskReason(error: unknown): "disk" | "disk_stale" {
  return (error as { code?: unknown }).code === "WFD03" ? "disk_stale" : "disk";
}

/** Whether `error` is the database refusing growth at the disk cap. */
export function isDiskRefusal(error: unknown): boolean {
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === "string" && DISK_REFUSALS.includes(code);
}

/**
 * After the registry admitted a call: refuses it (denied, "disk") when it would
 * grow an instance that has reached its disk cap (S13), or ("disk_stale") while
 * the server has no recent measurement of the disk. The database applies
 * the same check again when the call opens its attempt.
 */
async function admitGrowth(client: pg.ClientBase, action: ActionInfo): Promise<void> {
  // A database before migration 0014 keeps no disk budget, so it has no cap
  // to apply (the tests of earlier migrations run calls on one). Asked
  // without an error, which would end the transaction of the call.
  const budget = await client.query<{ present: boolean }>(
    "select pg_catalog.to_regprocedure('weft.disk_admits_action(text)') is not null as present",
  );
  if (budget.rows[0]?.present !== true) return;
  try {
    await client.query("select weft.disk_admits_action($1)", [action.id]);
  } catch (error) {
    if (isDiskRefusal(error)) throw new ActionDeniedError(action.ref, diskReason(error));
    throw error;
  }
}

/**
 * Runs `work`, and turns a refusal of the database (42501) into a denial of
 * `action`, and a refusal of the disk cap into a denial for that reason.
 */
async function deniedOnRefusal(action: ActionInfo, work: () => Promise<unknown>): Promise<void> {
  try {
    await work();
  } catch (error) {
    if ((error as { code?: unknown }).code === "42501") {
      throw new ActionDeniedError(action.ref, "database");
    }
    if (isDiskRefusal(error)) throw new ActionDeniedError(action.ref, diskReason(error));
    throw error;
  }
}

/**
 * The waits, in milliseconds, before each attempt to record a failed call: four
 * attempts within about a second, each on a connection of its own.
 */
export const RECOVERY_DELAYS_MS: readonly number[] = Object.freeze([0, 50, 200, 800]);

/** How long an attempt's lease lasts while this process is working on the call. */
const ATTEMPT_LEASE_SECONDS = 60;

/** Names this process on the attempt's lease. A restart is a different owner. */
const ATTEMPT_OWNER = randomUUID();

/**
 * Whether an attempt to record a failure may succeed if tried again: there was
 * no answer from the server (the connection failed, or its answer was lost), or
 * the server reported a transient condition (SQLSTATE class 08 connection, 40
 * transaction rollback, 53 insufficient resources, 57 operator intervention, 58
 * system error, or 55P03 lock not available, as when lock_timeout expires). Any
 * other error of the server, such as a refusal of the audit writer, would fail
 * again.
 */
function mayPass(error: unknown): boolean {
  const { code, severity } = (error ?? {}) as { code?: unknown; severity?: unknown };
  if (typeof severity !== "string" || typeof code !== "string") return true;
  return code === "55P03" || ["08", "40", "53", "57", "58"].includes(code.slice(0, 2));
}

/**
 * Records `call` as failed in a transaction of its own, under the same id, and
 * marks its attempt reconciled in that same transaction; says what the log now
 * holds for it. An attempt that fails for a reason that may pass is tried again
 * on another connection, up to RECOVERY_DELAYS_MS.length times. `exhausted` is
 * true only when every one of those attempts failed for a reason that may pass:
 * the caller then reconciles the pending row. A refusal that would happen again
 * is not exhausted, so the caller does not open another connection.
 */
async function recordFailure(
  pool: pg.Pool,
  companyId: string,
  call: Call,
): Promise<{ outcome: "succeeded" | "failed" | "unknown"; error?: unknown; exhausted: boolean }> {
  let error: unknown;
  let attempts = 0;
  for (const delay of RECOVERY_DELAYS_MS) {
    if (delay > 0) await sleep(delay);
    attempts++;
    try {
      const outcome = await withCompany(pool, companyId, async (client) => {
        if (call.actor.kind === "user") {
          const ended = await client.query<{ outcome: string | null }>(
            "select weft.fail_person_call($1, $2) as outcome",
            [call.id, ATTEMPT_OWNER],
          );
          return ended.rows[0]?.outcome ?? undefined;
        }
        const recorded = await record(client, call, "failed", null);
        if (recorded === "succeeded" || recorded === "failed") {
          await client.query("select weft.close_action_attempt($1)", [call.id]);
        }
        return recorded;
      });
      if (outcome === "succeeded" || outcome === "failed") return { outcome, exhausted: false };
      return {
        outcome: "unknown",
        error: new Error(`the action log answered ${String(outcome)}`),
        exhausted: false,
      };
    } catch (caught) {
      error = caught;
      if (!mayPass(caught)) break;
    }
  }
  return {
    outcome: "unknown",
    error,
    exhausted: attempts === RECOVERY_DELAYS_MS.length && mayPass(error),
  };
}

/**
 * Builds a registry from `definitions`, or throws ActionRegistrationError
 * (actions.ts) with every problem found. The package exports only the registry
 * of the core; tests build their own from this module.
 */
export function createActionRegistry(definitions: readonly ActionDef[]): ActionRegistry {
  const actions: ReadonlyMap<string, CheckedAction> = checkDefinitions(definitions);
  const refs = Object.freeze([...actions.keys()].sort());
  const describe = (ref: string): ActionInfo | undefined =>
    typeof ref === "string" ? actions.get(ref)?.info : undefined;

  /**
   * Nested follows stop here: the call and three levels of follows. A signed
   * quote (S93) follows with its order, which follows with the deal and the
   * customer, which is the deepest chain the core declares.
   */
  const FOLLOW_DEPTH = 3;

  /** Writes the call's fact and closes its attempt. The effect transaction is still open. */
  async function finishCall(
    client: pg.ClientBase,
    finished: Call,
    root: boolean,
    outcome: ActionOutcome | undefined,
  ): Promise<void> {
    const content = outcome?.content;
    let body: string | null = null;
    if (content !== undefined) {
      if (finished.action.content === undefined) {
        throw new Error(
          `${finished.action.ref} returned content but declares none: an action keeps a body only where it declares one`,
        );
      }
      const json = JSON.stringify(content);
      if (json === undefined) {
        throw new TypeError(`${finished.action.ref} returned content that is not JSON`);
      }
      body = json;
    }
    if (finished.actor.kind === "user") {
      if (finished.actor.credential.kind === "confirmed") {
        await client.query(
          root
            ? "select weft.finish_confirmed_root($1,$2,$3::jsonb)"
            : "select weft.finish_confirmed_step($1,$2,$3::jsonb)",
          [finished.id, ATTEMPT_OWNER, body],
        );
        return;
      }
      await client.query("select weft.finish_person_call($1, $2::jsonb)", [finished.id, body]);
      return;
    }
    await record(client, finished, "succeeded", body);
    await client.query("select weft.close_action_attempt($1)", [finished.id]);
  }

  /**
   * Runs each follow in the call's transaction, on an attempt of its own,
   * before the call is finished. A denial or a throw leaves the transaction
   * to roll back, so the call and the follow are kept together or not at all.
   */
  async function carryFollows(
    client: pg.ClientBase,
    companyId: string,
    actor: Actor,
    via: Via,
    follows: readonly ActionFollow[],
    depth: number,
    parent: string,
  ): Promise<void> {
    if (!Array.isArray(follows)) throw new Error("a follow is a list of actions");
    if (depth > FOLLOW_DEPTH) throw new Error("a follow is nested too deep");
    if (follows.length === 0) return;
    for (const item of follows) {
      if (typeof item !== "object" || item === null || typeof item.action !== "string") {
        throw new Error("a follow names an action");
      }
      const target = snapshot<Target>(item.target, ["kind", "id"]);
      const decision = decide(describe, { companyId, actor }, item.action, target);
      if (!decision.allowed) throw new ActionDeniedError(item.action, decision.reason);
      const checked = actions.get(decision.action.ref) as CheckedAction;
      const followCall: Call = Object.freeze({
        id: randomUUID(),
        actor,
        via,
        action: checked.info,
        target,
      });
      await admit(client, actor, checked.info, target);
      await deniedOnRefusal(checked.info, async () => {
        if (actor.kind === "user") {
          const confirmed = actor.credential.kind === "confirmed";
          await client.query(
            confirmed
              ? "select weft.open_person_attempt($1,$2,$3,$4,$5,$6,$7,$8,$9)"
              : "select weft.open_person_attempt($1, $2, $3, $4, $5, $6, $7, $8)",
            [
              followCall.id,
              via,
              checked.info.id,
              checked.info.version,
              target.kind,
              target.id,
              ATTEMPT_OWNER,
              ATTEMPT_LEASE_SECONDS,
              ...(confirmed ? [parent] : []),
            ],
          );
          return;
        }
        await client.query(
          "select weft.open_action_attempt($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
          [
            followCall.id,
            actor.kind,
            actorName(actor),
            via,
            checked.info.id,
            checked.info.version,
            target.kind,
            target.id,
            ATTEMPT_OWNER,
            ATTEMPT_LEASE_SECONDS,
          ],
        );
      });
      const held = await client.query<{ held: boolean }>(
        actor.kind === "user"
          ? "select weft.touch_person_attempt($1, $2) as held"
          : "select weft.touch_action_attempt($1, $2) as held",
        [followCall.id, ATTEMPT_LEASE_SECONDS],
      );
      if (held.rows[0]?.held !== true) {
        throw new Error(`${followCall.action.ref} was already reconciled`);
      }
      const scope = openData(client, checked);
      let outcome: ActionOutcome | undefined;
      try {
        outcome = await checked.run(
          scope.data,
          Object.freeze({
            callId: followCall.id,
            actor,
            via,
            target,
            input: item.input,
          }),
        );
      } finally {
        scope.close();
      }
      if (scope.refused()) {
        throw new Error(
          `${followCall.action.ref} tried a statement its transaction does not allow`,
        );
      }
      const company = await client.query<{ company: string | null }>(
        "select pg_catalog.current_setting($1, true) as company",
        [COMPANY_SETTING],
      );
      if ((company.rows[0]?.company ?? "").toLowerCase() !== companyId.toLowerCase()) {
        throw new Error(`${followCall.action.ref} changed the company of its transaction`);
      }
      if (outcome?.unchanged) throw new Error("a follow changes something");
      if (outcome?.follow !== undefined) {
        await carryFollows(client, companyId, actor, via, outcome.follow, depth + 1, followCall.id);
      }
      await finishCall(client, followCall, false, outcome);
    }
  }

  // Thrown only before the opening transaction commits. Rolling back that
  // transaction removes the duplicate attempt without recording a second fact.
  class PaymentReplay extends Error {
    readonly eventId: string;
    constructor(eventId: string) {
      super("Payment already recorded");
      this.eventId = eventId;
    }
  }
  async function perform<Output = unknown>(pool: pg.Pool, request: ActionRequest): Promise<Output> {
    // Read once, so what is decided on is what runs and what the fact says.
    const {
      companyId,
      actor: givenActor,
      via: requestedVia,
      action,
      target: givenTarget,
      input,
      undo: givenUndo,
    } = request;
    if (!(VIAS as readonly unknown[]).includes(requestedVia)) {
      throw new TypeError(`via must be one of ${VIAS.join(", ")}`);
    }
    const actor = copyActor(givenActor);
    const via =
      actor.kind === "user"
        ? actor.credential?.kind === "web" || actor.credential?.kind === "signing"
          ? "web"
          : "mcp"
        : requestedVia;
    const target = snapshot<Target>(givenTarget, ["kind", "id"]);
    const undo =
      givenUndo === undefined
        ? undefined
        : snapshot<NonNullable<ActionRequest["undo"]>>(givenUndo, ["kind", "id", "fact"]);
    if (undo !== undefined && (actor.kind !== "user" || actor.credential.kind === "confirmed"))
      throw new ActionDeniedError(action, "database");
    const state: { call?: Call; output?: Output } = {};

    try {
      const decision = decide(describe, { companyId, actor }, action, target);
      if (!decision.allowed) throw new ActionDeniedError(action, decision.reason);
      const checked = actions.get(decision.action.ref) as CheckedAction;
      const call: Call = Object.freeze({
        id: randomUUID(),
        actor,
        via,
        action: checked.info,
        target,
      });
      // Committed before the effect, so a crash still leaves a row that names the call.
      await withCompany(pool, companyId, async (client) => {
        await admit(client, actor, checked.info, target);
        // The attempt asks the registry again: a grant taken away since the
        // line above is a denial too, and leaves nothing.
        await deniedOnRefusal(checked.info, async () => {
          if (actor.kind === "user") {
            await client.query("select weft.open_person_attempt($1, $2, $3, $4, $5, $6, $7, $8)", [
              call.id,
              via,
              checked.info.id,
              checked.info.version,
              target.kind,
              target.id,
              ATTEMPT_OWNER,
              ATTEMPT_LEASE_SECONDS,
            ]);
            if (
              [
                "core.payment.recorded",
                "core.payment.historic_recorded",
                "core.bank_account.added",
                "core.bank_account.archived",
              ].includes(checked.info.id)
            ) {
              const entry = input as PaymentCall;
              const claim =
                checked.info.id === "core.payment.historic_recorded"
                  ? "claim_historic_payment"
                  : "claim_payment";
              const result = await client.query<{ saved: string | null }>(
                `select weft.${claim}($1,$2,$3,$4) as saved`,
                [call.id, entry.item, entry.request, entry.data],
              );
              const saved = result.rows[0]?.saved;
              if (saved) throw new PaymentReplay(saved);
            }
            return;
          }
          await client.query(
            "select weft.open_action_attempt($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
            [
              call.id,
              actor.kind,
              actorName(actor),
              via,
              checked.info.id,
              checked.info.version,
              target.kind,
              target.id,
              ATTEMPT_OWNER,
              ATTEMPT_LEASE_SECONDS,
            ],
          );
        });
      });
      state.call = call;

      return await withCompany(pool, companyId, async (client) => {
        // A person's session is proved again, and their grants asked again,
        // where the effect happens, in its own transaction: a session closed or
        // a role taken away since the attempt opened stops the call here,
        // before the handler, and the call ends failed. The team's changes ask
        // once more under the lock of the team (migration 0011).
        if (actor.kind === "user") await admit(client, actor, checked.info, target);
        const held = await client.query<{ held: boolean }>(
          actor.kind === "user"
            ? "select weft.touch_person_attempt($1, $2) as held"
            : "select weft.touch_action_attempt($1, $2) as held",
          [call.id, ATTEMPT_LEASE_SECONDS],
        );
        if (held.rows[0]?.held !== true) {
          throw new Error(`${call.action.ref} was already reconciled`);
        }
        const prepared =
          actor.kind === "user" && actor.credential.kind === "confirmed"
            ? (
                await client.query<{ input: unknown }>("select weft.confirmed_input($1) as input", [
                  call.id,
                ])
              ).rows[0]?.input
            : undo === undefined
              ? input
              : (
                  await client.query<{ input: unknown }>(
                    "select weft.prepare_history_undo($1, $2, $3, $4) as input",
                    [call.id, undo.kind, undo.id, undo.fact],
                  )
                ).rows[0]?.input;
        const scope = openData(client, checked);
        let outcome: ActionOutcome | undefined;
        try {
          outcome = await checked.run(
            scope.data,
            Object.freeze({ callId: call.id, actor, via, target, input: prepared }),
          );
        } finally {
          scope.close();
        }
        if (scope.refused()) {
          throw new Error(`${call.action.ref} tried a statement its transaction does not allow`);
        }
        const company = await client.query<{ company: string | null }>(
          "select pg_catalog.current_setting($1, true) as company",
          [COMPANY_SETTING],
        );
        if ((company.rows[0]?.company ?? "").toLowerCase() !== companyId.toLowerCase()) {
          throw new Error(`${call.action.ref} changed the company of its transaction`);
        }

        if (outcome?.unchanged) return outcome.output as Output;
        // Follows finish first, each on its own attempt, still in this
        // transaction. The call's fact is written after them (migration 0011).
        if (outcome?.follow !== undefined) {
          await carryFollows(client, companyId, actor, via, outcome.follow, 1, call.id);
        }
        await finishCall(client, call, true, outcome);
        const output = outcome?.output as Output;
        state.output = output;
        return output;
      });
    } catch (error) {
      const call = state.call;
      // Denied, or failed before the attempt committed: nothing ran, so there is no fact.
      if (call === undefined && error instanceof PaymentReplay) return error.eventId as Output;
      if (call === undefined) throw error;
      const recorded = await recordFailure(pool, companyId, call);
      // The commit happened and only its answer was lost: the call was carried out.
      if (recorded.outcome === "succeeded") return state.output as Output;
      if (recorded.outcome === "failed") {
        throw new ActionFailedError(call.action.ref, call.id, "failed", error, recorded.error);
      }
      // A person's pending row is left to the worker (see above).
      if (recorded.exhausted && call.actor.kind !== "user") {
        try {
          const reconciled = await withCompany(pool, companyId, async (client) => {
            const result = await client.query<{ outcome: string | null }>(
              "select weft.reconcile_action_attempt($1) as outcome",
              [call.id],
            );
            return result.rows[0]?.outcome;
          });
          if (reconciled === "succeeded") return state.output as Output;
          if (reconciled === "failed") {
            throw new ActionFailedError(call.action.ref, call.id, "failed", error, recorded.error);
          }
        } catch (reconcileError) {
          if (reconcileError instanceof ActionFailedError) throw reconcileError;
        }
      }
      throw new ActionFailedError(call.action.ref, call.id, "unknown", error, recorded.error);
    }
  }

  async function authorize(
    ctx: AuthorizationContext,
    action: string,
    givenTarget: Target,
    pool?: pg.Pool,
  ): Promise<Decision> {
    const actor = copyActor(ctx?.actor);
    const target = snapshot<Target>(givenTarget, ["kind", "id"]);
    const companyId = ctx?.companyId;
    const decision = decide(describe, { companyId, actor }, action, target);
    if (!decision.allowed) return decision;
    if (pool === undefined) {
      return actor.kind === "user"
        ? Object.freeze({ allowed: false, reason: "database" })
        : decision;
    }
    try {
      await withCompany(pool, companyId, (client) => admit(client, actor, decision.action, target));
    } catch (error) {
      if (error instanceof ActionDeniedError) {
        return Object.freeze({ allowed: false, reason: error.reason });
      }
      throw error;
    }
    return decision;
  }

  return Object.freeze({ refs, describe, authorize, perform });
}

/** When Weft was installed for `companyId`: the time of its install fact, or undefined. */
export async function readInstallation(
  pool: pg.Pool,
  companyId: string,
): Promise<Date | undefined> {
  return withCompany(pool, companyId, async (client) => {
    const result = await client.query<{ installed_at: Date | null }>(
      "select weft.installed_at() as installed_at",
    );
    return result.rows[0]?.installed_at ?? undefined;
  });
}
