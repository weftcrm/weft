// SPDX-License-Identifier: AGPL-3.0-only
// The bell's page (slice S24): the person's notifications, newest first, a
// page at a time, with open, mark read and mark all read; and the person's own
// choices of channel and email language. Each entry is rendered when the page
// is read, through the visibility of its record: one the person no longer
// reads, or that is no longer theirs, is not shown at all, as a missing one.
// The forms are in actions.ts; a refused form shows a fixed reason, never a
// value sent.
import {
  NOTIFICATION_KINDS,
  NOTIFICATION_LIMITS,
  NOTIFICATION_LOCALES,
  notificationId,
} from "@weft/core";
import type { Metadata } from "next";
import { requestLocale } from "../../i18n/request";
import { translator } from "../../i18n/translate";
import { errorKey } from "../../lib/forms";
import {
  NOTIFICATION_DONE,
  NOTIFICATION_ERRORS,
  NOTIFICATIONS_PATH,
} from "../../lib/notifications";
import { Icon } from "../../ui/icon";
import { FormError, Select } from "../../ui/input";
import { command } from "../../ui/page-commands";
import { Room } from "../../ui/room";
import { Submit } from "../../ui/submit";
import { viewer } from "../contacts/read";
import { markAllReadAction, savePreferencesAction } from "./actions";
import { NotificationList } from "./entry";
import { PushSettings } from "./push-settings";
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
  const bellOn =
    view?.available &&
    view.preferences.kinds.some((choice) => choice.kind === "task_assigned" && choice.inApp);
  // Without a mail service Weft offers no email. A choice that is saved stays as it is.
  const mail = view?.available && view.preferences.mail !== false;
  const done = errorKey(NOTIFICATION_DONE, query?.done);
  const error = errorKey(NOTIFICATION_ERRORS, query?.error);
  return (
    <Room
      variant="notifications"
      title={t("notifications.title")}
      intro={t("notifications.intro")}
      actions={
        view?.available ? (
          <a
            href="#notifications-choices"
            className="button"
            {...command("preferences", t("notifications.preferences"), "P")}
          >
            <Icon name="sliders" size={16} />
            {t("notifications.preferences")}
          </a>
        ) : null
      }
    >
      {done === undefined ? null : (
        <p className="form__notice" role="status">
          {t(`notifications.done.${done}`)}
        </p>
      )}
      <FormError text={error === undefined ? undefined : t(`notifications.error.${error}`)} />
      {view === undefined ? (
        <div className="empty">
          <Icon name="inbox" size={28} />
          <strong>{t("notifications.signedOut")}</strong>
          <p>{t("notifications.signedOut.hint")}</p>
          <a className="button button--primary" href="/sign-in">
            {t("signIn.submit")}
            <Icon name="arrow-right" size={15} />
          </a>
        </div>
      ) : !view.available ? (
        <p className="room__text">{t("notifications.unavailable")}</p>
      ) : (
        <div className="inbox">
          <section className="inbox__feed" aria-labelledby="notifications-list">
            <div className="inbox__head">
              <h2 className="room__heading" id="notifications-list">
                {t("notifications.list")}
              </h2>
              <p className="room__text" id="notifications-unread">
                {t("notifications.unread", { count: view.page.unread })}
              </p>
              {view.page.unread > 0 ? (
                <form action={markAllReadAction}>
                  <button
                    className="button"
                    type="submit"
                    {...command("read", t("notifications.markAllRead"))}
                  >
                    <Icon name="check" size={16} />
                    {t("notifications.markAllRead")}
                  </button>
                </form>
              ) : null}
            </div>
            {view.page.rows.length === 0 ? (
              <div className="empty">
                <Icon name="inbox" size={28} />
                <strong>{t("notifications.empty")}</strong>
                <p>{t(bellOn ? "notifications.empty.hint" : "notifications.empty.off")}</p>
                <a className="button" href={bellOn ? "/agenda" : "#notifications-choices"}>
                  {t(bellOn ? "home.agenda" : "notifications.edit")}
                  <Icon name="arrow-right" size={15} />
                </a>
              </div>
            ) : (
              <NotificationList
                rows={view.page.rows}
                t={t}
                when={
                  new Intl.DateTimeFormat(locale, {
                    dateStyle: "medium",
                    timeStyle: "short",
                    timeZone: view.page.timeZone,
                  })
                }
              />
            )}
            {view.page.next === null ? null : (
              <a href={`${NOTIFICATIONS_PATH}?after=${view.page.next}`}>
                {t("notifications.more")}
              </a>
            )}
          </section>
          <section className="room__section" aria-labelledby="notifications-choices">
            <h2 className="room__heading" id="notifications-choices" tabIndex={-1}>
              {t("notifications.preferences")}
            </h2>
            <p className="room__text">
              {t("notifications.preferencesIntro", { count: NOTIFICATION_LIMITS.emailsPerHour })}
            </p>
            {mail ? null : <p className="room__text">{t("notifications.mailOff")}</p>}
            {NOTIFICATION_KINDS.filter((kind) => mail || kind !== "new_contact")
              .flatMap((kind) => view.preferences.kinds.filter((choice) => choice.kind === kind))
              .map((choice) => (
                <form className="form" action={savePreferencesAction} key={choice.kind}>
                  <input type="hidden" name="kind" value={choice.kind} />
                  <fieldset className="choices">
                    <legend className="field__label">
                      {t(`notifications.kind.${choice.kind}`)}
                    </legend>
                    {choice.kind === "new_contact" ? (
                      <input type="hidden" name="inApp" value="on" />
                    ) : (
                      <label className="choices__option">
                        <input type="checkbox" name="inApp" defaultChecked={choice.inApp} />
                        {t("notifications.inApp")}
                      </label>
                    )}
                    {mail ? (
                      <label className="choices__option">
                        <input type="checkbox" name="email" defaultChecked={choice.email} />
                        {t("notifications.email")}
                      </label>
                    ) : choice.email ? (
                      <input type="hidden" name="email" value="on" />
                    ) : null}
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
                  <p className="room__text">{t("notifications.requestLanguage")}</p>
                  <Submit primary label={t("notifications.save")} />
                </form>
              ))}
            {view.devices && process.env.WEFT_VAPID_PUBLIC_KEY && (
              <PushSettings
                devices={view.devices}
                publicKey={process.env.WEFT_VAPID_PUBLIC_KEY}
                locale={locale}
              />
            )}
          </section>
        </div>
      )}
    </Room>
  );
}
