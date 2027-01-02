// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";
import type { PersonActor } from "../actions.ts";
import { asViewer } from "../contacts.ts";
import { performAction } from "../core-actions.ts";
import type { AutomationRule } from "./engine.ts";

type Shared = Pick<
  AutomationRule,
  "id" | "revision" | "version" | "enabled" | "paused" | "choices"
>;
interface SequenceEntry extends Shared {
  kind: "sequence";
  name: string;
  trigger: "manual" | "before_appointment" | "after_activity";
  author: string | null;
  authorId: string | null;
  hold: "manual" | "access" | "resuming" | null;
}
type ServiceRight =
  | "status"
  | "writeStatus"
  | "activities"
  | "task"
  | "notes"
  | "writeNotes"
  | "plugin"
  | "notify"
  | "record"
  | "schema"
  | "field"
  | "writeField"
  | "unique";
interface BlockedEvent {
  code: string;
  version: number;
  at: string | null;
}
type ServiceTarget = Partial<Record<"recipient" | "field" | "type", string>>;
export type AutomationEntry =
  | { kind: "restricted"; id: string }
  | { kind: "erased"; id: string; revision: string }
  | (Omit<AutomationRule, "name" | "history" | "action"> & {
      kind: "rule";
      merged: boolean;
      serviceId: string | null;
      sponsor: string | null;
      rights: ServiceRight[] | null;
      hold: "revoked" | "review" | "access" | "closed" | "backlog" | "declined" | null;
      event: (BlockedEvent & { replaceable: boolean }) | null;
      offer: {
        target: ServiceTarget;
        previous: ServiceTarget | null;
        siteChanged: boolean;
        priorRights: ServiceRight[] | null;
        site: string;
        rights: ServiceRight[];
        token: string;
        warning: boolean;
      } | null;
      serviceLog: {
        version: number;
        op:
          | "service"
          | "assign"
          | "pause"
          | "revoke"
          | "close"
          | "edit"
          | "decline"
          | "retarget"
          | "access";
        event: BlockedEvent | null;
        outside: boolean;
        recipient: string | null;
        loss: "permissions" | "source" | "recipient" | null;
        by: string | null;
        at: string;
        right: ServiceRight | null;
      }[];
      serviceRun: { by: string | null; id: string } | null;
      canDecline: boolean;
      name: string | null;
      effect: "task" | "notify" | "field" | "plugin";
    })
  | SequenceEntry;

/** Definition metadata only. Never sort by a free-text label or query the
 * enrollment history to decide which definitions have results. */
export function automationRegister(pool: pg.Pool, company: string, owner: PersonActor) {
  return asViewer(pool, company, owner, async (client) => {
    const { rows } = await client.query<{ entry: AutomationEntry }>(
      "select weft.automation_register() as entry",
    );
    return rows.map(({ entry }): AutomationEntry => {
      if (entry.kind === "restricted") return { kind: entry.kind, id: entry.id };
      if ("erased" in entry && entry.erased && entry.kind === "rule")
        return { kind: "erased", id: entry.id, revision: entry.revision };
      return entry;
    });
  });
}

type SequenceChange = { id: string; revision: string } & (
  | { op: "pause" }
  | { op: "assign" | "resume"; author: string }
);

export async function changeSequenceOwner(
  pool: pg.Pool,
  company: string,
  owner: PersonActor,
  change: SequenceChange,
) {
  const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
  if (
    !uuid.test(change.id) ||
    !uuid.test(change.revision) ||
    (change.op !== "pause" && !uuid.test(change.author))
  )
    return false;
  const result = await performAction<{ changed: boolean }>(pool, {
    companyId: company,
    actor: owner,
    via: "web",
    action: "core.conversations.sequence.changed@1",
    target: { kind: "user", id: owner.id },
    input: [
      "definition",
      change.id,
      change.op,
      change.revision,
      change.op === "pause" ? null : change.author,
    ],
  });
  return result.changed;
}
