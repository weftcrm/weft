// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment happy-dom
// The company's fields on a contact while other people work: the real page part, with the
// server's answers and its newer data given by hand.
import type { ContactCustomView } from "@weft/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const save = vi.hoisted(() => vi.fn());
vi.mock("../app/contacts/custom/actions", () => ({ setCustomValueAction: save }));
vi.mock("next/navigation", () => ({ unstable_rethrow: () => undefined }));

import { ContactCustomFields } from "../app/contacts/custom/section";
import { ContactValuesDraft } from "../app/contacts/custom/values-state";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
type Field = ContactCustomView["fields"][number];
const limits = {
  fields: 32,
  depth: 8,
  schemaBytes: 1024,
  dataBytes: 64,
  jsonDepth: 24,
  jsonInputFactor: 8,
  numericIntegerDigits: 15,
  numericScale: 15,
};
const field = (key: string, schema: object, value: string | null, more: Partial<Field> = {}) =>
  ({
    ...{ id: key, key, label: key, schema: JSON.stringify(schema), value },
    ...{ revision: `${key}-1`, access: "team", edit: true, ...more },
  }) as Field;
const note = (value: string | null, more: Partial<Field> = {}) =>
  field("Note", { type: "string", maxLength: 5 }, value, more);
const amount = (value: string | null, more: Partial<Field> = {}) =>
  field("Amount", { type: "number", maximum: 10 }, value, more);
const flag = (value: string | null) => field("Flag", { type: "boolean" }, value);
const sizes = (value: string | null, more: Partial<Field> = {}) =>
  field("Sizes", { type: "array", items: { type: "number" } }, value, more);

let root: Root;
let place: HTMLElement;
const show = (fields: Field[] | null) =>
  act(async () =>
    root.render(
      <ContactValuesDraft>
        <ContactCustomFields
          person="person"
          contact="contact"
          locale="en"
          view={fields && { limits, fields }}
        />
      </ContactValuesDraft>,
    ),
  );
const control = (label: string) => {
  const found = [...place.querySelectorAll("label")].find((item) => item.textContent === label);
  return document.getElementById(found?.htmlFor ?? "") as HTMLInputElement;
};
const type = (label: string, text: string) =>
  act(async () => {
    const element = control(label);
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")?.set?.call(
      element,
      text,
    );
    element.dispatchEvent(
      new Event(element.tagName === "SELECT" ? "change" : "input", { bubbles: true }),
    );
  });
const button = (name: string) =>
  [...place.querySelectorAll("button")].find(
    (item) => (item.getAttribute("aria-label") ?? item.textContent) === name,
  ) as HTMLButtonElement;
const press = (name: string) => act(async () => button(name).click());
const alerts = () => [...place.querySelectorAll('[role="alert"]')].map((item) => item.textContent);
const sent = () => save.mock.calls.at(-1)?.[1];

beforeEach(() => {
  save.mockReset();
  place = document.body.appendChild(document.createElement("div"));
  root = createRoot(place);
});
afterEach(async () => {
  await act(async () => root.unmount());
  place.remove();
});

it("sends only what changed, and tells 0, no, an empty text and no value apart", async () => {
  await show([note(null), amount("1"), flag("true"), sizes("[1.50]")]);
  expect(button("Save fields").disabled).toBe(true);
  await type("Amount", "0");
  await type("Flag", "false");
  await type("Note", "a");
  await type("Note", "");
  // Nothing was there before, so nothing is there now.
  expect(control("Note").placeholder).not.toBe("");
  save.mockResolvedValue({ Amount: "saved", Flag: "saved" });
  await press("Save fields");
  expect(sent()).toEqual([
    { field: "Amount", access: "team", revision: "Amount-1", value: "0" },
    { field: "Flag", access: "team", revision: "Flag-1", value: "false" },
  ]);
  expect(place.querySelector('[role="status"]')?.textContent).toBe("Saved.");

  await show([note('"abc"', { revision: "Note-2" }), amount("0"), flag("false")]);
  await type("Note", "");
  expect(place.textContent).toContain("This is an empty text");
  save.mockResolvedValue({ Note: "saved" });
  await press("Save fields");
  expect(sent()).toMatchObject([{ field: "Note", value: '""', revision: "Note-2" }]);
  await press("Clear Note");
  await type("Amount", "");
  await type("Flag", "");
  await press("Save fields");
  expect(sent()).toMatchObject([
    { field: "Note", value: null },
    { field: "Amount", value: null },
    { field: "Flag", value: null },
  ]);
});

it("discards without saving", async () => {
  await show([note('"abc"'), amount("1")]);
  await type("Note", "x");
  await type("Amount", "2");
  await press("Discard changes");
  expect([control("Note").value, control("Amount").value]).toEqual(["abc", "1"]);
  expect(button("Save fields").disabled).toBe(true);
  expect(save).not.toHaveBeenCalled();
});

it("says what is wrong next to the field and keeps every answer after a refusal", async () => {
  await show([note(null), amount(null), flag(null)]);
  await type("Note", "too long");
  await type("Amount", "11");
  await type("Flag", "false");
  await press("Save fields");
  expect(save).not.toHaveBeenCalled();
  const said = (label: string) =>
    document.getElementById(control(label).getAttribute("aria-describedby")?.split(" ")[0] ?? "")
      ?.textContent;
  expect(said("Note")).toBe("The text is too long. Length 8, maximum 5.");
  expect(said("Amount")).toBe("The maximum is 10.");
  expect(document.activeElement).toBe(control("Note"));
  await type("Note", "short");
  await type("Amount", "10");

  save.mockResolvedValue({ Note: "duplicate", Amount: "saved", Flag: "denied" });
  await press("Save fields");
  await show([note(null), amount("10", { revision: "Amount-2" }), flag(null)]);
  expect(said("Note")).toBe("This value is already reserved by another contact.");
  expect([control("Note").value, control("Amount").value, control("Flag").value]).toEqual([
    "short",
    "10",
    "false",
  ]);
  expect(document.activeElement).toBe(control("Note"));

  // The answer was lost. The next save sends the same values with the same revision.
  save.mockRejectedValue(new Error("offline"));
  await press("Save fields");
  expect(said("Note")).toContain("No confirmation arrived");
  save.mockResolvedValue({ Note: "saved", Flag: "saved" });
  await press("Save fields");
  expect(sent()).toMatchObject([
    { field: "Note", value: '"short"', revision: "Note-1" },
    { field: "Flag", value: "false", revision: "Flag-1" },
  ]);
});

it("warns about a value saved by someone else before replacing it", async () => {
  await show([note('"old"'), amount("1")]);
  await type("Note", "mine");
  save.mockResolvedValue({ Note: "conflict" });
  await press("Save fields");
  const newer = [note('"their"', { revision: "Note-2" }), amount("3", { revision: "Amount-2" })];
  await show(newer);
  // A field nobody was writing in simply shows the newer value.
  expect(control("Amount").value).toBe("3");
  expect(control("Note").value).toBe("mine");
  expect(alerts().join()).toContain("Saved value: their");
  save.mockClear();
  await press("Save fields");
  expect(save).not.toHaveBeenCalled();
  await press("Keep mine");
  save.mockResolvedValue({ Note: "saved" });
  await press("Save fields");
  expect(sent()).toEqual([{ field: "Note", access: "team", revision: "Note-2", value: '"mine"' }]);
  await show(newer);
  await type("Note", "again");
  await show([note('"last"', { revision: "Note-3" })]);
  await press("Use the saved value");
  expect(control("Note").value).toBe("last");
  expect(button("Save fields").disabled).toBe(true);

  // Typing and putting it back leaves nothing to defend, so the next edit starts from the new value.
  await type("Note", "x");
  await type("Note", "last");
  await show([note('"newer"', { revision: "Note-4" })]);
  expect(control("Note").value).toBe("newer");
  await type("Note", "fresh");
  expect(alerts()).toEqual([]);
  await press("Save fields");
  expect(sent()).toMatchObject([{ value: '"fresh"', revision: "Note-4" }]);
});

it("gives back the text of a field that went away, without its name", async () => {
  await show([note('"old"'), amount("1")]);
  await type("Note", "mine");
  await type("Amount", "2");
  await show([amount("1")]);
  expect(alerts()).toEqual([expect.stringContaining("no longer available. You had typed: mine")]);
  expect(place.textContent).not.toMatch(/Note|old/);
  expect(control("Amount").value).toBe("2");
  save.mockResolvedValue({ Amount: "saved" });
  await press("Save fields");
  expect(sent()).toMatchObject([{ field: "Amount" }]);
  await show(null);
  expect(place.textContent).toContain("mine");
  await press("Discard this text");
  expect(place.textContent).toBe("");
});

it("only shows a field the person cannot edit", async () => {
  await show([note('""', { edit: false }), amount("0", { edit: false })]);
  expect(place.querySelector("form,input,button")).toBeNull();
  expect([...place.querySelectorAll("dd")].map((item) => item.textContent)).toEqual([
    "Empty text",
    "0",
  ]);
});

it("keeps an older complex value as it is until someone edits it", async () => {
  await show([sizes("[1.50, 2]"), amount("1")]);
  expect(control("JSON value for Sizes").value).toBe("[1.50, 2]");
  await type("Amount", "2");
  save.mockResolvedValue({ Amount: "saved" });
  await press("Save fields");
  expect(sent()).toMatchObject([{ field: "Amount" }]);
  await show([sizes("[1.50, 2]"), amount("2")]);
  await type("JSON value for Sizes", "[");
  await press("Save fields");
  expect(alerts()).toContain("Enter valid JSON.");
  expect(control("JSON value for Sizes").value).toBe("[");
});
