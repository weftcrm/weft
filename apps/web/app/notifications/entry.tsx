// SPDX-License-Identifier: AGPL-3.0-only
// One notification as the person reads it now (slice S24), for the list of the
// bell and for the page an email links to. Only entries that hold for the
// person reach here: the database leaves the others out. Opening is a POST
// (openAction), never the GET of a page. Every action is named with the text
// of its row, its contact and its time, as the row shows them to this person,
// so a screen reader's list of controls tells two alike rows apart.
import type { NotificationEntry } from "@weft/core";
import type { Translate } from "../../i18n/translate";
import { markReadAction, openAction } from "./actions";

export function NotificationItem({
  entry,
  t,
  when,
  markRead,
}: {
  entry: NotificationEntry;
  t: Translate;
  when: Intl.DateTimeFormat;
  /** Offer "Mark as read" too (the list). */
  markRead: boolean;
}) {
  const text = t("notifications.taskAssigned", {
    actor: entry.actorName ?? t("notifications.someone"),
    title: entry.title,
  });
  const contact = t("notifications.onContact", {
    contact: entry.contactName ?? t("notifications.hiddenName"),
  });
  const time = when.format(new Date(entry.createdAt));
  // Read by screen readers after the visible word of each action.
  const named = <span className="shell__hidden">{` – ${text} – ${contact} – ${time}`}</span>;
  return (
    <li className={entry.read ? "notification" : "notification notification--unread"}>
      {entry.read ? null : <span className="notification__new">{t("notifications.new")}</span>}
      <p className="notification__text">{text}</p>
      <p className="notification__contact">{contact}</p>
      <p className="notification__meta">
        <time dateTime={entry.createdAt}>{time}</time>
      </p>
      <div className="form form--inline">
        <form action={openAction}>
          <input type="hidden" name="id" value={entry.id} />
          <button className="button button--primary" type="submit">
            {t("notifications.open")}
            {named}
          </button>
        </form>
        {!markRead || entry.read ? null : (
          <form action={markReadAction}>
            <input type="hidden" name="id" value={entry.id} />
            <button className="button" type="submit">
              {t("notifications.markRead")}
              {named}
            </button>
          </form>
        )}
      </div>
    </li>
  );
}
