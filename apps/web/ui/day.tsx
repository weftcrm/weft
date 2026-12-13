// SPDX-License-Identifier: AGPL-3.0-only
import { type Activity, agendaDay } from "@weft/core";
import { useId } from "react";
import type { Translate } from "../i18n/translate";

/** A civil day in the agenda is independent of the browser and server zones. */
export function dayTitle(day: string, locale: string) {
  return new Intl.DateTimeFormat(locale, {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(day));
}

/** The selected day as the page writes it, beside the date control. */
export function dayField(day: string, locale: string) {
  return new Intl.DateTimeFormat(locale, {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(day));
}

/** A date control whose visible day follows the page locale. The value stays ISO. */
export function DayField({ day, locale, label }: { day: string; locale: string; label: string }) {
  const id = useId();
  const written = dayField(day, locale);
  return (
    <div className="field agenda__day">
      <label className="field__label" htmlFor={id}>
        {label}
      </label>
      <div className="agenda__day-control">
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
          aria-label={`${label}, ${written}`}
        />
        <span className="agenda__day-face" aria-hidden="true">
          {written}
        </span>
      </div>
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
  return (
    <nav className="week" aria-label={t("agenda.week")}>
      {weekOf(day).map(({ date, value }) =>
        value ? (
          <a
            key={value}
            href={`/agenda?day=${value}`}
            aria-label={dayTitle(value, locale)}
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
        return <i key={entry.id} style={{ left: `${(minute / 1440) * 100}%` }} />;
      })}
    </div>
  );
}
