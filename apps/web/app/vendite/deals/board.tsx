// SPDX-License-Identifier: AGPL-3.0-only
"use client";

import type { DragEvent, KeyboardEvent, ReactNode } from "react";

const INTERACTIVE = "a, button, input, select, textarea, label";
const TYPING = "input, textarea, select, [contenteditable='true']";

function elementFrom(target: EventTarget | null): Element | null {
  if (target instanceof Element) return target;
  if (target instanceof Node) return target.parentElement;
  return null;
}

/** M focuses the stage select of the row that has focus. The listener stays on this region. */
export function DealRegion({ children }: { children: ReactNode }) {
  function onKeyDown(event: KeyboardEvent<HTMLFieldSetElement>) {
    if (event.key !== "m" && event.key !== "M") return;
    if (document.documentElement.getAttribute("data-shortcuts") === "off") return;
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    const target = elementFrom(event.target);
    if (target?.closest(TYPING)) return;
    const row = target?.closest<HTMLElement>("[data-row]");
    if (row === null || row === undefined || !event.currentTarget.contains(row)) return;
    const select = row.querySelector("select[name=stage]");
    if (!(select instanceof HTMLSelectElement)) return;
    event.preventDefault();
    select.focus();
  }

  return (
    <fieldset className="deal-region" onKeyDown={onKeyDown}>
      {children}
    </fieldset>
  );
}

/** Drag posts the same move form the keyboard uses. No script, the form still works. */
export function DealBoard({ children }: { children: ReactNode }) {
  function onDragStart(event: DragEvent<HTMLDivElement>) {
    const start = elementFrom(event.target);
    if (start === null) return;
    if (start.closest(INTERACTIVE)) {
      event.preventDefault();
      return;
    }
    const card = start.closest<HTMLElement>("[data-deal]");
    const id = card?.dataset.deal;
    if (!id) return;
    event.dataTransfer.setData("text/plain", id);
    event.dataTransfer.effectAllowed = "move";
  }

  function onDragOver(event: DragEvent<HTMLDivElement>) {
    if (elementFrom(event.target)?.closest("[data-stage]")) event.preventDefault();
  }

  function onDrop(event: DragEvent<HTMLDivElement>) {
    const column = elementFrom(event.target)?.closest<HTMLElement>("[data-stage]");
    const stage = column?.dataset.stage;
    const id = event.dataTransfer.getData("text/plain");
    if (!stage || !id) return;
    event.preventDefault();
    const card = document.querySelector<HTMLElement>(`[data-deal="${CSS.escape(id)}"]`);
    if (card?.dataset.column === stage) return;
    const form = document.getElementById(`deal-move-${id}`);
    if (!(form instanceof HTMLFormElement)) return;
    const select = form.querySelector("select[name=stage]");
    if (!(select instanceof HTMLSelectElement) || select.value === stage) return;
    select.value = stage;
    form.requestSubmit();
  }

  return (
    // Drag posts the same form. The stage select and Move button are the keyboard path.
    // biome-ignore lint/a11y/noStaticElementInteractions: the board is a drop target for that form
    <div
      className="deal-board"
      data-rows=""
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDrop={onDrop}
    >
      {children}
    </div>
  );
}
