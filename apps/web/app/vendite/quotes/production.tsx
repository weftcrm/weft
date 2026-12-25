// SPDX-License-Identifier: AGPL-3.0-only
import { CONFIRMATION_WAYS, type OrderProduction, type WaitingPart } from "@weft/core";
import type { Locale } from "../../../i18n/locale";
import type { Translate } from "../../../i18n/translate";
import { Input, Select } from "../../../ui/input";
import { Submit } from "../../../ui/submit";
import { completeOrderPartAction } from "./actions";

const place = (
  t: Translate,
  locale: Locale,
  item: { position: number; name: Readonly<Record<Locale, string>> },
) => `${t("orders.production.line", { line: String(item.position) })} · ${item.name[locale]}`;

/** The open parts by name. The supplier document waits for the last one. */
function Missing({
  t,
  locale,
  waiting,
}: {
  t: Translate;
  locale: Locale;
  waiting: readonly WaitingPart[];
}) {
  return (
    <ul className="production__missing">
      {waiting.map((item) => (
        <li key={item.line + item.part}>{place(t, locale, item)}</li>
      ))}
    </ul>
  );
}

/** On the quote: what the customer signs without, and where it is completed. */
export function ProductionNotice({
  t,
  locale,
  production,
  accepted,
  href,
}: {
  t: Translate;
  locale: Locale;
  production: OrderProduction;
  accepted: boolean;
  href: string;
}) {
  if (production.waiting.length === 0) return null;
  return (
    <section className="room__section production" data-production-notice="">
      <h2 className="room__heading">{t("orders.production.heading")}</h2>
      <p className="room__text">
        {t(accepted ? "orders.production.waits" : "orders.production.beforeSignature")}
      </p>
      <Missing t={t} locale={locale} waiting={production.waiting} />
      {accepted && production.order ? (
        <p className="quote-actions">
          <a className="button" href={`${href}?order=${production.order}#production`}>
            {t("orders.production.open")}
          </a>
        </p>
      ) : null}
    </section>
  );
}

/** On the order: the form of every open part, and the notes of the ones that were completed. */
export function ProductionParts({
  t,
  locale,
  quote,
  order,
  production,
  writable,
}: {
  t: Translate;
  locale: Locale;
  quote: string;
  /** The revision on the page. Only the latest one can be completed. */
  order: string;
  production: OrderProduction;
  writable: boolean;
}) {
  const { waiting, filled, window: days } = production;
  if (waiting.length === 0 && filled.length === 0) return null;
  const latest = production.order === order;
  const form = writable && latest && production.canComplete;
  const day = new Intl.DateTimeFormat(locale, { dateStyle: "long", timeZone: "UTC" });
  const moment = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  return (
    <section className="room__section production" id="production" data-production="">
      <h2 className="room__heading">
        {t(waiting.length > 0 ? "orders.production.heading" : "orders.production.headingDone")}
      </h2>
      {waiting.length > 0 ? (
        <>
          <p className="room__text">{t("orders.production.waits")}</p>
          {form ? null : <Missing t={t} locale={locale} waiting={waiting} />}
          {latest ? null : <p className="field__hint">{t("orders.production.older")}</p>}
        </>
      ) : (
        <p className="room__text">{t("orders.production.done")}</p>
      )}
      {form
        ? waiting.map((item) => (
            <form
              key={item.line + item.part}
              className="form production__part"
              action={completeOrderPartAction}
              data-production-part={item.part}
            >
              <h3>{place(t, locale, item)}</h3>
              {item.problem || !item.fields?.length ? (
                <p className="form__error">{t("orders.production.unreadable")}</p>
              ) : (
                <>
                  <input type="hidden" name="quote" value={quote} />
                  <input type="hidden" name="order" value={order} />
                  <input type="hidden" name="line" value={item.line} />
                  <input type="hidden" name="part" value={item.part} />
                  <div className="production__fields">
                    {item.fields.map((field) =>
                      "values" in field ? (
                        <Select
                          key={field.key}
                          name={`field.${field.key}`}
                          label={field.name[locale]}
                          required={field.required}
                          defaultValue=""
                          options={[
                            { value: "", label: t("orders.production.choose") },
                            ...Object.entries(field.values).map(([value, name]) => ({
                              value,
                              label: name[locale],
                            })),
                          ]}
                        />
                      ) : (
                        <Input
                          key={field.key}
                          name={`number.${field.key}`}
                          label={field.name[locale]}
                          type="number"
                          inputMode="numeric"
                          autoComplete="off"
                          min={field.min}
                          max={field.max}
                          required={field.required}
                        />
                      ),
                    )}
                  </div>
                  <fieldset className="production__note">
                    <legend>{t("orders.production.confirmation")}</legend>
                    <p className="field__hint">{t("orders.production.note")}</p>
                    <div className="production__fields">
                      <Input
                        name="confirmedBy"
                        label={t("orders.production.by")}
                        autoComplete="off"
                        maxLength={120}
                      />
                      <Select
                        name="via"
                        label={t("orders.production.via")}
                        defaultValue=""
                        options={[
                          { value: "", label: t("orders.production.choose") },
                          ...CONFIRMATION_WAYS.map((way) => ({
                            value: way,
                            label: t(`orders.production.via.${way}`),
                          })),
                        ]}
                      />
                      <Input
                        name="on"
                        type="date"
                        label={t("orders.production.on")}
                        autoComplete="off"
                        {...(days && { min: days.from, max: days.to, defaultValue: days.to })}
                      />
                    </div>
                  </fieldset>
                  <Submit primary label={t("orders.production.save")} />
                </>
              )}
            </form>
          ))
        : null}
      {filled.length > 0 ? (
        <>
          <h3>{t("orders.production.filled")}</h3>
          <p className="field__hint">{t("orders.production.note")}</p>
          <ul className="production__filled">
            {filled.map((item) => (
              <li key={item.revision} data-production-filled={item.revision}>
                <strong>
                  {t("orders.production.line", { line: String(item.position) })}
                  {item.text[locale].replace(/^; /, " · ")}
                </strong>
                <span>
                  {t("orders.production.confirmed", {
                    name: item.by,
                    way: t(`orders.production.via.${item.via}`),
                    date: day.format(new Date(`${item.on}T00:00:00Z`)),
                  })}
                </span>
                <span>
                  {t("orders.production.written", {
                    name: item.writer ?? "—",
                    date: moment.format(new Date(item.at)),
                    n: String(item.revision),
                  })}
                </span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </section>
  );
}
