// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment happy-dom
// The cancellation of an order: the real parts of the page and the real action.
import type { CancelledOrder, OrderCancellation, Quote } from "@weft/core";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const core = vi.hoisted(() => ({ cancel: vi.fn() }));
vi.mock("@weft/core", async (original) => ({
  ...(await original<typeof import("@weft/core")>()),
  cancelOrder: core.cancel,
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
const redirect = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ redirect }));
vi.mock("../lib/visitor", () => ({
  refuseRestricted: async () => undefined,
  requirePerson: async () => ({ kind: "user", id: "person" }),
}));
vi.mock("../lib/database", () => ({ businessPool: () => ({}) }));
vi.mock("../lib/company", () => ({ instanceCompanyId: () => "fixture" }));
vi.mock("../lib/log", () => ({ logEvent: () => undefined }));

import {
  OrderCancelError,
  QuoteDeniedError,
  QuoteSalesOffError,
  UnseenTextError,
} from "@weft/core";
import { HistorySection } from "../app/history/section";
import { cancelOrderAction } from "../app/vendite/quotes/actions";
import { CancelOrder, OrderCancelled } from "../app/vendite/quotes/cancel-order";
import { ContactQuotes } from "../app/vendite/quotes/section";
import { QuoteTable } from "../app/vendite/quotes/view";
import { translator } from "../i18n/translate";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const quote = "00000000-0000-4000-8000-000000000001";
const order = "00000000-0000-4000-8000-000000000002";
const delivery = "00000000-0000-4000-8000-000000000003";
const page = `/vendite/quotes/${quote}?order=${order}`;
const asked: OrderCancellation = {
  order,
  net: "0",
  currency: "EUR",
  deliveries: 0,
  visits: 0,
  suppliers: [],
  delivered: false,
  case: null,
  seen: "digest",
};
const cancelled: CancelledOrder = {
  at: "2026-05-05T08:00:00.000Z",
  by: "Giulia",
  reason: "Il cliente ha cambiato idea",
  suppliers: [],
};
const it_ = translator("it");
let root: Root;
let place: HTMLElement;

beforeEach(() => {
  core.cancel.mockReset().mockResolvedValue(undefined);
  // As in Next, a redirect ends the action.
  redirect.mockReset().mockImplementation(() => new Promise(() => undefined));
  place = document.body.appendChild(document.createElement("div"));
  root = createRoot(place);
});
afterEach(async () => {
  await act(async () => root.unmount());
  place.remove();
});

const show = (node: ReactNode) => act(async () => root.render(node));
const form = (more: Partial<OrderCancellation> = {}) => (
  <CancelOrder t={it_} locale="it" quote={quote} asked={{ ...asked, ...more }} />
);
const lines = () => [...place.querySelectorAll("li")].map((item) => item.textContent);

it("says what happens, and names money, deliveries and suppliers only when there are any", async () => {
  await show(form());
  expect(lines()).toEqual([
    it_("orders.cancel.keeps"),
    it_("orders.cancel.stops"),
    it_("orders.cancel.silent"),
    it_("orders.cancel.final"),
  ]);
  await show(form({ net: "50000", deliveries: 2, visits: 1, suppliers: ["FAL-1", "FAL-2"] }));
  expect(lines()).toHaveLength(8);
  expect(place.textContent).toContain("Da restituire al cliente: 500,00 EUR.");
  expect(place.textContent).toContain("Consegne non ancora fatte che si annullano: 2.");
  // Only the visits of now: a person can fix another one later.
  expect(place.textContent).toContain(
    "Appuntamenti di assistenza fissati ora che escono dall’agenda: 1. La richiesta del cliente resta aperta e puoi fissarne a mano uno nuovo.",
  );
  expect(place.textContent).toContain("Avvisa tu il fornitore: FAL-1, FAL-2.");
  // Closed until a person opens it, and nothing is ticked for them.
  expect(place.querySelector("details")?.open).toBe(false);
  expect(place.querySelector<HTMLInputElement>('[name="confirmed"]')).toMatchObject({
    required: true,
    checked: false,
  });
  expect(place.querySelector<HTMLInputElement>('[name="reason"]')?.required).toBe(true);
});

it("gives no form for an order that was delivered, and opens the case for who can", async () => {
  await show(form({ delivered: true, case: delivery }));
  expect(place.querySelector("form")).toBeNull();
  expect(place.querySelector("a")?.getAttribute("href")).toBe(
    `/plugins/com.weft.after-sales?focus=${delivery}&closed=1#case-${delivery}`,
  );
  await show(form({ delivered: true }));
  expect(place.textContent).toContain(it_("orders.cancel.delivered"));
  expect(place.querySelector("a")).toBeNull();
});

const sent = (values: Record<string, string> = {}) => {
  const data = new FormData();
  const all = { quote, order, seen: "digest", reason: "Motivo", confirmed: "on", ...values };
  for (const [name, value] of Object.entries(all)) data.set(name, value);
  return data;
};
// What the core answers, what the form says, or where the person goes.
it.each<[string, unknown, { problem: string } | { to: string }]>([
  ["done", undefined, { to: `${page}&code=cancelled_order` }],
  ["changed", new OrderCancelError("changed"), { problem: "changed" }],
  ["reason", new OrderCancelError("reason"), { problem: "reason" }],
  ["unseen", new UnseenTextError("reason"), { problem: "unseen" }],
  ["denied", new QuoteDeniedError(), { problem: "denied" }],
  ["sales off", new QuoteSalesOffError(), { problem: "sales_off" }],
  ["a fault", new Error("down"), { problem: "unavailable" }],
  [
    "cancelled by somebody else",
    new OrderCancelError("cancelled"),
    { to: `${page}&code=order_cancel_cancelled` },
  ],
  [
    "delivered in the meantime",
    new OrderCancelError("delivered"),
    { to: `${page}&code=order_cancel_delivered` },
  ],
])("answers: %s", async (_, error, end) => {
  if (error) core.cancel.mockRejectedValue(error);
  redirect.mockImplementation((to: string) => {
    throw Object.assign(new Error("redirect"), { to });
  });
  const answer = cancelOrderAction({ attempt: 0 }, sent());
  if ("to" in end) await expect(answer).rejects.toMatchObject(end);
  else await expect(answer).resolves.toEqual({ attempt: 1, ...end, values: { reason: "Motivo" } });
  expect(core.cancel).toHaveBeenCalledWith({}, "fixture", { kind: "user", id: "person" }, quote, {
    seen: "digest",
    reason: "Motivo",
  });
});

it("cancels nothing without the confirmation", async () => {
  const data = sent();
  data.delete("confirmed");
  expect(await cancelOrderAction({ attempt: 0 }, data)).toMatchObject({ problem: "confirm" });
  expect(core.cancel).not.toHaveBeenCalled();
});

it("keeps the reason after a refusal and shows the figures of now", async () => {
  core.cancel.mockRejectedValue(new OrderCancelError("changed"));
  await show(form());
  const input = place.querySelector<HTMLInputElement>('[name="reason"]');
  const tick = place.querySelector<HTMLInputElement>('[name="confirmed"]');
  if (!input || !tick) throw new Error("the form is missing");
  input.value = "Ha cambiato idea";
  tick.checked = true;
  await act(async () => {
    place
      .querySelector("form")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(place.querySelector('[role="alert"]')?.textContent).toBe(
    it_("quotes.notice.order_cancel_changed"),
  );
  expect(place.querySelector("details")?.open).toBe(true);
  expect(place.querySelector<HTMLInputElement>('[name="reason"]')?.value).toBe("Ha cambiato idea");
  await show(form({ net: "10000", seen: "another" }));
  expect(place.querySelector<HTMLInputElement>('[name="seen"]')?.value).toBe("another");
  expect(place.textContent).toContain("100,00 EUR");
});

it("shows who cancelled, why, and what is still to do", async () => {
  const banner = (net: string | null, more: Partial<CancelledOrder> = {}) => (
    <OrderCancelled
      t={it_}
      locale="it"
      cancelled={{ ...cancelled, ...more }}
      net={net}
      currency="EUR"
    />
  );
  await show(banner("50000", { suppliers: ["FAL-1"] }));
  expect(place.textContent).toContain("Annullato da Giulia, 5 maggio 2026");
  expect(place.textContent).toContain("Motivo: Il cliente ha cambiato idea");
  expect(place.querySelector("[data-order-refund] a")?.getAttribute("href")).toBe("#payments");
  expect(place.querySelector("[data-order-suppliers]")?.textContent).toContain("FAL-1");
  for (const net of ["0", null]) {
    await show(banner(net, { by: null }));
    expect(place.querySelector("[data-order-refund], [data-order-suppliers]")).toBeNull();
    expect(place.textContent).toContain(it_("contacts.hidden"));
  }
});

it("says it in the lists of quotes and in the history", () => {
  const row = {
    id: quote,
    contactId: delivery,
    contactName: "Anna Bianchi",
    title: "Sedie",
    status: "accepted",
    number: "P-1",
    revision: 1,
    lineage: quote,
    createdAt: "2026-05-05T08:00:00.000Z",
  } as unknown as Quote;
  for (const [orderCancelled, text] of [
    [true, "Ordine annullato"],
    [false, "Accettato"],
  ] as const) {
    const quotes = [{ ...row, orderCancelled }];
    const table = renderToStaticMarkup(<QuoteTable t={it_} locale="it" quotes={quotes} />);
    expect(table).toContain(text);
    const card = renderToStaticMarkup(
      <ContactQuotes
        t={it_}
        contactId={delivery}
        quotes={quotes}
        deals={[]}
        canCreate={false}
        rule={null}
        writable
        notice={undefined}
      />,
    );
    expect(card).toContain(text);
  }
  const history = renderToStaticMarkup(
    <HistorySection
      t={it_}
      locale="it"
      kind="quote"
      id={quote}
      answer={undefined}
      history={
        {
          timeZone: "Europe/Rome",
          next: null,
          rows: [
            {
              id: order,
              action: "core.order.cancelled",
              actorKind: "user",
              actorName: "Giulia",
              occurredAt: "2026-05-05T08:00:00.000Z",
              outcome: "succeeded",
              canUndo: false,
              reason: "Ha cambiato idea",
            },
          ],
        } as never
      }
    />,
  );
  expect(history).toContain("Ordine annullato");
  expect(history).toContain("Motivo: Ha cambiato idea");
});
