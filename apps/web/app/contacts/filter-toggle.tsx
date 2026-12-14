// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Icon } from "../../ui/icon";
import { command } from "../../ui/page-commands";

/** Compact screens can fold the secondary filters. Active filters start in view. */
export function FilterToggle({
  label,
  title,
  children,
}: {
  label: string;
  title: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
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
        <Icon name="plus" size={15} />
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
