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
import { unstable_rethrow } from "next/navigation";
import { type ReactNode, useEffect, useRef, useState, useTransition } from "react";
import type { DuplicateWarning, TakeAnswer } from "../../../lib/contacts";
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
  /** The title when the check did not run, so nothing says the contact may exist. */
  readonly unchecked: string;
  readonly seen: string;
  readonly reference: string;
}

/** Only the form of a new contact has it: a correction takes no contact over. */
export interface TakeOver {
  readonly offer: (form: FormData) => Promise<TakeAnswer>;
  readonly take: (form: FormData) => Promise<TakeAnswer>;
  readonly texts: { readonly take: string; readonly confirm: string; readonly failed: string };
}

/**
 * Taking the contact over from a colleague, in two steps: the button, then who
 * loses it and how many relatives follow. Both read the values of the form as
 * they were checked: a change of a field takes the warning, and this, away.
 */
function Take({
  values,
  offer,
  take,
  onStep,
  texts,
}: TakeOver & {
  values: () => FormData;
  /** Tells the form whether the confirmation is open. */
  onStep: (confirming: boolean) => void;
}) {
  const [answer, setAnswer] = useState<TakeAnswer | null>(null);
  const [family, setFamily] = useState(false);
  const [pending, startTransition] = useTransition();
  const confirm = useRef<HTMLButtonElement>(null);
  const refusal = useRef<HTMLParagraphElement>(null);
  // The button that was pressed is gone: the focus goes to what took its place,
  // once the wait is over, because a disabled button takes no focus.
  useEffect(() => {
    if (answer !== null && !pending) (confirm.current ?? refusal.current)?.focus();
  }, [answer, pending]);

  const confirming = answer !== null && "seen" in answer;
  useEffect(() => {
    onStep(confirming);
    return () => onStep(false);
  }, [confirming, onStep]);

  const ask = (action: (form: FormData) => Promise<TakeAnswer>, more: [string, string][] = []) =>
    startTransition(async () => {
      const data = values();
      for (const [name, value] of more) data.set(name, value);
      try {
        setAnswer(await action(data));
      } catch (error) {
        // The page of the contact, once it is taken.
        unstable_rethrow(error);
        setAnswer({ refused: texts.failed });
      }
    });

  if (answer === null) {
    return (
      <div>
        <button type="button" className="button" disabled={pending} onClick={() => ask(offer)}>
          {texts.take}
        </button>
      </div>
    );
  }
  if ("refused" in answer) {
    return (
      <p ref={refusal} tabIndex={-1} className="duplicates__text">
        {answer.refused}
      </p>
    );
  }
  const { seen, text, family: relatives } = answer;
  return (
    <>
      <p className="duplicates__text">{text}</p>
      {relatives === null ? null : (
        <>
          <label className="choices__option">
            <input
              type="checkbox"
              checked={family}
              disabled={relatives.closed !== null}
              onChange={(event) => {
                // Not a field of the new contact: it does not ask for another check.
                event.stopPropagation();
                setFamily(event.target.checked);
              }}
            />
            {relatives.label}
          </label>
          {relatives.closed === null ? null : (
            <p className="duplicates__text">{relatives.closed}</p>
          )}
        </>
      )}
      <div>
        <button
          ref={confirm}
          type="button"
          className="button button--primary"
          disabled={pending}
          aria-busy={pending}
          onClick={() =>
            ask(take, [
              ["takeContact", seen.contact],
              ["takeFamily", seen.family],
              ...(family ? ([["takeRelatives", "1"]] as [string, string][]) : []),
            ])
          }
        >
          {texts.confirm}
        </button>
      </div>
    </>
  );
}

export function NewContactForm({
  action,
  check,
  takeOver,
  texts,
  children,
}: {
  action: (form: FormData) => Promise<void>;
  check: (form: FormData) => Promise<DuplicateWarning | null>;
  takeOver?: TakeOver;
  texts: NewContactFormTexts;
  children: ReactNode;
}) {
  const form = useRef<HTMLFormElement>(null);
  // True once the check answered for the values in the form: the next submit
  // goes to the server.
  const checked = useRef(false);
  const [warning, setWarning] = useState<DuplicateWarning | null>(null);
  // One full button at a time: that of the open confirmation, or the submit.
  const [confirming, setConfirming] = useState(false);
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
            {warning.limited ? texts.unchecked : texts.title}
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
          {warning.take && takeOver ? (
            <Take
              values={() => new FormData(form.current ?? undefined)}
              onStep={setConfirming}
              {...takeOver}
            />
          ) : null}
        </div>
      )}
      <Submit
        primary={!confirming}
        disabled={pending}
        reference={texts.reference}
        quick
        label={warning === null ? texts.submit : texts.confirm}
      />
    </form>
  );
}
