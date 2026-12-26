// SPDX-License-Identifier: AGPL-3.0-only
import {
  type Activity,
  CONTACT_LIMITS,
  CONTACT_NOTE_ADDED_REF,
  type ContactActivities,
  type ContactDetail,
  type SiteRequest,
} from "@weft/core";
import type { ReactNode } from "react";
import type { Locale } from "../../../i18n/locale";
import { translator } from "../../../i18n/translate";
import { loggedNote } from "../../../lib/contact-log";
import { badgeClass, statusName } from "../../../lib/contact-statuses";
import { activityEnd, activityKind, activityTitle, recordedName } from "../../../ui/activity-list";
import { ACTIVITY_ICON, Icon, type IconName } from "../../../ui/icon";
import { ModifierKey } from "../../../ui/modifier-key";
import { Submit } from "../../../ui/submit";
import { addNoteAction, changeTaskAction } from "../actions";
import type { ContactFilesPart, ContactStatusPart } from "../read";
import { TaskFields } from "./activities";
import { Composer, Timeline, type TimelineItem } from "./feed";
import { SiteRequestBody } from "./site-request";

/** Compare civil days in the entry's zone, including across daylight-saving changes. */
function recordDates(locale: Locale, now: Date, timeZone: string) {
  const day = new Intl.DateTimeFormat("sv-SE", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const clock = new Intl.DateTimeFormat(locale, { timeZone, hour: "2-digit", minute: "2-digit" });
  const short = new Intl.DateTimeFormat(locale, { timeZone, day: "numeric", month: "short" });
  const weekday = new Intl.DateTimeFormat(locale, {
    timeZone,
    weekday: "short",
    day: "numeric",
    month: "short",
  });
  const long = new Intl.DateTimeFormat(locale, { timeZone, dateStyle: "long", timeStyle: "long" });
  const relative = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  const today = Date.parse(day.format(now));
  return (date: Date) => {
    const days = (Date.parse(day.format(date)) - today) / 86_400_000;
    const label =
      Math.abs(days) <= 1
        ? `${relative.format(days, "day")} ${clock.format(date)}`
        : days > 1 && days < 7
          ? weekday.format(date)
          : short.format(date);
    return {
      days,
      time: (
        <time dateTime={date.toISOString()} title={long.format(date)}>
          {label}
        </time>
      ),
    };
  };
}

function upcoming(entry: Activity, now: Date) {
  if (entry.cancelled || entry.outcome) return false;
  return entry.kind === "task" ? !entry.completed : Date.parse(entry.startsAt) >= now.valueOf();
}

export function Upcoming({
  locale,
  activities,
  now,
  back,
}: {
  locale: Locale;
  activities: ContactActivities;
  now: Date;
  back: string;
}) {
  const t = translator(locale);
  const open = activities.rows
    .filter((entry) => upcoming(entry, now))
    .sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
  return (
    <section className="upcoming" aria-labelledby="upcoming-heading">
      <div className="record-heading">
        <h2 id="upcoming-heading">{t("contacts.upcoming")}</h2>
        <span>
          {t(open.length === 1 ? "contacts.upcoming.one" : "contacts.upcoming.total", {
            count: open.length,
          })}
        </span>
      </div>
      {open.length ? (
        <ul>
          {open.slice(0, 3).map((entry) => {
            const { days, time } = recordDates(
              locale,
              now,
              entry.timeZone,
            )(new Date(entry.startsAt));
            const editable =
              entry.kind === "task" &&
              activities.editableTasks.includes(entry.id) &&
              entry.revision !== undefined;
            return (
              <li key={entry.id} data-kind={entry.kind}>
                {editable ? (
                  <span className="upcoming__check" aria-hidden="true" />
                ) : (
                  <Icon name={ACTIVITY_ICON[entry.kind]} size={16} />
                )}
                <div className="upcoming__title">
                  <strong>{activityTitle(entry, t)}</strong>
                  {entry.video ? <span>{activityKind(entry, t)}</span> : null}
                  <span
                    className={`upcoming__due${days < 0 ? " is-overdue" : days < 2 ? " is-soon" : ""}`}
                  >
                    {time}
                  </span>
                  <span className="upcoming__assignee">
                    {entry.assigneeName ?? t("contacts.hidden")}
                  </span>
                </div>
                {editable && entry.revision !== undefined ? (
                  <form action={changeTaskAction} data-quick-submit="">
                    <input type="hidden" name="return" value={back} />
                    <TaskFields
                      contact={entry.contactId}
                      task={entry.id}
                      revision={entry.revision}
                      operation="complete"
                    />
                    <button
                      type="submit"
                      className="button button--ghost"
                      aria-label={`${t("contacts.upcoming.complete")} · ${entry.title}`}
                      title={entry.title}
                    >
                      <span>{t("contacts.upcoming.complete")}</span>
                      <span>{t("contacts.upcoming.done")}</span>
                      <span className="keys" aria-hidden="true">
                        <ModifierKey />
                        <kbd className="kbd">↵</kbd>
                      </span>
                    </button>
                  </form>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="room__text">{t("contacts.upcoming.empty")}</p>
      )}
      {open.length > 3 || activities.next ? <a href="#activities">{t("activities.more")}</a> : null}
    </section>
  );
}

export function NoteForm({
  locale,
  contact,
  back,
}: {
  locale: Locale;
  contact: string;
  back: string;
}) {
  const t = translator(locale);
  return (
    <form className="note-composer" action={addNoteAction} data-quick-submit="">
      <input type="hidden" name="contact" value={contact} />
      <input type="hidden" name="return" value={back} />
      <Composer locale={locale} limit={CONTACT_LIMITS.note}>
        <Submit
          label={t("contacts.notes.submit")}
          shortLabel={t("contacts.quick.save")}
          quick
          reference={CONTACT_NOTE_ADDED_REF}
        />
      </Composer>
    </form>
  );
}

export function ActivityFeed({
  locale,
  contact,
  activities,
  status,
  files,
  requests,
  now,
}: {
  locale: Locale;
  contact: ContactDetail;
  activities: ContactActivities | null;
  status: ContactStatusPart | null;
  files: ContactFilesPart | null;
  /** What this person sent from the website. */
  requests: readonly SiteRequest[];
  now: Date;
}) {
  const t = translator(locale);
  const zone = activities?.timeZone ?? "UTC";
  const format = recordDates(locale, now, zone);
  const zones = new Map([[zone, format]]);
  const entries: (TimelineItem & { at: number })[] = [];
  function entry(
    id: string,
    kind: TimelineItem["kind"],
    date: Date,
    icon: IconName,
    title: ReactNode,
    author: string | null,
    body?: ReactNode,
    when = format(date),
  ) {
    entries.push({
      id,
      kind,
      at: date.valueOf(),
      content: (
        <>
          <span className="contact-feed__icon">
            <Icon name={icon} size={15} />
          </span>
          <div className="contact-feed__entry">
            <div className="contact-feed__title">{title}</div>
            <span className="contact-feed__meta">
              {author ? <>{author} · </> : null}
              {when.time}
            </span>
            {typeof body === "string" ? body && <p>{body}</p> : body}
          </div>
        </>
      ),
    });
  }
  for (const note of contact.notes) {
    const { kind, text } = loggedNote(note.body);
    entry(
      note.id,
      kind,
      note.createdAt,
      kind === "call" ? "phone" : kind === "email" ? "mail" : "pencil",
      t(`contacts.quick.${kind}`),
      recordedName(note.authorName, note.authorId === null, t),
      text,
    );
  }
  const said = new Intl.DateTimeFormat(locale, {
    timeZone: zone,
    dateStyle: "long",
    timeStyle: "short",
  });
  for (const request of requests) {
    entry(
      request.id,
      "other",
      new Date(request.at),
      "message",
      t("contacts.website.request"),
      t("contacts.website.author"),
      <SiteRequestBody
        t={t}
        details={request.details}
        booking={request.booking}
        locale={locale}
        when={(time) => said.format(new Date(time))}
      />,
    );
  }
  for (const row of activities?.rows ?? []) {
    if (upcoming(row, now)) continue;
    const at = new Date(row.startsAt);
    const inZone = zones.get(row.timeZone) ?? recordDates(locale, now, row.timeZone);
    zones.set(row.timeZone, inZone);
    const title = [
      row.kind === "task" ? t("contacts.timeline.task") : null,
      activityTitle(row, t),
      row.video ? activityKind(row, t) : null,
      activityEnd(row, t, locale),
    ]
      .filter(Boolean)
      .join(" · ");
    entry(
      row.id,
      row.kind === "call" ? "call" : "other",
      at,
      ACTIVITY_ICON[row.kind],
      title,
      recordedName(row.assigneeName, row.assigneeNotRecorded, t, "assignee"),
      undefined,
      inZone(at),
    );
  }
  if (status) {
    const badges = new Map(
      status.statuses.map((item) => [
        item.id,
        <span key={item.id} className={badgeClass(item.colour)}>
          {statusName(t, item)}
        </span>,
      ]),
    );
    for (const change of status.view.history) {
      entry(
        change.id,
        "other",
        change.changedAt,
        "tag",
        <>
          {t(change.merged ? "contacts.timeline.merged" : "contacts.timeline.status")}
          {badges.get(change.fromStatusId) ?? t("contacts.hidden")}
          <Icon name="arrow-right" size={14} />
          {badges.get(change.toStatusId) ?? t("contacts.hidden")}
        </>,
        recordedName(change.changedByName, change.changedById === null, t),
      );
    }
  }
  for (const file of files?.rows ?? []) {
    entry(
      file.id,
      "other",
      file.addedAt,
      "paperclip",
      <a href="#files">
        {t("contacts.timeline.file")} · {file.displayName}
      </a>,
      null,
    );
  }
  return (
    <Timeline
      locale={locale}
      entries={entries.sort((a, b) => b.at - a.at)}
      emptyNotes={!contact.hidden.includes("notes") && contact.notes.length === 0}
    />
  );
}
