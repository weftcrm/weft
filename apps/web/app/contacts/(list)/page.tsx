// SPDX-License-Identifier: AGPL-3.0-only
// The contacts section (slices S14, S15): for the person of a full session, the
// contacts their roles let them see, sorted by name, a page at a time, each
// with its status, with filters by a text, the kind, the source, the site, the
// status (a status takes in its sub-statuses), and those assigned to them; and
// the way to add one, when their roles allow it at some site. Each
// page links the next one, which goes on after its last contact, while there
// is more.
//
// The list comes from the database as that person may see it (read.ts): a
// contact no bundle of theirs reaches is not there, a field no matching bundle
// names shows as not visible, and the filters match only what the person
// sees. Without a full session the room stays empty.
import { CONTACT_KINDS, CONTACT_LIMITS, CONTACT_SOURCES, type ContactDirectory } from "@weft/core";
import type { Metadata } from "next";
import { requestLocale, requestTranslator } from "../../../i18n/request";
import { type Translate, translator } from "../../../i18n/translate";
import { statusName, statusOptions } from "../../../lib/contact-statuses";
import {
  bulkActionsFor,
  CONTACT_VIEWS,
  CONTACTS_PATH,
  type FilterValues,
  filtered,
  listPath,
  readContactFilters,
  viewPath,
} from "../../../lib/contacts";
import { Blocks } from "../../../ui/blocks";
import { AddContact, Directory } from "../../../ui/directory";
import { NoticeFocus } from "../../../ui/directory-rows";
import { Icon } from "../../../ui/icon";
import { Input, Select } from "../../../ui/input";
import { command } from "../../../ui/page-commands";
import { Room } from "../../../ui/room";
import { bulkStatusAction, giveGroupAction } from "../actions";
import { contactCustomSettingsFor } from "../custom/read";
import { ContactIndexSearchForm } from "../custom/search-form";
import { FilterToggle } from "../filter-toggle";
import { type ContactList, readContactHolderFor, readListFor, viewer } from "../read";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const t = await requestTranslator();
  return { title: `${t("contacts.title")} · Weft` };
}

type Query = Record<string, string | string[] | undefined>;

function Filters({
  t,
  values,
  sites,
  statuses,
  person,
  sortable,
}: {
  t: Translate;
  values: FilterValues;
  sites: ContactList["sites"];
  statuses: ContactList["statuses"];
  /** The name of the colleague of the filter, or null when it is not visible. */
  person: string | null;
  sortable: boolean;
}) {
  const status = statuses.find((item) => item.id === values.status);
  const site = sites.find((item) => item.id === values.site);
  const chips: [string, Partial<FilterValues>][] = [];
  if (values.status)
    chips.push([
      `${t("contacts.field.status")}: ${status ? statusName(t, status) : t("contacts.hidden")}`,
      { status: "", view: values.view === "mine" ? "mine" : "all" },
    ]);
  if (values.site)
    chips.push([
      `${t("contacts.field.site")}: ${site?.name ?? t("contacts.hidden")}`,
      { site: "" },
    ]);
  if (values.kind)
    chips.push([`${t("contacts.field.kind")}: ${t(`contacts.kind.${values.kind}`)}`, { kind: "" }]);
  if (values.source)
    chips.push([
      `${t("contacts.field.source")}: ${t(`contacts.source.${values.source}`)}`,
      { source: "" },
    ]);
  if (values.mine && values.view !== "mine") chips.push([t("contacts.view.mine"), { mine: false }]);
  if (values.person)
    chips.push([
      `${t("contacts.field.assignee")}: ${person ?? t("contacts.hidden")}`,
      { person: undefined },
    ]);
  const reverse = listPath({ ...values, descending: values.descending ? undefined : true });

  return (
    <search aria-label={t("contacts.filter.heading")}>
      <form
        className="contacts__filters"
        method="get"
        action={CONTACTS_PATH}
        {...command("search", t("shell.command.focus"), "/")}
      >
        <div className="contacts__search">
          <button
            type="submit"
            className="contacts__search-icon"
            aria-label={t("contacts.filter.apply")}
          >
            <Icon name="search" />
          </button>
          <Input
            name="q"
            placeholder={t("contacts.filter.text")}
            label={t("contacts.filter.search")}
            hint={t("contacts.filter.search.hint")}
            type="search"
            autoComplete="off"
            maxLength={CONTACT_LIMITS.search}
            defaultValue={values.search}
            required={false}
          />
          <span className="keys" aria-hidden="true">
            <kbd>/</kbd>
          </span>
        </div>
        {values.descending ? <input type="hidden" name="sort" value="desc" /> : null}
        {values.person ? <input type="hidden" name="person" value={values.person} /> : null}
        {chips.map(([label, change]) => (
          <a
            className="contacts__chip"
            key={label}
            href={listPath({ ...values, ...change })}
            aria-label={t("contacts.filter.remove", { label })}
          >
            <span>{label}</span>
            <Icon name="x" size={14} />
          </a>
        ))}
        <FilterToggle
          label={t("contacts.filter.more")}
          title={t("contacts.filter.more")}
          view={values.view}
          status={values.status}
        >
          <Select
            name="kind"
            label={t("contacts.field.kind")}
            required={false}
            defaultValue={values.kind}
            options={[
              { value: "", label: t("contacts.filter.kind.any") },
              ...CONTACT_KINDS.map((kind) => ({ value: kind, label: t(`contacts.kind.${kind}`) })),
            ]}
          />
          <Select
            name="source"
            label={t("contacts.field.source")}
            required={false}
            defaultValue={values.source}
            options={[
              { value: "", label: t("contacts.filter.source.any") },
              ...CONTACT_SOURCES.map((source) => ({
                value: source,
                label: t(`contacts.source.${source}`),
              })),
            ]}
          />
          {sites.length === 0 ? null : (
            <Select
              name="site"
              label={t("contacts.field.site")}
              required={false}
              defaultValue={values.site}
              options={[
                { value: "", label: t("contacts.filter.site.any") },
                ...sites.map((site) => ({ value: site.id, label: site.name })),
              ]}
            />
          )}
          {statuses.length === 0 ? null : (
            <Select
              name="status"
              label={t("contacts.field.status")}
              required={false}
              defaultValue={values.status}
              options={[
                { value: "", label: t("contacts.filter.status.any") },
                ...statusOptions(t, statuses),
              ]}
            />
          )}
          <label className="choices__option">
            <input
              type="checkbox"
              aria-label={t("contacts.filter.mine")}
              name="mine"
              value="1"
              defaultChecked={values.mine}
            />
            {t("contacts.filter.mine")}
          </label>
          <div className="contacts__apply">
            {filtered(values) ? <a href={CONTACTS_PATH}>{t("contacts.filter.clear")}</a> : null}
            <button type="submit" className="button button--primary">
              {t("contacts.filter.apply")}
            </button>
          </div>
        </FilterToggle>
        {sortable ? (
          <a
            className="contacts__sort"
            data-descending={values.descending || undefined}
            href={reverse}
            title={t(values.descending ? "contacts.sort.asc" : "contacts.sort.desc")}
          >
            <span>{t("contacts.sort")}</span>
            {t(values.descending ? "contacts.sort.desc" : "contacts.sort.asc")}
            <Icon name="chevron-down" size={14} />
          </a>
        ) : null}
      </form>
    </search>
  );
}

const LIST_ERRORS = [
  "denied",
  "failed",
  "unavailable",
  "status",
  "disk_full",
  "disk_stale",
] as const;

function oneQuery(value: string | string[] | undefined): string {
  return typeof value === "string" ? value : "";
}

function Views({
  t,
  values,
  directory,
  format,
}: {
  t: Translate;
  values: FilterValues;
  directory: ContactDirectory;
  format: Intl.NumberFormat;
}) {
  return (
    <nav aria-label={t("contacts.view.heading")}>
      <ul className="contacts__views">
        {CONTACT_VIEWS.map((view) => (
          <li key={view}>
            <a
              href={viewPath(values, view)}
              aria-describedby={`count-${view}`}
              aria-current={values.view === view ? "page" : undefined}
            >
              {t(`contacts.view.${view}`)}
              <span id={`count-${view}`} aria-hidden="true">
                {format.format(
                  view === "callback"
                    ? (directory.counts.due ?? directory.counts.callback)
                    : directory.counts[view],
                )}
              </span>
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/** What the last change left to say about the list. */
function noticeOf(query: Query) {
  const done = ["status", "handed_over"].find((key) => key === oneQuery(query.done));
  if (done !== undefined) return { kind: "done", done } as const;
  const error = LIST_ERRORS.find((key) => key === oneQuery(query.error));
  if (error) return { kind: "error", error } as const;
  const bulk = oneQuery(query.bulk);
  if (bulk === "partial" || bulk === "denied") return { kind: "bulk", bulk } as const;
  return query.moved ? ({ kind: "moved" } as const) : undefined;
}

/**
 * The page has it twice and shows one: before the search on a phone, and between the search and the
 * table where there is room. So the keyboard and a screen reader follow what the eye sees.
 */
function ListNotice({
  t,
  query,
  holder,
  place,
}: {
  t: Translate;
  query: Query;
  /** Who has the contact this person was about to hand over, or null when nobody may say. */
  holder: string | null;
  place: "phone" | "wide";
}) {
  const notice = noticeOf(query);
  if (!notice) return null;
  const good = notice.kind === "done";
  const text = () => {
    if (notice.kind === "done")
      return t(
        notice.done === "handed_over" ? "contacts.done.handed_over" : "contacts.done.status",
      );
    if (notice.kind === "error") return t(`contacts.error.${notice.error}`);
    if (notice.kind === "bulk" && notice.bulk === "partial") return t("contacts.bulk.incomplete");
    return notice.kind === "moved" && holder
      ? t("contacts.error.passed", { person: holder })
      : t("contacts.error.denied");
  };
  return (
    <p
      tabIndex={-1}
      className={`contacts__notice contacts__notice--${place} ${good ? "form__notice" : "form__error"}`}
      role={good ? "status" : "alert"}
    >
      {text()}
    </p>
  );
}

function ContactsList({
  t,
  list,
  values,
  after,
  format,
  query,
}: {
  t: Translate;
  list: ContactList;
  values: FilterValues;
  after: string | undefined;
  format: Intl.NumberFormat;
  query: Query;
}) {
  const { rows, next, directory } = list;
  const skipped = directory?.skipped ?? 0;
  const previous = directory?.previous;
  const shown = list.values ?? values;
  const offer = bulkActionsFor({ status: list.canUpdateStatus, assign: !!list.group });
  const notice = noticeOf(query)?.kind ?? "";
  const denied = !list.canRead && rows.length === 0;
  const settled = notice === "" ? "" : `${notice}:${oneQuery(query.n)}`;
  return (
    <>
      {denied ? null : (
        <span className="visually-hidden" role="status">
          {t("contacts.count", { count: rows.length })}
        </span>
      )}
      {denied ? (
        <div className="empty">
          <span className="empty__mark">
            <Icon name="lock" size={22} />
          </span>
          <strong>{t("contacts.denied.heading")}</strong>
          <p>{t("contacts.denied.body")}</p>
        </div>
      ) : rows.length === 0 && !filtered(shown) && !skipped ? (
        <div className="empty">
          <span className="empty__mark">
            <Icon name="users" size={22} />
          </span>
          <strong>{t("contacts.empty")}</strong>
          {list.canAdd ? (
            <a className="empty__create" href="/contacts/new">
              <Icon name="user-plus" />
              <span className="keys" aria-hidden="true">
                <kbd>N</kbd>
              </span>
              <b>{t("contacts.create.manual")}</b>
              <span>{t("contacts.empty.hint")}</span>
            </a>
          ) : null}
        </div>
      ) : (
        <>
          <Directory
            rows={rows}
            from={listPath(shown, after)}
            {...(directory
              ? {
                  descending: !!shown.descending,
                  sort: listPath({ ...shown, descending: shown.descending ? undefined : true }),
                }
              : {})}
            statuses={list.statuses}
            t={t}
            settled={settled}
            {...(offer.status && rows.length
              ? {
                  bulk: {
                    action: bulkStatusAction,
                    returnTo: listPath(shown, after),
                    options: statusOptions(t, list.statuses),
                    selected: t("contacts.bulk.selected"),
                    confirm: t("contacts.bulk.confirm"),
                    choose: t("contacts.status.new"),
                    submit: t("contacts.status.submit"),
                    ...(offer.assign && list.group && shown.person
                      ? {
                          give: {
                            action: giveGroupAction,
                            from: shown.person,
                            people: list.group.people,
                            // The page may be empty now: start from its first contact.
                            list: listPath(shown),
                            title: t("contacts.give"),
                            short: t("contacts.give.confirm"),
                            choose: t("contacts.field.assignee"),
                            next: t("contacts.give.next"),
                            nobody: t("contacts.group.nobody"),
                            stayed: t("contacts.group.stayed"),
                            failed: t("contacts.group.failed"),
                          },
                        }
                      : {}),
                  },
                }
              : {})}
          />
          {rows.length ? null : (
            <div className="empty">
              <span className="empty__mark">
                <Icon name="search" size={22} />
              </span>
              <strong>
                {shown.search
                  ? t("contacts.filter.noResults", { search: shown.search })
                  : t("contacts.none")}
              </strong>
              <p>{shown.search ? t("contacts.none") : t("contacts.filter.none")}</p>
              <a className="empty__row" href={CONTACTS_PATH}>
                <Icon name="x" />
                {t("contacts.filter.clear")}
              </a>
              {list.canAdd ? (
                <a className="empty__row" href="/contacts/new">
                  <Icon name="user-plus" />
                  {t("contacts.create")}
                  <span className="keys" aria-hidden="true">
                    <kbd>N</kbd>
                  </span>
                </a>
              ) : null}
            </div>
          )}
          <footer className="contacts__footer">
            <div className="keys" aria-hidden="true">
              {rows.length ? (
                <>
                  <kbd>J</kbd>
                  <kbd>K</kbd>
                  <span>{t("contacts.list.move")}</span>
                  {offer.status ? (
                    <>
                      <kbd>X</kbd>
                      <span>{t("contacts.list.select")}</span>
                    </>
                  ) : null}
                  <kbd>↵</kbd>
                  <span>{t("contacts.list.open")}</span>
                </>
              ) : (
                <>
                  <kbd>/</kbd>
                  <span>{t("contacts.filter.search")}</span>
                  <kbd>F</kbd>
                  <span>{t("contacts.filter.add")}</span>
                </>
              )}
              <kbd>?</kbd>
              <span>{t("contacts.list.shortcuts")}</span>
            </div>
            {directory?.total === 0 ? (
              <span className="contact-pager">{t("contacts.list.empty")}</span>
            ) : (
              <nav className="contact-pager" aria-label={t("contacts.pages")}>
                {directory ? (
                  <span>
                    {t("contacts.page.range", {
                      start: format.format(rows.length ? skipped + 1 : 0),
                      end: format.format(skipped + rows.length),
                      total: format.format(directory.total),
                    })}
                  </span>
                ) : null}
                {skipped || (!directory && after) ? (
                  <a
                    className="button"
                    aria-label={t(previous ? "contacts.page.previous" : "contacts.first")}
                    href={listPath(shown, previous ?? undefined)}
                  >
                    <Icon name="chevron-left" size={15} />
                  </a>
                ) : (
                  <span className="button" aria-hidden="true" aria-disabled="true">
                    <Icon name="chevron-left" size={15} />
                  </span>
                )}
                {next ? (
                  <a
                    className="button contacts__next"
                    href={listPath(shown, next)}
                    aria-label={t("contacts.next")}
                  >
                    <Icon name="chevron-right" size={15} />
                  </a>
                ) : (
                  <span className="button" aria-hidden="true" aria-disabled="true">
                    <Icon name="chevron-right" size={15} />
                  </span>
                )}
              </nav>
            )}
          </footer>
        </>
      )}
    </>
  );
}

export default async function ContactsPage({
  searchParams,
}: {
  searchParams?: Promise<Query>;
} = {}) {
  const locale = await requestLocale();
  const t = translator(locale);
  const format = new Intl.NumberFormat(locale, { useGrouping: "always" });
  const query = (await searchParams) ?? {};
  const person = await viewer();
  const { filters, values } = readContactFilters(query, person?.id ?? "");
  const [list, custom, holder] = await Promise.all([
    person === undefined ? undefined : readListFor(person, filters, values),
    person === undefined ? null : contactCustomSettingsFor(person),
    person === undefined || !query.moved ? null : readContactHolderFor(person, query.moved),
  ]);
  const shown = list?.values ?? values;
  const denied = list !== undefined && !list.canRead && list.rows.length === 0;
  const bare = list?.directory?.counts.all === 0 && !filtered(shown);
  const quiet = denied || bare;
  const indexedFields = custom?.indexes.filter((field) => field.active !== null) ?? [];
  return (
    <Room
      variant="directory"
      title={t("contacts.title")}
      intro={list ? "" : t("contacts.intro")}
      titleAside={
        list?.directory && !denied ? (
          <span className="contacts__count">{format.format(list.directory.counts.all)}</span>
        ) : null
      }
      actions={list?.canAdd ? <AddContact t={t} /> : null}
    >
      {!list ? (
        <Blocks
          t={t}
          blocks={[
            { component: "list", label: "contacts.list", items: [], empty: "contacts.empty" },
          ]}
        />
      ) : (
        <>
          {quiet || !list.directory ? null : (
            <Views t={t} values={shown} directory={list.directory} format={format} />
          )}
          {noticeOf(query) ? <NoticeFocus token={oneQuery(query.n)} /> : null}
          <ListNotice t={t} query={query} holder={holder} place="phone" />
          {quiet ? null : (
            <Filters
              t={t}
              values={shown}
              sites={list.sites}
              statuses={list.statuses}
              person={list.group?.person ?? list.rows[0]?.assigneeName ?? null}
              sortable={!!list.directory}
            />
          )}
          <ListNotice t={t} query={query} holder={holder} place="wide" />
          <ContactsList
            t={t}
            list={list}
            values={shown}
            after={filters.after}
            format={format}
            query={query}
          />
          {custom === null || indexedFields.length === 0 ? null : (
            <details className="contacts__indexed">
              <summary>{t("custom.index.search.heading")}</summary>
              <ContactIndexSearchForm
                fields={indexedFields.map(({ id, label }) => ({ id, label }))}
                limits={custom.limits}
                labels={{
                  heading: t("custom.index.search.heading"),
                  hint: t("custom.index.search.hint", { max: custom.indexLimits.results }),
                  field: t("custom.index.search.field"),
                  value: t("custom.index.search.value"),
                  button: t("custom.index.search.button"),
                  size: t("records.byteCount", { max: custom.limits.dataBytes }),
                  unavailable: t("records.byteCountUnavailable", { max: custom.limits.dataBytes }),
                  empty: t("custom.index.search.empty"),
                  invalid: t("custom.answer.json"),
                  limit: t("custom.answer.limit"),
                  denied: t("custom.answer.denied"),
                }}
              />
            </details>
          )}
        </>
      )}
    </Room>
  );
}
