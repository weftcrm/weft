// SPDX-License-Identifier: AGPL-3.0-only
import { type Activity, agendaDay } from "@weft/core";
import { useId } from "react";
import type { Translate } from "../i18n/translate";
import { ActivityList } from "./activity-list";
import { Icon } from "./icon";
import { MonthGrid } from "./month-grid";

/** A civil day in the agenda is independent of the browser and server zones. */
function longDay(locale: string) {
  return new Intl.DateTimeFormat(locale, {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
}

export function dayTitle(day: string, locale: string) {
  return longDay(locale).format(new Date(day));
}

/** A native date control. The browser shows each change. The value stays ISO. */
export function DayField({ day, locale, label }: { day: string; locale: string; label: string }) {
  const id = useId();
  return (
    <div className="field agenda__day">
      <label className="field__label" htmlFor={id}>
        {label}
      </label>
      <input
        id={id}
        name="day"
        type="date"
        className="field__input"
        lang={locale}
        autoComplete="off"
        defaultValue={day}
        min="1900-01-01"
        max="9998-12-31"
        required
      />
    </div>
  );
}

export function weekOf(day: string) {
  const start = new Date(day);
  start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7));
  return Array.from({ length: 7 }, (_, i) => {
    const date = new Date(start);
    date.setUTCDate(start.getUTCDate() + i);
    return { date, value: agendaDay(date.toISOString().slice(0, 10)) };
  });
}

export function Week({ day, locale, t }: { day: string; locale: string; t: Translate }) {
  const weekday = new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" });
  const label = longDay(locale);
  return (
    <nav className="week" aria-label={t("agenda.week")}>
      {weekOf(day).map(({ date, value }) =>
        value ? (
          <a
            key={value}
            href={`/agenda?day=${value}`}
            aria-label={label.format(date)}
            aria-current={day === value ? "date" : undefined}
          >
            <span>{weekday.format(date)}</span>
            <strong>{date.getUTCDate()}</strong>
          </a>
        ) : (
          <span key={date.toISOString()} />
        ),
      )}
    </nav>
  );
}

/** Clamp the day before changing months so 31 January lands in February. */
export function adjacentMonth(day: string, offset: -1 | 1) {
  const date = new Date(day);
  const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + offset + 1, 0));
  last.setUTCDate(Math.min(date.getUTCDate(), last.getUTCDate()));
  return agendaDay(last.toISOString().slice(0, 10));
}

export function Month({ day, locale, t }: { day: string; locale: string; t: Translate }) {
  const current = new Date(day);
  const first = new Date(day);
  first.setUTCDate(1);
  const size = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  const month = new Intl.DateTimeFormat(locale, {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(first);
  const weekday = new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" });
  const label = longDay(locale);
  const days = Array.from({ length: size }, (_, i) => {
    const date = new Date(first);
    date.setUTCDate(i + 1);
    const iso = date.toISOString().slice(0, 10);
    return { iso, label: label.format(date) };
  });
  const previous = adjacentMonth(day, -1);
  const next = adjacentMonth(day, 1);
  return (
    <nav className="calendar" aria-label={t("agenda.month")}>
      <div className="desk__heading">
        <h2 className="room__heading">{month}</h2>
        <div className="pager">
          {previous ? (
            <a
              className="button"
              href={`/agenda?day=${previous}`}
              aria-label={t("agenda.previousMonth")}
            >
              <Icon name="chevron-left" />
            </a>
          ) : null}
          {next ? (
            <a className="button" href={`/agenda?day=${next}`} aria-label={t("agenda.nextMonth")}>
              <Icon name="chevron-right" />
            </a>
          ) : null}
        </div>
      </div>
      <MonthGrid
        month={month}
        weekdays={weekOf(day).map(({ date }) => weekday.format(date))}
        offset={(first.getUTCDay() + 6) % 7}
        selected={current.getUTCDate() - 1}
        days={days}
      />
    </nav>
  );
}

/** Only combine identical zones. A list can mix several local clocks. */
export function DayPlan({
  rows,
  t,
  locale,
  limit,
}: {
  rows: readonly Activity[];
  t: Translate;
  locale: string;
  limit?: number;
}) {
  const zone = rows[0]?.timeZone;
  const shared = zone !== undefined && rows.every((row) => row.timeZone === zone);
  const zoneId = useId();
  return (
    <>
      <div className="day-overview">
        <DayScale rows={rows} />
        {shared ? (
          <span className="day-zone" id={zoneId} aria-hidden="true">
            <Icon name="clock" size={14} />
            {zone}
          </span>
        ) : null}
      </div>
      <ActivityList
        rows={rows.slice(0, limit)}
        t={t}
        locale={locale}
        agenda
        sharedZoneId={shared ? zoneId : undefined}
      />
    </>
  );
}

/** An overview of the times in the list. Repeated in full by the accessible timeline. */
export function DayScale({ rows }: { rows: readonly Activity[] }) {
  return (
    <div className="day-scale" aria-hidden="true">
      {Array.from({ length: 24 }, (_, i) => String(i).padStart(2, "0")).map((hour) => (
        <span key={hour}>{Number(hour) % 6 === 0 ? `${hour}:00` : null}</span>
      ))}
      {rows.map((entry) => {
        const minute =
          Number(entry.localTime.slice(11, 13)) * 60 + Number(entry.localTime.slice(14, 16));
        return (
          <i key={entry.id} data-kind={entry.kind} style={{ left: `${(minute / 1440) * 100}%` }} />
        );
      })}
    </div>
  );
}
