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
  type NotificationPage,
  type NotificationPreferences,
  notificationsAvailable,
  openNotification,
  type PersonActor,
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
      readonly preferences: NotificationPreferences;
    };

export function readNotificationsFor(
  person: PersonActor,
  after: string | null,
): Promise<NotificationsView | undefined> {
  return asPerson(async (pool, companyId) => {
    if (!(await notificationsAvailable(pool, companyId))) return { available: false } as const;
    const [page, preferences] = await Promise.all([
      readNotifications(pool, companyId, person, after),
      readNotificationPreferences(pool, companyId, person),
    ]);
    return { available: true, page, preferences } as const;
  });
}

/**
 * Opens one of the person's notifications and marks it read: the contact of
 * its record, or null when there is nothing the person may open (gone, hidden,
 * another person's, not an id, or notifications unavailable).
 */
export async function openNotificationFor(person: PersonActor, id: string): Promise<string | null> {
  const contact = await asPerson(async (pool, companyId) =>
    (await notificationsAvailable(pool, companyId))
      ? openNotification(pool, companyId, person, id)
      : null,
  );
  return contact ?? null;
}
