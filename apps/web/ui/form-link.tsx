// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import { useSyncExternalStore } from "react";
import { Icon } from "./icon";
import { command, reveal } from "./page-commands";
import { recordTab, subscribeRecordTab } from "./record-tab";

/** A fragment still reaches the right section before hydration or in another tab. */
export function FormLink({
  action,
  label,
  title,
  shortcut,
  reference,
}: {
  action: "note" | "schedule";
  label: string;
  title: string;
  shortcut: string;
  reference?: string;
}) {
  const note = action === "note";
  const tab = note ? "overview" : "activities";
  const quotes = useSyncExternalStore(subscribeRecordTab, recordTab, () => "") === "quotes";
  return (
    <a
      className={note && !quotes ? "button button--primary" : "button"}
      href={`#${tab}`}
      {...command(action, title, shortcut, reference)}
      onClick={(event) => {
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0)
          return;
        event.preventDefault();
        document.getElementById(`tab-${tab}`)?.click();
        requestAnimationFrame(() => {
          const field = document.querySelector<HTMLElement>(
            note ? ".note-composer textarea" : "#activities .schedule select",
          );
          if (field) reveal(field);
        });
      }}
    >
      <Icon name={note ? "pencil" : "calendar"} size={16} />
      {label}
      <span className="keys" aria-hidden="true">
        <kbd className="kbd">{shortcut}</kbd>
      </span>
    </a>
  );
}
