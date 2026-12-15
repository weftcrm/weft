// SPDX-License-Identifier: AGPL-3.0-only
"use client";

import { type DragEvent, type KeyboardEvent, type ReactNode, useEffect, useRef } from "react";

const INTERACTIVE = "a, button, input, select, textarea, label, summary";
const TYPING = "input, textarea, select, [contenteditable='true']";

// A redirect can remount the region. Keep this one-shot handoff in the
// current document only. Only browser submit handlers and effects use it.
let submittedMove: string | null = null;

function elementFrom(target: EventTarget | null): Element | null {
  if (target instanceof Element) return target;
  if (target instanceof Node) return target.parentElement;
  return null;
}

/** M focuses the stage select of the row that has focus. The listener stays on this region. */
export function DealRegion({
  children,
  focusKey,
}: {
  children: ReactNode;
  focusKey: string | null;
}) {
  const region = useRef<HTMLFieldSetElement>(null);
  useEffect(() => {
    // A shared URL can also contain the result of a move. Restore focus
    // only for the deal and destination submitted here.
    const pending = submittedMove;
    submittedMove = null;
    if (!focusKey || pending !== focusKey) return;
    // The destination may be several columns away. Keep the same deal
    // reachable after the server returns the updated board or list.
    const link = region.current?.querySelector<HTMLAnchorElement>("[data-current] a[data-row]");
    link?.focus({ preventScroll: true });
    link?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [focusKey]);

  function onKeyDown(event: KeyboardEvent<HTMLFieldSetElement>) {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return;
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    const target = elementFrom(event.target);
    const row = target?.closest<HTMLElement>("[data-deal]");
    if (!row || !event.currentTarget.contains(row)) return;
    const panel = row.querySelector("details");
    if (event.key === "Escape" && panel?.open) {
      event.preventDefault();
      panel.open = false;
      panel.querySelector("summary")?.focus();
      return;
    }
    if (event.key !== "m" && event.key !== "M") return;
    if (document.documentElement.getAttribute("data-shortcuts") === "off") return;
    if (target?.closest(TYPING)) return;
    const select = row.querySelector("select[name=stage]");
    if (!(select instanceof HTMLSelectElement)) return;
    event.preventDefault();
    if (panel) panel.open = true;
    select.focus();
  }

  return (
    <fieldset
      ref={region}
      className="deal-region"
      onKeyDown={onKeyDown}
      onSubmitCapture={(event) => {
        const form = event.target;
        if (!(form instanceof HTMLFormElement) || !form.matches(".deal-move, .deal-won")) return;
        const fields = new FormData(form);
        submittedMove = `${fields.get("deal")}/${fields.get("stage")}`;
      }}
    >
      {children}
    </fieldset>
  );
}

/** Drag posts the same move form the keyboard uses. No script, the form still works. */
export function DealBoard({ children }: { children: ReactNode }) {
  const moving = useRef<HTMLElement | null>(null);
  const destination = useRef<HTMLElement | null>(null);

  function highlight(column: HTMLElement | null) {
    if (destination.current === column) return;
    destination.current?.removeAttribute("data-drop");
    destination.current = column;
    column?.setAttribute("data-drop", "");
  }

  function clear() {
    highlight(null);
    moving.current?.removeAttribute("data-moving");
    moving.current = null;
  }

  function onDragStart(event: DragEvent<HTMLDivElement>) {
    const start = elementFrom(event.target);
    if (start === null) return;
    const card = start.closest<HTMLElement>("[data-deal]");
    if (start.closest(INTERACTIVE) || !card?.draggable || !card.dataset.deal) {
      event.preventDefault();
      return;
    }
    moving.current = card;
    card.setAttribute("data-moving", "");
    event.dataTransfer.setData("application/x-weft-deal", card.dataset.deal);
    event.dataTransfer.effectAllowed = "move";
  }

  function targetColumn(event: DragEvent<HTMLDivElement>) {
    const column = elementFrom(event.target)?.closest<HTMLElement>("[data-stage]");
    if (!moving.current || !column || column.dataset.stage === moving.current.dataset.column)
      return null;
    return column;
  }

  function onDragOver(event: DragEvent<HTMLDivElement>) {
    const column = targetColumn(event);
    highlight(column);
    if (!column) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
  }

  function onDrop(event: DragEvent<HTMLDivElement>) {
    // Only the card picked up in this board can supply the form.
    const stage = targetColumn(event)?.dataset.stage;
    const form = moving.current?.querySelector<HTMLFormElement>("form.deal-move");
    clear();
    if (!stage || !form) return;
    event.preventDefault();
    const select = form.elements.namedItem("stage");
    if (!(select instanceof HTMLSelectElement)) return;
    select.value = stage;
    if (select.value === stage) form.requestSubmit();
  }

  return (
    // Drag posts the same form. The stage select and Move button are the keyboard path.
    // biome-ignore lint/a11y/noStaticElementInteractions: the board is a drop target for that form
    <div
      className="deal-board"
      data-rows=""
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDragLeave={(event) => {
        if (!destination.current?.contains(elementFrom(event.relatedTarget))) highlight(null);
      }}
      onDrop={onDrop}
      onDragEnd={clear}
    >
      {children}
    </div>
  );
}
