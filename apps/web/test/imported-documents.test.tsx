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
  readOrderCancellation: async () => null,
  mayReadQuotes: async () => true,
  readRefunds: async () => ({ rows: [], next: null, totals: [], shops: [] }),
  readReceivables: async () => ({
    rows: core.rows,
    next: null,
    totals: [],
    shops: [],
    partial: false,
    toVerify: { rows: [], next: null, count: 0 },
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

it("shows only the returned originals with their revision and a download", async () => {
  const sale = core.sale;
  const render = async () =>
    renderToStaticMarkup(await QuotesPage({ searchParams: Promise.resolve({ history: ORDER }) }));
  try {
    locale.now = "en";
    expect(await render()).not.toContain("Original files");
    core.sale = {
      ...(sale as object),
      originals: [
        {
          id: "file",
          revision: 1,
          date: "2020-03-04",
          name: "record.pdf",
          authorNotRecorded: true,
        },
      ],
    };
    const page = await render();
    expect(page).toContain("Download · record.pdf");
    expect(page).toContain('action="/files/c/download"');
    expect(page).toContain("3/4/2020 · Author not recorded");
  } finally {
    core.sale = sale;
  }
});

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

it("says what nobody knows of an imported payment, and never the day of the record", async () => {
  const { currencies: _two, ...one } = paid;
  const entry = {
    number: null,
    label: "Archive 12",
    revisionNumber: 1,
    revision: ORDER,
    author: null,
    count: null,
    firstDue: null,
    account: null,
    date: "2017-05-06T10:00:00Z",
    means: null,
    paidOn: null,
    movement: null,
    reason: null,
  };
  const unknown = { ...entry, dateNotRecorded: true, authorNotRecorded: true } as const;
  core.paid = {
    ...one,
    total: "150000",
    currency: "EUR",
    net: "60000",
    balance: "to_verify",
    editable: true,
    contact: ORDER,
    accounts: [{ id: "bank", details: "Sample Bank 123", active: true }],
    events: [
      { ...unknown, id: "one", kind: "receipt", amount: "50000" },
      { ...unknown, id: "two", kind: "reversal", amount: "10000", movement: "one" },
      { ...entry, id: "three", kind: "unverified", amount: null, authorNotRecorded: true },
      {
        ...entry,
        id: "four",
        kind: "confirmation",
        amount: "20000",
        paid: "60000",
        author: "Marta",
        means: "transfer",
        paidOn: "2018-01-02",
        imported: true,
      },
      { ...entry, id: "five", kind: "withdrawal", amount: "20000", movement: "four" },
    ],
  } satisfies PaymentView;
  const read = async () => {
    const page = renderToStaticMarkup(
      await QuotesPage({ searchParams: Promise.resolve({ history: ORDER }) }),
    );
    const section = page.split('id="payments"')[1] ?? "";
    const list = section.slice(section.indexOf("<ol>"), section.indexOf("</ol>"));
    const lines = [...list.matchAll(/<li[^>]*>(.*?)<\/li>/g)].map(([, line]) =>
      line?.replace(/<[^>]*>/g, "").replace(/\s+/g, " "),
    );
    return { section, lines };
  };
  for (const [language, words] of [
    [
      "it",
      [
        /^data non nota · Incasso 500,00 EUR · mezzo non registrato .* · Autore non registrato$/,
        /^data non nota · Storno 100,00 EUR .* · storna un incasso di data non nota, 500,00 EUR /,
        /^0?6\/0?5\/2017 · Saldo da verificare, detto dall’importazione /,
        /^0?6\/0?5\/2017 · Saldo confermato: pagato in tutto 600,00 EUR · di cui aggiunti qui 200,00 EUR · pagato il 0?2\/0?1\/2018 · Bonifico · dichiarato all’importazione .* · Marta$/,
        /^0?6\/0?5\/2017 · Conferma del saldo stornata · era del 0?6\/0?5\/2017, pagato in tutto 600,00 EUR /,
      ],
    ],
    [
      "en",
      [
        /^date not known · Payment 500\.00 EUR · means not recorded .* · Author not recorded$/,
        /^date not known · Reversal 100\.00 EUR .* · reverses a payment of unknown date, 500\.00 EUR /,
        /^5\/6\/2017 · Balance to verify, said by the import /,
        /^5\/6\/2017 · Balance confirmed: paid in all 600\.00 EUR · of which added here 200\.00 EUR · paid on 1\/2\/2018 · Bank transfer · declared at import .* · Marta$/,
        /^5\/6\/2017 · Confirmation of the balance reversed · it was of 5\/6\/2017, paid in all 600\.00 EUR /,
      ],
    ],
  ] as const) {
    locale.now = language;
    const { section, lines } = await read();
    expect(lines).toHaveLength(words.length);
    for (const [index, line] of words.entries()) expect(lines[index]).toMatch(line);
    expect(lines.slice(0, 2).join()).not.toContain("2017");
    // No balance due, no new payment and no copy that asks for one.
    expect(section).not.toMatch(/900[.,]00/);
    expect(section).toContain("data-confirm-balance");
    expect(section).not.toContain('value="receipt"');
    expect(section).not.toContain("data-bank-copy");
  }
  core.paid = {
    ...(core.paid as PaymentView),
    total: null,
    currency: null,
    editable: false,
    contact: null,
  } satisfies PaymentView;
  const { section } = await read();
  expect(section).toMatch(/data-to-verify="">[^<]*its balance cannot be confirmed/);
  expect(section).not.toContain("data-confirm-balance");
});

it("keeps the original and names the unknown amount without asking for confirmation", async () => {
  core.paid = {
    ...paid,
    currencies: undefined,
    currency: "EUR",
    net: "0",
    total: "0",
    unknown: true,
    cancelled: true,
    cancellation: {
      by: "Marta",
      at: "2026-03-04T10:00:00Z",
      reason: "Never delivered",
      suppliers: [],
    },
  };
  for (const language of ["en", "it"] as const) {
    locale.now = language;
    const page = renderToStaticMarkup(
      await QuotesPage({ searchParams: Promise.resolve({ history: ORDER }) }),
    );
    expect(page).toContain("Never delivered");
    expect(page).toContain(translator(language)("payment.unknown"));
    expect(page).not.toMatch(
      /data-confirm-balance|data-order-refund|data-to-verify|data-reopen-balance/,
    );
  }
});
