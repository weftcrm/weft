// SPDX-License-Identifier: AGPL-3.0-only
// The person's own preferences (slice S24b): light, dark or the system's
// colours, and the switch of the single-key shortcuts (WCAG 2.1.4). Only the
// person changes them; they follow the person on every device. A link leads a
// person whose roles update the company theme to its editor.
import type { Appearance } from "@weft/core";
import type { Translate } from "../../i18n/translate";
import { APPEARANCE_PATH, PREFERENCE_ANSWERS, PREFERENCES_ANCHOR } from "../../lib/appearance";
import { errorKey } from "../../lib/forms";
import { Icon } from "../../ui/icon";
import { Submit } from "../../ui/submit";
import { savePreferencesAction } from "./appearance/actions";

export function PreferencesSection({
  t,
  appearance,
  answer,
}: {
  t: Translate;
  appearance: Appearance;
  answer: unknown;
}) {
  const result = errorKey(PREFERENCE_ANSWERS, answer);
  return (
    <section
      className="room__section"
      id={PREFERENCES_ANCHOR}
      aria-labelledby="settings-preferences-heading"
    >
      <h2 className="room__heading" id="settings-preferences-heading">
        {t("settings.preferences.heading")}
      </h2>
      <p className="room__text">{t("settings.preferences.intro")}</p>
      {result === undefined ? null : (
        <p
          className={result === "saved" ? "form__notice" : "form__error"}
          role={result === "saved" ? "status" : "alert"}
        >
          {t(`settings.preferences.answer.${result}`)}
        </p>
      )}
      <form className="form" action={savePreferencesAction}>
        <fieldset className="field">
          <legend className="field__label">{t("settings.preferences.mode")}</legend>
          <div className="segmented">
            {(["light", "dark", "system"] as const).map((mode) => (
              <label key={mode} className="segmented__option">
                <input
                  type="radio"
                  name="mode"
                  value={mode}
                  defaultChecked={appearance.mode === mode}
                />
                <Icon
                  name={mode === "dark" ? "moon" : mode === "light" ? "sun" : "sliders"}
                  size={15}
                />
                {t(`settings.preferences.mode.${mode}`)}
              </label>
            ))}
          </div>
          <p className="field__hint">{t("settings.preferences.mode.hint")}</p>
        </fieldset>
        <div className="field">
          <label className="choices__option">
            <input
              type="checkbox"
              name="singleKey"
              aria-describedby="settings-single-key-hint"
              defaultChecked={appearance.singleKey}
            />
            {t("settings.preferences.singleKey")}
          </label>
          <p className="field__hint" id="settings-single-key-hint">
            {t("settings.preferences.singleKey.hint")}
          </p>
        </div>
        <Submit primary label={t("settings.preferences.save")} />
      </form>
      {appearance.canChangeTheme ? (
        <p className="settings__theme">
          <a href={APPEARANCE_PATH}>
            <span className="settings__specimen" aria-hidden="true">
              Aa
            </span>
            {t("appearance.title")}
            <Icon name="arrow-right" size={15} />
          </a>
          {t("settings.preferences.theme")}
        </p>
      ) : null}
    </section>
  );
}
