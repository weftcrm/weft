// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { PaperReview } from "../app/vendite/quotes/[id]/print-choices";
import { translator } from "../i18n/translate";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

async function review(locale: "it" | "en") {
  const place = document.body.appendChild(document.createElement("div"));
  const root = createRoot(place);
  onTestFinished(async () => {
    await act(async () => root.unmount());
    place.remove();
    vi.unstubAllGlobals();
  });
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ reset: true }));
  vi.stubGlobal("fetch", fetch);
  await act(async () =>
    root.render(
      <PaperReview
        enabled
        locale={locale}
        quote="quote"
        revision="1"
        choices={[{ id: "print", label: "PDF" }]}
      >
        <input type="radio" name="print" value="print" />
      </PaperReview>,
    ),
  );
  await act(async () => place.querySelector<HTMLInputElement>("input[type=radio]")?.click());
  const file = place.querySelector<HTMLInputElement>("#signed-sheet");
  if (!file || file.disabled) throw new Error("Missing file input for the selected print");
  const data = new DataTransfer();
  data.items.add(new File(["scan"], "signed.pdf", { type: "application/pdf" }));
  file.files = data.files;
  return {
    place,
    fetch,
    upload: () =>
      act(async () => {
        file.dispatchEvent(new Event("change", { bubbles: true }));
      }),
  };
}

it.each(["it", "en"] as const)(
  "asks for a new signed print only when required (%s)",
  async (locale) => {
    const { place, fetch, upload } = await review(locale);
    const t = translator(locale);
    fetch.mockResolvedValueOnce(Response.json({ code: "reprint_required" }));
    await upload();
    const alert = () => place.querySelector('[role="alert"]');
    expect(alert()?.textContent).toBe(t("quotes.notice.reprint_required"));
    expect(document.activeElement).toBe(alert());
    expect(alert()?.textContent).toMatch(
      locale === "it" ? /nuova stampa valida.*fai firmare/ : /new, valid print.*sign the new copy/,
    );
    fetch.mockResolvedValueOnce(Response.json({ code: "unavailable" }));
    await upload();
    expect(alert()?.textContent).toBe(t("quotes.review.error"));
  },
);

it("discards the final confirmation if the print is no longer valid on return", async () => {
  const { place, fetch, upload } = await review("en");
  const decode = vi.spyOn(HTMLImageElement.prototype, "decode").mockResolvedValue(undefined);
  onTestFinished(() => {
    decode.mockRestore();
  });
  const click = (name: string) =>
    act(async () => {
      const button = Array.from(place.querySelectorAll("button")).find(
        (button) => button.textContent === name,
      );
      if (!button || button.disabled) throw new Error(`Cannot click ${name}`);
      button.click();
    });
  async function compare() {
    const pair = { pages: 1, scan: "hash", size: 4 };
    fetch.mockResolvedValueOnce(Response.json({ ...pair, turn: "first", confirmed: 0 }));
    await upload();
    fetch.mockResolvedValueOnce(Response.json({ ...pair, turn: "summary", confirmed: 1 }));
    await click("Confirm and review");
  }
  await compare();
  const checkbox = () => place.querySelector<HTMLInputElement>("input[type=checkbox]");
  await act(async () => checkbox()?.click());
  expect(checkbox()?.checked).toBe(true);
  fetch.mockResolvedValueOnce(Response.json({ code: "reprint_required" }));
  await click("Return to comparison");
  expect(place.querySelector('[role="alert"]')?.textContent).toBe(
    translator("en")("quotes.notice.reprint_required"),
  );
  expect(checkbox()).toBeNull();
  expect(place.textContent).not.toContain("Mark as accepted");
  await compare();
  expect(checkbox()?.checked).toBe(false);
});
