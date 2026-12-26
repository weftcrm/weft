// SPDX-License-Identifier: AGPL-3.0-only
import { type Activity, SITE_BOOKING_TITLE } from "@weft/core";
import type { ReactNode } from "react";
import type { Translate } from "../i18n/translate";
import { ACTIVITY_ICON, Icon } from "./icon";
import { ZoneNote } from "./zone-note";

/** An after-sales visit in the list of one day, beside the activities. */
export interface Visit {
  readonly kind: "visit";
  readonly id: string;
  /** The wall clock of the site, as the activities have it. */
  readonly localTime: string;
  readonly title: string;
  readonly contactName: string | null;
  /** Who makes it, in the Agenda of a shop. */
  readonly colleague?: string | null;
  readonly href: string;
}

/** A booking of the website has a fixed title, so that each reader has it in their language. */
export const activityTitle = (entry: Activity, t: Translate): string =>
  entry.website && entry.title === SITE_BOOKING_TITLE ? t("activities.website") : entry.title;

/** The kind of an activity; an appointment says when it is by video. */
export const activityKind = (entry: Activity, t: Translate): string =>
  t(entry.video ? "activities.kind.meeting.video" : `activities.kind.${entry.kind}`);

/**
 * The name of a person on something that was done. An import can say that nobody recorded who it
 * was; a name that is missing without that is one the reader may not see.
 */
export const recordedName = (
  name: string | null | undefined,
  notRecorded: boolean | undefined,
  t: Translate,
  role: "author" | "assignee" = "author",
): string => (notRecorded ? t(`record.${role}.notRecorded`) : (name ?? t("contacts.hidden")));

/** How a call or an appointment ended: cancelled, or its outcome. */
export function activityEnd(entry: Activity, t: Translate, locale: string): string | null {
  if (entry.cancelled) return t("appointment.cancelled");
  if (!entry.outcome) return null;
  return locale.startsWith("it") ? entry.outcome.it : entry.outcome.en;
}

export function ActivityList({
  rows,
  t,
  locale,
  agenda = false,
  late = false,
  shop = false,
  sharedZoneId,
  controls,
}: {
  rows: readonly (Activity | Visit)[];
  t: Translate;
  locale: string;
  agenda?: boolean;
  /** Tasks of earlier days: the list says the date and the contact of each. */
  late?: boolean;
  /** The work of several colleagues: each row says whose it is. */
  shop?: boolean;
  sharedZoneId?: string | undefined;
  controls?: (entry: Activity) => ReactNode;
}) {
  if (rows.length === 0) return <p className="list list--empty">{t("agenda.empty")}</p>;
  // Format the saved wall clock as a civil value. The zone and the original
  // instant travel separately, so a browser or server TZ cannot move the entry.
  const format = new Intl.DateTimeFormat(locale, {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
  return (
    <ul
      className={agenda ? "timeline timeline--day" : "timeline"}
      aria-describedby={sharedZoneId}
      data-rows=""
      data-testid={agenda ? "agenda-entries" : late ? "late-tasks" : "contact-activities"}
    >
      {rows.map((entry) =>
        entry.kind === "visit" ? (
          <li key={entry.id} data-kind="visit">
            <time dateTime={entry.localTime}>
              <strong>{entry.localTime.slice(11, 16)}</strong>
            </time>
            <span className="timeline__mark">
              <Icon name={ACTIVITY_ICON.visit} size={16} />
            </span>
            <div className="timeline__body">
              <strong>{entry.title}</strong>
              <div className="timeline__meta">
                <a data-row="" href={entry.href}>
                  {entry.contactName ?? t("contacts.hidden")}
                </a>
                {shop ? (
                  <span data-testid="colleague">{entry.colleague ?? t("agenda.nobody")}</span>
                ) : null}
                <span className="timeline__kind">{t("agenda.visit")}</span>
              </div>
            </div>
          </li>
        ) : (
          <li key={entry.id} data-kind={entry.kind} data-completed={entry.completed || undefined}>
            <time dateTime={entry.startsAt}>
              <strong>{entry.localTime.slice(11, 16)}</strong>
              {!agenda ? <span>{format.format(new Date(`${entry.localTime}:00Z`))}</span> : null}
            </time>
            <span className="timeline__mark">
              <Icon name={ACTIVITY_ICON[entry.kind]} size={16} />
            </span>
            <div className="timeline__body">
              <strong>{activityTitle(entry, t)}</strong>
              {activityEnd(entry, t, locale) ? (
                <span> · {activityEnd(entry, t, locale)}</span>
              ) : null}
              <div className="timeline__meta">
                {entry.imported ? (
                  <span>
                    {t("agenda.imported")} ·{" "}
                    {recordedName(entry.originalAuthorName, entry.originalAuthorNotRecorded, t)}
                  </span>
                ) : null}
                {agenda || late ? (
                  <a data-row="" href={`/contacts/${entry.contactId}#activities`}>
                    {entry.contactName ?? t("contacts.hidden")}
                  </a>
                ) : null}
                {(
                  agenda || late
                    ? shop
                    : !entry.imported || entry.kind === "task" || entry.assigneeNotRecorded
                ) ? (
                  <span
                    data-testid={
                      agenda || late
                        ? "colleague"
                        : entry.kind === "task"
                          ? "task-assignee"
                          : "follower"
                    }
                  >
                    {recordedName(entry.assigneeName, entry.assigneeNotRecorded, t, "assignee")}
                  </span>
                ) : null}
                <span className="timeline__kind">{activityKind(entry, t)}</span>
                {sharedZoneId ? null : (
                  <ZoneNote zone={entry.timeZone} locale={locale} className="timeline__zone" />
                )}
                {entry.completed ? (
                  <span className="badge badge--green">{t("activities.completed")}</span>
                ) : null}
              </div>
              {controls?.(entry)}
            </div>
          </li>
        ),
      )}
    </ul>
  );
}
