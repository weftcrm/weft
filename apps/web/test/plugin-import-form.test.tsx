// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment happy-dom
// The three steps of the import of a settings file, with the real component and held answers.
import { setImmediate } from "node:timers";
import type { ImportAnswer } from "@weft/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const refresh = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

import { PluginImportForm } from "../app/settings/plugin-import-form";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const kind = {
  id: "rates",
  title: { en: "Workshop rates", it: "Tariffe di laboratorio" },
  maxBytes: 4096,
  fields: { oak: { en: "Oak", it: "Rovere" }, ash: { en: "Ash", it: "Frassino" } },
  refusals: { not_a_rate: { en: "Write a number.", it: "Scrivi un numero." } },
};
const examined: ImportAnswer = {
  status: "examined",
  version: 2,
  digest: "d".repeat(64),
  findings: { new: [{ field: "oak", line: 3 }], changed: [{ field: "ash" }], refused: [] },
};
let root: Root;
let place: HTMLElement;
let sent: { body: FormData; answer: (response: Response) => void; fail: () => void }[];

const settle = (go: () => void) =>
  act(async () => {
    go();
    for (let turn = 0; turn < 5; turn++) await new Promise((next) => setImmediate(next));
  });
const show = (locale: "en" | "it" = "en", kinds = [kind]) =>
  settle(() =>
    root.render(
      <PluginImportForm
        locale={locale}
        pluginId="com.example.workshop"
        kinds={kinds}
        past={[{ kind: "rates", version: 1, person: null, importedAt: "1 May 2026" }]}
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
const reply = (value: ImportAnswer, status = 200) =>
  settle(() => sent.at(-1)?.answer(Response.json(value, { status })));
const alert = () => place.querySelector("[role=alert]")?.textContent;
const status = () => place.querySelector("[role=status]")?.textContent;

beforeEach(async () => {
  refresh.mockReset();
  sent = [];
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    expect(url).toBe("/settings/plugins/import");
    return new Promise<Response>((answer, reject) => {
      sent.push({ body: init.body as FormData, answer, fail: () => reject(new Error("network")) });
    });
  });
  place = document.body.appendChild(document.createElement("div"));
  root = createRoot(place);
  await show();
  await choose(new File(['{"version":2,"oak":918273.5}'], "secret-name.json"));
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
  expect([...place.querySelectorAll("li")].map((one) => one.textContent)).toEqual([
    "Oak, line 3",
    "Ash",
    "Workshop rates, version 1: a person who is no longer here, 1 May 2026",
  ]);
  expect(place.innerHTML).not.toMatch(/918273|secret-name/);
  await press("Import version 2");
  expect(sent[1]?.body.get("digest")).toBe("d".repeat(64));
  expect(sent[1]?.body.get("file")).toMatchObject({ size: 28 });
  await reply({ status: "imported", version: 2 });
  expect(status()).toBe("Version 2 imported.");
  expect(document.activeElement?.textContent).toBe("Import a file");
  expect(alert()).toBeUndefined();
  expect(button("Import version 2")).toBeUndefined();
  expect(refresh).toHaveBeenCalledOnce();
});

it("says whether an import replaces or keeps the version before", async () => {
  await exam();
  await reply(examined);
  expect(place.textContent).toContain("It takes the place of the version imported before.");
  await show("en", [Object.assign({ versions: { digits: 7 } }, kind)]);
  expect(place.textContent).toContain("The versions imported before stay as they are.");
  expect(place.textContent).not.toContain("takes the place");
  await exam();
  await reply({ status: "version_too_high" });
  expect(alert()).toContain("no place for a version this high");
});

it("names the line of a number that Weft cannot keep", async () => {
  await exam();
  await reply({ status: "number_inexact", line: 3 });
  expect(alert()).toContain("The number on line 3 has more digits");
  expect(button("Import version 2")).toBeUndefined();
});

it("explains a refused file and offers no confirmation", async () => {
  await show("it");
  await exam();
  await reply({
    status: "refused",
    version: 2,
    findings: { new: [], changed: [], refused: [{ code: "not_a_rate", field: "oak", line: 3 }] },
  });
  expect(place.textContent).toContain("Rovere, riga 3: Scrivi un numero.");
  expect(place.textContent).toContain("Il file è stato rifiutato per intero.");
  expect(place.textContent).not.toContain("3. Conferma");
});

it("keeps the explanation after a lost answer, and says that a second confirmation is safe", async () => {
  await exam();
  await reply(examined);
  await press("Import version 2");
  // Weft may be saving, so the exam cannot be cancelled now.
  await press("Cancel");
  await settle(() => sent.at(-1)?.fail());
  expect(alert()).toContain("Confirm again");
  await press("Import version 2");
  // The server failed after it may have saved: the same.
  await reply({ status: "unavailable" }, 500);
  expect(alert()).toContain("Confirm again");
  await press("Import version 2");
  await reply({ status: "already_imported", version: 2 });
  expect(status()).toBe("Version 2 was already imported. Nothing changed.");
});

it("asks for a new exam when the file changed, and forgets an exam that was cancelled", async () => {
  await exam();
  await reply(examined);
  await press("Import version 2");
  await reply({ status: "exam_again" });
  expect(alert()).toContain("Examine the file again.");
  expect(button("Import version 2")).toBeUndefined();

  const gone = new File(["{}"], "rates.json");
  gone.arrayBuffer = () => Promise.reject(new Error("changed on the disk"));
  await choose(gone);
  await exam();
  await reply(examined);
  await press("Import version 2");
  await settle(() => sent.at(-1)?.fail());
  expect(alert()).toContain("Examine the file again.");
  expect(button("Import version 2")).toBeUndefined();

  await exam();
  await reply(examined);
  await press("Cancel");
  expect(document.activeElement?.textContent).toBe("Import a file");
  expect(button("Import version 2")).toBeUndefined();
  await exam();
  await reply(examined);
  await choose(new File(["{}"], "other.json"));
  expect(button("Import version 2")).toBeUndefined();
});

it("drops the exam of a kind when the person chooses another", async () => {
  await show("en", [kind, { ...kind, id: "hours", title: { en: "Hours", it: "Ore" } }]);
  await exam();
  await reply(examined);
  await settle(() => {
    const select = place.querySelector("select") as HTMLSelectElement;
    select.value = "hours";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(button("Import version 2")).toBeUndefined();
  await exam();
  expect(sent.at(-1)?.body.get("kind")).toBe("hours");
  await settle(() => sent.at(-1)?.answer(new Response(null, { status: 403 })));
  expect(alert()).toContain("two-step verification");
});
