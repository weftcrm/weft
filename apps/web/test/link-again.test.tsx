// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment happy-dom
// The sign-in page, when a link that needs a session leads to it.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { LinkAgain } from "../app/sign-in/link-again";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it.each([
  ["", ""],
  [`#${"A".repeat(43)}`, "Open it again"],
])("takes the code of a link out of the address, and says to open it again: %s", (hash, words) => {
  window.history.replaceState({}, "", `/sign-in?error=credentials${hash}`);
  const place = document.createElement("div");
  const root = createRoot(place);
  act(() => root.render(<LinkAgain text="Open it again" />));
  expect(place.textContent).toBe(words);
  expect(`${location.pathname}${location.search}${location.hash}`).toBe(
    "/sign-in?error=credentials",
  );
  act(() => root.unmount());
});
