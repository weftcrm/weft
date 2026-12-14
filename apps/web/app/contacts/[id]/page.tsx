// SPDX-License-Identifier: AGPL-3.0-only
// The page of one contact (slices S14 to S16): its details, its status with
// the form to change it and the history of its changes (who, when), its email
// addresses and phone numbers, its notes, newest first, with the form to add
// one when the person's roles allow it, its files with the form to attach one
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
  CONTACT_LIMITS,
  CONTACT_NOTE_ADDED_REF,
  CONTACT_SLOTS,
  CONTACT_STATUS_CHANGED_REF,
  type ContactDetail,
  type ContactStatus,
  contactRelationCursor,
  contactRelationSearch,
} from "@weft/core";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { requestLocale } from "../../../i18n/request";
import { type Translate, translator } from "../../../i18n/translate";
import { badgeClass, statusName, statusOptions } from "../../../lib/contact-statuses";
import {
  CONTACT_DONE,
  CONTACT_ERRORS,
  CONTACTS_PATH,
  channelHref,
  contactPath,
  hiddenDuplicateLine,
  seenDuplicateLabel,
} from "../../../lib/contacts";
import { errorKey } from "../../../lib/forms";
import { historyFor } from "../../../lib/history";
import { Avatar } from "../../../ui/avatar";
import { ContactPluginTabs } from "../../../ui/contact-plugin-tabs";
import { FormLink } from "../../../ui/form-link";
import { Icon } from "../../../ui/icon";
import { FormError, Input, Select, TextArea } from "../../../ui/input";
import { command } from "../../../ui/page-commands";
import { Room } from "../../../ui/room";
import { Submit } from "../../../ui/submit";
import { changePhoneAction } from "../../history/actions";
import { HistorySection } from "../../history/section";
import {
  addNoteAction,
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
  readContactActivitiesFor,
  readContactDuplicatesFor,
  readContactFilesFor,
  readContactFor,
  readContactRelationsFor,
  readContactStatusFor,
  viewer,
} from "../read";
import { Activities } from "./activities";
import { FileLinkOnce } from "./files/link";
import { Relations } from "./relations";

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
}: {
  t: Translate;
  contact: ContactDetail;
  time: Intl.DateTimeFormat;
}) {
  const hidden = t("contacts.hidden");
  const none = t("contacts.value.none");
  const field = (name: string, value: string | null) =>
    contact.hidden.includes(name) ? hidden : (value ?? none);
  const rows: [string, string][] = [
    [t("contacts.field.kind"), t(`contacts.kind.${contact.kind}`)],
    [
      t("contacts.field.source"),
      field("source", contact.source === null ? null : t(`contacts.source.${contact.source}`)),
    ],
    [t("contacts.field.site"), contact.siteName ?? hidden],
    [t("contacts.field.assignee"), contact.assigneeName ?? hidden],
    [t("contacts.field.address"), field("address", contact.address)],
    [t("contacts.field.createdBy"), contact.createdByName ?? hidden],
    [t("contacts.field.createdAt"), time.format(contact.createdAt)],
  ];
  return (
    <section className="room__section" aria-labelledby="contact-details">
      <h2 className="room__heading" id="contact-details">
        {t("contacts.details")}
      </h2>
      <dl className="contact__details">
        {rows.map(([label, value]) => (
          <div key={label} className="contact__detail">
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </section>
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
  part,
  time,
  query,
}: {
  t: Translate;
  contactId: string;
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
        <form
          className="form form--inline"
          action={setStatusAction}
          data-quick-submit=""
          {...command("status", t("contacts.status.submit"), "S", CONTACT_STATUS_CHANGED_REF)}
        >
          <input type="hidden" name="contact" value={contactId} />
          <Select
            name="status"
            label={t("contacts.status.new")}
            defaultValue={view.statusId}
            options={statusOptions(t, statuses)}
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
                  author: change.changedByName ?? t("contacts.hidden"),
                  date: time.format(change.changedAt),
                },
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Channels({
  t,
  contact,
  canEditPhone,
  answer,
}: {
  t: Translate;
  contact: ContactDetail;
  canEditPhone: boolean;
  answer: unknown;
}) {
  const result = errorKey(["saved", "denied", "phone"], answer);
  const bothHidden = contact.hidden.includes("email") && contact.hidden.includes("phone");
  return (
    <section className="room__section contact__channels" aria-labelledby="contact-channels">
      <h2 className="room__heading" id="contact-channels">
        {t("contacts.channels")}
      </h2>
      {result ? (
        <p
          className={result === "saved" ? "form__notice" : "form__error"}
          role={result === "saved" ? "status" : "alert"}
        >
          {t(`history.phone.${result}`)}
          {result === "saved" ? (
            <>
              {" "}
              <a href="#record-history">{t("contacts.history")}</a>
            </>
          ) : null}
        </p>
      ) : null}
      {contact.channels.length > 0 ? (
        <ul className="room__list">
          {contact.channels.map((channel) => (
            <li key={channel.id}>
              <div className="channel">
                <Icon name={channel.kind === "phone" ? "phone" : "mail"} size={16} />
                <span className="visually-hidden">{t(`contacts.field.${channel.kind}`)}</span>
                <a href={channelHref(channel)}>{channel.value}</a>
              </div>
              {canEditPhone && channel.kind === "phone" ? (
                <details>
                  <summary>{t("history.phone.edit")}</summary>
                  <form
                    className="form form--inline"
                    action={changePhoneAction}
                    data-quick-submit=""
                  >
                    <input type="hidden" name="record" value={contact.id} />
                    <input type="hidden" name="channel" value={channel.id} />
                    <Input
                      name="phone"
                      label={t("history.phone.number")}
                      type="tel"
                      autoComplete="off"
                      defaultValue={channel.value}
                      maxLength={CONTACT_LIMITS.phone}
                    />
                    <button className="button" type="submit">
                      {t("history.phone.save")}
                    </button>
                  </form>
                </details>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="room__text">
          {bothHidden ? t("contacts.hidden") : t("contacts.channels.empty")}
        </p>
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
      {contact.canNote ? (
        <form
          className="form note-composer"
          action={addNoteAction}
          data-quick-submit=""
          {...command("note", t("contacts.notes.body"), "N", CONTACT_NOTE_ADDED_REF)}
        >
          <FormError
            text={error === undefined ? undefined : t(`contacts.error.${error}`, CONTACT_LIMITS)}
          />
          <input type="hidden" name="contact" value={contact.id} />
          {/* No native maxlength: a browser counts UTF-16 units, the server
              counts characters, so an emoji would stop the field early. */}
          <TextArea
            name="body"
            label={t("contacts.notes.body")}
            hint={t("contacts.notes.body.hint", CONTACT_LIMITS)}
          />
          <Submit
            label={t("contacts.notes.submit")}
            primary
            quick
            reference={CONTACT_NOTE_ADDED_REF}
          />
        </form>
      ) : null}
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
                    author: note.authorName ?? t("contacts.hidden"),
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
    <section className="room__section" id="duplicates" aria-labelledby="contact-duplicates">
      <h2 className="room__heading" id="contact-duplicates">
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
      {duplicates.seen.length === 0 ? null : (
        <ul className="duplicates__list" data-testid="contact-duplicates">
          {duplicates.seen.map((seen) => (
            <li key={seen.id} className="duplicates__item">
              <a href={contactPath(seen.id)}>{seenDuplicateLabel(t, seen)}</a>
              {seen.canMerge ? (
                <form className="form form--inline" action={mergeAction}>
                  <input type="hidden" name="contact" value={contactId} />
                  <input type="hidden" name="absorbed" value={seen.id} />
                  <button type="submit" className="button">
                    {t("contacts.duplicates.merge")}
                  </button>
                </form>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {duplicates.seen.some((seen) => seen.canMerge) ? (
        <p className="room__text">{t("contacts.duplicates.merge.hint")}</p>
      ) : null}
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
  if (contact === null) notFound();
  const relatedSearch = contactRelationSearch(query.relatedSearch);
  const relationAfter = contactRelationCursor(query.relationAfter);
  const peoplePrefix = contactRelationSearch(query.assigneePrefix);
  const [status, duplicates, relations, activities, history, customFields, files] =
    await Promise.all([
      readContactStatusFor(person, contact.id),
      readContactDuplicatesFor(person, contact.id),
      readContactRelationsFor(person, contact.id, relatedSearch, relationAfter),
      readContactActivitiesFor(
        person,
        contact.id,
        contactRelationCursor(query.activityAfter),
        peoplePrefix,
      ),
      historyFor(person, "contact", contact.id, query.historyAfter),
      contactCustomFieldsFor(person, contact.id),
      readContactFilesFor(person, contact.id),
    ]);
  // With the time zone of the server beside it, as elsewhere in the app.
  const time = new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  });
  const intro = [t(`contacts.kind.${contact.kind}`), contact.siteName]
    .filter((part) => part !== null)
    .join(" · ");
  const headerStatus =
    status === null ? undefined : status.statuses.find((item) => item.id === status.view.statusId);
  const headerEmail = contact.channels.find((channel) => channel.kind === "email");
  const headerPhone = contact.channels.find((channel) => channel.kind === "phone");
  const headerActions =
    headerStatus !== undefined ||
    headerEmail !== undefined ||
    headerPhone !== undefined ||
    contact.canNote ||
    activities?.canAdd === true;
  return (
    <Room
      variant="record"
      title={contact.name ?? t("contacts.hidden")}
      intro={intro}
      before={
        <a className="back" href={CONTACTS_PATH}>
          <Icon name="arrow-left" size={15} />
          {t("contacts.back")}
        </a>
      }
      leading={<Avatar name={contact.name} company={contact.kind === "company"} />}
      actions={
        headerActions ? (
          <div className="contact__actions">
            {headerStatus ? <StatusBadge t={t} status={headerStatus} /> : null}
            {headerEmail ? (
              <a className="button" href={channelHref(headerEmail)}>
                <Icon name="mail" size={16} />
                {t("contacts.field.email")}
              </a>
            ) : null}
            {headerPhone ? (
              <a className="button" href={channelHref(headerPhone)}>
                <Icon name="phone" size={16} />
                {t("contacts.field.phone")}
              </a>
            ) : null}
            {contact.canNote ? (
              <FormLink action="note" shortcut="N" label={t("contacts.notes.short")} />
            ) : null}
            {activities?.canAdd ? (
              <FormLink action="schedule" shortcut="A" label={t("contacts.plan")} />
            ) : null}
          </div>
        ) : null
      }
    >
      <nav className="section-links" aria-label={t("contacts.navigate")}>
        <a href="#notes">
          <Icon name="message" size={15} />
          {t("contacts.notes")}
        </a>
        {activities ? (
          <a href="#activities">
            <Icon name="calendar" size={15} />
            {t("agenda.list")}
          </a>
        ) : null}
        {relations ? (
          <a href="#relations" {...command("relations", t("contacts.relations"), "R")}>
            <Icon name="link" size={15} />
            {t("contacts.relations")}
          </a>
        ) : null}
        <a href="#files" {...command("files", t("contacts.files"), "F")}>
          <Icon name="paperclip" size={15} />
          {t("contacts.files")}
        </a>
        {history ? (
          <a href="#record-history" {...command("history", t("history.heading"), "H")}>
            <Icon name="history" size={15} />
            {t("contacts.history")}
          </a>
        ) : null}
        <a href="#contact-plugins" {...command("plugin", t("contacts.plugins"), "P")}>
          <Icon name="package" size={15} />
          {t("contacts.plugins")}
        </a>
      </nav>
      {errorKey(CONTACT_DONE, query.done) === "created" ? (
        <p className="form__notice" role="status">
          {t("contacts.done.created")}
        </p>
      ) : null}
      <div className="contact">
        <Channels
          t={t}
          contact={contact}
          canEditPhone={history?.canEditPhone ?? false}
          answer={query.phoneAnswer}
        />
        <div className="contact__work">
          <Notes t={t} contact={contact} time={time} query={query} />
          {activities ? (
            <Activities
              t={t}
              locale={locale}
              contact={contact.id}
              view={activities}
              done={query.done}
              error={query.activity}
              peoplePrefix={peoplePrefix}
              undo={contactRelationCursor(query.taskUndo)}
            />
          ) : null}
        </div>
        <div className="contact__facts">
          <Details t={t} contact={contact} time={time} />
          {status === null ? null : (
            <Status t={t} contactId={contact.id} part={status} time={time} query={query} />
          )}
          {customFields === null ? null : (
            <ContactCustomFields
              t={t}
              contact={contact.id}
              view={customFields}
              answer={query.customValue}
            />
          )}
        </div>
      </div>
      <div className="contact__related">
        {relations === null ? null : (
          <Relations
            t={t}
            contactId={contact.id}
            view={relations}
            search={relatedSearch}
            after={relationAfter}
            done={query.done}
            error={query.relation}
          />
        )}
        <Files
          t={t}
          contactId={contact.id}
          part={files ?? { available: false, rows: [], links: [], canAttach: false }}
          time={time}
          query={query}
        />
      </div>
      {duplicates === null ? null : (
        <Duplicates t={t} contactId={contact.id} part={duplicates} time={time} query={query} />
      )}
      {history === null ? null : (
        <HistorySection
          t={t}
          locale={locale}
          kind="contact"
          id={contact.id}
          history={history}
          answer={query.historyAnswer}
        />
      )}
      <section id="contact-plugins" tabIndex={-1} aria-label={t("contacts.plugins")}>
        {CONTACT_SLOTS.map((slot) => (
          <ContactPluginTabs
            key={`${contact.id}:${slot}`}
            contactId={contact.id}
            slot={slot}
            locale={locale}
          />
        ))}
      </section>
    </Room>
  );
}
