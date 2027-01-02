// SPDX-License-Identifier: AGPL-3.0-only
// Notifications (slice S24): the bell, its unread count, opening and marking
// read, and a person's own choices of channel and email language. Every read
// and change proves the person's session and runs one function of migration
// 0027, which answers only for that person: no call here takes the id of
// another person. A notification holds ids and a kind; its text is read when
// the bell is, through the visibility of the record. An entry whose task the
// person can no longer read, or that is no longer theirs, is left out
// entirely, as a missing one: no row, no time, no id, and no change of state.
//
// The event itself is written by the database, in the transaction of the
// write that assigns a task (the triggers of migration 0028), together with
// the email it queues through the S04 outbox.
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import type { ActivityKind } from "./activities.ts";
import { asViewer } from "./contacts.ts";
import { withCompany } from "./context.ts";
import type { EffectGate } from "./jobs.ts";

/**
 * The limits of weft.notification_limits() (migration 0027), which the
 * database enforces. A database test compares the two.
 */
export const NOTIFICATION_LIMITS = Object.freeze({
  /** Entries in one page of the bell. */
  page: 50,
  /** Notifications kept per person; a new one removes the oldest beyond it. */
  stored: 200,
  /** Emails queued per person in any rolling hour. */
  emailsPerHour: 10,
  /** Days a read notification stays after it was read. */
  readKeepDays: 30,
  /** Days any notification stays after it was made. */
  keepDays: 90,
  /** Rows one retention pass removes. */
  sweepBatch: 100,
});

/** What a person chooses about: a task given to them, and a new contact from Meta or the website. */
export const NOTIFICATION_KINDS = Object.freeze(["task_assigned", "new_contact"] as const);
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

/** The languages of the notification email. */
export const NOTIFICATION_LOCALES = Object.freeze(["en", "it"] as const);
export type NotificationLocale = (typeof NOTIFICATION_LOCALES)[number];

/** One entry of the bell, as the person may read it now. */
interface BellEntry {
  readonly id: string;
  /** The instant it was made, ISO 8601 in UTC. */
  readonly createdAt: string;
  readonly read: boolean;
  readonly actorName?: string | null;
  readonly assistantLabel?: string;
  readonly assistantKind?: "key" | "access";
}

export type NotificationEntry = BellEntry &
  (
    | { readonly kind: "ai_suspended"; readonly expected: string; readonly received: string | null }
    | { readonly kind: "ai_limit" }
    | { readonly kind: "contact_status" }
    | { readonly kind: "record_saved" }
    | { readonly kind: "meta_review" | "meta_request" | "meta_queue" }
    | { readonly kind: "web_request" | "web_queue" | "web_review" | "web_limit" }
    | {
        readonly kind: "web_booking";
        /** The hour that waits for a decision, and the zone of the site. */
        readonly at: string;
        readonly zone: string;
      }
    | { readonly kind: "meta_expiring" | "meta_blocked"; readonly days: number }
    | { readonly kind: "wa_waiting" }
    | {
        readonly kind: "contact_received" | "contact_lost" | "contact_taken" | "contact_taken_team";
        /** Whether the person still reads the contact: the row never names it. */
        readonly canOpen: boolean;
        /** Restricted activities that stay with who lost the contact, on another one. */
        readonly stays: number;
        /** How many contacts the notice is about: more than one for a group. */
        readonly contacts: number;
        readonly actorName: string | null;
        /** Only for the people responsible, when they read the name (contact_taken_team). */
        readonly contactName?: string | null;
      }
    | { readonly kind: "mail_blocked" }
    | { readonly kind: "mail_expiring" }
    | { readonly kind: "sales_review_due" }
    | { readonly kind: "assistant_reuse" }
    | { readonly kind: "assistant_connected"; readonly app: string; readonly origin: string | null }
    | { readonly kind: "assistant_confirmation"; readonly confirmation: string }
    | {
        readonly kind: "task_assigned";
        /** Who made the change, or null when the person does not read that name. */
        readonly actorName: string | null;
        /** What passed to the person. Absent on a database without 0155: a task. */
        readonly activity?: ActivityKind | null;
        /** A visitor booked it from the website: nobody gave it to the person. */
        readonly website?: boolean;
      }
  );

/**
 * What the worker may send for a notification email effect: the address and
 * language of the recipient and the notification to link to.
 */
export interface NotificationMailTarget {
  readonly address: string;
  readonly locale: NotificationLocale;
  readonly notification: string;
}

export interface NotificationPage {
  readonly rows: readonly NotificationEntry[];
  /** The entry the next page goes on after; null on the last page. */
  readonly next: string | null;
  /** Unread entries the person can read now, at most NOTIFICATION_LIMITS.stored. */
  readonly unread: number;
  /** The company's time zone, to show the times in. */
  readonly timeZone: string;
}

export interface NotificationChoice {
  readonly kind: NotificationKind;
  readonly inApp: boolean;
  readonly email: boolean;
}

export interface NotificationPreferences {
  readonly kinds: readonly NotificationChoice[];
  /** The language of the emails, or null before the person saved a choice. */
  readonly locale: NotificationLocale | null;
  /** Whether Weft can send email now. Null when the process that sends has not said it lately. */
  readonly mail?: boolean | null;
}

/**
 * The process that sends says whether it has a mail service, so that the page of the choices does
 * not offer an email that never leaves. A failure changes nothing: the page then offers it.
 */
export async function reportMailService(pool: pg.Pool, companyId: string, works: boolean) {
  await withCompany(pool, companyId, (client) =>
    client.query("select weft.report_mail_service($1)", [works]),
  ).catch(() => {});
}

export interface NotificationPreferenceInput extends NotificationChoice {
  readonly locale: NotificationLocale;
}

/** A choice the form or a caller sent is not one Weft knows. */
export class NotificationInputError extends Error {
  constructor() {
    super("invalid notification choice");
    this.name = "NotificationInputError";
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A notification id, lowercase, or null when `value` is not one. */
export function notificationId(value: unknown): string | null {
  return typeof value === "string" && UUID.test(value) ? value.toLowerCase() : null;
}

export function isNotificationKind(value: unknown): value is NotificationKind {
  return (NOTIFICATION_KINDS as readonly unknown[]).includes(value);
}

export function isNotificationLocale(value: unknown): value is NotificationLocale {
  return (NOTIFICATION_LOCALES as readonly unknown[]).includes(value);
}

/** A choice checked as the database checks it, or NotificationInputError. */
export function notificationPreferenceInput(values: {
  kind: unknown;
  inApp: unknown;
  email: unknown;
  locale: unknown;
}): NotificationPreferenceInput {
  const { kind, inApp, email, locale } = values;
  if (
    !isNotificationKind(kind) ||
    typeof inApp !== "boolean" ||
    typeof email !== "boolean" ||
    !isNotificationLocale(locale)
  ) {
    throw new NotificationInputError();
  }
  return Object.freeze({ kind, inApp, email, locale });
}

function code(error: unknown): unknown {
  return typeof error === "object" && error !== null
    ? (error as { code?: unknown }).code
    : undefined;
}

/**
 * Whether this database answers the notification functions to this
 * connection's role. False before migration 0028 granted them, so an app
 * started during an upgrade shows no bell instead of an error.
 */
export async function notificationsAvailable(pool: pg.Pool, companyId: string): Promise<boolean> {
  return withCompany(pool, companyId, async (client) => {
    const result = await client.query<{ ready: boolean }>(
      `select coalesce(pg_catalog.has_function_privilege(
         pg_catalog.to_regprocedure('weft.notifications_for(uuid)'), 'EXECUTE'
       ), false) as ready`,
    );
    return result.rows[0]?.ready === true;
  }).catch(() => false);
}

interface LegacyTaskEntry extends BellEntry {
  readonly kind: "task_assigned";
  readonly actorName: string | null;
  readonly activity?: ActivityKind | null;
  readonly website?: boolean;
  /** The title of the task. */
  readonly title: string;
  readonly contactId: string;
  /** The contact's name, or null when the person does not read it. */
  readonly contactName: string | null;
}

/** Also redact responses from a server still on the previous migration. */
export function bellEntry(entry: NotificationEntry | LegacyTaskEntry): NotificationEntry {
  if (entry.kind !== "task_assigned") return entry;
  const { kind, id, createdAt, read, actorName, activity, website, assistantKind, assistantLabel } =
    entry;
  return {
    kind,
    id,
    createdAt,
    read,
    actorName,
    ...(activity ? { activity } : {}),
    ...(website ? { website } : {}),
    ...(assistantKind ? { assistantKind } : {}),
    ...(assistantLabel ? { assistantLabel } : {}),
  };
}

/** A page of the person's bell, newest first. */
export async function readNotifications(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  after?: string | null,
): Promise<NotificationPage> {
  return asViewer(pool, companyId, viewer, async (client) => {
    const result = await client.query<{ page: NotificationPage }>(
      "select weft.notifications_for($1) as page",
      [notificationId(after)],
    );
    const page = result.rows[0]?.page;
    if (page === undefined) throw new Error("the notifications query returned no result");
    return { ...page, rows: page.rows.map(bellEntry) };
  });
}

/** The person's unread entries they can read now. */
export async function readUnreadNotificationCount(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
): Promise<number> {
  return asViewer(pool, companyId, viewer, async (client) => {
    const result = await client.query<{ unread: number }>(
      "select weft.notification_unread_count() as unread",
    );
    return result.rows[0]?.unread ?? 0;
  });
}

/**
 * One of the person's notifications as they may read it now, changing
 * nothing (the page an email links to). Null for a notification that is
 * gone, another person's, one that no longer holds for them, and an id that
 * is not one: all alike.
 */
export async function readNotification(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  id: unknown,
): Promise<NotificationEntry | null> {
  const notification = notificationId(id);
  return asViewer(pool, companyId, viewer, async (client) => {
    if (notification === null) return null;
    const result = await client.query<{ entry: NotificationEntry | null }>(
      "select weft.notification_entry($1) as entry",
      [notification],
    );
    const entry = result.rows[0]?.entry;
    return entry ? bellEntry(entry) : null;
  });
}

/** Resolve the destination from the visible entry, never from form input.
 * The POST repeats the visibility check when marking the entry read. */
export async function openNotificationTarget(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  id: unknown,
): Promise<{ kind: "contact" | "record"; id: string } | null> {
  const notification = notificationId(id);
  return asViewer(pool, companyId, viewer, async (client) => {
    if (notification === null) return null;
    const { rows } = await client.query<{ target: string | null; record: boolean }>(
      "select weft.notification_open($1) as target, weft.notification_entry($1)->>'kind'='record_saved' as record",
      [notification],
    );
    const row = rows[0];
    if (!row?.target) return null;
    return { kind: row.record ? "record" : "contact", id: row.target };
  });
}

/** Mark a visible notification read and return its subject UUID. */
export async function openNotification(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  id: unknown,
): Promise<string | null> {
  return (await openNotificationTarget(pool, companyId, viewer, id))?.id ?? null;
}

/** Marks one of the person's notifications read; any other id changes nothing. */
export async function markNotificationRead(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  id: unknown,
): Promise<void> {
  const notification = notificationId(id);
  await asViewer(pool, companyId, viewer, async (client) => {
    if (notification === null) return;
    await client.query("select weft.notification_mark_read($1)", [notification]);
  });
}

/** Marks every unread notification of the person read, and answers how many. */
export async function markAllNotificationsRead(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
): Promise<number> {
  return asViewer(pool, companyId, viewer, async (client) => {
    const result = await client.query<{ changed: number }>(
      "select weft.notifications_mark_all_read() as changed",
    );
    return result.rows[0]?.changed ?? 0;
  });
}

/** The person's own choices, the defaults filled in. */
export async function readNotificationPreferences(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
): Promise<NotificationPreferences> {
  return asViewer(pool, companyId, viewer, async (client) => {
    const result = await client.query<{ preferences: NotificationPreferences }>(
      "select weft.notification_preferences_for() as preferences",
    );
    const preferences = result.rows[0]?.preferences;
    if (preferences === undefined) throw new Error("the preferences query returned no result");
    return preferences;
  });
}

/**
 * Saves the person's own choice for one kind, and the email language. The
 * database takes the person from the proved session, so nobody, an owner
 * included, can change another person's choices.
 */
export async function setNotificationPreferences(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  values: NotificationPreferenceInput,
): Promise<void> {
  const input = notificationPreferenceInput(values);
  try {
    await asViewer(pool, companyId, viewer, (client) =>
      client.query("select weft.notification_preferences_set($1, $2, $3, $4)", [
        input.kind,
        input.inApp,
        input.email,
        input.locale,
      ]),
    );
  } catch (error) {
    if (code(error) === "22023") throw new NotificationInputError();
    throw error;
  }
}

/**
 * One retention pass for the worker: read notifications past their window
 * and any past its age, NOTIFICATION_LIMITS.sweepBatch at most, in a
 * transaction of its own. The worker and the retain command run it, the
 * second with mail off too. A removed notification takes the link to its
 * email with it, so a queued email whose notification is gone sends nothing.
 * Before migration 0028 grants it, it removes nothing.
 */
export async function sweepNotifications(pool: pg.Pool, companyId: string): Promise<number> {
  return withCompany(pool, companyId, async (client) => {
    const ready = await client.query<{ ready: boolean }>(
      `select coalesce(pg_catalog.has_function_privilege(
         pg_catalog.to_regprocedure('weft.sweep_notifications()'), 'EXECUTE'
       ), false) as ready`,
    );
    if (ready.rows[0]?.ready !== true) return 0;
    const result = await client.query<{ removed: number }>(
      "select weft.sweep_notifications() as removed",
    );
    return result.rows[0]?.removed ?? 0;
  });
}

/**
 * The worker's question, for the notification email of the effect it holds:
 * weft.notification_mail_target, granted to the jobs role only, asked through
 * the delivery's gate, so on the delivery's own connection, with its claim,
 * in the transaction the delivery keeps open until the driver's send has been
 * started (the driver may still be connecting). It answers only while that claim holds, and only when the
 * effect was queued for a notification that still exists, whose recipient is
 * active, still the assignee, still reads the task and still has email on.
 * The locks it takes hold until that start: a choice saved, or an access
 * taken away, before the answer counts, and one made after it waits for the
 * start, never for the SMTP exchange. It waits 2 seconds at most for each of
 * its four locks (team, person, notification, link: 8 seconds in all at
 * worst); past one of them the question fails, and nothing is sent.
 */
export async function readNotificationMailTarget(
  gate: EffectGate,
): Promise<NotificationMailTarget | null> {
  const rows = await gate.ask<{ address: string; locale: string; notification: string }>(
    "select address, locale, notification from weft.notification_mail_target($1, $2, $3)",
  );
  const row = rows[0];
  if (row === undefined || !isNotificationLocale(row.locale)) return null;
  return Object.freeze({
    address: row.address,
    locale: row.locale,
    notification: row.notification,
  });
}
