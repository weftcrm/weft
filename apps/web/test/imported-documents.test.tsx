// SPDX-License-Identifier: AGPL-3.0-only
// The pages of the imported documents, with the real components and invented rows.
import type { PaymentView, Receivable } from "@weft/core";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { translator } from "../i18n/translate";

const locale = vi.hoisted(() => ({ now: "it" as "it" | "en" }));
const core = vi.hoisted(() => ({
  rows: [] as unknown[],
  sale: {} as unknown,
  paid: {} as unknown,
}));
const ORDER = "00000000-0000-4000-8000-000000000001";
vi.mock("@weft/core", async (original) => ({
  ...(await original<typeof import("@weft/core")>()),
  listSalesRevisions: async () => [
    { id: ORDER, kind: "order", number: null, label: "Archive 12", revision: 1 },
  ],
  readSalesRevision: async () => core.sale,
  readPayments: async () => core.paid,
  mayReadQuotes: async () => true,
  readRefunds: async () => ({ rows: [], next: null, totals: [], shops: [] }),
  readReceivables: async () => ({
    rows: core.rows,
    next: null,
    totals: [],
    shops: [],
    partial: false,
  }),
}));
vi.mock("../i18n/request", () => ({
  requestLocale: async () => locale.now,
  requestTranslator: async () => translator(locale.now),
}));
vi.mock("../app/contacts/read", () => ({ viewer: async () => ({ kind: "user", id: "person" }) }));
vi.mock("../lib/database", () => ({ businessPool: () => ({}), pluginHostPool: () => undefined }));
vi.mock("../lib/company", () => ({ instanceCompanyId: () => "fixture" }));
vi.mock("../app/vendite/quotes/available", () => ({
  quotesWhenReady: async () => ({
    quotes: [],
    deals: [],
    canCreate: false,
    rule: null,
    canRead: true,
    writable: true,
  }),
}));

import QuotesPage from "../app/vendite/quotes/page";
import ReceivablesPage from "../app/vendite/receivables/page";

const paid = {
  lineage: ORDER,
  latest: ORDER,
  number: null,
  label: "Archive 12",
  total: null,
  currency: null,
  currencies: ["EUR", "USD"],
  net: "50000",
  editable: false,
  historical: true,
  owner: false,
  today: "2026-03-04",
  contact: null,
  shared: null,
  source: null,
  accounts: [],
  events: [],
} satisfies PaymentView;
core.sale = {
  kind: "order",
  authorNotRecorded: true,
  document: {
    company: { name: "Workshop", details: "" },
    contact: "Anna Bianchi",
    terms: "",
    label: "Archive 12",
    date: "2019-10-10",
    title: "Table",
    revision: 1,
    lines: [{ id: "one", text: "Table", quantity: 1, extensions: [], money: null }],
    money: { currency: "USD", payableMinor: "150000", taxesNotRecorded: true },
  },
};
core.paid = paid;

it("filters by number or label, with the buttons and the list of the rest of Sales", async () => {
  for (const [language, field, filter, copy] of [
    ["it", "Numero o etichetta", "Filtra", "Scarica copia PDF"],
    ["en", "Number or label", "Filter", "Download PDF copy"],
  ] as const) {
    locale.now = language;
    const html = renderToStaticMarkup(
      await QuotesPage({ searchParams: Promise.resolve({ history: ORDER }) }),
    );
    expect(html).toContain(field);
    for (const label of [filter, copy])
      expect(html).toContain(`<button type="submit" class="button">${label}</button>`);
    expect(html).toMatch(/<ul class="list"><li class="list__item"><a class="list__title"/);
  }
});

it("says that the revisions of an order have two currencies, and shows no sum of them", async () => {
  const row = {
    root: ORDER,
    item: ORDER,
    latest: ORDER,
    number: null,
    label: "Archive 12",
    imported: true,
    shared: null,
    contact: null,
    name: null,
    total: "150000",
    net: "50000",
    currency: null,
    currencies: ["EUR", "USD"],
    day: "2019-10-10",
    due: null,
    late: false,
    plan: null,
  } satisfies Receivable;
  core.rows = [row];
  for (const language of ["it", "en"] as const) {
    locale.now = language;
    const list = renderToStaticMarkup(await ReceivablesPage({}));
    expect(list, "to collect").toContain("EUR, USD");
    expect(list, "to collect").not.toMatch(/500[.,]00/);
    const page = renderToStaticMarkup(
      await QuotesPage({ searchParams: Promise.resolve({ history: ORDER }) }),
    );
    expect(page, "payments").toMatch(/data-currencies="">[^<]*EUR, USD/);
    expect(page.split("data-currencies")[1], "payments").not.toContain("<form data-movement");
  }
});

it("says why a balance in a currency without cents takes no money, and shows it as before", async () => {
  const { currencies: _two, ...one } = paid;
  core.paid = {
    ...one,
    total: "150000",
    currency: "JPY",
    currencyWithoutCents: "JPY",
  } satisfies PaymentView;
  for (const [language, why, amount] of [
    ["it", "una valuta che Weft non conta in centesimi", "500,00 JPY"],
    ["en", "a currency that Weft does not count in cents", "500.00 JPY"],
  ] as const) {
    locale.now = language;
    const page = renderToStaticMarkup(
      await QuotesPage({ searchParams: Promise.resolve({ history: ORDER }) }),
    );
    expect(page).toContain(amount);
    expect(page).toContain(why);
    expect(page.split("data-without-cents")[1]).not.toContain("<form data-movement");
  }
});
