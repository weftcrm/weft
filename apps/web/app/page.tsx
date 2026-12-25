// SPDX-License-Identifier: AGPL-3.0-only
import { requestLocale } from "../i18n/request";
import { translator } from "../i18n/translate";
import { APPEARANCE_PATH } from "../lib/appearance";
import { logEvent } from "../lib/log";
import { DayPlan, dayTitle, Week } from "../ui/day";
import { AddContact, Directory } from "../ui/directory";
import { Icon } from "../ui/icon";
import { LateTasks } from "../ui/late-tasks";
import { Loom, Stitch } from "../ui/loom";
import { Room } from "../ui/room";
import { readDayFor } from "./agenda/read";
import { readRequestAppearance } from "./appearance/read";
import { readListFor, viewer } from "./contacts/read";

function unavailable(error: unknown) {
  logEvent("contacts.unavailable", error);
  return undefined;
}

export default async function HomePage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
} = {}) {
  const locale = await requestLocale();
  const t = translator(locale);
  const person = await viewer();
  if (!person) {
    return (
      <Room
        variant="home"
        title={t("home.title")}
        intro={t("home.intro")}
        before={
          <div className="eyebrow welcome__label">
            <Stitch index={0} />
            {t("home.product")}
          </div>
        }
      >
        <a className="button button--primary button--entry" href="/sign-in">
          {t("signIn.submit")}
          <Icon name="arrow-right" size={18} />
        </a>
        <Loom variant="welcome" label={t("home.weave")} />
      </Room>
    );
  }

  // Keep the other half usable when one of the reads is unavailable.
  const [query, agenda, list, appearance] = await Promise.all([
    searchParams,
    readDayFor(person, locale, null).catch(unavailable),
    readListFor(person, { limit: 6 }).catch(unavailable),
    readRequestAppearance(),
  ]);
  const starting = list && !list.rows.length && appearance.canChangeTheme;
  const needsSite = starting && !list.sites.length && !list.canAdd;
  return (
    <Room
      variant="home"
      title={starting || !list?.rows.length ? t("home.title") : t("home.day")}
      intro={agenda ? dayTitle(agenda.day, locale) : ""}
      actions={list?.canAdd ? <AddContact t={t} /> : null}
    >
      {starting ? (
        <section className="start">
          <div className="start__copy">
            <h2 className="room__heading">{t(needsSite ? "home.start" : "home.contact")}</h2>
            <p>{t(needsSite ? "home.start.hint" : "home.contact.hint")}</p>
            <div className="start__links">
              <a className={needsSite ? "button button--primary" : "button"} href="/settings#team">
                <Icon name="users" />
                {t("home.team")}
              </a>
              <a className="button" href={APPEARANCE_PATH}>
                <Icon name="palette" />
                {t("appearance.title")}
              </a>
            </div>
          </div>
          <Loom variant="small" />
        </section>
      ) : null}
      {agenda ? (
        <LateTasks late={agenda.late} query={query} desk="/" t={t} locale={locale} limit={5} />
      ) : null}
      <div className="desk">
        <section aria-labelledby="desk-today">
          <div className="desk__heading">
            <h2 className="room__heading" id="desk-today">
              <Icon name="tickbox" size={19} />
              {t("agenda.list")}
            </h2>
            <a href="/agenda">
              {t("home.agenda")}
              <Icon name="arrow-right" size={15} />
            </a>
          </div>
          {!agenda ? (
            <p>{t("home.unavailable")}</p>
          ) : (
            <>
              <Week day={agenda.day} locale={locale} t={t} busy={agenda.busy} />
              {agenda.rows.length ? (
                <>
                  <DayPlan rows={agenda.rows} t={t} locale={locale} limit={6} />
                  {agenda.next || agenda.rows.length > 6 ? (
                    <a className="day-more" href="/agenda">
                      {t("activities.more")}
                      <Icon name="arrow-right" size={15} />
                    </a>
                  ) : null}
                </>
              ) : (
                <div className="empty">
                  <Icon name="calendar" size={25} />
                  <strong>{t("agenda.empty")}</strong>
                  <p>{t("home.empty")}</p>
                </div>
              )}
            </>
          )}
        </section>
        <section aria-labelledby="desk-directory">
          <div className="desk__heading">
            <h2 className="room__heading" id="desk-directory">
              <Icon name="users" size={19} />
              {t("nav.contacts")}
            </h2>
            <a href="/contacts">
              {t("home.directory")}
              <Icon name="arrow-right" size={15} />
            </a>
          </div>
          {!list ? (
            <p>{t("home.unavailable")}</p>
          ) : list.rows.length ? (
            <Directory rows={list.rows} statuses={list.statuses} t={t} compact reader={person.id} />
          ) : (
            <div className="empty">
              <Icon name="users" size={25} />
              <strong>{t("contacts.empty")}</strong>
              {list.canAdd ? <p>{t("contacts.empty.hint")}</p> : null}
            </div>
          )}
        </section>
      </div>
    </Room>
  );
}
