// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import { useState } from "react";
import { Icon } from "../../ui/icon";

/** Compact screens can fold the secondary filters. Active filters start in view. */
export function FilterToggle({ label, active }: { label: string; active: boolean }) {
  const [open, setOpen] = useState(active);
  return (
    <button
      className="button contacts__toggle"
      type="button"
      aria-expanded={open}
      aria-label={label}
      aria-controls="contact-filters"
      onClick={() => setOpen(!open)}
    >
      <Icon name="filter" />
      {label}
    </button>
  );
}
