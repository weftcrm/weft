// SPDX-License-Identifier: AGPL-3.0-only

import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
// A synthetic tax pack with no breakdown. No such pack is installed by the release.
import { admitContentValue } from "@weft/license-check";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { loadShippedMigrations, migrate } from "../../src/admin.ts";
import { asViewer } from "../../src/contacts.ts";
import {
  addQuoteLine,
  BUSINESS_ROLE,
  cancelOrder,
  changeQuoteRule,
  checkRegime,
  createContact,
  createOrder,
  createOwner,
  createPriceList,
  createProduct,
  createQuote,
  createSite,
  createVariant,
  type Discount,
  discountQuote,
  discountQuoteLine,
  importPrices,
  installOfficialPlugin,
  issueInstallCode,
  listPrices,
  listTaxRegimes,
  MIGRATOR_ROLE,
  personRights,
  postPayment,
  priceQuoteLine,
  type QuoteLineInput,
  QuoteLineRefusedError,
  RUNTIME_ROLE,
  readOrder,
  readOrderCancellation,
  readPayments,
  readQuoteDocument,
  readReceivables,
  readRecordHistory,
  readTaxLine,
  readTaxReadiness,
  reviseOrder,
  reviseQuote,
  selectRegime,
  setPersonSites,
  setPrice,
  setSurcharge,
  undoHistory,
  VENDITE_ID,
  withCompany,
} from "../../src/index.ts";
import * as gate from "../../src/plugin-runner/gate.ts";
import {
  loadPrintFonts,
  loadPrintTemplate,
  printContent,
  renderQuotePdf,
} from "../../src/print.ts";
import { printInputOf, signedPrintInput } from "../../src/quote-print.ts";
import {
  createTestDatabase,
  openFullSession,
  type TestDatabase,
  type WebActor,
} from "../../src/testing.ts";
import { acceptQuoteFixture } from "../paper-fixture.ts";
import { fyDocument, included, installIncluded } from "./included-pack.ts";
import { applyMutant } from "./record-permission.mutants.ts";
import { INCLUDED_MUTANTS } from "./tax-included.mutants.ts";

const COMPANY = randomUUID();
const PRODUCT = "vendite.product";
const NOTE = "vendite.note";
let database: TestDatabase;
let business: pg.Pool;
let runtime: pg.Pool;
let admin: pg.Client;
let files: string;
let owner: WebActor;
let anna: string;
let milano: string;
/** A price with tax inside and one without. */
let gross: string;
let net: string;
const hash = async () => "hash-of-a-fixture-password";
const signedIn = async (id: string): Promise<WebActor> => ({
  kind: "user",
  id,
  credential: { kind: "web", session: await openFullSession(database, id) },
});
const sql = async <Row extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await admin.query<Row>(text, values)).rows;
/** "done", or the problem of the refusal, or the name of the error. */
const outcome = (call: Promise<unknown>) =>
  call.then(
    () => "done",
    (error: unknown) =>
      error instanceof QuoteLineRefusedError ? error.problem : (error as Error).name,
  );
const collect = async (quote: string) => {
  const page = await readReceivables(business, COMPANY, owner, { shop: null, after: null });
  return page.rows.find((row) => row.item === quote)?.total;
};
const balance = async (quote: string) => {
  const view = await readPayments(business, COMPANY, owner, quote);
  return { total: view?.total, net: view?.net };
};
const pay = (quote: string, data: Parameters<typeof postPayment>[5]) =>
  postPayment(business, COMPANY, owner, quote, randomUUID(), data);
const received = (revision: string, amount: string) =>
  ({
    kind: "receipt",
    account: null,
    revision,
    amount,
    means: "cash",
    paidOn: "2026-07-01",
    confirmed: true,
  }) as const;
const document = async (quote: string, person = owner) => {
  const found = await readQuoteDocument(business, COMPANY, person, quote);
  if (!found?.totals) throw new Error("no totals");
  return { ...found, totals: found.totals };
};
const line = (own: Partial<QuoteLineInput>): QuoteLineInput => ({
  kind: PRODUCT,
  priceId: gross,
  category: "standard",
  body: "Sedia",
  quantity: 1,
  ...own,
});
const freeLine = (minor: bigint, more: Partial<QuoteLineInput> = {}) =>
  line({ kind: NOTE, priceId: null, body: "Consegna", own: { minor }, vatIncluded: true, ...more });
const draft = (discount = 0) =>
  createQuote(business, COMPANY, owner, anna, "Preventivo", null, discount);
const add = (quote: string, input: QuoteLineInput, person = owner) =>
  addQuoteLine(business, COMPANY, person, quote, input);
type Set = Discount & { pay?: bigint; zeroConfirmed?: boolean; seen?: bigint };
/** The discount of the document and the amount to pay, over the total that the page shows. */
const whole = async (quote: string, { pay, seen, ...set }: Set, person = owner) =>
  discountQuote(business, COMPANY, person, quote, {
    ...set,
    payMinor: pay,
    seenMinor: String(seen ?? (await document(quote)).totals.payableMinor),
  });
/** The discount of one line, over the one that the page shows. */
async function ofLine(
  quote: string,
  id: string,
  set: Discount & { zeroConfirmed?: boolean },
  person = owner,
) {
  const money = (await document(quote)).lines.find((one) => one.id === id)?.money;
  const seen = { bps: money?.discountBps, minor: money?.discountMinor ?? null };
  return discountQuoteLine(business, COMPANY, person, quote, { id, seen, ...set });
}
const history = async (quote: string) =>
  (await readRecordHistory(business, COMPANY, owner, "quote", quote, null))?.rows ?? [];
/** What the owner sees. */
const said = (name: string, quote: string) =>
  asViewer(business, COMPANY, owner, async (client) => {
    const { rows } = await client.query(`select weft.${name}($1) as value`, [quote]);
    return rows[0]?.value;
  });
async function ordered(quote: string) {
  async function* upload() {
    yield Buffer.from(
      '--sheet\r\nContent-Disposition: form-data; name="file"; filename="signed.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.7\nsigned sheet\r\n--sheet--\r\n',
    );
  }
  const form = "multipart/form-data; boundary=sheet";
  await acceptQuoteFixture(runtime, business, COMPANY, owner, quote, upload(), form, files, null);
  return createOrder(business, COMPANY, owner, quote);
}

const choose = (regime: string) => selectRegime(business, COMPANY, owner, regime);
beforeAll(async () => {
  database = await createTestDatabase({ migrate: false });
  const migrator = await database.connect(MIGRATOR_ROLE);
  const shipped = await loadShippedMigrations();
  const prior = shipped.findIndex((m) => m.name === "0176_tax_included_regime");
  await migrate(migrator, shipped.slice(0, prior));
  business = database.pool(BUSINESS_ROLE);
  runtime = database.pool(RUNTIME_ROLE);
  admin = await database.connect("admin");

  await withCompany(runtime, COMPANY, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [COMPANY]),
  );
  const code = await issueInstallCode(runtime, COMPANY);
  owner = await signedIn(
    await createOwner(runtime, COMPANY, { code, name: "Paolo", email: "paolo@example.test" }, hash),
  );
  milano = await createSite(business, COMPANY, owner, "Milano");

  await setPersonSites(business, COMPANY, owner, owner.id, [milano]);

  vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  await installOfficialPlugin(business, COMPANY, owner, "com.weft.tax-it");

  await installOfficialPlugin(business, COMPANY, owner, VENDITE_ID);
  await selectRegime(business, COMPANY, owner, "it");
  files = await mkdtemp(path.join(tmpdir(), "weft-tax-included-"));
  const product = await createProduct(business, COMPANY, owner, "Sedia");
  const variant = await createVariant(business, COMPANY, owner, product, "Rovere");
  const inside = await createPriceList(business, COMPANY, owner, "Privati", "EUR", true);
  const outside = await createPriceList(business, COMPANY, owner, "Aziende", "EUR", false);
  await setPrice(business, COMPANY, owner, inside, variant, 10_001n);
  await setPrice(business, COMPANY, owner, outside, variant, 8_333n);
  const prices = await listPrices(business, COMPANY, owner);
  gross = prices.find((row) => row.priceListId === inside)?.id as string;
  net = prices.find((row) => row.priceListId === outside)?.id as string;
  anna = await createContact(business, COMPANY, owner, {
    kind: "person",
    name: "Anna Bianchi",
    siteId: milano,
  });

  // New readers on 0175 and the queries of older readers on 0176 must agree on existing packs.
  const regimes = await listTaxRegimes(business, COMPANY, owner);
  const oldQuery = async () =>
    asViewer(
      business,
      COMPANY,
      owner,
      async (c) =>
        (
          await c.query(
            "select regime_id, plugin_id, mark, state, verified, selected from weft.tax_regimes()",
          )
        ).rows,
    );
  const oldRows = await oldQuery();
  const split = await draft();
  await add(split, line({}));
  const before = await said("quote_print_source", split);
  await migrate(migrator, shipped);
  expect(await oldQuery()).toEqual(oldRows);
  expect(await listTaxRegimes(business, COMPANY, owner)).toEqual(regimes);
  expect(await said("quote_print_source", split)).toEqual(before);
  await applyMutant(admin, INCLUDED_MUTANTS, process.env.WEFT_RECORD_MUTANT);
  await installIncluded(business, COMPANY, owner);
  await choose("fy");
  expect(await readTaxReadiness(business, COMPANY, owner)).toBe("unverified");
  await checkRegime(business, COMPANY, owner, "com.example.tax-fy");
  expect(await readTaxReadiness(business, COMPANY, owner)).toBe("ready");
});
beforeEach(async () => {
  await choose("fy");
  await changeQuoteRule(business, COMPANY, owner, "after_tax");
});
afterAll(async () => {
  vi.restoreAllMocks();
  await database?.drop();
  if (files) await rm(files, { recursive: true, force: true });
});
it("admits only empty arrays for included prices in both validators", async () => {
  const split = fyDocument(500, "2000-01-01");
  for (const pack of [included, split, { ...split, mode: "split" }]) {
    expect(admitContentValue(pack, "regime.json")).toBeUndefined();
    expect(
      (await sql("select weft.tax_regime_problem($1) problem", [pack]))[0]?.problem,
    ).toBeNull();
  }
  for (const pack of [
    { ...included, mode: null },
    { ...included, mode: "split" },
    { ...split, mode: "unknown" },
    { ...included, rates: split.rates },
    { ...included, categories: split.categories },
  ]) {
    expect(admitContentValue(pack, "regime.json")).toBeTruthy();
    expect(
      (await sql("select weft.tax_regime_problem($1) problem", [pack]))[0]?.problem,
      "invalid pack",
    ).toBe("invalid");
  }
});
it("keeps an included price without inventing a rate", async () => {
  expect(await listTaxRegimes(business, COMPANY, owner)).toContainEqual(
    expect.objectContaining({ selected: true, mode: "included_only" }),
  );
  expect(await readTaxLine(business, COMPANY, owner, 123n, true), "preview").toEqual({
    code: "ready",
    netMinor: null,
    vatMinor: null,
    grossMinor: 123n,
  });
  expect(
    (await readTaxLine(business, COMPANY, owner, 123n, false, "standard")).code,
    "net preview",
  ).toBe("invalid");
  const q = await draft();
  const id = await add(q, line({ discountBps: 1000, quantity: 2 }));
  await add(q, { kind: NOTE, priceId: null, body: "Trasporto", quantity: 1, own: { minor: 801n } });
  expect((await document(q)).tax).toMatchObject({ mode: "included_only", categories: [] });
  expect(
    await sql(
      "select category,rate_bps,net_minor,vat_minor,vat_included,gross_minor from weft.quote_lines where id=$1",
      [id],
    ),
  ).toEqual([
    {
      category: null,
      rate_bps: null,
      net_minor: null,
      vat_minor: null,
      vat_included: true,
      gross_minor: "18002",
    },
  ]);
  expect(
    await sql(
      "select category from weft.quote_line_facts where quote_id=$1 and category is not null",
      [q],
    ),
  ).toEqual([]);
  const invalid = (set: string) =>
    sql(`update weft.quote_lines set ${set} where id=$1`, [id]).then(
      () => false,
      (e) => e.code === "23514",
    );
  expect(await invalid("rate_bps=0"), "partial split").toBe(true);
  expect(await invalid("vat_included=false"), "included flag").toBe(true);
  expect(
    await invalid("category='standard',rate_bps=0,net_minor=gross_minor,vat_minor=0"),
    "whole split",
  ).toBe(true);
  expect((await document(q)).totals).toEqual({ grossMinor: 18803n, payableMinor: 18803n });
});
it("rejects a tax category even on an unpriced note and its history", async () => {
  const quote = await draft();
  const note = await add(quote, { kind: NOTE, priceId: null, body: "Note", quantity: 1 });
  await expect(
    sql("update weft.quote_lines set category='standard' where id=$1", [note]),
  ).rejects.toMatchObject({ code: "23514" });
  const inserted = await sql(
    `insert into weft.quote_line_facts(company_id,id,quote_id,line_id,op,kind,body,quantity,category)
     values($1,$2,$3,$4,'added','vendite.note','Note',1,'standard')`,
    [COMPANY, randomUUID(), quote, note],
  ).then(
    () => "accepted",
    (error) => error.code,
  );
  expect(inserted, "unpriced history").toBe("23514");
});

it("refuses a list without tax from a file, a form and an old catalogue", async () => {
  const data = Buffer.from(
    JSON.stringify({
      list: { name: "New", currency: "EUR", vatIncluded: false },
      rows: [{ product: "A", variant: "B", cents: 100 }],
    }),
  );
  expect(await importPrices(business, COMPANY, owner, data)).toMatchObject({
    status: "refused",
    findings: { refused: [{ field: "list", code: "tax_included", rows: [] }] },
  });
  expect(
    await outcome(createPriceList(business, COMPANY, owner, "New", "EUR", false)),
    "new list",
  ).toBe("CatalogInputError");
  const q = await draft();
  expect(await outcome(add(q, line({ priceId: net }))), "old list").toBe("tax_included");
  expect(await outcome(add(q, freeLine(800n, { vatIncluded: false })))).toBe("tax_included");
});
it("discounts and rounds the gross, with no tax in the print, signature or export", async () => {
  const q = await draft(1000);
  await add(q, line({}));
  expect((await document(q)).totals).toEqual({ grossMinor: 10001n, payableMinor: 9001n });
  await whole(q, { minor: 200n, pay: 9800n });
  const source = await said("quote_print_source", q);
  expect(JSON.stringify(source)).not.toMatch(/rateBps|netMinor|vatMinor|taxesNotRecorded/);
  expect((await document(q)).totals, "payable").toEqual({
    grossMinor: 10001n,
    payableMinor: 9800n,
    roundingMinor: 1n,
    discountedRates: [],
  });
  const template = await loadPrintTemplate(),
    fonts = await loadPrintFonts();
  for (const lang of ["en", "it"] as const) {
    const input = printInputOf(source, lang);
    const signed = signedPrintInput(source, lang);
    const content = printContent(template, input);
    expect(content.columns.vat).toBe("");
    expect(content.lines[0]?.vat).toBeNull();
    expect(content.sums?.heading).toBe(lang === "it" ? "Imposte incluse" : "Taxes included");
    expect(content.sums?.rows).toHaveLength(4);
    expect(JSON.stringify(content)).not.toMatch(/0%|taxable|imponibile|aliquot|tax rates/i);
    expect(await renderQuotePdf(template, fonts, input)).toEqual(
      await renderQuotePdf(template, fonts, signed),
    );
  }
  const bruno = await createContact(business, COMPANY, owner, {
    kind: "person",
    name: "Bruno",
    siteId: milano,
  });
  const other = await createQuote(business, COMPANY, owner, bruno, "Export", null);
  await add(other, line({}));
  await ordered(other);
  const exported = JSON.stringify(await personRights(business, COMPANY, owner, bruno, "export"));
  expect(exported).toContain("included_only");
  expect(exported, "export").not.toMatch(
    /rate_bps|net_minor|vat_minor|rateBps|netMinor|vatMinor|taxesNotRecorded/,
  );
});
it("shares a fixed discount across included lines and undoes a price after switching", async () => {
  await changeQuoteRule(business, COMPANY, owner, "before_tax");
  const q = await draft(500);
  const id = await add(q, line({}));
  await add(q, line({ quantity: 2 }));
  expect((await document(q)).totals.payableMinor).toBe(28503n);
  await ofLine(q, id, { minor: 1n });
  await whole(q, { minor: 3n, pay: 29997n });
  const start = await document(q);
  expect(
    start.lines.map((l) => l.money?.grossMinor),
    "parts",
  ).toEqual(["9999", "20000"]);
  await choose("it");
  await priceQuoteLine(business, COMPANY, owner, q, {
    id,
    seenMinor: "10001",
    own: { minor: 12345n },
  });
  const [last] = await history(q);
  await undoHistory(business, COMPANY, owner, "quote", q, last?.id ?? "");
  expect((await document(q)).lines).toEqual(start.lines);
  expect(await outcome(reviseQuote(business, COMPANY, owner, q)), "no guessed category").toBe(
    "tax_mode",
  );
  await choose("fy");
  const revised = await reviseQuote(business, COMPANY, owner, q);
  expect((await document(revised)).totals).toEqual((await document(q)).totals);
});
it("drops a split only for an included list on a fresh revision", async () => {
  await choose("it");
  const one = await draft(),
    two = await draft();
  await add(one, line({}));
  await add(two, line({ priceId: net }));
  const was = await document(one);
  await choose("fy");
  const next = await reviseQuote(business, COMPANY, owner, one);
  expect(await document(one)).toEqual(was);
  expect((await document(next)).totals).toEqual({ grossMinor: 10001n, payableMinor: 10001n });
  expect(await outcome(reviseQuote(business, COMPANY, owner, two))).toBe("tax_included");
});
it("uses the frozen total for a plan, receipts, collection and cancellation", async () => {
  const q = await draft();
  await add(q, line({}));
  await whole(q, { minor: 1n, pay: 9900n });
  const order = await ordered(q);
  await pay(q, { kind: "plan", revision: order, count: 3, firstDue: null, confirmed: true });
  expect(
    (await readPayments(business, COMPANY, owner, q))?.events.find((e) => e.kind === "plan")
      ?.amount,
  ).toBe("9900");
  await pay(q, received(order, "100"));
  expect(await balance(q)).toEqual({ total: "9900", net: "100" });
  expect(await collect(q)).toBe("9900");
  const seen = (await readOrderCancellation(business, COMPANY, owner, q))?.seen;
  await cancelOrder(business, COMPANY, owner, q, { seen: seen ?? "", reason: "Customer request" });
  expect((await readOrder(business, COMPANY, owner, q))?.document?.totals?.payableMinor).toBe(
    9900n,
  );
});
it("keeps a line discount under the none rule and rejects a split in the order copy", async () => {
  await changeQuoteRule(business, COMPANY, owner, "none");
  const q = await draft();
  await add(q, line({ discountBps: 1000 }));
  await ordered(q);
  expect((await readOrder(business, COMPANY, owner, q))?.document?.totals).toEqual({
    grossMinor: 9001n,
    payableMinor: 9001n,
  });
  // Exercise the CHECK independently of the trigger that makes every order immutable.
  await sql("begin");
  try {
    await sql("set local session_replication_role = replica");
    await expect(
      sql(
        "update weft.order_revisions set document=jsonb_set(document,'{lines,0,money,rateBps}','0') where quote_id=$1",
        [q],
      ),
    ).rejects.toMatchObject({ code: "23514", constraint: "included_document" });
  } finally {
    await sql("rollback");
  }
});

it("keeps the original split when removing a line under an included regime", async () => {
  await choose("it");
  const q = await draft();
  const id = await add(q, line({}));
  await add(q, line({}));
  const first = await ordered(q);
  await choose("fy");
  expect(await outcome(reviseOrder(business, COMPANY, owner, q, first, line({})))).toBe("tax_mode");
  await reviseOrder(business, COMPANY, owner, q, first, { remove: id });
  const doc = (await readOrder(business, COMPANY, owner, q))?.document;
  expect(doc?.totals?.vatMinor).toBeGreaterThan(0n);
  expect(doc?.totals?.grossMinor).toBe(10001n);
});

it("allows removals across modes and refuses additions", async () => {
  const q = await draft();
  await add(q, line({}));
  const first = await ordered(q);
  const next = await reviseOrder(business, COMPANY, owner, q, first, line({}));
  const doc = (await readOrder(business, COMPANY, owner, q))?.document;
  expect(doc?.totals).toEqual({ grossMinor: 20002n, payableMinor: 20002n });
  await choose("it");
  expect(
    await outcome(reviseOrder(business, COMPANY, owner, q, next, line({}))),
    "mixed order",
  ).toBe("tax_mode");
  await reviseOrder(business, COMPANY, owner, q, next, { remove: doc?.lines[1]?.id ?? "" });
  expect((await readOrder(business, COMPANY, owner, q))?.document?.totals).toEqual({
    grossMinor: 10001n,
    payableMinor: 10001n,
  });
});
it("requires confirmation before a discount takes everything", async () => {
  const q = await draft();
  await add(q, line({}));
  expect(await outcome(whole(q, { minor: 10001n }))).toBe("total_zero");
  await whole(q, { minor: 10001n, zeroConfirmed: true });
  expect((await document(q)).totals.payableMinor).toBe(0n);
});

it("prints the actual custom size and discounts the included price", async () => {
  const price = (await listPrices(business, COMPANY, owner)).find((p) => p.id === gross);
  if (!price) throw new Error("Missing price");
  await setSurcharge(business, COMPANY, owner, {
    priceListId: price.priceListId,
    group: "tables",
    name: "Tables",
    bps: 2000,
  });
  const quote = await draft();
  await add(
    quote,
    line({
      body: "Tavolo",
      custom: { size: "90 × 75 cm", language: "it", group: "tables" },
      discountMinor: 101n,
    }),
  );
  expect((await document(quote)).totals.payableMinor).toEqual(11900n);
  const source = await said("quote_print_source", quote);
  const content = printContent(await loadPrintTemplate(), printInputOf(source, "it"));
  expect(JSON.stringify(content.lines)).toContain("misura fuori serie 90 × 75 cm");
  expect(JSON.stringify(source)).not.toMatch(/surcharge|base_minor|rateBps/);
});
