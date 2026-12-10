// SPDX-License-Identifier: AGPL-3.0-only
// The page of one contact (slice S14): its details, its email addresses and
// phone numbers, its notes, newest first, with the form to add one when the
// person's roles allow it, and the place where plugins will add their tabs
// (CONTACT_SLOTS of @weft/core, filled from slice S27 on).
//
// The contact comes from the database as the person of the session may see
// it (read.ts). A contact out of their reach and one that does not exist read
// the same: the page is not found. A field no matching bundle names shows as
// not visible. A refused note comes back here with the reason only, never
// with what was typed.
import { CONTACT_LIMITS, CONTACT_SLOTS, type ContactChannel, type ContactDetail } from "@weft/core";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { requestLocale } from "../../../i18n/request";
import { type Translate, translator } from "../../../i18n/translate";
import { CONTACT_DONE, CONTACT_ERRORS, CONTACTS_PATH } from "../../../lib/contacts";
import { errorKey } from "../../../lib/forms";
import { FormError, TextArea } from "../../../ui/input";
import { Room } from "../../../ui/room";
import { Slot } from "../../../ui/slot";
import { addNoteAction } from "../actions";
import { readContactFor, viewer } from "../read";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const t = translator(await requestLocale());
  return { title: `${t("contacts.title")} · Weft` };
}

type Query = Record<string, string | string[] | undefined>;

/** Where a channel leads: an email to write to, a number to call. */
function channelHref(channel: ContactChannel): string {
  return channel.kind === "email"
    ? `mailto:${channel.value}`
    : `tel:${channel.value.replace(/[^+0-9]/g, "")}`;
}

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

function Channels({ t, contact }: { t: Translate; contact: ContactDetail }) {
  const bothHidden = contact.hidden.includes("email") && contact.hidden.includes("phone");
  return (
    <section className="room__section" aria-labelledby="contact-channels">
      <h2 className="room__heading" id="contact-channels">
        {t("contacts.channels")}
      </h2>
      {contact.channels.length > 0 ? (
        <ul className="room__list">
          {contact.channels.map((channel) => (
            <li key={channel.id}>
              {t(`contacts.field.${channel.kind}`)}:{" "}
              <a href={channelHref(channel)}>{channel.value}</a>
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
    <section className="room__section" id="notes" aria-labelledby="contact-notes">
      <h2 className="room__heading" id="contact-notes">
        {t("contacts.notes")}
      </h2>
      {done === "noted" ? (
        <p className="form__notice" role="status">
          {t("contacts.done.noted")}
        </p>
      ) : null}
      {contact.hidden.includes("notes") ? (
        <p className="room__text">{t("contacts.hidden")}</p>
      ) : contact.notes.length === 0 ? (
        <p className="room__text">{t("contacts.notes.empty")}</p>
      ) : (
        <ul className="notes">
          {contact.notes.map((note) => (
            <li key={note.id} className="notes__item">
              <p className="notes__meta">
                {t("contacts.notes.by", {
                  author: note.authorName ?? t("contacts.hidden"),
                  date: time.format(note.createdAt),
                })}
              </p>
              <p className="notes__body">{note.body}</p>
            </li>
          ))}
        </ul>
      )}
      {contact.canNote ? (
        <form className="form" action={addNoteAction}>
          <FormError
            text={error === undefined ? undefined : t(`contacts.error.${error}`, CONTACT_LIMITS)}
          />
          <input type="hidden" name="contact" value={contact.id} />
          <TextArea
            name="body"
            label={t("contacts.notes.body")}
            hint={t("contacts.notes.body.hint", CONTACT_LIMITS)}
            maxLength={CONTACT_LIMITS.note}
          />
          <button type="submit" className="button button--primary">
            {t("contacts.notes.submit")}
          </button>
        </form>
      ) : null}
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
  return (
    <Room title={contact.name ?? t("contacts.hidden")} intro={intro}>
      <p className="room__text">
        <a href={CONTACTS_PATH}>{t("contacts.back")}</a>
      </p>
      {errorKey(CONTACT_DONE, query.done) === "created" ? (
        <p className="form__notice" role="status">
          {t("contacts.done.created")}
        </p>
      ) : null}
      <div className="contact">
        <Details t={t} contact={contact} time={time} />
        <Channels t={t} contact={contact} />
        <Notes t={t} contact={contact} time={time} query={query} />
        {CONTACT_SLOTS.map((slot) => (
          <Slot
            key={slot}
            name={slot}
            heading={t("contacts.slot.heading")}
            empty={t("contacts.slot.empty")}
          />
        ))}
      </div>
    </Room>
  );
}
