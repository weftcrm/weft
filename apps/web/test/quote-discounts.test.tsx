// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment happy-dom
// The discounts and the rounding on the quote page: the real page parts and the real actions.
import { setImmediate } from "node:timers";
import type { Quote, QuoteDocument } from "@weft/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const core = vi.hoisted(() => ({ add: vi.fn(), order: vi.fn(), line: vi.fn(), whole: vi.fn() }));
vi.mock("@weft/core", async (original) => ({
  ...(await original<typeof import("@weft/core")>()),
  addQuoteLine: core.add,
  reviseOrder: core.order,
  discountQuoteLine: core.line,
  discountQuote: core.whole,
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

import { QuoteHeldError, QuoteLineRefusedError } from "@weft/core";
import { createQuoteAction } from "../app/vendite/quotes/actions";
import { ContactQuotes, DocumentDiscount } from "../app/vendite/quotes/section";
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
const totals = {
  netMinor: 6750n,
  vatMinor: 1485n,
  grossMinor: 8235n,
  payableMinor: 8235n,
  rates: [{ rateBps: 2200, netMinor: 6750n, vatMinor: 1485n, grossMinor: 8235n }],
};
const kinds = [
  { id: id(6), key: "vendite.product", itemRef: "price", printable: true },
  { id: id(7), key: "vendite.note", itemRef: "text", printable: true },
] as never;
let root: Root;
let place: HTMLElement;

async function show(
  data: object = {},
  more: {
    orderId?: string;
    canEdit?: boolean;
    askZero?: boolean;
    rule?: string;
    wrong?: { field: string; at?: string };
  } = {},
) {
  const document = {
    lines: [line(1)],
    discountBps: 0,
    totals,
    tax: {
      currency: "EUR",
      rule: more.rule ?? "after_tax",
      categories: [{ id: "standard", label: { it: "Ordinaria", en: "Standard" }, rate_bps: 2200 }],
    },
    ...data,
  } as unknown as QuoteDocument;
  await act(async () =>
    root.render(
      <QuoteLines
        t={translator("en")}
        locale="en"
        quote={{ id: id(9), revision: 1, canEdit: more.canEdit ?? true } as Quote}
        {...(more.orderId ? { orderId: more.orderId } : {})}
        {...(more.wrong ? { wrong: { text: "Type it again", ...more.wrong } } : {})}
        askZero={more.askZero ?? false}
        document={document}
        kinds={kinds}
        prices={[{ value: id(8), label: "Chair", vatIncluded: true }]}
      />,
    ),
  );
}
const ofLine = () => field("seenBps")?.closest("form") as HTMLFormElement;
const ofDocument = () => field("pay")?.closest("form") as HTMLFormElement;
const page = () => place.textContent ?? "";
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

it("sends the discount of a line, in percent or in the currency, with the one on the page", async () => {
  await show();
  expect(field("discount", ofLine())?.value, "as it is").toBe("10,00");
  await type(field("discount", ofLine()), "12,5");
  await send(ofLine());
  const seen = { bps: 1000, minor: "" };
  expect(core.line.mock.calls[0]?.slice(3)).toEqual([
    id(9),
    { id: id(1), seen, bps: 1250, zeroConfirmed: false },
  ]);
  expect(sentTo()).toBe(`/vendite/quotes/${id(9)}?code=discounted`);
  await type(field("discount", ofLine()), "12,5");
  await type(field<HTMLSelectElement>("unit", ofLine()), "amount");
  await send(ofLine());
  expect(core.line.mock.calls[1]?.[4]).toEqual({
    id: id(1),
    seen,
    minor: 1250n,
    zeroConfirmed: false,
  });
  await type(field("discount", ofLine()), "-1");
  await send(ofLine());
  expect(sentTo(), "negative").toContain("code=invalid");
  expect(core.line).toHaveBeenCalledTimes(2);
});

it("offers no discount on a free line", async () => {
  await show({ lines: [line(1, { kind: "vendite.note", priceId: null })] });
  expect(field("seenBps")).toBeNull();
  expect(ofDocument(), "the document has one").not.toBeNull();
});

it("sends the discount of the document and the amount to pay together", async () => {
  await show();
  await type(field("discount", ofDocument()), "5");
  await type(field<HTMLSelectElement>("unit", ofDocument()), "amount");
  await type(field("pay", ofDocument()), "75");
  await send(ofDocument());
  expect(core.whole.mock.calls[0]?.slice(3)).toEqual([
    id(9),
    { minor: 500n, payMinor: 7500n, seenMinor: "8235", zeroConfirmed: false },
  ]);
  await send(ofDocument());
  expect(core.whole.mock.calls[1]?.[4], "empty takes both away").toMatchObject({ bps: 0 });
  expect(core.whole.mock.calls[1]?.[4].payMinor).toBeUndefined();
});

it.each([
  ["discount_over", "discount_over"],
  ["line_discount_over", "discount_line_over"],
  ["discount_mixed", "discount_mixed"],
  ["discount_whole", "discount_whole"],
  ["discount_rule", "discount_rule"],
  ["rounding_over", "discount_rounding"],
  ["total_zero", "discount_zero"],
  ["quote_changed", "line_quote_changed"],
])("says why a discount was refused: %s", async (problem, code) => {
  await show();
  const error = Object.assign(Object.create(QuoteLineRefusedError.prototype), { problem });
  core.whole.mockRejectedValueOnce(error);
  await send(ofDocument());
  expect(sentTo()).toContain(`code=${code}`);
  core.line.mockRejectedValueOnce(new QuoteHeldError());
  await send(ofLine());
  expect(sentTo(), "held").toContain("code=price_held");
});

it("asks to confirm an amount of zero", async () => {
  await show();
  for (const [form, name, value] of [
    [ofLine, "discount", "100"],
    [ofDocument, "discount", "100"],
    [ofDocument, "pay", "0"],
  ] as const) {
    expect(field("zero", form()), `${name}: nothing to ask`).toBeNull();
    await type(field(name, form()), value);
    expect(field("zero", form())?.required, name).toBe(true);
    await type(field(name, form()), "1");
    expect(field("zero", form()), `${name}: again`).toBeNull();
  }
  // In the currency it is the whole amount: 75.00 for the line.
  await type(field<HTMLSelectElement>("unit", ofLine()), "amount");
  await type(field("discount", ofLine()), "75");
  const box = field("zero", ofLine());
  if (box) box.checked = true;
  await send(ofLine());
  expect(core.line.mock.calls[0]?.[4]).toMatchObject({ minor: 7500n, zeroConfirmed: true });
  // Zero that only the server can see: the page asks after the refusal.
  await show({}, { askZero: true });
  expect(field("zero", ofLine())?.required).toBe(false);
});

it("refuses an amount with a character that nobody sees, and says it beside that amount", async () => {
  const to = `/vendite/quotes/${id(9)}?code=invisible_`;
  await show();
  for (const [form, name, value, unit, code] of [
    [ofLine, "discount", "1\u200b0", "percent", `discount&at=${id(1)}`],
    [ofLine, "discount", "1\u200b0", "amount", `discount&at=${id(1)}`],
    [ofDocument, "discount", "1\u200b0", "percent", "discount&at=document"],
    [ofDocument, "pay", "7\u200b5", "percent", "pay&at=document"],
    [adder, "discount", "1\u200b0", "percent", "discount"],
    [ofLine, "discount", "\ufeff10", "percent", `discount&at=${id(1)}`],
    [ofLine, "discount", "10\u2028", "amount", `discount&at=${id(1)}`],
    [ofDocument, "pay", "\u2029", "percent", "pay&at=document"],
  ] as const) {
    await show();
    await type(field<HTMLSelectElement>("unit", form()), unit);
    await type(field(name, form()), value);
    await type(field("body"), "Sedia");
    await send(form());
    expect(sentTo(), `${name} in ${unit}`).toBe(to + code);
  }
  expect(core.line).not.toHaveBeenCalled();
  expect(core.whole).not.toHaveBeenCalled();

  for (const [wrong, form, name] of [
    [{ field: "discount", at: id(1) }, ofLine, "discount"],
    [{ field: "discount", at: "document" }, ofDocument, "discount"],
    [{ field: "pay", at: "document" }, ofDocument, "pay"],
    [{ field: "discount" }, adder, "discount"],
  ] as const) {
    await show({}, { wrong });
    const marked = [...place.querySelectorAll<HTMLInputElement>("[aria-invalid]")];
    expect(marked, name).toEqual([field(name, form())]);
    expect(marked[0]?.closest(".field")?.textContent).toContain("Type it again");
    const details = form().closest("details");
    expect(details?.open ?? true, "open").toBe(true);
    expect(place.querySelectorAll("details[open]")).toHaveLength(details ? 1 : 0);
  }
});

it.each([
  ["before_tax", "catalog.tax.includedRule"],
  ["after_tax", "catalog.tax.totalRule"],
] as const)(
  "keeps the tax wording for %s only when the quote has a breakdown",
  async (rule, short) => {
    for (const locale of ["en", "it"] as const) {
      const t = translator(locale);
      for (const includedOnly of [false, true]) {
        await act(async () =>
          root.render(<DocumentDiscount t={t} rule={rule} includedOnly={includedOnly} />),
        );
        expect(place.querySelector(".field__hint")?.textContent).toBe(
          t(includedOnly ? short : `quotes.rule.${rule}`),
        );
      }
    }
  },
);

it("says beside the title or the discount of a new quote which one to type again", async () => {
  const data = new FormData();
  for (const [name, value] of Object.entries({
    contact: id(3),
    title: "Oak",
    discount: "1\u200b0",
  }))
    data.set(name, value);
  await createQuoteAction(data);
  expect(sentTo()).toBe(`/vendite/quotes?code=invisible_discount&contact=${id(3)}`);
  for (const [notice, name] of [
    ["invisible_title", "title"],
    ["invisible_discount", "discount"],
    [undefined, undefined],
  ]) {
    await act(async () =>
      root.render(
        <ContactQuotes
          t={translator("en")}
          contactId={id(3)}
          quotes={[]}
          deals={[]}
          canCreate
          rule="after_tax"
          writable
          notice={notice}
        />,
      ),
    );
    const marked = [...place.querySelectorAll<HTMLInputElement>("[aria-invalid]")];
    expect(marked.map((input) => input.name)).toEqual(name ? [name] : []);
    if (name)
      expect(marked[0]?.closest(".field")?.textContent).toContain("It has a character that nobody");
  }
});

it("asks for zero at the amount that takes the total to zero, and at no other", async () => {
  const at = async (form: () => HTMLFormElement, value: string, unit = "amount") => {
    await type(field<HTMLSelectElement>("unit", form()), unit);
    await type(field("discount", form()), value);
    return field("zero", form())?.required ?? false;
  };
  // Prices without VAT, and a document discount taken before it: 67.50 after the line discount.
  await show({ discountMinor: 500n }, { rule: "before_tax" });
  expect(await at(ofDocument, "82,35"), "with VAT").toBe(false);
  expect(await at(ofDocument, "67,50"), "the prices").toBe(true);
  expect(await at(ofLine, "75"), "over the document discount").toBe(false);
  expect(await at(ofLine, "70"), "what the document discount leaves").toBe(true);
  // The document discount is taken with VAT: 12.20 are 10.00 without.
  await show({ discountMinor: 1220n });
  expect(await at(ofDocument, "82,35"), "the total").toBe(true);
  expect(await at(ofLine, "65"), "10.00 are left").toBe(true);
  expect(await at(ofLine, "62,80"), "12.20 are left").toBe(false);
  expect(await at(ofLine, "80", "percent"), "15.00 are left").toBe(false);
  // Another line keeps the total above zero.
  await show({ lines: [line(1), line(2)], totals: { ...totals, payableMinor: 16470n } });
  expect(await at(ofLine, "100", "percent"), "another line").toBe(false);
  // A total that is zero already has nothing more to ask.
  await show({ discountBps: 10_000, totals: { ...totals, payableMinor: 0n } });
  expect(await at(ofLine, "100", "percent"), "zero already").toBe(false);
});

it("says that a new revision goes on without the document discount", async () => {
  const said = () => place.querySelector('[role="status"]')?.textContent ?? "";
  const close = translator("en")("quotes.discount.removed.close");
  await show({ discountRemoved: true });
  expect(said()).toContain(translator("en")("quotes.discount.removed"));
  expect(said()).toContain(close);
  await show({ discountRemoved: true }, { rule: "none" });
  expect(said(), "no form to close it").not.toContain(close);
  expect(said()).not.toBe("");
  for (const more of [{ canEdit: false }, { orderId: id(5) }]) {
    await show({ discountRemoved: true }, more);
    expect(said()).toBe("");
  }
});

it("shows both discounts in the currency and the rounding on its own", async () => {
  await show({
    lines: [line(1, { money: { ...money, discountBps: 0, discountMinor: "750" } })],
    discountMinor: 500n,
    totals: {
      ...totals,
      payableMinor: 7700n,
      roundingMinor: 35n,
      discountedRates: [{ rateBps: 2200, netMinor: 6311n, vatMinor: 1389n, grossMinor: 7700n }],
    },
  });
  expect(place.querySelector(".quote-price")?.textContent).toContain("Discount 7.50 EUR");
  expect(page()).toContain("Discount 5.00 EUR");
  expect(place.querySelector("[data-quote-rounding]")?.textContent).toBe("Rounding -0.35 EUR");
  expect(page()).toContain("77.00 EUR");
  expect(field("discount", ofDocument())?.value).toBe("5,00");
  expect(field<HTMLSelectElement>("unit", ofDocument())?.value).toBe("amount");
  expect(field("pay", ofDocument())?.value).toBe("77,00");
});

it("says that a rounding was removed, to who can write it again", async () => {
  const said = () => place.querySelector('[role="status"]')?.textContent ?? "";
  await show();
  expect(said()).toBe("");
  await show({ roundingRemoved: true });
  expect(said()).toContain("rounding");
  await show({ roundingRemoved: true }, { canEdit: false });
  expect(said(), "who only reads").toBe("");
  await show({ roundingRemoved: true }, { orderId: id(5) });
  expect(said(), "an order").toContain("rounding");
});

it("offers on the document only what the rule for discounts can do", async () => {
  await show({}, { rule: "none" });
  expect(ofDocument() ?? null).toBeNull();
  expect(ofLine(), "a line takes it").not.toBeNull();
  const none = translator("en")("quotes.discount.none");
  expect(page()).toContain(none);
  const said = (key: "included" | "excluded" | "mixed") =>
    page().includes(translator("en")(`quotes.discount.${key}`));
  await show({}, { rule: "before_tax" });
  expect([said("excluded"), said("included"), said("mixed")]).toEqual([true, false, false]);
  const inside = line(2, { money: { ...money, vatIncluded: true } });
  await show({ lines: [inside] }, { rule: "before_tax" });
  expect([said("excluded"), said("included"), said("mixed")]).toEqual([false, true, false]);
  await show({ lines: [line(1), inside] }, { rule: "before_tax" });
  expect([said("excluded"), said("included"), said("mixed")]).toEqual([false, false, true]);
  for (const more of [{ canEdit: false }, { orderId: id(5) }]) {
    await show({}, more);
    expect(field("pay"), "no form").toBeNull();
    expect(field("seenBps"), "no form of a line").toBeNull();
  }
});

it("adds a line with a discount in the currency, also to an order", async () => {
  await show();
  await type(field("discount", adder()), "7,50");
  await type(field<HTMLSelectElement>("unit", adder()), "amount");
  await type(field("body"), "Sedia");
  await send(adder());
  expect(core.add.mock.calls[0]?.[4]).toMatchObject({ discountMinor: 750n });
  expect(core.add.mock.calls[0]?.[4]).not.toHaveProperty("discountBps");
  await show({}, { orderId: id(5) });
  const error = Object.assign(Object.create(QuoteLineRefusedError.prototype), {
    problem: "discount_over",
  });
  core.order.mockRejectedValueOnce(error);
  await send(adder());
  expect(sentTo()).toMatch(new RegExp(`code=discount_over&.*order=${id(5)}`));
});

it("asks for the key of the kind only when no kind of the list is chosen", async () => {
  await show();
  for (const kind of ["vendite.product", "vendite.note", "free"]) {
    await type(field<HTMLSelectElement>("kind"), kind);
    expect(field("kindKey"), kind).toBeNull();
  }
  await type(field<HTMLSelectElement>("kind"), "text");
  expect(field("kindKey")?.required).toBe(true);
});

it("shows one document discount and no rate summary for a final price", async () => {
  await show(
    {
      tax: { mode: "included_only", currency: "EUR", rule: "after_tax", categories: [] },
      lines: [
        line(1, {
          money: { unitMinor: "12000", vatIncluded: true, discountBps: 0, grossMinor: "12000" },
        }),
      ],
      discountMinor: 500n,
      totals: { grossMinor: 12000n, payableMinor: 11500n, discountedRates: [] },
    },
    { canEdit: false },
  );
  expect(page()).toContain("Taxes included");
  expect(page()).toContain("115.00 EUR");
  expect(page().match(/Discount 5\.00 EUR/g)).toHaveLength(1);
  expect(page()).not.toMatch(/VAT|0%/);
});
