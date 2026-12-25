// SPDX-License-Identifier: AGPL-3.0-only
// What a person does with a call or an appointment: an outcome in one tap once it has started,
// a new time or a cancellation behind "Manage", and the undo of the last change.
import {
  type Activity,
  type ActivityOutcome,
  type AppointmentState,
  agendaDay,
  type Colleague,
  contactRelationCursor,
} from "@weft/core";
import type { ReactNode } from "react";
import type { Translate } from "../i18n/translate";
import { agendaPath, type Desk, deskShop } from "../lib/desk";
import { zoneName } from "../lib/zone";
import { activityTitle } from "./activity-list";
import {
  AppointmentColleague,
  AppointmentForm,
  AppointmentForms,
  AppointmentPanel,
  AppointmentTime,
  RowRefusal,
} from "./appointment-forms";
import { dayTitle } from "./day";
import { Submit } from "./submit";

/** The outcomes that stand in the row. The others wait behind "Manage". */
const ROW_OUTCOMES = 3;

function Fields({
  contact,
  operation,
  revision,
  appointment,
  outcome,
  desk,
  row,
}: {
  contact: string;
  operation: "move" | "cancel" | "close" | "undo" | "video" | "shop";
  revision: string;
  appointment?: string;
  outcome?: string;
  desk?: Desk | undefined;
  /** Where a refusal stands. */
  row?: string;
}) {
  const values = { contact, operation, revision, appointment, outcome, desk, row };
  return Object.entries(values).map(([name, value]) =>
    value === undefined ? null : <input key={name} type="hidden" name={name} value={value} />,
  );
}

export function Appointment({
  entry,
  state,
  outcomes = [],
  now,
  desk,
  t,
  locale,
}: {
  entry: Activity;
  /** Absent when the reader cannot change this one: nothing on the page. */
  state: AppointmentState | undefined;
  outcomes?: readonly ActivityOutcome[] | null | undefined;
  now: Date;
  desk?: Desk;
  t: Translate;
  locale: string;
}) {
  if (!state || entry.kind === "task") return null;
  const closed = entry.cancelled === true || entry.outcome !== undefined;
  const told = state.reminded ? (
    <p className="appointment__note" role="note">
      {t("appointment.reminded")}
    </p>
  ) : null;
  const kept = state.kept ? (
    <p className="appointment__note" role="note">
      {t("appointment.google.kept")}
    </p>
  ) : null;
  if (closed || entry.revision === undefined)
    return (
      <div className="appointment">
        <RowRefusal row={entry.id} typed={t("appointment.typed")} locale={locale} />
        {told}
        {closed && state.google ? (
          <p className="appointment__note">{t("appointment.google.stays")}</p>
        ) : null}
        {state.undo ? (
          <AppointmentForm>
            <Fields
              contact={entry.contactId}
              operation="undo"
              revision={state.undo}
              desk={desk}
              row={entry.id}
            />
            <Submit label={t("appointment.undo")} undo />
          </AppointmentForm>
        ) : null}
      </div>
    );
  const fields = {
    contact: entry.contactId,
    appointment: entry.id,
    revision: entry.revision,
    desk,
    row: entry.id,
  };
  const all = outcomes ?? [];
  const inRow = Date.parse(entry.startsAt) <= now.valueOf() ? all.slice(0, ROW_OUTCOMES) : [];
  const buttons = (list: readonly ActivityOutcome[]) =>
    list.map((outcome) => {
      const label = locale.startsWith("it") ? outcome.it : outcome.en;
      return (
        <AppointmentForm key={outcome.code}>
          <Fields {...fields} operation="close" outcome={outcome.code} />
          <button
            type="submit"
            className="button"
            aria-label={t("appointment.close", { outcome: label, title: activityTitle(entry, t) })}
          >
            {label}
          </button>
        </AppointmentForm>
      );
    });
  const others = all.slice(inRow.length);
  return (
    <div className="appointment">
      <RowRefusal
        row={entry.id}
        now={t("appointment.now", {
          time: new Intl.DateTimeFormat(locale, {
            dateStyle: "medium",
            timeStyle: "short",
            timeZone: "UTC",
          }).format(new Date(`${entry.localTime}:00Z`)),
        })}
        locale={locale}
      />
      {told}
      {kept}
      <div className="appointment__row">
        {buttons(inRow)}
        <AppointmentPanel row={entry.id}>
          <summary
            className="button"
            aria-label={`${t("appointment.manage")} · ${activityTitle(entry, t)}`}
          >
            {t("appointment.manage")}
          </summary>
          <div className="appointment__panel">
            <AppointmentForm className="form form--inline" aria-label={t("appointment.move")}>
              <Fields {...fields} operation="move" />
              <AppointmentTime
                row={entry.id}
                value={entry.localTime}
                label={t("activities.when")}
                hint={zoneName(entry.timeZone, locale)}
              />
              {state.people ? (
                <AppointmentColleague
                  row={entry.id}
                  label={t("activities.follower")}
                  hint={state.left ? t("activities.follower.left") : undefined}
                  defaultValue={state.follower ?? ""}
                  options={[
                    // Somebody who cannot be chosen any more still follows it until a person changes it.
                    ...(state.follower
                      ? []
                      : [{ value: "", label: entry.assigneeName ?? t("contacts.hidden") }]),
                    ...colleagueOptions(state.people, t),
                  ]}
                />
              ) : null}
              <button type="submit" className="button">
                {t("appointment.move")}
              </button>
            </AppointmentForm>
            {others.length ? (
              <fieldset>
                <legend>{t("agenda.outcome")}</legend>
                <div className="appointment__row">{buttons(others)}</div>
              </fieldset>
            ) : all.length ? null : (
              <p className="field__hint">{t("appointment.noOutcomes")}</p>
            )}
            {state.google ? (
              <p className="field__hint">
                {t("appointment.google")}
                {(state.people?.length ?? 0) > 1 ? ` ${t("appointment.google.pass")}` : null}
              </p>
            ) : null}
            {entry.video === undefined ? null : (
              <AppointmentForm>
                <Fields {...fields} operation={entry.video ? "shop" : "video"} />
                <button type="submit" className="button">
                  {t(entry.video ? "appointment.shop" : "appointment.video")}
                </button>
              </AppointmentForm>
            )}
            <AppointmentForm>
              <Fields {...fields} operation="cancel" />
              <button type="submit" className="button">
                {t(entry.kind === "call" ? "appointment.cancel.call" : "appointment.cancel")}
              </button>
            </AppointmentForm>
          </div>
        </AppointmentPanel>
      </div>
    </div>
  );
}

export function colleagueOptions(people: readonly Colleague[], t: Translate) {
  return people.map(({ id, name }) => ({ value: id, label: name ?? t("contacts.hidden") }));
}

const DONE = ["move", "cancel", "close", "undo", "video", "shop"] as const;
const ERRORS = [
  "choice",
  "time",
  "outcome",
  "stale",
  "assignee",
  "denied",
  "failed",
  "unavailable",
  "disk_full",
  "disk_stale",
] as const;

/** The rows that a person can change, with the answer to the last change above them. */
export function Appointments({
  states,
  children,
  ...notice
}: {
  states: Readonly<Record<string, AppointmentState>> | null | undefined;
  children: ReactNode;
} & Parameters<typeof AppointmentNotice>[0]) {
  const { query, t, locale } = notice;
  return (
    <AppointmentForms
      // A saved change ends the refusal that came before it.
      key={contactRelationCursor(query?.appointmentUndo) ?? ""}
      rows={Object.keys(states ?? {})}
      texts={Object.fromEntries(ERRORS.map((key) => [key, t(`appointment.error.${key}`)]))}
      notice={<AppointmentNotice {...notice} />}
      gone={t("appointment.gone")}
      typed={t("appointment.typed")}
      open={t("appointment.open")}
      locale={locale}
    >
      {children}
    </AppointmentForms>
  );
}

/** What the last change did, with its undo. It stands above the list that the change left. */
export function AppointmentNotice({
  query,
  desk,
  t,
  locale,
}: {
  query: Record<string, string | string[] | undefined> | undefined;
  desk?: Desk;
  t: Translate;
  locale: string;
}) {
  const done = query?.done === "appointment" && DONE.find((key) => key === query.change);
  if (!done) return null;
  const contact = contactRelationCursor(query.of);
  const undo = contactRelationCursor(query.appointmentUndo);
  const day = desk && done === "move" ? agendaDay(query.to) : null;
  return (
    <div className="appointment">
      <p className="form__notice" role="status">
        {t(`appointment.done.${done}`)}
        {day ? (
          <>
            {" "}
            <a href={agendaPath(day, deskShop(desk))}>{dayTitle(day, locale)}</a>
          </>
        ) : null}
      </p>
      {query.reminded === "1" ? (
        <p className="appointment__note" role="note">
          {t("appointment.reminded")}
        </p>
      ) : null}
      {query.kept === "1" ? (
        <p className="appointment__note" role="note">
          {t("appointment.google.kept")}
        </p>
      ) : null}
      {contact && undo ? (
        <AppointmentForm>
          <Fields contact={contact} operation="undo" revision={undo} desk={desk} />
          <Submit label={t("appointment.undo")} undo />
        </AppointmentForm>
      ) : null}
    </div>
  );
}
