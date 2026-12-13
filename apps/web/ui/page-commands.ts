// SPDX-License-Identifier: AGPL-3.0-only
import type { IconName } from "./icon";

// Commands are attached to the actual links, buttons and forms offered by
// this page. Nothing submitted by a plugin or a contact defines a command.
const icons = {
  add: "user-plus",
  note: "message",
  schedule: "calendar",
  task: "check-circle",
  status: "tag",
  search: "search",
  history: "history",
  files: "paperclip",
  next: "chevron-right",
  previous: "chevron-left",
  today: "calendar",
  preview: "palette",
  undo: "undo",
  apply: "check",
  team: "users",
  site: "building",
  preferences: "sliders",
  read: "check",
  filters: "filter",
} as const satisfies Record<string, IconName>;

type PageAction = keyof typeof icons;

export function command(action: PageAction, label: string, key?: string) {
  return { "data-command": action, "data-command-label": label, "data-key": key };
}

export function pageCommands(group: string) {
  return Array.from(document.querySelectorAll<HTMLElement>("main [data-command]")).flatMap(
    (element) => {
      const { command: action, commandLabel: label, key } = element.dataset;
      if (
        !action ||
        !label ||
        !Object.hasOwn(icons, action) ||
        element.matches(":disabled") ||
        element.closest("[inert], [hidden], [data-slot], dialog")
      )
        return [];
      return [
        {
          id: `page-${action}`,
          group,
          label,
          element,
          icon: icons[action as PageAction],
          keys: key ? [key] : undefined,
        },
      ];
    },
  );
}

export type PageCommand = ReturnType<typeof pageCommands>[number];

export function reveal(element: HTMLElement) {
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if (parent instanceof HTMLDetailsElement) parent.open = true;
  }
  element.focus({ preventScroll: true });
  element.scrollIntoView({ block: "nearest" });
}

/** Enter opens a form at the first editable field. Only a deliberate submit writes it. */
export function runPageCommand({ element }: PageCommand) {
  if (!element.isConnected || element.matches(":disabled")) return;
  if (element instanceof HTMLFormElement) {
    const field = element.querySelector<HTMLElement>(
      "textarea:enabled, input:enabled:not([type=hidden]), select:enabled, button:enabled",
    );
    if (field) reveal(field);
    return;
  }
  reveal(element);
  if (element instanceof HTMLAnchorElement || element instanceof HTMLButtonElement) element.click();
}
