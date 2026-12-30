// SPDX-License-Identifier: AGPL-3.0-only
import type { ContactCustomForm, ContactCustomSettings } from "@weft/core";
import { readFieldSchema, readRecordSchema } from "@weft/core/record-schema";
import type { Locale } from "../../../i18n/locale";
import en from "../../../i18n/messages/en.json";
import type { MessageKey, Translate } from "../../../i18n/translate";
import { errorKey } from "../../../lib/forms";
import { fieldCount } from "../../records/field-draft";
import type { FieldTexts } from "../../records/field-editor";
import { requestContactIndexAction } from "./actions";
import { ContactFieldDraft } from "./draft";
import { ContactValues, LostValues } from "./values";

export function CustomFieldSettings({
  person,
  t,
  view,
}: {
  person: string;
  t: Translate;
  view: ContactCustomSettings;
}) {
  const base = readRecordSchema(view.schema, view.limits);
  const remaining = view.limits.fields - fieldCount(base);
  const versions = view.limits.versions - view.version;
  const texts = Object.fromEntries(
    (Object.keys(en) as MessageKey[])
      .filter((key) => key.startsWith("custom.") && !key.startsWith("custom.index."))
      .map((key) => [key, t(key)]),
  ) as FieldTexts;
  return (
    <section
      className="room__section"
      id="contact-custom-settings"
      aria-labelledby="contact-custom-settings-heading"
    >
      <h2 className="room__heading" id="contact-custom-settings-heading">
        {t("custom.settings.heading")}
      </h2>
      <p className="room__text">{t("custom.settings.hint")}</p>
      {view.version > 0 && (
        <details>
          <summary>{t("custom.draft.published", { version: view.version })}</summary>
          <ul className="room__list">
            {Object.entries(base.properties).map(([key, field]) => (
              <li key={key}>
                <strong>{field.title || key}</strong> ·{" "}
                {t(view.privateKeys.includes(key) ? "custom.owner" : "custom.team")}
                <div className="field__hint">
                  {field.type === "string"
                    ? t(field.enum ? "custom.draft.choice" : "custom.draft.text")
                    : field.type === "number" || field.type === "boolean"
                      ? t(`custom.draft.${field.type}`)
                      : t("custom.draft.complex")}
                </div>
              </li>
            ))}
          </ul>
          <details>
            <summary>{t("custom.schema")}</summary>
            <code>{view.schema}</code>
          </details>
        </details>
      )}
      <ContactFieldDraft
        person={person}
        full={!view.typeAvailable || remaining <= 0 || versions <= 0}
        base={base}
        view={view}
        texts={texts}
        remaining={remaining}
        count={t("custom.draft.count", { fields: view.limits.fields, remaining, versions })}
        customer={t("contacts.status.ready.customer")}
        sizeText={t("records.byteCount", { max: view.limits.schemaBytes })}
        unavailableText={t("records.byteCountUnavailable", { max: view.limits.schemaBytes })}
      />
    </section>
  );
}

export function ContactIndexSettings({
  t,
  view,
  answer,
}: {
  t: Translate;
  view: ContactCustomSettings;
  answer: unknown;
}) {
  if (view.indexes.length === 0) return null;
  const message = errorKey(["requested", "limit", "denied"], answer);
  return (
    <section
      className="room__section"
      id="contact-index-settings"
      aria-labelledby="contact-index-heading"
    >
      <h2 className="room__heading" id="contact-index-heading">
        {t("custom.index.heading")}
      </h2>
      <p className="room__text">{t("custom.index.hint", view.indexLimits)}</p>
      {message === undefined ? null : (
        <p role={message === "requested" ? "status" : "alert"}>
          {t(`custom.index.answer.${message}`)}
        </p>
      )}
      <p>
        <a href="/settings#contact-index-settings">{t("custom.index.refresh")}</a>
      </p>
      <ul className="list">
        {view.indexes.map((field) => (
          <li key={field.id}>
            <strong>{field.label}</strong>
            <p>{t(`custom.index.active.${field.active ?? "none"}`)}</p>
            {field.state === null ? null : (
              <p>
                {t(`custom.index.state.${field.state}`, {
                  mode: t(`custom.index.mode.${field.pending ?? field.active ?? "search"}`),
                })}
              </p>
            )}
            {field.reason === null ? null : <p>{t(`custom.index.reason.${field.reason}`)}</p>}
            {field.state === "queued" || field.state === "building" ? null : (
              <form className="form form--inline" action={requestContactIndexAction}>
                <input type="hidden" name="field" value={field.id} />
                <label className="field">
                  <span className="field__label">
                    {t("custom.index.modeLabel", { field: field.label })}
                  </span>
                  <select
                    className="field__input"
                    name="mode"
                    defaultValue={field.active ?? "search"}
                  >
                    <option value="search">{t("custom.index.mode.search")}</option>
                    <option value="unique">{t("custom.index.mode.unique")}</option>
                  </select>
                </label>
                <button className="button" type="submit">
                  {t("custom.index.request", { field: field.label })}
                </button>
              </form>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

export function ContactCustomFields({
  person,
  contact,
  absorbed = null,
  locale,
  view,
}: {
  person: string;
  contact: string;
  /** The contact this page was open on, when it was merged into this one. */
  absorbed?: string | null;
  locale: Locale;
  /** null when the person reads no field. */
  view: ContactCustomForm | null;
}) {
  const owner = `${person} ${contact}`;
  const editable = view?.fields.filter((field) => field.edit).map((field) => field.id) ?? [];
  return (
    <>
      <LostValues
        owner={owner}
        absorbed={absorbed && `${person} ${absorbed}`}
        locale={locale}
        editable={editable}
      />
      {view?.fields.length ? (
        <ContactValues
          owner={owner}
          contact={contact}
          locale={locale}
          limits={view.limits}
          fields={view.fields.map(({ key: _key, schema, ...field }) => ({
            ...field,
            definition: readFieldSchema(schema, view.limits),
          }))}
        />
      ) : null}
    </>
  );
}
