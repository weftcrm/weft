// SPDX-License-Identifier: AGPL-3.0-only
// One notification as the person reads it now (slice S24), for the list of the
// bell and for the page an email links to. Only entries that hold for the
// person reach here: the database leaves the others out. Opening is a POST
// (openAction), never the GET of a page. Every action is named with the text
// of its row, its contact and its time, as the row shows them to this person,
// so a screen reader's list of controls tells two alike rows apart. Rows of a
// list whose names are still the same (two tasks of one title, for one
// contact, in one minute) are numbered among themselves: "1 of 2 alike".
// S66 keeps the assignment and time but omits task and contact details even in accessible names.
import type { NotificationEntry } from "@weft/core";
import type { Translate } from "../../i18n/translate";
import { actorLabel } from "../../lib/actor-label";
import { CONTACTS_PATH, staysText } from "../../lib/contacts";
import { Avatar } from "../../ui/avatar";
import { Icon } from "../../ui/icon";
import { markReadAction, openAction } from "./actions";

/** What a row shows, and the name its actions get from it. */
function partsOf(entry: NotificationEntry, t: Translate, when: Intl.DateTimeFormat) {
  if (entry.kind !== "task_assigned") {
    const time = when.format(new Date(entry.createdAt));
    const key =
      entry.assistantKind === "key"
        ? actorLabel(t, { ...entry, actorName: entry.actorName ?? null }, "assist.key")
        : null;
    let text: string;
    if (entry.kind === "web_booking") {
      const visit = new Intl.DateTimeFormat(when.resolvedOptions().locale, {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: entry.zone,
      });
      text = t("notifications.web_booking", { time: visit.format(new Date(entry.at)) });
      return { text, time, name: ` – ${text} – ${time}` };
    }
    if (entry.kind === "ai_limit") text = t("ai.notice");
    else if (entry.kind === "ai_suspended")
      text = t("ai.suspended", { expected: entry.expected, received: entry.received ?? "—" });
    else if (entry.kind === "meta_queue") text = t("meta.queue");
    else if (entry.kind === "meta_expiring") text = t("meta.expiring");
    else if (entry.kind === "meta_blocked") text = t("meta.blocked", { days: String(entry.days) });
    else if (entry.kind === "meta_request") text = t("meta.request");
    else if (entry.kind === "meta_review") text = t("meta.review");
    else if (
      entry.kind === "web_request" ||
      entry.kind === "web_queue" ||
      entry.kind === "web_review" ||
      entry.kind === "web_limit"
    )
      text = t(`notifications.${entry.kind}`);
    else if (entry.kind === "wa_waiting") text = t("wa.waiting");
    else if (entry.kind === "mail_blocked") text = t("mail.blocked");
    else if (entry.kind === "mail_expiring") text = t("mail.expiring");
    else if (entry.kind === "record_saved") text = t("notifications.record_saved");
    else if (entry.kind === "contact_status") text = t("notifications.contact_status");
    else if (entry.kind === "sales_review_due") text = t("notifications.sales_review_due");
    else if (entry.kind === "contact_taken_team") {
      const actor = actorLabel(t, entry, "notifications.someone");
      text = entry.contactName
        ? t("notifications.contact_taken_team", { actor, contact: entry.contactName })
        : t("notifications.contact_taken_team.hidden", { actor });
    } else if (
      entry.kind === "contact_received" ||
      entry.kind === "contact_lost" ||
      entry.kind === "contact_taken"
    )
      text = [
        t(
          entry.contacts > 1 && entry.kind !== "contact_taken"
            ? `notifications.${entry.kind}.many`
            : `notifications.${entry.kind}`,
          { actor: actorLabel(t, entry, "notifications.someone"), count: entry.contacts },
        ),
        ...staysText(t, entry.stays),
      ].join(" ");
    else if (entry.kind === "assistant_connected") {
      text = key
        ? t("assist.keyConnected", { actor: key })
        : t("assist.connected", { app: entry.app, origin: entry.origin ?? t("assist.key") });
    } else if (entry.kind === "assistant_confirmation") {
      text = key ? `${t("confirm.title")} · ${key}` : t("confirm.title");
    } else {
      text = t("notifications.reuse");
    }
    return { text, time, name: ` – ${text} – ${time}` };
  }
  const passed =
    entry.activity === "meeting" || entry.activity === "call"
      ? (`notifications.taskAssigned.${entry.activity}` as const)
      : "notifications.taskAssigned";
  const text = entry.website
    ? t("notifications.website_visit")
    : t(passed, { actor: actorLabel(t, entry, "notifications.someone") });
  const time = when.format(new Date(entry.createdAt));
  return { text, time, name: ` – ${text} – ${time}` };
}

/** The place of a row among the rows of its list with the same name. */
export interface Alike {
  readonly number: number;
  readonly count: number;
}

/** The rows of a list, each action named so that no two rows share a name. */
export function NotificationList({
  rows,
  t,
  when,
}: {
  rows: readonly NotificationEntry[];
  t: Translate;
  when: Intl.DateTimeFormat;
}) {
  const names = rows.map((entry) => partsOf(entry, t, when).name);
  const seen = new Map<string, number>();
  return (
    <ul className="notifications" data-rows="">
      {rows.map((entry, index) => {
        const name = names[index] ?? "";
        const count = names.filter((other) => other === name).length;
        const number = (seen.get(name) ?? 0) + 1;
        seen.set(name, number);
        return (
          <NotificationItem
            key={entry.id}
            entry={entry}
            t={t}
            when={when}
            markRead
            alike={count > 1 ? { number, count } : undefined}
          />
        );
      })}
    </ul>
  );
}

export function NotificationItem({
  entry,
  t,
  when,
  markRead,
  alike,
}: {
  entry: NotificationEntry;
  t: Translate;
  when: Intl.DateTimeFormat;
  /** Offer "Mark as read" too (the list). */
  markRead: boolean;
  /** Its place among rows of the same name, in a list that has several. */
  alike?: Alike | undefined;
}) {
  const { text, time, name } = partsOf(entry, t, when);
  const place = alike === undefined ? "" : ` – ${t("notifications.alike", { ...alike })}`;
  // Read by screen readers after the visible word of each action.
  const named = <span className="shell__hidden">{`${name}${place}`}</span>;
  return (
    <li className={entry.read ? "notification" : "notification notification--unread"}>
      <Avatar name={entry.kind === "task_assigned" ? entry.actorName : null} />
      <div>
        <p className="notification__meta">
          {entry.read ? null : <span className="notification__new">{t("notifications.new")}</span>}
          <time dateTime={entry.createdAt}>{time}</time>
        </p>
        <p className="notification__text">{text}</p>
        <div className="form form--inline">
          {entry.kind === "assistant_confirmation" ? (
            <a
              href={`/confirm/${entry.confirmation}`}
              className="button button--primary"
              data-row=""
            >
              {t("notifications.open")}
              {named}
            </a>
          ) : entry.kind.startsWith("meta_") ? (
            <a className="button" href="/settings#meta">
              Meta Lead Ads
            </a>
          ) : entry.kind === "web_limit" ? (
            <a className="button" href="/settings#site-keys">
              {t("settings.key.heading")}
              {named}
            </a>
          ) : entry.kind === "wa_waiting" ? (
            <a href="/plugins/com.weft.conversations">WhatsApp</a>
          ) : entry.kind === "mail_blocked" || entry.kind === "mail_expiring" ? (
            <a className="button" href="/settings/channels#channels-email">
              {t("mail.configure")}
              {named}
            </a>
          ) : entry.kind === "sales_review_due" ? (
            <a className="button" href="/records#privacy">
              {t("notifications.open")}
              {named}
            </a>
          ) : entry.kind === "ai_limit" || entry.kind === "ai_suspended" ? (
            <a className="button" href="/settings/ai">
              {t("ai.title")}
              {named}
            </a>
          ) : entry.kind === "assistant_connected" ? (
            <a className="button" href="/settings#settings-assistants">
              {t("assist.heading")}
            </a>
          ) : entry.kind === "contact_received" && entry.contacts > 1 ? (
            <a className="button button--primary" href={`${CONTACTS_PATH}?view=mine`} data-row="">
              {t("notifications.open")}
              {named}
            </a>
          ) : entry.kind === "assistant_reuse" || ("canOpen" in entry && !entry.canOpen) ? null : (
            <form action={openAction}>
              <input type="hidden" name="id" value={entry.id} />
              <button className="button button--primary" type="submit" data-row="">
                {t("notifications.open")}
                {named}
                <Icon name="arrow-right" size={15} />
              </button>
            </form>
          )}
          {!markRead || entry.read ? null : (
            <form action={markReadAction}>
              <input type="hidden" name="id" value={entry.id} />
              <button className="button" type="submit">
                <Icon name="check" size={15} />
                {t("notifications.markRead")}
                {named}
              </button>
            </form>
          )}
        </div>
      </div>
    </li>
  );
}
