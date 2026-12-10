// SPDX-License-Identifier: AGPL-3.0-only
import type { Activity } from "@weft/core";
import type { ReactNode } from "react";
import type { Translate } from "../i18n/translate";

export function ActivityList({
  rows,
  t,
  locale,
  agenda = false,
  controls,
}: {
  rows: readonly Activity[];
  t: Translate;
  locale: string;
  agenda?: boolean;
  controls?: (entry: Activity) => ReactNode;
}) {
  if (rows.length === 0) return <p className="list list--empty">{t("agenda.empty")}</p>;
  // Format the saved wall clock as a civil value. The zone and the original
  // instant travel separately, so a browser or server TZ cannot move the entry.
  const format = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "UTC",
  });
  return (
    <ul className="status__history" data-testid={agenda ? "agenda-entries" : "contact-activities"}>
      {rows.map((entry) => (
        <li key={entry.id}>
          <strong>{entry.title}</strong>
          {" · "}
          {t(`activities.kind.${entry.kind}`)}
          {" · "}
          <time dateTime={entry.startsAt}>
            {format.format(new Date(`${entry.localTime}:00Z`))} ({entry.timeZone})
          </time>
          {entry.completed ? (
            <>
              {" · "}
              <span>{t("activities.completed")}</span>
            </>
          ) : null}
          {agenda ? (
            <>
              {" · "}
              <a href={`/contacts/${entry.contactId}#activities`}>
                {entry.contactName ?? t("contacts.hidden")}
              </a>
            </>
          ) : entry.kind === "task" ? (
            <>
              {" · "}
              <span data-testid="task-assignee">{entry.assigneeName ?? t("contacts.hidden")}</span>
            </>
          ) : null}
          {controls?.(entry)}
        </li>
      ))}
    </ul>
  );
}
