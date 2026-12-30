// SPDX-License-Identifier: AGPL-3.0-only
import {
  type ContractRecord,
  contactRelationCursor,
  isErasureOwner,
  listContractRecords,
  openPurposeErasures,
  openRights,
  type PurposeDecided,
  type RecordTypeDraft as RecordTypeDraftView,
  type RecordTypesView,
  readContractRecord,
  readRecordTypeDraft,
  readRecordTypes,
} from "@weft/core";
import { readRecordSchema } from "@weft/core/record-schema";
import Link from "next/link";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { requestLocale } from "../../i18n/request";
import { type MessageKey, type Translate, translator } from "../../i18n/translate";
import { errorKey } from "../../lib/forms";
import { historyContext, historyFor } from "../../lib/history";
import { Icon } from "../../ui/icon";
import { Input } from "../../ui/input";
import { DraftForm } from "../../ui/kept-forms";
import { command } from "../../ui/page-commands";
import { Room } from "../../ui/room";
import { viewer, whenAvailable } from "../contacts/read";
import { HistorySection } from "../history/section";
import {
  createRecordAction,
  decidePurposeErasureAction,
  decidePurposeItemAction,
  erasePersonAction,
  saveRecordAction,
} from "./actions";
import { confirmedCopies } from "./erasure-confirmation";
import { fieldCount } from "./field-draft";
import { fieldTexts } from "./field-texts";
import { JsonEditor } from "./json-editor";
import { SaleReader } from "./sale-reader";
import { RecordTypeDraft } from "./type-draft";

export const dynamic = "force-dynamic";

function JsonInput({
  name,
  label,
  initial,
  limits,
  t,
}: {
  name: "schema" | "data";
  label: string;
  initial: string;
  limits: RecordTypesView["limits"];
  t: Translate;
}) {
  const max = name === "schema" ? limits.schemaBytes : limits.dataBytes;
  return (
    <JsonEditor
      key={initial}
      name={name}
      label={label}
      initial={initial}
      limits={limits}
      sizeText={t("records.byteCount", { max })}
      unavailableText={t("records.byteCountUnavailable", { max })}
    />
  );
}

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
  target,
  type,
  record,
  children,
}: {
  operation: string;
  target?: string;
  type?: string;
  record?: string;
  children: ReactNode;
}) {
  return (
    <form className="form" action={saveRecordAction}>
      <input type="hidden" name="operation" value={operation} />
      {target === undefined ? null : <input type="hidden" name="target" value={target} />}
      {type === undefined ? null : <input type="hidden" name="type" value={type} />}
      {record === undefined ? null : <input type="hidden" name="record" value={record} />}
      {children}
    </form>
  );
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
        remaining={remaining}
        count={t("custom.draft.count", {
          fields: limits.fields,
          remaining,
          versions: type ? draft.room : limits.versions,
        })}
        sizeText={t("records.byteCount", { max: limits.schemaBytes })}
        unavailableText={t("records.byteCountUnavailable", { max: limits.schemaBytes })}
        shortcut={command("define", title, "D")}
      />
    </section>
  );
}

function RecordPanel({
  t,
  item,
  limits,
}: {
  t: Translate;
  item: ContractRecord;
  limits: RecordTypesView["limits"];
}) {
  return (
    <section className="room__section record-instance">
      {item.data === null ? (
        <p>{t("records.archived")}</p>
      ) : (
        <pre data-testid="record-data">{item.data}</pre>
      )}
      {item.edit && item.data !== null ? (
        <Command operation="change" target={item.id} record={item.id}>
          <JsonInput
            name="data"
            label={t("records.data")}
            initial={item.data}
            limits={limits}
            t={t}
          />
          <Submit primary>{t("records.change")}</Submit>
        </Command>
      ) : null}
      {item.links.length > 0 ? (
        <>
          <h2 className="room__heading">{t("records.links")}</h2>
          <ul>
            {item.links.map((id) => (
              <li key={id}>
                <Link href={`/records?record=${id}`}>{id}</Link>
                {item.link ? (
                  <Command operation="unlink" target={item.id} record={item.id}>
                    <input type="hidden" name="otherId" value={id} />
                    <Submit>{t("records.unlink")}</Submit>
                  </Command>
                ) : null}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {item.link && item.data !== null ? (
        <Command operation="link" target={item.id} record={item.id}>
          <Input name="otherId" label={t("records.otherId")} required autoComplete="off" />
          <Submit>{t("records.link")}</Submit>
        </Command>
      ) : null}
      {item.delete ? (
        <Command operation="delete" target={item.id} record={item.id}>
          <Submit>{t("records.delete")}</Submit>
        </Command>
      ) : null}
    </section>
  );
}

type Query = Record<string, string | string[] | undefined>;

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

  const read = async () => {
    const item =
      recordId === null ? null : await readContractRecord(pool, companyId, person, recordId);
    if (recordId !== null && item === null) notFound();
    const catalog = await readRecordTypes(pool, companyId, person, item?.typeId ?? typeId);
    if (catalog === null) notFound();
    const chosen = catalog.selected;
    const versionId = contactRelationCursor(query.version);
    const version =
      (versionId === null ? undefined : chosen?.versions.find(({ id }) => id === versionId)) ??
      chosen?.versions[0];
    const page =
      item !== null || version === undefined
        ? null
        : await listContractRecords(
            pool,
            companyId,
            person,
            version.id,
            contactRelationCursor(query.after),
          );
    // Without the function the update is not finished yet, and the form waits for it.
    const draft =
      item === null && catalog.manage && (chosen === null || chosen.active)
        ? await whenAvailable("record_type_draft", () =>
            readRecordTypeDraft(pool, companyId, person, chosen?.id ?? null),
          )
        : null;
    return { item, catalog, chosen, version, page, draft };
  };
  const { item, catalog, chosen, version, page, draft } = await read().catch((error: unknown) => {
    if ((error as { code?: string } | null)?.code === "42501") notFound();
    throw error;
  });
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
          <Link className="back" href={`/records?type=${item.typeId}&version=${item.versionId}`}>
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
      title={item !== null ? t("records.record") : (chosen?.name ?? t("records.title"))}
      intro={item === null ? t("records.intro") : t("records.pinned", { number: item.version })}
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
        <RecordPanel t={t} item={item} limits={catalog.limits} />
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
            <section className="room__section">
              {chosen.active ? (
                <>
                  <h2 className="room__heading">{t("records.versions")}</h2>
                  <ul className="record-versions">
                    {chosen.versions.map((v) => (
                      <li key={v.id}>
                        <Link
                          aria-current={version?.id === v.id ? "page" : undefined}
                          href={`/records?type=${chosen.id}&version=${v.id}`}
                        >
                          {t("records.version", { number: v.number })}
                        </Link>
                      </li>
                    ))}
                  </ul>
                  {version === undefined ? null : (
                    <>
                      <details>
                        <summary>{t("records.schema")}</summary>
                        <pre>{version.schema}</pre>
                      </details>
                      <h2 className="room__heading">
                        {t("records.rows", { number: version.number })}
                      </h2>
                      {page?.ids.length ? (
                        <ul className="record-list" data-rows="">
                          {page.ids.map((id) => (
                            <li key={id}>
                              <Link data-row="" href={`/records?record=${id}`}>
                                <code>{id}</code>
                                <Icon name="chevron-right" size={15} />
                              </Link>
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <p>{t("records.empty")}</p>
                      )}
                      {page?.next ? (
                        <Link
                          href={`/records?type=${chosen.id}&version=${version.id}&after=${page.next}`}
                        >
                          {t("records.more")}
                        </Link>
                      ) : null}
                      {chosen.sites.length === 0 ? null : (
                        <DraftForm key={version.id} className="form" save={createRecordAction}>
                          <input type="hidden" name="operation" value="create" />
                          <input type="hidden" name="versionId" value={version.id} />
                          <label className="field">
                            <span className="field__label">{t("records.site")}</span>
                            <select className="field__input" name="siteId" required defaultValue="">
                              <option value="">—</option>
                              {chosen.sites.map(({ id, name }) => (
                                <option value={id} key={id}>
                                  {name}
                                </option>
                              ))}
                            </select>
                          </label>
                          <JsonInput
                            name="data"
                            label={t("records.data")}
                            initial="{}"
                            limits={catalog.limits}
                            t={t}
                          />
                          <Submit primary>{t("records.create")}</Submit>
                        </DraftForm>
                      )}
                    </>
                  )}
                </>
              ) : (
                <p>{t("records.archived")}</p>
              )}
            </section>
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
