// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment happy-dom
// The contact list has its notice twice and shows one: the focus goes to the one that is shown.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { NoticeFocus } from "../ui/directory-rows";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterEach(() => {
  document.body.innerHTML = "";
});

it.each(["phone", "wide"])(
  "goes to the notice for a %s screen when that is shown",
  async (shown) => {
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () =>
      root.render(
        <>
          <NoticeFocus token="1" />
          {["phone", "wide"].map((place) => (
            <p
              key={place}
              id={place}
              tabIndex={-1}
              className="contacts__notice"
              style={place === shown ? {} : { display: "none" }}
            />
          ))}
        </>,
      ),
    );
    expect(document.activeElement?.id).toBe(shown);
    await act(async () => root.unmount());
  },
);
