// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";
import { type PersonActor, parseActionRef } from "../actions.ts";
import { asViewer } from "../contacts.ts";
import { withCompany } from "../context.ts";

export interface AutomationDefinition {
  name: string;
  contactId: string;
  plugin: string;
  action: string;
  resource: string;
  label: string;
  value: unknown;
  trigger: string;
}

export type AutomationResult = "saved" | "access" | "plugin" | "conflict" | "disk" | "error";
export interface AutomationRule {
  id: string;
  revision: string;
  version: number;
  resultVersion: number | null;
  history: {
    version: number;
    name: string;
    authorId: string;
    trigger: string;
    action: string;
    paused: boolean;
  }[];
  name: string;
  trigger: string;
  action: string;
  author: string;
  authorId: string;
  choices: { id: string; name: string }[];
  enabled: boolean;
  paused: boolean;
  result: AutomationResult | null;
  at: string | null;
}

export type AutomationChange =
  | { op: "create"; definition: AutomationDefinition }
  | {
      op: "edit";
      id: string;
      revision: string;
      definition: Pick<AutomationDefinition, "name" | "label" | "value">;
    }
  | { op: "pause"; id: string; revision: string }
  | { op: "assign"; id: string; revision: string; author: string };

const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

/** Closed trigger vocabulary. Clock rules are daily, always in UTC. */
export function automationTrigger(trigger: string) {
  if (trigger === "core.contact.status_changed@1") return "status";
  if (trigger === "core.contact.activity_completed@1") return "activity";
  if (trigger === "every5m") return "interval";
  return /^([01]\d|2[0-3]):[0-5]\dZ$/.test(trigger) ? "daily" : null;
}

export function validAutomationChange(change: AutomationChange): boolean {
  if (change.op === "edit") {
    const { name, label, value } = change.definition;
    return (
      uuid.test(change.id) &&
      uuid.test(change.revision) &&
      name.trim().length > 0 &&
      label.trim().length > 0 &&
      Buffer.byteLength(name) <= 128 &&
      Buffer.byteLength(label) <= 256 &&
      value !== undefined
    );
  }
  if (change.op === "create") {
    const d = change.definition;
    return (
      uuid.test(d.contactId) &&
      automationTrigger(d.trigger) !== null &&
      parseActionRef(d.action) !== undefined &&
      [d.name, d.label, d.plugin, d.resource].every((field) => field.trim().length > 0) &&
      Buffer.byteLength(d.name) <= 128 &&
      Buffer.byteLength(d.label) <= 256 &&
      d.value !== undefined
    );
  }
  return (
    uuid.test(change.id) &&
    uuid.test(change.revision) &&
    (change.op === "pause" || (change.op === "assign" && uuid.test(change.author)))
  );
}

export function listAutomations(pool: pg.Pool, company: string, owner: PersonActor) {
  return asViewer(pool, company, owner, async (client) => {
    const { rows } = await client.query<{ rule: AutomationRule }>(
      "select weft.automation_list() as rule",
    );
    return rows.map(({ rule }) => rule);
  });
}

export async function changeAutomation(
  pool: pg.Pool,
  company: string,
  owner: PersonActor,
  change: AutomationChange,
) {
  const valid = validAutomationChange(change);
  // A known revision can record a refusal without receiving the invalid payload.
  if (
    !valid &&
    !(
      (change.op === "edit" || change.op === "assign") &&
      uuid.test(change.id) &&
      uuid.test(change.revision)
    )
  )
    return null;
  const result = await asViewer(pool, company, owner, async (client) => {
    const { rows } = await client.query<{ id: string | null }>(
      "select weft.automation_change($1,$2,$3,$4,$5) as id",
      [
        change.op,
        valid && (change.op === "create" || change.op === "edit") ? change.definition : null,
        change.op === "create" ? null : change.id,
        change.op === "create" ? null : change.revision,
        valid && change.op === "assign" ? change.author : null,
      ],
    );
    const id = rows[0]?.id ?? null;
    if (!id && change.op === "edit") {
      const current = await client.query(
        "select 1 from weft.automation_list() r where (r->>'id')::uuid=$1 and (r->>'revision')::uuid<>$2",
        [change.id, change.revision],
      );
      if (current.rowCount) return { stale: true };
    }
    return id;
  });
  // Commit the refusal before reporting it to the caller.
  if (result && typeof result !== "string") {
    throw new Error("This automation rule has changed. Read the latest revision and try again.");
  }
  return result;
}

/** The database owns time, the event cursor and the author check in the write transaction. */
export function runAutomation(pool: pg.Pool, company: string) {
  return withCompany(pool, company, async (client) => {
    const { rows } = await client.query<{ ready: boolean }>(
      "select to_regprocedure('weft.automation_run()') is not null as ready",
    );
    if (!rows[0]?.ready) return "idle";
    const run = await client.query<{ result: AutomationResult | "idle" }>(
      "select weft.automation_run() as result",
    );
    return run.rows[0]?.result;
  });
}
