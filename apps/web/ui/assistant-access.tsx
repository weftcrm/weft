// SPDX-License-Identifier: AGPL-3.0-only
import type { Translate } from "../i18n/translate";

export function AssistantAccess({
  t,
  level: maximum,
  selected = maximum,
}: {
  t: Translate;
  level: "read" | "write";
  selected?: "read" | "write";
}) {
  return (
    <fieldset className="choices">
      <legend className="field__label">{t("assist.access")}</legend>
      {(["write", "read"] as const).map((level) =>
        level === "write" && maximum === "read" ? null : (
          <label key={level} className="choices__option">
            <input type="radio" name="level" value={level} defaultChecked={level === selected} />
            <span>
              <strong>{t(`assist.${level}`)}</strong>
              <span className="assistant-detail">{t(`assist.${level}Detail`)}</span>
            </span>
          </label>
        ),
      )}
    </fieldset>
  );
}
