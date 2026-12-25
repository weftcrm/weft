// SPDX-License-Identifier: AGPL-3.0-only
import {
  ACTIVITY_TITLE_LIMIT,
  type Activity,
  type ContactActivities,
  type ReminderState,
} from "@weft/core";
import type { Translate } from "../../../i18n/translate";
import { errorKey } from "../../../lib/forms";
import { zoneName } from "../../../lib/zone";
import { ActivityList } from "../../../ui/activity-list";
import { Appointment, Appointments, colleagueOptions } from "../../../ui/appointment";
import { FormError, Input, Select } from "../../../ui/input";
import { KeptDetails, KeptForm, KeptInput, KeptSelect } from "../../../ui/kept-forms";
import { command } from "../../../ui/page-commands";
import { Submit } from "../../../ui/submit";
import { addActivityAction, changeTaskAction } from "../actions";

export const ACTIVITY_ERRORS = [
  "choice",
  "title",
  "time",
  "assignee",
  "denied",
  "failed",
  "unavailable",
  "disk_full",
  "disk_stale",
] as const;

export function Activities({
  t,
  locale,
  contact,
  view,
  reminders = {},
  done,
  error,
  peoplePrefix,
  undo,
  callback,
  query,
  now,
}: {
  t: Translate;
  locale: string;
  contact: string;
  view: ContactActivities;
  reminders?: Readonly<Record<string, ReminderState>>;
  done: unknown;
  error: unknown;
  peoplePrefix: string;
  callback?: boolean;
  undo: string | null;
  query: Record<string, string | string[] | undefined>;
  now: Date;
}) {
  const reason = errorKey(ACTIVITY_ERRORS, error);
  const texts = Object.fromEntries(
    ACTIVITY_ERRORS.map((key) => [
      key,
      t(`activities.error.${key}`, { max: ACTIVITY_TITLE_LIMIT }),
    ]),
  );
  const base = `/contacts/${contact}`;
  return (
    <section
      className="room__section"
      id="activities"
      tabIndex={-1}
      aria-labelledby="contact-activities"
    >
      <h2 className="room__heading" id="contact-activities">
        {t("agenda.list")}
      </h2>
      {done === "activity" || done === "task" ? (
        <p className="form__notice" role="status">
          {t(done === "activity" ? "activities.saved" : "activities.taskSaved")}
        </p>
      ) : null}
      <FormError text={reason && texts[reason]} />
      {done === "task" && view.canAdd && undo !== null ? (
        <form className="form form--inline" action={changeTaskAction}>
          <TaskFields contact={contact} operation="undo" revision={undo} />
          <Submit label={t("activities.undoTask")} undo />
        </form>
      ) : null}
      <Appointments states={view.appointments} query={query} t={t} locale={locale}>
        <ActivityList
          rows={view.rows}
          t={t}
          locale={locale}
          controls={(entry) => (
            <>
              {reminders[entry.id] && !entry.cancelled ? (
                <Reminder state={reminders[entry.id]!} t={t} locale={locale} />
              ) : null}
              <Appointment
                entry={entry}
                state={view.appointments?.[entry.id]}
                outcomes={view.outcomes}
                now={now}
                t={t}
                locale={locale}
              />
              {entry.revision !== undefined && view.editableTasks.includes(entry.id) ? (
                <TaskEditor
                  entry={entry}
                  revision={entry.revision}
                  t={t}
                  locale={locale}
                  assignees={view.assignees}
                />
              ) : null}
            </>
          )}
        />
      </Appointments>
      {view.next === null ? null : (
        <a href={`${base}?activityAfter=${view.next}#activities`}>{t("activities.more")}</a>
      )}
      {view.canAdd ? (
        <>
          <KeptDetails id="register-call" action={addActivityAction} open={callback}>
            <summary>{t("activities.schedule")}</summary>
            <KeptForm
              texts={texts}
              className="form schedule"
              aria-label={t("activities.schedule")}
              data-quick-submit=""
            >
              <input type="hidden" name="contact" value={contact} />
              <KeptSelect
                name="kind"
                label={t("activities.kind")}
                options={[
                  { value: "call", label: t("activities.kind.call") },
                  { value: "meeting", label: t("activities.kind.meeting") },
                ]}
              />
              {view.options?.some((o) => o.active) ? (
                <KeptSelect
                  name="outcome"
                  required={false}
                  label={t("agenda.outcome")}
                  options={[
                    { value: "", label: "—" },
                    ...view.options.flatMap((o) =>
                      o.code && o.active
                        ? [
                            {
                              value: o.code,
                              label: (locale.startsWith("it") ? o.it : o.en) ?? o.code,
                            },
                          ]
                        : [],
                    ),
                  ]}
                />
              ) : null}
              <ActivityFields t={t} locale={locale} zone={view.timeZone} />
              {view.colleagues ? (
                <KeptSelect
                  name="assignee"
                  label={t("activities.follower")}
                  hint={view.colleagues.left ? t("activities.follower.left") : undefined}
                  options={colleagueOptions(view.colleagues.people, t)}
                />
              ) : null}
              <Submit label={t("activities.schedule")} />
            </KeptForm>
          </KeptDetails>
          <KeptDetails action={addActivityAction} open={peoplePrefix !== ""}>
            <summary>{t("activities.task")}</summary>
            <form className="form form--inline" method="get" action={`${base}#activities`}>
              <Input
                name="assigneePrefix"
                label={t("activities.assigneeSearch")}
                type="search"
                autoComplete="off"
                defaultValue={peoplePrefix}
                required={false}
              />
              <button type="submit" className="button">
                {t("activities.search")}
              </button>
            </form>
            <KeptForm
              texts={texts}
              className="form schedule"
              aria-label={t("activities.task")}
              data-quick-submit=""
              {...command("task", t("activities.task"))}
            >
              <input type="hidden" name="contact" value={contact} />
              <input type="hidden" name="kind" value="task" />
              <KeptSelect
                name="assignee"
                label={t("activities.assignee")}
                options={view.assignees.map((person) => ({
                  value: person.id,
                  label: person.name ?? t("contacts.hidden"),
                }))}
              />
              {view.options?.some((o) => o.active) ? (
                <KeptSelect
                  name="outcome"
                  required={false}
                  label={t("agenda.outcome")}
                  options={[
                    { value: "", label: "—" },
                    ...view.options.flatMap((o) =>
                      o.code && o.active
                        ? [
                            {
                              value: o.code,
                              label: (locale.startsWith("it") ? o.it : o.en) ?? o.code,
                            },
                          ]
                        : [],
                    ),
                  ]}
                />
              ) : null}
              <ActivityFields t={t} locale={locale} zone={view.timeZone} task />
              <Submit label={t("activities.task")} />
            </KeptForm>
          </KeptDetails>
        </>
      ) : null}
    </section>
  );
}

function ActivityFields({
  t,
  locale,
  zone,
  task = false,
  entry,
}: {
  t: Translate;
  locale: string;
  zone: string | null;
  task?: boolean;
  entry?: Activity;
}) {
  return (
    <>
      <KeptInput
        name="title"
        label={t("activities.title")}
        autoComplete="off"
        maxLength={ACTIVITY_TITLE_LIMIT}
        {...(entry === undefined ? {} : { defaultValue: entry.title })}
      />
      <KeptInput
        name="localTime"
        label={t(task ? "activities.due" : "activities.when")}
        hint={zone ? zoneName(zone, locale) : undefined}
        type="datetime-local"
        autoComplete="off"
        {...(entry === undefined ? {} : { defaultValue: entry.localTime })}
      />
    </>
  );
}

const REMINDER_REASONS = [
  "too_late",
  "no_line",
  "choose_line",
  "number_missing",
  "number_invalid",
  "number_several",
  "number_shared",
  "number_review",
  "opposed",
  "refused",
  "limit",
  "uncertain",
  "blocked",
  "access",
  "stopped",
  "passed",
  "completed",
  "cancelled",
  "restored",
  "error",
] as const;

/** Plain words for a reminder state and its reason. */
export function reminderText(state: ReminderState, t: Translate) {
  const reason = REMINDER_REASONS.find((r) => r === state.reason);
  return (
    t(`reminder.state.${state.state}`) +
    (state.reason ? ` · ${t(`reminder.reason.${reason ?? "stopped"}`)}` : "")
  );
}

/** The WhatsApp reminder of one appointment: planned, sent, uncertain or not sent, and why. */
export function Reminder({
  state,
  t,
  locale,
}: {
  state: ReminderState;
  t: Translate;
  locale: string;
}) {
  const at =
    state.at && state.state === "planned"
      ? new Intl.DateTimeFormat(locale, {
          dateStyle: "short",
          timeStyle: "short",
          // The site's wall time, as the message says it.
          ...(state.zone ? { timeZone: state.zone } : {}),
        }).format(new Date(state.at))
      : null;
  return (
    <p data-testid="reminder-state">
      {reminderText(state, t)}
      {at ? ` · ${at}` : ""}
    </p>
  );
}

export function TaskFields({
  contact,
  operation,
  revision,
  task,
}: {
  contact: string;
  operation: "complete" | "edit" | "reassign" | "delete" | "undo";
  revision: string;
  task?: string;
}) {
  return (
    <>
      <input type="hidden" name="contact" value={contact} />
      <input type="hidden" name="operation" value={operation} />
      <input type="hidden" name="revision" value={revision} />
      {task === undefined ? null : <input type="hidden" name="task" value={task} />}
    </>
  );
}

function TaskEditor({
  entry,
  revision,
  t,
  locale,
  assignees,
}: {
  entry: Activity;
  revision: string;
  t: Translate;
  locale: string;
  assignees: ContactActivities["assignees"];
}) {
  const fields = { contact: entry.contactId, task: entry.id, revision };
  return (
    <details>
      <summary>{t("activities.manageTask")}</summary>
      {entry.completed ? null : (
        <form className="form form--inline" action={changeTaskAction}>
          <TaskFields {...fields} operation="complete" />
          <button type="submit" className="button">
            {t("activities.completeTask")}
          </button>
        </form>
      )}
      <form
        className="form form--inline"
        action={changeTaskAction}
        aria-label={t("activities.editTask")}
      >
        <TaskFields {...fields} operation="edit" />
        <ActivityFields t={t} locale={locale} zone={entry.timeZone} task entry={entry} />
        <button type="submit" className="button">
          {t("activities.editTask")}
        </button>
      </form>
      <form
        className="form form--inline"
        action={changeTaskAction}
        aria-label={t("activities.reassignTask")}
      >
        <TaskFields {...fields} operation="reassign" />
        <Select
          name="assignee"
          label={t("activities.assignee")}
          options={[
            { value: "", label: t("activities.chooseAssignee") },
            ...assignees.map(({ id, name }) => ({
              value: id,
              label: name ?? t("contacts.hidden"),
            })),
          ]}
        />
        <button type="submit" className="button">
          {t("activities.reassignTask")}
        </button>
      </form>
      <form className="form form--inline" action={changeTaskAction}>
        <TaskFields {...fields} operation="delete" />
        <button type="submit" className="button">
          {t("activities.deleteTask")}
        </button>
      </form>
    </details>
  );
}
