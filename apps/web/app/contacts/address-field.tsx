// SPDX-License-Identifier: AGPL-3.0-only
"use client";
// The address of a contact, with suggestions while the person writes. The text always belongs to
// the person: an answer that comes late, or not at all, changes nothing, and nothing here stops
// the form.
import { type KeyboardEvent, useCallback, useEffect, useId, useRef, useState } from "react";

const PAUSE_MS = 350;
/** Under this many characters no address can be meant yet. */
const SHORTEST = 4;

interface Suggestion {
  readonly id: string;
  readonly text: string;
}
interface Answer {
  readonly suggestions?: readonly Suggestion[];
  readonly address?: string | null;
}

export interface AddressTexts {
  readonly list: string;
  /** Read out with the list: the first for one suggestion, and so on. */
  readonly found: readonly string[];
  /** The name that the provider wants beside its list. */
  readonly source: string;
  readonly sourceColor: string;
}

export function AddressField({
  contact,
  label,
  hint,
  maxLength,
  defaultValue,
  texts,
}: {
  /** Null in the form of a new contact. */
  contact: string | null;
  label: string;
  hint?: string | undefined;
  maxLength: number;
  defaultValue?: string | undefined;
  texts: AddressTexts;
}) {
  const id = useId();
  const [items, setItems] = useState<readonly Suggestion[]>([]);
  const [active, setActive] = useState(-1);
  const input = useRef<HTMLInputElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  // Each change of the field is a new turn, and an answer counts only in its own.
  const turn = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const request = useRef<AbortController>(undefined);
  /** The random id of the address being written: a choice, or an empty field, ends it. */
  const session = useRef<string>(undefined);
  const stopped = useRef(false);
  const writing = useRef(false);

  const open = items.length > 0;
  const close = useCallback(() => {
    setItems([]);
    setActive(-1);
  }, []);
  const cancel = useCallback(() => {
    turn.current++;
    clearTimeout(timer.current);
    request.current?.abort();
  }, []);

  useEffect(() => {
    // Once the form is sent, no answer may change what the person sent.
    const form = input.current?.form;
    const end = () => {
      cancel();
      close();
    };
    form?.addEventListener("submit", end);
    return () => {
      form?.removeEventListener("submit", end);
      cancel();
    };
  }, [cancel, close]);
  useEffect(() => {
    if (open) popup.current?.scrollIntoView({ block: "nearest" });
  }, [open]);

  async function ask(question: object): Promise<Answer | null> {
    const controller = new AbortController();
    request.current = controller;
    try {
      const response = await fetch("/contacts/address", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ contact, ...question }),
        signal: controller.signal,
      });
      const answer = (await response.json()) as Answer & { stop?: boolean };
      if (!response.ok || answer.stop) stopped.current = true;
      return response.ok ? answer : null;
    } catch {
      return null;
    }
  }

  function written() {
    cancel();
    close();
    const text = input.current?.value.trim() ?? "";
    if (text === "") session.current = undefined;
    if (stopped.current || text.length < SHORTEST) return;
    const mine = turn.current;
    timer.current = setTimeout(async () => {
      session.current ??= crypto.randomUUID();
      const answer = await ask({ session: session.current, text });
      // A list belongs to the field that has the focus, and to its last text.
      if (turn.current === mine && document.activeElement === input.current)
        setItems(answer?.suggestions ?? []);
    }, PAUSE_MS);
  }

  /** As if the person had written it: the form sees the change too. */
  function write(value: string) {
    const field = input.current;
    if (field === null) return;
    writing.current = true;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    writing.current = false;
  }

  async function choose(item: Suggestion) {
    cancel();
    close();
    write(item.text.slice(0, maxLength));
    const shown = input.current?.value;
    const mine = turn.current;
    const used = session.current;
    session.current = undefined;
    const answer = await ask({ session: used, place: item.id });
    const whole = answer?.address;
    // Without the whole address, the text of the chosen line stays.
    if (!whole || whole.length > maxLength) return;
    if (turn.current === mine && input.current?.value === shown) write(whole);
  }

  function onKeyDown(event: KeyboardEvent) {
    if (!open || event.nativeEvent.isComposing) return;
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    const current = items[active];
    if (step !== 0) {
      // Before the first line and after the last one is the field itself.
      const places = items.length + 1;
      setActive(((active + 1 + step + places) % places) - 1);
    } else if (event.key === "Enter" && current && !event.metaKey && !event.ctrlKey) {
      void choose(current);
    } else if (event.key === "Escape") {
      // Only the list: the window around the form stays open.
      event.stopPropagation();
      cancel();
      close();
    } else return;
    event.preventDefault();
  }

  return (
    <div className="field address">
      <label className="field__label" htmlFor={id}>
        {label}
      </label>
      <input
        ref={input}
        id={id}
        name="address"
        type="text"
        className="field__input"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={open ? `${id}list` : undefined}
        aria-activedescendant={active < 0 ? undefined : `${id}${active}`}
        aria-describedby={hint === undefined ? undefined : `${id}hint`}
        autoComplete="off"
        maxLength={maxLength}
        defaultValue={defaultValue}
        onChange={(event) => {
          if (!writing.current && !(event.nativeEvent as InputEvent).isComposing) written();
        }}
        onCompositionStart={cancel}
        onCompositionEnd={written}
        onKeyDown={onKeyDown}
        onBlur={() => {
          // The whole text of an address already chosen may still arrive.
          clearTimeout(timer.current);
          close();
        }}
      />
      {open ? (
        <div className="address__popup" ref={popup}>
          <div id={`${id}list`} role="listbox" aria-label={texts.list}>
            {items.map((item, index) => (
              // biome-ignore lint/a11y/useKeyWithClickEvents: the input above drives the keyboard (aria-activedescendant)
              <div
                key={item.id}
                id={`${id}${index}`}
                role="option"
                tabIndex={-1}
                aria-selected={index === active}
                className="address__option"
                // The field keeps the focus, and the list stays until the click.
                onMouseDown={(event) => event.preventDefault()}
                onMouseMove={() => setActive(index)}
                onClick={() => void choose(item)}
              >
                {item.text}
              </div>
            ))}
          </div>
          <p className="address__source" style={{ color: texts.sourceColor }} translate="no">
            {texts.source}
          </p>
        </div>
      ) : null}
      {hint === undefined ? null : (
        <p className="field__hint" id={`${id}hint`}>
          {hint}
        </p>
      )}
      <p className="visually-hidden" role="status">
        {texts.found[items.length - 1]}
      </p>
    </div>
  );
}
