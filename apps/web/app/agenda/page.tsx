// SPDX-License-Identifier: AGPL-3.0-only

import {
  AFTER_SALES,
  adjacentAgendaDay,
  afterSalesDay,
  agendaDay,
  contactRelationCursor,
} from "@weft/core";
import type { Metadata } from "next";
import { requestLocale, requestTranslator } from "../../i18n/request";
import { translator } from "../../i18n/translate";
import { instanceCompanyId } from "../../lib/company";
import { businessPool } from "../../lib/database";
import { readPluginMenuView } from "../../lib/plugins-menu";
import { ActivityList } from "../../ui/activity-list";
import { DayField, DayPlan, dayTitle, Month, Week } from "../../ui/day";
import { Icon } from "../../ui/icon";
import { command } from "../../ui/page-commands";
import { Room } from "../../ui/room";
import { readAgendaFor, viewer } from "../contacts/read";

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
  const agenda =
    person === undefined
      ? undefined
      : await readAgendaFor(person, agendaDay(query?.day), contactRelationCursor(query?.after));
  const plugin = person && agenda ? await readPluginMenuView(person, AFTER_SALES) : null;
  const pool = businessPool(),
    company = instanceCompanyId();
  const cases =
    plugin?.publisher === "weft" && person && agenda && pool && company
      ? await afterSalesDay(pool, company, person, agenda.day)
      : [];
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
                href={`/agenda?day=${previous}`}
                className="button"
                aria-label={t("agenda.previous")}
                {...command("previous", t("agenda.previous"), "[")}
              >
                <Icon name="chevron-left" />
              </a>
            ) : null}
            <a className="button" href="/agenda" {...command("today", t("agenda.today"), "T")}>
              {t("agenda.today")}
            </a>
            {following ? (
              <a
                href={`/agenda?day=${following}`}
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
        <div className="agenda">
          <div className="agenda__dates">
            <Month day={agenda.day} locale={locale} t={t} />
            <Week day={agenda.day} t={t} locale={locale} />
            <form
              className="form form--inline"
              action="/agenda"
              method="get"
              {...command("search", t("agenda.pick"), "D")}
            >
              <DayField day={agenda.day} locale={locale} label={t("agenda.day")} />
              <button className="button" type="submit">
                {t("agenda.show")}
              </button>
            </form>
          </div>
          <section aria-labelledby="day-list">
            <h2 className="room__heading" id="day-list">
              <Icon name="tickbox" size={19} />
              {t("agenda.list")}
            </h2>
            {cases.map((row) => (
              <p key={row.id}>
                <a href={`/plugins/${AFTER_SALES}?focus=${row.id}#case-${row.id}`}>
                  {row.local_time} · {plugin?.content.title[locale]} · <bdi>{row.name}</bdi>
                </a>
              </p>
            ))}
            {agenda.rows.length ? (
              <DayPlan rows={agenda.rows} t={t} locale={locale} />
            ) : cases.length ? null : (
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
            {agenda.next ? (
              <a href={`/agenda?day=${agenda.day}&after=${agenda.next}`}>{t("activities.more")}</a>
            ) : null}
          </section>
        </div>
      )}
    </Room>
  );
}
