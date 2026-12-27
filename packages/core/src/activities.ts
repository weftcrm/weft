// SPDX-License-Identifier: AGPL-3.0-only

import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { ActionDeniedError, ActionFailedError } from "./audit.ts";
import { type RecordPolicy, recordPolicy } from "./authorize.ts";
import { contactRelationCursor, contactRelationSearch } from "./contact-relations.ts";
import { asViewer } from "./contacts.ts";
import {
  CONTACT_ACTIVITY_ADDED_REF,
  CONTACT_APPOINTMENT_CHANGED_REF,
  CONTACT_TASK_CHANGED_REF,
  performAction,
} from "./core-actions.ts";

export const ACTIVITY_TITLE_LIMIT = 200;
export const ACTIVITY_KINDS = ["call", "meeting", "task"] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];

export interface AgendaOption {
  readonly revision: string;
  readonly canRestore: boolean;
  readonly code: string | null;
  readonly statusId: string | null;
  readonly en: string | null;
  readonly it: string | null;
  readonly days: number | null;
  readonly active: boolean | null;
}
// During a rolling upgrade the contact card must also read pre-0075 schemas.
async function hasAgendaOptions(client: pg.PoolClient): Promise<boolean> {
  return (
    await client.query(
      "select pg_catalog.to_regprocedure('weft.agenda_options()') is not null as available",
    )
  ).rows[0].available;
}
export async function readAgendaOptions(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
): Promise<AgendaOption[]> {
  return asViewer(pool, company, person, async (client) =>
    (await hasAgendaOptions(client))
      ? (await client.query("select weft.agenda_options() as options")).rows[0].options
      : [],
  );
}
export async function configureAgenda(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  input: { revision: string | null } & (
    | { code: string; en: string; it: string; active: boolean }
    | { statusId: string; days: number | null }
    | { restore: true; code: string | null; statusId: string | null }
  ),
) {
  await asViewer(pool, company, person, async (client) => {
    await client.query("select weft.agenda_configure($1)", [input]);
  });
}

export interface ActivityInput {
  readonly outcome?: string;
  readonly policy?: RecordPolicy;
  readonly kind: ActivityKind;
  readonly title: string;
  readonly localTime: string;
  readonly assignee: string | null;
}

export interface ActivityOutcome {
  readonly code: string;
  readonly it: string;
  readonly en: string;
}

export interface Activity {
  readonly cancelled?: boolean;
  readonly imported?: boolean;
  readonly originalAuthorName?: string | null;
  /** True when the older system did not say who wrote it. A null name alone is hidden. */
  readonly originalAuthorNotRecorded?: boolean;
  readonly originalOccurredAt?: string;
  readonly outcome?: ActivityOutcome;
  readonly id: string;
  readonly contactId: string;
  readonly contactName: string | null;
  readonly kind: ActivityKind;
  readonly title: string;
  readonly assigneeName: string | null;
  /** True when the older system did not say who had it. A null name alone is hidden. */
  readonly assigneeNotRecorded?: boolean;
  readonly localTime: string;
  readonly deadlineDate?: string;
  readonly startsOn?: string;
  readonly endsOn?: string;
  readonly startsAt: string;
  readonly timeZone: string;
  readonly revision?: string;
  readonly completed?: boolean;
  /** Of an appointment: by video, or in the shop. Absent on a database that does not say it. */
  readonly video?: boolean;
  /** An appointment that a visitor booked from the website. Its title is `SITE_BOOKING_TITLE`. */
  readonly website?: boolean;
}

/** The title that the worker gives to a booking of a website. The pages show it translated. */
export const SITE_BOOKING_TITLE = "Website";

/** A call or an appointment that the reader may change, and what Weft cannot take back. */
export interface AppointmentState {
  /** The change that cancelled or closed it, when it can still be undone. */
  readonly undo?: string;
  /** Born in Google Calendar: the event stays there after a cancellation or an outcome. */
  readonly google?: boolean;
  /** Born in the Google Calendar of who followed it before: the event stays there. */
  readonly kept?: boolean;
  /** The customer already has a reminder with a time that is not true any more. */
  readonly reminded?: boolean;
  /** Who can follow it, the reader first. Absent on a database without 0155, or once it is over. */
  readonly people?: readonly Colleague[];
  /** Whether a colleague whose name the reader knows is not among them. */
  readonly left?: boolean;
  /** Who follows it now, when they are among them. */
  readonly follower?: string;
}

export interface Colleague {
  readonly id: string;
  readonly name?: string | null;
}

interface ActivityPage {
  /** By id. Absent on a database without 0154: nothing can change there. */
  readonly appointments?: Readonly<Record<string, AppointmentState>>;
  /** The outcomes that can close a call or an appointment. */
  readonly outcomes?: readonly ActivityOutcome[] | null;
  readonly rows: readonly Activity[];
  readonly next: string | null;
}

export interface ContactActivities extends ActivityPage {
  readonly options?: AgendaOption[];
  readonly canAdd: boolean;
  readonly editableTasks: readonly string[];
  readonly timeZone: string | null;
  readonly assignees: readonly { readonly id: string; readonly name: string | null }[];
  /** Who can follow a new call or appointment. Absent on a database without 0155. */
  readonly colleagues?: { readonly people: readonly Colleague[]; readonly left: boolean } | null;
}

export interface Agenda extends ActivityPage {
  readonly day: string;
}

/** An open task whose day is over, and whether its reader may complete it. */
export interface OverdueTask extends Activity {
  readonly editable: boolean;
}

export interface OverdueTasks {
  readonly rows: readonly OverdueTask[];
  /** Whether there are more than the rows. */
  readonly more: boolean;
}

type ActivityProblem = "choice" | "title" | "time" | "outcome" | "stale" | "assignee";

export class ActivityInputError extends Error {
  readonly problem: ActivityProblem;

  constructor(problem: ActivityProblem) {
    super(`invalid activity ${problem}`);
    this.name = "ActivityInputError";
    this.problem = problem;
  }
}

/** ISO civil date. UTC is used here only for calendar validation, without resolving a zone. */
export function agendaDay(value: unknown): string | null {
  if (
    typeof value !== "string" ||
    !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value) ||
    value < "1900-01-01" ||
    value >= "9999-01-01"
  ) {
    return null;
  }
  const date = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 10) !== value) return null;
  return value;
}

export function adjacentAgendaDay(day: string, offset: -1 | 1): string | null {
  if (agendaDay(day) === null) return null;
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return agendaDay(date.toISOString().slice(0, 10));
}

export function activityInput(values: {
  outcome?: unknown;
  kind: unknown;
  title: unknown;
  localTime: unknown;
  assignee: unknown;
}): ActivityInput {
  const { kind, localTime } = values;
  if (kind !== "call" && kind !== "meeting" && kind !== "task") {
    throw new ActivityInputError("choice");
  }
  const assignee = contactRelationCursor(values.assignee);
  // A call or an appointment without a name belongs to who writes it.
  if (
    assignee === null &&
    (kind === "task" || (values.assignee != null && values.assignee !== ""))
  ) {
    throw new ActivityInputError("choice");
  }
  const outcome = values.outcome;
  if (outcome != null && outcome !== "" && !isOutcomeCode(outcome))
    throw new ActivityInputError("choice");
  return {
    ...(outcome ? { outcome } : {}),
    kind,
    title: activityTitle(values.title),
    localTime: activityTime(localTime),
    assignee,
  };
}

function isOutcomeCode(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z0-9_.-]{0,63}$/.test(value);
}

function activityTitle(value: unknown): string {
  const title =
    typeof value === "string"
      ? // biome-ignore lint/suspicious/noControlCharactersInRegex: strip controls before storage.
        value.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").replace(/^ +| +$/g, "")
      : "";
  if (title.length === 0 || title.length > ACTIVITY_TITLE_LIMIT) {
    throw new ActivityInputError("title");
  }
  return title;
}

function activityTime(localTime: unknown): string {
  if (
    typeof localTime !== "string" ||
    !/^[0-9]{4}-[0-9]{2}-[0-9]{2}T(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(localTime) ||
    agendaDay(localTime.slice(0, 10)) === null
  ) {
    throw new ActivityInputError("time");
  }
  return localTime;
}

export async function addContactActivity(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  contactId: string,
  values: ActivityInput,
): Promise<void> {
  const contact = contactRelationCursor(contactId);
  if (contact === null) throw new ActionDeniedError(CONTACT_ACTIVITY_ADDED_REF, "database");
  const input = {
    ...activityInput(values),
    ...(values.policy === undefined ? {} : { policy: recordPolicy(values.policy, contact) }),
  };
  try {
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: CONTACT_ACTIVITY_ADDED_REF,
      target: { kind: "contact", id: contact },
      input,
    });
  } catch (error) {
    activityRefusal(CONTACT_ACTIVITY_ADDED_REF, error);
  }
}

export type TaskChange =
  | { readonly operation: "undo"; readonly revision: string }
  | { readonly operation: "complete" | "delete"; readonly task: string; readonly revision: string }
  | {
      readonly operation: "edit";
      readonly task: string;
      readonly revision: string;
      readonly title: string;
      readonly localTime: string;
    }
  | {
      readonly operation: "reassign";
      readonly task: string;
      readonly revision: string;
      readonly assignee: string;
    };

export function taskChangeInput(values: {
  operation: unknown;
  task?: unknown;
  revision: unknown;
  title?: unknown;
  localTime?: unknown;
  assignee?: unknown;
}): TaskChange {
  const { operation } = values;
  const revision = contactRelationCursor(values.revision);
  if (
    revision === null ||
    (operation !== "edit" && (values.title != null || values.localTime != null)) ||
    (operation !== "reassign" && values.assignee != null)
  ) {
    throw new ActivityInputError("choice");
  }
  if (operation === "undo" && values.task == null) return { operation, revision };
  const task = contactRelationCursor(values.task);
  if (task === null) throw new ActivityInputError("choice");
  switch (operation) {
    case "complete":
    case "delete":
      return { operation, task, revision };
    case "edit":
      return {
        operation,
        task,
        revision,
        title: activityTitle(values.title),
        localTime: activityTime(values.localTime),
      };
    case "reassign": {
      const assignee = contactRelationCursor(values.assignee);
      if (assignee === null) throw new ActivityInputError("choice");
      return { operation, task, revision, assignee };
    }
    default:
      throw new ActivityInputError("choice");
  }
}

function activityRefusal(action: string, error: unknown): never {
  if (error instanceof ActionFailedError) {
    if (error.cause instanceof ActionDeniedError) throw error.cause;
    const code = (error.cause as { code?: string } | undefined)?.code;
    if (code === "42501") throw new ActionDeniedError(action, "database");
    if (code === "22007" || code === "22008") throw new ActivityInputError("time");
    if (code === "55006") throw new ActivityInputError("assignee");
    if (action === CONTACT_APPOINTMENT_CHANGED_REF) {
      if (code === "55000") throw new ActivityInputError("stale");
      if (code === "22023") throw new ActivityInputError("outcome");
    }
  }
  throw error;
}

export async function changeContactTask(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  contactId: string,
  values: TaskChange,
): Promise<string> {
  const contact = contactRelationCursor(contactId);
  if (contact === null) throw new ActionDeniedError(CONTACT_TASK_CHANGED_REF, "database");
  const input = taskChangeInput(values);
  try {
    return await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: CONTACT_TASK_CHANGED_REF,
      target: { kind: "contact", id: contact },
      input,
    });
  } catch (error) {
    return activityRefusal(CONTACT_TASK_CHANGED_REF, error);
  }
}

export type AppointmentChange =
  | { readonly operation: "undo"; readonly revision: string }
  | {
      /** `video` and `shop` say where an appointment takes place. */
      readonly operation: "cancel" | "video" | "shop";
      readonly appointment: string;
      readonly revision: string;
    }
  | {
      readonly operation: "move";
      readonly appointment: string;
      readonly revision: string;
      readonly localTime: string;
      /** Who follows it from now on. Absent: nobody else. */
      readonly assignee?: string;
    }
  | {
      readonly operation: "close";
      readonly appointment: string;
      readonly revision: string;
      readonly outcome: string;
    };

export function appointmentChangeInput(values: {
  operation: unknown;
  appointment?: unknown;
  revision: unknown;
  localTime?: unknown;
  outcome?: unknown;
  assignee?: unknown;
}): AppointmentChange {
  const { operation } = values;
  const revision = contactRelationCursor(values.revision);
  if (
    revision === null ||
    (operation !== "move" && (values.localTime != null || values.assignee != null)) ||
    (operation !== "close" && values.outcome != null)
  )
    throw new ActivityInputError("choice");
  if (operation === "undo" && values.appointment == null) return { operation, revision };
  const appointment = contactRelationCursor(values.appointment);
  if (appointment === null) throw new ActivityInputError("choice");
  switch (operation) {
    case "cancel":
    case "video":
    case "shop":
      return { operation, appointment, revision };
    case "move": {
      const assignee = contactRelationCursor(values.assignee);
      if (assignee === null && values.assignee != null && values.assignee !== "")
        throw new ActivityInputError("choice");
      return {
        operation,
        appointment,
        revision,
        localTime: activityTime(values.localTime),
        ...(assignee ? { assignee } : {}),
      };
    }
    case "close":
      if (!isOutcomeCode(values.outcome)) throw new ActivityInputError("outcome");
      return { operation, appointment, revision, outcome: values.outcome };
    default:
      throw new ActivityInputError("choice");
  }
}

/** Moves, cancels or closes a call or an appointment, or undoes its last change. */
export async function changeContactAppointment(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  contactId: string,
  values: AppointmentChange,
): Promise<string> {
  const contact = contactRelationCursor(contactId);
  if (contact === null) throw new ActionDeniedError(CONTACT_APPOINTMENT_CHANGED_REF, "database");
  const input = appointmentChangeInput(values);
  try {
    return await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: CONTACT_APPOINTMENT_CHANGED_REF,
      target: { kind: "contact", id: contact },
      input,
    });
  } catch (error) {
    return activityRefusal(CONTACT_APPOINTMENT_CHANGED_REF, error);
  }
}

/** Adds what the reader may change. A database without 0154 changes nothing on the page. */
async function withAppointments<T extends ActivityPage>(client: pg.PoolClient, page: T) {
  const ids = page.rows.filter((row) => row.kind !== "task").map((row) => row.id);
  const states = ids.length ? await appointmentStates(client, ids) : null;
  return states ? { ...page, ...states } : page;
}

async function appointmentStates(client: pg.PoolClient, ids: readonly string[]) {
  const { available } = (
    await client.query(
      "select pg_catalog.to_regprocedure('weft.appointment_changes_for(uuid[])') is not null as available",
    )
  ).rows[0];
  if (!available) return null;
  const { rows } = await client.query<{
    appointments: Record<string, AppointmentState>;
    outcomes: ActivityOutcome[];
  }>(
    `select weft.appointment_changes_for($1) as appointments,
      (select coalesce(jsonb_agg(jsonb_build_object('code',o->'code','it',o->'it','en',o->'en') order by o->>'code'),'[]')
        from jsonb_array_elements(weft.agenda_options()) o where o->>'code' is not null and (o->>'active')::boolean) as outcomes`,
    [ids],
  );
  return rows[0] ?? null;
}

/** What `viewer` may change now on these calls and appointments. */
export async function readAppointments(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  ids: readonly string[],
): Promise<Readonly<Record<string, AppointmentState>>> {
  return asViewer(
    pool,
    companyId,
    viewer,
    async (client) => (await appointmentStates(client, ids))?.appointments ?? {},
  );
}

export async function readContactActivities(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  contactId: string,
  after?: string | null,
  peoplePrefix?: string,
): Promise<ContactActivities | null> {
  const contact = contactRelationCursor(contactId);
  if (contact === null) return null;
  return asViewer(pool, companyId, viewer, async (client) => {
    const result = await client.query<{ view: ContactActivities | null }>(
      (await hasAgendaOptions(client))
        ? "select weft.contact_activities_for($1, $2, $3) || jsonb_build_object('options',weft.agenda_options()) as view"
        : "select weft.contact_activities_for($1, $2, $3) as view",
      [contact, contactRelationCursor(after), contactRelationSearch(peoplePrefix)],
    );
    const view = result.rows[0]?.view;
    if (!view) return null;
    const { options, ...page } = view;
    return withAppointments(client, options?.length ? view : page);
  });
}

export async function readAgenda(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  day?: string | null,
  after?: string | null,
  shop: string | null = null,
): Promise<Agenda> {
  return asViewer(pool, companyId, viewer, async (client) => {
    const result = await client.query<{ view: Agenda }>(
      `select weft.agenda_for($1, $2${shop ? ", $3" : ""}) as view`,
      [agendaDay(day), contactRelationCursor(after), ...(shop ? [shop] : [])],
    );
    const row = result.rows[0];
    if (row === undefined) throw new Error("the agenda query returned no result");
    return withAppointments(client, row.view);
  });
}

/** The shops whose Agenda `viewer` may open, by name. A name that they do not read is null. */
export async function readAgendaShops(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
): Promise<{ id: string; name: string | null }[]> {
  return asViewer(
    pool,
    companyId,
    viewer,
    async (client) => (await client.query("select weft.agenda_shops() as shops")).rows[0].shops,
  );
}

/** The late tasks of `viewer`, or of everybody in one shop, oldest first. */
export async function readOverdueTasks(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  shop: string | null = null,
): Promise<OverdueTasks> {
  return asViewer(pool, companyId, viewer, async (client) => {
    const result = await client.query<{ view: OverdueTasks }>(
      `select weft.agenda_overdue(${shop ? "$1" : ""}) as view`,
      shop ? [shop] : [],
    );
    const row = result.rows[0];
    if (row === undefined) throw new Error("the query of the late tasks returned no result");
    return row.view;
  });
}

/** The days from `from` to `to`, at most 42, that hold something for `viewer`, or for a shop. */
export async function readAgendaDays(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  from: string,
  to: string,
  visits: boolean,
  shop: string | null = null,
): Promise<string[]> {
  return asViewer(pool, companyId, viewer, async (client) => {
    const result = await client.query<{ days: string[] }>(
      `select weft.agenda_days($1, $2, $3${shop ? ", $4" : ""})::text[] as days`,
      [from, to, visits, ...(shop ? [shop] : [])],
    );
    return result.rows[0]?.days ?? [];
  });
}
