// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment happy-dom
// The three steps of the import of prices, with the real component and held answers.
import { setImmediate } from "node:timers";
import type { PriceImportAnswer } from "@weft/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const refresh = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

import { PriceImportForm } from "../app/vendite/price-lists/import-form";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const examined: PriceImportAnswer = {
  status: "examined",
  digest: "d".repeat(64),
  rows: 7,
  findings: {
    new: [
      { field: "list", rows: [] },
      { field: "price", rows: [1, 2, 3, 7] },
      { field: "product", rows: [2] },
    ],
    equal: [{ field: "price", rows: [4, 5] }],
    refused: [],
  },
};
let root: Root;
let place: HTMLElement;
let sent: { body: FormData; answer: (response: Response) => void; fail: () => void }[];

const settle = (go: () => void) =>
  act(async () => {
    go();
    for (let turn = 0; turn < 5; turn++) await new Promise((next) => setImmediate(next));
  });
const show = (locale: "en" | "it" = "en", regime?: "regime_unverified" | "regime_missing") =>
  settle(() =>
    root.render(
      <PriceImportForm
        locale={locale}
        limits={{ kilobytes: 64, rows: 100 }}
        {...(regime && { regime })}
      />,
    ),
  );
const button = (name: string) =>
  [...place.querySelectorAll("button")].find((one) => one.textContent === name);
const press = (name: string) => settle(() => button(name)?.click());
const choose = (file: File) =>
  settle(() => {
    const input = place.querySelector("input[type=file]") as HTMLInputElement;
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
const exam = () =>
  settle(() =>
    place
      .querySelector("form")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
  );
const reply = (value: PriceImportAnswer, status = 200) =>
  settle(() => sent.at(-1)?.answer(Response.json(value, { status })));
const alert = () => place.querySelector("[role=alert]")?.textContent;
const status = () => place.querySelector("[role=status]")?.textContent;
const lines = () => [...place.querySelectorAll("li")].map((one) => one.textContent);
const CONFIRM = "Import the prices";

beforeEach(async () => {
  refresh.mockReset();
  sent = [];
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    expect(url).toBe("/vendite/price-lists/import");
    return new Promise<Response>((answer, reject) => {
      sent.push({ body: init.body as FormData, answer, fail: () => reject(new Error("network")) });
    });
  });
  place = document.body.appendChild(document.createElement("div"));
  root = createRoot(place);
  await show();
  await choose(new File(['{"rows":[{"cents":918273}]}'], "secret-name.json"));
});
afterEach(async () => {
  await act(async () => root.unmount());
  place.remove();
  vi.unstubAllGlobals();
});

it("examines, explains with the focus on the explanation, and imports with the same digest", async () => {
  await exam();
  expect(status()).toBe("Weft is checking the file.");
  // A second press while Weft works sends nothing.
  await exam();
  expect(sent).toHaveLength(1);
  expect(sent[0]?.body.has("digest")).toBe(false);
  await reply(examined);
  expect(document.activeElement?.textContent).toBe("2. Explanation");
  expect(lines()).toEqual([
    "Price list",
    "Amount, rows 1–3, 7",
    "Product, row 2",
    "Amount, rows 4–5",
  ]);
  expect(place.innerHTML).not.toMatch(/918273|secret-name/);
  await press(CONFIRM);
  expect(sent[1]?.body.get("digest")).toBe("d".repeat(64));
  await reply({ status: "imported", rows: 7 });
  expect(status()).toBe("Prices imported. Prices in the file: 7.");
  expect(document.activeElement?.textContent).toBe("Import prices");
  expect(alert()).toBeUndefined();
  expect(button(CONFIRM)).toBeUndefined();
  expect(refresh).toHaveBeenCalledOnce();
});

it("explains a refused file and offers no confirmation", async () => {
  await show("it");
  await exam();
  await reply({
    status: "refused",
    rows: 3,
    findings: { new: [], equal: [], refused: [{ field: "price", code: "amount", rows: [2, 3] }] },
  });
  expect(lines()).toEqual(["Importo, righe 2–3: in Vendite c’è un altro importo."]);
  expect(place.textContent).toContain("Il file è stato rifiutato per intero.");
  expect(place.textContent).not.toContain("3. Conferma");
});

it("keeps the explanation after a lost answer, and says that a second confirmation is safe", async () => {
  await exam();
  await reply(examined);
  await press(CONFIRM);
  // Weft may be saving, so the exam cannot be cancelled now.
  await press("Cancel");
  await settle(() => sent.at(-1)?.fail());
  expect(alert()).toContain("Confirm again");
  await press(CONFIRM);
  // The server failed after it may have saved: the same.
  await reply({ status: "unavailable" }, 500);
  expect(alert()).toContain("Confirm again");
  await press(CONFIRM);
  await reply({ ...examined, status: "already_imported" });
  expect(place.textContent).toContain("These prices were already imported. Nothing changed.");
  expect(button(CONFIRM)).toBeUndefined();
  expect(refresh).toHaveBeenCalledOnce();
});

it("keeps the explanation while the server is busy, and says the line of an inexact number", async () => {
  await exam();
  await reply(examined);
  await press(CONFIRM);
  await reply({ status: "busy" });
  expect(alert()).toBe("The server is busy. Nothing was saved. Try again in a moment.");
  await press(CONFIRM);
  expect(sent.at(-1)?.body.get("digest")).toBe("d".repeat(64));
  await reply({ status: "imported", rows: 7 });
  expect(status()).toContain("Prices imported.");
  await show("it");
  await exam();
  await reply({ status: "number_inexact", line: 12 });
  expect(alert()).toContain("Il numero alla riga 12 ha più cifre");
});

it("asks for a new exam when the file changed, and forgets an exam that was cancelled", async () => {
  await exam();
  await reply(examined);
  await press(CONFIRM);
  await reply({ status: "exam_again" });
  expect(alert()).toContain("Examine the file again.");
  expect(button(CONFIRM)).toBeUndefined();

  const gone = new File(["{}"], "prices.json");
  gone.arrayBuffer = () => Promise.reject(new Error("changed on the disk"));
  await choose(gone);
  await exam();
  await reply(examined);
  await press(CONFIRM);
  await settle(() => sent.at(-1)?.fail());
  expect(alert()).toContain("Examine the file again.");
  expect(button(CONFIRM)).toBeUndefined();

  await exam();
  await reply(examined);
  await press("Cancel");
  expect(document.activeElement?.textContent).toBe("Import prices");
  expect(button(CONFIRM)).toBeUndefined();
  await exam();
  await reply(examined);
  await choose(new File(["{}"], "other.json"));
  expect(button(CONFIRM)).toBeUndefined();
});

it("takes no file before the tax regime is verified, and leads to the page of the check", async () => {
  const link = () => {
    const one = place.querySelector("a");
    return [one?.getAttribute("href"), one?.textContent];
  };
  await show("it", "regime_unverified");
  expect(alert()).toContain("Il regime è scelto ma non ancora verificato.");
  expect(link()).toEqual(["/vendite/tax", "Registra la verifica del commercialista"]);
  expect(place.querySelector("input")).toBeNull();
  await show("en", "regime_missing");
  expect(alert()).toContain("Choose the tax regime first.");
  expect(link()).toEqual(["/vendite/tax", "Go to the tax regimes"]);

  // The regime changed after the page opened: the answer says it, and the link is there too.
  await show();
  await choose(new File(["{}"], "prices.json"));
  await exam();
  await reply({ status: "regime_unverified" });
  expect(alert()).toContain("chosen but not verified yet");
  expect(link()[0]).toBe("/vendite/tax");
  await exam();
  await settle(() => sent.at(-1)?.answer(new Response(null, { status: 403 })));
  expect(alert()).toContain("You may not add products");
  await exam();
  await reply({ status: "too_many_rows" });
  expect(alert()).toContain("more than 100 prices");
});
