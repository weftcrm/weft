// SPDX-License-Identifier: AGPL-3.0-only
// What a visitor sent from the website, as plain text. The times inside it are the ones that
// the website said; the time of the entry is when Weft received it. Each text of the visitor is
// in its own <bdi>, so one that runs from right to left does not move the words around it.
import type { SiteBooking, SiteRequest, SiteRequestDetails } from "@weft/core";
import type { Locale } from "../../../i18n/locale";
import { type Translate, translator } from "../../../i18n/translate";
import { errorKey } from "../../../lib/forms";
import { FormError, Select } from "../../../ui/input";
import { settleBookingAction } from "../actions";

/** The hour of a booking, in the zone of its site, and where the visit takes place. */
function visit(t: Translate, locale: string, { at, zone, video }: SiteBooking) {
  const time = new Intl.DateTimeFormat(locale, {
    dateStyle: "full",
    timeStyle: "short",
    timeZone: zone,
  });
  return `${time.format(new Date(at))} · ${t(video ? "contacts.booking.video" : "contacts.booking.shop")}`;
}

const DONE = ["given", "freed"] as const;
const ERRORS = ["stale", "person", "denied", "failed"] as const;

/** The bookings that could not have an appointment: a person gives each one to somebody, or frees its hour. */
export function StuckBookings({
  locale,
  contact,
  requests,
  people,
  query,
}: {
  locale: Locale;
  contact: string;
  requests: readonly SiteRequest[];
  /** Who can receive the visit; empty for a reader who cannot decide. */
  people: readonly { readonly id: string; readonly name: string | null }[];
  query: Record<string, string | string[] | undefined>;
}) {
  const t = translator(locale);
  const stuck = requests.flatMap(({ booking }) => (booking?.state === "stuck" ? [booking] : []));
  const done = errorKey(DONE, query.bookingDone);
  const error = errorKey(ERRORS, query.bookingError);
  if (!stuck.length && !done && !error) return null;
  return (
    <section id="website-bookings" className="stuck-booking" tabIndex={-1}>
      {done ? (
        <p className="form__notice" role="status">
          {t(`contacts.booking.done.${done}`)}
        </p>
      ) : null}
      <FormError text={error && t(`contacts.booking.error.${error}`)} />
      {stuck.map((booking) => (
        <div key={booking.id}>
          <h2>{t("contacts.booking.stuck")}</h2>
          <p>
            <strong>{visit(t, locale, booking)}</strong>
          </p>
          <p>
            {t(`contacts.booking.reason.${booking.reason ?? "failed"}`)}{" "}
            {t("contacts.booking.promised")}
          </p>
          {people.length ? (
            <>
              <form className="form form--inline" action={settleBookingAction}>
                <input type="hidden" name="contact" value={contact} />
                <input type="hidden" name="booking" value={booking.id} />
                <Select
                  name="assignee"
                  label={t("contacts.booking.who")}
                  options={people.map(({ id, name }) => ({
                    value: id,
                    label: name ?? t("contacts.hidden"),
                  }))}
                />
                <button type="submit" className="button button--primary">
                  {t("contacts.booking.give")}
                </button>
              </form>
              <form className="form form--inline" action={settleBookingAction}>
                <input type="hidden" name="contact" value={contact} />
                <input type="hidden" name="booking" value={booking.id} />
                <button type="submit" className="button">
                  {t("contacts.booking.free")}
                </button>
                <span className="field__hint">{t("contacts.booking.free.hint")}</span>
              </form>
            </>
          ) : null}
        </div>
      ))}
    </section>
  );
}

export function SiteRequestBody({
  t,
  details,
  booking,
  locale = "it",
  when,
}: {
  t: Translate;
  details: SiteRequestDetails;
  booking?: SiteBooking | null | undefined;
  locale?: string;
  when: (time: string) => string;
}) {
  const { marketing, click } = details;
  const list = (rows: readonly (readonly [string, string | undefined])[]) => (
    <dl className="site-request__list">
      {rows.map(([label, value], index) =>
        value ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: two answers can have the same label.
          <div key={index}>
            <dt>
              <bdi>{label}</bdi>
            </dt>
            <dd>
              <bdi>{value}</bdi>
            </dd>
          </div>
        ) : null,
      )}
    </dl>
  );
  return (
    <div className="site-request">
      {booking ? (
        <p>
          {visit(t, locale, booking)} · {t(`contacts.booking.state.${booking.state}`)}
        </p>
      ) : null}
      {details.message ? (
        <p>
          <bdi>{details.message}</bdi>
        </p>
      ) : null}
      {list([
        ...(details.answers ?? []).map(({ label, text }) => [label, text] as const),
        [t("contacts.field.name"), details.name],
        [t("contacts.field.phone"), details.phone],
        [t("contacts.field.email"), details.email],
        [t("contacts.website.form"), details.form],
      ])}
      {marketing ? (
        <details>
          <summary>{t("contacts.website.marketing", { time: when(marketing.at) })}</summary>
          <p>
            <bdi>{marketing.text}</bdi>
          </p>
          {list([[t("contacts.website.version"), marketing.version]])}
        </details>
      ) : null}
      {click && Object.keys(click).length > 0 ? (
        <details>
          <summary>{t("contacts.website.click")}</summary>
          {list(
            Object.entries(click).map(([name, value]) =>
              name === "at"
                ? [t("contacts.website.click.at"), when(value)]
                : name === "landing"
                  ? [t("contacts.website.click.landing"), value]
                  : [name, value],
            ),
          )}
        </details>
      ) : null}
    </div>
  );
}
