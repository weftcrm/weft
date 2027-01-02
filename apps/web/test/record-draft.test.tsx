// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment happy-dom
// The draft of a record type in the page: the real form, with a server action that only listens.
import { RECORD_DRAFT, readRecordSchema } from "@weft/core/record-schema";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const publish = vi.hoisted(() => vi.fn());
vi.mock("../app/records/actions", () => ({ publishRecordTypeAction: publish }));
vi.mock("next/navigation", () => ({
  unstable_rethrow: () => undefined,
  useRouter: () => ({ push: () => undefined }),
}));

import { fieldTexts } from "../app/records/field-texts";
import { RecordTypeDraft } from "../app/records/type-draft";
import { translator } from "../i18n/translate";
import { command } from "../ui/page-commands";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const t = translator("en");
const limits = {
  types: 32,
  versions: 16,
  links: 32,
  name: 80,
  fields: 32,
  depth: 8,
  schemaBytes: 16384,
  dataBytes: 16384,
  jsonDepth: 24,
  jsonInputFactor: 8,
  numericIntegerDigits: 15,
  numericScale: 15,
};
const published = {
  id: "00000000-0000-4000-8000-000000000001",
  name: "Animali",
  version: "00000000-0000-4000-8000-000000000002",
  schema: JSON.stringify({
    $schema: RECORD_DRAFT,
    type: "object",
    properties: {
      zebra: { type: "string", title: "Zebra" },
      ala: { type: "number", title: "Ala" },
    },
    additionalProperties: false,
  }),
};
let place: HTMLElement;
let root: Root;

beforeEach(() => {
  place = document.body.appendChild(document.createElement("div"));
  root = createRoot(place);
  publish.mockReset().mockResolvedValue({ answer: "saved" });
});
afterEach(async () => {
  await act(() => root.unmount());
  place.remove();
});

const open = (type: typeof published | null = null, names: string[] = []) =>
  act(() =>
    root.render(
      <RecordTypeDraft
        person="marco"
        type={type}
        names={names}
        limits={limits}
        texts={fieldTexts(t)}
        words={{
          label: "Type name",
          name: "Enter a valid type name.",
          name_taken: "taken",
          name_reserved: "reserved",
        }}
        preview={{ owner: true, sales: true }}
        full={null}
        count={t("custom.draft.count", { fields: limits.fields, versions: 16 })}
        sizeText="{count}"
        unavailableText="?"
        shortcut={command("define", "Define", "D")}
      />,
    ),
  );
const all = (selector: string) => [...place.querySelectorAll<HTMLElement>(selector)];
function find<T extends HTMLElement>(selector: string, text = "") {
  const found = all(selector).find((element) => element.textContent?.includes(text));
  if (!found) throw new Error(`Missing ${selector} ${text}`);
  return found as T;
}
const click = (text: string, selector = "button") => act(() => find(selector, text).click());
async function type(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(() => {
    const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")?.set;
    set?.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const typeName = () => find<HTMLInputElement>("input[name=name]");
const fieldName = () => find<HTMLInputElement>(".field-draft__field input:not([type])");
const json = () => place.querySelector<HTMLTextAreaElement>("textarea[name=schema]");
const titles = (raw: string) =>
  Object.values(readRecordSchema(raw, limits).properties).map(({ title }) => title);
const labels = () =>
  all("section > div.field > .field__label").map(({ textContent }) => textContent);
const count = () => find(".field__hint", "available").textContent;
const alerts = () => all(".field-draft__field [role=alert]").map((e) => e.textContent);
async function add(...names: string[]) {
  for (const [index, name] of names.entries()) {
    if (index > 0) await click("Add field");
    await type(fieldName(), name);
  }
}

it("opens the JSON with every written field and without the empty row", async () => {
  await open();
  await add("Uno", "Due", "Tre", "Quattro", "Cinque");
  await click("Add field");
  await click("Edit JSON");
  expect(titles(json()?.value ?? "")).toEqual(["Uno", "Due", "Tre", "Quattro", "Cinque"]);
});

it("opens the JSON of the next version with the additions, never the published one alone", async () => {
  await open(published);
  await add("Coda");
  await click("Add field");
  await click("Edit JSON");
  expect(titles(json()?.value ?? "").sort()).toEqual(["Ala", "Coda", "Zebra"]);
});

it("opens the published JSON while nothing is written", async () => {
  await open(published);
  await click("Edit JSON");
  expect(json()?.value).toBe(published.schema);
});

it("keeps the form and says beside the row what the JSON waits for", async () => {
  const stopped = t("custom.draft.incomplete");
  await open(published);
  await add("Coda");
  await click("Choice", ".field-draft__field label");
  // Another row is in view: the incomplete one comes back with its reason.
  await click("Zebra");
  expect(alerts()).toEqual([]);
  await click("Edit JSON");
  expect(json()).toBeNull();
  expect(fieldName().value).toBe("Coda");
  expect(alerts()).toEqual([t("custom.answer.options"), stopped]);
  expect(document.activeElement).toBe(find(".field-draft__field textarea"));
  await type(find<HTMLTextAreaElement>(".field-draft__field textarea"), "S\nM");
  expect(alerts()).toEqual([]);
  await click("Edit JSON");
  expect(titles(json()?.value ?? "")).toContain("Coda");
});

it("does not move the cursor back after a reset while the type name is being entered", async () => {
  await open(null, ["Visita"]);
  await add("One", "Two");
  // Let the next frame arrive between focusing the name and inserting text.
  const frames: FrameRequestCallback[] = [];
  const clock = vi
    .spyOn(globalThis, "requestAnimationFrame")
    .mockImplementation((fn) => frames.push(fn));
  try {
    await click(t("custom.draft.reset"));
    expect(document.activeElement).toBe(fieldName());
    await type(fieldName(), "Address");
    typeName().focus();
    for (const frame of frames.splice(0)) frame(performance.now());
  } finally {
    clock.mockRestore();
  }
  expect(document.activeElement).toBe(typeName());
  await type(typeName(), "visita");
  expect(typeName().getAttribute("aria-invalid")).toBe("true");
  expect(fieldName().value).toBe("Address");
});

it("does not take a kind without a name for an empty row", async () => {
  await open();
  await click("Number", ".field-draft__field label");
  await click("Edit JSON");
  expect(json()).toBeNull();
  expect(alerts()).toEqual([t("custom.answer.empty"), t("custom.draft.incomplete")]);
  expect(document.activeElement).toBe(fieldName());
});

it("counts the fields of the draft among those that no longer fit", async () => {
  await open();
  expect(count()).toContain("32 available");
  await add("Uno", "Due", "Tre", "Quattro", "Cinque", "Sei");
  expect(count()).toContain("26 available");
  await click("Remove field");
  expect(count()).toContain("27 available");
  await click("Edit JSON");
  const raw = JSON.parse(json()?.value ?? "");
  raw.properties.sette = { type: "string", title: "Sette" };
  await type(json() as HTMLTextAreaElement, JSON.stringify(raw));
  expect(count()).toContain("26 available");
});

it("has no place left when the last field is written", async () => {
  await open(published);
  await add(...Array.from({ length: 30 }, (_, index) => `Campo ${index + 1}`));
  expect(count()).toContain(" 0 available");
  expect(find<HTMLButtonElement>("button", "Add field").disabled).toBe(true);
});

it("shows, previews and sends one and the same name", async () => {
  await open();
  await type(typeName(), "Parco\tSud\u200e");
  expect(find("section strong").textContent).toBe("Parco Sud");
  await act(() => typeName().dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
  expect(typeName().value).toBe("Parco Sud");
  await add("Note\u200f  interne");
  expect(labels()).toEqual(["Note interne"]);
  await act(() => fieldName().dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
  expect(fieldName().value).toBe("Note interne");
  await act(async () => find<HTMLButtonElement>("button[type=submit]").click());
  const form: FormData = publish.mock.calls[0]?.[0];
  expect(form.get("name")).toBe("Parco Sud");
  expect(titles(String(form.get("schema")))).toEqual(["Note interne"]);
});

it("derives one key from a pasted name however it is published", async () => {
  const keys = (raw: unknown) => Object.keys(readRecordSchema(String(raw), limits).properties);
  const sent = () => keys((publish.mock.lastCall as [FormData])[0].get("schema"));
  await open();
  await type(typeName(), "Consegna");
  await add("Og\u200egetto");
  // The cursor is still in the field.
  await act(async () => {
    fieldName().dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }),
    );
  });
  expect(sent()).toEqual(["oggetto"]);
  await type(typeName(), "Consegna");
  await add("Og\u200egetto");
  await act(async () => find<HTMLButtonElement>("button[type=submit]").click());
  expect(publish).toHaveBeenCalledTimes(2);
  expect(sent()).toEqual(["oggetto"]);
  await add("Og\u200egetto");
  await click("Edit JSON");
  expect(keys(json()?.value)).toEqual(["oggetto"]);
});

it("previews the published fields without the empty row of the next draft", async () => {
  await open(published);
  expect(labels()).toEqual(["Zebra", "Ala"]);
  await add("Coda");
  expect(labels()).toEqual(["Zebra", "Ala", "Coda"]);
});
