// SPDX-License-Identifier: AGPL-3.0-only
"use client";
// Keeps the root element in step with the appearance the server last rendered
// (slice S24b). The first paint already has the attributes: the server writes
// them on <html>. A Server Action that changes the appearance (the company
// theme, the person's mode or shortcut switch) answers with a client-side
// navigation, which renders the layout again but leaves the attributes of the
// root element as they were: this component writes the new ones.
import { useEffect } from "react";
import type { rootAttributes } from "../lib/appearance";

export function RootAppearance({
  attributes,
}: {
  attributes: ReturnType<typeof rootAttributes>;
}): null {
  const key = JSON.stringify(attributes);
  useEffect(() => {
    const next = JSON.parse(key) as ReturnType<typeof rootAttributes>;
    const root = document.documentElement;
    root.setAttribute("data-mode-choice", next["data-mode-choice"]);
    root.setAttribute("data-theme", next["data-theme"]);
    root.setAttribute("data-shortcuts", next["data-shortcuts"]);
    // "system" is resolved here as MODE_SCRIPT resolves it, which keeps
    // following the device's changes through the choice attribute.
    const dark = window.matchMedia("(prefers-color-scheme: dark)").matches;
    root.setAttribute("data-mode", next["data-mode"] ?? (dark ? "dark" : "light"));
    const stale: string[] = [];
    for (let i = 0; i < root.style.length; i += 1) {
      const name = root.style.item(i);
      if (name.startsWith("--") && !Object.hasOwn(next.style, name)) stale.push(name);
    }
    for (const name of stale) root.style.removeProperty(name);
    for (const [name, value] of Object.entries(next.style)) root.style.setProperty(name, value);
  }, [key]);
  return null;
}
