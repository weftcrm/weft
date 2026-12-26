// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment happy-dom
// The price of a line on the quote page: the real page parts and the real actions.
import { setImmediate } from "node:timers";
import type { Quote, QuoteDocument, QuoteLinePrices, RecordHistory } from "@weft/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const core = vi.hoisted(() => ({ add: vi.fn(), order: vi.fn(), price: vi.fn() }));
vi.mock("@weft/core", async (original) => ({
  ...(await original<typeof import("@weft/core")>()),
  addQuoteLine: core.add,
  reviseOrder: core.order,
  priceQuoteLine: core.price,
  listQuoteLineKinds: async () => [{ key: "vendite.note", itemRef: "text" }],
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

import { QuoteHeldError, QuotePriceError } from "@weft/core";
import { HistorySection } from "../app/history/section";
import { QuoteLines } from "../app/vendite/quotes/view";
import { translator } from "../i18n/translate";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const money = {
  unitMinor: "7500",
  vatIncluded: false,
  category: "standard",
  rateBps: 2200,
  discountBps: 1000,
  netMinor: "6750",
  vatMinor: "1485",
  grossMinor: "8235",
};
const line = (n: number, more: object = {}) => ({
  id: id(n),
  quoteId: id(9),
  position: n,
  kind: "vendite.product",
  priceId: id(8),
  body: "Sedia",
  text: "Sedia",
  quantity: 1,
  known: true,
  money,
  ...more,
});
const free = { kind: "vendite.note", priceId: null, text: "Consegna" };
const kinds = [
  { id: id(6), key: "vendite.product", itemRef: "price", printable: true },
  { id: id(7), key: "vendite.note", itemRef: "text", printable: true },
] as never;
let root: Root;
let place: HTMLElement;

async function show(
  lines: object[],
  linePrices: QuoteLinePrices = {},
  more: {
    orderId?: string;
    canEdit?: boolean;
    vatIncluded?: boolean;
    totals?: object;
    wrong?: { field: string; at?: string };
  } = {},
) {
  const document = {
    lines,
    discountBps: 0,
    totals: more.totals ?? null,
    tax: {
      currency: "EUR",
      rule: "none",
      categories: [{ id: "standard", label: { it: "Ordinaria", en: "Standard" }, rate_bps: 2200 }],
    },
  } as unknown as QuoteDocument;
  await act(async () =>
    root.render(
      <QuoteLines
        t={translator("en")}
        locale="en"
        quote={{ id: id(9), revision: 1, canEdit: more.canEdit ?? true } as Quote}
        {...(more.orderId ? { orderId: more.orderId } : {})}
        {...(more.wrong ? { wrong: { text: "Type it again", ...more.wrong } } : {})}
        document={document}
        kinds={kinds}
        prices={[{ value: id(8), label: "Chair", vatIncluded: more.vatIncluded ?? true }]}
        linePrices={linePrices}
      />,
    ),
  );
}
const field = <T extends HTMLElement = HTMLInputElement>(
  name: string,
  inside: ParentNode = place,
) => inside.querySelector<T>(`[name="${name}"]`);
async function type(target: HTMLInputElement | HTMLSelectElement | null, value: string) {
  if (!target) throw new Error("no field");
  const own = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(target), "value");
  await act(async () => {
    own?.set?.call(target, value);
    target.dispatchEvent(new Event("input", { bubbles: true }));
    target.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
/** The fields with a message under them, and whether the person finds them open. */
const refused = () =>
  [...place.querySelectorAll<HTMLInputElement>("[aria-invalid]")].map((input) => {
    const said = document.getElementById(
      input.getAttribute("aria-describedby")?.split(" ")[0] ?? "",
    );
    const form = input.closest("form");
    const line = form && field("line", form)?.value;
    return [input.name, line ?? "new", said?.textContent, input.closest("details")?.open];
  });
const adder = () => field("body")?.closest("form") as HTMLFormElement;
async function send(form: HTMLFormElement | null | undefined) {
  await act(async () => {
    form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await new Promise((done) => setImmediate(done));
  });
}
const sentTo = () => redirect.mock.calls.at(-1)?.[0];

beforeEach(() => {
  place = document.body.appendChild(document.createElement("div"));
  root = createRoot(place);
  vi.clearAllMocks();
});
afterEach(async () => {
  await act(async () => root.unmount());
  place.remove();
});

it("shows the list price, the price for this customer and the total after the discount", async () => {
  await show([line(1)], { [id(1)]: { list: "10000", own: true, checked: false } });
  const text = place.querySelector(".quote-price")?.textContent ?? "";
  expect(text).toContain("List 100.00 EUR");
  expect(text).toContain("For this customer only 75.00 EUR");
  expect(text).toContain("Discount 10%");
  expect(text).toContain("82.35 EUR");
  await show([line(1)]);
  expect(place.querySelector(".quote-price")?.textContent).not.toContain("List");
});

it("says that a price is for this customer also to who may not read the price list", async () => {
  await show([line(1)], { [id(1)]: { list: null, own: true, checked: false } });
  const text = place.querySelector(".quote-price")?.textContent ?? "";
  expect(text).toContain("For this customer only 75.00 EUR");
  expect(text).not.toContain("List");
  expect(field("back"), "no way back to the list").toBeNull();
});

it("names the list price in the history, and its amount only when the answer has it", async () => {
  const text = async (price: object) => {
    const row = { id: id(1), action: "core.quote_line.priced", version: 1, outcome: "succeeded" };
    const history = {
      rows: [{ ...row, occurredAt: "2030-01-01T10:14:00Z", actorName: "Giulia", price }],
      timeZone: "Europe/Rome",
    } as unknown as RecordHistory;
    await act(async () =>
      root.render(
        <HistorySection
          t={translator("en")}
          locale="en"
          kind="quote"
          id={id(9)}
          answer={undefined}
          history={history}
        />,
      ),
    );
    return place.textContent;
  };
  const price = { text: "Chair", currency: "EUR", from: "10000", to: "7500" };
  const list = { ...price, fromList: true, toList: false };
  expect(await text(list)).toContain("Chair: from 100.00 EUR (list) to 75.00 EUR");
  expect(await text({ ...list, from: null })).toContain("Chair: from the list price to 75.00 EUR");
  const back = { ...price, from: "7500", to: null, fromList: false, toList: true };
  expect(await text(back)).toContain("Chair: from 75.00 EUR to the list price");
  const free = { ...price, from: null, fromList: false, toList: false };
  expect(await text(free)).toContain("Chair: 75.00 EUR");
});

it("shows a free line as text in its own direction", async () => {
  await show([line(1, { ...free, text: "<b>Ritiro</b>" })]);
  expect(place.querySelector("td bdi")?.textContent).toBe("<b>Ritiro</b>");
  expect(place.querySelector("td b"), "no markup").toBeNull();
  expect(place.querySelectorAll("tbody td")[2]?.textContent).toBe("Free line");
});

it("offers a new price on a draft, and says why a checked line has none", async () => {
  await show([line(1), line(2)], { [id(2)]: { list: null, own: false, checked: true } });
  expect(place.querySelectorAll('details [name="own"]')).toHaveLength(1);
  expect(place.querySelector('[data-line$="2"]')?.textContent).toContain(
    "A plugin checks this line",
  );
  await show([line(1)], {}, { orderId: id(5) });
  expect(place.querySelectorAll('details [name="own"]'), "an order").toHaveLength(0);
  await show([line(1)], {}, { canEdit: false });
  expect(place.querySelectorAll('details [name="own"]'), "who only reads").toHaveLength(0);
});

it("sends the new price with the one on the page, or goes back to the list", async () => {
  await show([line(1)], { [id(1)]: { list: "10000", own: true, checked: false } });
  const [price, back] = [...place.querySelectorAll<HTMLFormElement>("details form")];
  await type(field("own", price), "80,50");
  await send(price);
  expect(core.price.mock.calls[0]?.slice(3)).toEqual([
    id(9),
    { id: id(1), seenMinor: "7500", own: { minor: 8050n, zeroConfirmed: false } },
  ]);
  expect(sentTo()).toBe(`/vendite/quotes/${id(9)}?code=priced`);
  await send(back);
  expect(core.price.mock.calls[1]?.[4]).toEqual({
    id: id(1),
    seenMinor: "7500",
    own: null,
    zeroConfirmed: false,
  });
  core.price.mockRejectedValueOnce(new QuoteHeldError());
  await type(field("own", price), "80");
  await send(price);
  expect(sentTo(), "held").toContain("code=price_held");
  await type(field("own", price), "-5");
  await send(price);
  expect(sentTo(), "negative").toContain("code=invalid");
  expect(core.price).toHaveBeenCalledTimes(3);
});

it("asks to confirm a price of zero", async () => {
  await show([line(1)]);
  const form = place.querySelector<HTMLFormElement>("details form");
  expect(field("zero")).toBeNull();
  await type(field("own", form as HTMLFormElement), "0,00");
  const box = field("zero", form as HTMLFormElement);
  expect(box?.required).toBe(true);
  if (box) box.checked = true;
  await send(form);
  expect(core.price.mock.calls[0]?.[4].own).toEqual({ minor: 0n, zeroConfirmed: true });
  // The form is empty after the save, so it asks nothing.
  expect(field("zero")).toBeNull();
  core.price.mockRejectedValueOnce(new QuotePriceError("zero"));
  await type(field("own", form as HTMLFormElement), "0");
  await send(form);
  expect(sentTo()).toContain("code=price_zero");
});

it("asks to confirm a price that takes the total to zero", async () => {
  // 25.00 off the line, so a price of 25.00 leaves nothing. The list price does the same.
  const cut = line(1, { money: { ...money, discountBps: 0, discountMinor: "2500" } });
  const totals = { netMinor: 5000n, vatMinor: 1100n, grossMinor: 6100n, payableMinor: 6100n };
  await show([cut], { [id(1)]: { list: "2500", own: true, checked: false } }, { totals });
  const [price, back] = [...place.querySelectorAll<HTMLFormElement>("details form")];
  if (!price || !back) throw new Error("no forms");
  await type(field("own", price), "25,01");
  expect(field("zero", price)).toBeNull();
  await type(field("own", price), "25");
  const box = field("zero", price);
  expect(box?.required).toBe(true);
  if (box) box.checked = true;
  await send(price);
  expect(core.price.mock.calls[0]?.[4].own).toEqual({ minor: 2500n, zeroConfirmed: true });
  const again = field("zero", back);
  expect(again?.required, "the list price").toBe(true);
  if (again) again.checked = true;
  await send(back);
  expect(core.price.mock.calls[1]?.[4]).toMatchObject({ own: null, zeroConfirmed: true });
  // With another line the total stays above zero.
  await show([cut, line(2)], { [id(1)]: { list: "2500", own: true, checked: false } }, { totals });
  await type(field("own", price), "25");
  expect(field("zero")).toBeNull();
});

it("adds a free line, and starts with the tax of the price list of the quote", async () => {
  await show([line(1)]);
  expect(field("own", adder())?.required, "a product needs no price").toBe(false);
  await type(field<HTMLSelectElement>("kind"), "free");
  expect(field("price"), "no price list").toBeNull();
  expect(field("discount", adder())).toBeNull();
  expect(field<HTMLSelectElement>("tax")?.value, "as the line of the quote").toBe("excluded");
  const own = field("own", adder());
  expect(own?.required).toBe(true);
  await type(own, "45");
  await type(field("body"), "Consegna");
  await send(adder());
  expect(core.add.mock.calls[0]?.[4]).toEqual({
    kind: "vendite.note",
    priceId: "",
    category: "standard",
    discountBps: 0,
    body: "Consegna",
    quantity: 1,
    own: { minor: 4500n, zeroConfirmed: false },
    vatIncluded: false,
  });
  // The empty form starts again from the first kind, with its fields.
  expect(field<HTMLSelectElement>("kind")?.value).toBe("vendite.product");
  expect(field("price")).not.toBeNull();
  // Without a line of a list, the first list says it.
  for (const vatIncluded of [true, false]) {
    await act(async () => root.unmount());
    root = createRoot(place);
    await show([], {}, { vatIncluded });
    await type(field<HTMLSelectElement>("kind"), "free");
    expect(field<HTMLSelectElement>("tax")?.value).toBe(vatIncluded ? "included" : "excluded");
  }
});

it("adds a line of the list to an order with a price for this customer", async () => {
  core.order.mockResolvedValue(id(4));
  await show([], {}, { orderId: id(5) });
  await type(field("own", adder()), "12,34");
  await type(field("body"), "Sedia");
  await send(adder());
  expect(core.order.mock.calls[0]?.[5]).toMatchObject({
    kind: "vendite.product",
    priceId: id(8),
    own: { minor: 1234n },
  });
  core.order.mockRejectedValueOnce(new QuotePriceError("text"));
  await send(adder());
  expect(sentTo()).toBe(`/vendite/quotes/${id(9)}?code=price_text&order=${id(5)}`);
});

it("refuses a price with a character that nobody sees, and says it beside that price", async () => {
  await show([line(1), line(2)]);
  const second = place
    .querySelectorAll('details [name="own"]')[1]
    ?.closest("form") as HTMLFormElement;
  await type(field("own", second), "80\u200b,50");
  await send(second);
  expect(sentTo()).toBe(`/vendite/quotes/${id(9)}?code=invisible_price&at=${id(2)}`);
  for (const typed of ["\ufeff80", "80\u2028", "\u2029"]) {
    redirect.mockClear();
    await type(field("own", second), typed);
    await send(second);
    expect(sentTo(), JSON.stringify(typed)).toContain("?code=invisible_price&");
  }
  await type(field("own", adder()), "80\u200b");
  await type(field("body"), "Sedia");
  await send(adder());
  expect(sentTo(), "a new line").toBe(`/vendite/quotes/${id(9)}?code=invisible_price`);
  expect(core.price).not.toHaveBeenCalled();
  expect(core.add).not.toHaveBeenCalled();
  // A space of a web page is a space.
  await type(field("own", second), "\u00a080,50\u202f");
  await send(second);
  expect(core.price.mock.calls[0]?.[4].own.minor).toBe(8050n);

  await show([line(1), line(2)]);
  expect(refused()).toEqual([]);
  await show([line(1), line(2)], {}, { wrong: { field: "price", at: id(2) } });
  expect(refused()).toEqual([["own", id(2), "Type it again", true]]);
  await show([line(1), line(2)], {}, { wrong: { field: "price" } });
  expect(refused()).toEqual([["own", "new", "Type it again", undefined]]);
  await show([line(1), line(2)], {}, { wrong: { field: "line" } });
  expect(refused()).toEqual([["body", "new", "Type it again", undefined]]);
  await type(field<HTMLSelectElement>("kind"), "free");
  await show([line(1), line(2)], {}, { wrong: { field: "price" } });
  expect(refused(), "a free line").toEqual([["own", "new", "Type it again", undefined]]);
});
