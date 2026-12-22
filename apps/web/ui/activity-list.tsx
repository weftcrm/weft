// SPDX-License-Identifier: AGPL-3.0-only
import type { Activity } from "@weft/core";
import type { ReactNode } from "react";
import type { Translate } from "../i18n/translate";
import { Icon } from "./icon";

export function ActivityList({
  rows,
  t,
  locale,
  agenda = false,
  sharedZoneId,
  controls,
}: {
  rows: readonly Activity[];
  t: Translate;
  locale: string;
  agenda?: boolean;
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
      data-testid={agenda ? "agenda-entries" : "contact-activities"}
    >
      {rows.map((entry) => (
        <li key={entry.id} data-kind={entry.kind} data-completed={entry.completed || undefined}>
          <time dateTime={entry.startsAt}>
            <strong>{entry.localTime.slice(11, 16)}</strong>
            {!agenda ? <span>{format.format(new Date(`${entry.localTime}:00Z`))}</span> : null}
          </time>
          <span className="timeline__mark">
            <Icon
              name={entry.kind === "task" ? "tickbox" : entry.kind === "call" ? "phone" : "meeting"}
              size={16}
            />
          </span>
          <div className="timeline__body">
            <strong>{entry.title}</strong>
            {entry.cancelled ? (
              <span> · {locale.startsWith("it") ? "Annullato" : "Cancelled"}</span>
            ) : entry.outcome ? (
              <span> · {locale.startsWith("it") ? entry.outcome.it : entry.outcome.en}</span>
            ) : null}
            <div className="timeline__meta">
              {entry.imported ? (
                <span>
                  {t("agenda.imported")} · {entry.originalAuthorName ?? t("contacts.hidden")}
                </span>
              ) : null}
              {agenda ? (
                <a data-row="" href={`/contacts/${entry.contactId}#activities`}>
                  {entry.contactName ?? t("contacts.hidden")}
                </a>
              ) : entry.kind === "task" ? (
                <span data-testid="task-assignee">
                  {entry.assigneeName ?? t("contacts.hidden")}
                </span>
              ) : null}
              <span className="timeline__kind">{t(`activities.kind.${entry.kind}`)}</span>
              {sharedZoneId ? null : <span>{entry.timeZone}</span>}
              {entry.completed ? (
                <span className="badge badge--green">{t("activities.completed")}</span>
              ) : null}
            </div>
            {!entry.cancelled && controls?.(entry)}
          </div>
        </li>
      ))}
    </ul>
  );
}
