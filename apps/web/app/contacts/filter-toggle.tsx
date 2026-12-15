// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { ContactView } from "../../lib/contacts";
import { Icon } from "../../ui/icon";
import { command } from "../../ui/page-commands";

/** Keep the filter fields in the search form even while the menu is closed. */
export function FilterToggle({
  label,
  title,
  view,
  status,
  children,
}: {
  label: string;
  title: string;
  view: ContactView;
  status: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [ready, setReady] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const form = trigger.current?.form;
    // Keep the tab on a search. A fixed hidden field would reapply a saved
    // filter even after the person cleared its checkbox or changed the status.
    function keepView({ formData }: FormDataEvent) {
      if (
        (view === "mine" && formData.get("mine") === "1") ||
        ((view === "customers" || view === "callback") && formData.get("status") === status)
      )
        formData.set("view", view);
    }
    form?.addEventListener("formdata", keepView);
    setReady(true);
    return () => form?.removeEventListener("formdata", keepView);
  }, [view, status]);
  useEffect(() => {
    if (!open) return;
    panel.current?.querySelector("select")?.focus({ preventScroll: true });
    function closeOutside(event: Event) {
      if (
        event.target instanceof Node &&
        !panel.current?.contains(event.target) &&
        !trigger.current?.contains(event.target)
      )
        setOpen(false);
    }
    function dismiss(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setOpen(false);
      trigger.current?.focus();
    }
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("focusin", closeOutside);
    document.addEventListener("keydown", dismiss);
    return () => {
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("focusin", closeOutside);
      document.removeEventListener("keydown", dismiss);
    };
  }, [open]);
  return (
    <div className="contacts__menu">
      <button
        ref={trigger}
        disabled={!ready}
        className="button contacts__toggle"
        type="button"
        aria-expanded={open}
        aria-label={label}
        aria-controls="contact-filters"
        onClick={() => setOpen(!open)}
        {...command("filter", label, "F")}
      >
        <Icon name="filter" size={15} />
        {title}
        <span className="keys" aria-hidden="true">
          <kbd>F</kbd>
        </span>
      </button>
      <div id="contact-filters" className="contacts__options" ref={panel} hidden={!open}>
        {children}
      </div>
    </div>
  );
}
