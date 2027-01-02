// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";
import { type PersonActor, parseActionRef } from "../actions.ts";
import { activityInput } from "../activities.ts";
import { asViewer } from "../contacts.ts";
import { withCompany } from "../context.ts";
import { pluginRecordJson } from "../plugin-context.ts";

const noticeAction = "core.contact.status_notified@1";
const fieldAction = "core.contact.custom_value_changed@1";
const taskAction = "core.contact.activity_added@1";
const statusTrigger = "core.contact.status_changed@1";

const recordTrigger = "core.record.saved@1";
const recordNotice = "core.record.notified@1";

export interface RecordAutomationSource {
  typeId: string;
  versionId: string;
  siteId: string;
}
export interface RecordNotificationAutomationDefinition {
  name: string;
  label: string;
  contactId: null;
  plugin: null;
  trigger: typeof recordTrigger;
  action: typeof recordNotice;
  resource: "notifications";
  value: RecordAutomationSource & { recipient: string };
}

interface StatusDefinition {
  name: string;
  contactId: string;
  plugin: null;
  label: string;
  trigger: typeof statusTrigger;
}
export interface NotificationAutomationDefinition extends StatusDefinition {
  action: typeof noticeAction;
  resource: "notifications";
  value: { recipient: string };
}
export interface FieldAutomationDefinition extends StatusDefinition {
  action: typeof fieldAction;
  resource: "custom_fields";
  /** JSON text preserves exact decimals and distinguishes JSON null from clearing. */
  value: { fieldId: string; value: string };
}
export interface TaskAutomationDefinition extends StatusDefinition {
  action: typeof taskAction;
  resource: "activities";
  value: { kind: "task"; localTime: string; assignee: string };
}
type NativeDefinition =
  | TaskAutomationDefinition
  | NotificationAutomationDefinition
  | FieldAutomationDefinition
  | RecordNotificationAutomationDefinition;
export type AutomationDefinition = NativeDefinition | PluginAutomationDefinition;
interface PluginAutomationDefinition {
  name: string;
  contactId: string;
  plugin: string;
  action: string;
  resource: string;
  label: string;
  value: unknown;
  trigger: string;
}

export type AutomationResult =
  "saved" | "access" | "plugin" | "conflict" | "disk" | "error" | "cycle";
interface RestrictedRule {
  restricted: true;
  id: string;
  name: "";
  choices: [];
  history: [];
  trigger: "";
  enabled: false;
  result: null;
  resultVersion: null;
  at: null;
}

export interface AutomationRule {
  restricted?: false;
  id: string;
  revision: string;
  version: number;
  resultVersion: number | null;
  history: {
    version: number;
    name: string;
    authorId: string;
    entrustedBy?: string | null;
    trigger: string;
    action: string;
    paused: boolean;
  }[];
  name: string;
  trigger: string;
  action: string;
  author: string | null;
  authorId: string | null;
  choices: { id: string; name: string }[];
  enabled: boolean;
  paused: boolean;
  result: AutomationResult | null;
  at: string | null;
}

export type AutomationChange =
  | { op: "create"; definition: AutomationDefinition; pluginRevision?: string }
  | {
      op: "edit";
      id: string;
      revision: string;
      definition: Pick<AutomationDefinition, "name" | "label" | "value">;
    }
  | { op: "pause" | "close" | "decline"; id: string; revision: string }
  | { op: "service" | "retarget"; id: string; revision: string; token: string }
  | { op: "revoke"; id: string; revision: string; right: string }
  | { op: "assign"; id: string; revision: string; author: string };

const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

/** Closed trigger vocabulary. Clock rules are daily, always in UTC. */
export function automationTrigger(trigger: string) {
  if (trigger === recordTrigger) return "recordSaved";
  if (trigger === statusTrigger) return "status";
  if (trigger === "core.contact.activity_completed@1") return "activity";
  if (trigger === "every5m") return "interval";
  return /^([01]\d|2[0-3]):[0-5]\dZ$/.test(trigger) ? "daily" : null;
}

function validSource(value: RecordAutomationSource) {
  return [value?.typeId, value?.siteId, value?.versionId].every(
    (v) => typeof v === "string" && uuid.test(v),
  );
}

function validNative(d: NativeDefinition) {
  if (d.trigger === recordTrigger)
    return (
      d.contactId === null &&
      d.action === recordNotice &&
      d.resource === "notifications" &&
      validSource(d.value) &&
      Object.keys(d.value).length === 4 &&
      typeof d.value.recipient === "string" &&
      uuid.test(d.value.recipient)
    );
  if (d.trigger !== statusTrigger || !d.value || typeof d.value !== "object") return false;
  if (d.action === noticeAction)
    return (
      d.resource === "notifications" &&
      Object.keys(d.value).length === 1 &&
      typeof d.value.recipient === "string" &&
      uuid.test(d.value.recipient)
    );
  if (d.action === fieldAction)
    return (
      d.resource === "custom_fields" &&
      Object.keys(d.value).length === 2 &&
      typeof d.value.fieldId === "string" &&
      uuid.test(d.value.fieldId) &&
      typeof d.value.value === "string"
    );
  if (
    d.action !== taskAction ||
    d.resource !== "activities" ||
    d.value?.kind !== "task" ||
    Object.keys(d.value).length !== 3
  )
    return false;
  try {
    const task = activityInput({ ...d.value, title: d.label });
    return task.title === d.label;
  } catch {
    return false;
  }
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
      (d.plugin === null
        ? change.pluginRevision === undefined && validNative(d)
        : typeof d.plugin === "string" &&
          d.plugin.trim().length > 0 &&
          (change.pluginRevision === undefined || uuid.test(change.pluginRevision))) &&
      (d.trigger === recordTrigger
        ? d.plugin === null
        : typeof d.contactId === "string" && uuid.test(d.contactId)) &&
      typeof d.trigger === "string" &&
      automationTrigger(d.trigger) !== null &&
      parseActionRef(d.action) !== undefined &&
      [d.name, d.label, d.resource].every(
        (field) => typeof field === "string" && field.trim().length > 0,
      ) &&
      Buffer.byteLength(d.name) <= 128 &&
      Buffer.byteLength(d.label) <= 256 &&
      d.value !== undefined
    );
  }
  return (
    uuid.test(change.id) &&
    uuid.test(change.revision) &&
    (change.op === "pause" ||
      change.op === "close" ||
      change.op === "decline" ||
      ((change.op === "service" || change.op === "retarget") &&
        /^[a-f0-9]{32}$/.test(change.token)) ||
      (change.op === "revoke" && /^[a-zA-Z]{1,24}$/.test(change.right)) ||
      (change.op === "assign" && uuid.test(change.author)))
  );
}

export type AutomationOption =
  | (Pick<NativeDefinition, "action" | "plugin" | "resource" | "trigger"> & {
      pluginRevision: null;
    })
  | PluginAutomationOption;
interface PluginAutomationOption {
  plugin: string;
  pluginRevision: string;
  action: string;
  resource: string;
  trigger:
    | "core.contact.status_changed@1"
    | "core.contact.activity_completed@1"
    | "every5m"
    | "daily";
}

// asViewer issues a transaction proof. These two reads instead present the
// session directly to the catalog, which checks it in the same snapshot.
async function options(
  client: pg.PoolClient,
  owner: PersonActor,
  source: string | RecordAutomationSource,
  draft?: AutomationDefinition,
) {
  if (owner.credential.kind !== "web") throw new Error("Web session required");
  if (typeof source === "string" ? !uuid.test(source) : !validSource(source)) return [];
  const { session } = owner.credential;
  if (typeof source !== "string") {
    const ready = await client.query(
      "select to_regprocedure('weft.automation_record_catalog(text,uuid,jsonb)') is not null as ready",
    );
    if (!ready.rows[0]?.ready) return [];
    const check = await client.query("select weft.automation_record_catalog($1,$2,$3) as allowed", [
      session,
      owner.id,
      source,
    ]);
    if (!check.rows[0]?.allowed) return [];
    return [
      {
        plugin: null,
        pluginRevision: null,
        action: recordNotice,
        resource: "notifications",
        trigger: recordTrigger,
      } satisfies AutomationOption,
    ];
  }
  const contactId = source;
  const available = await client.query(
    "select to_regprocedure('weft.automation_catalog(text,uuid,uuid)') is not null as ready",
  );
  if (!available.rows[0]?.ready) return [];
  if (draft?.plugin === null) {
    if (draft.action !== taskAction) {
      const ready = await client.query(
        "select to_regprocedure('weft.automation_effect_preview(text,uuid,uuid,text,text,jsonb)') is not null as ready",
      );
      if (!ready.rows[0]?.ready) return [];
      const check = await client.query(
        "select weft.automation_effect_preview($1,$2,$3,$4,$5,$6) as allowed",
        [session, owner.id, contactId, draft.action, draft.resource, draft.value],
      );
      if (!check.rows[0]?.allowed) return [];
      return [
        {
          plugin: null,
          pluginRevision: null,
          action: draft.action,
          resource: draft.resource,
          trigger: statusTrigger,
        } satisfies AutomationOption,
      ];
    }
    const task = await client.query(
      "select to_regprocedure('weft.automation_task_preview(text,uuid,uuid,text,jsonb)') is not null as ready",
    );
    if (!task.rows[0]?.ready) return [];
    const check = await client.query(
      "select weft.automation_task_preview($1,$2,$3,$4,$5) as allowed",
      [session, owner.id, contactId, draft.label, draft.value],
    );
    if (!check.rows[0]?.allowed) return [];
    return [
      {
        plugin: null,
        pluginRevision: null,
        action: taskAction,
        resource: "activities",
        trigger: statusTrigger,
      } satisfies AutomationOption,
    ];
  }
  const { rows } = await client.query<AutomationOption>(
    `select * from weft.automation_catalog($1,$2,$3)
       where $4::jsonb is null or (
         plugin=$4->>'plugin' and action=$4->>'action' and resource=$4->>'resource'
         and trigger=$5 and octet_length(($4->'value')::text)<=8192
         and pg_column_size($4->'value')<=16384)
       order by plugin,action,resource,trigger`,
    [
      session,
      owner.id,
      contactId,
      draft ?? null,
      draft && automationTrigger(draft.trigger) === "daily" ? "daily" : draft?.trigger,
    ],
  );
  return rows;
}

function readOnly<T>(pool: pg.Pool, company: string, work: (client: pg.PoolClient) => Promise<T>) {
  return withCompany(pool, company, async (client) => {
    await client.query("set transaction read only");
    return work(client);
  });
}

/** Each option is one allowed combination for this contact or record source. */
export function automationCatalog(
  pool: pg.Pool,
  company: string,
  owner: PersonActor,
  source: string | RecordAutomationSource,
) {
  return readOnly(pool, company, (client) => options(client, owner, source));
}

const definitionFields = new Set([
  "name",
  "contactId",
  "plugin",
  "action",
  "resource",
  "label",
  "value",
  "trigger",
]);

/** Describe the effect for one match without computing run times, saving or calling a plugin. */
export async function previewAutomation(
  pool: pg.Pool,
  company: string,
  owner: PersonActor,
  draft: AutomationDefinition,
) {
  return readOnly(pool, company, (client) => previewOn(client, owner, draft));
}

/** The composer reuses this simulation while holding the writer locks. */
export async function previewOn(
  client: pg.PoolClient,
  owner: PersonActor,
  draft: AutomationDefinition,
) {
  // Snapshot data only. Reject callbacks (including custom toJSON methods)
  // before serializing, and keep invalid strings out of PostgreSQL errors.
  let definition: AutomationDefinition;
  try {
    definition = JSON.parse(pluginRecordJson(structuredClone(draft)));
  } catch {
    return null;
  }
  if (
    !definition ||
    !validAutomationChange({ op: "create", definition }) ||
    Object.keys(definition).some((key) => !definitionFields.has(key))
  )
    return null;
  const [option] = await options(
    client,
    owner,
    definition.contactId ?? definition.value,
    definition,
  );
  if (!option) return null;
  const { contactId, plugin, resource, label, value } = definition;
  if (definition.plugin === null) {
    if (definition.action !== taskAction)
      return {
        change: { op: "create" as const, definition },
        effect: { kind: definition.action, contactId, resource, value: definition.value },
      };
    return {
      change: { op: "create" as const, definition },
      effect: {
        kind: taskAction,
        contactId,
        resource,
        label,
        value,
        task: { title: label, ...definition.value },
      },
    };
  }
  if (option.pluginRevision === null) return null;
  return {
    change: { op: "create" as const, definition, pluginRevision: option.pluginRevision },
    effect: {
      kind: "core.plugin.record.created@1" as const,
      contactId,
      plugin,
      resource,
      label,
      value,
    },
  };
}

export function listAutomations(pool: pg.Pool, company: string, owner: PersonActor) {
  return asViewer(pool, company, owner, async (client) => {
    const { rows } = await client.query<{ rule: AutomationRule | RestrictedRule }>(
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
    if (change.op === "create" && change.pluginRevision !== undefined) {
      const available = await client.query(
        "select to_regprocedure('weft.automation_create(jsonb,uuid)') is not null as ready",
      );
      if (!available.rows[0]?.ready) return null;
      const { rows } = await client.query<{ id: string | null }>(
        "select weft.automation_create($1,$2) as id",
        [change.definition, change.pluginRevision],
      );
      return rows[0]?.id ?? null;
    }
    const { rows } = await client.query<{ id: string | null }>(
      "select weft.automation_change($1,$2,$3,$4,$5) as id",
      [
        change.op,
        change.op === "service" || change.op === "retarget"
          ? { token: change.token }
          : change.op === "revoke"
            ? { right: change.right }
            : valid && (change.op === "create" || change.op === "edit")
              ? change.definition
              : null,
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
