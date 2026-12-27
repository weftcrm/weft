// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import {
  type ComponentProps,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { Icon } from "../../../ui/icon";
import { command } from "../../../ui/page-commands";
import { setRecordTab } from "../../../ui/record-tab";

type Tab =
  | "overview"
  | "activities"
  | "notes"
  | "files"
  | "relations"
  | "deals"
  | "quotes"
  | "record-history";
export type RecordPanel = { id: Tab; name: string; count?: string; content: ReactNode };

const shortcuts = {
  files: ["files", "F"],
  relations: ["relations", "R"],
  "record-history": ["history", "H"],
} as const;

/** Keep fragment links from Agenda and action replies working. A file link's
 * one-use fragment belongs to FileLinkOnce and must never be copied into a link. */
export function RecordTabs({
  label,
  panels,
  initial,
}: {
  label: string;
  panels: readonly RecordPanel[];
  initial: Tab;
}) {
  const [active, setActive] = useState(initial);
  useEffect(() => {
    function followFragment() {
      const fragment = window.location.hash.slice(1);
      const panel = panels.find(({ id }) => id === fragment);
      if (panel) {
        setRecordTab(panel.id);
        setActive(panel.id);
      } else if (
        ["contact-plugins", "contact-channels", "duplicates", "status"].includes(fragment)
      ) {
        setRecordTab("overview");
        setActive("overview");
      } else if (!fragment) {
        setRecordTab(initial);
        setActive(initial);
      }
    }
    followFragment();
    window.addEventListener("hashchange", followFragment);
    window.addEventListener("popstate", followFragment);
    return () => {
      window.removeEventListener("hashchange", followFragment);
      window.removeEventListener("popstate", followFragment);
    };
  }, [panels, initial]);

  useEffect(() => {
    setRecordTab(active);
  }, [active]);
  useEffect(
    () => () => {
      setRecordTab("");
    },
    [],
  );

  function select(id: Tab) {
    setRecordTab(id);
    setActive(id);
    // Passing Next's own history state bypasses its URL update. A server
    // action would then restore the previous fragment on revalidation.
    window.history.replaceState(null, "", `#${id}`);
  }
  return (
    <>
      <div role="tablist" aria-label={label} className="section-links">
        {panels.map(({ id, name, count }, index) => {
          const action =
            id === "files" || id === "relations" || id === "record-history"
              ? shortcuts[id]
              : undefined;
          return (
            <button
              type="button"
              key={id}
              className="contact-tab"
              role="tab"
              id={`tab-${id}`}
              aria-controls={`panel-${id}`}
              aria-selected={active === id}
              tabIndex={active === id ? 0 : -1}
              {...(action ? command(action[0], name, action[1]) : {})}
              onClick={() => select(id)}
              onKeyDown={(event) => {
                const target =
                  event.key === "Home"
                    ? 0
                    : event.key === "End"
                      ? panels.length - 1
                      : event.key === "ArrowRight"
                        ? (index + 1) % panels.length
                        : event.key === "ArrowLeft"
                          ? (index + panels.length - 1) % panels.length
                          : -1;
                const next = panels[target];
                if (!next) return;
                event.preventDefault();
                select(next.id);
                document.getElementById(`tab-${next.id}`)?.focus();
              }}
            >
              {name}
              {count !== undefined ? <span className="contact-tabs__count">{count}</span> : null}
            </button>
          );
        })}
      </div>
      {panels.map(({ id, content }) => (
        <div
          key={id}
          id={`panel-${id}`}
          role="tabpanel"
          aria-labelledby={`tab-${id}`}
          hidden={active !== id}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: A passive tab panel needs a keyboard focus stop.
          tabIndex={0}
          className="record-panel"
        >
          {content}
        </div>
      ))}
    </>
  );
}

export function RecordDialog({
  id,
  label,
  close,
  trigger,
  children,
  show,
  shortcut,
  reference,
}: {
  id: "status" | "edit" | "give" | "take";
  label: string;
  close: string;
  trigger: ReactNode;
  children: ReactNode;
  show?: boolean;
  shortcut?: string;
  reference?: string;
}) {
  const opener = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const open = useCallback(() => {
    const target = dialog.current;
    if (!target || target.open) return;
    target.showModal();
    target.querySelector<HTMLElement>("select, input:not([type=hidden])")?.focus();
  }, []);
  useEffect(() => {
    if (!show) return;
    // Opened by the address: closing it returns the focus to its button all the same.
    opener.current?.focus({ preventScroll: true });
    open();
  }, [show, open]);
  return (
    <>
      <button
        ref={opener}
        type="button"
        id={`open-${id}`}
        className={`record-trigger record-trigger--${id === "give" || id === "take" ? "edit" : id}`}
        aria-haspopup="dialog"
        aria-label={id === "edit" ? label : undefined}
        onClick={open}
        {...(shortcut && id !== "give" && id !== "take"
          ? command(id, label, shortcut, reference)
          : {})}
      >
        {trigger}
        {id === "status" ? <span className="visually-hidden"> · {label}</span> : null}
      </button>
      <dialog
        ref={dialog}
        className="dialog record-dialog"
        aria-label={label}
        onKeyDown={(event) => {
          if (
            event.key !== "Enter" ||
            event.altKey ||
            !(event.metaKey || event.ctrlKey) ||
            event.nativeEvent.isComposing
          )
            return;
          const form =
            event.target instanceof HTMLElement
              ? event.target.closest<HTMLFormElement>("form[data-quick-submit]")
              : null;
          if (!form) return;
          event.preventDefault();
          if (!event.repeat) form.requestSubmit();
        }}
      >
        <div className="dialog__body">
          <button
            type="button"
            aria-label={close}
            className="record-dialog__close"
            onClick={() => dialog.current?.close()}
          >
            <Icon name="x" />
          </button>
          {children}
        </div>
      </dialog>
    </>
  );
}

/**
 * Opens WhatsApp as a plain link, which no browser blocks, and leaves the trace without waiting for
 * the answer. WhatsApp opens also when the trace fails.
 */
export function WhatsappLink({
  contactId,
  href,
  onOpen,
  ...link
}: { contactId: string; onOpen?: () => void } & Omit<ComponentProps<"a">, "onClick">) {
  function opened() {
    void fetch(`/contacts/${contactId}/whatsapp`, { method: "POST", keepalive: true }).catch(
      () => {},
    );
    onOpen?.();
  }
  return (
    <a
      {...link}
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      onClick={opened}
      onAuxClick={(event) => {
        if (event.button === 1) opened();
      }}
    />
  );
}

/** Extra actions stay reachable even when their overview panel is hidden. */
export function RecordMenu({
  label,
  status,
  edit,
  prefix,
  whatsapp,
  give,
  plugins,
  workspace,
}: {
  label: string;
  status: string | null;
  edit: string | null;
  /** Why the card has no WhatsApp button: the number needs its international prefix. */
  prefix: string | null;
  /** The app of WhatsApp, when the button of the card opens the conversation in Weft. */
  whatsapp: { contactId: string; href: string; label: string } | null;
  give: string | null;
  plugins: string;
  workspace: { home: string; search: string; help: string; exit: ReactNode };
}) {
  const menu = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    function outside(event: Event) {
      if (
        menu.current?.open &&
        event.target instanceof Node &&
        !menu.current.contains(event.target)
      )
        menu.current.open = false;
    }
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, []);
  function activate(target: string) {
    if (menu.current) menu.current.open = false;
    if (target !== "open-status") document.getElementById("tab-overview")?.click();
    requestAnimationFrame(() => {
      if (target === "contact-plugins") window.location.hash = target;
      const element = document.getElementById(target);
      element?.focus();
      if (element instanceof HTMLButtonElement) element.click();
      else element?.scrollIntoView({ block: "nearest" });
    });
  }
  function showWorkspaceDialog(selector: ".shell__search" | ".shell__help") {
    if (menu.current) {
      menu.current.open = false;
      menu.current.querySelector("summary")?.focus();
    }
    document.querySelector<HTMLButtonElement>(selector)?.click();
  }
  return (
    <details
      className="record-menu"
      ref={menu}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.currentTarget.open = false;
        event.currentTarget.querySelector("summary")?.focus();
      }}
    >
      <summary className="button" aria-label={label}>
        <Icon name="more" size={18} />
      </summary>
      <div>
        {status ? (
          <button type="button" onClick={() => activate("open-status")}>
            <Icon name="tag" />
            {status}
            <kbd>S</kbd>
          </button>
        ) : null}
        {edit ? (
          <button
            type="button"
            {...command("edit", edit, "E")}
            onClick={() => activate("open-edit")}
          >
            <Icon name="pencil" />
            {edit}
            <kbd>E</kbd>
          </button>
        ) : null}
        {prefix ? (
          <button type="button" onClick={() => activate("open-edit")}>
            <Icon name="message" />
            {prefix}
          </button>
        ) : null}
        {whatsapp ? (
          <WhatsappLink
            contactId={whatsapp.contactId}
            href={whatsapp.href}
            onOpen={() => {
              if (menu.current) menu.current.open = false;
            }}
          >
            <Icon name="message" />
            {whatsapp.label}
          </WhatsappLink>
        ) : null}
        {give ? (
          <button type="button" onClick={() => activate("open-give")}>
            <Icon name="users" />
            {give}
          </button>
        ) : null}
        <button
          type="button"
          {...command("plugin", plugins, "P")}
          onClick={() => activate("contact-plugins")}
        >
          <Icon name="package" />
          {plugins}
          <kbd>P</kbd>
        </button>
        <div className="record-menu__workspace">
          <a href="/" aria-label={workspace.home}>
            <Icon name="home" />
            {workspace.home}
          </a>
          <button
            type="button"
            aria-label={workspace.search}
            onClick={() => showWorkspaceDialog(".shell__search")}
          >
            <Icon name="search" />
            {workspace.search}
          </button>
          <button
            type="button"
            aria-label={workspace.help}
            onClick={() => showWorkspaceDialog(".shell__help")}
          >
            <Icon name="keyboard" />
            {workspace.help}
          </button>
          {workspace.exit}
        </div>
      </div>
    </details>
  );
}

/** The phone keeps channels in view while optional details collapse below them. */
export function DataHeading({ label }: { label: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <span>{label}</span>
      <button
        type="button"
        aria-label={label}
        aria-controls="contact-fields"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {label}
        <Icon name="chevron-down" size={15} />
      </button>
    </>
  );
}
