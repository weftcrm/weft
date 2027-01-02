// SPDX-License-Identifier: AGPL-3.0-only
"use server";
// The forms of the notifications pages (slice S24): open one (mark it read and
// go to its record or contact), mark one read, mark all read, and save one's
// own choices of channel and email language. Opening is a form, never the GET
// of a page, so following or previewing a link changes nothing.
//
// Every form checks on the server who sends it, whatever the page offered:
// only the person of a full session may send one (requirePerson; a restricted
// session or an anonymous visitor gets 403). The person acts on their own
// notifications and choices only: the database takes the person from the
// proved session, and no form names anyone else. A refused form comes back to
// the page with a fixed reason, never with what was sent.
import {
  markAllNotificationsRead,
  markNotificationRead,
  NotificationInputError,
  notificationId,
  notificationsAvailable,
  openNotificationTarget,
  type PersonActor,
  removePushDevice,
  setNotificationPreferences,
  subscribePush,
} from "@weft/core";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import type pg from "pg";
import { requestLocale } from "../../i18n/request";
import { instanceCompanyId } from "../../lib/company";
import { contactPath } from "../../lib/contacts";
import { businessPool } from "../../lib/database";
import { logEvent } from "../../lib/log";
import {
  NOTIFICATIONS_PATH,
  type NotificationDone,
  type NotificationError,
  notificationPath,
  readPreferenceForm,
} from "../../lib/notifications";
import { refuseRestricted, requirePerson } from "../../lib/visitor";

interface Caller {
  pool: pg.Pool;
  companyId: string;
  actor: PersonActor;
}

/** The person who sends the form, or an answer when notifications cannot be reached. */
async function caller(): Promise<Caller | NotificationError> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const actor = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  if (pool === undefined || companyId === undefined) {
    logEvent("notifications.unavailable");
    return "unavailable";
  }
  if (!(await notificationsAvailable(pool, companyId))) return "unavailable";
  return { pool, companyId, actor };
}

/** Why `caught` changed nothing: every refusal of the database is a fixed answer. */
function refusal(caught: unknown): NotificationError {
  if (caught instanceof NotificationInputError) return "choice";
  const code = (caught as { code?: unknown } | null)?.code;
  if (code === "42501") return "unavailable";
  logEvent("notifications.failed", caught);
  return "failed";
}

/** Back to the page, with what happened; the bell of every page is read again. */
function answer(result: { done: NotificationDone } | { error: NotificationError }): never {
  revalidatePath("/", "layout");
  redirect(
    "done" in result
      ? `${NOTIFICATIONS_PATH}?done=${result.done}`
      : `${NOTIFICATIONS_PATH}?error=${result.error}`,
  );
}

/**
 * Opens one of the person's notifications: marks it read and goes to the
 * contact or record it names. One that is gone, hidden, no longer theirs or another
 * person's changes nothing and goes to its page, which says it is no longer
 * available.
 */
export async function openAction(form: FormData): Promise<void> {
  const from = await caller();
  if (typeof from === "string") answer({ error: from });
  const id = notificationId(form.get("id"));
  let target: Awaited<ReturnType<typeof openNotificationTarget>>;
  try {
    target = await openNotificationTarget(from.pool, from.companyId, from.actor, id);
  } catch (caught) {
    answer({ error: refusal(caught) });
  }
  revalidatePath("/", "layout");
  if (target)
    redirect(target.kind === "record" ? `/records?record=${target.id}` : contactPath(target.id));
  redirect(id === null ? NOTIFICATIONS_PATH : notificationPath(id));
}

/** Marks one of the person's notifications read. Any other id changes nothing. */
export async function markReadAction(form: FormData): Promise<void> {
  const from = await caller();
  if (typeof from === "string") answer({ error: from });
  let result: { done: NotificationDone } | { error: NotificationError };
  try {
    await markNotificationRead(
      from.pool,
      from.companyId,
      from.actor,
      notificationId(form.get("id")),
    );
    result = { done: "read" };
  } catch (caught) {
    result = { error: refusal(caught) };
  }
  answer(result);
}

/** Marks every unread notification of the person read. */
export async function markAllReadAction(): Promise<void> {
  const from = await caller();
  if (typeof from === "string") answer({ error: from });
  let result: { done: NotificationDone } | { error: NotificationError };
  try {
    await markAllNotificationsRead(from.pool, from.companyId, from.actor);
    result = { done: "all_read" };
  } catch (caught) {
    result = { error: refusal(caught) };
  }
  answer(result);
}

/** Saves the person's own choice for one kind of event, and the email language. */
export async function savePreferencesAction(form: FormData): Promise<void> {
  const from = await caller();
  if (typeof from === "string") answer({ error: from });
  let result: { done: NotificationDone } | { error: NotificationError };
  try {
    await setNotificationPreferences(
      from.pool,
      from.companyId,
      from.actor,
      readPreferenceForm(form),
    );
    result = { done: "saved" };
  } catch (caught) {
    result = { error: refusal(caught) };
  }
  answer(result);
}

export async function enablePushAction(
  label: string,
  endpoint: string,
  p256dh: string,
  auth: string,
) {
  const from = await caller();
  if (typeof from === "string" || !process.env.WEFT_VAPID_PUBLIC_KEY) return false;
  try {
    await subscribePush(from.pool, from.companyId, from.actor, {
      label,
      endpoint,
      p256dh,
      auth,
      locale: await requestLocale(),
    });
  } catch {
    return false;
  }
  revalidatePath(NOTIFICATIONS_PATH);
  return true;
}

export async function removePushAction(id: string) {
  const from = await caller();
  if (typeof from === "string" || !notificationId(id)) return false;
  try {
    await removePushDevice(from.pool, from.companyId, from.actor, id);
  } catch {
    return false;
  }
  revalidatePath(NOTIFICATIONS_PATH);
  return true;
}
