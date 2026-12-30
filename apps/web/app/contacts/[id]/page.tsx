// SPDX-License-Identifier: AGPL-3.0-only
// The page of one contact (slices S14 to S16): its details, its status with
// the form to change it and the history of its changes (who, when), its email
// addresses and phone numbers, its notes, newest first, with the form to add
// one when the person's roles allow it, its deals, its files with the form to attach one
// and the link to download it, its possible duplicates with the form
// to merge one into it and the merges into it with the form to undo one, and
// the place where plugins add their tabs (CONTACT_SLOTS of @weft/core).
//
// A possible duplicate the person does not see shows only as its site and
// its assignee, as their roles let them learn; never its name or its values.
// That line spends the person's budget of duplicate checks; past it the page
// says the line waits. A merge the person may not undo shows who made it and
// when, never which contact it absorbed; a change of status that came with a
// merged contact says so in the history.
//
// The contact comes from the database as the person of the session may see
// it (read.ts). A contact out of their reach and one that does not exist read
// the same: the page is not found. A field no matching bundle names shows as
// not visible; a status the person may not read is not shown at all. A
// refused form comes back here with the reason only, never with what was
// typed.
import {
  archivedSheets,
  CONTACT_LIMITS,
  CONTACT_NOTE_ADDED_REF,
  CONTACT_SLOTS,
  CONTACT_STATUS_CHANGED_REF,
  CONTACT_WHATSAPP_OPENED_REF,
  type ContactDetail,
  type ContactRelations,
  type ContactStatus,
  consentOptions,
  contactRelationCursor,
  contactRelationSearch,
  metaQueued,
  personalDocuments,
  personRights,
  type ReminderState,
  readSiteRequests,
  webReminderStatuses,
} from "@weft/core";
import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import type { ReactNode } from "react";
import { requestLocale } from "../../../i18n/request";
import { type Translate, translator } from "../../../i18n/translate";
import { SIGN_OUT_PATH } from "../../../lib/access";
import { instanceCompanyId } from "../../../lib/company";
import { badgeClass, statusName, statusOptions } from "../../../lib/contact-statuses";
import {
  CONTACT_DONE,
  CONTACT_ERRORS,
  CONTACTS_PATH,
  channelHref,
  contactInList,
  contactPath,
  hiddenDuplicateLine,
  seenDuplicateLabel,
} from "../../../lib/contacts";
import { businessPool } from "../../../lib/database";
import { errorKey } from "../../../lib/forms";
import { historyFor } from "../../../lib/history";
import { recordedName } from "../../../ui/activity-list";
import { Avatar } from "../../../ui/avatar";
import { ContactPluginTabs } from "../../../ui/contact-plugin-tabs";
import { FormLink } from "../../../ui/form-link";
import { Icon } from "../../../ui/icon";
import { FormError, Input, Select } from "../../../ui/input";
import { command } from "../../../ui/page-commands";
import { RecordAssistant } from "../../../ui/record-assistant";
import { Room } from "../../../ui/room";
import { Submit } from "../../../ui/submit";
import { HistorySection } from "../../history/section";
import { FlowDialog } from "../../plugins/flow-dialog";
import { erasePersonAction } from "../../records/actions";
import { type ContactDealBundle, contactDealsWhenReady } from "../../vendite/deals/available";
import { ContactDeals } from "../../vendite/deals/section";
import { type ContactQuoteBundle, contactQuotesWhenReady } from "../../vendite/quotes/available";
import { ContactQuotes } from "../../vendite/quotes/section";
import {
  createFileLinkAction,
  mergeAction,
  removeFileAction,
  revokeFileCapabilityAction,
  setStatusAction,
  unmergeAction,
} from "../actions";
import { contactCustomFieldsFor } from "../custom/read";
import { ContactCustomFields } from "../custom/section";
import {
  type ContactDuplicatesPart,
  type ContactFilesPart,
  type ContactStatusPart,
  canTakeCardFor,
  readAddressSuggestions,
  readContactActivitiesFor,
  readContactDetailsFor,
  readContactDuplicatesFor,
  readContactFilesFor,
  readContactFor,
  readContactHandoverFor,
  readContactRelationsFor,
  readContactStatusFor,
  readContactSurvivorFor,
  readNeighbours,
  readWhatsappFor,
  viewer,
  whenAvailable,
} from "../read";
import { Activities } from "./activities";
import { ConsentControls } from "./consent";
import { EditContact } from "./edit";
import { FileLinkOnce } from "./files/link";
import { Give, TakeCard } from "./give";
import { ActivityFeed, NoteForm, Upcoming } from "./overview";
import { PersonalDocuments } from "./personal-documents";
import {
  DataHeading,
  RecordDialog,
  RecordMenu,
  type RecordPanel,
  RecordTabs,
  WhatsappLink,
} from "./record-controls";
import { Relations, typeLabel } from "./relations";
import { StuckBookings } from "./site-request";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const t = translator(await requestLocale());
  return { title: `${t("contacts.title")} · Weft` };
}

type Query = Record<string, string | string[] | undefined>;

function Details({
  t,
  contact,
  time,
  query,
  edit,
  give,
}: {
  t: Translate;
  contact: ContactDetail;
  time: Intl.DateTimeFormat;
  query: Query;
  edit: ReactNode;
  give: ReactNode;
}) {
  const hidden = t("contacts.hidden");
  const none = t("contacts.value.none");
  const field = (name: string, value: string | null) =>
    contact.hidden.includes(name) ? hidden : (value ?? none);
  const rows: [string, string][] = [
    [
      t("contacts.field.source"),
      field("source", contact.source === null ? null : t(`contacts.source.${contact.source}`)),
    ],
    [t("contacts.field.site"), contact.siteName ?? hidden],
    [t("contacts.field.assignee"), contact.assigneeName ?? hidden],
    [t("contacts.field.address"), field("address", contact.address)],
    [
      t("contacts.field.createdBy"),
      recordedName(contact.createdByName, contact.createdById === null, t),
    ],
    [t("contacts.field.createdAt"), time.format(contact.createdAt)],
  ];
  const done = errorKey(CONTACT_DONE, query.done);
  const refused = errorKey(CONTACT_ERRORS, query.handover);
  const bothHidden = contact.hidden.includes("email") && contact.hidden.includes("phone");
  return (
    <section
      className="room__section contact__channels"
      id="contact-channels"
      aria-labelledby="contact-details"
    >
      <div className="record-heading">
        <h2 className="room__heading" id="contact-details">
          <DataHeading label={t("contacts.data")} />
        </h2>
        {edit}
      </div>
      {done === "handed_over" || done === "taken" || done === "corrected" ? (
        <p className="form__notice" role="status">
          {t(`contacts.done.${done}`)}{" "}
          {done === "corrected" ? <a href="#record-history">{t("contacts.history")}</a> : null}
        </p>
      ) : null}
      <FormError
        text={
          query.handover === "take_stays"
            ? t("contacts.take.stays")
            : refused &&
              t(`contacts.error.${refused}`, {
                ...CONTACT_LIMITS,
                person: contact.assigneeName ?? hidden,
              })
        }
      />
      {!contact.channels.length ? (
        <p className="room__text">{bothHidden ? hidden : t("contacts.channels.empty")}</p>
      ) : null}
      <dl className="contact__reach">
        {contact.channels.map((channel) => (
          <div key={channel.id} className={`contact__detail channel channel--${channel.kind}`}>
            <dt>{t(`contacts.field.${channel.kind}`)}</dt>
            <dd>
              <a href={channelHref(channel)}>{channel.value}</a>
            </dd>
          </div>
        ))}
      </dl>
      <dl className="contact__details" id="contact-fields">
        {rows.map(([label, value]) => (
          <div key={label} className="contact__detail">
            <dt>{label}</dt>
            <dd>
              {label === t("contacts.field.assignee") && contact.assigneeName ? (
                <Avatar name={contact.assigneeName} />
              ) : null}
              {value}
            </dd>
          </div>
        ))}
      </dl>
      {give}
    </section>
  );
}

function RelatedContacts({ t, view }: { t: Translate; view: ContactRelations }) {
  return (
    <section className="room__section related-contacts" aria-labelledby="related-heading">
      <h2 className="room__heading" id="related-heading">
        <a href="#relations">
          {t("contacts.relations")}
          <Icon name="chevron-right" size={14} />
        </a>
      </h2>
      {view.relations.length ? (
        <ul>
          {view.relations.slice(0, 5).map((relation) => (
            <li key={relation.id}>
              <Avatar name={relation.name} />
              <a href={contactPath(relation.id)}>{relation.name ?? t("contacts.hidden")}</a>
              <span>{typeLabel(t, relation.type, relation.direction)}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="room__text">{t("contacts.relations.empty")}</p>
      )}
    </section>
  );
}

function Breadcrumb({
  t,
  name,
  neighbours,
}: {
  t: Translate;
  name: string;
  neighbours: Awaited<ReturnType<typeof readNeighbours>>;
}) {
  const back = neighbours?.back ?? CONTACTS_PATH;
  function neighbour(id: string | null, previous: boolean) {
    const title = t(previous ? "contacts.preview.previous" : "contacts.preview.next");
    const key = previous ? "K" : "J";
    const icon = <Icon name={previous ? "chevron-left" : "chevron-right"} size={15} />;
    return (
      <>
        {id ? (
          <a
            className="button"
            aria-label={title}
            href={contactInList(id, back)}
            {...command(previous ? "previous" : "next", title, key)}
          >
            {icon}
          </a>
        ) : (
          <span className="button" aria-disabled="true" aria-hidden="true">
            {icon}
          </span>
        )}
        <span className="keys" aria-hidden="true">
          <kbd>{key}</kbd>
        </span>
      </>
    );
  }
  return (
    <nav className="record-breadcrumb" aria-label={t("contacts.title")}>
      <a href={back} aria-label={t("contacts.back")}>
        <Icon name="chevron-left" size={18} />
        {t("contacts.title")}
      </a>
      <span aria-hidden="true">/</span>
      <strong aria-current="page">{name}</strong>
      {neighbours?.position ? (
        <div className="contact-pager">
          <span>
            {t("contacts.page.position", {
              position: neighbours.position,
              total: neighbours.total,
            })}
          </span>
          {neighbour(neighbours.before, true)}
          {neighbour(neighbours.after, false)}
        </div>
      ) : null}
    </nav>
  );
}

/** A status as a badge with its name, or the hidden mark for one the list does not hold. */
function StatusBadge({ t, status }: { t: Translate; status: ContactStatus | undefined }) {
  if (status === undefined) return <span>{t("contacts.hidden")}</span>;
  return <span className={badgeClass(status.colour)}>{statusName(t, status)}</span>;
}

function Status({
  t,
  contactId,
  back,
  part,
  time,
  query,
}: {
  t: Translate;
  contactId: string;
  back: string;
  part: ContactStatusPart;
  time: Intl.DateTimeFormat;
  query: Query;
}) {
  const { view, statuses } = part;
  const byId = new Map(statuses.map((status) => [status.id, status]));
  const name = (id: string) => {
    const status = byId.get(id);
    return status === undefined ? t("contacts.hidden") : statusName(t, status);
  };
  const current = byId.get(view.statusId);
  // The form of this section answers with its own parameter, so a refused
  // note and a refused status never show in each other's place.
  const done = errorKey(CONTACT_DONE, query.done) === "status";
  const error = errorKey(CONTACT_ERRORS, query.status);
  return (
    <section className="room__section" id="status" aria-labelledby="contact-status">
      <h2 className="room__heading" id="contact-status">
        {t("contacts.status")}
      </h2>
      {done ? (
        <p className="form__notice" role="status">
          {t("contacts.done.status")}
        </p>
      ) : null}
      <p className="room__text contact__status" data-testid="contact-status">
        <StatusBadge t={t} status={current} />
      </p>
      {/* Outside the form: a refusal shows also to whom the page offers no form. */}
      <FormError
        text={error === undefined ? undefined : t(`contacts.error.${error}`, CONTACT_LIMITS)}
      />
      {view.canSet ? (
        <form className="form form--inline" action={setStatusAction} data-quick-submit="">
          <input type="hidden" name="contact" value={contactId} />
          <input type="hidden" name="return" value={back} />
          <Select
            name="status"
            label={t("contacts.status.new")}
            defaultValue={view.statusId}
            options={statusOptions(t, statuses)}
          />
          <Input
            name="deadline"
            label={t("agenda.deadline")}
            type="datetime-local"
            autoComplete="off"
            required={false}
          />
          <Submit label={t("contacts.status.submit")} />
        </form>
      ) : null}
      <h3 className="room__heading">{t("contacts.status.history")}</h3>
      {view.history.length === 0 ? (
        <p className="room__text">{t("contacts.status.history.empty")}</p>
      ) : (
        <ul className="status__history" data-testid="status-history">
          {view.history.map((change) => (
            <li key={change.id}>
              {t(
                change.merged ? "contacts.status.history.merged" : "contacts.status.history.item",
                {
                  from: name(change.fromStatusId),
                  to: name(change.toStatusId),
                  author: recordedName(change.changedByName, change.changedById === null, t),
                  date: time.format(change.changedAt),
                },
              )}
              {change.imported ? ` · ${t("agenda.imported")}` : null}
              {change.deadline ? (
                <>
                  {" "}
                  · {t("agenda.due")}{" "}
                  <time dateTime={change.deadline.toISOString()}>
                    {time.format(change.deadline)}
                  </time>
                </>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Notes({
  t,
  contact,
  time,
  query,
}: {
  t: Translate;
  contact: ContactDetail;
  time: Intl.DateTimeFormat;
  query: Query;
}) {
  const done = errorKey(CONTACT_DONE, query.done);
  const error = errorKey(CONTACT_ERRORS, query.error);
  return (
    <section className="room__section" id="notes" tabIndex={-1} aria-labelledby="contact-notes">
      <h2 className="room__heading" id="contact-notes">
        {t("contacts.notes")}
      </h2>
      {done === "noted" ? (
        <p className="form__notice" role="status">
          {t("contacts.done.noted")}
        </p>
      ) : null}
      <FormError
        text={error === undefined ? undefined : t(`contacts.error.${error}`, CONTACT_LIMITS)}
      />
      {contact.hidden.includes("notes") ? (
        <p className="room__text">{t("contacts.hidden")}</p>
      ) : contact.notes.length === 0 ? (
        <p className="room__text">{t("contacts.notes.empty")}</p>
      ) : (
        <ul className="notes">
          {contact.notes.map((note) => (
            <li key={note.id} className="notes__item">
              <Avatar name={note.authorName} />
              <div>
                <p className="notes__meta">
                  {t("contacts.notes.by", {
                    author: recordedName(note.authorName, note.authorId === null, t),
                    date: time.format(note.createdAt),
                  })}
                </p>
                <p className="notes__body">{note.body}</p>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Files({
  t,
  contactId,
  part,
  time,
  query,
}: {
  t: Translate;
  contactId: string;
  part: ContactFilesPart;
  time: Intl.DateTimeFormat;
  query: Query;
}) {
  if (!part.available) {
    return (
      <section className="room__section" id="files" tabIndex={-1} aria-labelledby="contact-files">
        <h2 className="room__heading" id="contact-files">
          {t("contacts.files")}
        </h2>
        <p className="room__text">{t("contacts.files.unavailable")}</p>
      </section>
    );
  }
  const done = errorKey(CONTACT_DONE, query.done);
  const error = errorKey(CONTACT_ERRORS, query.fileError);
  const notice =
    done === "attached" || done === "linked" || done === "removed" || done === "revoked"
      ? done
      : undefined;
  const linked = typeof query.linked === "string" ? query.linked : undefined;
  return (
    <section className="room__section" id="files" tabIndex={-1} aria-labelledby="contact-files">
      <h2 className="room__heading" id="contact-files">
        {t("contacts.files")}
      </h2>
      {notice === undefined ? null : (
        <p className="form__notice" role="status">
          {t(`contacts.done.${notice}`)}
        </p>
      )}
      <FormError text={error === undefined ? undefined : t(`contacts.error.${error}`)} />
      {part.rows.length === 0 ? (
        <p className="room__text">{t("contacts.files.empty")}</p>
      ) : (
        <ul className="notes">
          {part.rows.map((file) => (
            <li key={file.id} className="notes__item">
              <p className="notes__body">{file.displayName}</p>
              <p className="notes__meta">{time.format(file.addedAt)}</p>
              {done === "linked" && linked === file.id ? (
                <FileLinkOnce
                  contactId={contactId}
                  fileId={file.id}
                  label={t("contacts.files.once")}
                />
              ) : null}
              {part.canAttach ? (
                <form className="form form--inline" action={createFileLinkAction}>
                  <input type="hidden" name="contact" value={contactId} />
                  <input type="hidden" name="file" value={file.id} />
                  <button type="submit" className="button">
                    {t("contacts.files.link")}
                  </button>
                </form>
              ) : null}
              {part.links
                .filter((link) => link.fileId === file.id)
                .map((link) => (
                  <form
                    key={link.id}
                    className="form form--inline"
                    action={revokeFileCapabilityAction}
                  >
                    <input type="hidden" name="contact" value={contactId} />
                    <input type="hidden" name="file" value={file.id} />
                    <input type="hidden" name="capability" value={link.id} />
                    <p className="notes__meta">
                      {t("contacts.files.expires", { date: time.format(link.expiresAt) })}
                    </p>
                    {part.canAttach ? (
                      <button type="submit" className="button">
                        {t("contacts.files.revoke")}
                      </button>
                    ) : null}
                  </form>
                ))}
              {part.canAttach ? (
                <form className="form form--inline" action={removeFileAction}>
                  <input type="hidden" name="contact" value={contactId} />
                  <input type="hidden" name="file" value={file.id} />
                  <button type="submit" className="button">
                    {t("contacts.files.remove")}
                  </button>
                </form>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {part.canAttach ? (
        <form
          className="form"
          method="post"
          action={`${contactPath(contactId)}/files`}
          encType="multipart/form-data"
        >
          <div className="field">
            <label className="field__label" htmlFor="contact-file">
              {t("contacts.files.choose")}
            </label>
            <input
              id="contact-file"
              className="field__input"
              type="file"
              name="file"
              accept=".pdf,.png,.jpg,.jpeg"
              required
              aria-describedby="contact-file-hint"
            />
            <p className="field__hint" id="contact-file-hint">
              {t("contacts.files.hint")}
            </p>
          </div>
          <button type="submit" className="button button--primary">
            {t("contacts.files.submit")}
          </button>
        </form>
      ) : null}
    </section>
  );
}

function Duplicates({
  t,
  contactId,
  part,
  time,
  query,
}: {
  t: Translate;
  contactId: string;
  part: ContactDuplicatesPart;
  time: Intl.DateTimeFormat;
  query: Query;
}) {
  const { duplicates, merges, ownSites } = part;
  const done = errorKey(CONTACT_DONE, query.done);
  const error = errorKey(CONTACT_ERRORS, query.merge);
  const notice = done === "merged" || done === "unmerged" ? done : undefined;
  const empty =
    duplicates.seen.length === 0 && duplicates.elsewhere === null && !duplicates.limited;
  if (empty && merges.length === 0 && notice === undefined && error === undefined) return null;
  return (
    <section
      className="room__section"
      id="duplicates"
      tabIndex={-1}
      aria-labelledby="contact-duplicates"
    >
      <h2 className="room__heading" id="contact-duplicates">
        <Icon name="users" />
        {t("contacts.duplicates")}
      </h2>
      {notice === undefined ? null : (
        <p className="form__notice" role="status">
          {t(`contacts.done.${notice}`)}
        </p>
      )}
      <FormError
        text={error === undefined ? undefined : t(`contacts.error.${error}`, CONTACT_LIMITS)}
      />
      {duplicates.seen.some((seen) => seen.canMerge) ? (
        <p className="room__text">{t("contacts.duplicates.merge.hint")}</p>
      ) : null}
      {duplicates.seen.length === 0 ? null : (
        <ul className="duplicates__list" data-testid="contact-duplicates">
          {duplicates.seen.map((seen) => (
            <li key={seen.id} className="duplicates__item">
              <a href={contactPath(seen.id)}>{seenDuplicateLabel(t, seen)}</a>
              {seen.mergeProblem ? (
                <span className="field__hint">{t(`contacts.error.${seen.mergeProblem}`)}</span>
              ) : null}
              {seen.canMerge ? (
                <form className="form form--inline" action={mergeAction}>
                  <input type="hidden" name="contact" value={contactId} />
                  <input type="hidden" name="absorbed" value={seen.id} />
                  <button type="submit" className="button">
                    <Icon name="link" size={15} />
                    {t("contacts.duplicates.merge")}
                  </button>
                </form>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {duplicates.elsewhere === null ? null : (
        <p className="room__text" data-testid="contact-duplicate-hidden">
          {hiddenDuplicateLine(t, duplicates.elsewhere, ownSites)}
        </p>
      )}
      {duplicates.limited ? (
        <p className="room__text" data-testid="contact-duplicate-limited">
          {t("contacts.duplicates.page.limited")}
        </p>
      ) : null}
      {merges.length === 0 ? null : (
        <>
          <h3 className="room__heading" id="merges">
            {t("contacts.merges")}
          </h3>
          <ul className="duplicates__list" data-testid="contact-merges">
            {merges.map((merge) => (
              <li
                key={merge.absorbedId ?? merge.mergedAt.toISOString()}
                className="duplicates__item"
              >
                {merge.absorbedId === null
                  ? t("contacts.merges.item.hidden", {
                      author: merge.mergedByName ?? t("contacts.hidden"),
                      date: time.format(merge.mergedAt),
                    })
                  : t("contacts.merges.item", {
                      name: merge.absorbedName ?? t("contacts.hidden"),
                      author: merge.mergedByName ?? t("contacts.hidden"),
                      date: time.format(merge.mergedAt),
                    })}
                {merge.canUndo && merge.absorbedId !== null ? (
                  <form className="form form--inline" action={unmergeAction}>
                    <input type="hidden" name="contact" value={contactId} />
                    <input type="hidden" name="absorbed" value={merge.absorbedId} />
                    <button type="submit" className="button">
                      <Icon name="undo" size={15} />
                      {t("contacts.merges.undo")}
                    </button>
                  </form>
                ) : null}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

export default async function ContactPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams?: Promise<Query>;
}) {
  const locale = await requestLocale();
  const t = translator(locale);
  const { id } = await params;
  const query = (await searchParams) ?? {};
  const person = await viewer();
  if (person === undefined) notFound();
  const contact = await readContactFor(person, id);
  if (contact === null) {
    // The page may have been open while someone merged the contact.
    const survivor = await readContactSurvivorFor(person, id);
    if (survivor === null) notFound();
    redirect(`${contactPath(survivor)}?merged=${id.toLowerCase()}`);
  }
  // Only a real merge into this contact brings the draft of the other one here.
  const merged = contactRelationCursor(query.merged);
  const absorbed =
    merged && (await readContactSurvivorFor(person, merged)) === contact.id ? merged : null;
  const relatedSearch = contactRelationSearch(query.relatedSearch);
  const relationAfter = contactRelationCursor(query.relationAfter);
  const activityAfter = contactRelationCursor(query.activityAfter);
  const giveTo = contactRelationCursor(query.giveTo);
  const peoplePrefix = contactRelationSearch(query.assigneePrefix);
  // Pagination belongs to its panel. Keep Overview and the tab counts on the
  // first bounded page, reusing the same read on an ordinary visit.
  const relationPage = readContactRelationsFor(person, contact.id, relatedSearch, relationAfter);
  const activityPage = readContactActivitiesFor(person, contact.id, activityAfter, peoplePrefix);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const dealRead: Promise<ContactDealBundle | null> =
    pool === undefined || companyId === undefined
      ? Promise.resolve(null)
      : contactDealsWhenReady(pool, companyId, person, contact.id);
  const quoteRead: Promise<ContactQuoteBundle | null> =
    pool === undefined || companyId === undefined
      ? Promise.resolve(null)
      : contactQuotesWhenReady(pool, companyId, person, contact.id);
  const [
    status,
    duplicates,
    relations,
    activities,
    history,
    customFields,
    files,
    neighbours,
    firstRelations,
    firstActivities,
    loadedDeals,
    loadedQuotes,
    consents,
    handover,
    canTake,
    details,
    suggest,
    documents,
    siteRequests,
    whatsapp,
  ] = await Promise.all([
    readContactStatusFor(person, contact.id),
    readContactDuplicatesFor(person, contact.id),
    relationPage,
    activityPage,
    historyFor(person, "contact", contact.id, query.historyAfter),
    contactCustomFieldsFor(person, contact.id),
    readContactFilesFor(person, contact.id),
    readNeighbours(person, contact.id, query.from),
    relationAfter ? readContactRelationsFor(person, contact.id, "", null) : relationPage,
    activityAfter ? readContactActivitiesFor(person, contact.id, null, "") : activityPage,
    dealRead,
    quoteRead,
    pool && companyId ? consentOptions(pool, companyId, person, contact.id).catch(() => []) : [],
    readContactHandoverFor(person, contact.id, giveTo),
    contact.assigneeId !== person.id && canTakeCardFor(person, contact.id),
    readContactDetailsFor(person, contact.id),
    readAddressSuggestions(person),
    pool && companyId ? personalDocuments(pool, companyId, person, contact.id).catch(() => []) : [],
    pool && companyId
      ? whenAvailable("web_requests_for", () =>
          readSiteRequests(pool, companyId, person, contact.id),
        )
      : undefined,
    readWhatsappFor(person, contact),
  ]);
  const dealBundle = loadedDeals;
  const quoteBundle = loadedQuotes;
  // The WhatsApp reminder of each listed meeting and call, for people who can open it.
  const reminders: Record<string, ReminderState> =
    pool && companyId && activities
      ? await webReminderStatuses(
          { business: pool, companyId, actor: person },
          "activity",
          activities.rows
            .filter((row) => row.kind === "meeting" || row.kind === "call")
            .map((row) => row.id),
        ).catch(() => ({}))
      : {};
  // With the time zone of the server beside it, as elsewhere in the app.
  const time = new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  });
  const name = contact.name ?? t("contacts.hidden");
  const headerStatus =
    status === null ? undefined : status.statuses.find((item) => item.id === status.view.statusId);
  const email = contact.channels.find((channel) => channel.kind === "email");
  const phone = contact.channels.find((channel) => channel.kind === "phone");
  const whatsappContent = (
    <>
      <Icon name="message" size={16} />
      WhatsApp
      <span className="keys" aria-hidden="true">
        <kbd>W</kbd>
      </span>
    </>
  );
  const done = errorKey(CONTACT_DONE, query.done);
  const back = neighbours?.back ?? CONTACTS_PATH;
  const now = new Date();
  const queued =
    pool &&
    companyId &&
    (await metaQueued({ business: pool, companyId, actor: person }, contact.id));
  const rights =
    contact.kind === "person" &&
    contact.assigneeId === person.id &&
    pool &&
    companyId &&
    (await personRights(pool, companyId, person, contact.id, "check"));
  const calendarCopies = rights && "calendarCopies" in rights ? rights.calendarCopies : 0;
  const personContacts = rights && "contacts" in rights ? (rights.contacts ?? 1) : 1;
  const panels: RecordPanel[] = [
    {
      id: "overview",
      name: t("contacts.overview"),
      content: (
        <>
          {queued && (
            <a className="button" href={"/settings#queue-" + contact.id}>
              {locale === "it" ? "Da assegnare" : "Awaiting assignment"}
            </a>
          )}
          {done === "created" ? (
            <p className="form__notice record-notice" role="status">
              {t("contacts.done.created")}
            </p>
          ) : null}
          <div className="contact" id="overview">
            <div className="contact__work">
              {firstActivities ? (
                <Upcoming locale={locale} activities={firstActivities} now={now} back={back} />
              ) : null}
              <RecordAssistant key={contact.id} contact={contact.id} locale={locale} />
              <StuckBookings
                locale={locale}
                contact={contact.id}
                requests={siteRequests ?? []}
                people={firstActivities?.canAdd ? firstActivities.assignees : []}
                query={query}
              />
              {contact.canNote ? (
                <NoteForm locale={locale} contact={contact.id} back={back} />
              ) : null}
              {rights ? (
                <section>
                  {query.rights === "review" || query.rights === "progress" ? (
                    <p role="status">
                      {t(`rights.${query.rights}`)}{" "}
                      {calendarCopies > 0 && (
                        <strong>{t("rights.calendarCopies", { count: calendarCopies })} </strong>
                      )}
                      <a href="/records#privacy">{t("rights.pending")}</a>
                    </p>
                  ) : null}
                  <details open={query.rights !== undefined}>
                    <summary>{t("rights.title")}</summary>
                    <p>{t("rights.scope")}</p>
                    <div className="rights-files">
                      <a className="button" download href={`/records/export?subject=${contact.id}`}>
                        {t("rights.export")}
                      </a>
                      <a
                        className="button"
                        download
                        href={`/records/export?subject=${contact.id}&format=txt`}
                      >
                        {t("rights.exportText")}
                      </a>
                    </div>
                    <p>{t("rights.exportTextHint")}</p>
                    <form action={erasePersonAction} className="form">
                      <input type="hidden" name="subject" value={contact.id} />
                      {!!calendarCopies && (
                        <p>{t("rights.calendarCopies", { count: calendarCopies })}</p>
                      )}
                      <p>{t("rights.eraseScope")}</p>
                      {personContacts > 1 && (
                        <>
                          <input type="hidden" name="contacts" value={personContacts} />
                          <p>{t("rights.contacts", { count: personContacts })}</p>
                        </>
                      )}
                      <label>
                        <input required name="confirm" type="checkbox" value="yes" />{" "}
                        {t("rights.confirm")}
                      </label>
                      <button className="button" type="submit">
                        {t("rights.erase")}
                      </button>
                    </form>
                  </details>
                </section>
              ) : null}
              <ActivityFeed
                locale={locale}
                contact={contact}
                activities={firstActivities ?? null}
                status={status}
                files={files ?? null}
                requests={siteRequests ?? []}
                now={now}
              />
              <PersonalDocuments
                locale={locale}
                contact={contact.id}
                documents={documents}
                time={time}
              />
              <section id="contact-plugins" tabIndex={-1} aria-label={t("contacts.plugins")}>
                {pool &&
                  companyId &&
                  (await archivedSheets(pool, companyId, person, contact.id)).map((item) => (
                    <FlowDialog
                      key={item.id}
                      locale={locale}
                      generation={item.generation}
                      pluginId={item.pluginId}
                      target={{ slot: "archive", contact: contact.id, sheet: item.id }}
                      content={{
                        title: {
                          it: item.title.it + " · " + item.number,
                          en: item.title.en + " · " + item.number,
                        },
                        messages: { en: {}, it: {} },
                        blocks: [],
                      }}
                    />
                  ))}
                {CONTACT_SLOTS.map((slot) => (
                  <ContactPluginTabs
                    key={`${contact.id}:${slot}`}
                    contactId={contact.id}
                    slot={slot}
                    locale={locale}
                  />
                ))}
              </section>
            </div>
            <aside className="contact__facts" aria-label={t("contacts.details")}>
              <Details
                t={t}
                contact={contact}
                time={time}
                query={query}
                edit={
                  details ? (
                    <EditContact
                      t={t}
                      contact={contact}
                      open={details}
                      suggest={suggest}
                      back={back}
                    />
                  ) : null
                }
                give={
                  <>
                    {" "}
                    {canTake ? (
                      <TakeCard t={t} contact={contact.id} from={contact.assigneeId} back={back} />
                    ) : null}
                    {handover ? (
                      <Give t={t} contact={contact.id} back={back} view={handover} to={giveTo} />
                    ) : null}
                  </>
                }
              />
              {duplicates && duplicates.duplicates.seen.length > 0 ? (
                <a className="duplicates-jump" href="#duplicates">
                  <Icon name="users" size={15} />
                  {t("contacts.duplicates.review")}
                  <Icon name="chevron-down" size={15} />
                </a>
              ) : null}
              {consents.map((option) => (
                <ConsentControls
                  key={option.plugin + option.purpose}
                  subject={contact.id}
                  option={option}
                  family={firstRelations?.relations ?? []}
                  locale={locale}
                />
              ))}
              {firstRelations ? <RelatedContacts t={t} view={firstRelations} /> : null}
              {duplicates ? (
                <Duplicates
                  t={t}
                  contactId={contact.id}
                  part={duplicates}
                  time={time}
                  query={query}
                />
              ) : null}
              <ContactCustomFields
                person={person.id}
                contact={contact.id}
                absorbed={absorbed}
                locale={locale}
                view={customFields}
              />
            </aside>
          </div>
        </>
      ),
    },
  ];
  if (activities && firstActivities)
    panels.push({
      id: "activities",
      name: t("agenda.list"),
      count: `${firstActivities.rows.length}${firstActivities.next ? "+" : ""}`,
      content: (
        <Activities
          t={t}
          locale={locale}
          contact={contact.id}
          view={activities}
          reminders={reminders}
          done={query.done}
          callback={query.callback === "1"}
          error={query.activity}
          peoplePrefix={peoplePrefix}
          undo={contactRelationCursor(query.taskUndo)}
          query={query}
          now={now}
        />
      ),
    });
  panels.push(
    {
      id: "notes",
      name: t("contacts.notes"),
      ...(contact.hidden.includes("notes") ? {} : { count: String(contact.notes.length) }),
      content: <Notes t={t} contact={contact} time={time} query={query} />,
    },
    {
      id: "files",
      name: t("contacts.files"),
      ...(files?.available ? { count: String(files.rows.length) } : {}),
      content: (
        <Files
          t={t}
          contactId={contact.id}
          part={files ?? { available: false, rows: [], links: [], canAttach: false }}
          time={time}
          query={query}
        />
      ),
    },
  );
  if (relations && firstRelations)
    panels.push({
      id: "relations",
      name: t("contacts.relations"),
      count: `${firstRelations.relations.length}${firstRelations.next ? "+" : ""}`,
      content: (
        <Relations
          t={t}
          contactId={contact.id}
          view={relations}
          search={relatedSearch}
          after={relationAfter}
          done={query.done}
          error={query.relation}
        />
      ),
    });
  if (dealBundle?.canRead)
    panels.push({
      id: "deals",
      name: t("contacts.deals"),
      count: String(dealBundle.deals.length),
      content: (
        <ContactDeals
          t={t}
          contactId={contact.id}
          deals={dealBundle.deals}
          stages={dealBundle.stages}
          canCreate={dealBundle.canCreate}
          notice={query.deal}
        />
      ),
    });
  if (quoteBundle?.canRead)
    panels.push({
      id: "quotes",
      name: t("contacts.quotes"),
      count: String(quoteBundle.quotes.length),
      content: (
        <ContactQuotes
          t={t}
          contactId={contact.id}
          quotes={quoteBundle.quotes}
          deals={quoteBundle.deals}
          canCreate={quoteBundle.canCreate}
          rule={quoteBundle.rule}
          includedOnly={quoteBundle.includedOnly}
          writable={quoteBundle.writable}
          notice={query.quote}
        />
      ),
    });
  if (history)
    panels.push({
      id: "record-history",
      name: t("contacts.record.history"),
      content: (
        <HistorySection
          t={t}
          locale={locale}
          kind="contact"
          id={contact.id}
          history={history}
          answer={query.historyAnswer}
        />
      ),
    });
  const selected =
    done === "noted" || query.error
      ? "notes"
      : done === "attached" ||
          done === "linked" ||
          done === "removed" ||
          done === "revoked" ||
          query.fileError
        ? "files"
        : query.callback === "1" ||
            query.done === "activity" ||
            query.done === "task" ||
            query.done === "appointment" ||
            query.activity ||
            query.activityAfter ||
            query.assigneePrefix
          ? "activities"
          : done === "relation" || query.relation || query.relatedSearch || query.relationAfter
            ? "relations"
            : query.historyAfter || query.historyAnswer
              ? "record-history"
              : query.quote
                ? "quotes"
                : query.deal
                  ? "deals"
                  : "overview";
  const initial = panels.find((panel) => panel.id === selected)?.id ?? "overview";
  return (
    <Room
      variant="record"
      title={name}
      intro={
        <>
          <Icon name={contact.kind === "person" ? "person" : "building"} size={14} />
          {t(`contacts.kind.${contact.kind}`)}
          {contact.source ? <> · {t(`contacts.source.${contact.source}`)}</> : null}
          {contact.siteName ? (
            <>
              {" "}
              · <Icon name="pin" size={14} />
              {contact.siteName}
            </>
          ) : null}
        </>
      }
      before={<Breadcrumb t={t} name={name} neighbours={neighbours} />}
      leading={<Avatar name={contact.name} company={contact.kind === "company"} />}
      titleAside={
        status ? (
          <RecordDialog
            id="status"
            label={t(status.view.canSet ? "contacts.status.submit" : "contacts.status.history")}
            close={t("shell.shortcuts.close")}
            {...(status.view.canSet
              ? { shortcut: "S", reference: CONTACT_STATUS_CHANGED_REF }
              : {})}
            show={done === "status" || query.status !== undefined}
            trigger={<StatusBadge t={t} status={headerStatus} />}
          >
            <Status
              t={t}
              contactId={contact.id}
              part={status}
              time={time}
              query={query}
              back={back}
            />
          </RecordDialog>
        ) : null
      }
      actions={
        <div className="contact__actions">
          {phone ? (
            <a
              className="button"
              href={channelHref(phone)}
              {...command("call", t("contacts.call"), "C")}
            >
              <Icon name="phone" size={16} />
              {t("contacts.call")}
              <span className="keys" aria-hidden="true">
                <kbd>C</kbd>
              </span>
            </a>
          ) : null}
          {whatsapp.inbox ? (
            <a className="button" href={whatsapp.inbox} {...command("whatsapp", "WhatsApp", "W")}>
              {whatsappContent}
            </a>
          ) : whatsapp.app ? (
            <WhatsappLink
              contactId={contact.id}
              className="button"
              href={whatsapp.app}
              {...command("whatsapp", "WhatsApp", "W", CONTACT_WHATSAPP_OPENED_REF)}
            >
              {whatsappContent}
            </WhatsappLink>
          ) : null}
          {email ? (
            <a
              className="button"
              href={channelHref(email)}
              {...command("email", t("contacts.field.email"), "M")}
            >
              <Icon name="mail" size={16} />
              {t("contacts.field.email")}
              <span className="keys" aria-hidden="true">
                <kbd>M</kbd>
              </span>
            </a>
          ) : null}
          {activities?.canAdd ? (
            <FormLink
              action="schedule"
              shortcut="T"
              label={t("agenda.list")}
              title={t("activities.schedule")}
            />
          ) : null}
          {contact.canNote ? (
            <FormLink
              action="note"
              shortcut="N"
              label={t("contacts.quick.note")}
              title={t("contacts.notes.body")}
              reference={CONTACT_NOTE_ADDED_REF}
            />
          ) : null}
          <RecordMenu
            label={t("contacts.more")}
            plugins={t("contacts.plugins")}
            workspace={{
              home: t("nav.home"),
              search: t("shell.search"),
              help: t("shell.shortcuts.heading"),
              exit: (
                <form method="post" action={SIGN_OUT_PATH}>
                  <button type="submit" aria-label={t("twoFactor.signOut")}>
                    <Icon name="exit" />
                    {t("twoFactor.signOut")}
                  </button>
                </form>
              ),
            }}
            status={status?.view.canSet ? t("contacts.status.submit") : null}
            edit={details ? t("contacts.edit.title") : null}
            prefix={
              whatsapp.prefix && details?.fields.includes("phone")
                ? t("contacts.whatsapp.prefix")
                : null
            }
            whatsapp={
              whatsapp.inbox && whatsapp.app
                ? {
                    contactId: contact.id,
                    href: whatsapp.app,
                    label: t("contacts.whatsapp.app"),
                  }
                : null
            }
            give={handover ? t("contacts.give") : null}
          />
        </div>
      }
    >
      <RecordTabs label={t("contacts.navigate")} panels={panels} initial={initial} />
    </Room>
  );
}
