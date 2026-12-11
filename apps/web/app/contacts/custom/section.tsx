// SPDX-License-Identifier: AGPL-3.0-only
import type { ContactCustomSettings, ContactCustomView } from "@weft/core";
import type { Translate } from "../../../i18n/translate";
import { errorKey } from "../../../lib/forms";
import { JsonEditor } from "../../records/json-editor";
import { publishContactFieldsAction, setCustomValueAction } from "./actions";

function Answer({ t, value }: { t: Translate; value: unknown }) {
  const answer = errorKey(
    ["saved", "denied", "json", "schema", "data", "limit", "non_additive"],
    value,
  );
  return answer === undefined ? null : (
    <p role={answer === "saved" ? "status" : "alert"}>{t(`custom.answer.${answer}`)}</p>
  );
}

export function CustomFieldSettings({
  t,
  view,
  answer,
}: {
  t: Translate;
  view: ContactCustomSettings;
  answer: unknown;
}) {
  return (
    <section
      className="room__section"
      id="contact-custom-settings"
      aria-labelledby="contact-custom-settings-heading"
    >
      <h2 className="room__heading" id="contact-custom-settings-heading">
        {t("custom.settings.heading")}
      </h2>
      <p>{t("custom.settings.hint")}</p>
      {view.privateKeys.length > 0 ? (
        <p>{t("custom.privateKeys", { keys: view.privateKeys.join(", ") })}</p>
      ) : null}
      <Answer t={t} value={answer} />
      <form className="form" action={publishContactFieldsAction}>
        <JsonEditor
          key={view.schema}
          name="schema"
          label={t("custom.schema")}
          initial={view.schema}
          limits={view.limits}
          sizeText={t("records.byteCount", { max: view.limits.schemaBytes })}
          unavailableText={t("records.byteCountUnavailable", { max: view.limits.schemaBytes })}
        />
        <label>
          {t("custom.access")}
          <select name="access">
            <option value="team">{t("custom.team")}</option>
            <option value="owner">{t("custom.owner")}</option>
          </select>
        </label>
        <button className="button" type="submit">
          {t("custom.publish")}
        </button>
      </form>
    </section>
  );
}

export function ContactCustomFields({
  t,
  contact,
  view,
  answer,
}: {
  t: Translate;
  contact: string;
  view: ContactCustomView;
  answer: unknown;
}) {
  if (view.fields.length === 0) return null;
  return (
    <section
      className="room__section"
      id="contact-custom-fields"
      aria-labelledby="contact-custom-heading"
    >
      <h2 className="room__heading" id="contact-custom-heading">
        {t("custom.fields")}
      </h2>
      <Answer t={t} value={answer} />
      <ul className="status__history">
        {view.fields.map((field) => (
          <li key={field.id}>
            <strong>{field.label}</strong>{" "}
            {field.value === null ? t("contacts.value.none") : <code>{field.value}</code>}
            {field.edit ? (
              <details>
                <summary>{t("custom.edit", { field: field.label })}</summary>
                <form className="form" action={setCustomValueAction}>
                  <input type="hidden" name="contact" value={contact} />
                  <input type="hidden" name="field" value={field.id} />
                  <input type="hidden" name="access" value={field.access} />
                  <JsonEditor
                    key={field.value}
                    name="data"
                    label={t("custom.value", { field: field.label })}
                    initial={field.value ?? ""}
                    limits={view.limits}
                    sizeText={t("records.byteCount", { max: view.limits.dataBytes })}
                    unavailableText={t("records.byteCountUnavailable", {
                      max: view.limits.dataBytes,
                    })}
                  />
                  <button className="button" type="submit">
                    {t("custom.save")}
                  </button>
                  {field.value === null ? null : (
                    <button
                      className="button"
                      type="submit"
                      name="clear"
                      value="yes"
                      formNoValidate
                    >
                      {t("custom.clear")}
                    </button>
                  )}
                </form>
              </details>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
