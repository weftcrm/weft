// SPDX-License-Identifier: AGPL-3.0-only
import type { IconName } from "./icon";

// Commands are attached to the actual links, buttons and forms offered by
// this page. Nothing submitted by a plugin or a contact defines a command.
const icons = {
  add: "user-plus",
  edit: "pencil",
  call: "phone",
  email: "mail",
  whatsapp: "message",
  name: "person",
  submit: "check",
  relations: "link",
  note: "message",
  schedule: "calendar",
  task: "check-circle",
  status: "tag",
  search: "search",
  filter: "filter",
  retry: "refresh",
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
  plugin: "package",
  define: "grid",
} as const satisfies Record<string, IconName>;

type PageAction = keyof typeof icons;

export function command(action: PageAction, label: string, key?: string, reference?: string) {
  return {
    "data-command": action,
    "data-command-label": label,
    "data-key": key,
    "data-action-ref": reference,
  };
}

export function pageCommands(group: string) {
  // Prefer opening a composer to jumping between sections. An action that
  // writes stays after both so an unfiltered Enter never posts a draft.
  const priority = (element: HTMLElement) =>
    element.dataset.command === "note" ||
    element instanceof HTMLFormElement ||
    element instanceof HTMLInputElement
      ? 0
      : element instanceof HTMLButtonElement && element.dataset.command !== "preview"
        ? 2
        : 1;
  return Array.from(document.querySelectorAll<HTMLElement>("main [data-command]"))
    .sort((a, b) => priority(a) - priority(b))
    .flatMap((element) => {
      const { command: action, commandLabel: label, key } = element.dataset;
      if (
        !action ||
        !label ||
        !Object.hasOwn(icons, action) ||
        element.matches(":disabled") ||
        (action === "submit" &&
          (!(element instanceof HTMLButtonElement) || !element.form?.matches(":valid"))) ||
        element.closest("[inert], [hidden], [data-slot], dialog")
      )
        return [];
      return [
        {
          id: `page-${action}`,
          group,
          label,
          reference: element.dataset.actionRef,
          element,
          icon: icons[action as PageAction],
          keys: key ? [key] : undefined,
        },
      ];
    });
}

export type PageCommand = ReturnType<typeof pageCommands>[number];

export function reveal(element: HTMLElement) {
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if (parent instanceof HTMLDetailsElement) parent.open = true;
  }
  element.focus({ preventScroll: true });
  element.scrollIntoView({ block: "nearest" });
}

/** The first field a person can see and change, or else the first button. */
function firstField(form: HTMLFormElement) {
  // A closed section around the form opens first: until then nothing in it is visible.
  for (let parent = form.parentElement; parent; parent = parent.parentElement) {
    if (parent instanceof HTMLDetailsElement) parent.open = true;
  }
  const visible = (selector: string) =>
    Array.from(form.querySelectorAll<HTMLElement>(selector)).find((element) =>
      element.checkVisibility({ visibilityProperty: true }),
    );
  return (
    visible(
      "textarea:enabled:not([readonly]), input:enabled:not([type=hidden], [type=submit], [type=button], [type=reset], [readonly]), select:enabled",
    ) ?? visible("button:enabled")
  );
}

/** Enter opens a form at the first editable field. Only a deliberate submit writes it. */
export function runPageCommand({ element }: PageCommand) {
  if (!element.isConnected || element.matches(":disabled")) return;
  if (element instanceof HTMLFormElement) {
    const field = firstField(element);
    if (field) reveal(field);
    return;
  }
  reveal(element);
  if (element instanceof HTMLAnchorElement || element instanceof HTMLButtonElement) element.click();
}
