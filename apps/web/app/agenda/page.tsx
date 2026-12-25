// SPDX-License-Identifier: AGPL-3.0-only

import { adjacentAgendaDay, agendaDay, contactRelationCursor } from "@weft/core";
import type { Metadata } from "next";
import { requestLocale, requestTranslator } from "../../i18n/request";
import { translator } from "../../i18n/translate";
import { agendaPath, DAY_LIST, type Desk } from "../../lib/desk";
import { ActivityList } from "../../ui/activity-list";
import { Appointment, Appointments } from "../../ui/appointment";
import { DayField, DayPlan, dayTitle, Month, Week } from "../../ui/day";
import { Icon } from "../../ui/icon";
import { LateTasks } from "../../ui/late-tasks";
import { command } from "../../ui/page-commands";
import { Room } from "../../ui/room";
import { viewer } from "../contacts/read";
import { readDayFor, readShops } from "./read";
import { Whose } from "./whose";

export async function generateMetadata(): Promise<Metadata> {
  const t = await requestTranslator();
  return { title: `${t("agenda.title")} · Weft` };
}

export default async function AgendaPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
} = {}) {
  const locale = await requestLocale();
  const t = translator(locale);
  const query = await searchParams;
  const person = await viewer();
  const after = contactRelationCursor(query?.after);
  // The last hour of the page before this one: the visits go on from there.
  const clock =
    typeof query?.from === "string" && /^\d\d:\d\d$/.test(query.from) ? query.from : null;
  const shops = person === undefined ? [] : await readShops(person);
  // A shop that the person cannot open is the same as one that does not exist.
  const shop =
    query?.shop === undefined
      ? null
      : ((shops.find(({ id }) => id === query.shop) ?? shops[0])?.id ?? null);
  const agenda =
    person === undefined
      ? undefined
      : await readDayFor(person, locale, agendaDay(query?.day), after, clock, shop);
  const desk: Desk = agenda ? agendaPath(agenda.day, shop) : "/";
  const now = new Date();
  const previous = agenda === undefined ? null : adjacentAgendaDay(agenda.day, -1);
  const following = agenda === undefined ? null : adjacentAgendaDay(agenda.day, 1);
  return (
    <Room
      variant="agenda"
      title={t("agenda.title")}
      intro={agenda ? dayTitle(agenda.day, locale) : t("agenda.intro")}
      actions={
        agenda ? (
          <nav aria-label={t("agenda.days")} className="pager">
            {previous ? (
              <a
                href={agendaPath(previous, shop)}
                className="button"
                aria-label={t("agenda.previous")}
                {...command("previous", t("agenda.previous"), "[")}
              >
                <Icon name="chevron-left" />
              </a>
            ) : null}
            <a
              className="button"
              href={shop ? `/agenda?shop=${shop}` : "/agenda"}
              {...command("today", t("agenda.today"), "T")}
            >
              {t("agenda.today")}
            </a>
            {following ? (
              <a
                href={agendaPath(following, shop)}
                className="button"
                aria-label={t("agenda.next")}
                {...command("next", t("agenda.next"), "]")}
              >
                <Icon name="chevron-right" />
              </a>
            ) : null}
          </nav>
        ) : null
      }
    >
      {!agenda ? (
        <ActivityList rows={[]} t={t} locale={locale} agenda />
      ) : (
        <>
          <Whose day={agenda.day} shop={shop} shops={shops} t={t} />
          {after ? null : (
            <LateTasks late={agenda.late} query={query} desk={desk} t={t} locale={locale} />
          )}
          <div className="agenda">
            <div className="agenda__dates">
              <Month day={agenda.day} locale={locale} t={t} busy={agenda.busy} shop={shop} />
              <Week day={agenda.day} t={t} locale={locale} busy={agenda.busy} shop={shop} />
              <form
                className="form form--inline"
                action="/agenda"
                method="get"
                {...command("search", t("agenda.pick"), "D")}
              >
                {shop ? <input type="hidden" name="shop" value={shop} /> : null}
                <DayField day={agenda.day} locale={locale} label={t("agenda.day")} />
                <button className="button" type="submit">
                  {t("agenda.show")}
                </button>
              </form>
            </div>
            <section aria-labelledby={DAY_LIST}>
              <h2 className="room__heading" id={DAY_LIST} tabIndex={-1}>
                <Icon name="tickbox" size={19} />
                {t("agenda.list")}
              </h2>
              <Appointments
                states={agenda.appointments}
                query={query}
                desk={desk}
                t={t}
                locale={locale}
              >
                {agenda.rows.length ? (
                  <DayPlan
                    rows={agenda.rows}
                    t={t}
                    locale={locale}
                    shop={shop !== null}
                    controls={(entry) => (
                      <Appointment
                        entry={entry}
                        state={agenda.appointments?.[entry.id]}
                        outcomes={agenda.outcomes}
                        now={now}
                        desk={desk}
                        t={t}
                        locale={locale}
                      />
                    )}
                  />
                ) : (
                  <div className="empty">
                    <Icon name="calendar" size={28} />
                    <strong>{t("agenda.empty")}</strong>
                    <p>{t("agenda.empty.hint")}</p>
                    <a className="button" href="/contacts">
                      {t("agenda.find")}
                      <Icon name="arrow-right" size={15} />
                    </a>
                  </div>
                )}
              </Appointments>
              {agenda.next ? (
                <a
                  href={`${agendaPath(agenda.day, shop)}&after=${agenda.next}&from=${agenda.rows.at(-1)?.localTime.slice(11, 16)}`}
                >
                  {t("activities.more")}
                </a>
              ) : null}
            </section>
          </div>
        </>
      )}
    </Room>
  );
}
