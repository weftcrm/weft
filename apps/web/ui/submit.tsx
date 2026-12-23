// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import { type MouseEvent, useEffect, useRef, useState } from "react";
import { useFormStatus } from "react-dom";
import { Icon } from "./icon";
import { ModifierKey } from "./modifier-key";
import { PENDING, watchForm } from "./outside-form";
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
  const { pending: inside } = useFormStatus();
  const outside = useOutsidePending(form);
  const pending = inside || outside.pending;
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
      onClick={outside.guard}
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

/** useFormStatus sees only the form around the button, so a button outside its
 * form learns the pending state from FormPending inside that form (watchForm). */
function useOutsidePending(id: string | undefined) {
  const [pending, setPending] = useState(false);
  const watch = useRef<ReturnType<typeof watchForm> | null>(null);
  useEffect(() => {
    const form = id ? document.getElementById(id) : null;
    if (!form) return;
    const watching = watchForm(form, setPending);
    watch.current = watching;
    return () => {
      watching.stop();
      watch.current = null;
    };
  }, [id]);
  const guard = (event: MouseEvent) => watch.current?.press(event);
  return { pending, guard };
}

/** Put inside a form whose Submit button sits elsewhere (the form prop). */
export function FormPending() {
  const { pending } = useFormStatus();
  const mark = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    mark.current?.closest("form")?.dispatchEvent(new CustomEvent(PENDING, { detail: pending }));
  }, [pending]);
  return <span ref={mark} hidden />;
}
