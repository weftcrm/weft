// SPDX-License-Identifier: AGPL-3.0-only
"use client";
// The form of a new contact (slice S16): before adding the contact, it asks
// the server whether the company may hold it already, and shows what the
// person may learn of that: the contacts they see, as links, and of one they
// do not see only its site and its assignee, as their roles allow. The second
// press of the button adds the contact anyway; changing a field asks again.
// An answer counts only for the values it was asked about: when a field
// changed while the check ran, the answer is dropped, nothing is sent, and the
// next press checks the values in the form.
//
// The check never stops the creation. Without JavaScript, or when the check
// fails, the form is sent as it is, and the server decides as for any other
// contact (actions.ts).
import { type ReactNode, useEffect, useRef, useState, useTransition } from "react";
import type { DuplicateWarning } from "../../../lib/contacts";
import { Icon } from "../../../ui/icon";
import { Submit } from "../../../ui/submit";

/** The values of a form, in order, as one string to compare. */
function valuesOf(data: FormData): string {
  return JSON.stringify(
    Array.from(data.entries(), ([name, value]) => [
      name,
      typeof value === "string" ? value : value.name,
    ]),
  );
}

export interface NewContactFormTexts {
  readonly submit: string;
  readonly confirm: string;
  readonly title: string;
  readonly seen: string;
  readonly reference: string;
}

export function NewContactForm({
  action,
  check,
  texts,
  children,
}: {
  action: (form: FormData) => Promise<void>;
  check: (form: FormData) => Promise<DuplicateWarning | null>;
  texts: NewContactFormTexts;
  children: ReactNode;
}) {
  const form = useRef<HTMLFormElement>(null);
  // True once the check answered for the values in the form: the next submit
  // goes to the server.
  const checked = useRef(false);
  const [warning, setWarning] = useState<DuplicateWarning | null>(null);
  const [pending, startTransition] = useTransition();

  useEffect(() => {
    // A warning adds several lines before the submit. Keep the new label in
    // view without moving keyboard focus or changing how confirmation works.
    if (warning)
      form.current?.querySelector('button[type="submit"]')?.scrollIntoView({ block: "nearest" });
  }, [warning]);

  const send = () => {
    checked.current = true;
    form.current?.requestSubmit();
  };

  return (
    <form
      ref={form}
      data-quick-submit=""
      className="form"
      action={action}
      onChange={() => {
        checked.current = false;
        setWarning(null);
      }}
      onSubmit={(event) => {
        if (checked.current) return;
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const asked = valuesOf(data);
        startTransition(async () => {
          let found: DuplicateWarning | null = null;
          try {
            found = await check(data);
          } catch {
            found = null;
          }
          // The answer is for the values asked about only.
          const now = form.current;
          if (now === null || valuesOf(new FormData(now)) !== asked) return;
          if (found === null) {
            send();
            return;
          }
          checked.current = true;
          setWarning(found);
        });
      }}
    >
      {children}
      {warning === null ? null : (
        <div className="duplicates" role="status" data-testid="duplicate-warning">
          <p className="duplicates__title">
            <Icon name="alert" />
            {texts.title}
          </p>
          {warning.seen.length === 0 ? null : (
            <>
              <p className="duplicates__text">{texts.seen}</p>
              <ul className="duplicates__list">
                {warning.seen.map((seen) => (
                  <li key={seen.href}>
                    <a href={seen.href}>
                      {seen.label}
                      <Icon name="arrow-right" size={14} />
                    </a>
                  </li>
                ))}
              </ul>
            </>
          )}
          {warning.notes.map((note) => (
            <p key={note} className="duplicates__text">
              {note}
            </p>
          ))}
        </div>
      )}
      <Submit
        primary
        disabled={pending}
        reference={texts.reference}
        quick
        label={warning === null ? texts.submit : texts.confirm}
      />
    </form>
  );
}
