// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment happy-dom
// The key of a website in Settings and the request of a visitor on the contact, with the real
// components.
import type { SiteKeyChange, SiteKeyView, SiteRequestDetails } from "@weft/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SiteRequestBody } from "../app/contacts/[id]/site-request";
import { type SiteKeyAnswer, SiteKeyForm } from "../app/settings/site-key-form";
import type { Locale } from "../i18n/locale";
import { translator } from "../i18n/translate";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const action = vi.fn(
  async (
    _site: string,
    _seen: string | null,
    _change: SiteKeyChange,
  ): Promise<SiteKeyAnswer> => ({}),
);
const KEY: NonNullable<SiteKeyView["key"]> = {
  id: "seen",
  active: true,
  madeAt: "2031-03-01T10:00:00Z",
  usedAt: null,
  agent: null,
  oldUntil: null,
  refused: 0,
};
let root: Root;
let place: HTMLElement;
const show = (key: Partial<typeof KEY> | null) =>
  act(async () =>
    root.render(
      <SiteKeyForm
        locale="en"
        view={{
          id: "site",
          zone: "Europe/Rome",
          key: key && { ...KEY, ...key },
          today: 0,
          waiting: null,
          people: [{ id: "anna", name: "Anna" }],
        }}
        action={action}
      />,
    ),
  );
const press = (label: string) =>
  act(async () => {
    const found = [...place.querySelectorAll("button")].find((one) => one.textContent === label);
    if (!found) throw new Error(`no button "${label}"`);
    found.click();
  });
const pick = (name: string, value: string) =>
  act(async () => {
    const select = place.querySelector<HTMLSelectElement>(`select[name=${name}]`);
    if (select) select.value = value;
  });

beforeEach(() => {
  action.mockReset().mockResolvedValue({});
  place = document.body.appendChild(document.createElement("div"));
  root = createRoot(place);
});
afterEach(async () => {
  await act(async () => root.unmount());
  place.remove();
});

it("shows a new key once and says to copy it", async () => {
  action.mockResolvedValue({ key: "weft_site_example" });
  await show(null);
  expect(place.querySelectorAll("button")).toHaveLength(1);
  await press("Create the key");
  expect(action).toHaveBeenCalledWith("site", null, { op: "new", grace: 0 });
  const input = place.querySelector<HTMLInputElement>("input[readonly]");
  expect(input?.value).toBe("weft_site_example");
  expect(place.querySelector("[role=status]")?.textContent).toContain("nobody can read it again");
});

it("stops the old key at once unless the owner chooses otherwise", async () => {
  await show({});
  await press("Replace the key");
  expect(action).toHaveBeenLastCalledWith("site", "seen", { op: "new", grace: 0 });
  await pick("grace", "24");
  await press("Replace the key");
  expect(action).toHaveBeenLastCalledWith("site", "seen", { op: "new", grace: 24 });
});

it("switches the key and chooses who follows the contacts", async () => {
  await show({});
  await press("Switch the key off");
  expect(action).toHaveBeenLastCalledWith("site", "seen", { op: "off" });
  await pick("agent", "anna");
  await press("Save");
  expect(action).toHaveBeenLastCalledWith("site", "seen", { op: "agent", agent: "anna" });
  await show({ active: false, agent: "anna" });
  expect(place.querySelector("select[name=grace]")).toBeNull();
  await press("Switch the key on");
  expect(action).toHaveBeenLastCalledWith("site", "seen", { op: "on" });
  await pick("agent", "");
  await press("Save");
  expect(action).toHaveBeenLastCalledWith("site", "seen", { op: "agent", agent: null });
});

it("says why nothing changed", async () => {
  action.mockResolvedValue({ error: "changed" });
  await show({});
  await press("Switch the key off");
  expect(place.textContent).toContain("Nothing changed. Reload the page.");
  expect(place.textContent).not.toContain("The change was saved.");
});

const request = (locale: Locale, details: Partial<SiteRequestDetails>) =>
  renderToStaticMarkup(
    <SiteRequestBody
      t={translator(locale)}
      details={{ name: "Lia", ...details }}
      when={(time) => `[${time}]`}
    />,
  );

it("shows what the visitor wrote as plain text", () => {
  const html = request("en", {
    message: "<img src=x onerror=alert(1)>",
    answers: [
      { label: "City", text: "<b>Milan</b>" },
      { label: "City", text: "Turin" },
    ],
  });
  expect(html).toContain("&lt;img src=x");
  expect(html).toContain("&lt;b&gt;Milan");
  expect(html).toContain("Turin");
  expect(html).not.toMatch(/<(img|b|a)\b/);
});

it("keeps each text of the visitor apart from the words around it", () => {
  const words = ["\u05d0 message", "\u05d0 label", "\u05d0 text", "\u05d0 name", "\u05d0 consent"];
  const [message = "", label = "", text = "", name = "", consent = ""] = words;
  const html = request("en", {
    name,
    message,
    answers: [{ label, text }],
    marketing: { text: consent, version: "\u05d0 3", at: "2031" },
    click: { utm_term: "\u05d0 term" },
  });
  for (const word of [...words, "\u05d0 3", "\u05d0 term"])
    expect(html, word).toContain(`<bdi>${word}</bdi>`);
});

it("says that a consent of the website is not yet a permission to write", () => {
  const marketing = { text: "Offers", version: "3", at: "2031" };
  expect(request("en", { marketing })).toContain(
    "Marketing consent given on the website on [2031]. It is not yet a permission to write from Weft.",
  );
  expect(request("it", { marketing })).toMatch(/\[2031\].*non è ancora un permesso/i);
  expect(request("en", {})).not.toContain("consent");
});
