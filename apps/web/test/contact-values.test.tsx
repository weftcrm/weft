// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment happy-dom
// The company's fields on a contact while other people work: the real page part, with the
// server's answers and its newer data given by hand.
import type { ContactCustomForm } from "@weft/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const save = vi.hoisted(() => vi.fn());
vi.mock("../app/contacts/custom/actions", () => ({ setCustomValueAction: save }));
vi.mock("next/navigation", () => ({ unstable_rethrow: () => undefined }));

import { ContactCustomFields } from "../app/contacts/custom/section";
import { ForgottenValues } from "../app/contacts/custom/values";
import { ContactValuesDraft } from "../app/contacts/custom/values-state";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
type Field = ContactCustomForm["fields"][number];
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
// Next starts a new layout, and so a new draft, for each contact.
const show = (fields: Field[] | null, contact = "contact") =>
  act(async () =>
    root.render(
      <ContactValuesDraft key={contact}>
        <ContactCustomFields
          person="person"
          contact={contact}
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
const answer = (label: string, name: string) => {
  const group = place.querySelector(`fieldset[aria-label="${label} without characters"]`);
  return [...(group?.querySelectorAll("label") ?? [])]
    .find((item) => item.textContent === name)
    ?.querySelector("input") as HTMLInputElement;
};
const choose = (label: string, name: string) => act(async () => answer(label, name).click());
const press = (name: string) => act(async () => button(name).click());
const alerts = () => [...place.querySelectorAll('[role="alert"]')].map((item) => item.textContent);
const LEFT = "Some changes were not saved: see the messages next to the fields.";
const LOST = "Some changes were not saved because your access changed. Close";
/** What stands above the fields. */
const notices = () =>
  [...place.querySelectorAll('div[role="alert"],div[role="status"]')].map(
    (item) => item.textContent,
  );
/** What stands beside one field. */
const beside = (label: string) =>
  document.getElementById(control(label).getAttribute("aria-describedby")?.split(" ")[0] ?? "")
    ?.textContent;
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
  expect(answer("Note", "Not given").checked).toBe(true);
  save.mockResolvedValue({ Amount: "saved", Flag: "saved" });
  await press("Save fields");
  expect(sent()).toEqual([
    { field: "Amount", access: "team", revision: "Amount-1", value: "0" },
    { field: "Flag", access: "team", revision: "Flag-1", value: "false" },
  ]);
  expect(place.querySelector('[role="status"]')?.textContent).toBe("Saved.");

  await show([note('"abc"', { revision: "Note-2" }), amount("0"), flag("false")]);
  await type("Note", "");
  expect(answer("Note", "Empty text").checked).toBe(true);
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

it("saves an empty text in a field without a value at once, and removes one at once", async () => {
  const code = (value: string | null) =>
    field("Code", { type: "string", minLength: 1 }, value, { revision: `Code-${value}` });
  await show([note(null), code(null)]);
  // Nobody can save an empty text where the field asks for characters.
  expect(answer("Code", "Empty text")).toBeUndefined();
  await choose("Note", "Empty text");
  save.mockResolvedValue({ Note: "saved" });
  await press("Save fields");
  expect(sent()).toEqual([{ field: "Note", access: "team", revision: "Note-1", value: '""' }]);
  await show([note('""', { revision: "Note-2" }), code('"a"')]);
  expect(answer("Note", "Empty text").checked).toBe(true);
  await choose("Note", "Not given");
  await press("Clear Code");
  await press("Save fields");
  expect(sent()).toMatchObject([
    { field: "Note", value: null },
    { field: "Code", value: null },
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
  expect(beside("Note")).toBe("The text is too long. Length 8, maximum 5.");
  expect(beside("Amount")).toBe("The maximum is 10.");
  expect(document.activeElement).toBe(control("Note"));
  await type("Note", "short");
  await type("Amount", "10");

  save.mockResolvedValue({ Note: "duplicate", Amount: "saved", Flag: "denied" });
  await press("Save fields");
  await show([note(null), amount("10", { revision: "Amount-2" }), flag(null)]);
  expect(beside("Note")).toBe("This value is already reserved by another contact.");
  expect([control("Note").value, control("Amount").value, control("Flag").value]).toEqual([
    "short",
    "10",
    "false",
  ]);
  expect(document.activeElement).toBe(control("Note"));

  // The answer was lost. The next save sends the same values with the same revision.
  save.mockRejectedValue(new Error("offline"));
  await press("Save fields");
  expect(beside("Note")).toContain("No confirmation arrived");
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

it("saves the other fields while one waits for a choice, and keeps showing it", async () => {
  await show([note('"old"'), amount("1"), flag("true")]);
  await type("Note", "mine");
  await show([note('"their"', { revision: "Note-2" }), amount("1"), flag("true")]);
  await type("Amount", "2");
  await type("Flag", "false");
  save.mockResolvedValue({ Amount: "saved", Flag: "saved" });
  await press("Save fields");
  expect(sent()).toMatchObject([{ field: "Amount" }, { field: "Flag" }]);
  await show([note('"their"', { revision: "Note-2" }), amount("2"), flag("false")]);
  expect(notices()).toEqual([LEFT]);
  expect(alerts()[1]).toContain("Saved value: their");
  expect(control("Note").value).toBe("mine");
  expect(document.activeElement).toBe(control("Note"));
  // A value that cannot be saved still stops the save, and the conflict does not hide it.
  await type("Amount", "11");
  save.mockClear();
  await press("Save fields");
  expect(save).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(control("Amount"));
  expect(notices()).toEqual([LEFT]);
  expect(beside("Amount")).toBe("The maximum is 10.");
  expect(beside("Note")).toContain("Saved value: their");
});

it("never sends more than one call can carry, and says which field waits", async () => {
  const limit = 1024 * 1024;
  const wide = { ...limits, dataBytes: 200_000 };
  // Two bytes for each character, and two more for each quote once it is inside the call.
  const value = `["${"é".repeat(60_000)}${'\\"'.repeat(20_000)}"]`;
  const keys = Array.from({ length: 6 }, (_, n) => `List ${n}`);
  const lists = (saved: readonly string[]) =>
    keys.map((key) =>
      field(key, { type: "array", items: { type: "string" } }, saved.includes(key) ? value : null),
    );
  const showWide = (saved: readonly string[]) =>
    act(async () =>
      root.render(
        <ContactValuesDraft>
          <ContactCustomFields
            person="person"
            contact="contact"
            locale="en"
            view={{ limits: wide, fields: lists(saved) }}
          />
        </ContactValuesDraft>,
      ),
    );
  await showWide([]);
  for (const key of keys) await type(`JSON value for ${key}`, value);
  save.mockImplementation(async (_contact, changes: { field: string }[]) =>
    Object.fromEntries(changes.map((change) => [change.field, "saved"])),
  );
  await press("Save fields");
  const size = () => new TextEncoder().encode(JSON.stringify(save.mock.calls.at(-1))).length;
  expect(size()).toBeLessThanOrEqual(limit);
  const first: string[] = sent().map((change: { field: string }) => change.field);
  const left = keys.filter((key) => !first.includes(key));
  expect([first.length, left.length]).not.toContain(0);
  await showWide(first);
  expect(notices()).toEqual([LEFT]);
  expect(alerts().slice(1)).toEqual(left.map(() => expect.stringContaining("too large")));
  expect(document.activeElement).toBe(control(`JSON value for ${left[0]}`));
  await press("Save fields");
  expect(size()).toBeLessThanOrEqual(limit);
  expect(sent().map((change: { field: string }) => change.field)).toEqual(left);
  expect(place.querySelector('[role="status"]')?.textContent).toBe("Saved.");
});

it("asks again when the type changed, and never reads the old answer as the new type", async () => {
  await show([amount("1"), flag("true")]);
  await type("Amount", "4");
  await type("Flag", "false");
  const text = { schema: '{"type":"string"}' };
  await show([
    amount('"one"', { ...text, revision: "Amount-2" }),
    { ...flag('"yes"'), ...text, revision: "Flag-2" },
  ]);
  expect([control("Amount").value, control("Flag").value]).toEqual(["one", "yes"]);
  expect(alerts()).toEqual([
    expect.stringMatching(/type of this field changed.*You had written: 4$/),
    expect.stringMatching(/type of this field changed.*You had written: No$/),
  ]);
  expect(button("Keep mine")).toBeUndefined();
  expect(button("Save fields").disabled).toBe(true);
  await type("Amount", "four");
  save.mockResolvedValue({ Amount: "saved" });
  await press("Save fields");
  expect(sent()).toEqual([
    { field: "Amount", access: "team", revision: "Amount-2", value: '"four"' },
  ]);
  await press("Use the saved value");
  expect(alerts()).toEqual([]);
});

it("shows the spaces of a text in a conflict and where it can only be read", async () => {
  await show([note('"old"')]);
  await type("Note", "mine");
  await show([
    note('"   "', { revision: "Note-2" }),
    note('" a  b "', { id: "Read", edit: false }),
  ]);
  expect(alerts()[0]).toMatch(/Saved value: ␣␣␣$/);
  expect(place.querySelector('[role="alert"] [role="img"]')?.getAttribute("aria-label")).toBe(
    "Spaces: 3",
  );
  expect(place.querySelector("dd")?.textContent).toBe("␣a  b␣");
});

it("shows nothing of a field that went away, only that something was not saved", async () => {
  for (const change of [
    () => type("Note", "old!"),
    () => type("Note", ""),
    () => press("Clear Note"),
  ]) {
    await show([note('"old"'), amount("1")]);
    await change();
    await type("Amount", "2");
    save.mockResolvedValue({ Note: "denied", Amount: "saved" });
    await press("Save fields");
    await show([amount("2")]);
    expect(notices()).toEqual([LOST]);
    expect(place.textContent).not.toMatch(/Note|old/);
    // It is forgotten, not hidden: with the access back, the field starts from the saved value.
    await show([note('"new"', { revision: "Note-2" }), amount("2")]);
    expect(control("Note").value).toBe("new");
    expect(alerts()).toEqual([LOST]);
    await press("Close");
    expect(place.querySelector('[role="alert"],[role="status"]')).toBeNull();
  }
  await type("Note", "x");
  await show(null);
  expect(place.textContent).toBe(LOST);
});

it("says once that something is left, with each reason beside its field", async () => {
  const wide = { schema: '{"type":"string"}' };
  const plain = (key: string, value: string | null, more: Partial<Field> = {}) =>
    field(key, { type: "string" }, value, more);
  const keys = ["Gone", "Taken", "Refused", "Good"];
  await show([...keys.map((key) => plain(key, null)), amount("1")]);
  for (const key of keys) await type(key, "x");
  await type("Amount", "4");
  const retyped = amount('"one"', { ...wide, revision: "Amount-2" });
  await show([...keys.map((key) => plain(key, null)), retyped]);
  save.mockResolvedValue({
    ...{ Gone: "denied", Taken: "conflict", Refused: "duplicate", Good: "saved" },
  });
  await press("Save fields");
  await show([
    plain("Taken", '"y"', { revision: "Taken-2" }),
    plain("Refused", null),
    plain("Good", '"x"', { revision: "Good-2" }),
    retyped,
  ]);
  const reasons = () => [beside("Taken"), beside("Refused"), beside("Amount")];
  const before = reasons();
  expect(before).toEqual([
    expect.stringMatching(/^This field changed while you were writing.*Saved value: y$/),
    "This value is already reserved by another contact.",
    expect.stringMatching(/^The type of this field changed/),
  ]);
  expect(notices()).toEqual([LEFT, LOST]);
  // Closing one notice leaves the others.
  await press("Close");
  expect(notices()).toEqual([LEFT]);
  expect(reasons()).toEqual(before);
});

it("tells a lost access only for the save in which it happened", async () => {
  await show([note('"old"'), amount("1")]);
  await type("Note", "mine");
  await type("Amount", "2");
  save.mockResolvedValue({ Note: "denied", Amount: "saved" });
  await press("Save fields");
  await show([amount("2", { revision: "Amount-2" })]);
  await type("Amount", "3");
  expect(notices()).toEqual([LOST]);
  save.mockResolvedValue({ Amount: "saved" });
  await press("Save fields");
  await show([amount("3", { revision: "Amount-3" })]);
  expect(notices()).toEqual(["Saved."]);
});

it("gives the reason of this save, not the one of the save before", async () => {
  await show([note(null), amount(null)]);
  await type("Note", "a");
  save.mockResolvedValue({ Note: "duplicate" });
  await press("Save fields");
  expect(beside("Note")).toContain("already reserved");
  await type("Amount", "11");
  save.mockClear();
  await press("Save fields");
  expect(save).not.toHaveBeenCalled();
  expect(notices()).toEqual([LEFT]);
  expect(beside("Note")).toBe("Waits until the other fields are corrected.");
  expect(beside("Amount")).toBe("The maximum is 10.");
});

it("says only Saved when nothing is waiting, not while a field with a new type is", async () => {
  await show([amount("1"), note(null)]);
  await type("Amount", "4");
  const retyped = amount('"1"', { schema: '{"type":"string"}', revision: "Amount-2" });
  await show([retyped, note(null)]);
  await type("Note", "a");
  save.mockResolvedValue({ Note: "saved" });
  await press("Save fields");
  expect(place.querySelector('[role="status"]')).toBeNull();
  expect(notices()).toEqual([LEFT]);
  await press("Use the saved value");
  await type("Note", "b");
  await press("Save fields");
  expect(place.querySelector('[role="status"]')?.textContent).toBe("Saved.");
  expect(alerts()).toEqual([]);
});

it("stops saying Saved when newer data brings a draft back into conflict, also once its access is lost", async () => {
  await show([note('"old"'), amount("1")]);
  await type("Note", "mine");
  // Someone else saved the same text, so nothing of this field is left to save.
  await show([note('"mine"', { revision: "Note-2" }), amount("1")]);
  await type("Amount", "2");
  save.mockResolvedValue({ Amount: "saved" });
  await press("Save fields");
  expect(sent()).toMatchObject([{ field: "Amount" }]);
  const amountSaved = amount("2", { revision: "Amount-2" });
  await show([note('"mine"', { revision: "Note-2" }), amountSaved]);
  expect(notices()).toEqual(["Saved."]);
  await show([note('"other"', { revision: "Note-3" }), amountSaved]);
  expect(control("Note").value).toBe("mine");
  expect(beside("Note")).toContain("Saved value: other");
  expect(notices()).toEqual([]);
  // The draft in conflict goes away with the access: it was not saved either.
  await show([note('"other"', { revision: "Note-3", edit: false }), amountSaved]);
  expect(notices()).toEqual([LOST]);
  await show([amountSaved]);
  expect(notices()).toEqual([LOST]);
});

it("explains a valid field that waits for a wrong one, and a save without a confirmation", async () => {
  await show([note(null), amount(null)]);
  await type("Note", "too long");
  await type("Amount", "2");
  await press("Save fields");
  expect(notices()).toEqual([LEFT]);
  expect(beside("Note")).toBe("The text is too long. Length 8, maximum 5.");
  expect(beside("Amount")).toBe("Waits until the other fields are corrected.");
  await type("Note", "a");
  save.mockRejectedValue(new Error("offline"));
  await press("Save fields");
  expect(notices()).toEqual([LEFT]);
  for (const label of ["Note", "Amount"]) expect(beside(label)).toMatch(/^No confirmation/);
});

it("does not count a field as saved and as lost when the access went away after its save", async () => {
  await show([note('"old"'), amount("1")]);
  await type("Note", "mine");
  let finish = (_: object) => {};
  save.mockReturnValue(new Promise((resolve) => (finish = resolve)));
  await press("Save fields");
  await show([amount("1")]);
  await act(async () => finish({ Note: "saved" }));
  expect(alerts()).toEqual([]);
  expect(place.querySelector('[role="status"]')?.textContent).toBe("Saved.");
});

it("does not bring a draft to another contact", async () => {
  await show([note('"old"')]);
  await type("Note", "mine");
  await show([note('"other"')], "another");
  expect(control("Note").value).toBe("other");
  expect(alerts()).toEqual([]);
});

it("says once that nothing was saved when the contact is gone, and forgets the draft", async () => {
  const gone = () =>
    act(async () =>
      root.render(
        <ContactValuesDraft key="contact">
          <ForgottenValues text="Not saved." />
        </ContactValuesDraft>,
      ),
    );
  await gone();
  expect(place.textContent).toBe("");
  await show([note('"old"')]);
  await type("Note", "mine");
  await gone();
  expect(alerts()).toEqual(["Not saved."]);
  expect(place.textContent).toBe("Not saved.");
  await show([note('"old"')]);
  expect(control("Note").value).toBe("old");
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
