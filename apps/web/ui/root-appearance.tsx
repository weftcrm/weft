// SPDX-License-Identifier: AGPL-3.0-only
"use client";
// Keeps the root element in step with the appearance of the person (slice
// S24b). The first paint already has the attributes: the server writes them
// on <html>. Two things change them while a page is open, and the root layout,
// which a navigation inside the app keeps, is not drawn again for either:
//
// - a Server Action that changes the appearance (the company theme, the
//   person's mode or shortcut switch) renders the layout again with the new
//   attributes, which this component then writes on the root element;
// - someone else applies a company theme: at each navigation inside the app
//   this component reads the person's appearance again (/appearance) and
//   writes it, so the next page is drawn with the theme in use.
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import type { rootAttributes } from "../lib/appearance";

type Attributes = ReturnType<typeof rootAttributes>;

/** Writes `next` on the root element, replacing what the previous one wrote. */
function draw(next: Attributes): void {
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
}

function isAttributes(value: unknown): value is Attributes {
  if (typeof value !== "object" || value === null) return false;
  const found = value as Record<string, unknown>;
  return (
    typeof found["data-mode-choice"] === "string" &&
    typeof found["data-theme"] === "string" &&
    typeof found["data-shortcuts"] === "string" &&
    typeof found.style === "object" &&
    found.style !== null &&
    Object.values(found.style).every((each) => typeof each === "string")
  );
}

export function RootAppearance({
  attributes,
  follow,
}: {
  attributes: Attributes;
  /** Whether a person's appearance is drawn, which can change while the page is open. */
  follow: boolean;
}): null {
  const rendered = JSON.stringify(attributes);
  const [live, setLive] = useState(rendered);
  const pathname = usePathname();
  const first = useRef(true);

  // What the server rendered last wins over an older answer.
  useEffect(() => setLive(rendered), [rendered]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: each new page is the moment to ask again
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (!follow) return;
    const asked = new AbortController();
    fetch("/appearance", {
      cache: "no-store",
      credentials: "same-origin",
      redirect: "manual",
      headers: { accept: "application/json" },
      signal: asked.signal,
    })
      .then((answer) => (answer.ok ? answer.json() : undefined))
      .then((answer: { attributes?: unknown } | undefined) => {
        if (isAttributes(answer?.attributes)) setLive(JSON.stringify(answer.attributes));
      })
      // The page keeps what it has: the next navigation asks again.
      .catch(() => undefined);
    return () => asked.abort();
  }, [pathname, follow]);

  useEffect(() => draw(JSON.parse(live) as Attributes), [live]);
  return null;
}
