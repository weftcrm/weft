// SPDX-License-Identifier: AGPL-3.0-only
import { ACTIVITY_TITLE_LIMIT, contactRelationCursor, type OverdueTasks } from "@weft/core";
import { ACTIVITY_ERRORS, TaskFields } from "../app/contacts/[id]/activities";
import { changeTaskAction } from "../app/contacts/actions";
import type { Translate } from "../i18n/translate";
import { type Desk, deskShop, LATE_TASKS } from "../lib/desk";
import { errorKey } from "../lib/forms";
import { ActivityList } from "./activity-list";
import { Icon } from "./icon";
import { FormError } from "./input";
import { Submit } from "./submit";

type Query = Record<string, string | string[] | undefined> | undefined;

/**
 * The late tasks of the reader, before everything else of the day, with the change that the
 * person just made and its undo. Nothing is late and nothing changed: nothing on the page.
 */
export function LateTasks({
  late,
  query,
  desk,
  t,
  locale,
  limit,
}: {
  late: OverdueTasks;
  query: Query;
  desk: Desk;
  t: Translate;
  locale: string;
  limit?: number;
}) {
  const reason = errorKey(ACTIVITY_ERRORS, query?.activity);
  const done = query?.done === "task";
  const contact = contactRelationCursor(query?.task);
  const undo = contactRelationCursor(query?.taskUndo);
  if (!late.rows.length && !done && !reason) return null;
  const rows = late.rows.slice(0, limit);
  const editable = new Map(late.rows.map((row) => [row.id, row.editable]));
  return (
    <section className="late" id={LATE_TASKS} tabIndex={-1} aria-labelledby="late-heading">
      <h2 className="room__heading" id="late-heading">
        <Icon name="alert" size={19} />
        {t("agenda.late")}
      </h2>
      {done ? (
        <p className="form__notice" role="status">
          {t("activities.taskSaved")}
        </p>
      ) : null}
      <FormError
        text={reason ? t(`activities.error.${reason}`, { max: ACTIVITY_TITLE_LIMIT }) : undefined}
      />
      {done && contact && undo ? (
        <form className="form form--inline" action={changeTaskAction}>
          <TaskFields contact={contact} operation="undo" revision={undo} />
          <input type="hidden" name="desk" value={desk} />
          <Submit label={t("activities.undoTask")} undo />
        </form>
      ) : null}
      {rows.length ? (
        <ActivityList
          rows={rows}
          t={t}
          locale={locale}
          late
          shop={deskShop(desk) !== null}
          controls={(entry) =>
            editable.get(entry.id) && entry.revision !== undefined ? (
              <form action={changeTaskAction}>
                <TaskFields
                  contact={entry.contactId}
                  task={entry.id}
                  revision={entry.revision}
                  operation="complete"
                />
                <input type="hidden" name="desk" value={desk} />
                <button
                  type="submit"
                  className="button"
                  aria-label={`${t("activities.completeTask")} · ${entry.title}`}
                >
                  <Icon name="check" size={15} />
                  {t("activities.completeTask")}
                </button>
              </form>
            ) : null
          }
        />
      ) : (
        <p>{t("agenda.late.none")}</p>
      )}
      {rows.length < late.rows.length ? (
        <a className="day-more" href="/agenda">
          {t("agenda.late.all")}
          <Icon name="arrow-right" size={15} />
        </a>
      ) : late.more ? (
        <p className="field__hint">{t("agenda.late.more", { count: late.rows.length })}</p>
      ) : null}
    </section>
  );
}
