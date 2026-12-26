// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment happy-dom
// The payment forms after a refusal, with the real component and the real actions.
import { setImmediate } from "node:timers";
import type { PaymentView } from "@weft/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const core = vi.hoisted(() => ({ imported: vi.fn(), native: vi.fn() }));
vi.mock("@weft/core", async (original) => ({
  ...(await original<typeof import("@weft/core")>()),
  postHistoricPayment: core.imported,
  postPayment: core.native,
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
// A redirect would put the answer in the address, and lose what was typed.
const redirect = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ redirect }));
vi.mock("../lib/visitor", () => ({
  refuseRestricted: async () => undefined,
  requirePerson: async () => ({ kind: "user", id: "person" }),
}));
vi.mock("../lib/database", () => ({ businessPool: () => ({}) }));
vi.mock("../lib/company", () => ({ instanceCompanyId: () => "fixture" }));

import { Payments } from "../app/vendite/quotes/payments";
import { translator } from "../i18n/translate";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
// Browsers have this property, and React sets it so that a reset of the form keeps the choice.
Object.defineProperty(HTMLOptionElement.prototype, "defaultSelected", {
  set(this: HTMLOptionElement, chosen: boolean) {
    this.toggleAttribute("selected", chosen);
  },
});
const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const event = {
  id: id(3),
  kind: "receipt",
  revision: id(2),
  number: "ORD-1",
  revisionNumber: 1,
  author: null,
  amount: "30000",
  count: null,
  firstDue: null,
  account: null,
  date: "2026-01-02T10:00:00Z",
  means: "cash",
  paidOn: "2026-01-02",
  movement: null,
  reason: null,
} as const;
const view = {
  lineage: id(2),
  latest: id(2),
  number: "ORD-1",
  total: "100000",
  net: "30000",
  currency: "EUR",
  editable: true,
  historical: true,
  owner: false,
  today: "2026-03-04",
  contact: id(4),
  shared: null,
  source: null,
  accounts: [],
  events: [event],
} as unknown as PaymentView;
let root: Root;
let place: HTMLElement;

const settle = (go: () => void) =>
  act(async () => {
    go();
    for (let turn = 0; turn < 5; turn++) await new Promise((next) => setImmediate(next));
  });
const show = (more: Partial<PaymentView> = {}) =>
  settle(() =>
    root.render(
      <Payments
        view={{ ...view, ...more }}
        item={id(2)}
        t={translator("en")}
        locale="en"
        writable
      />,
    ),
  );
const form = (name: string) =>
  place.querySelector(`input[name=form][value=${name}]`)?.closest("form") as HTMLFormElement;
const values = (name: string) => Object.fromEntries(new FormData(form(name)));
const send = (name: string, typed: Record<string, string>) =>
  settle(() => {
    for (const [field, value] of Object.entries(typed))
      (form(name).elements.namedItem(field) as HTMLInputElement).value = value;
    (form(name).elements.namedItem("confirmed") as HTMLInputElement).checked = true;
    form(name).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
const typed = { amount: "700,01", paidOn: "2026-02-03", means: "cheque" };

beforeEach(async () => {
  core.imported.mockReset().mockRejectedValue(new Error("payment exceeds balance"));
  core.native.mockReset().mockRejectedValue(new Error("payment exceeds balance"));
  redirect.mockReset();
  place = document.body.appendChild(document.createElement("div"));
  root = createRoot(place);
});
afterEach(async () => {
  await act(async () => root.unmount());
  place.remove();
  expect(redirect).not.toHaveBeenCalled();
});

/** The notice stands in the form that was sent, alone, and has the focus. */
function refused(name: string) {
  const notices = [...place.querySelectorAll("[role=alert],[role=status]")];
  expect(notices.map((notice) => notice.closest("form"))).toEqual([form(name)]);
  expect(notices[0]?.textContent).toMatch(/^Nothing was recorded\./);
  expect(document.activeElement).toBe(notices[0]);
}

it("keeps a refused payment of an imported order in its form", async () => {
  await show();
  await send("receipt", typed);
  expect(core.imported.mock.lastCall?.[5]).toMatchObject({ amount: "70001", means: "cheque" });
  refused("receipt");
  expect(values("receipt")).toMatchObject(typed);
  expect(values("receipt")).not.toHaveProperty("confirmed");
  expect(place.querySelector("details")?.open).toBe(false);
  // An amount that is not a number never reaches the core, and stays as well.
  await send("receipt", { amount: "about 7" });
  expect(core.imported).toHaveBeenCalledTimes(1);
  refused("receipt");
  expect(values("receipt")).toMatchObject({ ...typed, amount: "about 7" });
});

it("keeps a refused reversal, with its payment and reason, in the open part", async () => {
  await show();
  const undo = { ...typed, movement: event.id, reason: "refund" };
  await send("reversal", undo);
  refused("reversal");
  expect(place.querySelector("details")?.open).toBe(true);
  expect(values("reversal")).toMatchObject(undo);
  expect(values("receipt")).toMatchObject({ amount: "", means: "", paidOn: "2026-03-04" });
  // Once it is saved the notice changes and the forms are empty again.
  core.imported.mockResolvedValue("saved");
  await send("reversal", {});
  expect(place.querySelector("[role=alert]")).toBeNull();
  expect(place.querySelector("[role=status]")?.textContent).toBe("Change saved.");
  expect(values("reversal")).toMatchObject({ amount: "", movement: "", reason: "" });
});

it("keeps a refused payment of a quote of Weft in its form", async () => {
  await show({
    historical: false,
    accounts: [{ id: id(5), details: "Sample Bank 123", active: true }],
  });
  const native = { ...typed, operation: "reversal", account: id(5) };
  await send("movement", native);
  expect(core.native.mock.lastCall?.[5]).toMatchObject({ kind: "reversal", amount: "70001" });
  refused("movement");
  expect(values("movement")).toMatchObject(native);
  expect(values("movement")).not.toHaveProperty("confirmed");
});

it("asks for the date of the first instalment, or that there is none yet, and keeps both", async () => {
  await show({ historical: false });
  const date = () => form("plan").elements.namedItem("firstDue") as HTMLInputElement;
  expect(date().required).toBe(true);
  // An empty date is no answer: the core never sees it.
  await send("plan", { count: "3" });
  expect(core.native).not.toHaveBeenCalled();
  expect(document.activeElement?.closest("form")).toBe(form("plan"));
  await send("plan", { firstDue: "2026-05-31" });
  expect(core.native.mock.lastCall?.[5]).toMatchObject({ count: 3, firstDue: "2026-05-31" });
  expect(values("plan")).toMatchObject({ count: "3", firstDue: "2026-05-31" });
  await settle(() => (form("plan").elements.namedItem("undated") as HTMLInputElement).click());
  expect(date().disabled).toBe(true);
  await send("plan", {});
  expect(core.native.mock.lastCall?.[5]).toMatchObject({ count: 3, firstDue: null });
  expect(values("plan")).toMatchObject({ count: "3", undated: "on" });
});

it("sends the same request again, unless it is already recorded with other values", async () => {
  await show();
  const first = values("receipt").request;
  core.imported.mockRejectedValue(new Error("Connection terminated"));
  await send("receipt", typed);
  await show();
  expect(values("receipt").request).toBe(first);
  core.imported.mockRejectedValue(new Error("payment conflict"));
  await send("receipt", typed);
  expect(values("receipt").request).not.toBe(first);
});

it("still says that nothing was recorded when a colleague paid the rest meanwhile", async () => {
  await show();
  await send("receipt", typed);
  await show({ net: "100000", events: [{ ...event, amount: "100000" }] });
  expect(form("receipt")).toBeUndefined();
  expect(place.querySelector("[role=alert]")?.textContent).toMatch(/^Nothing was recorded\./);
  expect(document.activeElement).toBe(place.querySelector("[role=alert]"));
});

it("names an order without a number by its label, also among those that share a balance", async () => {
  const name = "Archive 12 (label given at import)";
  await show({
    number: null,
    label: "Archive 12",
    shared: ["ORD-1"],
    sharedLabels: ["Archive 12"],
    events: [{ ...event, number: null, label: "Archive 12" }],
  });
  expect(place.querySelector("h2")?.textContent).toContain(name);
  expect(place.querySelector("ol small")?.textContent).toContain(name);
  expect(place.querySelector("[data-shared-total]")?.textContent).toContain(`ORD-1, ${name}`);
});
