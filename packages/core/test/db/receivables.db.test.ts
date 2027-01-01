// SPDX-License-Identifier: AGPL-3.0-only

// The list of orders that are still to be paid against a real database (migration receivables):
// one row for each balance, the same figures as the page of the order, only the orders that the
// person can open, the date of the next instalment, and pages of 50.
//
// Only invented people of "Bottega Esempio" appear, at example.test.
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { changeContactDetails } from "../../src/contact-details.ts";
import {
  addQuoteLine,
  BUSINESS_ROLE,
  closeImportSession,
  createContact,
  createOrder,
  createOwner,
  createPerson,
  createPriceList,
  createProduct,
  createQuote,
  createSite,
  createVariant,
  importPayment,
  importSalesRevision,
  installOfficialPlugin,
  issueInstallCode,
  listPrices,
  openImportSession,
  type PaymentInput,
  personRights,
  postHistoricPayment,
  postPayment,
  RUNTIME_ROLE,
  readPayments,
  readReceivables,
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
import { RECEIVABLE_MUTANTS } from "./receivables.mutants.ts";
import { applyMutant } from "./record-permission.mutants.ts";

const COMPANY = randomUUID();
let database: TestDatabase;
let business: pg.Pool;
let runtime: pg.Pool;
let files: string;
let price: string;
let admin: pg.Client;
let milano: string;
let torino: string;
let owner: WebActor;
/** Giulia and Marta sell in Milano, Rita only reads there, Luca sells in Torino. */
let giulia: WebActor;
let marta: WebActor;
let rita: WebActor;
let luca: WebActor;
let barrier: { mockRestore(): void } | undefined;
let next = 100;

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
  await selectRegime(business, COMPANY, owner, "it");
  files = await mkdtemp(path.join(tmpdir(), "weft-receivables-"));
  const product = await createProduct(business, COMPANY, owner, "Sedia");
  const variant = await createVariant(business, COMPANY, owner, product, "Rovere");
  const list = await createPriceList(business, COMPANY, owner, "Listino", "EUR", true);
  await setPrice(business, COMPANY, owner, list, variant, 10_000n);
  price = (await listPrices(business, COMPANY, owner))?.find((row) => row.variantId === variant)
    ?.id as string;
  await applyMutant(admin, RECEIVABLE_MUTANTS, process.env.WEFT_RECORD_MUTANT);
});

afterAll(async () => {
  barrier?.mockRestore();
  await database?.drop();
  if (files) await rm(files, { recursive: true });
});

const buyer = (name = "Anna Bianchi", person = giulia, siteId = milano) =>
  createContact(business, COMPANY, person, { kind: "person", name, siteId });

type Sale = Parameters<typeof importSalesRevision>[4];
type Session = Awaited<ReturnType<typeof openImportSession>>;
let session: Session | undefined;
/** Runs the imports of `work` in the session that is open, or in a new one. */
async function importing<Result>(adapterKind: "sales" | "payments", work: () => Promise<Result>) {
  if (session) return work();
  next += 1;
  const opened = await openImportSession(business, COMPANY, owner, {
    source: "old_shop",
    adapterKind,
    batchKey: `batch${next}`,
  });
  session = opened;
  try {
    return await work();
  } finally {
    session = undefined;
    await closeImportSession(business, COMPANY, owner, opened, "completed");
  }
}

const sale = (
  subjects: string[],
  patch: Partial<Omit<Sale, "authorId" | "authorNotRecorded">> = {},
  document = {},
) =>
  importing("sales", async () => {
    next += 1;
    const base = sampleSalesRevision(owner.id, subjects);
    const made = { number: `ORD-${next}`, sequence: next };
    const answer = await importSalesRevision(business, COMPANY, owner, session as Session, {
      ...base,
      sequence: next,
      sourceTable: "sales",
      sourceKey: String(next),
      ...patch,
      document: { ...base.document, number: made.number, ...document },
    });
    if (answer.outcome === "conflict") throw new Error("Missing sale");
    return { id: answer.targetId, ...made };
  });

const before = (
  revision: string,
  kind: "receipt" | "reversal" | "void" | "plan",
  amount: string,
  more: object = {},
) =>
  importing("payments", async () => {
    next += 1;
    const answer = await importPayment(
      business,
      COMPANY,
      owner,
      session as Session,
      {
        sourceTable: "ledger",
        sourceKey: String(next),
        authorId: owner.id,
        createdAt: new Date(Date.UTC(2019, 10, 2, 0, next)).toISOString(),
        kind,
        revision,
        amount,
        ...more,
      } as Parameters<typeof importPayment>[4],
    );
    if (answer.outcome === "conflict") throw new Error("Missing payment");
    return answer.targetId;
  });

/** Until a review, only the person responsible for the contact reads an imported sale. */
const released = async (made: { id: string }) => {
  await sql(
    "update weft.record_subjects set restricted=false where kind='sales_revision' and record_id=$1",
    [made.id],
  );
  return made;
};

const view = async (item: string, person = giulia) => {
  const found = await readPayments(business, COMPANY, person, item);
  if (!found) throw new Error("Missing payments");
  return found;
};
/** "done", or the message of the first cause. */
const outcome = (call: Promise<unknown>) =>
  call.then(
    () => "done",
    (error: unknown) => {
      let cause = error as Error;
      while (cause.cause instanceof Error) cause = cause.cause;
      return cause.message;
    },
  );

/** Everything the person sees, page after page. */
async function all(person: WebActor, shop: string | null = null) {
  let after = null;
  const rows = [];
  do {
    const found = await readReceivables(business, COMPANY, person, { shop, after });
    expect(found.rows.length, "pages").toBeLessThanOrEqual(50);
    rows.push(...found.rows);
    expect(new Set(rows.map((found) => found.root)).size, "each once").toBe(rows.length);
    after = found.next;
  } while (after);
  return rows;
}
const row = async (latest: string, person = giulia) =>
  (await all(person)).find((found) => found.latest === latest);

const collect = (order: string, amount: string) =>
  postHistoricPayment(business, COMPANY, giulia, order, randomUUID(), {
    kind: "receipt",
    revision: order,
    amount,
    means: "cash",
    paidOn: "2024-02-29",
    confirmed: true,
  }) as Promise<string>;
const undo = (order: string, movement: string, amount: string) =>
  postHistoricPayment(business, COMPANY, giulia, order, randomUUID(), {
    kind: "reversal",
    movement,
    reason: "uncleared",
    revision: order,
    amount,
    means: "cash",
    paidOn: "2024-02-29",
    confirmed: true,
  });

/** An order of Weft for two chairs. */
async function order(contact: string, person = giulia) {
  const quote = await createQuote(business, COMPANY, person, contact, "Sedie");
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
  return { quote, id: await createOrder(business, COMPANY, person, quote) };
}
const post = (quote: string, data: PaymentInput) =>
  postPayment(business, COMPANY, giulia, quote, randomUUID(), { ...data, confirmed: true });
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

it("lists each balance once, with the figures of its order page", async () => {
  const contact = await buyer();
  const old = await sale([contact]);
  const second = await sale(
    [contact],
    { previousId: old.id, sequence: old.sequence },
    { number: old.number, revision: 2 },
  );
  await collect(second.id, "100");
  const quote = await sale([contact], { kind: "quote" });
  const tied = await sale([contact], { quoteId: quote.id, evidence: "Signed on paper" });
  await before(quote.id, "receipt", "300");
  const made = await order(contact);
  await post(made.quote, money(made.id, "5000"));
  const amended = await reviseOrder(business, COMPANY, giulia, made.quote, made.id, {
    kind: "vendite.product",
    priceId: price,
    category: "standard",
    body: "Sedia",
    quantity: 1,
  });
  // A draft and an imported quote alone are not orders.
  await createQuote(business, COMPANY, giulia, contact, "Tavolo");
  await sale([contact], { kind: "quote" });
  const mine = (await all(giulia)).filter((found) => found.contact === contact);
  const numbers = mine.map((found) => found.latest);
  expect(numbers, "Weft order").toContain(amended);
  expect(numbers.toSorted(), "rows").toEqual([second.id, tied.id, amended].toSorted());
  for (const found of mine) {
    const page = await view(found.item);
    expect(found).toMatchObject({
      root: page.lineage,
      latest: page.latest,
      number: page.number,
      total: page.total,
      net: page.net,
      currency: page.currency,
      name: "Anna Bianchi",
      due: null,
      late: false,
      plan: null,
      shared: null,
    });
  }
  expect(mine.map((found) => found.net).toSorted()).toEqual(["100", "300", "5000"]);
  // The order of Weft: 3 chairs of 100.00, tax included.
  expect(mine.find((found) => !found.imported)?.total).toBe("30000");
  const { totals } = await readReceivables(business, COMPANY, giulia);
  const rows = await all(giulia);
  const sum = rows.reduce((left, found) => left + BigInt(found.total ?? 0) - BigInt(found.net), 0n);
  expect(totals).toEqual([{ currency: "EUR", due: sum.toString(), orders: rows.length }]);
});

it("shows only the orders that the person can open, and says that some may be missing", async () => {
  const contact = await buyer("Bruno Verdi");
  const made = await order(contact);
  const old = await sale([contact]);
  expect(await row(made.id, luca), "native").toBeUndefined();
  expect(await row(made.id, marta)).toMatchObject({ number: expect.any(String) });
  // Not reviewed yet: only the person responsible for the contact.
  expect(await row(old.id), "own").toMatchObject({ contact, name: "Bruno Verdi" });
  for (const person of [marta, rita, luca, owner])
    expect(await row(old.id, person), "imported").toBeUndefined();
  const second = await sale(
    [contact],
    { previousId: old.id, sequence: old.sequence },
    { number: old.number, revision: 2 },
  );
  await released(second);
  expect(await row(second.id, marta), "earlier revision").toBeUndefined();
  await released(old);
  expect(await row(second.id, marta)).toMatchObject({ root: old.id });
  expect(await row(second.id, rita)).toMatchObject({ root: old.id });
  expect(await row(second.id, luca), "other shop").toBeUndefined();
  // What each person finds is what each person can open.
  for (const person of [giulia, marta, rita, luca, owner]) {
    const found = new Set((await all(person)).map((item) => item.latest));
    for (const item of [made, second]) {
      const page = await readPayments(
        business,
        COMPANY,
        person,
        "quote" in item ? item.quote : item.id,
      ).catch(() => null);
      expect(found.has(item.id)).toBe(page !== null);
    }
  }
  const partial = async (person: WebActor) =>
    (await readReceivables(business, COMPANY, person)).partial;
  await sale([contact]);
  expect(await partial(owner), "partial review").toBe(true);
  await sql("update weft.record_subjects set restricted=false where kind='sales_revision'");
  expect(await partial(owner)).toBe(false);
  // Every shop, but only the own records: the role alone says that something may be missing.
  await setPersonSites(business, COMPANY, owner, luca.id, [milano, torino]);
  expect(await partial(luca), "partial seller").toBe(true);
  await setPersonSites(business, COMPANY, owner, luca.id, [torino]);
  await setPersonSites(business, COMPANY, owner, owner.id, [milano]);
  expect(await partial(owner), "partial shops").toBe(true);
  await setPersonSites(business, COMPANY, owner, owner.id, [milano, torino]);
});

it("names the buyer of an imported order also after a correction of the contact", async () => {
  const people = [await buyer("Ivo Neri"), await buyer("Lia Neri")].sort();
  const [other, contact] = people as [string, string];
  const [named] = await sql<{ name: string }>("select name from weft.contacts where id=$1", [
    contact,
  ]);
  const from = named?.name ?? "";
  const { id } = await sale(people, {}, { contact: from });
  expect(await row(id), "printed").toMatchObject({ contact, name: from });
  await changeContactDetails(business, COMPANY, giulia, contact, [
    { field: "kind", from: "person", to: "company" },
    { field: "name", from, to: "Neri Arredi" },
  ]);
  expect(await row(id), "corrected").toMatchObject({ contact, name: "Neri Arredi" });
  expect((await view(id)).contact, "order page").toBe(contact);
  expect(other < contact).toBe(true);
});

it("filters by shop, and counts only what it shows", async () => {
  const there = await released(await sale([await buyer("Carla Neri", luca, torino)]));
  const here = await released(await sale([await buyer()]));
  const found = await all(owner, torino);
  expect(
    found.map((item) => item.latest),
    "rows of the shop",
  ).toEqual([there.id]);
  const page = await readReceivables(business, COMPANY, owner, { shop: torino });
  expect(page.totals).toEqual([{ currency: "EUR", due: "1102", orders: 1 }]);
  expect(page.shops.map((shop) => shop.name)).toEqual(["Milano", "Torino"]);
  expect((await all(owner, milano)).map((item) => item.latest)).toContain(here.id);
  // The shop of somebody else gives nothing, not even its name.
  expect(await readReceivables(business, COMPANY, giulia, { shop: torino })).toMatchObject({
    rows: [],
    totals: [],
    shops: [{ name: "Milano" }],
  });
});

it("resolves the rights once for the orders that are alike, and never mixes two that differ", async () => {
  // Two orders that differ in one thing: the person opens the first and not the second. If the
  // list took them for alike, one of the two answers would be wrong, whichever it looked at.
  const pair = async (person: WebActor, first: string, second: string, what: string) =>
    expect([!!(await row(first, person)), !!(await row(second, person))], what).toEqual([
      true,
      false,
    ]);
  const here = await buyer("Anna Bianchi", marta);
  const there = await buyer("Anna Bianchi", luca, torino);
  const mine = await buyer();
  await pair(rita, (await order(mine)).id, (await order(there, luca)).id, "site");
  await pair(giulia, (await sale([mine])).id, (await sale([here])).id, "own");
  await pair(rita, (await released(await sale([mine]))).id, (await sale([mine])).id, "restricted");
  const ended = await sale([here, mine]);
  await sql("update weft.record_subjects set ended_at=now() where record_id=$1 and subject_id=$2", [
    ended.id,
    mine,
  ]);
  await pair(marta, ended.id, (await sale([here, mine])).id, "ended");
  const consent = await sale([mine], { purpose: "consent" });
  await pair(giulia, (await sale([mine])).id, consent.id, "purpose");
  const shared = await order(mine);
  await sql(
    "insert into weft.record_shares(company_id,resource,record_id,user_id) values ($1,'quote',$2,$3)",
    [COMPANY, shared.quote, luca.id],
  );
  await pair(luca, shared.id, (await order(mine)).id, "share");
  const gone = await order(await buyer());
  const kept = await order(mine);
  await sql(
    "update weft.contacts set merged_into=$1 where id=(select contact_id from weft.quotes where id=$2)",
    [mine, gone.quote],
  );
  await pair(giulia, kept.id, gone.id, "merged");
});

it("leaves out a paid order, and takes it back after a reversal", async () => {
  const { id } = await sale([await buyer()]);
  const paid = await collect(id, "1102");
  expect(await row(id), "paid").toBeUndefined();
  await undo(id, paid, "2");
  expect(await row(id)).toMatchObject({ net: "1100" });
  const made = await order(await buyer());
  const movement = await post(made.quote, money(made.id, "20000"));
  expect(await row(made.id)).toBeUndefined();
  await post(made.quote, money(made.id, "400", movement));
  expect(await row(made.id)).toMatchObject({ net: "19600", total: "20000" });
});

it("shows two orders of one quote as one row that takes no payment", async () => {
  const contact = await buyer();
  const quote = await sale([contact], { kind: "quote" });
  const tie = { quoteId: quote.id, evidence: "Signed on paper" };
  const one = await sale([contact], tie);
  const two = await sale([contact], tie);
  const found = (await all(giulia)).filter((item) => item.root === quote.id);
  expect(found).toHaveLength(1);
  expect(found[0]?.shared, "shared").toEqual([one.number, two.number]);
  const page = await view(one.id);
  expect(page).toMatchObject({
    shared: found[0]?.shared,
    latest: found[0]?.latest,
    editable: false,
  });
  expect(found[0]?.total).toBe(page.total);
});

it("moves the date with the money: the oldest instalment first, and back on a reversal", async () => {
  const made = await order(await buyer());
  const due = async () => (await row(made.id))?.due;
  await post(made.quote, money(made.id, "9999"));
  expect(await due()).toBeNull();
  // 10001 in three parts: 3333, 3333 and 3335.
  await post(made.quote, { kind: "plan", revision: made.id, count: 3, firstDue: "2054-01-31" });
  expect(await due(), "money before the plan").toBe("2054-01-31");
  expect(await row(made.id)).toMatchObject({ plan: 3, late: false });
  await post(made.quote, money(made.id, "3332"));
  expect(await due(), "part of the first").toBe("2054-01-31");
  const movement = await post(made.quote, money(made.id, "1"));
  expect(await due(), "first covered").toBe("2054-02-28");
  await post(made.quote, money(made.id, "1", movement));
  expect(await due(), "reopened").toBe("2054-01-31");
  // The first two parts and 3334 of the last one, which is the larger.
  await post(made.quote, money(made.id, "6668"));
  expect(await due(), "last instalment").toBe("2054-03-31");
  await post(made.quote, { kind: "plan", revision: made.id, count: 1, firstDue: "2055-05-05" });
  expect(await due(), "new plan").toBe("2055-05-05");
  await post(made.quote, money(made.id, "1"));
  expect(await row(made.id)).toBeUndefined();
  // The order grows after the plan was paid: nobody agreed on a date for the rest.
  const grown = await reviseOrder(business, COMPANY, giulia, made.quote, made.id, {
    kind: "vendite.product",
    priceId: price,
    category: "standard",
    body: "Sedia",
    quantity: 1,
  });
  expect(await row(grown), "grown").toMatchObject({ due: null, late: false });
});

it("keeps the day of the first instalment, or the last one of a shorter month", async () => {
  const { id } = await sale([await buyer()]);
  await before(id, "plan", "1102", { count: 5, firstDue: "2051-12-31" });
  const seen = [];
  for (let paid = 0; paid < 5; paid++) {
    seen.push((await row(id))?.due);
    await collect(id, "220");
  }
  expect(seen, "short month").toEqual([
    "2051-12-31",
    "2052-01-31",
    "2052-02-29",
    "2052-03-31",
    "2052-04-30",
  ]);
});

it("puts the oldest date first, then the orders without a date, 50 at a time", async () => {
  await sql("update weft.record_subjects set restricted=false where kind='sales_revision'");
  const contact = await buyer("Dina Blu", luca, torino);
  const dates = ["2053-03-03", "2021-02-01", undefined];
  const made: { id: string; key: string; firstDue: string | undefined }[] = [];
  await importing("sales", async () => {
    for (let i = 0; i < 54; i++) {
      const firstDue = dates[i % 3];
      const date = `2018-01-${String(28 - (i % 28)).padStart(2, "0")}`;
      const { id } = await released(await sale([contact], {}, { date }));
      made.push({ id, key: `${firstDue ?? "9999"} ${date}`, firstDue });
    }
  });
  await importing("payments", async () => {
    for (const { id, firstDue } of made)
      if (firstDue) await before(id, "plan", "1102", { count: 1, firstDue });
  });
  const found = (await all(luca)).filter((item) => item.contact === contact);
  const ids = found.map((item) => item.latest);
  expect(ids.toSorted(), "all").toEqual(made.map((item) => item.id).toSorted());
  const keys = found.map((item) => `${item.due ?? "9999"} ${item.day}`);
  expect(keys, "order").toEqual(made.map((item) => item.key).toSorted());
});

it("is late only after the agreed day in the shop, and never without one", async () => {
  // A zone where the date is not the one of UTC now.
  const zone = new Date().getUTCHours() < 11 ? "Pacific/Pago_Pago" : "Pacific/Kiritimati";
  await sql("update weft.sites set time_zone=$1 where id=$2", [zone, milano]);
  try {
    const [day] = await sql<{ today: string; before: string }>(
      "select (now() at time zone $1)::date::text today,((now() at time zone $1)::date-1)::text before",
      [zone],
    );
    const late = async (firstDue?: string | null) => {
      const { id } = await sale([await buyer()]);
      if (firstDue !== undefined) await before(id, "plan", "1102", { count: 1, firstDue });
      return (await row(id))?.late;
    };
    expect([await late(day?.today), await late(day?.before)], "today").toEqual([false, true]);
    expect([await late(), await late(null)], "undated").toEqual([false, false]);
  } finally {
    await sql("update weft.sites set time_zone=null where id=$1", [milano]);
  }
});

it("takes a plan only with a date, or with the word that there is none yet", async () => {
  const made = await order(await buyer());
  const plan = (more: object) =>
    outcome(
      post(made.quote, { kind: "plan", revision: made.id, count: 2, ...more } as PaymentInput),
    );
  expect(await plan({}), "no answer").toBe("invalid movement");
  expect(await plan({ firstDue: "3024-01-01" }), "far").toBe("invalid movement");
  expect(await plan({ firstDue: "tomorrow" }), "shape").toBe("invalid movement");
  expect(await plan({ firstDue: 20540101 })).toBe("invalid movement");
  expect(await plan({ firstDue: "2054-02-30" })).toMatch(/out of range/);
  expect(await plan({ firstDue: null })).toBe("done");
  expect(await row(made.id)).toMatchObject({ plan: 2, due: null, late: false });
  expect(await plan({ firstDue: "2054-02-28" })).toBe("done");
  const { events } = await view(made.quote);
  expect(events.map((event) => event.firstDue)).toEqual([null, "2054-02-28"]);
});

it("imports the date of a plan, and refuses one that is not a day", async () => {
  const contact = await buyer("Elio Gialli", owner);
  const { id } = await sale([contact]);
  const load = (kind: "plan" | "receipt", more: object) => outcome(before(id, kind, "100", more));
  expect(await load("plan", { count: 1, firstDue: "soon" }), "no day").toBe("invalid plan");
  expect(await load("receipt", { firstDue: "2054-01-01" }), "receipt").toBe("invalid plan");
  expect(await load("plan", { count: 1 })).toBe("done");
  expect(await row(id, owner)).toMatchObject({ plan: 1, due: null });
  expect(await load("plan", { count: 1, firstDue: "2054-01-01" })).toBe("done");
  expect(await row(id, owner)).toMatchObject({ plan: 1, due: "2054-01-01" });
  const exported = await personRights(business, COMPANY, owner, contact, "export");
  expect((exported as unknown as { data: { payments: unknown } }).data.payments, "export").toEqual([
    expect.objectContaining({ kind: "plan", firstDue: null }),
    expect.objectContaining({ kind: "plan", firstDue: "2054-01-01" }),
  ]);
});
