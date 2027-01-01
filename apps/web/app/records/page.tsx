// SPDX-License-Identifier: AGPL-3.0-only
import {
  contactRelationCursor,
  isErasureOwner,
  listContractRecords,
  openPurposeErasures,
  openRights,
  type PersonActor,
  type PurposeDecided,
  type RecordForm,
  type RecordSearch,
  type RecordTypeDraft as RecordTypeDraftView,
  type RecordTypesView,
  readContractRecord,
  readRecordForm,
  readRecordTypeDraft,
  readRecordTypes,
  recordSearchText,
  searchContractRecords,
} from "@weft/core";
import { readRecordSchema, recordValues } from "@weft/core/record-schema";
import Link from "next/link";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import type { Locale } from "../../i18n/locale";
import { requestLocale } from "../../i18n/request";
import { type MessageKey, type Translate, translator } from "../../i18n/translate";
import { errorKey } from "../../lib/forms";
import { historyContext, historyFor } from "../../lib/history";
import { Icon } from "../../ui/icon";
import { Select } from "../../ui/input";
import { command } from "../../ui/page-commands";
import { Room } from "../../ui/room";
import { viewer, whenAvailable } from "../contacts/read";
import { HistorySection } from "../history/section";
import {
  decidePurposeErasureAction,
  decidePurposeItemAction,
  erasePersonAction,
  saveRecordAction,
} from "./actions";
import { confirmedCopies } from "./erasure-confirmation";
import { fieldCount } from "./field-draft";
import { FieldValue } from "./field-shown";
import { fieldTexts } from "./field-texts";
import { RecordValues } from "./record-values";
import { SaleReader } from "./sale-reader";
import { SearchForm } from "./search-form";
import { RecordTypeDraft } from "./type-draft";
import type { ValueField } from "./value-rows";

export const dynamic = "force-dynamic";

function Submit({ children, primary }: { children: ReactNode; primary?: boolean }) {
  return (
    <button className={primary ? "button button--primary" : "button"} type="submit">
      {children}
    </button>
  );
}

// One owner decision on a review: erase now (with confirmation) or keep with
// a written reason, and for one item a day to look at it again. An item that
// is already kept can only be erased.
function PurposeDecision({
  action,
  field,
  id,
  erase,
  sale = false,
  kept = false,
  t,
}: {
  action: (form: FormData) => Promise<void>;
  field: "item" | "erasure";
  id: string;
  erase: boolean;
  sale?: boolean;
  kept?: boolean;
  t: Translate;
}) {
  return (
    <div className="form form--inline">
      {erase ? (
        <form action={action} className="form">
          <input type="hidden" name={field} value={id} />
          {sale && <input type="hidden" name="sale" value="yes" />}
          <input type="hidden" name="decision" value="erase" />
          <label>
            <input type="checkbox" name="confirm" required value="yes" />
            {t("rights.purposeEraseConfirm")}
          </label>
          <Submit>{t("rights.purposeErase")}</Submit>
        </form>
      ) : null}
      {kept ? null : (
        <form action={action} className="form">
          <input type="hidden" name={field} value={id} />
          {sale && <input type="hidden" name="sale" value="yes" />}
          <input type="hidden" name="decision" value="keep" />
          <label className="field">
            {t("rights.purposeNote")}
            <textarea className="field__input" name="note" required maxLength={500} rows={2} />
          </label>
          {field === "item" ? (
            <label className="field">
              {t(sale ? "rights.reviewDay" : "rights.purposeRemind")}
              <input className="field__input" name="remind" type="date" required={sale} />
            </label>
          ) : null}
          <Submit>{t("rights.purposeKeep")}</Submit>
        </form>
      )}
    </div>
  );
}

// A withdrawal of a state of several people whose withdrawer nobody knows:
// the owner sees the names and chooses one. Nothing is chosen in advance.
function WithdrawerChoice({
  action,
  people,
  t,
}: {
  action: (form: FormData) => Promise<void>;
  people: readonly { id: string; name: string }[];
  t: Translate;
}) {
  return (
    <form action={action} className="form">
      <input type="hidden" name="decision" value="erase" />
      <fieldset>
        <legend>{t("rights.purposeWithdrawerChoose")}</legend>
        {people.map((person) => (
          <label key={person.id}>
            <input type="radio" name="erasure" required value={person.id} />
            {person.name}
          </label>
        ))}
      </fieldset>
      <label>
        <input type="checkbox" name="confirm" required value="yes" />
        {t("rights.purposeEraseConfirm")}
      </label>
      <Submit>{t("rights.purposeErase")}</Submit>
    </form>
  );
}

// The reason written by who kept something, with their name and the time.
function Kept({
  note,
  decided,
  time,
  t,
}: {
  note: string;
  decided: PurposeDecided | null | undefined;
  time: Intl.DateTimeFormat;
  t: Translate;
}) {
  return (
    <>
      <p>{t("rights.purposeKept", { note })}</p>
      {decided?.by ? (
        <p>
          {decided.at
            ? t("rights.purposeDecided", {
                name: decided.by,
                date: time.format(new Date(decided.at)),
              })
            : t("rights.purposeDecidedBy", { name: decided.by })}
        </p>
      ) : null}
    </>
  );
}

function Command({
  operation,
  record,
  other,
  children,
}: {
  operation: "link" | "unlink" | "delete";
  record: string;
  other?: string;
  children: ReactNode;
}) {
  return (
    <form className="form" action={saveRecordAction}>
      <input type="hidden" name="operation" value={operation} />
      <input type="hidden" name="target" value={record} />
      {other === undefined ? null : <input type="hidden" name="otherId" value={other} />}
      {children}
    </form>
  );
}

const rowName = (t: Translate, { id, label }: { id: string; label: string | null }) =>
  label ?? `${t("records.record")} ${id.slice(0, 8)}`;

/** The fields of a version, with the values of a record or without any. */
function valueFields(
  schema: string,
  limits: RecordTypesView["limits"],
  values: Readonly<Record<string, string>> = {},
): ValueField[] {
  const { properties, required = [] } = readRecordSchema(schema, limits);
  return Object.entries(properties).map(([key, definition]) => {
    const value = Object.hasOwn(values, key) ? (values[key] ?? null) : null;
    return {
      id: key,
      label: definition.title || key,
      definition,
      value,
      revision: value ?? "",
      required: required.includes(key),
    };
  });
}

function TypeSection({
  t,
  person,
  catalog,
  draft,
}: {
  t: Translate;
  person: string;
  catalog: RecordTypesView;
  draft: RecordTypeDraftView;
}) {
  const { selected, limits } = catalog;
  const latest = selected?.versions[0];
  if (selected && !latest) return null;
  const type =
    selected && latest
      ? { id: selected.id, name: selected.name, version: latest.id, schema: latest.schema }
      : null;
  const remaining = limits.fields - (type ? fieldCount(readRecordSchema(type.schema, limits)) : 0);
  const title = t(type ? "records.publish" : "records.define");
  const full =
    draft.room > 0 && remaining > 0 ? null : t(type ? "custom.draft.full" : "custom.draft.noType");
  return (
    <section className="room__section" id="record-type-draft" aria-label={title}>
      <h2 className="room__heading">{title}</h2>
      <p className="room__text">{t(type ? "records.draft.nextHint" : "records.draft.hint")}</p>
      <RecordTypeDraft
        // Another type is another draft: nothing of the form stays on the page.
        key={type?.id ?? "new"}
        person={person}
        type={type}
        names={catalog.types.map(({ name }) => name)}
        limits={limits}
        texts={fieldTexts(t, {
          "custom.publish": title,
          "custom.schema": t(type ? "records.nextSchema" : "records.schema"),
          "custom.draft.placeholder": t("records.draft.placeholder"),
          "custom.draft.preview": t("records.draft.preview"),
          "custom.draft.hidden": t("records.draft.hidden"),
        })}
        words={{
          label: t("records.name"),
          name: t("records.answer.name"),
          name_taken: t("records.answer.name_taken"),
          name_reserved: t("records.answer.name_reserved"),
        }}
        preview={draft.preview}
        full={full}
        count={t("custom.draft.count", {
          fields: limits.fields,
          versions: type ? draft.room : limits.versions,
        })}
        sizeText={t("records.byteCount", { max: limits.schemaBytes })}
        unavailableText={t("records.byteCountUnavailable", { max: limits.schemaBytes })}
        shortcut={command("define", title, "D")}
      />
    </section>
  );
}

/** Records that the person may link to this one: a type, a text and one button for each. */
function LinkPicker({
  t,
  record,
  types,
  type,
  text,
  found,
  after,
}: {
  t: Translate;
  record: string;
  types: RecordTypesView["types"];
  type: string;
  text: string;
  found: RecordSearch;
  after: boolean;
}) {
  const page = (next?: string) =>
    `/records?${new URLSearchParams({ record, linkType: type, q: text, ...(next && { after: next }) })}`;
  return (
    <>
      <h3 className="room__heading">{t("records.link")}</h3>
      <SearchForm
        label={t("records.search")}
        submit={t("records.find")}
        text={text}
        hidden={{ record }}
      >
        <Select
          // The list of another type starts with its own choice, also after a link.
          key={type}
          name="linkType"
          label={t("records.type")}
          defaultValue={type}
          options={types.map(({ id, name }) => ({ value: id, label: name }))}
        />
      </SearchForm>
      {found.rows.length === 0 ? (
        found.partial ? null : (
          <p role="status">{t("records.noLinkable")}</p>
        )
      ) : (
        <ul className="record-list" data-testid="record-linkable">
          {found.rows.map((row) => (
            <li key={row.id}>
              <Command operation="link" record={record} other={row.id}>
                <span>{rowName(t, row)}</span>
                <button
                  className="button"
                  type="submit"
                  aria-label={t("records.linkTo", { name: rowName(t, row) })}
                >
                  {t("records.linkOne")}
                </button>
              </Command>
            </li>
          ))}
        </ul>
      )}
      <Pages
        t={t}
        first={after ? page() : null}
        next={found.next && page(found.next)}
        partial={found.partial}
      />
    </>
  );
}

function Pages({
  t,
  first,
  next,
  partial,
}: {
  t: Translate;
  first: string | null;
  next: string | null;
  partial: boolean;
}) {
  if (!first && !next) return null;
  return (
    <>
      {partial ? <p role="status">{t("records.partial")}</p> : null}
      <nav className="contacts__pages" aria-label={t("records.pages")}>
        {first ? <Link href={first}>{t("contacts.first")}</Link> : null}
        {next ? <Link href={next}>{t(partial ? "records.continue" : "records.more")}</Link> : null}
      </nav>
    </>
  );
}

function RecordPanel({
  t,
  locale,
  person,
  item,
  schema,
  limits,
  picker,
}: {
  t: Translate;
  locale: Locale;
  person: string;
  item: RecordForm;
  /** Undefined when the type or its version was withdrawn. The record then only shows its values. */
  schema: string | undefined;
  limits: RecordTypesView["limits"];
  picker: ReactNode;
}) {
  const values = item.data === null ? {} : recordValues(item.data);
  const fields = schema === undefined ? null : valueFields(schema, limits, values);
  return (
    <div className="record-instance">
      {item.data === null ? (
        <p>{t("records.archived")}</p>
      ) : item.edit && fields ? (
        <RecordValues
          key={item.id}
          person={person}
          locale={locale}
          limits={limits}
          record={{ id: item.id, revision: item.revision, fields }}
        />
      ) : (
        <section className="room__section" aria-label={t("records.fields")}>
          <dl className="contact__details" data-testid="record-values">
            {(
              fields ?? Object.entries(values).map(([id, value]) => ({ id, label: id, value }))
            ).map(({ id, label, value }) => (
              <div key={id} className="contact__detail">
                <dt>{label}</dt>
                <dd>
                  <FieldValue t={t} locale={locale} json={value} />
                </dd>
              </div>
            ))}
          </dl>
        </section>
      )}
      {item.linked.length > 0 || picker ? (
        <section className="room__section" aria-labelledby="record-links">
          <h2 className="room__heading" id="record-links">
            {t("records.links")}
          </h2>
          {item.linked.length > 0 ? (
            <ul className="record-list" data-testid="record-links">
              {item.linked.map((other) => (
                <li key={other.id}>
                  <Link href={`/records?record=${other.id}`}>
                    {rowName(t, other)}
                    <span className="field__hint">{other.type}</span>
                  </Link>
                  {item.link ? (
                    <Command operation="unlink" record={item.id} other={other.id}>
                      <button
                        className="button"
                        type="submit"
                        aria-label={t("records.unlinkFrom", { name: rowName(t, other) })}
                      >
                        {t("records.unlink")}
                      </button>
                    </Command>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
          {item.linksNext ? (
            <Link href={`/records?record=${item.id}&links=${item.linksNext}`}>
              {t("records.moreLinks")}
            </Link>
          ) : null}
          {picker}
        </section>
      ) : null}
      {item.delete ? (
        <Command operation="delete" record={item.id}>
          <Submit>{t("records.delete")}</Submit>
        </Command>
      ) : null}
    </div>
  );
}

/** The records of a type and the form of a new one. */
function TypeRecords({
  t,
  locale,
  person,
  catalog,
  chosen,
  page,
  text,
  after,
}: {
  t: Translate;
  locale: Locale;
  person: string;
  catalog: RecordTypesView;
  chosen: NonNullable<RecordTypesView["selected"]>;
  page: RecordSearch | null;
  text: string;
  after: boolean;
}) {
  if (!chosen.active)
    return (
      <section className="room__section">
        <p>{t("records.archived")}</p>
      </section>
    );
  const create = chosen.sites.length > 0 && chosen.versions.length > 0;
  const path = (next?: string) =>
    `/records?${new URLSearchParams({ type: chosen.id, ...(text && { q: text }), ...(next && { after: next }) })}`;
  return (
    <>
      <section className="room__section" aria-labelledby="record-rows">
        <h2 className="room__heading" id="record-rows">
          {t("records.rows")}
        </h2>
        {create ? <a href="#record-form">{t("records.create")}</a> : null}
        <SearchForm
          label={t("records.search")}
          submit={t("records.find")}
          text={text}
          hidden={{ type: chosen.id }}
        />
        {page?.rows.length ? (
          <ul className="record-list" data-rows="">
            {page.rows.map((row) => (
              <li key={row.id}>
                <Link data-row="" href={`/records?record=${row.id}`}>
                  {rowName(t, row)}
                  <span className="field__hint">
                    {t("records.version", { number: row.version })}
                  </span>
                  <Icon name="chevron-right" size={15} />
                </Link>
              </li>
            ))}
          </ul>
        ) : page?.partial ? null : (
          <p role="status">
            {text
              ? t("records.noneFound", { text })
              : t(after ? "records.noMore" : "records.empty")}
          </p>
        )}
        {text ? <Link href={`/records?type=${chosen.id}`}>{t("records.showAll")}</Link> : null}
        <Pages
          t={t}
          first={after ? path() : null}
          next={page?.next ? path(page.next) : null}
          partial={page?.partial === true}
        />
        {catalog.manage
          ? chosen.versions.map(({ id, number, schema }) => (
              <details key={id}>
                <summary>
                  {t("records.schema")} · {t("records.version", { number })}
                </summary>
                <pre>{schema}</pre>
              </details>
            ))
          : null}
      </section>
      {create ? (
        <RecordValues
          key={chosen.id}
          person={person}
          locale={locale}
          limits={catalog.limits}
          type={{
            id: chosen.id,
            sites: chosen.sites,
            versions: chosen.versions.map(({ id, number, schema }) => ({
              id,
              name: t("records.version", { number }),
              fields: valueFields(schema, catalog.limits),
            })),
          }}
        />
      ) : null}
    </>
  );
}

type Query = Record<string, string | string[] | undefined>;

/** During an update without `record_form` the record can be read and not changed. */
async function readItem(
  pool: Parameters<typeof readRecordForm>[0],
  company: string,
  person: PersonActor,
  id: string,
  links: string | null,
): Promise<RecordForm | null> {
  const form = await whenAvailable("record_form", () =>
    readRecordForm(pool, company, person, id, links),
  );
  if (form !== undefined) return form;
  const record = await readContractRecord(pool, company, person, id);
  const closed = { edit: false, delete: false, link: false, revision: "", label: null, site: null };
  return record && { ...record, ...closed, linked: [], linksNext: null };
}

export default async function RecordsRoom({ searchParams }: { searchParams: Promise<Query> }) {
  const query = await searchParams;
  const person = await viewer();
  const context = historyContext();
  if (person === undefined || context === undefined) notFound();
  const { pool, companyId } = context;
  const locale = await requestLocale();
  const t = translator(locale);
  const recordId = contactRelationCursor(query.record);
  const typeId = contactRelationCursor(query.type);
  if (
    (query.record !== undefined && recordId === null) ||
    (query.type !== undefined && typeId === null)
  )
    notFound();

  const text = recordSearchText(query.q);
  const after = contactRelationCursor(query.after);
  const links = contactRelationCursor(query.links);
  const read = async () => {
    const item =
      recordId === null ? null : await readItem(pool, companyId, person, recordId, links);
    if (recordId !== null && item === null) notFound();
    const catalog = await readRecordTypes(pool, companyId, person, item?.typeId ?? typeId);
    if (catalog === null) notFound();
    const chosen = catalog.selected;
    const version = chosen?.versions[0];
    const page =
      item !== null || version === undefined || !chosen
        ? null
        : ((await whenAvailable("record_search", () =>
            searchContractRecords(pool, companyId, person, chosen.id, { text, after }),
          )) ??
          // The update is not finished yet: the records of the last version, without a search.
          (await listContractRecords(pool, companyId, person, version.id, after).then(
            (list) =>
              list && {
                rows: list.ids.map((id) => ({ id, version: version.number, label: null })),
                next: list.next,
                partial: false,
              },
          )));
    // Another type is only a choice of the list. One that is not there falls back to its own.
    const linkType =
      item?.link && item.data !== null && catalog.types.length > 0
        ? (catalog.types.find(({ id }) => id === query.linkType) ??
          catalog.types.find(({ id }) => id === item.typeId) ??
          catalog.types[0])
        : undefined;
    const linkable =
      item && linkType
        ? await searchContractRecords(pool, companyId, person, linkType.id, {
            text,
            after,
            link: item.id,
          })
        : null;
    // Without the function the update is not finished yet, and the form waits for it.
    const draft =
      item === null && catalog.manage && (chosen === null || chosen.active)
        ? await whenAvailable("record_type_draft", () =>
            readRecordTypeDraft(pool, companyId, person, chosen?.id ?? null),
          )
        : null;
    return { item, catalog, chosen, page, draft, linkType, linkable };
  };
  const { item, catalog, chosen, page, draft, linkType, linkable } = await read().catch(
    (error: unknown) => {
      if ((error as { code?: string } | null)?.code === "42501") notFound();
      throw error;
    },
  );
  const kind = item === null ? "record_type" : "record";
  const anchor = item?.id ?? chosen?.id;
  const history =
    anchor === undefined ? null : await historyFor(person, kind, anchor, query.historyAfter);
  const requests =
    recordId === null && typeId === null ? await openRights(pool, companyId, person, true) : [];
  const erasures =
    recordId === null && typeId === null
      ? await openPurposeErasures(pool, companyId, person, true)
      : [];
  const due = (row: (typeof erasures)[number]) => Number(row.items.some((item) => item.due));
  erasures.sort((a, b) => due(b) - due(a));
  for (const row of erasures) row.items.sort((a, b) => Number(!!b.due) - Number(!!a.due));
  const copies = confirmedCopies(companyId, person, query.erased);
  const erased = copies !== null && (await isErasureOwner(pool, companyId, person));
  const undated = query.privacy === "undated";
  const refused = query.privacy === "refused" || query.privacy === "saleRefused";
  // With the time zone of the server beside it, as elsewhere in the app.
  const time = new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  });
  const erasureStatus: Record<string, string> = {
    done: t("rights.purposeDone"),
    progress: t("rights.purposeProgress"),
    review: t("rights.purposeReview"),
  };
  const outcome = (erasure: (typeof erasures)[number]) =>
    t("rights.purposeOutcome", {
      name: erasure.subject_name,
      plugin: erasure.plugin_name || t("rights.quotes"),
      purpose: erasure.purpose === "*" ? t("rights.purposeAll") : erasure.purpose,
      status:
        erasure.purpose === "*" &&
        erasure.status === "done" &&
        erasure.items.some((item) => item.note)
          ? t("rights.purposeDoneKept")
          : (erasureStatus[erasure.status] ?? t("rights.purposeProgress")),
    });
  const labels: Record<string, string> = {
    merge: t("rights.merge"),
    openOrder: t("rights.openOrder"),
    openAfterSales: t("rights.openAfterSales"),
    quotes: t("rights.quotes"),
    quoteSignatures: t("rights.quoteSignatures"),
    afterSales: t("rights.afterSales"),
    sales_revision: t("rights.quotes"),
    plugin: t("rights.plugin"),
    automation: t("rights.automation"),
    files: t("rights.files"),
    asset: t("rights.files"),
    note: t("rights.note"),
    activity: t("rights.activity"),
    conversation_message: t("rights.messages"),
    record: t("rights.record"),
  };
  const answer = errorKey(["saved", "denied", "conflict", "json", "data", "limit"], query.answer);
  return (
    <Room
      variant="records"
      before={
        item !== null ? (
          <Link className="back" href={`/records?type=${item.typeId}`}>
            <Icon name="arrow-left" size={15} />
            {t("records.backType")}
          </Link>
        ) : chosen !== null ? (
          <Link className="back" href="/records">
            <Icon name="arrow-left" size={15} />
            {t("records.title")}
          </Link>
        ) : (
          <a className="back" href="/settings">
            <Icon name="arrow-left" size={15} />
            {t("appearance.back")}
          </a>
        )
      }
      title={
        item !== null ? (item.label ?? t("records.record")) : (chosen?.name ?? t("records.title"))
      }
      intro={
        item === null
          ? t("records.intro")
          : [chosen?.name, item.site, t("records.version", { number: item.version })]
              .filter(Boolean)
              .join(" · ")
      }
    >
      {(requests.length > 0 || erasures.length > 0 || erased || undated || refused) && (
        <section id="privacy" className="room__section">
          <h2>{t("rights.pending")}</h2>
          {erased && (
            <p role="status">
              {t("rights.erased")}{" "}
              {copies > 0 && <strong>{t("rights.calendarCopies", { count: copies })}</strong>}
            </p>
          )}
          {undated ? (
            <p className="form__error" role="alert">
              {t("rights.purposeUndated")}
            </p>
          ) : null}
          {refused ? (
            <p className="form__error" role="alert">
              {t(query.privacy === "saleRefused" ? "rights.saleRefused" : "rights.purposeRefused")}
            </p>
          ) : null}
          {erasures.map((erasure) => (
            <article className="room__section" key={erasure.id}>
              <p>
                {erasure.contact_visible ? (
                  <Link href={`/contacts/${erasure.subject_id}`}>{outcome(erasure)}</Link>
                ) : (
                  outcome(erasure)
                )}
              </p>
              {erasure.reason ? (
                <p>
                  {t(
                    (erasure.purpose === "*" && erasure.reason === "merge_check"
                      ? "rights.purposeReason.merge_check_open"
                      : `rights.purposeReason.${erasure.reason}`) as MessageKey,
                  )}
                </p>
              ) : null}
              {erasure.note ? (
                <Kept note={erasure.note} decided={erasure.decided} time={time} t={t} />
              ) : null}
              {erasure.files_reminder ? <p>{t("rights.purposeFiles")}</p> : null}
              {erasure.other_plugins.length > 0 ? (
                <p>{t("rights.purposeOthers", { plugins: erasure.other_plugins.join(", ") })}</p>
              ) : null}
              {erasure.withdrawal !== null &&
              erasures.find((other) => other.withdrawal === erasure.withdrawal) === erasure ? (
                <WithdrawerChoice
                  action={decidePurposeErasureAction}
                  people={erasures
                    .filter((other) => other.withdrawal === erasure.withdrawal)
                    .map((other) => ({ id: other.id, name: other.subject_name }))}
                  t={t}
                />
              ) : null}
              {erasure.status === "review" &&
              erasure.reason &&
              !erasure.note &&
              !(erasure.purpose === "*" && erasure.reason === "merge_check") ? (
                <PurposeDecision
                  action={decidePurposeErasureAction}
                  field="erasure"
                  id={erasure.id}
                  erase={erasure.reason === "merge_close" || erasure.reason === "merge_check"}
                  t={t}
                />
              ) : null}
              {erasure.items.map((item) => {
                const sale = item.kind === "sale" || item.kind === "imported_sale";
                const shared = sale && item.reason === "shared" && item.outcome === "review";
                return (
                  <div className="form" key={item.id}>
                    <p>
                      {item.due && (
                        <strong className="badge badge--amber">{t("rights.due")}</strong>
                      )}{" "}
                      {t(`rights.purposeItem.${item.kind}` as MessageKey)}
                      {item.resource ? ` (${item.resource})` : ""}
                      {shared
                        ? ` · ${t("rights.sharedSale")}`
                        : sale && item.note
                          ? ""
                          : item.reason
                            ? ` · ${t(`rights.purposeItemReason.${item.reason}` as MessageKey)}`
                            : ""}
                    </p>
                    {item.note ? (
                      <Kept note={item.note} decided={item.decided} time={time} t={t} />
                    ) : null}
                    {item.remind ? (
                      <p>{t("rights.purposeRemindOn", { date: item.remind })}</p>
                    ) : null}
                    {sale && (
                      <SaleReader
                        item={item.id}
                        open={t("rights.viewSale")}
                        reason={t("rights.viewReason")}
                        submit={t("rights.showSale")}
                        close={t("rights.closeSale")}
                        denied={t("rights.saleUnavailable")}
                      />
                    )}
                    {item.outcome === "review" || (erasure.purpose === "*" && item.note) ? (
                      <PurposeDecision
                        action={decidePurposeItemAction}
                        field="item"
                        id={item.id}
                        sale={sale}
                        erase={!shared}
                        kept={item.outcome === "kept"}
                        t={t}
                      />
                    ) : null}
                  </div>
                );
              })}
            </article>
          ))}
          {requests.map(
            ({ subject_id, subject_name, modules, erasure, calendar_copies, contacts }) => (
              <article className="room__section" key={subject_id}>
                <Link href={`/contacts/${subject_id}`}>
                  {subject_name ?? t("rights.hiddenContact")}
                </Link>
                <p>
                  {[...new Set(modules.map((key) => labels[key] ?? t("rights.record")))].join(
                    ", ",
                  ) || t("rights.clear")}
                </p>
                {calendar_copies > 0 && (
                  <p>{t("rights.calendarCopies", { count: calendar_copies })}</p>
                )}
                {erasure && (
                  <form action={erasePersonAction} className="form">
                    <input type="hidden" name="subject" value={subject_id} />
                    <input type="hidden" name="resolve" value="yes" />
                    {contacts > 1 && (
                      <>
                        <input type="hidden" name="contacts" value={contacts} />
                        <p>{t("rights.contacts", { count: contacts })}</p>
                      </>
                    )}
                    <label>
                      <input type="checkbox" name="confirm" required value="yes" />
                      {t("rights.confirm")}
                    </label>
                    <Submit>{t("rights.resolve")}</Submit>
                  </form>
                )}
              </article>
            ),
          )}
        </section>
      )}
      {answer === undefined ? null : (
        <p
          className={answer === "saved" ? "form__notice" : "form__error"}
          role={answer === "saved" ? "status" : "alert"}
        >
          {t(`records.answer.${answer}`)}
        </p>
      )}
      {item !== null ? (
        <RecordPanel
          t={t}
          locale={locale}
          person={person.id}
          item={item}
          schema={chosen?.versions.find(({ id }) => id === item.versionId)?.schema}
          limits={catalog.limits}
          picker={
            linkType && linkable ? (
              <LinkPicker
                t={t}
                record={item.id}
                types={catalog.types}
                type={linkType.id}
                text={text}
                found={linkable}
                after={after !== null}
              />
            ) : null
          }
        />
      ) : (
        <div className="records">
          {chosen === null ? (
            catalog.types.length === 0 ? (
              <div className="empty">
                <Icon name="grid" size={28} />
                <strong>{t("records.types.empty")}</strong>
                {catalog.manage ? <p>{t("records.types.hint")}</p> : null}
              </div>
            ) : (
              <ul className="record-list" data-rows="">
                {catalog.types.map(({ id, name }) => (
                  <li key={id}>
                    <Link data-row="" href={`/records?type=${id}`}>
                      <Icon name="grid" size={16} />
                      {name}
                      <Icon name="chevron-right" size={15} />
                    </Link>
                  </li>
                ))}
              </ul>
            )
          ) : (
            <TypeRecords
              t={t}
              locale={locale}
              person={person.id}
              catalog={catalog}
              chosen={chosen}
              page={page ?? null}
              text={text}
              after={after !== null}
            />
          )}
          {draft && <TypeSection t={t} person={person.id} catalog={catalog} draft={draft} />}
        </div>
      )}
      {anchor !== undefined && history !== null ? (
        <HistorySection
          t={t}
          locale={locale}
          kind={kind}
          id={anchor}
          history={history}
          answer={query.historyAnswer}
        />
      ) : null}
    </Room>
  );
}
