// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import { createContext, type ReactNode, useContext, useState } from "react";

const SelectedPrint = createContext<string | null>(null);

/** Without JavaScript each print has its own confirmation. Once a radio
 * changes, keep only the matching checkbox and discard the previous check. */
export function PrintChoices({ children }: { children: ReactNode }) {
  const [selected, setSelected] = useState<string | null>(null);
  return (
    <SelectedPrint.Provider value={selected}>
      <ul
        className="quote-prints"
        onChange={({ target }) => {
          if (
            target instanceof HTMLInputElement &&
            target.type === "radio" &&
            target.name === "print"
          )
            setSelected(target.value);
        }}
      >
        {children}
      </ul>
    </SelectedPrint.Provider>
  );
}

export function PrintConfirmation({ id, label }: { id: string; label: string }) {
  const selected = useContext(SelectedPrint);
  if (selected !== null && selected !== id) return null;
  return (
    <label className="field__label">
      <input
        key={selected}
        type="checkbox"
        name="confirmPrint"
        form="accept-sheet"
        value={id}
        required={selected === id}
      />{" "}
      {label}
    </label>
  );
}
