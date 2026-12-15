// SPDX-License-Identifier: AGPL-3.0-only
"use client";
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
// Keyboard shortcuts and the command bar (slice S24b, DESIGN.md section 8).
//
// ⌘K or Ctrl+K opens the command bar from anywhere: shortcuts with a modifier
// are always on. Single-character shortcuts (G then a letter to move between
// sections, / to search, ? to list the shortcuts) work only when focus is not
// in a text field, where they type the character, and only while the person
// keeps them on in their preferences; the root element carries that choice
// (data-shortcuts), read at each key press so a change applies at once. This
// meets WCAG 2.1.4 (Character Key Shortcuts).
import { Icon, routeIcon } from "./icon";
import { ModifierKey } from "./modifier-key";
import { type PageCommand, pageCommands, reveal, runPageCommand } from "./page-commands";

export interface Command {
  readonly id: string;
  readonly label: string;
  readonly group: string;
  readonly href: string;
  readonly keys?: readonly string[];
}

export interface ShortcutTexts {
  readonly search: string;
  readonly actions: string;
  readonly placeholder: string;
  readonly empty: string;
  readonly hint: string;
  readonly context: string;
  readonly contacts: string;
  readonly searchContacts: string;
  readonly prompt: string;
  readonly searching: string;
  readonly unavailable: string;
  readonly hidden: string;
  readonly identity: string;
  readonly registered: string;
  readonly about: string;
  readonly off: string;
  readonly keys: string;
  readonly help: string;
  readonly close: string;
  readonly list: readonly { readonly keys: readonly string[]; readonly text: string }[];
}

/** G then this key goes to the address. */
export const SEQUENCES: Readonly<Record<string, string>> = Object.freeze({
  h: "/",
  c: "/contacts",
  a: "/agenda",
  s: "/settings",
  ",": "/settings",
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
      {keys.map((key) => (key === "⌘" ? <ModifierKey key={key} /> : <kbd key={key}>{key}</kbd>))}
    </span>
  );
}

interface ContactMatch {
  href: string;
  name: string | null;
  siteName: string | null;
}

type Choice =
  Command | PageCommand | { id: "lookup"; group: string; label: string; keys: readonly string[] };

export function Shortcuts({
  commands,
  texts,
  lookup,
}: {
  commands: readonly Command[];
  texts: ShortcutTexts;
  lookup?: ((query: string) => Promise<readonly ContactMatch[] | null>) | undefined;
}) {
  const router = useRouter();
  const bar = useRef<HTMLDialogElement>(null);
  const help = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const pending = useRef<number | null>(null);
  const listId = useId();

  const [context, setContext] = useState<PageCommand[]>([]);
  const [matches, setMatches] = useState<readonly ContactMatch[] | null>();
  const finding = !!lookup && query.startsWith("@");
  const term = finding ? query.slice(1).trim() : "";

  useEffect(() => {
    if (!term || !lookup) return;
    let live = true;
    const timer = window.setTimeout(async () => {
      const result = await lookup(term).catch(() => null);
      if (live) setMatches(result);
    }, 180);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [term, lookup]);

  const found = useMemo<Choice[]>(() => {
    if (finding)
      return (matches ?? []).map(({ href, name, siteName }, index) => ({
        id: `match-${index}`,
        href,
        group: texts.contacts,
        label: [name ?? texts.hidden, siteName].filter(Boolean).join(" · "),
      }));
    const list: Choice[] = [...context, ...commands];
    if (lookup)
      list.push({ id: "lookup", label: texts.searchContacts, group: texts.contacts, keys: ["@"] });
    const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    return list.filter((command) =>
      words.every((word) => command.label.toLocaleLowerCase().includes(word)),
    );
  }, [commands, context, query, lookup, texts, finding, matches]);

  const reset = useCallback(() => {
    if (pending.current !== null) window.clearTimeout(pending.current);
    pending.current = null;
    setQuery("");
    setActive(0);
    setMatches(undefined);
    setContext([]);
  }, []);

  const openBar = useCallback(() => {
    help.current?.close();
    reset();
    setContext(pageCommands(texts.context));
    if (bar.current !== null && !bar.current.open) bar.current.showModal();
    const explanation = bar.current?.querySelector("details");
    if (explanation) explanation.open = false;
    input.current?.focus();
  }, [reset, texts.context]);

  const openHelp = useCallback(() => {
    bar.current?.close();
    setContext(pageCommands(texts.context));
    help.current?.showModal();
  }, [texts.context]);

  function go(choice: Choice) {
    if ("element" in choice) {
      bar.current?.close();
      runPageCommand(choice);
    } else if ("href" in choice) {
      bar.current?.close();
      router.push(choice.href);
    } else {
      setQuery("@");
      setActive(0);
      input.current?.focus();
    }
  }

  useEffect(() => {
    function onKey(event: globalThis.KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing) return;
      const modal = document.querySelector("dialog[open]");
      if (modal && modal !== bar.current && modal !== help.current) return;
      // ⌘K / Ctrl+K: always on, even in a text field.
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "k") {
        event.preventDefault();
        openBar();
        return;
      }
      if (modal) return;
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        event.key === "Enter" &&
        event.target instanceof HTMLElement
      ) {
        const form = event.target.closest<HTMLFormElement>("form[data-quick-submit]");
        if (form) {
          event.preventDefault();
          const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]:enabled');
          if (!event.repeat && submit) form.requestSubmit(submit);
          return;
        }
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
        openHelp();
        return;
      }
      if (event.key === "/") {
        const search = Array.from(
          document.querySelectorAll<HTMLInputElement>("main input[type='search']:enabled"),
        ).find((field) => !field.closest("[hidden], dialog:not([open])"));
        event.preventDefault();
        if (search) reveal(search);
        else openBar();
        return;
      }
      if (key === "j" || key === "k") {
        const rows = [
          ...document.querySelectorAll<HTMLElement>(
            "[data-rows] [data-row], [data-rows] a.list__title",
          ),
        ];
        if (rows.length) {
          event.preventDefault();
          const index =
            document.activeElement instanceof HTMLElement
              ? rows.indexOf(document.activeElement)
              : -1;
          const next =
            index === -1
              ? key === "j"
                ? 0
                : rows.length - 1
              : Math.min(rows.length - 1, Math.max(0, index + (key === "j" ? 1 : -1)));
          rows[next]?.focus();
          return;
        }
      }
      if (event.repeat || key.length !== 1) return;
      const local = pageCommands(texts.context).find(
        (item) =>
          item.keys?.[0]?.toLowerCase() === key || (key === "a" && item.id === "page-schedule"),
      );
      if (local) {
        event.preventDefault();
        runPageCommand(local);
      }
    }
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      if (pending.current !== null) window.clearTimeout(pending.current);
      pending.current = null;
    };
  }, [commands, openBar, openHelp, router, texts.context]);

  function onInputKey(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActive((index) => (found.length === 0 ? 0 : (index + 1) % found.length));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive((index) => (found.length === 0 ? 0 : (index - 1 + found.length) % found.length));
    } else if (event.key === "Enter") {
      const command = found[active];
      if (command !== undefined && !event.repeat) {
        event.preventDefault();
        go(command);
      }
    }
  }

  const groups = [...new Set(found.map((command) => command.group))];
  const current = found[active];
  useEffect(() => {
    if (current && bar.current?.open) {
      document.getElementById(`${listId}-${current.id}`)?.scrollIntoView({ block: "nearest" });
    }
  }, [current, listId]);
  const message = !finding
    ? texts.empty
    : !term
      ? texts.prompt
      : matches === undefined
        ? texts.searching
        : matches === null
          ? texts.unavailable
          : texts.empty;
  return (
    <>
      <button
        type="button"
        className="shell__search"
        onClick={openBar}
        aria-label={texts.search}
        title={texts.search}
        aria-haspopup="dialog"
      >
        <Icon name="search" />
        <span>{texts.search}</span>
        <Keys keys={["⌘", "K"]} />
      </button>
      <button
        type="button"
        className="shell__link shell__help"
        onClick={openHelp}
        aria-label={texts.help}
        title={texts.help}
        aria-haspopup="dialog"
      >
        <Icon name="keyboard" />
        <span>{texts.keys}</span>
        <span className="keys" aria-hidden="true">
          <kbd>?</kbd>
        </span>
      </button>
      <dialog
        ref={bar}
        className="dialog command"
        aria-label={texts.search}
        onClose={() => {
          if (!bar.current?.open && !help.current?.open) reset();
        }}
      >
        <div className="command__head">
          <span className="command__title" aria-hidden="true">
            <b>&gt;</b>
            <span>{texts.actions}</span>
          </span>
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
              const next = event.target.value;
              if (!next.startsWith("@") || next.slice(1).trim() !== term) setMatches(undefined);
              setQuery(next);
              setActive(0);
            }}
            onKeyDown={onInputKey}
          />
          <button
            type="button"
            className="button button--ghost"
            onClick={() => bar.current?.close()}
            aria-label={texts.close}
          >
            <Icon name="x" />
          </button>
        </div>
        <p className="command__empty" role="status" hidden={found.length > 0}>
          {found.length === 0 ? message : null}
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
                    onClick={() => go(command)}
                    onMouseMove={() => setActive(found.indexOf(command))}
                  >
                    <Icon
                      name={
                        "icon" in command
                          ? command.icon
                          : finding
                            ? "person"
                            : "href" in command
                              ? routeIcon(command.href)
                              : "search"
                      }
                    />
                    <span>{command.label}</span>
                    {command.keys === undefined ? null : <Keys keys={command.keys} />}
                  </div>
                ))}
            </div>
          ))}
        </div>
        <div className="command__foot">
          <span>{texts.hint}</span>
          {lookup ? (
            <details>
              <summary>
                <Icon name="info" size={15} />
                {texts.about}
              </summary>
              <p>{texts.identity}</p>
              {current && "reference" in current && current.reference ? (
                <p>
                  {texts.registered} <code>{current.reference}</code>
                </p>
              ) : null}
            </details>
          ) : null}
        </div>
      </dialog>
      <dialog ref={help} className="dialog shortcuts-dialog" aria-labelledby={`${listId}-help`}>
        <div className="dialog__body">
          <form method="dialog" className="shortcuts-dialog__head">
            <h2 className="dialog__title" id={`${listId}-help`}>
              {texts.help}
            </h2>
            <button type="submit" className="button">
              {texts.close}
            </button>
          </form>
          <p className="shortcuts__off">{texts.off}</p>
          <dl className="shortcuts" tabIndex={0} aria-labelledby={`${listId}-help`}>
            {context.map((entry) =>
              entry.keys ? (
                <div key={entry.id} style={{ display: "contents" }}>
                  <dt>
                    <kbd>{entry.keys[0]}</kbd>
                  </dt>
                  <dd>{entry.label}</dd>
                </div>
              ) : null,
            )}
            {texts.list.map((entry) => (
              <div key={entry.text} style={{ display: "contents" }}>
                <dt>
                  {entry.keys.map((key) =>
                    key === "⌘" ? <ModifierKey key={key} /> : <kbd key={key}>{key}</kbd>,
                  )}
                </dt>
                <dd>{entry.text}</dd>
              </div>
            ))}
          </dl>
        </div>
      </dialog>
    </>
  );
}
