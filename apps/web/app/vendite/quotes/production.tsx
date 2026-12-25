// SPDX-License-Identifier: AGPL-3.0-only
import {
  CONFIRMATION_WAYS,
  type OrderProduction,
  type PartChoice,
  type WaitingPart,
} from "@weft/core";
import type { ReactNode } from "react";
import type { Locale } from "../../../i18n/locale";
import type { Translate } from "../../../i18n/translate";
import { productionHref } from "../../../lib/production-fill";
import { Input, Select } from "../../../ui/input";
import { Submit } from "../../../ui/submit";
import { completeDraftPartAction, completeOrderPartAction } from "./actions";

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

const chosen = (fill: readonly PartChoice[], item: WaitingPart) =>
  fill.find(({ line, part }) => line === item.line && part === item.part)?.values;

/** The fields of one open part. A choice of a plugin screen is filled in when the card offers it. */
function PartForm({
  t,
  locale,
  item,
  fill,
  action,
  save,
  children,
}: {
  t: Translate;
  locale: Locale;
  item: WaitingPart;
  fill: readonly PartChoice[];
  action: (form: FormData) => Promise<void>;
  save: string;
  children: ReactNode;
}) {
  const values = chosen(fill, item) ?? {};
  return (
    <form className="form production__part" action={action} data-production-part={item.part}>
      <h3>{place(t, locale, item)}</h3>
      {item.problem || !item.fields?.length ? (
        <p className="form__error">{t("orders.production.unreadable")}</p>
      ) : (
        <>
          <input type="hidden" name="line" value={item.line} />
          <input type="hidden" name="part" value={item.part} />
          {fill.length > 0 ? (
            <input type="hidden" name="fill" value={JSON.stringify(fill)} />
          ) : null}
          <div className="production__fields">
            {item.fields.map((field) => {
              const value = String(values[field.key] ?? "");
              return "values" in field ? (
                <Select
                  key={field.key}
                  name={`field.${field.key}`}
                  label={field.name[locale]}
                  required={field.required}
                  defaultValue={Object.hasOwn(field.values, value) ? value : ""}
                  options={[
                    { value: "", label: t("orders.production.choose") },
                    ...Object.entries(field.values).map(([key, name]) => ({
                      value: key,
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
                  defaultValue={/^\d{1,7}$/.test(value) ? value : ""}
                />
              );
            })}
          </div>
          {children}
          <Submit primary label={save} />
        </>
      )}
    </form>
  );
}

/** On the quote: what the customer signs without, and where it is completed. */
export function ProductionNotice({
  t,
  locale,
  production,
  accepted,
  quote,
  fill,
}: {
  t: Translate;
  locale: Locale;
  production: OrderProduction;
  accepted: boolean;
  quote: string;
  /** The choices of a plugin screen for this draft. Without one there is no form. */
  fill: readonly PartChoice[];
}) {
  if (production.waiting.length === 0) return null;
  const forms = production.canComplete
    ? production.waiting.filter((item) => chosen(fill, item))
    : [];
  return (
    <section className="room__section production" id="production" data-production-notice="">
      <h2 className="room__heading">{t("orders.production.heading")}</h2>
      <p className="room__text">
        {t(accepted ? "orders.production.waits" : "orders.production.beforeSignature")}
      </p>
      <Missing t={t} locale={locale} waiting={production.waiting} />
      {accepted && production.order ? (
        <p className="quote-actions">
          <a className="button" href={productionHref(quote, production.order, [])}>
            {t("orders.production.open")}
          </a>
        </p>
      ) : null}
      {forms.length > 0 ? (
        <p className="form__notice">{t("orders.production.fromScreen")}</p>
      ) : null}
      {forms.map((item) => (
        <PartForm
          key={item.line + item.part}
          t={t}
          locale={locale}
          item={item}
          fill={fill}
          action={completeDraftPartAction}
          save={t("orders.production.onDraft")}
        >
          <input type="hidden" name="quote" value={quote} />
        </PartForm>
      ))}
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
  fill,
}: {
  t: Translate;
  locale: Locale;
  quote: string;
  /** The revision on the page. Only the latest one can be completed. */
  order: string;
  production: OrderProduction;
  writable: boolean;
  /** The choices of a plugin screen, to fill in the forms. */
  fill: readonly PartChoice[];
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
      {form && waiting.some((item) => chosen(fill, item)) ? (
        <p className="form__notice">{t("orders.production.fromScreen")}</p>
      ) : null}
      {form
        ? waiting.map((item) => (
            <PartForm
              key={item.line + item.part}
              t={t}
              locale={locale}
              item={item}
              fill={fill}
              action={completeOrderPartAction}
              save={t("orders.production.save")}
            >
              <input type="hidden" name="quote" value={quote} />
              <input type="hidden" name="order" value={order} />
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
            </PartForm>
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
