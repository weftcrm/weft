// SPDX-License-Identifier: AGPL-3.0-only
// What the bell and the notifications pages read (slice S24), for the person
// of a full session: the database answers each read for that person only
// (@weft/core notifications.ts), and renders each entry through the
// visibility of its record at the moment it is read.
//
// Before migration 0028 grants the notification functions (an upgrade in
// progress), the bell is hidden and the page says notifications are
// unavailable. A read the database refuses to the session (42501) reads as
// nothing to show; any other failure is an error of the page, except in the
// header, where the bell is left out rather than breaking every page.
import {
  type NotificationEntry,
  type NotificationPage,
  type NotificationPreferences,
  notificationsAvailable,
  type PersonActor,
  type PushDevice,
  pushDevices,
  readNotification,
  readNotificationPreferences,
  readNotifications,
  readUnreadNotificationCount,
} from "@weft/core";
import type pg from "pg";
import { instanceCompanyId } from "../../lib/company";
import { businessPool } from "../../lib/database";
import { logEvent } from "../../lib/log";
import { viewer } from "../contacts/read";

const refused = (error: unknown) => (error as { code?: unknown } | null)?.code === "42501";

/** Runs `read` on the business pool, or answers undefined (no database, or a refused session). */
async function asPerson<T>(
  read: (pool: pg.Pool, companyId: string) => Promise<T>,
): Promise<T | undefined> {
  const pool = businessPool();
  const companyId = instanceCompanyId();
  if (pool === undefined || companyId === undefined) return undefined;
  try {
    return await read(pool, companyId);
  } catch (error) {
    if (refused(error)) return undefined;
    throw error;
  }
}

/**
 * The unread count of the bell of the request's person, or undefined when the
 * header shows no bell: no full session, no database, notifications not yet
 * granted, or any failure (logged).
 */
export async function readBell(): Promise<number | undefined> {
  try {
    const person = await viewer();
    if (person === undefined) return undefined;
    return await asPerson(async (pool, companyId) =>
      (await notificationsAvailable(pool, companyId))
        ? readUnreadNotificationCount(pool, companyId, person)
        : undefined,
    );
  } catch (error) {
    logEvent("notifications.bell-unavailable", error);
    return undefined;
  }
}

/** The notifications page: unavailable during an upgrade, or a page and the choices. */
export type NotificationsView =
  | { readonly available: false }
  | {
      readonly available: true;
      readonly page: NotificationPage;
      readonly devices: PushDevice[] | undefined;
      readonly preferences: NotificationPreferences;
    };

export function readNotificationsFor(
  person: PersonActor,
  after: string | null,
): Promise<NotificationsView | undefined> {
  return asPerson(async (pool, companyId) => {
    if (!(await notificationsAvailable(pool, companyId))) return { available: false } as const;
    const [page, preferences, devices] = await Promise.all([
      readNotifications(pool, companyId, person, after),
      readNotificationPreferences(pool, companyId, person),
      // During an upgrade the new app starts before migration 0056.
      process.env.WEFT_VAPID_PUBLIC_KEY
        ? pushDevices(pool, companyId, person).catch((error: unknown) => {
            if ((error as { code?: unknown } | null)?.code === "42883") return undefined;
            throw error;
          })
        : undefined,
    ]);
    return { available: true, page, preferences, devices } as const;
  });
}

/**
 * One of the person's notifications as they read it now, with the company's
 * time zone, changing nothing; or null when there is nothing the person may
 * read (gone, hidden, no longer theirs, another person's, not an id, or
 * notifications unavailable).
 */
export async function readNotificationFor(
  person: PersonActor,
  id: string,
): Promise<{ entry: NotificationEntry; timeZone: string } | null> {
  const found = await asPerson(async (pool, companyId) => {
    if (!(await notificationsAvailable(pool, companyId))) return null;
    const entry = await readNotification(pool, companyId, person, id);
    if (entry === null) return null;
    const { timeZone } = await readNotifications(pool, companyId, person, entry.id);
    return { entry, timeZone };
  });
  return found ?? null;
}
