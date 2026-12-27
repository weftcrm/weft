// SPDX-License-Identifier: AGPL-3.0-only
// What a person types in the forms of Sales: the real actions and the real checks, without a database.
import { expect, it, vi } from "vitest";

const place = vi.hoisted(() => ({ to: "", given: [] as unknown[] }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    place.to = to;
    throw new Error("redirect");
  },
}));
// Sales is on, and the write stops where the core hands its data to the database.
vi.mock("../../../packages/core/src/catalog.ts", async (original) => ({
  ...(await original<object>()),
  listTaxRegimes: async () => [],
}));
vi.mock("../../../packages/core/src/quote-gate.ts", async (original) => ({
  ...(await original<object>()),
  requireSalesBarrier: async () => undefined,
}));
vi.mock("../../../packages/core/src/core-actions.ts", async (original) => ({
  ...(await original<object>()),
  performAction: async (_: unknown, { action, input }: { action: string; input: unknown }) => {
    place.given.push(input);
    throw new ActionDeniedError(action, "actor");
  },
}));
vi.mock("../lib/visitor", () => ({
  refuseRestricted: async () => undefined,
  requirePerson: async () => ({ kind: "user", id: "person" }),
}));
vi.mock("../lib/log", () => ({ logEvent: () => undefined }));
vi.mock("../lib/company", () => ({ instanceCompanyId: () => "fixture" }));
vi.mock("../lib/database", () => ({ businessPool: () => ({}) }));

import { ActionDeniedError } from "@weft/core";
import { createPriceListAction } from "../app/vendite/price-lists/actions";
import { createProductAction, createVariantAction } from "../app/vendite/products/actions";
import {
  addQuoteLineAction,
  completeOrderPartAction,
  createQuoteAction,
} from "../app/vendite/quotes/actions";
import english from "../i18n/messages/en.json";
import italian from "../i18n/messages/it.json";
import { translator } from "../i18n/translate";
import { boxInput, proposalProblem } from "../lib/quote-proposal";

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const contact = id(1);
const quote = id(2);
const order = id(3);
const line = { quote, kind: "text", kindKey: "vendite.note", quantity: "1" };
const part = { quote, order, line: id(4), part: "cover", via: "phone", on: "2026-01-02" };
type Form = (form: FormData) => Promise<void>;
// Where each text is typed, the address with the answer, the answer that names the field, and the
// answer of the next check.
const FORMS: [string, Form, string, Record<string, string>, string, string, string][] = [
  ["product", createProductAction, "name", {}, "/vendite/products?code=CODE", "product", "denied"],
  [
    "variant",
    createVariantAction,
    "name",
    { product: id(5) },
    "/vendite/products?code=CODE",
    "variant",
    "denied",
  ],
  [
    "list",
    createPriceListAction,
    "name",
    { currency: "EUR" },
    "/vendite/price-lists?code=CODE",
    "list",
    "denied",
  ],
  [
    "quote",
    createQuoteAction,
    "title",
    { contact },
    `/vendite/quotes?code=CODE&contact=${contact}`,
    "title",
    "denied",
  ],
  [
    "note",
    addQuoteLineAction,
    "body",
    line,
    `/vendite/quotes/${quote}?code=CODE`,
    "line",
    "denied",
  ],
  [
    "note of an order",
    addQuoteLineAction,
    "body",
    { ...line, order },
    `/vendite/quotes/${quote}?code=CODE&order=${order}`,
    "line",
    "order_denied",
  ],
  [
    "confirmation of an order",
    completeOrderPartAction,
    "confirmedBy",
    part,
    `/vendite/quotes/${quote}?order=${order}&code=CODE#production`,
    "confirmed",
    "order_denied",
  ],
];

async function send(action: Form, fields: Record<string, string>) {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.set(name, value);
  await expect(action(form)).rejects.toThrow("redirect");
  return place.to;
}

it.each(FORMS)(
  "refuses an invisible character in the %s",
  async (_, action, field, rest, to, named, next) => {
    // No width, direction, soft hyphen, selector, blank letter.
    for (const code of [0x200b, 0x202e, 0xad, 0xfe0f, 0x3164]) {
      const text = `Oak${String.fromCodePoint(code)}100`;
      expect(await send(action, { ...rest, [field]: text }), `U+${code.toString(16)}`).toBe(
        to.replace("CODE", `invisible_${named}`),
      );
    }
    // At an end, or alone, a trim would take these away in silence.
    for (const code of [0xfeff, 0x2028, 0x2029])
      for (const typed of ["XOak", "OakX", " X Oak", "X"]) {
        const text = typed.replace("X", String.fromCodePoint(code));
        expect(
          await send(action, { ...rest, [field]: text }),
          `${typed}, U+${code.toString(16)}`,
        ).toBe(to.replace("CODE", `invisible_${named}`));
      }
    // A text that can be read goes on to the next check: the session, or the state of Sales.
    for (const text of [
      "Caffè",
      "Caffe\u0300 – “A” ½″",
      "木 80",
      "किताब",
      " Oak ",
      "Oak\u00a0100 ❤\ufe0f",
    ])
      expect(await send(action, { ...rest, [field]: text }), text).toBe(to.replace("CODE", next));
  },
);

it.each([
  ["quote", { title: "Oak 100" }],
  ["note", { body: "Oak 100" }],
  ["note of an order", { change: { body: "Oak 100" } }],
  ["confirmation of an order", { confirmedBy: "Oak 100" }],
])("saves the %s with ordinary spaces", async (name, saved) => {
  const [, action, field, rest] = FORMS.find(([one]) => one === name) as (typeof FORMS)[number];
  place.given = [];
  await send(action, { ...rest, [field]: "Oak\u00a0100" });
  expect(place.given).toMatchObject([saved]);
});

it.each([
  ["English", english],
  ["Italian", italian],
])("says which field to type again, in %s", (_, messages) => {
  const words = FORMS.map(([, , , , to, named]) => {
    const key = `${to.includes("/quotes") ? "quotes" : "catalog"}.notice.invisible_${named}`;
    return (messages as Record<string, string>)[key];
  });
  expect(words).not.toContain(undefined);
  // The note of a quote and the one of an order are the same field.
  expect(new Set(words).size).toBe(FORMS.length - 1);
});

it("refuses the same marks in the numbers of a proposal", () => {
  const box = (discount: string, quantity: string, whole = "") =>
    boxInput(
      { discount: whole, lines: [{ kind: "a.b", data: {}, discount, quantity }] } as never,
      "en",
    );
  const problem = (work: () => unknown) => {
    try {
      work();
    } catch (error) {
      return proposalProblem(translator("en"), error);
    }
  };
  expect(box(" 12,5\u00a0", " 3 ").lines[0]).toMatchObject({ discountBps: 1250, quantity: 3 });
  for (const mark of ["\ufeff", "\u2028", "\u2029"]) {
    const discount = english["quotes.notice.invisible_discount"];
    expect(problem(() => box(`${mark}10`, "1"))).toBe(discount);
    expect(problem(() => box("", "1", `10${mark}`))).toBe(discount);
    expect(problem(() => box("", `1${mark}`))).toBe(english["quotes.proposal.numbers"]);
  }
});
