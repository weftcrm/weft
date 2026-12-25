// SPDX-License-Identifier: AGPL-3.0-only
// The key of the website of each site, for the people who may change a site.
import type { SiteKeyView } from "@weft/core";
import type { Locale } from "../../i18n/locale";
import { translator } from "../../i18n/translate";
import { siteKeyAction } from "./actions";
import { SiteKeyForm } from "./site-key-form";

export function SiteKeyPart({
  locale,
  views,
  names,
}: {
  locale: Locale;
  views: readonly SiteKeyView[];
  names: ReadonlyMap<string, string>;
}) {
  if (views.length === 0) return null;
  const t = translator(locale);
  return (
    <>
      <h3 className="team__heading" id="site-keys">
        {t("settings.key.heading")}
      </h3>
      <p className="room__text">{t("settings.key.intro")}</p>
      {views.map((view) => {
        const time = new Intl.DateTimeFormat(locale, {
          dateStyle: "medium",
          timeStyle: "short",
          timeZone: view.zone,
        });
        const { key } = view;
        const state = !key
          ? t("settings.key.none")
          : [
              t(key.active ? "settings.key.active" : "settings.key.off"),
              key.usedAt
                ? t("settings.key.used", { time: time.format(new Date(key.usedAt)) })
                : t("settings.key.unused"),
              t("settings.key.today", { count: view.today }),
              ...(view.bookings
                ? [t("settings.key.bookings", { count: view.bookings.today })]
                : []),
            ].join(" · ");
        return (
          <details key={view.id} className="hours" data-site-key={view.id}>
            <summary>
              <strong>{names.get(view.id)}</strong>
              <span className="team__detail">{state}</span>
            </summary>
            {view.waiting ? (
              <p className="form__notice">
                {t("settings.key.waiting", { time: time.format(new Date(view.waiting)) })}
              </p>
            ) : null}
            {key?.refused ? (
              <p className="form__notice">{t("settings.key.refused", { count: key.refused })}</p>
            ) : null}
            {view.bookings?.refused ? (
              <p className="form__notice">
                {t("settings.key.bookings.refused", { count: view.bookings.refused })}
              </p>
            ) : null}
            {view.bookings?.stuck ? (
              <p className="form__notice">
                {t("settings.key.bookings.stuck", { count: view.bookings.stuck })}
              </p>
            ) : null}
            {key?.oldUntil ? (
              <p className="form__notice">
                {t("settings.key.old", { time: time.format(new Date(key.oldUntil)) })}
              </p>
            ) : null}
            <SiteKeyForm locale={locale} view={view} action={siteKeyAction} />
          </details>
        );
      })}
    </>
  );
}
