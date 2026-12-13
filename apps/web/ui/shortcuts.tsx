// SPDX-License-Identifier: AGPL-3.0-only
"use client";
// Keyboard shortcuts and the command bar (slice S24b, DESIGN.md section 8).
//
// ⌘K or Ctrl+K opens the command bar from anywhere: shortcuts with a modifier
// are always on. Single-character shortcuts (G then a letter to move between
// sections, / to search, ? to list the shortcuts) work only when focus is not
// in a text field, where they type the character, and only while the person
// keeps them on in their preferences; the root element carries that choice
// (data-shortcuts), read at each key press so a change applies at once. This
// meets WCAG 2.1.4 (Character Key Shortcuts).
import { useRouter } from "next/navigation";
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

export interface Command {
  readonly id: string;
  readonly label: string;
  readonly group: string;
  readonly href: string;
  readonly keys?: readonly string[];
}

export interface ShortcutTexts {
  readonly search: string;
  readonly placeholder: string;
  readonly empty: string;
  readonly hint: string;
  readonly help: string;
  readonly close: string;
  readonly list: readonly { readonly keys: readonly string[]; readonly text: string }[];
}

/** G then this key goes to the address. */
export const SEQUENCES: Readonly<Record<string, string>> = Object.freeze({
  c: "/contacts",
  a: "/agenda",
  s: "/settings",
  ",": "/settings",
  n: "/notifications",
});

/** True when a key typed here is text: an input that takes text, a text area, a list, an editable area. */
export function typesText(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true;
  if (target instanceof HTMLInputElement) {
    return ![
      "button",
      "checkbox",
      "radio",
      "submit",
      "reset",
      "range",
      "color",
      "file",
      "image",
    ].includes(target.type);
  }
  return false;
}

function singleKeysOn(): boolean {
  return document.documentElement.getAttribute("data-shortcuts") !== "off";
}

function Keys({ keys }: { keys: readonly string[] }) {
  return (
    <span className="keys" aria-hidden="true">
      {keys.map((key) => (
        <kbd key={key}>{key}</kbd>
      ))}
    </span>
  );
}

export function Shortcuts({
  commands,
  texts,
}: {
  commands: readonly Command[];
  texts: ShortcutTexts;
}) {
  const router = useRouter();
  const bar = useRef<HTMLDialogElement>(null);
  const help = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const pending = useRef<number | null>(null);
  const listId = useId();

  const found = useMemo(() => {
    const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    return commands.filter((command) =>
      words.every((word) => command.label.toLocaleLowerCase().includes(word)),
    );
  }, [commands, query]);

  const openBar = useCallback(() => {
    help.current?.close();
    setQuery("");
    setActive(0);
    if (bar.current !== null && !bar.current.open) bar.current.showModal();
    input.current?.focus();
  }, []);

  const go = useCallback(
    (href: string) => {
      bar.current?.close();
      router.push(href);
    },
    [router],
  );

  useEffect(() => {
    function onKey(event: globalThis.KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing) return;
      // ⌘K / Ctrl+K: always on, even in a text field.
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "k") {
        event.preventDefault();
        openBar();
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (!singleKeysOn() || typesText(event.target)) return;
      if (bar.current?.open || help.current?.open) return;
      const key = event.key.toLowerCase();
      if (pending.current !== null) {
        window.clearTimeout(pending.current);
        pending.current = null;
        const fromMenu = commands.find(
          (command) => command.keys?.[0] === "G" && command.keys[1]?.toLocaleLowerCase() === key,
        )?.href;
        const href = fromMenu ?? SEQUENCES[key];
        if (href !== undefined) {
          event.preventDefault();
          router.push(href);
        }
        return;
      }
      if (key === "g") {
        pending.current = window.setTimeout(() => {
          pending.current = null;
        }, 1500);
        return;
      }
      if (event.key === "?") {
        event.preventDefault();
        help.current?.showModal();
        return;
      }
      if (event.key === "/") {
        const search = document.querySelector<HTMLInputElement>("input[type='search']");
        event.preventDefault();
        if (search !== null) search.focus();
        else openBar();
      }
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [commands, openBar, router]);

  function onInputKey(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActive((index) => (found.length === 0 ? 0 : (index + 1) % found.length));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive((index) => (found.length === 0 ? 0 : (index - 1 + found.length) % found.length));
    } else if (event.key === "Enter") {
      const command = found[active];
      if (command !== undefined) {
        event.preventDefault();
        go(command.href);
      }
    }
  }

  const groups = [...new Set(found.map((command) => command.group))];
  const current = found[active];
  return (
    <>
      <button type="button" className="shell__search" onClick={openBar} aria-haspopup="dialog">
        <span>{texts.search}</span>
        <Keys keys={["⌘", "K"]} />
      </button>
      <dialog ref={bar} className="dialog" aria-label={texts.search}>
        <input
          ref={input}
          className="command__input"
          type="text"
          role="combobox"
          // With no command found there is no list: the combobox is collapsed
          // and the empty answer is read out instead (ARIA listbox pattern).
          aria-expanded={found.length > 0}
          aria-controls={found.length > 0 ? listId : undefined}
          aria-activedescendant={current === undefined ? undefined : `${listId}-${current.id}`}
          aria-label={texts.search}
          placeholder={texts.placeholder}
          autoComplete="off"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActive(0);
          }}
          onKeyDown={onInputKey}
        />
        <p className="command__empty" role="status" hidden={found.length > 0}>
          {found.length === 0 ? texts.empty : null}
        </p>
        <div id={listId} role="listbox" aria-label={texts.search} hidden={found.length === 0}>
          {groups.map((group) => (
            // biome-ignore lint/a11y/useSemanticElements: a group of options inside a listbox is role group (ARIA listbox pattern), not a fieldset of a form
            <div key={group} role="group" aria-label={group} className="command__group">
              <div className="command__label" aria-hidden="true">
                {group}
              </div>
              {found
                .filter((command) => command.group === group)
                .map((command) => (
                  // biome-ignore lint/a11y/useKeyWithClickEvents: the input above drives the keyboard (aria-activedescendant)
                  <div
                    key={command.id}
                    id={`${listId}-${command.id}`}
                    role="option"
                    tabIndex={-1}
                    aria-selected={command === current}
                    className="command__item"
                    onClick={() => go(command.href)}
                    onMouseMove={() => setActive(found.indexOf(command))}
                  >
                    <span>{command.label}</span>
                    {command.keys === undefined ? null : <Keys keys={command.keys} />}
                  </div>
                ))}
            </div>
          ))}
        </div>
        <p className="command__foot">{texts.hint}</p>
      </dialog>
      <dialog ref={help} className="dialog" aria-labelledby={`${listId}-help`}>
        <div className="dialog__body">
          <h2 className="dialog__title" id={`${listId}-help`}>
            {texts.help}
          </h2>
          <dl className="shortcuts">
            {texts.list.map((entry) => (
              <div key={entry.text} style={{ display: "contents" }}>
                <dt>
                  {entry.keys.map((key) => (
                    <kbd key={key}>{key}</kbd>
                  ))}
                </dt>
                <dd>{entry.text}</dd>
              </div>
            ))}
          </dl>
          <form method="dialog" className="dialog__actions">
            <button type="submit" className="button">
              {texts.close}
            </button>
          </form>
        </div>
      </dialog>
    </>
  );
}
