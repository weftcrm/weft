// SPDX-License-Identifier: AGPL-3.0-only
"use client";
// Keeps the root element in step with the appearance of the person (slice
// S24b). The first paint already has the attributes: the server writes them
// on <html>. Three things change them while a page is open, and the root
// layout, which a navigation inside the app keeps, is not drawn again for any:
//
// - a Server Action that changes the appearance (the company theme, the
//   person's mode or shortcut switch) renders the layout again with the new
//   attributes, which this component then writes on the root element. Those
//   win over every read of /appearance still on its way: each new rendering
//   (its own id, so one whose attributes repeat the previous ones counts too)
//   starts a new generation, aborts the read in flight, and an answer of an
//   older generation is dropped;
// - someone else applies a company theme: at each navigation inside the app
//   this component reads the person's appearance again (/appearance) and
//   writes it, so the next page is drawn with the theme in use. A read that
//   is unavailable (503), and a layout drawn while the appearance was
//   unavailable, change nothing: the page keeps the last appearance it drew;
// - with the "system" choice, the device switches between light and dark.
//   This component follows it itself, as MODE_SCRIPT does in the head, so the
//   mode keeps following the device even where only that script was blocked.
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

/** What the layout read of the appearance (app/appearance/read.ts). */
export type AppearanceState = "person" | "visitor" | "unavailable";

export function RootAppearance({
  attributes,
  state,
  rendering,
}: {
  attributes: Attributes;
  /** Whether the attributes are a person's, a visitor's default, or a read that did not answer. */
  state: AppearanceState;
  /** A new id at each rendering of the layout on the server, whatever it holds. */
  rendering: string;
}): null {
  const rendered = JSON.stringify(attributes);
  const [live, setLive] = useState(rendered);
  const pathname = usePathname();
  const first = useRef(true);
  const generation = useRef(0);
  const reading = useRef<AbortController | undefined>(undefined);

  // What the server rendered last wins over every read still on its way, but
  // a rendering without the appearance keeps what the page drew. A rendering
  // whose attributes repeat the previous ones is new all the same.
  // biome-ignore lint/correctness/useExhaustiveDependencies: each rendering of the layout invalidates the reads before it
  useEffect(() => {
    generation.current += 1;
    reading.current?.abort();
    reading.current = undefined;
    if (state !== "unavailable") setLive(rendered);
  }, [rendered, state, rendering]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: each new page is the moment to ask again
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (state !== "person") return;
    const started = generation.current;
    const asked = new AbortController();
    reading.current?.abort();
    reading.current = asked;
    fetch("/appearance", {
      cache: "no-store",
      credentials: "same-origin",
      redirect: "manual",
      headers: { accept: "application/json" },
      signal: asked.signal,
    })
      .then((answer) => (answer.ok ? answer.json() : undefined))
      .then((answer: { attributes?: unknown } | undefined) => {
        if (asked.signal.aborted || started !== generation.current) return;
        if (isAttributes(answer?.attributes)) setLive(JSON.stringify(answer.attributes));
      })
      // The page keeps what it has: the next navigation asks again.
      .catch(() => undefined);
    return () => asked.abort();
  }, [pathname, state]);

  useEffect(() => draw(JSON.parse(live) as Attributes), [live]);

  // The "system" choice follows the device while the page is open.
  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const follow = (): void => {
      const root = document.documentElement;
      if (root.getAttribute("data-mode-choice") === "system") {
        root.setAttribute("data-mode", media.matches ? "dark" : "light");
      }
    };
    media.addEventListener("change", follow);
    return () => media.removeEventListener("change", follow);
  }, []);
  return null;
}
