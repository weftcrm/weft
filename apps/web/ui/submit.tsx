// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import { useFormStatus } from "react-dom";
import { Icon } from "./icon";
import { ModifierKey } from "./modifier-key";
import { command } from "./page-commands";

/** The same native submit is used with a click, from the palette, or with Ctrl/⌘ Enter. */
export function Submit({
  label,
  shortLabel,
  primary = false,
  quick = false,
  reference,
  disabled = false,
  undo = false,
  form,
  ghost = false,
}: {
  label: string;
  shortLabel?: string;
  primary?: boolean;
  quick?: boolean;
  reference?: string;
  disabled?: boolean;
  undo?: boolean;
  /** The id of the form it submits, when the button sits outside that form. */
  form?: string;
  /** A quiet button, for an action such as disconnecting. */
  ghost?: boolean;
}) {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      form={form}
      className={
        primary
          ? "button button--primary submit"
          : ghost
            ? "button button--ghost submit"
            : "button submit"
      }
      aria-label={shortLabel === undefined ? undefined : label}
      disabled={disabled || pending}
      aria-busy={pending || disabled}
      {...(quick && reference ? command("submit", label, undefined, reference) : {})}
    >
      {undo ? <Icon name="undo" size={15} /> : null}
      {shortLabel ?? label}
      {quick ? (
        <span className="keys keys--modified" aria-hidden="true">
          <ModifierKey />
          <kbd className="kbd">↵</kbd>
        </span>
      ) : null}
    </button>
  );
}
