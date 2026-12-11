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
import { requestTranslator } from "../../i18n/request";
import type { Translate } from "../../i18n/translate";
import { badgeClass, statusName, statusOptions } from "../../lib/contact-statuses";
import {
  CONTACTS_PATH,
  contactPath,
  type FilterValues,
  filtered,
  listPath,
  NEW_CONTACT_PATH,
  readContactFilters,
} from "../../lib/contacts";
import { Blocks } from "../../ui/blocks";
import { Input, Select } from "../../ui/input";
import { Room } from "../../ui/room";
import { contactCustomSettingsFor } from "./custom/read";
import { ContactIndexSearchForm } from "./custom/search-form";
import { type ContactList, readListFor, viewer } from "./read";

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
      <form className="form contacts__filters" method="get" action={CONTACTS_PATH}>
        <Input
          name="q"
          label={t("contacts.filter.search")}
          hint={t("contacts.filter.search.hint")}
          type="search"
          autoComplete="off"
          maxLength={CONTACT_LIMITS.search}
          defaultValue={values.search}
          required={false}
        />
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
          <input type="checkbox" name="mine" value="1" defaultChecked={values.mine} />
          {t("contacts.filter.mine")}
        </label>
        <div className="contacts__buttons">
          <button type="submit" className="button">
            {t("contacts.filter.apply")}
          </button>
          {filtered(values) ? <a href={CONTACTS_PATH}>{t("contacts.filter.clear")}</a> : null}
        </div>
      </form>
    </search>
  );
}

function ContactsList({
  t,
  list,
  values,
  filters,
}: {
  t: Translate;
  list: ContactList;
  values: FilterValues;
  filters: ContactFilters;
}) {
  const hidden = t("contacts.hidden");
  const { rows, next } = list;
  const statuses = new Map(list.statuses.map((status) => [status.id, status]));
  return (
    <>
      <p className="room__text contacts__count" role="status">
        {t("contacts.count", { count: rows.length })}
      </p>
      {rows.length === 0 ? (
        <p className="list list--empty">
          {filtered(values) ? t("contacts.none") : t("contacts.empty")}
        </p>
      ) : (
        <ul className="list" aria-label={t("contacts.list")}>
          {rows.map((row) => {
            const detail = [
              t(`contacts.kind.${row.kind}`),
              row.siteName,
              row.email ?? row.phone,
            ].filter((part) => part !== null && part !== "");
            // A status the person may not read (the warehouse) is not shown.
            const status = row.statusId === null ? undefined : statuses.get(row.statusId);
            return (
              <li key={row.id} className="list__item">
                <a className="list__title" href={contactPath(row.id)}>
                  {row.name ?? hidden}
                </a>
                <span className="list__detail">
                  {status === undefined ? null : (
                    <>
                      <span className={badgeClass(status.colour)}>
                        {statusName(t, status)}
                      </span>{" "}
                    </>
                  )}
                  {detail.join(" · ")}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {next === null && filters.after === undefined ? null : (
        <nav className="contacts__pages" aria-label={t("contacts.pages")}>
          {filters.after === undefined ? null : (
            <a href={listPath(values)}>{t("contacts.first")}</a>
          )}
          {next === null ? null : (
            <a className="contacts__next" href={listPath(values, next)}>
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
    person === undefined ? undefined : readListFor(person, filters),
    person === undefined ? null : contactCustomSettingsFor(person),
  ]);
  const indexedFields = custom?.indexes.filter((field) => field.active !== null) ?? [];
  return (
    <Room title={t("contacts.title")} intro={t("contacts.intro")}>
      {list === undefined ? (
        <Blocks
          t={t}
          blocks={[
            { component: "list", label: "contacts.list", items: [], empty: "contacts.empty" },
          ]}
        />
      ) : (
        <>
          {list.canAdd ? (
            <p className="room__text">
              <a className="button button--primary" href={NEW_CONTACT_PATH}>
                {t("contacts.add")}
              </a>
            </p>
          ) : null}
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
          <Filters t={t} values={values} sites={list.sites} statuses={list.statuses} />
          <ContactsList t={t} list={list} values={values} filters={filters} />
        </>
      )}
    </Room>
  );
}
