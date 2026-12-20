// SPDX-License-Identifier: AGPL-3.0-only
// The rules that decide whether an actor may run an action on a target. They are
// deny-by-default: they start from "no" and answer yes only when every rule below
// holds, so anything they do not recognise is denied.
//
// 1. The action is named exactly as "<id>@<version>" and is in the registry.
// 2. The target is a record of the kind the action applies to, with a uuid id;
//    a company target is the company of the call.
// 3. The actor is one the action's definition allows: a system component it
//    lists by name, or a person (a uuid, with a session) when the action names
//    the bundle people need (allow.grant). Whether the session is a full one of
//    that person, and one bundle of their roles covers that need on the target,
//    is a question of data: the database answers it, before the handler runs
//    and again in the effect's transaction (S10, migration 0011), and a call
//    it refuses is denied with reason "database".
//
// decide() applies the rules of the code alone and stays inside the package.
// What the package exports is the registry's authorize() (audit.ts), which
// never allows a person without asking the database, with the person's
// session: without a pool to ask, or when the database refuses, the answer is
// "database".
//
// The answer describes the action and carries no code: whoever asks cannot run
// what was allowed. Only the registry that holds the handlers (audit.ts) runs it,
// in the transaction of the call, so the grant checks that arrive with S10 read
// the same state the effect changes. The database applies the same rules to
// its own registry of actions before the handler runs (weft.admit_action()) and
// again before it writes a fact (weft.record_action(), migration 0004).

import { type ActionInfo, type Actor, parseActionRef, type Target } from "./actions.ts";
import { type Credential, hasCredential } from "./credentials.ts";

export interface AuthorizationContext {
  /** The company of the call. */
  readonly companyId: string;
  readonly actor: Actor;
}

/** Why a call was denied. */
export type DenialReason =
  /** The action is not named as "<id>@<version>". */
  | "malformed"
  /** No action with that id and version is registered. */
  | "unregistered"
  /** The target is not a record of the kind the action applies to. */
  | "target"
  /** The action does not allow this actor. */
  | "actor"
  /**
   * The registry of the database (weft_meta.actions) does not admit the call,
   * although the registry of the code does: the two differ, and the database
   * decides. For a person, this is also the answer when no single bundle of
   * their roles covers the call. Checked by the registry (audit.ts) before the
   * handler runs.
   */
  | "database"
  /**
   * The instance has reached its disk cap (S13, migration 0014): the call
   * would grow it, and the database refuses that growth until the owner
   * authorises a larger cap. Sign-in and what it needs go on inside the
   * reserved margin above the cap; reads are never refused.
   */
  | "disk"
  /**
   * The server has no recent measurement of the disk (S13, migration 0014:
   * none in the last 15 minutes, or none yet on a managed server). The call
   * would grow the instance, which waits for a measurement; the cap is not
   * the cause. Sign-in goes on; reads are never refused.
   */
  | "disk_stale";

export type Decision =
  | { readonly allowed: true; readonly action: ActionInfo }
  | { readonly allowed: false; readonly reason: DenialReason };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function deny(reason: DenialReason): Decision {
  return Object.freeze({ allowed: false, reason });
}

function actorAllowed(info: ActionInfo, actor: unknown): boolean {
  if (typeof actor !== "object" || actor === null) return false;
  const { kind, name, id } = actor as { kind?: unknown; name?: unknown; id?: unknown };
  if (kind === "system") return typeof name === "string" && info.allow.system.includes(name);
  if (kind === "user") {
    const { credential } = actor as { credential?: Credential };
    return (
      info.allow.grant !== undefined &&
      typeof id === "string" &&
      UUID.test(id) &&
      hasCredential(credential)
    );
  }
  return false;
}

/**
 * Decides on `action` for `ctx` and `target` by the rules of the code alone.
 * `lookup` describes the registered action named `ref`, if any. For a person,
 * "allowed" here only means the database may be asked.
 */
export function decide(
  lookup: (ref: string) => ActionInfo | undefined,
  ctx: AuthorizationContext,
  action: string,
  target: Target,
): Decision {
  if (parseActionRef(action) === undefined) return deny("malformed");
  const info = lookup(action);
  if (info === undefined) return deny("unregistered");
  if (
    typeof target !== "object" ||
    target === null ||
    target.kind !== info.target ||
    typeof target.id !== "string" ||
    !UUID.test(target.id) ||
    typeof ctx.companyId !== "string" ||
    (target.kind === "company" && target.id.toLowerCase() !== ctx.companyId.toLowerCase())
  ) {
    return deny("target");
  }
  if (!actorAllowed(info, ctx.actor)) return deny("actor");
  return Object.freeze({ allowed: true, action: info });
}

/** A missing or unfamiliar origin/label is never evidence of ordinary text. */
export interface RecordPolicy {
  readonly subjects: readonly string[];
  readonly origin?: string;
  readonly label?: string;
}

const ordinaryOrigins = new Set([
  "note",
  "activity",
  "chat",
  "email",
  "whatsapp",
  "transcript",
  "memory",
  "record",
  "plugin",
]);

export function restrictedText(policy: RecordPolicy): boolean {
  return policy.label !== "operational" || !ordinaryOrigins.has(policy.origin ?? "");
}

/** Validate before serialization. SQL independently verifies the same set and live grants. */
export function recordPolicy(input: RecordPolicy, anchor?: string): RecordPolicy {
  if (
    !input ||
    !Array.isArray(input.subjects) ||
    input.subjects.length < 1 ||
    input.subjects.length > 64
  )
    throw new TypeError("Invalid record subjects");
  const subjects = Array.from(input.subjects, (id: unknown) => {
    if (typeof id !== "string" || !UUID.test(id)) throw new TypeError("Invalid record subject");
    return id.toLowerCase();
  });
  if (
    new Set(subjects).size !== subjects.length ||
    (anchor !== undefined && !subjects.includes(anchor.toLowerCase()))
  )
    throw new TypeError("Invalid record subjects");
  const { origin = "unknown", label = "unknown" } = input;
  for (const word of [origin, label]) {
    if (typeof word !== "string" || !/^[a-z][a-z0-9_.-]{0,63}$/.test(word))
      throw new TypeError("Invalid classification");
  }
  return { subjects: subjects.sort(), origin, label };
}
