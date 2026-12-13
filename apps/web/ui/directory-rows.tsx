// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import { useEffect, useId, useRef, useState } from "react";
import { Avatar } from "./avatar";
import { Icon } from "./icon";

type Channel = { href: string; value: string } | null;
interface Entry {
  href: string;
  name: string | null;
  company: boolean;
  kind: string;
  site: string | null;
  assignee: string | null;
  email: Channel;
  phone: Channel;
  emailHidden: boolean;
  phoneHidden: boolean;
  status: { label: string; style: string } | null;
}
interface Labels {
  list: string;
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
}: {
  entries: readonly Entry[];
  compact: boolean;
  showStatus: boolean;
  labels: Labels;
}) {
  const [index, select] = useState<number | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const openLink = useRef<HTMLAnchorElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const title = useId();
  const current = index === null ? undefined : entries[index];

  useEffect(() => {
    const panel = dialog.current;
    if (!panel) return;
    if (current && !panel.open) {
      panel.showModal();
      openLink.current?.focus({ preventScroll: true });
    }
    if (!current && panel.open) panel.close();
  }, [current]);

  function move(delta: number) {
    select((i) => (i === null ? null : Math.min(entries.length - 1, Math.max(0, i + delta))));
  }

  return (
    <>
      <ul className="list" aria-label={labels.list} data-rows="" ref={list}>
        {entries.map((entry, i) => (
          <li key={entry.href} className="list__item">
            <div className="directory__person">
              <Avatar name={entry.name} company={entry.company} />
              <div>
                <a
                  className="list__title"
                  href={entry.href}
                  onKeyDown={(event) => {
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
                  }}
                >
                  {entry.name ?? labels.hidden}
                </a>
                <div className="list__detail">
                  {entry.kind}
                  {compact && entry.site ? ` · ${entry.site}` : null}
                </div>
              </div>
            </div>
            {showStatus ? (
              <div className="directory__status">
                <Status entry={entry} />
              </div>
            ) : null}
            {!compact ? (
              <>
                <span className="directory__reach">
                  {entry.email?.value ??
                    entry.phone?.value ??
                    (entry.emailHidden && entry.phoneHidden ? labels.hidden : labels.none)}
                </span>
                <span className="directory__site">
                  <span className="visually-hidden">{labels.site} </span>
                  {entry.site ?? labels.hidden}
                </span>
                <span className="directory__assignee">
                  <span className="visually-hidden">{labels.assignee} </span>
                  {entry.assignee ?? labels.hidden}
                </span>
              </>
            ) : null}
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
          </li>
        ))}
      </ul>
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
                aria-disabled={index === 0}
                onClick={() => move(-1)}
              >
                <Icon name="chevron-left" />
              </button>
              <button
                className="button button--ghost"
                type="button"
                aria-label={labels.next}
                aria-disabled={index === entries.length - 1}
                onClick={() => move(1)}
              >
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
                      <a href={current.email.href}>{current.email.value}</a>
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
                      <a href={current.phone.href}>{current.phone.value}</a>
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
