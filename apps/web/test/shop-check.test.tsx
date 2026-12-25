// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment happy-dom
// "Checked by the shop" on the page of an order, and its actions. Synthetic data only.
import type { DocumentList } from "@weft/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { core, language } = vi.hoisted(() => ({
  core: {
    checkOrder: vi.fn(),
    documentList: vi.fn(),
    previewProductionSheet: vi.fn(),
    withdrawOrderCheck: vi.fn(),
    confirmPluginDocument: vi.fn(),
  },
  language: { now: "it" },
}));
vi.mock("@weft/core", () => core);
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("../i18n/request", () => ({ requestLocale: async () => language.now }));
vi.mock("../lib/company", () => ({ instanceCompanyId: () => "company" }));
vi.mock("../lib/database", () => ({ businessPool: () => "pool", pluginHostPool: () => "jobs" }));
vi.mock("../lib/visitor", () => ({
  refuseRestricted: async () => {},
  requirePerson: async () => "person",
}));

import { documentAction } from "../app/vendite/document-actions";
import { Documents } from "../app/vendite/documents";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

type View = NonNullable<DocumentList["production"]>;
type Check = View["checks"][number];
const side = (part: string, it: string, en: string) => ({
  line: "shelf",
  position: 1,
  part,
  name: { it, en },
});
const view = (change: Partial<View> = {}): View => ({
  order: "r2",
  open: true,
  ended: false,
  waits: false,
  parts: [side("left", "Sinistra", "Left"), side("right", "Destra", "Right")],
  checks: [],
  ...change,
});
const check = (change: Partial<Check> = {}): Check => ({
  id: "c1",
  revision: 2,
  current: true,
  by: "Giulia",
  at: "2026-12-24 09:30",
  notes: [{ line: "shelf", part: "right", text: "Spigolo" }],
  withdrawnBy: null,
  withdrawnAt: null,
  sheet: null,
  ...change,
});
const sheet = (id: string, version: number) => ({ id, version, at: "2026-12-24 10:00" });

let close = () => {};
async function show(production: View | null, order = "r2", originals: string[] = []) {
  const place = document.body.appendChild(document.createElement("div"));
  const root = createRoot(place);
  const list = { fiscal: null, bound: false, active: true, suppliers: null, lines: [], links: [] };
  await act(async () =>
    root.render(
      <Documents
        quote="quote"
        person="person"
        it={language.now === "it"}
        order={order}
        list={{ ...list, originals, production } as unknown as DocumentList}
      />,
    ),
  );
  close = () => {
    act(() => root.unmount());
    place.remove();
  };
  return {
    state: place.querySelector("[data-shop-check]")?.getAttribute("data-shop-check"),
    text: place.textContent ?? "",
    modes: [...place.querySelectorAll<HTMLInputElement>("input[name=mode]")].map((i) => i.value),
    place,
  };
}
const send = (fields: Record<string, string>) => {
  const form = new FormData();
  for (const [key, value] of Object.entries({ quote: "quote", ...fields })) form.set(key, value);
  return documentAction({}, form);
};

beforeEach(() => {
  vi.resetAllMocks();
  language.now = "it";
});
afterEach(() => {
  close();
  close = () => {};
});

it("asks for the check with a note for each side, and warns about the data of the customer", async () => {
  const { state, text, modes, place } = await show(view());
  expect(state).toBe("open");
  expect(modes).toEqual(["preview", "check"]);
  expect(text).toContain("non scrivere nome, codice fiscale o dati di salute del cliente");
  expect([...place.querySelectorAll("textarea")].map((area) => area.name)).toEqual([
    "note0",
    "note1",
  ]);
  expect(text).toMatch(/Nota per la riga 1 · Sinistra.*Nota per la riga 1 · Destra/);
  expect(place.querySelector("input[name=approve]")?.hasAttribute("required")).toBe(true);
});

it("shows who checked and when, and then the preview or the withdrawal", async () => {
  const { state, text, modes } = await show(view({ checks: [check()] }));
  expect(state).toBe("checked");
  expect(text).toContain("Verificato dal negozio · Giulia · 24/12/2026 09:30");
  expect(modes).toEqual(["preview", "production", "uncheck"]);
});

it("keeps the notes for the next version, and lists the versions with the current one", async () => {
  language.now = "en";
  const checks = [
    check({ id: "c2", sheet: sheet("s2", 2) }),
    check({ current: false, revision: 1, sheet: sheet("s1", 1) }),
  ];
  const { state, text, modes, place } = await show(view({ checks }), "r2", [
    "s2",
    "s1",
    "customer",
  ]);
  expect(state).toBe("issued");
  expect(modes, "no withdrawal").toEqual(["preview", "original", "check", "original", "original"]);
  expect(text).toMatch(/Version 2 · revision 2 · 2026-12-24 10:00 · current/);
  expect(text).toMatch(/Version 1 · revision 1 · 2026-12-24 10:00 · no longer current/);
  expect(text.match(/Original /g), "the sheets have their own list").toHaveLength(1);
  expect(place.querySelector<HTMLInputElement>("input[name=after]")?.value).toBe("c2");
  expect(place.querySelectorAll("textarea")[1]?.value).toBe("Spigolo");
});

it("says why there is no check now", async () => {
  const old = { current: false };
  for (const [one, sentence, form] of [
    [view({ checks: [check(old)] }), "è cambiato dopo la verifica", true],
    [view({ checks: [check({ ...old, sheet: sheet("s", 1) })] }), "cambiato dopo il foglio", true],
    [
      view({ checks: [check({ ...old, withdrawnBy: "Paolo", withdrawnAt: "2026-12-25 08:00" })] }),
      "Verifica ritirata da Paolo · 25/12/2026 08:00",
      true,
    ],
    [view({ waits: true }), "Completa prima le parti aperte", false],
    [view({ open: false, ended: true }), "annullato o non ha più righe", false],
    [view({ open: false }), "il plugin dei documenti è spento", false],
  ] as const) {
    const { text, modes } = await show(one);
    expect(text).toContain(sentence);
    expect(modes.includes("check"), sentence).toBe(form);
    close();
  }
  // An older revision on the page: no form, only what is known.
  expect((await show(view(), "r1")).modes).not.toContain("check");
  close();
  expect((await show(null)).state, "a person who only reads").toBeUndefined();
});

it("sends the check with the notes that have words, on one line each", async () => {
  core.documentList.mockResolvedValue({ production: view() });
  const fields = { mode: "check", order: "r2", after: "", note0: "  ", note1: " Spigolo\n tondo " };
  expect((await send(fields)).message, "without the box").toMatch(/^(?!.*registrata\.)/);
  expect(core.checkOrder).not.toHaveBeenCalled();
  expect(await send({ ...fields, approve: "on" })).toEqual({
    message: "Verifica del negozio registrata.",
  });
  expect(core.checkOrder).toHaveBeenCalledWith(expect.anything(), "quote", {
    order: "r2",
    after: null,
    notes: [{ line: "shelf", part: "right", text: "Spigolo tondo" }],
  });
});

it("previews the sheet, waits for the confirmation, and explains each refusal", async () => {
  core.previewProductionSheet.mockResolvedValue({ id: "p", pdf: "x" });
  const production = { mode: "production", order: "r2", id: "c1" };
  expect(await send(production)).toEqual({ id: "p", pdf: "x", pendingIssue: true });
  expect(core.previewProductionSheet).toHaveBeenCalledWith(
    expect.anything(),
    "jobs",
    "quote",
    "it",
    { orderId: "r2", check: "c1" },
  );
  expect(await send({ mode: "uncheck", id: "c1" })).toEqual({ message: "Verifica ritirata." });
  expect(core.withdrawOrderCheck).toHaveBeenCalledWith(expect.anything(), "quote", "c1");

  core.documentList.mockResolvedValue({ production: view() });
  for (const [mode, error, words] of [
    ["production", Error("the check changed"), "Ricarica la pagina"],
    ["production", Object.assign(Error("x"), { code: "P3941" }), "Completa prima le parti aperte"],
    ["check", Error("invalid note"), "La verifica non è registrata"],
    ["check", Error("unprintable note"), "La verifica non è registrata"],
    ["confirm", Object.assign(Error("x"), { code: "23505" }), "Ricarica la pagina"],
  ] as const) {
    core.previewProductionSheet.mockRejectedValue(error);
    core.checkOrder.mockRejectedValue(error);
    core.confirmPluginDocument.mockRejectedValue(error);
    expect((await send({ mode, approve: "on", id: "c1" })).message, error.message).toContain(words);
  }
});
