// SPDX-License-Identifier: AGPL-3.0-only
import { adjacentAgendaDay, agendaDay, contactRelationCursor } from "@weft/core";
import type { Metadata } from "next";
import { requestLocale, requestTranslator } from "../../i18n/request";
import { translator } from "../../i18n/translate";
import { ActivityList } from "../../ui/activity-list";
import { Input } from "../../ui/input";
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
  const previous = agenda === undefined ? null : adjacentAgendaDay(agenda.day, -1);
  const following = agenda === undefined ? null : adjacentAgendaDay(agenda.day, 1);
  return (
    <Room title={t("agenda.title")} intro={t("agenda.intro")}>
      {agenda === undefined ? null : (
        <div className="room__section">
          <form className="form form--inline" action="/agenda" method="get">
            <Input
              name="day"
              label={t("agenda.day")}
              type="date"
              autoComplete="off"
              defaultValue={agenda.day}
              min="1900-01-01"
              max="9998-12-31"
            />
            <button className="button" type="submit">
              {t("agenda.show")}
            </button>
          </form>
          <nav aria-label={t("agenda.days")} className="form form--inline">
            {previous === null ? null : (
              <a href={`/agenda?day=${previous}`}>{t("agenda.previous")}</a>
            )}
            <a href="/agenda">{t("agenda.today")}</a>
            {following === null ? null : (
              <a href={`/agenda?day=${following}`}>{t("agenda.next")}</a>
            )}
          </nav>
        </div>
      )}
      <ActivityList rows={agenda?.rows ?? []} t={t} locale={locale} agenda />
      {agenda?.next ? (
        <a href={`/agenda?day=${agenda.day}&after=${agenda.next}`}>{t("activities.more")}</a>
      ) : null}
    </Room>
  );
}
