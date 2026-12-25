// SPDX-License-Identifier: AGPL-3.0-only
// The opening hours of each site and who receives its bookings, for the people
// who may change a site. When nothing is free, this page says why; a customer never learns it.
import { SITE_HOURS_BOUNDS, type SiteHoursView } from "@weft/core";
import type { MessageKey, Translate } from "../../i18n/translate";
import { ZoneNote } from "../../ui/zone-note";
import { saveSiteHoursAction } from "./actions";
import { SiteHoursForm } from "./site-hours-form";
import { SITE_HOURS_TEXTS, type SiteHoursTexts } from "./site-hours-texts";

function firstFree(t: Translate, locale: string, view: SiteHoursView): string {
  if (view.problem !== null) return t(`settings.hours.problem.${view.problem}`);
  if (view.next === null) return t("settings.hours.none");
  const time = new Intl.DateTimeFormat(locale, {
    weekday: "long",
    day: "numeric",
    month: "long",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "UTC",
  });
  return t("settings.hours.next", { time: time.format(new Date(`${view.next}Z`)) });
}

export function SiteHoursPart({
  t,
  locale,
  views,
  names,
}: {
  t: Translate;
  locale: string;
  views: readonly SiteHoursView[];
  names: ReadonlyMap<string, string>;
}) {
  if (views.length === 0) return null;
  // 1 January 2024 was a Monday.
  const weekday = new Intl.DateTimeFormat(locale, { weekday: "long", timeZone: "UTC" });
  const weekdays = [1, 2, 3, 4, 5, 6, 7].map((day) =>
    weekday.format(new Date(Date.UTC(2024, 0, day))),
  );
  const texts = Object.fromEntries(
    SITE_HOURS_TEXTS.map((name) => [name, t(`settings.hours.${name}` as MessageKey)]),
  ) as SiteHoursTexts;
  return (
    <>
      <h3 className="team__heading">{t("settings.hours.heading")}</h3>
      <p className="room__text">{t("settings.hours.intro")}</p>
      {views.map((view) => (
        <details key={view.id} className="hours" data-site-hours={view.id}>
          <summary>
            <strong>{names.get(view.id)}</strong>
            <span className="team__detail">{firstFree(t, locale, view)}</span>
          </summary>
          {view.late ? <p className="form__notice">{t("settings.hours.late")}</p> : null}
          <ZoneNote zone={view.zone} locale={locale} className="team__detail" />
          <SiteHoursForm
            key={view.mark}
            view={view}
            weekdays={weekdays}
            bounds={SITE_HOURS_BOUNDS}
            texts={texts}
            action={saveSiteHoursAction}
          />
        </details>
      ))}
    </>
  );
}
