// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import { Icon } from "./icon";
import { pageCommands, runPageCommand } from "./page-commands";

/** A fragment still reaches the right section before hydration or in another tab. */
export function FormLink({
  action,
  label,
  shortcut,
}: {
  action: "note" | "schedule";
  label: string;
  shortcut: string;
}) {
  const note = action === "note";
  return (
    <a
      className="button"
      href={note ? "#notes" : "#activities"}
      onClick={(event) => {
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0)
          return;
        const target = pageCommands("").find((item) => item.id === `page-${action}`);
        if (!target) return;
        event.preventDefault();
        runPageCommand(target);
      }}
    >
      <Icon name={note ? "message" : "calendar"} size={16} />
      {label}
      <span className="keys" aria-hidden="true">
        <kbd>{shortcut}</kbd>
      </span>
    </a>
  );
}
