// SPDX-License-Identifier: AGPL-3.0-only

// The cancellation of an order against a real database (migration order cancellation): who may do
// it, what stops with it, the money that is still to give back, and what happens when somebody else
// acts at the same moment.
//
// Only invented people of "Bottega Esempio" appear, at example.test.
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { asViewer } from "../../src/contacts.ts";
import {
  AFTER_SALES,
  addQuoteLine,
  BUSINESS_ROLE,
  cancelOrder,
  changeAfterSales,
  changeDeliveryDays,
  closeImportSession,
  createContact,
  createDeal,
  createOrder,
  createOwner,
  createPerson,
  createPriceList,
  createProduct,
  createQuote,
  createSite,
  createVariant,
  importAfterSales,
  importAgenda,
  importSalesRevision,
  installOfficialPlugin,
  issueInstallCode,
  listDeals,
  listPrices,
  listQuotes,
  type OrderCancelError,
  openImportSession,
  type PaymentInput,
  personRights,
  postPayment,
  type RefundCursor,
  type Refunds,
  RUNTIME_ROLE,
  readAfterSales,
  readOrder,
  readOrderCancellation,
  readPayments,
  readReceivables,
  readRecordHistory,
  readRefunds,
  readRoles,
  reviseOrder,
  selectRegime,
  setPersonRoles,
  setPersonSites,
  setPrice,
  VENDITE_ID,
  withCompany,
} from "../../src/index.ts";
import * as gate from "../../src/plugin-runner/gate.ts";
import {
  createTestDatabase,
  openFullSession,
  sampleSalesRevision,
  type TestDatabase,
  type WebActor,
} from "../../src/testing.ts";
import { acceptQuoteFixture } from "../paper-fixture.ts";
import { ORDER_CANCEL_MUTANTS } from "./order-cancel.mutants.ts";
import { applyMutant } from "./record-permission.mutants.ts";

// These limits only end a test that hangs. A slow machine must not decide a result.
vi.setConfig({ testTimeout: 60_000 });

const COMPANY = randomUUID();
const WHY = "Il cliente ha cambiato idea";
let database: TestDatabase;
let business: pg.Pool;
let runtime: pg.Pool;
let files: string;
let price: string;
let admin: pg.Client;
let milano: string;
let torino: string;
let owner: WebActor;
/** Giulia sells in Milano, Marta is responsible for it, Rita only reads there, Luca sells in Torino. */
let giulia: WebActor;
let marta: WebActor;
let rita: WebActor;
let luca: WebActor;
let barrier: { mockRestore(): void } | undefined;

const hash = async () => "hash-of-a-fixture-password";
const signedIn = async (id: string): Promise<WebActor> => ({
  kind: "user",
  id,
  credential: { kind: "web", session: await openFullSession(database, id) },
});
const sql = async <Row extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await admin.query<Row>(text, values)).rows;

beforeAll(async () => {
  database = await createTestDatabase();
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
  torino = await createSite(business, COMPANY, owner, "Torino");
  await setPersonSites(business, COMPANY, owner, owner.id, [milano, torino]);
  const roles = await readRoles(business, COMPANY, owner);
  const member = async (name: string, key: string, site: string) => {
    const email = `${name.toLowerCase()}@example.test`;
    const id = await createPerson(business, COMPANY, owner, { name, email }, hash);
    const role = roles.find((item) => item.readyKey === key)?.id as string;
    await setPersonRoles(business, COMPANY, owner, id, [role]);
    await setPersonSites(business, COMPANY, owner, id, [site]);
    return signedIn(id);
  };
  giulia = await member("Giulia", "sales", milano);
  marta = await member("Marta", "site_manager", milano);
  rita = await member("Rita", "read_only", milano);
  luca = await member("Luca", "sales", torino);
  await installOfficialPlugin(business, COMPANY, owner, "com.weft.tax-it");
  barrier = vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  await installOfficialPlugin(business, COMPANY, owner, VENDITE_ID);
  await installOfficialPlugin(business, COMPANY, owner, AFTER_SALES);
  await selectRegime(business, COMPANY, owner, "it");
  files = await mkdtemp(path.join(tmpdir(), "weft-order-cancel-"));
  const product = await createProduct(business, COMPANY, owner, "Sedia");
  const variant = await createVariant(business, COMPANY, owner, product, "Rovere");
  const list = await createPriceList(business, COMPANY, owner, "Listino", "EUR", true);
  await setPrice(business, COMPANY, owner, list, variant, 10_000n);
  price = (await listPrices(business, COMPANY, owner))?.find((row) => row.variantId === variant)
    ?.id as string;
  await applyMutant(admin, ORDER_CANCEL_MUTANTS, process.env.WEFT_RECORD_MUTANT);
});

afterAll(async () => {
  barrier?.mockRestore();
  await database?.drop();
  if (files) await rm(files, { recursive: true });
});

/** An order of Weft for two chairs, for a new customer of the person. */
async function order(person = giulia, siteId = milano, linked = false) {
  const contact = await createContact(business, COMPANY, person, {
    kind: "person",
    name: "Anna Bianchi",
    siteId,
  });
  const deal = linked ? await createDeal(business, COMPANY, person, contact, "Sedie") : null;
  const quote = await createQuote(business, COMPANY, person, contact, "Sedie", deal);
  await addQuoteLine(business, COMPANY, person, quote, {
    kind: "vendite.product",
    priceId: price,
    category: "standard",
    body: "Sedia",
    quantity: 2,
  });
  async function* upload() {
    yield Buffer.from(
      '--sheet\r\nContent-Disposition: form-data; name="file"; filename="signed.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.7\nsigned sheet\r\n--sheet--\r\n',
    );
  }
  const form = "multipart/form-data; boundary=sheet";
  await acceptQuoteFixture(runtime, business, COMPANY, person, quote, upload(), form, files, null);
  return { contact, quote, id: await createOrder(business, COMPANY, person, quote) };
}
const pay = (quote: string, data: PaymentInput, person = giulia) =>
  postPayment(business, COMPANY, person, quote, randomUUID(), { ...data, confirmed: true });
const money = (revision: string, amount: string, movement?: string) =>
  ({
    ...(movement
      ? ({ kind: "reversal", movement, reason: "mistake" } as const)
      : ({ kind: "receipt" } as const)),
    revision,
    amount,
    account: null,
    means: "card",
    paidOn: "2024-02-29",
  }) as const;

const asked = async (quote: string, person = giulia) => {
  const found = await readOrderCancellation(business, COMPANY, person, quote);
  if (!found) throw new Error("Missing cancellation");
  return found;
};
const cancel = async (quote: string, person = giulia, reason = WHY, seen?: string) =>
  cancelOrder(business, COMPANY, person, quote, {
    seen: seen ?? (await asked(quote, person)).seen,
    reason,
  });
/** "done", the problem of a refusal, or the name of the error. */
const outcome = (call: Promise<unknown>) =>
  call.then(
    () => "done",
    (error: OrderCancelError) => error.problem ?? error.name,
  );
const cancellations = (quote: string) =>
  sql("select reason,author from weft.order_cancellations where quote_id=$1", [quote]);

const after = (input: Record<string, unknown>, person = giulia) =>
  changeAfterSales(business, COMPANY, person, input);
/** A delivery or a ticket with an appointment on 5 May 2027 at 10. */
async function visit(made: { contact: string; id: string }, kind = "delivery", person = giulia) {
  const id = await after(
    { op: "create", kind, contact: made.contact, order: made.id, detail: "Consegna sedie" },
    person,
  );
  await after({ op: "assign", id, version: 1, assignee: person.id }, person);
  await after({ op: "schedule", id, version: 2, local: "2027-05-05T10:00" }, person);
  return id;
}
const kase = async (id: string) =>
  (
    await sql<{
      state: string;
      appointment: Date | null;
      history: { state: string; author: string; reason: string | null }[];
    }>("select state,appointment,history from weft.after_sales where id=$1", [id])
  )[0];

it("cancels an order once, with its reason, and keeps the order, the number and the signed sheet", async () => {
  await changeDeliveryDays(business, COMPANY, owner, 7);
  const made = await order();
  await changeDeliveryDays(business, COMPANY, owner, null);
  const before = await readOrder(business, COMPANY, giulia, made.quote);
  const signed = await sql("select to_jsonb(q) kept from weft.quotes q where id=$1", [made.quote]);
  expect(await asked(made.quote)).toMatchObject({
    net: "0",
    currency: "EUR",
    deliveries: 0,
    visits: 0,
    suppliers: [],
    delivered: false,
  });
  await cancel(made.quote, giulia, `  ${WHY}  `);
  const now = await readOrder(business, COMPANY, giulia, made.quote);
  expect(now).toMatchObject({
    id: made.id,
    number: before?.number,
    canEdit: false,
    cancelled: { by: "Giulia", reason: WHY },
  });
  expect(before?.delivery?.dueOn).toEqual(expect.any(String));
  expect(now?.delivery).toBeUndefined();
  expect(await sql("select days from weft.order_delivery where revision_id=$1", [made.id])).toEqual(
    [{ days: 7 }],
  );
  expect(now?.document, "the content").toEqual(before?.document);
  expect(Date.now() - Date.parse(now?.cancelled?.at ?? ""), "the time").toBeLessThan(60_000);
  expect(await sql("select to_jsonb(q) kept from weft.quotes q where id=$1", [made.quote])).toEqual(
    signed,
  );
  expect(before?.cancelled, "an order in force").toBeNull();
  const next = await order();
  const other = await readOrder(business, COMPANY, giulia, next.quote);
  expect(other?.number, "the number is taken").not.toBe(before?.number);
});

it("asks for a reason that can be read", async () => {
  const made = await order();
  for (const reason of ["", "   ", "x".repeat(501)])
    expect(await outcome(cancel(made.quote, giulia, reason)), reason.slice(0, 3)).toBe("reason");
  expect(await outcome(cancel(made.quote, giulia, "ha\u200Bcambiato"))).toBe("UnseenTextError");
  // The database holds the same rule, also for a caller that is not the page.
  for (const reason of ["", " x", "a\nb", "x".repeat(501)])
    await expect(
      sql(
        `insert into weft.order_cancellations(company_id,quote_id,revision_id,author,reason)
         values($1,$2,$3,$4,$5)`,
        [COMPANY, made.quote, made.id, giulia.id, reason],
      ),
    ).rejects.toThrow("order_cancellations_reason_check");
  expect(await cancellations(made.quote)).toEqual([]);
});

it("lets the seller, the person responsible and the owner cancel, and nobody else", async () => {
  for (const person of [giulia, marta, owner]) {
    const made = await order();
    expect(await outcome(cancel(made.quote, person)), person.id).toBe("done");
    expect(await cancellations(made.quote)).toEqual([{ reason: WHY, author: person.id }]);
  }
  const made = await order();
  const { seen } = await asked(made.quote);
  for (const person of [rita, luca]) {
    const shown = await readOrderCancellation(business, COMPANY, person, made.quote);
    expect(shown, "no button").toBeNull();
    expect(await outcome(cancel(made.quote, person, WHY, seen)), "no right").toBe(
      "QuoteDeniedError",
    );
  }
  expect(await cancellations(made.quote)).toEqual([]);
});

it("cancels nothing without an order, or while Sales is off", async () => {
  const contact = await createContact(business, COMPANY, giulia, {
    kind: "person",
    name: "Bruno Verdi",
    siteId: milano,
  });
  const draft = await createQuote(business, COMPANY, giulia, contact, "Tavolo");
  expect(await readOrderCancellation(business, COMPANY, giulia, draft)).toBeNull();
  expect(await outcome(cancel(draft, giulia, WHY, "00")), "a draft").toBe("none");
  // An unknown identifier grants no access.
  const imported = randomUUID();
  expect(await readOrderCancellation(business, COMPANY, giulia, imported)).toBeNull();
  expect(await outcome(cancel(imported, giulia, WHY, "00"))).toBe("QuoteDeniedError");
  const made = await order();
  const { seen } = await asked(made.quote);
  await sql("update weft.plugins set state='disabled' where plugin_id=$1", [VENDITE_ID]);
  try {
    expect(await readOrderCancellation(business, COMPANY, giulia, made.quote)).toBeNull();
    expect(await outcome(cancel(made.quote, giulia, WHY, seen)), "off").toBe("QuoteSalesOffError");
  } finally {
    await sql("update weft.plugins set state='enabled' where plugin_id=$1", [VENDITE_ID]);
  }
  expect(await cancellations(made.quote)).toEqual([]);
});

it("leaves the money to a person: the rest to give back stays in sight until it is recorded", async () => {
  const made = await order();
  await pay(made.quote, { kind: "plan", count: 2, revision: made.id, firstDue: "2024-01-31" });
  const movement = await pay(made.quote, money(made.id, "5000"));
  const list = async (person = giulia) =>
    (await readReceivables(business, COMPANY, person)).rows.find((row) => row.item === made.quote);
  const refund = async (person = giulia, shop: string | null = null) =>
    (await readRefunds(business, COMPANY, person, { shop })).rows.find(
      (row) => row.item === made.quote,
    );
  expect(await list()).toMatchObject({ net: "5000", late: true });
  expect(await refund()).toBeUndefined();
  expect(await asked(made.quote)).toMatchObject({ net: "5000" });
  const events = await sql("select count(*) from weft.payment_events");
  await cancel(made.quote);
  expect(await sql("select count(*) from weft.payment_events"), "no movement").toEqual(events);
  expect(await list(), "to collect").toBeUndefined();
  expect(await refund()).toMatchObject({
    latest: made.id,
    contact: made.contact,
    name: "Anna Bianchi",
    net: "5000",
    currency: "EUR",
  });
  expect(await refund(marta), "the person responsible").toBeDefined();
  expect(await refund(luca), "another shop").toBeUndefined();
  expect(await refund(owner, torino), "the shop of the filter").toBeUndefined();
  const total = (await readRefunds(business, COMPANY, giulia)).totals[0];
  expect(total).toMatchObject({ currency: "EUR", orders: 1, net: "5000" });
  expect(await readPayments(business, COMPANY, giulia, made.quote), "to pay").toMatchObject({
    total: "0",
    net: "5000",
    editable: true,
    cancelled: true,
  });
  await expect(pay(made.quote, money(made.id, "100")), "a receipt").rejects.toThrow();
  await expect(
    pay(made.quote, { kind: "plan", count: 2, revision: made.id, firstDue: null }),
    "instalments",
  ).rejects.toThrow();
  await expect(pay(made.quote, money(made.id, "5001", movement))).rejects.toThrow();
  await pay(made.quote, money(made.id, "2000", movement));
  expect(await refund()).toMatchObject({ net: "3000" });
  await pay(made.quote, money(made.id, "3000", movement));
  expect(await refund(), "all given back").toBeUndefined();
  expect(await readOrder(business, COMPANY, giulia, made.quote), "still cancelled").toMatchObject({
    cancelled: { reason: WHY },
  });
});

async function importedOrder(contact: string, key: string) {
  const session = await openImportSession(business, COMPANY, owner, {
    source: "archive",
    adapterKind: "sales",
    batchKey: key,
  });
  const {
    year: _year,
    sequence: _sequence,
    document: { number: _number, ...paper },
    ...sale
  } = sampleSalesRevision(marta.id, [contact]);
  const answer = await importSalesRevision(business, COMPANY, owner, session, {
    ...sale,
    sourceTable: "orders",
    sourceKey: key,
    document: {
      ...paper,
      label: key,
      lines: [{ id: "one", text: "Two chairs", quantity: 1, extensions: [], money: null }],
      money: { currency: "EUR", payableMinor: "70000", taxesNotRecorded: true },
    },
  });
  await closeImportSession(business, COMPANY, owner, session, "completed");
  if (answer.outcome !== "applied") throw new Error(answer.outcome);
  const imported = answer.targetId;
  await sql(
    "update weft.record_subjects set restricted=false where kind='sales_revision' and record_id=$1",
    [imported],
  );
  return imported;
}

it("never mixes a cancelled order with an imported one, in a list or in a total", async () => {
  const totals = async () => {
    const [due, back] = await Promise.all([
      readReceivables(business, COMPANY, giulia),
      readRefunds(business, COMPANY, giulia),
    ]);
    const euro = <Row extends { currency: string | null }>(rows: Row[]) =>
      rows.find((row) => row.currency === "EUR");
    const collect = euro(due.totals);
    const refund = euro(back.totals);
    return {
      due: [Number(collect?.due ?? 0), collect?.orders ?? 0],
      back: [Number(refund?.net ?? 0), refund?.orders ?? 0],
      collect: due.rows.map((row) => row.latest),
      refund: back.rows.map((row) => row.latest),
    };
  };
  const start = await totals();
  const plus = ([sum = 0, orders = 0]: number[], more: number, count: number) => [
    sum + more,
    orders + count,
  ];

  // An imported order with a label and no taxes, in the same currency and for the same customer.
  const made = await order();
  await changeDeliveryDays(business, COMPANY, owner, 7);
  const imported = await importedOrder(made.contact, "beside-a-cancellation");
  await changeDeliveryDays(business, COMPANY, owner, null);
  expect(await sql("select from weft.order_delivery where revision_id=$1", [imported])).toEqual([]);
  const movement = await pay(made.quote, money(made.id, "5000"));
  const both = await totals();
  expect(both.collect).toEqual(expect.arrayContaining([made.id, imported]));
  expect(both.due[1], "the two orders to collect").toBe((start.due[1] ?? 0) + 2);
  expect(both.back, "nothing to give back").toEqual(start.back);

  await cancel(made.quote);
  const then = await totals();
  expect(then.due, "the imported order alone").toEqual(plus(start.due, 70_000, 1));
  expect(then.back, "the cancelled order alone").toEqual(plus(start.back, 5_000, 1));
  expect(then.collect).toContain(imported);
  expect(then.collect).not.toContain(made.id);
  expect(then.refund).toContain(made.id);
  expect(then.refund).not.toContain(imported);

  expect(await readOrderCancellation(business, COMPANY, luca, imported)).toBeNull();
  await cancel(imported);
  expect(await readOrderCancellation(business, COMPANY, giulia, imported)).toBeNull();
  expect(await readPayments(business, COMPANY, giulia, imported)).toMatchObject({
    historical: true,
    cancelled: true,
    total: "0",
    net: "0",
  });
  expect((await totals()).collect).not.toContain(imported);
  await pay(made.quote, money(made.id, "5000", movement));
  expect(await totals()).toMatchObject({ due: start.due, back: start.back });
});

it("turns the pages of the orders to give back, the oldest first, and names their shops", async () => {
  const receipts = new Map<string, string>();
  const one = async () => {
    const { quote, id } = await order(luca, torino);
    receipts.set(quote, await pay(quote, money(id, "100"), luca));
    await cancel(quote, luca);
  };
  for (let n = 0; n < 51; n += 6)
    await Promise.all(Array.from({ length: Math.min(6, 51 - n) }, one));
  const made = (
    await sql<{ quote_id: string }>(
      `select x.quote_id from weft.order_cancellations x join weft.quotes q on q.id=x.quote_id
        join weft.contacts c on c.id=q.contact_id where c.site_id=$1 order by x.created_at,q.lineage`,
      [torino],
    )
  ).map((row) => row.quote_id);
  const page = (after: RefundCursor | null = null, person = luca, shop: string | null = null) =>
    readRefunds(business, COMPANY, person, { shop, after });
  const items = (found: Refunds) => found.rows.map((row) => row.item);
  const all = [{ currency: "EUR", net: "5100", orders: 51 }];
  const first = await page();
  expect(items(first), "the first page").toEqual(made.slice(0, 50));
  expect(first.totals, "counts them all").toEqual(all);
  expect(first.next).toEqual({ at: first.rows[49]?.at, root: first.rows[49]?.root });
  const second = await page(first.next);
  expect(items(second), "the next page").toEqual(made.slice(50));
  expect(second.totals, "the same total on each page").toEqual(all);
  expect(second.next).toBeNull();
  expect(await page(first.next, giulia), "of another shop").toMatchObject({ rows: [], totals: [] });
  // Nothing is to collect in Torino, and the shop is still in the list of the money to give back.
  expect((await readReceivables(business, COMPANY, owner)).shops).not.toContainEqual(
    expect.objectContaining({ id: torino }),
  );
  const shops = [{ id: torino, name: "Torino" }];
  expect((await page(null, owner)).shops, "a shop with only refunds").toEqual(shops);
  const other = await page(null, owner, milano);
  expect(other, "the chosen shop").toMatchObject({ rows: [], totals: [], next: null });
  expect(other.shops, "every shop, also after a choice").toEqual(shops);
  // Two cancellations of the same instant: the page does not lose or repeat one.
  await sql("alter table weft.order_cancellations disable trigger user");
  try {
    await sql(
      "update weft.order_cancellations set created_at='2026-01-02T03:04:05.123456Z' where quote_id=any($1)",
      [made],
    );
  } finally {
    await sql("alter table weft.order_cancellations enable trigger user");
  }
  const start = await page();
  const rest = await page(start.next);
  expect([...items(start), ...items(rest)].toSorted(), "the same instant").toEqual(made.toSorted());
  // Whoever gives back the money of one moves the next one up.
  const [given] = start.rows;
  const movement = receipts.get(given?.item ?? "");
  if (!movement) throw new Error("Missing receipt");
  await pay(given?.item as string, money(given?.latest as string, "100", movement), luca);
  const then = await page();
  expect(then.next).toBeNull();
  expect(then.rows).toHaveLength(50);
}, 180_000);

it("stops the deliveries and the visits that were not done, and leaves the ticket open", async () => {
  const made = await order();
  const open = await after({
    op: "create",
    kind: "delivery",
    contact: made.contact,
    order: made.id,
    detail: "Seconda consegna",
  });
  const revised = await reviseOrder(business, COMPANY, giulia, made.quote, made.id, {
    kind: "vendite.product",
    priceId: price,
    category: "standard",
    body: "Sedia",
    quantity: 1,
  });
  const delivery = await visit({ ...made, id: revised });
  const ticket = await visit(made, "ticket");
  const elsewhere = await visit(await order());
  const day = async () =>
    (
      await asViewer(business, COMPANY, giulia, (client) =>
        client.query<{ id: string }>("select id from weft.after_sales_day('2027-05-05')"),
      )
    ).rows.map((row) => row.id);
  expect(await day()).toEqual(expect.arrayContaining([delivery, ticket, elsewhere]));
  expect(await asked(made.quote)).toMatchObject({ deliveries: 2, visits: 1 });
  await cancel(made.quote);
  for (const id of [open, delivery]) {
    const found = await kase(id);
    expect(found?.state, "a delivery").toBe("cancelled");
    expect(found?.history.at(-1)).toMatchObject({
      state: "cancelled",
      author: giulia.id,
      reason: WHY,
    });
  }
  const found = await kase(ticket);
  expect(found, "the ticket").toMatchObject({ state: "assigned", appointment: null });
  expect(found?.history.at(-1)).toMatchObject({ state: "assigned", reason: WHY });
  expect(await day(), "the agenda").not.toEqual(expect.arrayContaining([delivery]));
  expect(await day()).not.toContain(ticket);
  expect(await day(), "of another order").toContain(elsewhere);
  const facts = await sql(
    `select c.body from weft.audit_facts f join weft.audit_content c on c.fact_id=f.id
      where f.action_id='core.plugin.after_sales.changed' and f.target_id=$1 and f.outcome='succeeded'
        and c.body->>'state' in ('cancelled','assigned') and c.body->>'operation' in ('cancel','unschedule')`,
    [made.contact],
  );
  expect(facts, "one line of history for each case").toHaveLength(3);
});

it("stops imported deliveries and visits, and leaves alone the history that has no author", async () => {
  const made = await order();
  const session = (adapterKind: "after_sales" | "timeline") =>
    openImportSession(business, COMPANY, owner, {
      source: "old_shop",
      adapterKind,
      batchKey: randomUUID(),
    });
  const cases = await session("after_sales");
  const load = async (kind: "delivery" | "ticket", state: "open" | "scheduled") => {
    const answer = await importAfterSales(business, COMPANY, owner, cases, {
      sourceTable: "cases",
      sourceKey: randomUUID(),
      site: milano,
      contact: made.contact,
      order: made.id,
      kind,
      detail: "Da un altro programma",
      history: [
        {
          author: marta.id,
          at: "2020-02-01T10:00:00Z",
          state,
          ...(state === "scheduled"
            ? { assignee: marta.id, appointment: "2027-05-06T10:00:00Z" }
            : {}),
        },
      ],
    });
    if (answer.outcome !== "applied") throw new Error(answer.outcome);
    return answer.targetId;
  };
  // Nobody has the first delivery yet.
  const open = await load("delivery", "open");
  const delivery = await load("delivery", "scheduled");
  const ticket = await load("ticket", "scheduled");
  await closeImportSession(business, COMPANY, owner, cases, "completed");
  // Since 0173 an activity that is over can have no author and no assignee.
  const timeline = await session("timeline");
  for (const over of [{ cancelled: true, completed: false }, { completed: true }]) {
    expect(
      await importAgenda(business, COMPANY, owner, timeline, {
        kind: "activity",
        activityKind: "task",
        title: "Consegna vecchia",
        sourceTable: "archive",
        sourceKey: randomUUID(),
        contactId: made.contact,
        createdAt: "2019-10-10T08:00:00Z",
        startsAt: "2019-10-10T09:00:00Z",
        timeZone: "Europe/Rome",
        authorNotRecorded: true,
        assigneeNotRecorded: true,
        policy: { subjects: [made.contact], origin: "activity", label: "operational" },
        ...over,
      } as never),
    ).toMatchObject({ outcome: "applied" });
  }
  await closeImportSession(business, COMPANY, owner, timeline, "completed");
  const activities = () =>
    sql<{ created_by: string | null; assignee: string | null }>(
      "select * from weft.activities where contact_id=$1 order by id",
      [made.contact],
    );
  const before = await activities();
  expect(before.map((row) => [row.created_by, row.assignee])).toEqual([
    [null, null],
    [null, null],
  ]);
  const past = new Map<string, unknown>();
  for (const id of [open, delivery, ticket]) past.set(id, (await kase(id))?.history);

  expect(await asked(made.quote)).toMatchObject({ deliveries: 2, visits: 1, delivered: false });
  await cancel(made.quote);
  for (const [id, state] of [
    [open, "cancelled"],
    [delivery, "cancelled"],
    [ticket, "assigned"],
  ] as const) {
    const found = await kase(id);
    expect(found?.state).toBe(state);
    expect(found?.history.slice(0, -1), "what was imported").toEqual(past.get(id));
    expect(found?.history.at(-1)).toMatchObject({ state, author: giulia.id, reason: WHY });
  }
  expect(await activities(), "the archive").toEqual(before);
  const queue = await readAfterSales(business, COMPANY, marta, { focus: ticket });
  expect(queue.cases.find((row) => row.id === ticket)?.history.at(-1)?.author).toBe("Giulia");
});

it("stops the deliveries also while the plugin of the after-sales is off", async () => {
  const made = await order();
  const delivery = await visit(made);
  await sql("update weft.plugins set state='disabled' where plugin_id=$1", [AFTER_SALES]);
  try {
    await cancel(made.quote);
  } finally {
    await sql("update weft.plugins set state='enabled' where plugin_id=$1", [AFTER_SALES]);
  }
  expect((await kase(delivery))?.state).toBe("cancelled");
});

it("refuses an order that was delivered, also in part, and gives the case", async () => {
  const made = await order();
  const delivery = await visit(made);
  const rest = await visit(made);
  await after({ op: "deliver", id: delivery, version: 3 });
  const found = await asked(made.quote);
  expect(found).toMatchObject({ delivered: true, case: delivery });
  expect(await outcome(cancel(made.quote)), "delivered").toBe("delivered");
  expect((await kase(rest))?.state, "nothing stopped").toBe("scheduled");
  expect(await cancellations(made.quote)).toEqual([]);
  // The person can cancel the order, and may not open the case.
  await sql("update weft.plugins set state='disabled' where plugin_id=$1", [AFTER_SALES]);
  try {
    expect(await asked(made.quote), "no case").toMatchObject({ delivered: true, case: null });
    expect(await outcome(cancel(made.quote))).toBe("delivered");
  } finally {
    await sql("update weft.plugins set state='enabled' where plugin_id=$1", [AFTER_SALES]);
  }
});

it("rechecks an imported order after waiting for a delivery to commit", async () => {
  const { contact } = await order();
  const id = await importedOrder(contact, "concurrent-delivery");
  const delivery = await visit({ contact, id });
  const { seen } = await asked(id);
  let result: Promise<string>;
  await admin.query("begin");
  try {
    await admin.query("select set_config('weft.company_id',$1,true)", [COMPANY]);
    // Isolate the delivery row lock. Reminder triggers would block cancellation earlier
    // on an advisory lock, before it reads the first snapshot.
    await admin.query("set local session_replication_role = replica");
    await admin.query("update weft.after_sales set state='delivered' where id=$1", [delivery]);
    result = outcome(cancel(id, giulia, WHY, seen));
    await expect
      .poll(
        async () =>
          (
            await sql(`select from pg_locks
      where not granted and locktype='transactionid'
        and pg_backend_pid()=any(pg_blocking_pids(pid))`)
          ).length,
        { timeout: 10000 },
      )
      .toBe(1);
    await admin.query("commit");
  } catch (error) {
    await admin.query("rollback");
    throw error;
  }
  expect(await result).toBe("delivered");
  expect(await sql("select from weft.order_cancellations where sale_id=$1", [id])).toEqual([]);
  expect((await kase(delivery))?.state).toBe("delivered");
});

it("refuses a page that is no longer true: money, a revision, a delivery", async () => {
  const made = await order();
  const stale = async (change: () => Promise<unknown>) => {
    const { seen } = await asked(made.quote);
    await change();
    expect(await outcome(cancel(made.quote, giulia, WHY, seen)), "stale").toBe("changed");
  };
  await stale(() => pay(made.quote, money(made.id, "100")));
  await stale(() => visit(made));
  await stale(() =>
    reviseOrder(business, COMPANY, giulia, made.quote, made.id, {
      kind: "vendite.product",
      priceId: price,
      category: "standard",
      body: "Sedia",
      quantity: 1,
    }),
  );
  expect(await cancellations(made.quote)).toEqual([]);
  await cancel(made.quote);
});

it("refuses a page when only what is behind its figures changed", async () => {
  const made = await order();
  await pay(made.quote, money(made.id, "5000"));
  const before = await asked(made.quote);
  const stale = async (what: string, change: () => Promise<unknown>) => {
    const { seen } = await asked(made.quote);
    await change();
    expect(await asked(made.quote), what).toMatchObject({ net: before.net });
    expect(await outcome(cancel(made.quote, giulia, WHY, seen)), what).toBe("changed");
  };
  // The balance is the same, and the money that moved is not.
  await stale("a receipt and its reversal", async () => {
    const movement = await pay(made.quote, money(made.id, "2000"));
    await pay(made.quote, money(made.id, "2000", movement));
  });
  const plan = (count: number, firstDue: string) =>
    pay(made.quote, { kind: "plan", count, revision: made.id, firstDue });
  await stale("a new plan", () => plan(2, "2027-01-31"));
  await stale("another plan", () => plan(3, "2027-02-28"));
  expect(await cancellations(made.quote)).toEqual([]);
  await cancel(made.quote);
});

it("lets a person fix a new visit after the cancellation, and counts only the visits of now", async () => {
  const made = await order();
  const ticket = await visit(made, "ticket");
  await cancel(made.quote);
  expect(await kase(ticket)).toMatchObject({ state: "assigned", appointment: null });
  // The version of a case is the length of its history.
  const version = (await kase(ticket))?.history.length;
  await after({ op: "schedule", id: ticket, version, local: "2027-06-07T15:00" });
  expect(await kase(ticket), "a new visit").toMatchObject({
    state: "scheduled",
    appointment: new Date("2027-06-07T13:00:00Z"),
  });
  const day = await asViewer(business, COMPANY, giulia, (client) =>
    client.query<{ id: string }>("select id from weft.after_sales_day('2027-06-07')"),
  );
  expect(day.rows.map((row) => row.id)).toContain(ticket);
  expect(await readOrder(business, COMPANY, giulia, made.quote), "still cancelled").toMatchObject({
    cancelled: { reason: WHY },
  });
});

it("cancels once for a double click, for two people and for the page left open", async () => {
  const made = await order();
  const { seen } = await asked(made.quote);
  const both = await Promise.all([
    outcome(cancel(made.quote, giulia, "Primo motivo", seen)),
    outcome(cancel(made.quote, marta, "Secondo motivo", (await asked(made.quote, marta)).seen)),
  ]);
  expect(both.toSorted(), "once").toEqual(["cancelled", "done"]);
  expect(await cancellations(made.quote)).toHaveLength(1);
  expect(await outcome(cancel(made.quote, giulia, "Terzo motivo", seen))).toBe("cancelled");
  expect(await cancellations(made.quote)).toHaveLength(1);
  expect(await readOrderCancellation(business, COMPANY, giulia, made.quote)).toBeNull();
});

it("keeps the balance right when a payment arrives at the same moment", async () => {
  for (let n = 0; n < 3; n++) {
    const made = await order();
    const { seen } = await asked(made.quote);
    const [cancelled, paid] = await Promise.all([
      outcome(cancel(made.quote, giulia, WHY, seen)),
      outcome(pay(made.quote, money(made.id, "5000"), marta)),
    ]);
    // One of the two waits for the other, and then reads what it did.
    expect([cancelled === "done", paid === "done"]).toContain(true);
    expect(cancelled === "done" && paid === "done").toBe(false);
    const view = await readPayments(business, COMPANY, giulia, made.quote);
    expect(view?.net).toBe(paid === "done" ? "5000" : "0");
    expect(view?.total).toBe(cancelled === "done" ? "0" : "20000");
  }
});

it("takes no revision and no new case after the cancellation", async () => {
  const made = await order();
  const delivery = await visit(made);
  const ticket = await visit(made, "ticket");
  const orders = async () =>
    (
      await asViewer(business, COMPANY, giulia, (client) =>
        client.query<{ id: string }>("select id from weft.orders_for()"),
      )
    ).rows.map((row) => row.id);
  expect(await orders()).toContain(made.id);
  await cancel(made.quote);
  const revision = reviseOrder(business, COMPANY, giulia, made.quote, made.id, {
    kind: "vendite.product",
    priceId: price,
    category: "standard",
    body: "Sedia",
    quantity: 1,
  });
  expect(await outcome(revision), "a revision").not.toBe("done");
  const another = after({
    op: "create",
    kind: "delivery",
    contact: made.contact,
    order: made.id,
    detail: "Altra consegna",
  });
  expect(await outcome(another), "a new case").not.toBe("done");
  const again = after({ op: "assign", id: delivery, version: 4, assignee: giulia.id });
  expect(await outcome(again), "a delivery that ended").not.toBe("done");
  expect(await orders(), "the choices of a new case and the list of a plugin").not.toContain(
    made.id,
  );
  const queue = await readAfterSales(business, COMPANY, giulia, { search: "Anna" });
  expect(queue.choices.map((row) => row.order)).not.toContain(made.id);
  // The ticket is of the customer. The goods may have to be collected.
  await after({ op: "schedule", id: ticket, version: 4, local: "2027-06-01T09:00" });
  expect((await kase(ticket))?.state).toBe("scheduled");
});

it("says it in the list, in the history and in the export of the person", async () => {
  const made = await order();
  const state = async (person = giulia) =>
    (await listQuotes(business, COMPANY, person, made.contact))?.find(
      (row) => row.id === made.quote,
    );
  expect(await state()).toMatchObject({ status: "accepted", orderCancelled: false });
  await cancel(made.quote);
  expect(await state(), "the list").toMatchObject({ status: "accepted", orderCancelled: true });
  const history = await readRecordHistory(business, COMPANY, giulia, "quote", made.quote);
  const fact = history?.rows.find((row) => row.action === "core.order.cancelled");
  expect(fact, "the reason").toMatchObject({
    actorName: "Giulia",
    outcome: "succeeded",
    reason: WHY,
  });
  expect(fact?.canUndo).toBe(false);
  expect(history?.rows.find((row) => row.action === "core.order.created")?.reason).toBeUndefined();
  const facts = await sql<{ body: unknown }>(
    `select c.body from weft.audit_facts f join weft.audit_content c on c.fact_id=f.id
      where f.action_id='core.order.cancelled' and f.target_id=$1 and f.outcome='succeeded'`,
    [made.quote],
  );
  expect(JSON.stringify(facts), "a fact cannot be erased, so it holds no free text").not.toContain(
    WHY,
  );
  const mine = await order(owner);
  await cancel(mine.quote, owner);
  const number = (await readOrder(business, COMPANY, owner, mine.quote))?.number;
  const exported = await personRights(business, COMPANY, owner, mine.contact, "export");
  expect(exported).toMatchObject({
    data: { orderCancellations: [{ order: number, reason: WHY, date: expect.any(String) }] },
  });
});

it("looks for the messages that wait without reading all the old ones", async () => {
  const made = await order();
  const ticket = await visit(made, "ticket");
  // Messages of the past, in every state, and one reminder that waits. Nothing sends them here.
  await admin.query("begin");
  await admin.query("set local session_replication_role=replica");
  await admin.query(
    `insert into weft.conversation_messages(company_id,thread_id,channel_id,direction,delivery_status,
        body,origin,label,web_appointment)
      select $1,gen_random_uuid(),gen_random_uuid(),'outbound',case when n<=300 then 'queued' else 'sent' end,
        'Text','manual','test',case when n>=300 and n<1000 then
          jsonb_build_object('kind','after_sales','id',case when n=300 then $2 else gen_random_uuid()::text end) end
        from generate_series(1,6000) n`,
    [COMPANY, ticket],
  );
  await admin.query("commit");
  await admin.query("analyze weft.conversation_messages");
  await admin.query("begin");
  try {
    // As the owner of the functions, who follows the row security of the company.
    await admin.query("set local role weft_migrator");
    await admin.query("select set_config('weft.company_id',$1,true)", [COMPANY]);
    const search = "select id from weft.order_messages($1)";
    // The first call also reads the catalogue.
    const found = await admin.query(search, [made.quote]);
    expect(found.rowCount, "the reminder").toBe(1);
    const { rows } = await admin.query(`explain (analyze,buffers,format json) ${search}`, [
      made.quote,
    ]);
    const { Plan: plan } = rows[0]["QUERY PLAN"][0];
    const pages = plan["Shared Hit Blocks"] + plan["Shared Read Blocks"];
    // Reading the old messages takes more than 6,000 pages. The rest depends on the version.
    expect(pages, "pages read").toBeLessThan(600);
  } finally {
    await admin.query("rollback");
    await sql("delete from weft.conversation_messages where label='test'");
  }
});

it("never changes or loses a cancellation, not even by hand", async () => {
  const made = await order();
  await cancel(made.quote);
  for (const text of [
    "update weft.order_cancellations set reason='Altro'",
    "delete from weft.order_cancellations",
    "truncate weft.order_cancellations",
  ])
    await expect(sql(text), text).rejects.toThrow("immutable");
});

it("keeps a won deal and marks its cancelled order", async () => {
  const { quote, contact } = await order(giulia, milano, true);
  const deals = () => listDeals(business, COMPANY, giulia, contact);
  const [won] = await deals();
  expect(won).toBeDefined();
  await cancel(quote);
  expect(await deals()).toEqual([{ ...won, orderCancelled: true }]);
});
