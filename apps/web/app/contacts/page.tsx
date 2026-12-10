// SPDX-License-Identifier: AGPL-3.0-only
// The contacts section (slice S14): for the person of a full session, the
// contacts their roles let them see, sorted by name, with filters by a text,
// the kind, the source, the site, and those assigned to them; and the way to
// add one, when their roles allow it at some site.
//
// The list comes from the database as that person may see it (read.ts): a
// contact no bundle of theirs reaches is not there, a field no matching bundle
// names shows as not visible, and the filters match only what the person
// sees. Without a full session the room stays empty.
import { CONTACT_KINDS, CONTACT_LIMITS, CONTACT_LIST_SIZE, CONTACT_SOURCES } from "@weft/core";
import type { Metadata } from "next";
import { requestTranslator } from "../../i18n/request";
import type { Translate } from "../../i18n/translate";
import {
  CONTACTS_PATH,
  contactPath,
  type FilterValues,
  filtered,
  NEW_CONTACT_PATH,
  readContactFilters,
} from "../../lib/contacts";
import { Blocks } from "../../ui/blocks";
import { Input, Select } from "../../ui/input";
import { Room } from "../../ui/room";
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
}: {
  t: Translate;
  values: FilterValues;
  sites: ContactList["sites"];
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
}: {
  t: Translate;
  list: ContactList;
  values: FilterValues;
}) {
  const hidden = t("contacts.hidden");
  const { rows } = list;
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
            return (
              <li key={row.id} className="list__item">
                <a className="list__title" href={contactPath(row.id)}>
                  {row.name ?? hidden}
                </a>
                <span className="list__detail">{detail.join(" · ")}</span>
              </li>
            );
          })}
        </ul>
      )}
      {rows.length < CONTACT_LIST_SIZE ? null : (
        <p className="room__text contacts__more">
          {t("contacts.more", { count: CONTACT_LIST_SIZE })}
        </p>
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
  const list = person === undefined ? undefined : await readListFor(person, filters);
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
          <Filters t={t} values={values} sites={list.sites} />
          <ContactsList t={t} list={list} values={values} />
        </>
      )}
    </Room>
  );
}
