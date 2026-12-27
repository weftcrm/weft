// SPDX-License-Identifier: AGPL-3.0-only
// The two lists of "To collect": each turns its own pages, and one choice of the shop serves both.
import type { Receivables, Refunds } from "@weft/core";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";

const core = vi.hoisted(() => ({ receivables: vi.fn(), refunds: vi.fn() }));
vi.mock("next/headers", () => import("./fake-request"));
vi.mock("../app/contacts/read", () => ({ viewer: async () => ({ kind: "user", id: "person" }) }));
vi.mock("../lib/company", () => ({ instanceCompanyId: () => "company" }));
vi.mock("../lib/database", () => ({ businessPool: () => ({}) }));
vi.mock("@weft/core", async (original) => ({
  ...(await original<typeof import("@weft/core")>()),
  mayReadQuotes: async () => true,
  readReceivables: core.receivables,
  readRefunds: core.refunds,
}));

import ReceivablesPage from "../app/vendite/receivables/page";
import { resetFakeRequest } from "./fake-request";

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const [milano, torino, root, next] = [id(1), id(2), id(3), id(4)];
const at = "2026-12-26T08:09:10.123456+00:00";
const nothing: Receivables = {
  rows: [],
  next: null,
  totals: [],
  shops: [],
  partial: false,
  toVerify: { rows: [], next: null, count: 0 },
};
const none: Refunds = { rows: [], next: null, totals: [], shops: [] };
const row = {
  root,
  item: id(5),
  latest: id(6),
  number: "7",
  contact: id(7),
  name: "Anna Prova",
  net: "5000",
  currency: "EUR",
  at,
};

async function show(query: Record<string, string> = {}) {
  const page = renderToStaticMarkup(
    await ReceivablesPage({ searchParams: Promise.resolve(query) }),
  ).replaceAll("&amp;", "&");
  const links = [...page.matchAll(/<a href="(\/vendite\/receivables[^"]*)">([^<]*)/g)].map(
    ([, href, text]) => {
      const url = new URL(href as string, "https://crm.example.test");
      return { text, hash: url.hash, query: Object.fromEntries(url.searchParams) };
    },
  );
  const shops = [...page.matchAll(/<option value="([^"]*)"/g)].map(([, value]) => value);
  return { page, links, shops };
}

beforeEach(() => {
  resetFakeRequest({ cookie: "it" });
  core.receivables.mockResolvedValue(nothing);
  core.refunds.mockResolvedValue(none);
});

it("shows no list of the money to give back when there is none", async () => {
  const { page, links, shops } = await show();
  expect(page).not.toContain("data-refunds");
  expect(links).toEqual([]);
  expect(shops).toEqual([]);
});

it("turns the pages of one list and keeps the page of the other", async () => {
  core.receivables.mockResolvedValue({
    ...nothing,
    next: { root: next, day: "2026-05-04", due: null },
  });
  core.refunds.mockResolvedValue({ ...none, rows: [row], next: { root: next, at } });
  const first = await show();
  expect(first.page).toContain('class="contacts__pages"');
  expect(first.links).toEqual([
    { text: "Ordini successivi", hash: "", query: { after: next, day: "2026-05-04" } },
    { text: "Ordini successivi", hash: "#to-give-back", query: { refund: next, at } },
  ]);

  const place = { after: root, day: "2026-01-02", due: "2026-03-04" };
  const back = { refund: root, at };
  const both = await show({ shop: torino, ...place, ...back });
  expect(core.receivables.mock.lastCall?.[3]).toEqual({
    shop: torino,
    after: { root, day: "2026-01-02", due: "2026-03-04" },
    verify: null,
  });
  expect(core.refunds.mock.lastCall?.[3]).toEqual({ shop: torino, after: { root, at } });
  expect(both.links.map((link) => link.query)).toEqual([
    { shop: torino, ...back },
    { shop: torino, ...back, after: next, day: "2026-05-04" },
    { shop: torino, ...place },
    { shop: torino, ...place, refund: next, at },
  ]);
});

it("keeps the way back when the page of the money to give back is empty", async () => {
  const { page, links } = await show({ refund: root, at });
  expect(page).toContain("data-refunds");
  expect(links).toEqual([{ text: "Torna ai primi", hash: "#to-give-back", query: {} }]);
});

it("ignores a place in the list that nobody could have reached", async () => {
  for (const query of [
    { refund: root },
    { at },
    { refund: "x", at },
    { refund: root, at: "now()" },
    // A day that no calendar has: the database would refuse it, and hide both lists.
    { refund: root, at: "2026-02-31T10:00:00+00:00" },
    { refund: root, at: "0000-01-01T10:00:00+00:00" },
    { refund: root, at: "2026-02-28T10:00:00+99:00" },
    { after: root, day: "2026-02-31" },
    { after: root, day: "0000-01-01" },
    { after: root, day: "2026-02-28", due: "2026-02-31" },
    { after: root, day: "2026-02-28", due: "x" },
    { verify: root },
    { verify: root, since: "2026-02-31" },
    { verify: "x", since: "2026-02-28" },
  ]) {
    await show(query as Record<string, string>);
    expect(core.refunds.mock.lastCall?.[3], JSON.stringify(query)).toEqual({
      shop: null,
      after: null,
    });
    expect(core.receivables.mock.lastCall?.[3], JSON.stringify(query)).toEqual({
      shop: null,
      after: null,
      verify: null,
    });
  }
});

it("opens the page of a real day", async () => {
  await show({ after: root, day: "2028-02-29", due: "2028-03-31", refund: root, at });
  expect(core.receivables.mock.lastCall?.[3]).toEqual({
    shop: null,
    after: { root, day: "2028-02-29", due: "2028-03-31" },
    verify: null,
  });
  expect(core.refunds.mock.lastCall?.[3]).toEqual({ shop: null, after: { root, at } });
});

it("offers a shop that has only money to give back", async () => {
  core.receivables.mockResolvedValue({ ...nothing, shops: [{ id: torino, name: "Torino" }] });
  core.refunds.mockResolvedValue({
    ...none,
    rows: [row],
    shops: [
      { id: milano, name: "Milano" },
      { id: torino, name: "Torino" },
    ],
  });
  expect((await show()).shops).toEqual(["", milano, torino]);
});

it("shows both lists when an order with two currencies has no total", async () => {
  const mixed = {
    root: id(8),
    item: id(8),
    latest: id(8),
    number: "12",
    imported: true,
    shared: null,
    contact: id(7),
    name: "Anna Prova",
    total: null,
    net: "4200",
    currency: null,
    currencies: ["EUR", "USD"],
    day: "2019-10-10",
    due: null,
    late: false,
    plan: null,
  };
  core.receivables.mockResolvedValue({ ...nothing, rows: [mixed] });
  core.refunds.mockResolvedValue({ ...none, rows: [row] });
  const [collect = "", back = ""] = (await show()).page.split('id="to-give-back"');
  const cells = [...collect.matchAll(/<td data-label="([^"]*)">(.*?)<\/td>/g)].map(
    ([, name, cell]) => [name, cell?.replace(/<[^>]*>/g, "")],
  );
  expect(cells.slice(3, 6)).toEqual([
    ["Totale", "—"],
    ["Incassato", "—"],
    ["Residuo", "—"],
  ]);
  expect(collect).toContain("EUR, USD");
  expect(back).toContain("50,00 EUR");
});

it("keeps apart an imported order to collect and a cancelled one to give back", async () => {
  const due = {
    root: id(8),
    item: id(8),
    latest: id(8),
    number: null,
    label: "Archivio 12",
    taxesNotRecorded: true as const,
    imported: true,
    shared: null,
    contact: id(7),
    name: "Anna Prova",
    total: "125000",
    net: "0",
    currency: "EUR",
    day: "2019-10-10",
    due: null,
    late: false,
    plan: null,
  };
  const place = { after: id(8), day: "2019-10-10" };
  core.receivables.mockResolvedValue({
    ...nothing,
    rows: [due],
    next: { root: id(8), day: "2019-10-10", due: null },
    totals: [{ currency: "EUR", due: "125000", orders: 1 }],
  });
  core.refunds.mockResolvedValue({
    ...none,
    rows: [row],
    next: { root, at },
    totals: [{ currency: "EUR", net: "5000", orders: 1 }],
  });
  const words = {
    it: {
      name: "Archivio 12 (etichetta data all&#x27;importazione)",
      taxes: "Imposte non registrate",
      collect: "Da incassare 1250,00 EUR · ordini: 1",
      back: "Da restituire 50,00 EUR · ordini: 1",
    },
    en: {
      name: "Archivio 12 (label given at import)",
      taxes: "Taxes not recorded",
      collect: "To collect 1250.00 EUR · orders: 1",
      back: "To give back 50.00 EUR · orders: 1",
    },
  };
  for (const locale of ["it", "en"] as const) {
    resetFakeRequest({ cookie: locale });
    const say = words[locale];
    const { page, links } = await show();
    const [collect = "", back = ""] = page.split('id="to-give-back"');
    for (const text of [say.name, say.taxes, say.collect]) {
      expect(collect).toContain(text);
      expect(back).not.toContain(text);
    }
    expect(back).toContain(say.back);
    expect(collect).not.toContain(say.back);
    expect(collect).toContain(
      `href="/vendite/quotes?number=Archivio+12&history=${id(8)}#payments"`,
    );
    expect(back).toContain(`href="/vendite/quotes/${id(5)}?order=${id(6)}#payments"`);
    expect(links.map((link) => link.query)).toEqual([place, { refund: root, at }]);
  }
});

it("shows the balances to verify apart, without a sum or an amount due", async () => {
  const doubt = {
    root: id(8),
    item: id(8),
    latest: id(8),
    number: "12",
    imported: true,
    shared: null,
    contact: id(7),
    name: "Anna Prova",
    total: "125000",
    net: "30000",
    currency: "EUR",
    day: "2019-10-10",
  };
  const plain = { ...doubt, root: id(9), latest: id(9), number: "13", total: null, currency: null };
  core.receivables.mockResolvedValue({
    ...nothing,
    toVerify: {
      rows: [{ ...doubt, quote: true as const }, plain],
      next: { root: next, day: "2019-10-11" },
      count: 65,
    },
  });
  core.refunds.mockResolvedValue({ ...none, rows: [row], next: { root: next, at } });
  const place = { after: root, day: "2026-01-02" };
  for (const [locale, words] of Object.entries({
    it: [
      "Saldi da verificare",
      "Da verificare: 65",
      "Preventivo accettato, senza ordine",
      "1250,00 EUR",
      "300,00 EUR",
      "Totale non noto: il saldo non si può confermare.",
    ],
    en: [
      "Balances to verify",
      "To verify: 65",
      "Accepted quote, without an order",
      "1250.00 EUR",
      "300.00 EUR",
      "Total not known: the balance cannot be confirmed.",
    ],
  })) {
    resetFakeRequest({ cookie: locale });
    const { page, links } = await show({ ...place, verify: root, since: "2019-10-10" });
    const [before = "", rest = ""] = page.split('id="to-verify"');
    const [section = ""] = rest.split('id="to-give-back"');
    for (const word of words) {
      expect(section).toContain(word);
      expect(before).not.toContain(word);
    }
    // What is left is not known, so no page works it out.
    expect(page).not.toMatch(/950[.,]00/);
    expect(section).toContain(`href="/vendite/quotes?number=12&history=${id(8)}#payments"`);
    const here = { verify: root, since: "2019-10-10" };
    expect(links.map(({ hash, query }) => ({ hash, query }))).toEqual([
      { hash: "", query: here },
      { hash: "#to-verify", query: place },
      { hash: "#to-verify", query: { ...place, verify: next, since: "2019-10-11" } },
      { hash: "#to-give-back", query: { ...place, ...here, refund: next, at } },
    ]);
  }
  expect(core.receivables.mock.lastCall?.[3]).toMatchObject({
    verify: { root, day: "2019-10-10" },
  });
});

it("shows no list of the balances to verify when there is none", async () => {
  expect((await show()).page).not.toContain("data-to-verify");
});
