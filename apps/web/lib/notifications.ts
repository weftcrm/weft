// SPDX-License-Identifier: AGPL-3.0-only
// The pages of the notifications (slice S24): their addresses, the answers a
// form comes back with, and the reading of the preferences form. Pure, so each
// rule has a unit test.
import {
  NotificationInputError,
  type NotificationPreferenceInput,
  notificationPreferenceInput,
} from "@weft/core";

/** The bell's page: the list, and the person's own choices. */
export const NOTIFICATIONS_PATH = "/notifications";

/** The page that opens one notification (the link of the email, and of the bell). */
export function notificationPath(id: string): string {
  return `${NOTIFICATIONS_PATH}/${encodeURIComponent(id)}`;
}

/** What a form of the page did. */
export const NOTIFICATION_DONE = ["read", "all_read", "saved"] as const;
export type NotificationDone = (typeof NOTIFICATION_DONE)[number];

/** Why a form of the page changed nothing. */
export const NOTIFICATION_ERRORS = ["choice", "unavailable", "failed"] as const;
export type NotificationError = (typeof NOTIFICATION_ERRORS)[number];

/** The bell's count as the header shows it: past 99, "99+". */
export function bellCount(count: number): string {
  return count > 99 ? "99+" : String(count);
}

/**
 * The choices the preferences form sent. A box that is not ticked is not sent,
 * so it reads as off. Anything else than a known kind, "on" for a ticked box
 * and a known language is NotificationInputError.
 */
export function readPreferenceForm(form: FormData): NotificationPreferenceInput {
  const box = (name: string) => {
    const value = form.get(name);
    if (value === null) return false;
    if (value === "on") return true;
    throw new NotificationInputError();
  };
  return notificationPreferenceInput({
    kind: form.get("kind"),
    inApp: box("inApp"),
    email: box("email"),
    locale: form.get("locale"),
  });
}
