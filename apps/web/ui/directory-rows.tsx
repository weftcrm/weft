// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import { type KeyboardEvent, useCallback, useEffect, useId, useRef, useState } from "react";
import { Avatar } from "./avatar";
import { type GiveGroup, GiveGroupDialog } from "./directory-give";
import { Icon } from "./icon";
import { command } from "./page-commands";

/** Focuses the list notice after a bulk submit, including when the rows are gone. */
export function NoticeFocus({ token }: { token: string }) {
  useEffect(() => {
    if (token === "") return;
    // The page has one for a phone and one for a wide screen, and shows one of them.
    for (const banner of document.querySelectorAll<HTMLElement>(".contacts__notice"))
      if (getComputedStyle(banner).display !== "none") banner.focus();
  }, [token]);
  return null;
}

type Channel = { href: string; value: string } | null;
interface Entry {
  id: string;
  href: string;
  name: string | null;
  selectLabel: string;
  company: boolean;
  kind: string;
  site: string | null;
  assignee: string | null;
  /** Who is in charge, in words, for the places without a column. */
  charge: string | null;
  email: Channel;
  phone: Channel;
  emailHidden: boolean;
  phoneHidden: boolean;
  status: { label: string; style: string } | null;
}
interface Labels {
  list: string;
  name: string;
  status: string;
  reach: string;
  site: string;
  assignee: string;
  hidden: string;
  none: string;
  email: string;
  phone: string;
  open: string;
  close: string;
  previous: string;
  next: string;
  preview: string;
  selectAll: string;
  clear: string;
  change: string;
  one: string;
  sort: string;
}

/** A bulk change of status. The database decides each contact again. */
export interface ContactBulk {
  action: (form: FormData) => Promise<void>;
  returnTo: string;
  options: readonly { value: string; label: string }[];
  /** Holds `{count}`, filled as the selection changes. */
  selected: string;
  confirm: string;
  choose: string;
  submit: string;
  /** Giving the contacts of one colleague to another, for the person responsible. */
  give?: GiveGroup;
}

function Status({ entry }: { entry: Entry }) {
  return entry.status ? <span className={entry.status.style}>{entry.status.label}</span> : null;
}

function singleKeys() {
  return document.documentElement.dataset.shortcuts !== "off";
}

/** One native dialog, scoped to this page of already-filtered rows. */
export function DirectoryRows({
  entries,
  compact,
  showStatus,
  labels,
  bulk,
  settled = "",
  descending,
  sort,
}: {
  entries: readonly Entry[];
  compact: boolean;
  showStatus: boolean;
  labels: Labels;
  bulk?: ContactBulk;
  /** Set after a bulk change lands, so the selection closes and focus moves. */
  settled?: string;
  descending: boolean;
  sort: string | undefined;
}) {
  const [index, select] = useState<number | null>(null);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const dialog = useRef<HTMLDialogElement>(null);
  const change = useRef<HTMLDialogElement>(null);
  const give = useRef<HTMLDialogElement>(null);
  const openLink = useRef<HTMLAnchorElement>(null);
  const list = useRef<HTMLElement | null>(null);
  const bindList = (node: HTMLElement | null) => {
    list.current = node;
  };
  const selectAll = useRef<HTMLInputElement>(null);
  const clearSelection = useCallback((returnFocus: boolean) => {
    setPicked(new Set());
    if (!returnFocus) return;
    const next = selectAll.current ?? list.current?.closest("table");
    if (next instanceof HTMLElement) next.focus();
  }, []);
  const title = useId();
  const current = index === null ? undefined : entries[index];
  const allPicked = entries.length > 0 && entries.every((entry) => picked.has(entry.id));

  useEffect(() => {
    const panel = dialog.current;
    if (!panel) return;
    if (current && !panel.open) {
      panel.showModal();
      openLink.current?.focus({ preventScroll: true });
    }
    if (!current && panel.open) panel.close();
  }, [current]);

  useEffect(() => {
    if (selectAll.current) {
      selectAll.current.indeterminate = picked.size > 0 && !allPicked;
    }
  }, [allPicked, picked]);

  useEffect(() => {
    if (settled === "") return;
    setPicked(new Set());
  }, [settled]);

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.repeat ||
        event.isComposing ||
        document.querySelector("dialog[open]") ||
        document.querySelector(".contacts__toggle[aria-expanded=true]")
      )
        return;
      if (event.key === "Escape") {
        // Another dialog (the command palette, help) owns Escape, and so does an open select.
        if (document.activeElement instanceof HTMLSelectElement) return;
        if (picked.size === 0) return;
        event.preventDefault();
        const active = document.activeElement;
        const inBulk = active instanceof HTMLElement && active.closest(".contacts__bulk") !== null;
        clearSelection(inBulk);
        return;
      }
      if (!singleKeys() || event.key.toLowerCase() !== "x" || bulk === undefined) return;
      const active = document.activeElement;
      if (!(active instanceof HTMLElement)) return;
      const row = active.closest("tr.list__item");
      const box = row?.querySelector<HTMLInputElement>('input[name="contact"]');
      if (!box) return;
      event.preventDefault();
      const id = box.value;
      setPicked((currentSet) => {
        const next = new Set(currentSet);
        if (currentSet.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [bulk, clearSelection, picked]);

  function move(delta: number) {
    select((i) => (i === null ? null : Math.min(entries.length - 1, Math.max(0, i + delta))));
  }

  function toggle(id: string, on: boolean) {
    setPicked((currentSet) => {
      const next = new Set(currentSet);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  const openPreview = (event: KeyboardEvent<HTMLAnchorElement>, i: number) => {
    if (
      event.key !== " " ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      event.shiftKey ||
      event.repeat ||
      event.nativeEvent.isComposing ||
      !singleKeys()
    )
      return;
    event.preventDefault();
    select(i);
  };

  const person = (entry: Entry, i: number) => (
    <div className="directory__person">
      <Avatar name={entry.name} company={entry.company} />
      <div>
        <a className="list__title" href={entry.href} onKeyDown={(event) => openPreview(event, i)}>
          {entry.name ?? labels.hidden}
        </a>
        {compact ? (
          <div className="list__detail">
            {entry.kind}
            {entry.site ? ` · ${entry.site}` : null}
            {entry.charge ? ` · ${entry.charge}` : null}
          </div>
        ) : null}
      </div>
    </div>
  );

  const peek = (entry: Entry, i: number) => (
    <button
      type="button"
      className="button button--ghost directory__peek"
      title={labels.preview}
      aria-label={`${labels.preview} · ${entry.name ?? labels.hidden}`}
      aria-haspopup="dialog"
      onClick={() => select(i)}
    >
      <Icon name="eye" size={16} />
    </button>
  );

  const reach = (entry: Entry) =>
    entry.email?.value ??
    entry.phone?.value ??
    (entry.emailHidden && entry.phoneHidden ? labels.hidden : labels.none);

  function channel(entry: Entry) {
    const value = entry.email ?? entry.phone;
    if (!value) return reach(entry);
    return (
      <a
        className="contacts-table__channel"
        href={value.href}
        aria-label={value.value}
        title={value.value}
      >
        <Icon name={entry.email ? "mail" : "phone"} size={14} />
        <span>{value.value}</span>
      </a>
    );
  }

  const selected =
    picked.size === 1 ? labels.one : bulk?.selected.replaceAll("{count}", String(picked.size));

  const table = (
    <table className="contacts-table__grid" aria-label={labels.list} data-rows="" tabIndex={-1}>
      <thead>
        <tr>
          {bulk ? (
            <th scope="col" className="contacts-table__check">
              <input
                ref={selectAll}
                type="checkbox"
                checked={allPicked}
                aria-label={labels.selectAll}
                onChange={(event) =>
                  setPicked(
                    event.target.checked ? new Set(entries.map((entry) => entry.id)) : new Set(),
                  )
                }
              />
            </th>
          ) : null}
          <th
            scope="col"
            className="contacts-table__name"
            aria-sort={descending ? "descending" : "ascending"}
          >
            {sort ? (
              <a href={sort} title={labels.sort}>
                {labels.name}
                <Icon name="chevron-down" size={14} />
              </a>
            ) : (
              labels.name
            )}
          </th>
          {showStatus ? (
            <th className="contacts-table__status" scope="col">
              {labels.status}
            </th>
          ) : null}
          <th className="contacts-table__reach" scope="col">
            {labels.reach}
          </th>
          <th scope="col" className="contacts-table__site">
            {labels.site}
          </th>
          <th scope="col" className="contacts-table__assignee">
            {labels.assignee}
          </th>
          <th className="contacts-table__peek" scope="col">
            <span className="visually-hidden">{labels.preview}</span>
          </th>
        </tr>
      </thead>
      <tbody ref={bindList}>
        {entries.map((entry, i) => (
          <tr
            key={entry.href}
            data-preview={index === i || undefined}
            className={picked.has(entry.id) ? "list__item is-selected" : "list__item"}
          >
            {bulk ? (
              <td className="contacts-table__check">
                <input
                  type="checkbox"
                  name="contact"
                  value={entry.id}
                  aria-label={entry.selectLabel}
                  checked={picked.has(entry.id)}
                  onChange={(event) => toggle(entry.id, event.target.checked)}
                />
              </td>
            ) : null}
            <td className="contacts-table__name">
              {person(entry, i)}
              <span className="contacts-table__summary">
                {[entry.site, reach(entry)].filter(Boolean).join(" · ")}
              </span>
              {entry.charge ? (
                <span className="contacts-table__summary">{entry.charge}</span>
              ) : null}
            </td>
            {showStatus ? (
              <td className="contacts-table__status">
                <Status entry={entry} />
              </td>
            ) : null}
            <td className="contacts-table__secondary">{channel(entry)}</td>
            <td className="contacts-table__secondary">{entry.site ?? labels.hidden}</td>
            <td className="contacts-table__secondary">{entry.assignee ?? labels.hidden}</td>
            <td className="contacts-table__peek">{peek(entry, i)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );

  const listed = (
    <ul className="list" aria-label={labels.list} data-rows="" ref={bindList}>
      {entries.map((entry, i) => (
        <li key={entry.href} className="list__item">
          {person(entry, i)}
          {showStatus ? (
            <div className="directory__status">
              <Status entry={entry} />
            </div>
          ) : null}
          {peek(entry, i)}
        </li>
      ))}
    </ul>
  );

  const rows = compact ? listed : table;

  return (
    <>
      {bulk && !compact ? (
        <form action={bulk.action} className="contacts__selection">
          <input type="hidden" name="return" value={bulk.returnTo} />
          {rows}
          <span className="visually-hidden" role="status">
            {picked.size ? selected : ""}
          </span>
          {picked.size > 0 ? (
            <div className="contacts__bulk">
              <span>
                <Icon name="check" size={16} />
                {selected}
              </span>
              <button
                type="button"
                className="button button--ghost"
                aria-haspopup="dialog"
                {...command("status", labels.change, "S")}
                onClick={() => change.current?.showModal()}
              >
                {labels.change}
                <span className="keys" aria-hidden="true">
                  <kbd>S</kbd>
                </span>
              </button>
              {bulk.give ? (
                <button
                  type="button"
                  className="button button--ghost"
                  aria-haspopup="dialog"
                  aria-label={bulk.give.title}
                  onClick={() => give.current?.showModal()}
                >
                  {bulk.give.short}
                </button>
              ) : null}
              <button
                className="button button--ghost"
                type="button"
                aria-label={labels.clear}
                onClick={() => clearSelection(true)}
              >
                <Icon name="x" size={16} />
                <span className="keys" aria-hidden="true">
                  <kbd>Esc</kbd>
                </span>
              </button>
              <dialog className="dialog contact-dialog" ref={change} aria-label={labels.change}>
                <header>
                  <h2 className="dialog__title">{labels.change}</h2>
                  <button
                    type="button"
                    className="button button--ghost"
                    aria-label={labels.close}
                    onClick={() => change.current?.close()}
                  >
                    <Icon name="x" />
                  </button>
                </header>
                <div className="form">
                  <strong>{selected}</strong>
                  <label>
                    {bulk.choose}
                    <select className="field__input" name="status" required defaultValue="">
                      <option value="" disabled>
                        {bulk.choose}
                      </option>
                      {bulk.options.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    <input type="checkbox" name="confirm" value="1" required />
                    {bulk.confirm}
                  </label>
                  <button className="button button--primary" type="submit">
                    {bulk.submit}
                  </button>
                </div>
              </dialog>
            </div>
          ) : null}
        </form>
      ) : (
        rows
      )}
      {bulk?.give && picked.size > 0 ? (
        <GiveGroupDialog
          ref={give}
          give={bulk.give}
          contacts={[...picked]}
          selected={selected}
          close={labels.close}
        />
      ) : null}
      <dialog
        ref={dialog}
        className="dialog peek"
        aria-labelledby={current ? title : undefined}
        aria-label={current ? undefined : labels.preview}
        onClose={() => {
          if (dialog.current?.open) return;
          if (index !== null)
            list.current?.children[index]
              ?.querySelector<HTMLAnchorElement>("a.list__title")
              ?.focus();
          select(null);
        }}
        onKeyDown={(event) => {
          if (
            event.ctrlKey ||
            event.metaKey ||
            event.altKey ||
            event.nativeEvent.isComposing ||
            !singleKeys()
          )
            return;
          const key = event.key.toLowerCase();
          if (key === "j" || key === "k") {
            event.preventDefault();
            move(key === "j" ? 1 : -1);
          }
        }}
      >
        {current && index !== null ? (
          <>
            <header className="peek__tools">
              <span className="eyebrow">{labels.preview}</span>
              <span className="peek__count">
                {index + 1} / {entries.length}
              </span>
              <button
                className="button button--ghost"
                type="button"
                aria-label={labels.previous}
                title={labels.previous}
                aria-disabled={index === 0}
                onClick={() => move(-1)}
              >
                <Icon name="chevron-left" />
                <span className="peek__key" aria-hidden="true">
                  <kbd>K</kbd>
                </span>
              </button>
              <button
                className="button button--ghost"
                type="button"
                aria-label={labels.next}
                title={labels.next}
                aria-disabled={index === entries.length - 1}
                onClick={() => move(1)}
              >
                <span className="peek__key" aria-hidden="true">
                  <kbd>J</kbd>
                </span>
                <Icon name="chevron-right" />
              </button>
              <button
                className="button button--ghost"
                type="button"
                aria-label={labels.close}
                onClick={() => dialog.current?.close()}
              >
                <Icon name="x" />
              </button>
            </header>
            <div className="peek__body" aria-live="polite" aria-atomic="true">
              <div className="peek__name">
                <Avatar name={current.name} company={current.company} />
                <div>
                  <h2 className="dialog__title" id={title}>
                    {current.name ?? labels.hidden}
                  </h2>
                  <span>{current.kind}</span>
                </div>
                <Status entry={current} />
              </div>
              <dl className="contact__details">
                <div className="contact__detail">
                  <dt>{labels.site}</dt>
                  <dd>{current.site ?? labels.hidden}</dd>
                </div>
                <div className="contact__detail">
                  <dt>{labels.assignee}</dt>
                  <dd>{current.assignee ?? labels.hidden}</dd>
                </div>
                <div className="contact__detail">
                  <dt>{labels.email}</dt>
                  <dd>
                    {current.email ? (
                      <a href={current.email.href}>
                        <Icon name="mail" size={15} />
                        {current.email.value}
                      </a>
                    ) : current.emailHidden ? (
                      labels.hidden
                    ) : (
                      labels.none
                    )}
                  </dd>
                </div>
                <div className="contact__detail">
                  <dt>{labels.phone}</dt>
                  <dd>
                    {current.phone ? (
                      <a href={current.phone.href}>
                        <Icon name="phone" size={15} />
                        {current.phone.value}
                      </a>
                    ) : current.phoneHidden ? (
                      labels.hidden
                    ) : (
                      labels.none
                    )}
                  </dd>
                </div>
              </dl>
              <a className="button button--primary" href={current.href} ref={openLink}>
                {labels.open}
                <Icon name="arrow-right" size={15} />
              </a>
            </div>
          </>
        ) : null}
      </dialog>
    </>
  );
}
