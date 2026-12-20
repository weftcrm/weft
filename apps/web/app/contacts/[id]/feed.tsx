// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import { type ReactNode, useId, useRef, useState } from "react";
import type { Locale } from "../../../i18n/locale";
import { translator } from "../../../i18n/translate";
import { logPrefix } from "../../../lib/contact-log";
import { Icon } from "../../../ui/icon";

const modes = { note: "pencil", call: "phone", email: "mail" } as const;
type Mode = keyof typeof modes;

export function Composer({
  locale,
  limit,
  children,
}: {
  locale: Locale;
  limit: number;
  children: ReactNode;
}) {
  const t = translator(locale);
  const [mode, setMode] = useState<Mode>("note");
  const hint = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const label = mode === "note" ? "" : t(`contacts.quick.${mode}`);
  return (
    <>
      <input type="hidden" name="log" value={label} />
      {/* No native maxlength: a browser counts UTF-16 units, the server
        counts characters, so an emoji would stop the field early. */}
      <textarea
        name="body"
        ref={field}
        rows={1}
        required
        aria-label={t("contacts.notes.body")}
        aria-describedby={hint}
        placeholder={
          mode === "note"
            ? t("contacts.quick.placeholder")
            : t(`contacts.quick.placeholder.${mode}`)
        }
        onInput={(event) => {
          const input = event.currentTarget;
          input.style.height = "auto";
          input.style.height = `${input.scrollHeight}px`;
        }}
      />
      <span className="visually-hidden" id={hint}>
        {t("contacts.notes.body.hint", { note: limit - logPrefix(label).length })}
      </span>
      <label>
        <input type="checkbox" name="restricted" /> {t("contacts.notes.restricted")}
      </label>
      <div className="note-composer__tools">
        <fieldset aria-label={t("contacts.quick.group")}>
          {(["note", "call", "email"] as const).map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={mode === value}
              onClick={() => {
                setMode(value);
                field.current?.focus();
              }}
            >
              <Icon name={modes[value]} size={14} />
              {t(`contacts.quick.${value}`)}
            </button>
          ))}
        </fieldset>
        {children}
      </div>
    </>
  );
}

export type TimelineItem = { id: string; kind: Mode | "other"; content: ReactNode };
export function Timeline({
  locale,
  entries,
  emptyNotes,
}: {
  locale: Locale;
  entries: readonly TimelineItem[];
  emptyNotes: boolean;
}) {
  const t = translator(locale);
  const [filter, setFilter] = useState<Mode | "all">("all");
  const visible = entries.filter(({ kind }) => filter === "all" || kind === filter);
  const labels = {
    all: t("contacts.timeline.all"),
    call: t("contacts.timeline.calls"),
    note: t("contacts.notes"),
    email: t("contacts.field.email"),
  };
  return (
    <section className="contact-feed" aria-labelledby="timeline-heading">
      <div className="record-heading">
        <h2 id="timeline-heading">{t("agenda.list")}</h2>
        <fieldset className="contact-feed__filters" aria-label={t("contacts.timeline.group")}>
          {(["all", "call", "note", "email"] as const).map((key) => (
            <button
              type="button"
              key={key}
              aria-pressed={filter === key}
              onClick={() => setFilter(key)}
            >
              {labels[key]}
            </button>
          ))}
        </fieldset>
      </div>
      {visible.length ? (
        <ol>
          {visible.map((entry) => (
            <li key={entry.id} data-kind={entry.kind}>
              {entry.content}
            </li>
          ))}
        </ol>
      ) : (
        <p className="room__text">
          {t(
            emptyNotes && (filter === "note" || filter === "all")
              ? "contacts.notes.empty"
              : "contacts.timeline.empty",
          )}
        </p>
      )}
    </section>
  );
}
