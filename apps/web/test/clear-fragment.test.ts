// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearFragment } from "../lib/clear-fragment";

const CODE = `#${"A".repeat(43)}`;
let original: History["replaceState"];
let remembered: string;

/** The router of Next.js: it remembers an address, and hears only a call without its own state. */
function listen() {
  window.history.replaceState = (state, unused, url) => {
    if (!state?.__NA && url) remembered = String(url);
    original.call(window.history, state, unused, url);
  };
}
const refresh = () => original.call(window.history, { __NA: true }, "", remembered);
const address = () => `${location.pathname}${location.search}${location.hash}`;

beforeEach(() => {
  vi.useFakeTimers();
  original = window.history.replaceState;
  remembered = `/files/c?file=1${CODE}`;
  original.call(window.history, { __NA: true }, "", remembered);
});
afterEach(() => {
  window.history.replaceState = original;
  vi.useRealTimers();
});

it.each(["before", "after"])("forgets the code when the router listens %s the page", (when) => {
  if (when === "before") listen();
  clearFragment();
  if (when === "after") listen();
  expect(address()).toBe("/files/c?file=1");
  expect(window.history.state).toEqual({ __NA: true });
  vi.runAllTimers();
  refresh();
  expect(address()).toBe("/files/c?file=1");
});

it("leaves alone an address without a code, and a page that the person has opened since", () => {
  listen();
  clearFragment();
  original.call(window.history, { __NA: true }, "", "/contacts#files");
  remembered = "/contacts#files";
  vi.runAllTimers();
  expect(address()).toBe("/contacts#files");
  original.call(window.history, { __NA: true }, "", "/contacts");
  const calls = vi.spyOn(window.history, "replaceState");
  clearFragment();
  vi.runAllTimers();
  expect(calls).not.toHaveBeenCalled();
});
