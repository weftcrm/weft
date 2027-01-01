// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import type { FieldSchema } from "@weft/core/record-schema";
import { type ComponentProps, useId, useState } from "react";
import type { MessageKey } from "../../i18n/translate";
import { type DraftField, fieldName, kinds } from "./field-draft";
import { controlKind } from "./field-value";

export type FieldTexts = Readonly<
  Record<Exclude<Extract<MessageKey, `custom.${string}`>, `custom.index.${string}`>, string>
>;

export function FieldEditor({
  row,
  change,
  texts,
  error,
  mandatory = false,
}: {
  row: DraftField;
  change: (next: DraftField) => void;
  texts: FieldTexts;
  /** Whether a field can be mandatory. */
  mandatory?: boolean;
  error: Extract<keyof FieldTexts, `custom.answer.${string}`> | undefined;
}) {
  const id = useId();
  const options = error === "custom.answer.options" || error === "custom.answer.duplicateOption";
  const forced = error === "custom.answer.mandatory";
  const named = error && !options && !forced;
  const invalid = { "aria-invalid": true, "aria-describedby": id };
  const { published } = row;
  if (published?.complex)
    return (
      <>
        <strong>{row.name}</strong>
        <span className="field__hint">{texts["custom.draft.complex"]}</span>
        <PublishedNote id={id} texts={texts} error={error} />
      </>
    );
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
          // Only what stands in the field changes here. Everything else reads fieldName already.
          onBlur={() => {
            const name = fieldName(row);
            if (name !== row.name) change({ ...row, name });
          }}
          {...(named ? invalid : {})}
        />
      </label>
      {published ? (
        <PublishedNote id={id} texts={texts} error={error} />
      ) : (
        named && (
          <p className="form__error" id={id} role="alert">
            {texts[error]}
          </p>
        )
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
      {mandatory && (
        <label className="choices__option">
          <input
            type="checkbox"
            autoComplete="off"
            checked={!!row.required}
            onChange={(event) => change({ ...row, required: event.target.checked })}
            {...(forced ? invalid : {})}
          />
          {texts["custom.draft.required"]}
        </label>
      )}
      {error && forced && (
        <p className="form__error" id={id} role="alert">
          {texts[error]}
        </p>
      )}
    </>
  );
}

/** What cannot change, said before someone tries. It becomes the reason of the refusal. */
function PublishedNote({
  id,
  texts,
  error,
}: {
  id: string;
  texts: FieldTexts;
  error: keyof FieldTexts | undefined;
}) {
  return error ? (
    <p className="form__error" id={id} role="alert">
      {texts[error]}
    </p>
  ) : (
    <span className="field__hint">{texts["custom.answer.published"]}</span>
  );
}

/** The words of a control: without a value, yes and no, and a text that is empty. */
export interface FieldWords {
  readonly none: string;
  readonly yes: string;
  readonly no: string;
  readonly empty: string;
}

/** One control for each simple type. The preview of a draft and the contact show the same. */
export function FieldControl({
  field,
  typed,
  change,
  words,
  ...props
}: {
  field: FieldSchema;
  typed: string | null;
  change: (typed: string | null) => void;
  words: FieldWords;
} & Pick<
  ComponentProps<"input">,
  "id" | "aria-invalid" | "aria-describedby" | "aria-required" | "onBlur"
>) {
  const kind = controlKind(field);
  if (kind === "boolean" || kind === "choice") {
    const options =
      kind === "boolean"
        ? [
            { value: "true", label: words.yes },
            { value: "false", label: words.no },
          ]
        : field.type === "string"
          ? [...new Set(field.enum)].map((option) => ({
              value: JSON.stringify(option),
              label: option || words.empty,
            }))
          : [];
    // An answer of before the field changed stays readable until the person picks another.
    if (typed !== null && !options.some(({ value }) => value === typed))
      options.push({ value: typed, label: typed });
    return (
      <select
        id={props.id}
        aria-invalid={props["aria-invalid"]}
        aria-describedby={props["aria-describedby"]}
        aria-required={props["aria-required"]}
        className="field__input"
        autoComplete="off"
        value={typed ?? ""}
        onChange={(event) => change(event.target.value || null)}
      >
        <option value="">{words.none}</option>
        {options.map(({ value, label }) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </select>
    );
  }
  return (
    <input
      {...props}
      className="field__input"
      autoComplete="off"
      type="text"
      inputMode={kind === "number" ? "decimal" : undefined}
      placeholder={typed === null ? words.none : undefined}
      value={typed ?? ""}
      onChange={(event) => change(event.target.value)}
    />
  );
}

export function SampleField({
  field,
  texts,
  required = false,
}: {
  field: FieldSchema;
  texts: FieldTexts;
  required?: boolean;
}) {
  const id = useId();
  const [typed, setTyped] = useState<string | null>(null);
  if (controlKind(field) === "json")
    return (
      <div className="field">
        <span className="field__label">{field.title}</span>
        <span className="field__hint">{texts["custom.draft.complex"]}</span>
      </div>
    );
  return (
    <div className="field">
      <label className="field__label" htmlFor={id}>
        {field.title || texts["custom.draft.new"]}
      </label>
      <FieldControl
        id={id}
        field={field}
        typed={typed}
        change={(next) => setTyped(next || null)}
        words={{
          none: "—",
          yes: texts["custom.draft.yes"],
          no: texts["custom.draft.no"],
          empty: texts["custom.value.empty"],
        }}
      />
      {required && <span className="field__hint">{texts["custom.draft.required"]}</span>}
    </div>
  );
}
