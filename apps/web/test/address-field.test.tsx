// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment happy-dom
// The address field with its suggestions: late answers, the keyboard, the choice, and the form
// that never waits. Every address is invented, and the server is the double of this file.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AddressField } from "../app/contacts/address-field";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const LINES = ["Via delle Prove 1, Esempio", "Via delle Prove 2, Esempio"];
const suggestions = LINES.map((text, index) => ({ id: `place-${index}`, text }));
const WHOLE = "Via delle Prove 2, 00000 Esempio EX, Italia";

interface Asked {
  readonly body: Record<string, string | null>;
  readonly signal: AbortSignal;
  answer(body: object, status?: number): Promise<void>;
}
const asked: Asked[] = [];
const changed = vi.fn();
const sent = vi.fn((event: Event) => event.preventDefault());
let root: Root;
let place: HTMLElement;

const field = () => place.querySelector("input") as HTMLInputElement;
const options = () => [...place.querySelectorAll('[role="option"]')];
const chosen = () => place.querySelector('[aria-selected="true"]')?.textContent;
const wait = (ms = 350) => act(async () => vi.advanceTimersByTimeAsync(ms));
/** What a browser does when a person changes the text. */
const type = (text: string, more: InputEventInit = {}) =>
  act(async () => {
    field().focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field(), text);
    field().dispatchEvent(new InputEvent("input", { bubbles: true, ...more }));
  });
const press = async (key: string, more: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...more });
  await act(async () => field().dispatchEvent(event));
  return event.defaultPrevented;
};
const last = () => asked.at(-1) as Asked;
/** Writes, waits and shows the two suggestions. */
async function list(text = "via delle prove") {
  await type(text);
  await wait();
  await last().answer({ suggestions, stop: false });
}

beforeEach(async () => {
  vi.useFakeTimers();
  Element.prototype.scrollIntoView = () => {};
  asked.length = 0;
  changed.mockReset();
  sent.mockClear();
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (_: string, init: RequestInit) =>
        new Promise((resolve, reject) => {
          const signal = init.signal as AbortSignal;
          signal.addEventListener("abort", () => reject(new Error("aborted")));
          asked.push({
            body: JSON.parse(String(init.body)),
            signal,
            answer: (body, status = 200) =>
              act(async () => resolve(Response.json(body, { status }))),
          });
        }),
    ),
  );
  place = document.body.appendChild(document.createElement("div"));
  root = createRoot(place);
  await act(async () =>
    root.render(
      <form onChange={changed} onSubmit={(event) => sent(event.nativeEvent)}>
        <AddressField
          contact="contact"
          label="Address"
          maxLength={60}
          texts={{
            list: "Suggested",
            found: ["one", "two"],
            source: "Google Maps",
            sourceColor: "red",
          }}
        />
      </form>,
    ),
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  place.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("asks once after the last key, and not for a short text or during a composition", async () => {
  await type("via");
  await wait();
  await type("via d");
  await wait(200);
  await type("via de");
  await wait(349);
  expect(asked).toHaveLength(0);
  await wait(1);
  expect(asked.map(({ body }) => body)).toEqual([
    { contact: "contact", session: expect.stringMatching(/^[0-9a-f-]{36}$/), text: "via de" },
  ]);
  await type("via dé", { isComposing: true });
  await wait();
  expect(asked, "a composition").toHaveLength(1);
  await act(async () =>
    field().dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })),
  );
  await wait();
  expect(asked[1]?.body.text).toBe("via dé");
  expect(asked[1]?.body.session, "one address, one session").toBe(asked[0]?.body.session);
  await type("");
  await type("via nuova");
  await wait();
  expect(asked[2]?.body.session, "an empty field ends it").not.toBe(asked[0]?.body.session);
});

it("shows the list with the name of the provider, and reads out how many there are", async () => {
  expect(field().getAttribute("aria-expanded")).toBe("false");
  await list();
  expect(options().map((one) => one.textContent)).toEqual(LINES);
  const source = place.querySelector('[translate="no"]');
  expect(source?.textContent).toBe("Google Maps");
  expect(source?.getAttribute("style")).toBe("color: red;");
  expect(source?.closest('[role="listbox"]'), "beside the list").toBeNull();
  expect(place.querySelector('[role="status"]')?.textContent).toBe("two");
  expect(field().getAttribute("aria-expanded")).toBe("true");
  expect(place.querySelector('[role="listbox"]')?.id).toBe(field().getAttribute("aria-controls"));
});

it("never lets a late answer replace later text", async () => {
  await type("via delle");
  await wait();
  const late = last();
  await type("via delle prove");
  expect(late.signal.aborted).toBe(true);
  await late.answer({ suggestions, stop: false });
  expect(options()).toHaveLength(0);

  // The whole address of a choice comes after the person went on writing.
  await wait();
  await last().answer({ suggestions, stop: false });
  await press("ArrowDown");
  await press("Enter");
  const choice = last();
  await type("Via delle Prove 1, scala B");
  await choice.answer({ address: WHOLE, stop: false });
  expect(field().value).toBe("Via delle Prove 1, scala B");

  // An answer for a field that the person has left opens nothing.
  await wait();
  await act(async () => field().blur());
  await last().answer({ suggestions, stop: false });
  expect(options()).toHaveLength(0);
});

it("moves with the arrows and chooses with Enter, for the form too", async () => {
  await list();
  expect(await press("Enter"), "Enter without a line sends the form").toBe(false);
  await press("ArrowDown");
  expect(chosen()).toBe(LINES[0]);
  expect(field().getAttribute("aria-activedescendant")).toBe(options()[0]?.id);
  await press("ArrowDown");
  await press("ArrowDown");
  expect(chosen(), "after the last line, the field").toBeUndefined();
  await press("ArrowUp");
  expect(chosen()).toBe(LINES[1]);
  expect(await press("Enter", { metaKey: true }), "the shortcut of the form").toBe(false);

  changed.mockClear();
  expect(await press("Enter")).toBe(true);
  expect(field().value, "the line, at once").toBe(LINES[1]);
  expect(changed, "the form knows").toHaveBeenCalledTimes(1);
  expect(options()).toHaveLength(0);
  expect(last().body).toMatchObject({ place: "place-1", session: asked[0]?.body.session });
  await last().answer({ address: WHOLE, stop: false });
  expect(field().value).toBe(WHOLE);
  await wait();
  expect(asked, "a choice asks for no suggestion").toHaveLength(2);
  await type("Via Altra");
  await wait();
  expect(last().body.session, "another address").not.toBe(asked[0]?.body.session);
});

it("keeps the text of the line when the whole address does not come or does not fit", async () => {
  for (const address of [null, "x".repeat(61)]) {
    await list();
    await act(async () => (options()[0] as HTMLElement).click());
    await last().answer({ address, stop: false });
    expect(field().value).toBe(LINES[0]);
  }
});

it("closes only the list with Escape", async () => {
  const around = vi.fn();
  document.body.addEventListener("keydown", around, { once: true });
  await list();
  expect(await press("Escape")).toBe(true);
  expect(options()).toHaveLength(0);
  expect(around, "the window around does not hear it").not.toHaveBeenCalled();
  expect(field().value).toBe("via delle prove");
  expect(await press("Escape"), "the next one is of the window").toBe(false);
});

it("sends the form at once, and changes nothing afterwards", async () => {
  await list();
  await press("ArrowDown");
  await press("Enter");
  const choice = last();
  await act(async () =>
    place.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true })),
  );
  expect(sent).toHaveBeenCalledTimes(1);
  await choice.answer({ address: WHOLE, stop: false });
  expect(field().value).toBe(LINES[0]);
});

it("goes on as a free field when the service refuses, and asks again after a slow one", async () => {
  await type("via prima");
  await wait();
  await last().answer({ suggestions: [], stop: false });
  await type("via seconda");
  await wait();
  expect(asked).toHaveLength(2);
  await last().answer({ suggestions: [], stop: true });
  await type("via terza");
  await wait();
  expect(asked, "nothing more leaves").toHaveLength(2);
  expect(field().value).toBe("via terza");
  expect(place.querySelector('[role="alert"]')).toBeNull();
});
