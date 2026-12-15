// SPDX-License-Identifier: AGPL-3.0-only
"use client";

import { useEffect, useRef, useState } from "react";
import { Icon } from "./icon";

const preference = "weft.navigation.compact";

/** Only the layout choice is stored on this device. A narrow window always
 * has the full tab bar, including when the desktop rail is compact. */
export function CompactMenu({ label }: { label: string }) {
  const [compact, setCompact] = useState(false);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    try {
      setCompact(localStorage.getItem(preference) === "true");
    } catch {
      // Storage can be blocked. Keep the in-memory choice in that case.
    }
  }, []);

  useEffect(() => {
    const header = button.current?.closest("header");
    if (!compact || !header) return;
    function dismiss(event: KeyboardEvent) {
      if (event.key !== "Escape" || !(event.target instanceof HTMLElement)) return;
      const item = event.target;
      item.setAttribute("data-dismissed", "");
      item.addEventListener("blur", () => item.removeAttribute("data-dismissed"), { once: true });
    }
    header.addEventListener("keydown", dismiss);
    return () => header.removeEventListener("keydown", dismiss);
  }, [compact]);

  function toggle() {
    setCompact(!compact);
    try {
      localStorage.setItem(preference, String(!compact));
    } catch {
      // The toggle still works for the mounted workspace.
    }
  }

  return (
    <button
      ref={button}
      type="button"
      className="shell__compact"
      aria-label={label}
      title={label}
      aria-pressed={compact}
      onClick={toggle}
    >
      <Icon name="panel" size={18} />
    </button>
  );
}
