// SPDX-License-Identifier: AGPL-3.0-only
// The labelled inputs of the core's own forms (setup, sign-in, second factor, settings,
// contacts), drawn like the field building block. Not a plugin block: plugins get no
// password field.
import { useId } from "react";
import type { command } from "./page-commands";

export function Input({
  name,
  label,
  hint,
  error,
  type = "text",
  autoComplete,
  inputMode,
  min,
  max,
  maxLength,
  defaultValue,
  placeholder,
  focusCommand,
  required = true,
  readOnly = false,
  pattern,
}: {
  name: string;
  label: string;
  hint?: string | undefined;
  /** Why the last text of this field was refused. */
  error?: string | undefined;
  placeholder?: string;
  focusCommand?: ReturnType<typeof command>;
  type?:
    | "text"
    | "email"
    | "password"
    | "number"
    | "tel"
    | "search"
    | "date"
    | "time"
    | "datetime-local";
  autoComplete: string;
  inputMode?: "numeric" | "decimal" | "email";
  min?: number | string;
  max?: number | string;
  maxLength?: number;
  /** Never a secret: shown again in the page. */
  defaultValue?: string;
  /** Whether the form needs a value; the server checks again either way. */
  required?: boolean;
  readOnly?: boolean;
  pattern?: string;
}) {
  const id = useId();
  const hintId = `${id}hint`;
  const errorId = `${id}error`;
  const about = [error && errorId, hint !== undefined && hintId].filter(Boolean).join(" ");
  return (
    <div className="field">
      <label className="field__label" htmlFor={id}>
        {label}
      </label>
      <input
        id={id}
        name={name}
        type={type}
        className="field__input"
        {...focusCommand}
        placeholder={placeholder}
        autoComplete={autoComplete}
        inputMode={inputMode}
        min={min}
        max={max}
        maxLength={maxLength}
        defaultValue={defaultValue}
        required={required}
        readOnly={readOnly}
        pattern={pattern}
        aria-invalid={error ? true : undefined}
        aria-describedby={about || undefined}
      />
      {error ? (
        <p className="form__error" id={errorId}>
          {error}
        </p>
      ) : null}
      {hint === undefined ? null : (
        <p className="field__hint" id={hintId}>
          {hint}
        </p>
      )}
    </div>
  );
}

/** A labelled choice of one value among `options`, drawn like Input. */
export function Select({
  name,
  label,
  hint,
  options,
  defaultValue,
  required = true,
}: {
  name: string;
  label: string;
  hint?: string | undefined;
  options: readonly { value: string; label: string }[];
  defaultValue?: string;
  required?: boolean;
}) {
  const id = useId();
  const hintId = `${id}hint`;
  return (
    <div className="field">
      <label className="field__label" htmlFor={id}>
        {label}
      </label>
      <select
        id={id}
        name={name}
        className="field__input"
        aria-label={label}
        defaultValue={defaultValue}
        required={required}
        aria-describedby={hint === undefined ? undefined : hintId}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      {hint === undefined ? null : (
        <p className="field__hint" id={hintId}>
          {hint}
        </p>
      )}
    </div>
  );
}

/** A labelled text of several lines, drawn like Input. */
export function TextArea({
  name,
  label,
  hint,
  maxLength,
  defaultValue,
  onChange,
  required = true,
  disabled = false,
  rows = 4,
}: {
  name: string;
  label: string;
  hint?: string;
  maxLength?: number;
  defaultValue?: string;
  onChange?: React.ChangeEventHandler<HTMLTextAreaElement>;
  required?: boolean;
  disabled?: boolean;
  rows?: number;
}) {
  const id = useId();
  const hintId = `${id}hint`;
  return (
    <div className="field field--wide">
      <label className="field__label" htmlFor={id}>
        {label}
      </label>
      <textarea
        id={id}
        name={name}
        className="field__input"
        rows={rows}
        maxLength={maxLength}
        defaultValue={defaultValue}
        onChange={onChange}
        required={required}
        disabled={disabled}
        aria-describedby={hint === undefined ? undefined : hintId}
      />
      {hint === undefined ? null : (
        <p className="field__hint" id={hintId}>
          {hint}
        </p>
      )}
    </div>
  );
}

/** The reason a form was refused, read out when the page opens. */
export function FormError({ text }: { text: string | undefined }) {
  if (text === undefined) return null;
  return (
    <p className="form__error" role="alert">
      {text}
    </p>
  );
}
