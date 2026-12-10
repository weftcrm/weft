// SPDX-License-Identifier: AGPL-3.0-only
import { ACTIVITY_TITLE_LIMIT, type ContactActivities } from "@weft/core";
import type { Translate } from "../../../i18n/translate";
import { errorKey } from "../../../lib/forms";
import { ActivityList } from "../../../ui/activity-list";
import { FormError, Input, Select } from "../../../ui/input";
import { addActivityAction } from "../actions";

const ERRORS = [
  "choice",
  "title",
  "time",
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
  done,
  error,
  peoplePrefix,
}: {
  t: Translate;
  locale: string;
  contact: string;
  view: ContactActivities;
  done: unknown;
  error: unknown;
  peoplePrefix: string;
}) {
  const reason = errorKey(ERRORS, error);
  const base = `/contacts/${contact}`;
  return (
    <section className="room__section" id="activities" aria-labelledby="contact-activities">
      <h2 className="room__heading" id="contact-activities">
        {t("agenda.list")}
      </h2>
      {done === "activity" ? (
        <p className="form__notice" role="status">
          {t("activities.saved")}
        </p>
      ) : null}
      <FormError
        text={
          reason === undefined
            ? undefined
            : t(`activities.error.${reason}`, {
                max: ACTIVITY_TITLE_LIMIT,
              })
        }
      />
      <ActivityList rows={view.rows} t={t} locale={locale} />
      {view.next === null ? null : (
        <a href={`${base}?activityAfter=${view.next}#activities`}>{t("activities.more")}</a>
      )}
      {view.canAdd ? (
        <>
          <form
            className="form form--inline"
            action={addActivityAction}
            aria-label={t("activities.schedule")}
          >
            <input type="hidden" name="contact" value={contact} />
            <Select
              name="kind"
              label={t("activities.kind")}
              options={[
                { value: "call", label: t("activities.kind.call") },
                { value: "meeting", label: t("activities.kind.meeting") },
              ]}
            />
            <ActivityFields t={t} zone={view.timeZone} />
            <button type="submit" className="button">
              {t("activities.schedule")}
            </button>
          </form>
          <details open={peoplePrefix !== "" || undefined}>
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
            <form
              className="form form--inline"
              action={addActivityAction}
              aria-label={t("activities.task")}
            >
              <input type="hidden" name="contact" value={contact} />
              <input type="hidden" name="kind" value="task" />
              <Select
                name="assignee"
                label={t("activities.assignee")}
                options={view.assignees.map((person) => ({
                  value: person.id,
                  label: person.name ?? t("contacts.hidden"),
                }))}
              />
              <ActivityFields t={t} zone={view.timeZone} task />
              <button type="submit" className="button">
                {t("activities.task")}
              </button>
            </form>
          </details>
        </>
      ) : null}
    </section>
  );
}

function ActivityFields({
  t,
  zone,
  task = false,
}: {
  t: Translate;
  zone: string | null;
  task?: boolean;
}) {
  return (
    <>
      <Input
        name="title"
        label={t("activities.title")}
        autoComplete="off"
        maxLength={ACTIVITY_TITLE_LIMIT}
      />
      <Input
        name="localTime"
        label={t(task ? "activities.due" : "activities.when")}
        hint={zone ?? undefined}
        type="datetime-local"
        autoComplete="off"
        min="1900-01-01T00:00"
        max="9998-12-31T23:59"
      />
    </>
  );
}
