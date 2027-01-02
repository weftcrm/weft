// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, createHmac } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type pg from "pg";
import type { PersonActor } from "../actions.ts";
import { asViewer } from "../contacts.ts";
import { withCompany } from "../context.ts";
import {
  type AutomationDefinition,
  type AutomationOption,
  automationTrigger,
  previewOn,
} from "./engine.ts";

type Stream = "contact" | "record";
type Trigger = NonNullable<ReturnType<typeof automationTrigger>>;
type Kind = "task" | "notify" | "field" | "record" | "plugin";
interface Named {
  id: string;
  name: string;
}
interface Contact extends Named {
  site: string | null;
  zone: string | null;
  status: { label: string | null; ready: "new" | "in_contact" | "customer" | "lost" | null } | null;
}
interface Source extends Named {
  typeId: string;
  siteId: string;
  versionId: string;
  site: string;
  version: number;
  latest: string;
}
interface TeamField extends Named {
  type: "string" | "number" | "integer" | "boolean";
  choices: string[] | null;
  version: string;
  pinned: string;
  unique: boolean;
}
interface Rule extends Named {
  revision: string;
  paused: boolean;
  mine: boolean;
  service: boolean;
  blocked: boolean;
  hold: "revoked" | "review" | "access" | "closed" | "backlog" | "declined" | null;
  author: string | null;
  history: { number: number; paused: boolean }[];
}
interface Effect {
  id: string;
  kind: Kind;
  trigger: Trigger;
  title: { it: string; en: string } | null;
}
export interface ComposerPick {
  id?: string | undefined;
  contactId?: string | undefined;
  stream?: Stream;
  source?: string | undefined;
  search?: string | undefined;
  recipient?: string | undefined;
}
export interface AutomationDraft {
  name: string;
  stream: Stream;
  contactId: string;
  source: string;
  effect: string;
  label: string;
  time: string;
  recipient: string;
  fieldId: string;
  text: string;
}
export interface AutomationComposer {
  owner: string;
  contacts: Contact[];
  sources: Source[];
  people: (Named & { task: boolean; notice: boolean })[];
  fields: TeamField[];
  effects: Effect[];
  rule: Rule | null;
  initial: AutomationDraft | null;
  contactId: string | null;
  source: string | null;
  stream: Stream;
}
type Choice = AutomationOption & Pick<Effect, "title">;
type Data = Omit<AutomationComposer, "effects" | "rule" | "initial"> & {
  rule: (Rule & { definition?: AutomationDefinition }) | null;
  effects: Choice[];
  sample: string | null;
};
export type ComposerProblem =
  | "access"
  | "stale"
  | "unsupported"
  | "name"
  | "contactId"
  | "source"
  | "effect"
  | "plugin"
  | "label"
  | "time"
  | "recipient"
  | "fieldId"
  | "text"
  | "changed"
  | "server";
type Proof = { trial: string; source: string; effect: string; target: string };
export type ComposerCommand = {
  op: "try" | "create" | "edit" | "activate";
  id?: string;
  revision?: string;
  draft: AutomationDraft;
  proof?: Proof;
};
export type ComposerAnswer =
  | { error: ComposerProblem }
  | { proof: Proof; sample: string | null; view: AutomationComposer }
  | { saved: string };

const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;

function effectOf(c: Choice): Effect {
  const trigger = c.trigger === "daily" ? "daily" : automationTrigger(c.trigger);
  if (!trigger) throw Error("Unknown catalog trigger");
  const kind =
    c.plugin !== null
      ? "plugin"
      : c.resource === "activities"
        ? "task"
        : c.resource === "custom_fields"
          ? "field"
          : "notify";
  const id =
    kind === "plugin"
      ? createHash("sha256")
          .update(JSON.stringify([c.plugin, c.resource, c.action, c.trigger]))
          .digest("hex")
      : kind;
  return { id, kind, trigger, title: c.title };
}

function scalar(field: TeamField, text: string) {
  if (field.type === "string")
    return !field.choices || field.choices.includes(text) ? JSON.stringify(text) : null;
  if (field.type === "boolean") return text === "true" || text === "false" ? text : null;
  // Preserve the exact token, including decimals longer than a JS number.
  return (field.type === "integer" ? /^-?(0|[1-9]\d*)$/ : /^-?(0|[1-9]\d*)(\.\d+)?$/).test(text)
    ? text
    : null;
}

function readDraft(d: AutomationDefinition, data: Data): AutomationDraft | null {
  const draft: AutomationDraft = {
    name: d.name,
    label: d.label,
    stream: data.stream,
    contactId: d.contactId ?? "",
    source: "",
    time: "",
    effect: "",
    recipient: "",
    fieldId: "",
    text: "",
  };
  if (d.plugin !== null) {
    const item = data.effects.find(
      (c) =>
        c.plugin === d.plugin &&
        c.resource === d.resource &&
        c.action === d.action &&
        c.trigger === (automationTrigger(d.trigger) === "daily" ? "daily" : d.trigger),
    );
    if (!item || typeof d.value !== "string" || /[\r\n]/.test(d.value)) return null;
    draft.effect = effectOf(item).id;
    draft.text = d.value;
    if (item.trigger === "daily") draft.time = d.trigger.slice(0, 5);
  } else if (d.action === "core.record.notified@1") {
    draft.effect = "record";
    draft.source = `${d.value.versionId}.${d.value.siteId}`;
    draft.recipient = d.value.recipient ?? "";
  } else if (d.action === "core.contact.activity_added@1") {
    draft.effect = "task";
    draft.time = d.value.localTime;
    draft.recipient = d.value.assignee ?? "";
  } else if (d.action === "core.contact.status_notified@1") {
    draft.effect = "notify";
    draft.recipient = d.value.recipient ?? "";
  } else {
    const field = data.fields.find((f) => f.id === d.value.fieldId);
    if (!field) return null;
    draft.fieldId = field.id;
    draft.effect = "field";
    try {
      const token = d.value.value;
      draft.text = field.type === "string" ? JSON.parse(token) : token;
      if (
        typeof draft.text !== "string" ||
        scalar(field, draft.text) !== token ||
        /[\r\n]/.test(draft.text)
      )
        return null;
    } catch {
      return null;
    }
  }
  if (/[\r\n]/.test(draft.name + draft.label)) return null;
  return draft;
}

async function load(client: pg.PoolClient, person: PersonActor, pick: ComposerPick) {
  if (
    person.credential.kind !== "web" ||
    (pick.id !== undefined && !uuid.test(pick.id)) ||
    (pick.contactId !== undefined && !uuid.test(pick.contactId))
  )
    return null;
  const { rows } = await client.query<{ data: Data | null }>(
    "select weft.automation_composer($1,$2,$3) as data",
    [
      person.credential.session,
      person.id,
      {
        id: pick.id,
        stream: pick.stream,
        contactId: pick.contactId,
        source: pick.source,
        recipient: pick.recipient,
        search: pick.search?.slice(0, 128),
      },
    ],
  );
  const data = rows[0]?.data;
  if (!data) return null;
  const { rule: raw, effects: options, sample, ...rest } = data;
  const { definition, ...metadata } = raw ?? {};
  const effects: Effect[] = options
    .map(effectOf)
    .filter((e) => e.kind !== "field" || data.fields.length > 0);
  if (data.source)
    effects.push({ id: "record", kind: "record", trigger: "recordSaved", title: null });
  const initial = definition ? readDraft(definition, data) : null;
  const view: AutomationComposer = {
    ...rest,
    effects,
    initial,
    rule: raw ? (metadata as Rule) : null,
  };
  return { view, sample, options, definition };
}

export function readAutomationComposer(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  pick: ComposerPick = {},
) {
  return withCompany(pool, company, async (client) => {
    await client.query("set transaction read only");
    return (await load(client, person, pick))?.view ?? null;
  });
}

type Loaded = NonNullable<Awaited<ReturnType<typeof load>>>;
function build(
  data: Loaded,
  d: AutomationDraft,
): { definition: AutomationDefinition; choice?: Choice } | { error: ComposerProblem } {
  const { view: v, options } = data;
  if (!d.name.trim() || /[\r\n]/.test(d.name) || Buffer.byteLength(d.name) > 128)
    return { error: "name" };
  if (!d.label.trim() || /[\r\n]/.test(d.label) || Buffer.byteLength(d.label) > 256)
    return { error: "label" };
  if (/[\r\n]/.test(d.text)) return { error: "text" };
  const base = { name: d.name, label: d.label };
  const person = v.people.find((x) => x.id === d.recipient);
  const contactId = v.contactId;
  if (d.stream !== v.stream) return { error: "access" };
  if (d.stream === "record") {
    const source = v.sources.find((s) => s.id === d.source);
    if (!source || d.effect !== "record") return { error: "source" };
    if (!person?.notice) return { error: "recipient" };
    const { siteId, typeId, versionId } = source;
    return {
      definition: {
        ...base,
        plugin: null,
        contactId: null,
        action: "core.record.notified@1",
        trigger: "core.record.saved@1",
        resource: "notifications",
        value: { siteId, typeId, versionId, recipient: d.recipient },
      },
    };
  }
  if (!contactId || d.contactId !== contactId) return { error: "contactId" };
  const choice = options.find((c) => effectOf(c).id === d.effect);
  if (!choice)
    return {
      error: d.effect.length === 64 ? "plugin" : d.effect === "field" ? "fieldId" : "effect",
    };
  if (choice.plugin !== null) {
    if (choice.trigger === "daily" && !/^([01]\d|2[0-3]):[0-5]\d$/.test(d.time))
      return { error: "time" };
    const { plugin, resource, action } = choice;
    const trigger = choice.trigger === "daily" ? `${d.time}Z` : choice.trigger;
    return {
      choice,
      definition: { ...base, contactId, plugin, resource, action, trigger, value: d.text },
    };
  }
  const status = {
    ...base,
    contactId,
    plugin: null,
    trigger: "core.contact.status_changed@1",
  } as const;
  if (d.effect === "task") {
    if (!person?.task) return { error: "recipient" };
    if (!d.time) return { error: "time" };
    if (d.label.length > 200 || d.label.trim() !== d.label) return { error: "label" };
    return {
      definition: {
        ...status,
        action: "core.contact.activity_added@1",
        resource: "activities",
        value: { kind: "task", assignee: person.id, localTime: d.time },
      },
    };
  }
  if (d.effect === "notify") {
    if (!person?.notice) return { error: "recipient" };
    return {
      definition: {
        ...status,
        action: "core.contact.status_notified@1",
        resource: "notifications",
        value: { recipient: person.id },
      },
    };
  }
  const field = v.fields.find((x) => x.id === d.fieldId);
  if (!field) return { error: "fieldId" };
  const value = scalar(field, d.text);
  if (value === null) return { error: "text" };
  return {
    definition: {
      ...status,
      action: "core.contact.custom_value_changed@1",
      resource: "custom_fields",
      value: { fieldId: field.id, value },
    },
  };
}

// Opaque, scoped to this full web session. Sign only the selected source,
// target and effect, never a global grant counter or an unrelated choice.
function proofFor(session: string, data: Loaded, d: AutomationDraft, choice?: Choice): Proof {
  const { view: v } = data;
  const sign = (...values: unknown[]) =>
    createHmac("sha256", session)
      .update(JSON.stringify(["weft.composer", ...values]))
      .digest("hex");
  const contact = v.contacts.find((x) => x.id === d.contactId);
  return {
    trial: sign(
      v.rule?.revision,
      d.name,
      d.stream,
      d.contactId,
      d.source,
      d.effect,
      d.label,
      d.time,
      d.recipient,
      d.fieldId,
      d.text,
    ),
    source: sign(
      d.stream === "record"
        ? v.sources.find((x) => x.id === d.source)
        : [contact?.id, contact?.name, contact?.zone, contact?.site],
    ),
    effect: sign(choice ?? d.effect),
    target: sign(
      d.effect === "field"
        ? v.fields.find((x) => x.id === d.fieldId)
        : v.people.find((x) => x.id === d.recipient),
    ),
  };
}

async function execute(
  client: pg.PoolClient,
  person: PersonActor,
  cmd: ComposerCommand,
): Promise<ComposerAnswer> {
  if (person.credential.kind !== "web") return { error: "access" };
  const { op, draft: d, proof: prior } = cmd;
  const data = await load(client, person, {
    id: cmd.id,
    stream: d.stream,
    contactId: d.contactId || undefined,
    source: d.source || undefined,
    recipient: d.recipient,
  });
  if (!data) return { error: "access" };
  const { rule, initial } = data.view;
  if (rule?.revision !== cmd.revision) return { error: "stale" };
  if (rule && !initial) {
    if (!prior || op === "try") return { error: "unsupported" };
    if (d.stream === "record") return { error: "source" };
    if (d.effect === "field") return { error: "fieldId" };
    return { error: d.effect.length === 64 ? "plugin" : "access" };
  }
  const result = build(data, d);
  if ("error" in result) return result;
  const { definition, choice } = result;
  if (
    initial &&
    (d.effect !== initial.effect ||
      d.contactId !== initial.contactId ||
      (rule && !rule.paused && d.source !== initial.source) ||
      (choice?.trigger === "daily" && d.time !== initial.time))
  )
    return { error: "effect" };
  const proof = proofFor(person.credential.session, data, d, choice);
  if (prior && op !== "try") {
    if (prior.source !== proof.source)
      return { error: d.stream === "record" ? "source" : "contactId" };
    if (prior.effect !== proof.effect) return { error: choice?.plugin ? "plugin" : "effect" };
    if (prior.target !== proof.target)
      return { error: d.effect === "field" ? "fieldId" : "recipient" };
    if (prior.trial !== proof.trial) return { error: "changed" };
  }
  const preview = await previewOn(client, person, definition);
  if (!preview)
    return {
      error: d.effect === "task" ? "time" : d.effect === "field" || choice ? "text" : "access",
    };
  if (op === "try") return { proof, sample: data.sample, view: data.view };
  if (op === "create" && !rule) {
    const { rows } = await client.query(
      "select weft.automation_change('draft',$1,null,null,null) as id",
      [preview.change.definition],
    );
    return rows[0]?.id ? { saved: rows[0].id } : { error: "access" };
  }
  if (!prior || !rule || !data.definition) return { error: "changed" };
  const same = isDeepStrictEqual(data.definition, definition);
  if (op === "activate") {
    if (!same || !rule.paused || !rule.mine || rule.blocked) return { error: "changed" };
  } else if (op !== "edit" || same) return { error: "changed" };
  const { name, label, value } = definition;
  const { rows } = await client.query("select weft.automation_change($1,$2,$3,$4,$5) as id", [
    op === "activate" ? "assign" : "edit",
    op === "edit" ? { name, label, value } : null,
    rule.id,
    rule.revision,
    op === "activate" ? person.id : null,
  ]);
  return rows[0]?.id ? { saved: rows[0].id } : { error: "access" };
}

export async function composeAutomation(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  cmd: ComposerCommand,
): Promise<ComposerAnswer> {
  const d = cmd.draft;
  if (
    !d ||
    !["try", "create", "edit", "activate"].includes(cmd.op) ||
    ![
      d.name,
      d.stream,
      d.contactId,
      d.source,
      d.effect,
      d.label,
      d.time,
      d.recipient,
      d.fieldId,
      d.text,
    ].every((x) => typeof x === "string" && !x.includes("\0") && !/[\uD800-\uDFFF]/u.test(x))
  )
    return { error: "changed" };
  try {
    if (cmd.op === "try")
      return await withCompany(pool, company, async (client) => {
        await client.query("set transaction read only");
        return execute(client, person, cmd);
      });
    return await asViewer(pool, company, person, async (client) => {
      await client.query("select weft.automation_confirm(null)");
      // Plugin management may also update context independently of team changes.
      if (d.effect.length === 64) {
        const data = await load(client, person, { id: cmd.id, contactId: d.contactId });
        const plugin = data?.options.find((c) => effectOf(c).id === d.effect)?.plugin;
        if (!plugin) return { error: "plugin" as const };
        await client.query("select weft.automation_confirm($1)", [plugin]);
      }
      return execute(client, person, cmd);
    });
  } catch (error) {
    if ((error as { code?: string }).code === "42501") return { error: "access" };
    throw error;
  }
}
