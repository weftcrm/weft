// SPDX-License-Identifier: AGPL-3.0-only
import type { FieldSchema } from "@weft/core/record-schema";
import { useId } from "react";
import type { MessageKey } from "../../i18n/translate";
import { type DraftField, kinds } from "./field-draft";

export type FieldTexts = Readonly<
  Record<Exclude<Extract<MessageKey, `custom.${string}`>, `custom.index.${string}`>, string>
>;

export function FieldEditor({
  row,
  change,
  texts,
  error,
}: {
  row: DraftField;
  change: (next: DraftField) => void;
  texts: FieldTexts;
  error: Extract<keyof FieldTexts, `custom.answer.${string}`> | undefined;
}) {
  const id = useId();
  const options = error === "custom.answer.options" || error === "custom.answer.duplicateOption";
  const invalid = { "aria-invalid": true, "aria-describedby": id };
  return (
    <>
      <label className="field">
        <span className="field__label">{texts["custom.draft.name"]}</span>
        <input
          className="field__input"
          autoComplete="off"
          placeholder={texts["custom.draft.placeholder"]}
          value={row.name}
          onChange={(event) => change({ ...row, name: event.target.value })}
          {...(error && !options ? invalid : {})}
        />
      </label>
      {error && !options && (
        <p className="form__error" id={id} role="alert">
          {texts[error]}
        </p>
      )}
      <fieldset className="field">
        <legend className="field__label">{texts["custom.draft.kind"]}</legend>
        <div className="segmented">
          {kinds.map((kind) => (
            <label key={kind} className="segmented__option">
              <input
                type="radio"
                autoComplete="off"
                name={id}
                checked={row.kind === kind}
                onChange={() => change({ ...row, kind })}
              />
              {texts[`custom.draft.${kind}`]}
            </label>
          ))}
        </div>
      </fieldset>
      {row.kind === "choice" && (
        <label className="field">
          <span className="field__label">{texts["custom.draft.choices"]}</span>
          <textarea
            rows={3}
            className="field__input"
            value={row.choices}
            onChange={(event) => change({ ...row, choices: event.target.value })}
            {...(options ? invalid : {})}
          />
        </label>
      )}
      {error && options && (
        <p className="form__error" id={id} role="alert">
          {texts[error]}
        </p>
      )}
    </>
  );
}

export function SampleField({ field, texts }: { field: FieldSchema; texts: FieldTexts }) {
  const id = useId();
  const choices =
    field.type === "boolean"
      ? [texts["custom.draft.yes"], texts["custom.draft.no"]]
      : field.type === "string"
        ? field.enum
        : undefined;
  return (
    <label className="field" htmlFor={id}>
      <span className="field__label">{field.title || texts["custom.draft.new"]}</span>
      {choices ? (
        <select id={id} className="field__input" defaultValue="">
          <option value="">—</option>
          {[...new Set(choices)].map((option) => (
            <option key={option}>{option}</option>
          ))}
        </select>
      ) : (
        <input
          id={id}
          className="field__input"
          autoComplete="off"
          type={field.type === "number" ? "number" : "text"}
          step={field.type === "number" ? "any" : undefined}
        />
      )}
    </label>
  );
}
