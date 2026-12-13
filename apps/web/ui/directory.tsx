// SPDX-License-Identifier: AGPL-3.0-only
import type { ContactRow, ContactStatus } from "@weft/core";
import type { Translate } from "../i18n/translate";
import { badgeClass, statusName } from "../lib/contact-statuses";
import { contactPath, NEW_CONTACT_PATH } from "../lib/contacts";
import { Avatar } from "./avatar";
import { Icon } from "./icon";
import { command } from "./page-commands";

export function AddContact({ t }: { t: Translate }) {
  return (
    <a
      className="button button--primary"
      href={NEW_CONTACT_PATH}
      {...command("add", t("contacts.add"), "C")}
    >
      <Icon name="plus" />
      {t("contacts.add")}
      <span className="keys" aria-hidden="true">
        <kbd className="kbd">C</kbd>
      </span>
    </a>
  );
}

/** Home shows a short list. The directory adds the full set of readable columns. */
export function Directory({
  t,
  rows,
  statuses,
  compact = false,
}: {
  t: Translate;
  rows: readonly ContactRow[];
  statuses: readonly ContactStatus[];
  compact?: boolean;
}) {
  const byId = new Map(statuses.map((status) => [status.id, status]));
  const showStatus = rows.some((row) => row.statusId && byId.has(row.statusId));
  return (
    <div
      className={compact ? "directory directory--compact" : "directory"}
      data-status={showStatus}
    >
      {!compact ? (
        <div className="directory__columns eyebrow" aria-hidden="true">
          <span>{t("contacts.field.name")}</span>
          {showStatus ? <span>{t("contacts.field.status")}</span> : null}
          <span>{t("contacts.table.reach")}</span>
          <span>{t("contacts.field.site")}</span>
          <span>{t("contacts.field.assignee")}</span>
        </div>
      ) : null}
      <ul className="list" aria-label={t("contacts.list")} data-rows="">
        {rows.map((row) => {
          // A status the person may not read (the warehouse) is not shown.
          const status = row.statusId === null ? undefined : byId.get(row.statusId);
          return (
            <li key={row.id} className="list__item">
              <div className="directory__person">
                <Avatar name={row.name} company={row.kind === "company"} />
                <div>
                  <a className="list__title" href={contactPath(row.id)}>
                    {row.name ?? t("contacts.hidden")}
                  </a>
                  <div className="list__detail">
                    {t(`contacts.kind.${row.kind}`)}
                    {compact && row.siteName ? ` · ${row.siteName}` : null}
                  </div>
                </div>
              </div>
              {showStatus ? (
                <div className="directory__status">
                  {status ? (
                    <span className={badgeClass(status.colour)}>{statusName(t, status)}</span>
                  ) : null}
                </div>
              ) : null}
              {compact ? null : (
                <>
                  <span className="directory__reach">
                    {row.email ?? row.phone ?? t("contacts.value.none")}
                  </span>
                  <span className="directory__site">
                    <span className="visually-hidden">{t("contacts.field.site")} </span>
                    {row.siteName ?? t("contacts.hidden")}
                  </span>
                  <span className="directory__assignee">
                    <span className="visually-hidden">{t("contacts.field.assignee")} </span>
                    {row.assigneeName ?? t("contacts.hidden")}
                  </span>
                </>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
