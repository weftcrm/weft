// SPDX-License-Identifier: AGPL-3.0-only
import { CONTACT_CREATED_REF, type ContactRow, type ContactStatus } from "@weft/core";
import type { Translate } from "../i18n/translate";
import { badgeClass, statusName } from "../lib/contact-statuses";
import { channelHref, contactPath, NEW_CONTACT_PATH } from "../lib/contacts";
import { DirectoryRows } from "./directory-rows";
import { Icon } from "./icon";
import { command } from "./page-commands";

export function AddContact({ t }: { t: Translate }) {
  return (
    <a
      className="button button--primary"
      href={NEW_CONTACT_PATH}
      {...command("add", t("contacts.add"), "C", CONTACT_CREATED_REF)}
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
      <DirectoryRows
        compact={compact}
        showStatus={showStatus}
        labels={{
          list: t("contacts.list"),
          hidden: t("contacts.hidden"),
          none: t("contacts.value.none"),
          site: t("contacts.field.site"),
          assignee: t("contacts.field.assignee"),
          email: t("contacts.field.email"),
          phone: t("contacts.field.phone"),
          open: t("contacts.preview.open"),
          close: t("shell.shortcuts.close"),
          previous: t("contacts.preview.previous"),
          next: t("contacts.preview.next"),
          preview: t("contacts.preview"),
        }}
        entries={rows.map((row) => {
          // Keep the database's masks. Send only readable labels and safe
          // destinations, never the source row or an unreadable status ID.
          const status = row.statusId === null ? undefined : byId.get(row.statusId);
          return {
            href: contactPath(row.id),
            name: row.name,
            company: row.kind === "company",
            kind: t(`contacts.kind.${row.kind}`),
            site: row.siteName,
            assignee: row.assigneeName,
            email: row.email
              ? { value: row.email, href: channelHref({ kind: "email", value: row.email }) }
              : null,
            phone: row.phone
              ? { value: row.phone, href: channelHref({ kind: "phone", value: row.phone }) }
              : null,
            emailHidden: row.hidden.includes("email"),
            phoneHidden: row.hidden.includes("phone"),
            status: status
              ? { label: statusName(t, status), style: badgeClass(status.colour) }
              : null,
          };
        })}
      />
    </div>
  );
}
