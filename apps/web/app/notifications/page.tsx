// SPDX-License-Identifier: AGPL-3.0-only
// The bell's page (slice S24): the person's notifications, newest first, a
// page at a time, with open, mark read and mark all read; and the person's own
// choices of channel and email language. Each entry is rendered when the page
// is read, through the visibility of its record: one the person no longer
// reads, or that is no longer theirs, is not shown at all, as a missing one.
// The forms are in actions.ts; a refused form shows a fixed reason, never a
// value sent.
import { NOTIFICATION_LIMITS, NOTIFICATION_LOCALES, notificationId } from "@weft/core";
import type { Metadata } from "next";
import { requestLocale } from "../../i18n/request";
import { translator } from "../../i18n/translate";
import { errorKey } from "../../lib/forms";
import {
  NOTIFICATION_DONE,
  NOTIFICATION_ERRORS,
  NOTIFICATIONS_PATH,
} from "../../lib/notifications";
import { FormError, Select } from "../../ui/input";
import { Room } from "../../ui/room";
import { viewer } from "../contacts/read";
import { markAllReadAction, savePreferencesAction } from "./actions";
import { NotificationItem } from "./entry";
import { readNotificationsFor } from "./read";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const t = translator(await requestLocale());
  return { title: `${t("notifications.title")} · Weft` };
}

export default async function NotificationsPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
} = {}) {
  const locale = await requestLocale();
  const t = translator(locale);
  const query = await searchParams;
  const person = await viewer();
  const view =
    person === undefined
      ? undefined
      : await readNotificationsFor(person, notificationId(query?.after));
  const done = errorKey(NOTIFICATION_DONE, query?.done);
  const error = errorKey(NOTIFICATION_ERRORS, query?.error);
  return (
    <Room title={t("notifications.title")} intro={t("notifications.intro")}>
      {done === undefined ? null : (
        <p className="form__notice" role="status">
          {t(`notifications.done.${done}`)}
        </p>
      )}
      <FormError text={error === undefined ? undefined : t(`notifications.error.${error}`)} />
      {view === undefined ? null : !view.available ? (
        <p className="room__text">{t("notifications.unavailable")}</p>
      ) : (
        <>
          <section className="room__section" aria-labelledby="notifications-list">
            <h2 className="room__heading" id="notifications-list">
              {t("notifications.list")}
            </h2>
            <p className="room__text" id="notifications-unread">
              {t("notifications.unread", { count: view.page.unread })}
            </p>
            {view.page.unread > 0 ? (
              <form action={markAllReadAction}>
                <button className="button" type="submit">
                  {t("notifications.markAllRead")}
                </button>
              </form>
            ) : null}
            {view.page.rows.length === 0 ? (
              <p className="room__text">{t("notifications.empty")}</p>
            ) : (
              <ul className="notifications">
                {view.page.rows.map((entry) => (
                  <NotificationItem
                    key={entry.id}
                    entry={entry}
                    t={t}
                    markRead
                    when={
                      new Intl.DateTimeFormat(locale, {
                        dateStyle: "medium",
                        timeStyle: "short",
                        timeZone: view.page.timeZone,
                      })
                    }
                  />
                ))}
              </ul>
            )}
            {view.page.next === null ? null : (
              <a href={`${NOTIFICATIONS_PATH}?after=${view.page.next}`}>
                {t("notifications.more")}
              </a>
            )}
          </section>
          <section className="room__section" aria-labelledby="notifications-choices">
            <h2 className="room__heading" id="notifications-choices">
              {t("notifications.preferences")}
            </h2>
            <p className="room__text">
              {t("notifications.preferencesIntro", { count: NOTIFICATION_LIMITS.emailsPerHour })}
            </p>
            {view.preferences.kinds.map((choice) => (
              <form className="form" action={savePreferencesAction} key={choice.kind}>
                <input type="hidden" name="kind" value={choice.kind} />
                <fieldset className="choices">
                  <legend className="field__label">{t(`notifications.kind.${choice.kind}`)}</legend>
                  <label className="choices__option">
                    <input type="checkbox" name="inApp" defaultChecked={choice.inApp} />
                    {t("notifications.inApp")}
                  </label>
                  <label className="choices__option">
                    <input type="checkbox" name="email" defaultChecked={choice.email} />
                    {t("notifications.email")}
                  </label>
                </fieldset>
                <Select
                  name="locale"
                  label={t("notifications.locale")}
                  options={NOTIFICATION_LOCALES.map((value) => ({
                    value,
                    label: t(`settings.language.${value}`),
                  }))}
                  defaultValue={view.preferences.locale ?? locale}
                />
                <button className="button button--primary" type="submit">
                  {t("notifications.save")}
                </button>
              </form>
            ))}
          </section>
        </>
      )}
    </Room>
  );
}
