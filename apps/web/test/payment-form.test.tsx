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

import { historicPaymentAction, paymentAction } from "../app/vendite/quotes/actions";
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
  linkedReversals: true,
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
const show = (more: Partial<PaymentView> = {}, base = view) =>
  settle(() =>
    root.render(
      <Payments
        view={{ ...base, ...more }}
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

const click = (selector: string) =>
  settle(() => (form("reversal").querySelector(selector) as HTMLElement).click());
const review = () => click("button[type=button]");

it("keeps a refused reversal, with its payment and reason, in the open part", async () => {
  await show();
  await click("[name=movement]");
  await click("[value=part]");
  const undo = { ...typed, amount: "70,01", movement: event.id, reason: "refund" };
  await settle(() => {
    const formElement = form("reversal");
    const amount = formElement.querySelector("[name=amount]") as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
      amount,
      undo.amount,
    );
    amount.dispatchEvent(new Event("input", { bubbles: true }));
    for (const [field, value] of Object.entries({
      reason: undo.reason,
      paidOn: undo.paidOn,
      means: undo.means,
    }))
      (formElement.elements.namedItem(field) as HTMLInputElement).value = value;
  });
  await review();
  await send("reversal", {});
  expect(core.imported.mock.lastCall?.[5]).toMatchObject({
    kind: "reversal",
    amount: "7001",
    movement: event.id,
    reason: "refund",
    seen: { net: "30000", left: "30000" },
  });
  refused("reversal");
  expect(place.querySelector("details")?.open).toBe(true);
  expect(values("reversal")).toMatchObject(undo);
  expect(values("reversal")).not.toHaveProperty("confirmed");
  expect(values("receipt")).toMatchObject({ amount: "", means: "", paidOn: "2026-03-04" });
  core.imported.mockResolvedValue("saved");
  await review();
  await send("reversal", {});
  expect(place.querySelector("[role=alert]")).toBeNull();
  expect(place.querySelector("[role=status]")?.textContent).toBe("Change saved.");
  expect(values("reversal")).not.toHaveProperty("movement");
  expect(values("reversal")).toMatchObject({ reason: "" });
});

it("keeps a refused payment of a quote of Weft in its form", async () => {
  await show({
    historical: false,
    accounts: [{ id: id(5), details: "Sample Bank 123", active: true }],
  });
  const native = { ...typed, operation: "receipt", account: id(5) };
  await send("movement", native);
  expect(core.native.mock.lastCall?.[5]).toMatchObject({ kind: "receipt", amount: "70001" });
  refused("movement");
  expect(values("movement")).toMatchObject(native);
  expect(values("movement")).not.toHaveProperty("confirmed");
});

it("distinguishes equal receipts, never preselects one and keeps the selected bank", async () => {
  const second = { ...event, id: id(6) };
  await show({
    historical: false,
    events: [event, second],
    net: "60000",
    accounts: [{ id: id(5), details: "Bank", active: true }],
  });
  expect(values("reversal")).not.toHaveProperty("movement");
  for (const entry of [event, second]) {
    expect(place.querySelector("ol")?.textContent).toContain(entry.id);
    expect(form("reversal").textContent).toContain(entry.id);
  }
  await click('[name=movement][value="' + second.id + '"]');
  for (const [key, value] of Object.entries({ account: id(5), means: "cash", reason: "mistake" }))
    (form("reversal").elements.namedItem(key) as HTMLSelectElement).value = value;
  await review();
  expect(form("reversal").querySelector("dialog")?.textContent).toContain(second.id);
  await send("reversal", {});
  expect(core.native.mock.lastCall?.[5]).toMatchObject({
    kind: "reversal",
    movement: second.id,
    amount: "30000",
    account: id(5),
    reason: "mistake",
    seen: { left: "30000", net: "60000" },
  });
  refused("reversal");
  expect(values("reversal")).toMatchObject({ movement: second.id, account: id(5) });
  await show({ historical: false, events: [event] });
  expect(values("reversal")).not.toHaveProperty("movement");
});

it("offers no choice for an old unlinked reversal or an earlier native database", async () => {
  await show({
    historical: false,
    events: [event, { ...event, id: id(6), kind: "reversal", amount: "100" }],
    net: "29900",
  });
  expect(form("reversal")).toBeUndefined();
  expect(place.textContent).toContain("Original payment unknown");
  const { linkedReversals: _current, ...older } = view;
  await show({ historical: false }, older);
  expect(form("reversal")).toBeUndefined();
  expect(form("movement")).toBeDefined();
});

it("refuses a missing, repeated or changed selection at either server action", async () => {
  for (const action of [paymentAction, historicPaymentAction]) {
    for (const movement of [[], [event.id, id(6)], [id(6)]]) {
      const data = new FormData();
      for (const [name, value] of Object.entries({
        form: "reversal",
        operation: "reversal",
        quote: id(2),
        revision: id(2),
        request: id(7),
        reason: "mistake",
        amount: "1",
        paidOn: "2026-01-02",
        means: "cash",
        scope: "part",
        seenLeft: "30000",
        seenNet: "30000",
        reviewed: event.id,
        reviewedAmount: "100",
        confirmed: "on",
      }))
        data.append(name, value);
      for (const id of movement) data.append("movement", id);
      expect(await action({ attempt: 0 }, data)).toMatchObject({
        refused: "reversal",
        values: { movement: "" },
      });
    }
  }
  expect(core.native).not.toHaveBeenCalled();
  expect(core.imported).not.toHaveBeenCalled();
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

it("asks what was paid in all while the balance is to verify, and takes the word back", async () => {
  await show({ balance: "to_verify" });
  expect(form("receipt"), "no new payment").toBeUndefined();
  expect(form("withdrawal")).toBeUndefined();
  expect(place.querySelector("[data-to-verify]")?.textContent).toMatch(
    /not in the total to collect/,
  );
  // What was recorded wrong can still be undone.
  expect(form("reversal")).toBeDefined();
  await send("confirmation", { paid: "299,99" });
  expect(core.imported.mock.lastCall?.[5]).toEqual({
    kind: "confirmation",
    revision: id(2),
    paid: "29999",
    confirmed: true,
  });
  refused("confirmation");
  expect(values("confirmation")).toMatchObject({ paid: "299,99" });
  await send("confirmation", { paid: "none" });
  expect(core.imported, "not an amount").toHaveBeenCalledTimes(1);
  await send("confirmation", { paid: "0" });
  expect(core.imported.mock.lastCall?.[5], "nothing paid").toMatchObject({ paid: "0" });

  const word = {
    ...event,
    id: id(6),
    kind: "confirmation",
    paid: "45000",
    amount: "15000",
  } as const;
  await show({ balance: "confirmed", net: "45000", withdrawable: true, events: [event, word] });
  expect(form("confirmation")).toBeUndefined();
  expect(form("withdrawal").textContent).toMatch(/Then you can confirm the right amount\./);
  expect(form("receipt")).toBeDefined();
  await send("withdrawal", {});
  expect(core.imported.mock.lastCall?.[5]).toEqual({
    kind: "withdrawal",
    revision: id(2),
    movement: id(6),
    confirmed: true,
  });
  refused("withdrawal");
  const back = {
    ...event,
    id: id(7),
    kind: "withdrawal",
    movement: id(6),
    amount: "15000",
  } as const;
  await show({ balance: "to_verify", events: [event, word, back] });
  expect(form("withdrawal"), "taken back").toBeUndefined();
  expect(form("confirmation")).toBeDefined();
});

it("offers a copy for payment only while something is left to pay", async () => {
  const accounts = [{ id: id(8), details: "Bank IT00", active: true }];
  const copy = async (more: Partial<PaymentView>) => {
    await show({ accounts, ...more });
    return place.querySelector("[data-bank-copy]") !== null;
  };
  expect(await copy({}), "a part is due").toBe(true);
  expect(await copy({ historical: false }), "a part is due in Weft").toBe(true);
  expect(await copy({ net: "0", events: [] }), "all is due").toBe(true);
  expect(await copy({ net: "100000" }), "paid").toBe(false);
  expect(await copy({ net: "100001" }), "paid in excess").toBe(false);
  expect(await copy({ historical: false, net: "100000" }), "paid in Weft").toBe(false);
  expect(await copy({ cancelled: true }), "cancelled").toBe(false);
  expect(await copy({ balance: "to_verify" }), "to verify").toBe(false);
  expect(await copy({ total: null, net: "0", events: [] }), "no total").toBe(true);
  expect(await copy({ total: null }), "no total, a part received").toBe(false);
});

it("reverses only the confirmation while the last revision has no known total", async () => {
  const word = {
    ...event,
    id: id(6),
    kind: "confirmation",
    paid: "45000",
    amount: "15000",
  } as const;
  await show({
    balance: "to_verify",
    total: null,
    net: "45000",
    withdrawable: true,
    events: [event, word],
  });
  expect(place.querySelector("[data-to-verify]")?.textContent).toMatch(/^The total of this/);
  expect(form("withdrawal")).toBeDefined();
  // Nobody can confirm an amount of a total that nobody knows.
  expect(form("withdrawal").textContent).not.toMatch(/you can confirm/);
  for (const name of ["confirmation", "receipt", "reversal"])
    expect(form(name), name).toBeUndefined();
});

it("reverses only the confirmation when a second order shares the balance since then", async () => {
  const word = {
    ...event,
    id: id(6),
    kind: "confirmation",
    paid: "45000",
    amount: "15000",
  } as const;
  const shared: Partial<PaymentView> = {
    balance: "confirmed",
    editable: false,
    net: "45000",
    shared: ["ORD-1", "ORD-2"],
    events: [event, word],
  };
  const notice = () => place.querySelector("[data-shared-total]")?.textContent;
  // Also on the page of the order that is not the one with the forms of a balance.
  for (const latest of [id(2), id(9)]) {
    await show({ ...shared, latest, withdrawable: true });
    expect(notice(), latest).toMatch(
      /below\. After that .* nobody can confirm it again in Weft\.$/,
    );
    expect(form("withdrawal"), latest).toBeDefined();
    expect(form("withdrawal").textContent, latest).toMatch(
      /After this nobody can confirm the balance again in Weft, because orders ORD-1, ORD-2 share/,
    );
    expect(form("withdrawal").textContent, latest).not.toMatch(/you can confirm/);
    for (const name of ["confirmation", "receipt", "reversal"])
      expect(form(name), name).toBeUndefined();
  }
  await send("withdrawal", {});
  expect(core.imported.mock.lastCall?.[5]).toEqual({
    kind: "withdrawal",
    revision: id(9),
    movement: id(6),
    confirmed: true,
  });
  refused("withdrawal");

  // Who only reads finds no form, and no word about one.
  await show(shared);
  expect(form("withdrawal"), "reader").toBeUndefined();
  expect(notice(), "reader").not.toMatch(/reverse/);

  const back = {
    ...event,
    id: id(7),
    kind: "withdrawal",
    movement: id(6),
    amount: "15000",
  } as const;
  await show({ ...shared, balance: "to_verify", net: "30000", events: [event, word, back] });
  expect(form("withdrawal"), "taken back").toBeUndefined();
  expect(notice()).toMatch(/The balance stays to verify: .* nobody can confirm in Weft/);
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
