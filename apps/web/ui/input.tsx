// SPDX-License-Identifier: AGPL-3.0-only
// A labelled input of the core's own forms (setup, sign-in, second factor), drawn like the
// field building block. Not a plugin block: plugins get no password field.
import { useId } from "react";

export function Input({
  name,
  label,
  hint,
  type = "text",
  autoComplete,
  inputMode,
  min,
  max,
  defaultValue,
}: {
  name: string;
  label: string;
  hint?: string;
  type?: "text" | "email" | "password" | "number";
  autoComplete: string;
  inputMode?: "numeric";
  min?: number;
  max?: number;
  /** Never a secret: shown again in the page. */
  defaultValue?: string;
}) {
  const id = useId();
  const hintId = `${id}hint`;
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
        autoComplete={autoComplete}
        inputMode={inputMode}
        min={min}
        max={max}
        defaultValue={defaultValue}
        required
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
