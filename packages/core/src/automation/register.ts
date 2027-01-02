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
export type AutomationEntry =
  | (Omit<AutomationRule, "name" | "history" | "action"> & {
      kind: "rule";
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
    return rows.map(({ entry }) => entry);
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
