// SPDX-License-Identifier: AGPL-3.0-only
"use client";
// Giving the selected contacts of one colleague to another, in the dialog of
// the list bar: the person, then what stops and which contacts stay, then what
// passed. The database decides each contact again.
import { unstable_rethrow } from "next/navigation";
import { type FormEvent, type Ref, useEffect, useRef, useState, useTransition } from "react";
import type { GroupAnswer } from "../lib/contacts";
import { Icon } from "./icon";

export interface GiveGroup {
  readonly action: (form: FormData) => Promise<GroupAnswer>;
  readonly from: string;
  readonly people: readonly { readonly id: string; readonly name: string }[];
  /** The list to read again at the end. */
  readonly list: string;
  readonly title: string;
  readonly short: string;
  readonly choose: string;
  readonly next: string;
  readonly nobody: string;
  readonly stayed: string;
  readonly failed: string;
}

export function GiveGroupDialog({
  ref,
  give,
  contacts,
  selected,
  close,
}: {
  ref: Ref<HTMLDialogElement>;
  give: GiveGroup;
  contacts: readonly string[];
  selected: string | undefined;
  close: string;
}) {
  const [answer, setAnswer] = useState<GroupAnswer | null>(null);
  const [pending, startTransition] = useTransition();
  const heading = useRef<HTMLHeadingElement>(null);
  // The button that was pressed is gone: the new heading takes the focus.
  useEffect(() => {
    if (answer !== null && !pending) heading.current?.focus();
  }, [answer, pending]);

  const send = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    startTransition(async () => {
      try {
        setAnswer(await give.action(form));
      } catch (error) {
        unstable_rethrow(error);
        setAnswer({ heading: give.failed, lines: [], stayed: [] });
      }
    });
  };
  const over = answer !== null && answer.to === undefined;
  return (
    <dialog
      ref={ref}
      className="dialog contact-dialog"
      aria-label={give.title}
      onClose={() => {
        if (over || pending) window.location.assign(give.list);
        else setAnswer(null);
      }}
    >
      <header>
        <h2 className="dialog__title" ref={heading} tabIndex={-1}>
          {answer?.heading ?? give.title}
        </h2>
        <form method="dialog">
          <button type="submit" className="button button--ghost" aria-label={close}>
            <Icon name="x" />
          </button>
        </form>
      </header>
      <form className="form" onSubmit={send}>
        <input type="hidden" name="from" value={give.from} />
        {contacts.map((id) => (
          <input key={id} type="hidden" name="contact" value={id} />
        ))}
        {over ? null : <strong>{selected}</strong>}
        {answer === null ? (
          give.people.length === 0 ? (
            <p className="room__text">{give.nobody}</p>
          ) : (
            <label>
              {give.choose}
              <select className="field__input" name="to" required defaultValue="">
                <option value="" disabled>
                  {give.choose}
                </option>
                {give.people.map(({ id, name }) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
          )
        ) : (
          <>
            <Lines items={answer.lines} />
            {answer.stayed.length === 0 ? null : (
              <>
                <strong>{give.stayed}</strong>
                <Lines items={answer.stayed} />
              </>
            )}
          </>
        )}
        {answer?.to ? (
          <>
            <input type="hidden" name="to" value={answer.to} />
            <input type="hidden" name="confirm" value="1" />
          </>
        ) : null}
        {over ? (
          <a className="button button--primary" href={give.list}>
            {close}
          </a>
        ) : give.people.length === 0 ? null : (
          <button
            type="submit"
            className={answer ? "button button--primary" : "button"}
            disabled={pending}
            aria-busy={pending}
          >
            {answer ? give.short : give.next}
          </button>
        )}
      </form>
    </dialog>
  );
}

function Lines({ items }: { items: readonly string[] }) {
  return items.length === 0 ? null : (
    <ul className="room__list field__hint">
      {items.map((item, index) => (
        // Two contacts may have the same name and the same reason.
        // biome-ignore lint/suspicious/noArrayIndexKey: the list never changes in place.
        <li key={index}>{item}</li>
      ))}
    </ul>
  );
}
