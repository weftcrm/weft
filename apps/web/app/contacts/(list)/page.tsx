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
import { CONTACT_KINDS, CONTACT_LIMITS, CONTACT_SOURCES, type ContactFilters } from "@weft/core";
import type { Metadata } from "next";
import { requestTranslator } from "../../../i18n/request";
import type { Translate } from "../../../i18n/translate";
import { statusOptions } from "../../../lib/contact-statuses";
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
import { bulkStatusAction } from "../actions";
import { contactCustomSettingsFor } from "../custom/read";
import { ContactIndexSearchForm } from "../custom/search-form";
import { FilterToggle } from "../filter-toggle";
import { type ContactList, readListFor, viewer } from "../read";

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
}: {
  t: Translate;
  values: FilterValues;
  sites: ContactList["sites"];
  statuses: ContactList["statuses"];
}) {
  return (
    <search aria-label={t("contacts.filter.heading")}>
      <form
        className="form contacts__filters"
        method="get"
        action={CONTACTS_PATH}
        {...command("search", t("shell.command.focus"), "/")}
      >
        <div className="contacts__search">
          <Icon name="search" />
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
        <FilterToggle
          label={t("contacts.filter.more")}
          active={filtered({ ...values, search: "" })}
        />
        <div id="contact-filters" className="contacts__options">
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
        </div>
        <button
          type="submit"
          className="button contacts__apply"
          aria-label={t("contacts.filter.apply")}
        >
          <Icon name="arrow-right" />
          <span>{t("contacts.filter.apply")}</span>
        </button>
        {filtered(values) ? (
          <a className="contacts__clear" href={CONTACTS_PATH}>
            {t("contacts.filter.clear")}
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

function Views({ t, values }: { t: Translate; values: FilterValues }) {
  return (
    <nav aria-label={t("contacts.view.heading")}>
      <ul className="contacts__views">
        {CONTACT_VIEWS.map((view) => (
          <li key={view}>
            <a
              href={viewPath(values, view)}
              aria-current={values.view === view ? "page" : undefined}
            >
              {t(`contacts.view.${view}`)}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}

function ContactsList({
  t,
  list,
  values,
  filters,
  query,
}: {
  t: Translate;
  list: ContactList;
  values: FilterValues;
  filters: ContactFilters;
  query: Query;
}) {
  const { rows, next } = list;
  const shown = list.values ?? values;
  const error = oneQuery(query.error);
  const listError = LIST_ERRORS.find((key) => key === error);
  const bulk = oneQuery(query.bulk);
  const offer = bulkActionsFor({ status: list.canUpdateStatus });
  const notice =
    oneQuery(query.done) === "status"
      ? "done"
      : listError
        ? "error"
        : bulk === "partial" || bulk === "denied"
          ? "bulk"
          : "";
  const denied = !list.canRead && rows.length === 0;
  const settled = notice === "" ? "" : `${notice}:${oneQuery(query.n)}`;
  return (
    <>
      {denied ? null : (
        <div className="directory__tools">
          <p className="contacts__count" role="status">
            {t("contacts.count", { count: rows.length })}
          </p>
          {rows.length ? (
            <span className="keys" aria-hidden="true">
              <kbd>J</kbd>
              <kbd>K</kbd>
              {t("contacts.list.move")}
              <kbd>{t("shell.space")}</kbd>
              {t("contacts.preview")}
              <kbd>↵</kbd>
              {t("contacts.list.open")}
            </span>
          ) : null}
        </div>
      )}
      {notice !== "" ? <NoticeFocus token={oneQuery(query.n)} /> : null}
      {notice === "done" ? (
        <p id="contacts-notice" tabIndex={-1} className="form__notice" role="status">
          {t("contacts.done.status")}
        </p>
      ) : null}
      {notice === "error" && listError ? (
        <p id="contacts-notice" tabIndex={-1} className="form__error" role="alert">
          {t(`contacts.error.${listError}`)}
        </p>
      ) : null}
      {notice === "bulk" && bulk === "partial" ? (
        <p id="contacts-notice" tabIndex={-1} className="form__error" role="alert">
          {t("contacts.bulk.incomplete")}
        </p>
      ) : null}
      {notice === "bulk" && bulk === "denied" ? (
        <p id="contacts-notice" tabIndex={-1} className="form__error" role="alert">
          {t("contacts.error.denied")}
        </p>
      ) : null}
      {denied ? (
        <div className="empty">
          <Icon name="lock" size={28} />
          <strong>{t("contacts.denied.heading")}</strong>
          <p>{t("contacts.denied.body")}</p>
        </div>
      ) : rows.length === 0 ? (
        <div className="empty">
          <Icon name={filtered(shown) ? "search" : "users"} size={28} />
          <strong>{filtered(shown) ? t("contacts.none") : t("contacts.empty")}</strong>
          {!filtered(shown) && list.canAdd ? (
            <>
              <p>{t("contacts.empty.hint")}</p>
              <AddContact t={t} shortcut={false} />
            </>
          ) : null}
          {filtered(shown) ? (
            <a className="contacts__clear" href={CONTACTS_PATH}>
              {t("contacts.filter.clear")}
            </a>
          ) : null}
        </div>
      ) : (
        <Directory
          rows={rows}
          statuses={list.statuses}
          t={t}
          settled={settled}
          {...(offer.status
            ? {
                bulk: {
                  action: bulkStatusAction,
                  returnTo: listPath(shown),
                  options: statusOptions(t, list.statuses),
                  selected: t("contacts.bulk.selected"),
                  confirm: t("contacts.bulk.confirm"),
                  choose: t("contacts.status.new"),
                  submit: t("contacts.status.submit"),
                },
              }
            : {})}
        />
      )}
      {next === null && filters.after === undefined ? null : (
        <nav className="contacts__pages" aria-label={t("contacts.pages")}>
          {filters.after === undefined ? null : <a href={listPath(shown)}>{t("contacts.first")}</a>}
          {next === null ? null : (
            <a className="contacts__next" href={listPath(shown, next)}>
              {t("contacts.next")}
            </a>
          )}
        </nav>
      )}
    </>
  );
}

export default async function ContactsPage({
  searchParams,
}: {
  searchParams?: Promise<Query>;
} = {}) {
  const t = await requestTranslator();
  const query = (await searchParams) ?? {};
  const person = await viewer();
  const { filters, values } = readContactFilters(query, person?.id ?? "");
  const [list, custom] = await Promise.all([
    person === undefined ? undefined : readListFor(person, filters, values),
    person === undefined ? null : contactCustomSettingsFor(person),
  ]);
  const shown = list?.values ?? values;
  const denied = list !== undefined && !list.canRead && list.rows.length === 0;
  const bare = list !== undefined && list.rows.length === 0 && !filtered(shown);
  const quiet = denied || bare;
  const indexedFields = custom?.indexes.filter((field) => field.active !== null) ?? [];
  return (
    <Room
      variant="directory"
      title={t("contacts.title")}
      intro={t("contacts.intro")}
      actions={list?.canAdd ? <AddContact t={t} /> : null}
    >
      {list === undefined ? (
        <Blocks
          t={t}
          blocks={[
            { component: "list", label: "contacts.list", items: [], empty: "contacts.empty" },
          ]}
        />
      ) : (
        <>
          {quiet ? null : <Views t={t} values={shown} />}
          {quiet ? null : (
            <Filters t={t} values={shown} sites={list.sites} statuses={list.statuses} />
          )}
          <ContactsList t={t} list={list} values={shown} filters={filters} query={query} />
          {custom === null || indexedFields.length === 0 ? null : (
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
          )}
        </>
      )}
    </Room>
  );
}
