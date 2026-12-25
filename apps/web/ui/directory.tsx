// SPDX-License-Identifier: AGPL-3.0-only
import { CONTACT_CREATED_REF, type ContactRow, type ContactStatus } from "@weft/core";
import type { Translate } from "../i18n/translate";
import { badgeClass, statusName } from "../lib/contact-statuses";
import { CONTACTS_PATH, channelHref, contactInList, NEW_CONTACT_PATH } from "../lib/contacts";
import { type ContactBulk, DirectoryRows } from "./directory-rows";
import { Icon } from "./icon";
import { command } from "./page-commands";

export function AddContact({ t, shortcut = true }: { t: Translate; shortcut?: boolean }) {
  const name = t("contacts.create");
  const key = "N";
  return (
    <a
      className="button button--primary"
      href={NEW_CONTACT_PATH}
      aria-label={name}
      {...(shortcut ? command("add", name, key, CONTACT_CREATED_REF) : {})}
    >
      <Icon name="plus" />
      <span>{name}</span>
      {shortcut ? (
        <span className="keys" aria-hidden="true">
          <kbd className="kbd">{key}</kbd>
        </span>
      ) : null}
    </a>
  );
}

/** Home shows a short list. The directory adds the full set of readable columns. */
export function Directory({
  t,
  rows,
  statuses,
  compact = false,
  bulk,
  settled = "",
  from = CONTACTS_PATH,
  descending = false,
  sort,
  reader,
}: {
  t: Translate;
  rows: readonly ContactRow[];
  statuses: readonly ContactStatus[];
  compact?: boolean;
  /** A bulk change of status. Home and a person who cannot change a status omit it. */
  bulk?: ContactBulk;
  /** Set after a bulk change lands, so the selection closes and focus moves. */
  settled?: string;
  from?: string;
  descending?: boolean;
  sort?: string;
  /** The short list says who is in charge only when it is not this person. */
  reader?: string;
}) {
  const byId = new Map(statuses.map((status) => [status.id, status]));
  const showStatus = rows.some((row) => row.statusId && byId.has(row.statusId));
  return (
    <div
      className={compact ? "directory directory--compact" : "contacts-table"}
      data-status={showStatus}
    >
      <DirectoryRows
        key={rows.map((row) => row.id).join("\n")}
        compact={compact}
        descending={descending}
        sort={sort}
        showStatus={showStatus}
        {...(compact || bulk === undefined ? {} : { bulk })}
        settled={settled}
        labels={{
          list: t("contacts.list"),
          hidden: t("contacts.hidden"),
          none: t("contacts.value.none"),
          name: t("contacts.field.name"),
          status: t("contacts.field.status"),
          reach: t("contacts.table.reach"),
          site: t("contacts.field.site"),
          assignee: t("contacts.field.assignee"),
          email: t("contacts.field.email"),
          phone: t("contacts.field.phone"),
          open: t("contacts.preview.open"),
          close: t("shell.shortcuts.close"),
          previous: t("contacts.preview.previous"),
          next: t("contacts.preview.next"),
          preview: t("contacts.preview"),
          selectAll: t("contacts.bulk.selectAll"),
          clear: t("contacts.bulk.clear"),
          change: t("contacts.bulk.change"),
          one: t("contacts.bulk.one"),
          sort: t(descending ? "contacts.sort.asc" : "contacts.sort.desc"),
        }}
        entries={rows.map((row) => {
          // Keep the database's masks. Send only readable labels and safe
          // destinations, never the source row or an unreadable status ID.
          const status = row.statusId === null ? undefined : byId.get(row.statusId);
          const name = row.name ?? t("contacts.hidden");
          return {
            id: row.id,
            href: contactInList(row.id, from),
            name: row.name,
            selectLabel: t("contacts.bulk.selectOne", { name }),
            company: row.kind === "company",
            kind: t(`contacts.kind.${row.kind}`),
            site: row.siteName,
            assignee: row.assigneeName,
            charge:
              row.assigneeName && row.assigneeId !== reader
                ? t("contacts.inCharge", { name: row.assigneeName })
                : null,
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
