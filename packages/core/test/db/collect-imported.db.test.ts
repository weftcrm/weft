// SPDX-License-Identifier: AGPL-3.0-only

// Payments on imported orders against a real database (migration collect_imported): the balance and the row
// that carries it, the closed values of a movement, who may record one, two people at the same
// moment, and what stays of the movements that were imported before.
//
// Only invented people of "Bottega Esempio" appear, at example.test.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { changeContactDetails } from "../../src/contact-details.ts";
import { asViewer } from "../../src/contacts.ts";
import { performAction } from "../../src/core-actions.ts";
import {
  BUSINESS_ROLE,
  changePlugin,
  closeImportSession,
  createContact,
  createOwner,
  createPerson,
  createQuote,
  createSite,
  type HistoricPaymentInput,
  importPayment,
  importSalesRevision,
  installOfficialPlugin,
  issueInstallCode,
  openImportSession,
  personRights,
  postHistoricPayment,
  postPayment,
  RUNTIME_ROLE,
  readPayments,
  readRecordHistory,
  readRoles,
  reversiblePayments,
  selectRegime,
  setPersonRoles,
  setPersonSites,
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
import { COLLECT_MUTANTS } from "./collect-imported.mutants.ts";
import { applyMutant } from "./record-permission.mutants.ts";

const COMPANY = randomUUID();
const TOTAL = "1102";
let database: TestDatabase;
let business: pg.Pool;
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
  const runtime = database.pool(RUNTIME_ROLE);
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
  await applyMutant(admin, COLLECT_MUTANTS, process.env.WEFT_RECORD_MUTANT);
});

afterAll(async () => {
  barrier?.mockRestore();
  await database?.drop();
});

const buyer = (name = "Anna Bianchi", person = giulia, siteId = milano) =>
  createContact(business, COMPANY, person, { kind: "person", name, siteId });

type Sale = Parameters<typeof importSalesRevision>[4];
async function sale(
  subjects: string[],
  patch: Partial<Omit<Sale, "authorId" | "authorNotRecorded">> = {},
  document = {},
) {
  next += 1;
  const base = sampleSalesRevision(owner.id, subjects);
  const session = await openImportSession(business, COMPANY, owner, {
    source: "old_shop",
    adapterKind: "sales",
    batchKey: `sale${next}`,
  });
  try {
    const answer = await importSalesRevision(business, COMPANY, owner, session, {
      ...base,
      sequence: next,
      sourceTable: "sales",
      sourceKey: String(next),
      ...patch,
      document: { ...base.document, number: `ORD-${next}`, ...document },
    });
    if (answer.outcome === "conflict") throw new Error("Missing sale");
    return { id: answer.targetId, number: `ORD-${next}`, sequence: next };
  } finally {
    await closeImportSession(business, COMPANY, owner, session, "completed");
  }
}

async function before(
  revision: string,
  kind: "receipt" | "reversal" | "void" | "plan",
  amount: string,
  count?: number,
) {
  next += 1;
  const session = await openImportSession(business, COMPANY, owner, {
    source: "old_shop",
    adapterKind: "payments",
    batchKey: `pay${next}`,
  });
  const answer = await importPayment(business, COMPANY, owner, session, {
    sourceTable: "ledger",
    sourceKey: String(next),
    authorId: owner.id,
    createdAt: new Date(Date.UTC(2019, 10, 2, 0, next)).toISOString(),
    kind,
    revision,
    amount,
    ...(count ? { count } : {}),
  } as Parameters<typeof importPayment>[4]);
  await closeImportSession(business, COMPANY, owner, session, "completed");
  if (answer.outcome === "conflict") throw new Error("Missing payment");
  return answer.targetId;
}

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
const receipt = (revision: string, amount: string, more = {}) =>
  ({
    kind: "receipt",
    revision,
    amount,
    means: "cash",
    paidOn: "2024-02-29",
    confirmed: true,
    ...more,
  }) as HistoricPaymentInput & { confirmed: boolean };
const reversal = (revision: string, amount: string, movement: string, more = {}) =>
  receipt(revision, amount, { kind: "reversal", movement, reason: "mistake", ...more });
const pay = (
  item: string,
  data: HistoricPaymentInput & { confirmed: boolean },
  person = giulia,
  request = randomUUID(),
) => postHistoricPayment(business, COMPANY, person, item, request, data) as Promise<string>;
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
const rows = (lineage: string) =>
  sql("select * from weft.payment_events where lineage=$1 order by recorded_at,id", [lineage]);

it("collects an order with nothing paid, in two payments, up to its total", async () => {
  const contact = await buyer();
  const { id } = await released(await sale([contact]));
  expect(await view(id)).toMatchObject({ total: TOTAL, net: "0", editable: true, contact });
  const first = await pay(id, receipt(id, "500", { means: "cheque" }));
  await pay(id, receipt(id, "602", { means: "financing", paidOn: "2020-01-01" }), marta);
  expect(await view(id), "settled").toMatchObject({
    net: TOTAL,
    events: [
      { id: first, amount: "500", means: "cheque", paidOn: "2024-02-29", author: "Giulia" },
      { amount: "602", means: "financing", paidOn: "2020-01-01", author: "Marta" },
    ],
  });
  expect(await outcome(pay(id, receipt(id, "1"))), "above").toBe("payment exceeds balance");
});

it("starts from what was imported: a part paid, a plan, and rows that do not change", async () => {
  const { id } = await sale([await buyer()]);
  await before(id, "receipt", "300");
  await before(id, "void", "200");
  await before(id, "plan", "802", 4);
  const old = await rows(id);
  expect(await outcome(pay(id, receipt(id, "803"))), "above").toBe("payment exceeds balance");
  await pay(id, receipt(id, "802"));
  const found = await view(id);
  expect(found.net).toBe(TOTAL);
  expect(
    found.events.map(({ kind, means, paidOn, count }) => [kind, means, paidOn, count]),
  ).toEqual([
    ["receipt", null, null, null],
    ["void", null, null, null],
    ["plan", null, null, 4],
    ["receipt", "cash", "2024-02-29", null],
  ]);
  expect((await rows(id)).slice(0, 3)).toEqual(old);
});

it("makes one movement of one request, also when two calls carry it", async () => {
  const { id } = await released(await sale([await buyer()]));
  const request = randomUUID();
  const again = () => pay(id, receipt(id, "100"), giulia, request);
  const [one, two] = await Promise.all([again(), again()]);
  expect(two).toBe(one);
  expect(await again()).toBe(one);
  expect(await rows(id), "once").toHaveLength(1);
  const other = outcome(pay(id, receipt(id, "101"), giulia, request));
  expect(await other, "other amount").toBe("payment conflict");
  // The form tells this refusal from the others by its message.
  await expect(pay(id, receipt(id, "101"), giulia, request)).rejects.toThrow(/^payment conflict$/);
  expect(await outcome(pay(id, receipt(id, "100"), marta, request)), "other person").toBe(
    "payment conflict",
  );
  const { id: second } = await released(await sale([await buyer()]));
  expect(await outcome(pay(second, receipt(id, "100"), giulia, request)), "other order").toBe(
    "payment conflict",
  );
});

/** The first half of a call: its attempt, claimed or not, in its own transaction. */
async function opened(
  contact: string,
  item: string,
  data: object,
  request: string,
  person = giulia,
  claim = true,
) {
  const call = randomUUID();
  await asViewer(business, COMPANY, person, async (client) => {
    await client.query(
      "select weft.open_person_attempt($1,'web','core.payment.historic_recorded',1,'contact',$2,'test',60)",
      [call, contact],
    );
    if (claim)
      await client.query("select weft.claim_historic_payment($1,$2,$3,$4)", [
        call,
        item,
        request,
        data,
      ]);
  });
  return () =>
    asViewer(business, COMPANY, person, (client) =>
      client.query("select weft.post_historic_payment($1,$2,$3,$4)", [call, item, request, data]),
    );
}

it("lets a request wait while another call carries it, and posts only a claimed one", async () => {
  const contact = await buyer();
  const { id } = await sale([contact]);
  const request = randomUUID();
  const data = receipt(id, "100");
  await opened(contact, id, data, request);
  expect(await outcome(opened(contact, id, data, request)), "pending").toBe("payment pending");
  const bare = await opened(contact, id, data, randomUUID(), giulia, false);
  expect(await outcome(bare()), "unclaimed").toBe("unclaimed payment");
});

it("does not let two people at once exceed the balance", async () => {
  const contact = await buyer();
  // The second call reads the balance while the first one is still writing.
  const { id: slow } = await released(await sale([contact]));
  const second = await opened(contact, slow, receipt(slow, "700"), randomUUID(), marta);
  await sql(`create function public.slow_payment() returns trigger language plpgsql as
    $$ begin perform pg_sleep(1.5); return new; end $$`);
  await sql(`create trigger slow_payment before insert on weft.payment_events
    for each row execute function public.slow_payment()`);
  try {
    const first = pay(slow, receipt(slow, "700"));
    await expect
      .poll(
        async () =>
          (
            await sql(
              "select from pg_stat_activity where datname=current_database() and wait_event='PgSleep'",
            )
          ).length,
        { timeout: 20_000, interval: 20 },
      )
      .toBe(1);
    expect(await outcome(second()), "second").toBe("payment exceeds balance");
    await first;
  } finally {
    await sql("drop trigger slow_payment on weft.payment_events");
    await sql("drop function public.slow_payment()");
  }
  expect((await view(slow)).net).toBe("700");
  // The free race comes last: without the lock it has no fixed end, so it proves no guard.
  const { id } = await released(await sale([contact]));
  const both = await Promise.all([
    outcome(pay(id, receipt(id, "700"))),
    outcome(pay(id, receipt(id, "700"), marta)),
  ]);
  expect(both.sort()).toEqual(["done", "payment exceeds balance"]);
});

it("checks the reviewed remainder of identical payments on an imported order", async () => {
  const { id } = await sale([await buyer()]);
  const a = await pay(id, receipt(id, "310"));
  const b = await pay(id, receipt(id, "310"));
  const undo = reversal(id, "110", b, { seen: { net: "620", left: "310" } });
  const request = randomUUID();
  const saved = await pay(id, undo, giulia, request);
  expect(await pay(id, undo, giulia, request)).toBe(saved);
  expect(await outcome(pay(id, undo))).toBe("stale payment");
  expect((await view(id)).events.at(-1)).toMatchObject({ movement: b, reason: "mistake" });
  expect(reversiblePayments(await view(id)).map((e) => [e.id, e.left])).toEqual([
    [a, 310n],
    [b, 200n],
  ]);
});

it("undoes a payment with a reversal that names it and says why", async () => {
  const { id } = await sale([await buyer()]);
  const imported = await before(id, "receipt", "300");
  await before(id, "reversal", "100");
  const mine = await pay(id, receipt(id, "400"));
  const undo = (amount: string, movement: string, more = {}) =>
    outcome(pay(id, reversal(id, amount, movement, more)));
  expect(await undo("401", mine), "above the payment").toBe("payment exceeds balance");
  expect(await undo("150", mine)).toBe("done");
  expect(await undo("251", mine), "above what is left of it").toBe("payment exceeds balance");
  expect(reversiblePayments(await view(id)).map((e) => [e.id, e.left])).toEqual([
    [imported, 300n],
    [mine, 250n],
  ]);
  expect(await undo("250", mine, { reason: "refund" })).toBe("done");
  // 200 are left of everything received: the imported reversal names no payment.
  expect(await undo("201", imported), "above everything received").toBe("payment exceeds balance");
  expect(await undo("200", imported, { reason: "uncleared", means: "card" })).toBe("done");
  const found = await view(id);
  expect(found.net).toBe("0");
  expect(found.events.at(-1)).toMatchObject({
    kind: "reversal",
    movement: imported,
    reason: "uncleared",
    means: "card",
  });
  expect(reversiblePayments(found)).toEqual([]);
});

it("refuses a reversal without a reason, or of what is not a payment of this order", async () => {
  const { id } = await sale([await buyer()]);
  const mine = await pay(id, receipt(id, "400"));
  const voided = await before(id, "void", "300");
  const { id: other } = await sale([await buyer()]);
  const elsewhere = await pay(other, receipt(other, "400"));
  const undo = (movement: string, more = {}) =>
    outcome(pay(id, reversal(id, "100", movement, more)));
  expect(await undo(mine, { reason: undefined }), "no reason").toBe("invalid reason");
  expect(await undo(mine, { reason: "Anna called" }), "free reason").toBe("invalid reason");
  expect(await undo(voided), "voided").toBe("payment exceeds balance");
  expect(await undo(elsewhere), "other order").toBe("payment exceeds balance");
  expect(await undo(randomUUID()), "unknown").toBe("payment exceeds balance");
  expect((await view(id)).net).toBe("400");
});

it("takes only closed values, a whole amount, a confirmation and a day until today", async () => {
  const contact = await buyer();
  const { id } = await sale([contact]);
  const send = (more: object) => outcome(pay(id, receipt(id, "100", more)));
  const invalid = "invalid movement";
  expect(await send({ means: "gold" }), "means").toBe(invalid);
  expect(await send({ means: undefined }), "no means").toBe(invalid);
  expect(await send({ note: "Anna called" }), "note").toBe(invalid);
  expect(await send({ reason: "mistake" }), "reason of a payment").toBe(invalid);
  expect(await send({ amount: "-1" }), "amount").toBe(invalid);
  expect(await send({ kind: "plan" }), "plan").toBe(invalid);
  expect(await send({ paidOn: "2019-12-31" }), "before 2020").toBe(invalid);
  expect(await send({ paidOn: "2024-02-30" }), "no such day").not.toBe("done");
  expect(await send({ confirmed: false }), "confirmed").toBe("payment denied");
  // A place where the day is not the one of UTC at this hour.
  const zone = new Date().getUTCHours() >= 10 ? "Pacific/Kiritimati" : "Pacific/Pago_Pago";
  await sql("update weft.sites set time_zone=$2 where id=$1", [milano, zone]);
  try {
    const [day] = await sql<{ today: string; after: string }>(
      "select (now() at time zone $1)::date::text today,((now() at time zone $1)::date+1)::text after",
      [zone],
    );
    expect((await view(id)).today, "today in the shop").toBe(day?.today);
    expect(await send({ paidOn: day?.after }), "tomorrow").toBe(invalid);
    expect(await send({ paidOn: day?.today })).toBe("done");
  } finally {
    await sql("update weft.sites set time_zone=null where id=$1", [milano]);
  }
  expect(await rows(id)).toHaveLength(1);
});

it("asks for means and day on a quote of Weft too", async () => {
  const quote = await createQuote(business, COMPANY, giulia, await buyer(), "Tavolo");
  const send = (more: object) =>
    outcome(
      postPayment(business, COMPANY, giulia, quote, randomUUID(), {
        ...receipt(quote, "100", { account: null, ...more }),
      } as Parameters<typeof postPayment>[5]),
    );
  // The draft is empty, so a complete payment gets as far as the balance.
  expect(await send({})).toBe("payment exceeds balance");
  expect(await send({ means: undefined }), "quote means").toBe("invalid movement");
  expect(await send({ paidOn: undefined }), "quote day").toBe("invalid movement");
  expect(await send({ note: "Anna called" }), "quote note").toBe("invalid movement");
});

it("keeps one balance on the first revision, whichever revision is open", async () => {
  const contact = await buyer();
  const first = await sale([contact]);
  await before(first.id, "receipt", "100");
  await pay(first.id, receipt(first.id, "200"));
  const second = await sale(
    [contact],
    { previousId: first.id, sequence: first.sequence },
    { number: first.number, revision: 2 },
  );
  expect(await outcome(pay(first.id, receipt(first.id, "300"))), "stale").toBe("stale payment");
  await pay(first.id, receipt(second.id, "300"));
  await pay(second.id, receipt(second.id, "400"));
  expect(await rows(second.id), "carried once").toEqual([]);
  for (const item of [first.id, second.id])
    expect(await view(item)).toMatchObject({ lineage: first.id, latest: second.id, net: "1000" });
  expect(await rows(first.id)).toHaveLength(4);
  expect(await outcome(pay(second.id, receipt(second.id, "103")))).toBe("payment exceeds balance");
});

it("keeps one balance on the imported quote when an order is tied to it later", async () => {
  const contact = await buyer();
  const quote = await sale([contact], { kind: "quote" });
  await before(quote.id, "receipt", "100");
  expect(await view(quote.id), "a quote alone").toMatchObject({ editable: false, contact: null });
  expect(await outcome(pay(quote.id, receipt(quote.id, "1")))).toBe("Payment denied");
  const tie = { quoteId: quote.id, evidence: "Signed on paper" };
  const order = await sale([contact], tie);
  await pay(order.id, receipt(order.id, "200"));
  await pay(quote.id, receipt(order.id, "300"));
  for (const item of [quote.id, order.id])
    expect(await view(item)).toMatchObject({ lineage: quote.id, latest: order.id, net: "600" });
  expect(await rows(quote.id)).toHaveLength(3);
  expect(await rows(order.id), "carried once").toEqual([]);
  // An order that has its own balance can never move to a quote.
  const alone = await sale([contact]);
  const moved = sale(
    [contact],
    { ...tie, previousId: alone.id, sequence: alone.sequence },
    { number: alone.number, revision: 2 },
  );
  expect(await outcome(moved)).toBe("invalid previous revision");
});

it("closes payments on two orders that share the total of one quote", async () => {
  const contact = await buyer();
  const quote = await sale([contact], { kind: "quote" });
  const tie = { quoteId: quote.id, evidence: "Signed on paper" };
  const one = await sale([contact], tie);
  await pay(one.id, receipt(one.id, "200"));
  expect((await view(one.id)).shared).toBeNull();
  const two = await sale([contact], tie);
  for (const item of [one.id, two.id]) {
    const found = await view(item);
    expect(found, "shared").toMatchObject({
      shared: [one.number, two.number],
      editable: false,
      contact: null,
      net: "200",
    });
    expect(await outcome(pay(item, receipt(found.latest, "1")))).toBe("Payment denied");
  }
  const raw = opened(contact, one.id, receipt(one.id, "1"), randomUUID());
  expect(await outcome((await raw)()), "closed").toBe("payment denied");
});

it("answers a seller of another shop as for an order that does not exist", async () => {
  const contact = await buyer();
  const { id } = await released(await sale([contact]));
  const own = await buyer("Carlo Verdi", luca, torino);
  for (const item of [id, randomUUID()]) {
    expect(await readPayments(business, COMPANY, luca, item)).toBeNull();
    expect(await outcome(pay(item, receipt(item, "1"), luca))).toBe("Payment denied");
    // Past the page, with a contact that the seller does work on.
    const direct = performAction(business, {
      companyId: COMPANY,
      actor: luca,
      via: "web",
      action: "core.payment.historic_recorded@1",
      target: { kind: "contact", id: own },
      input: { item, request: randomUUID(), data: receipt(item, "1") },
    });
    expect(await outcome(direct), "direct").toMatch(/^denied action /);
  }
  // One contact in the other shop closes the order to both sellers.
  const shared = await released(await sale([contact, own]));
  expect(await readPayments(business, COMPANY, giulia, shared.id)).toBeNull();
  expect((await view(shared.id, owner)).editable).toBe(true);
  expect(await rows(id)).toEqual([]);
});

it("needs the right to change both the contact and the quotes, and Sales on", async () => {
  const contact = await buyer();
  const { id } = await released(await sale([contact]));
  const state = async (person = giulia) => (await view(id, person)).editable;
  expect(await state(rita), "reader").toBe(false);
  expect(await outcome(pay(id, receipt(id, "1"), rita))).toBe("Payment denied");
  for (const resource of ["quote", "contact"]) {
    const [kept] = await sql<{ rows: string }>(
      `with gone as (delete from weft.role_grants g using weft.roles r where r.id=g.role_id and r.ready_key='sales'
         and g.resource=$1 and g.operation='update' returning g.*) select json_agg(gone)::text rows from gone`,
      [resource],
    );
    expect(await state(), `without ${resource}`).toBe(false);
    await sql(
      "insert into weft.role_grants select * from json_populate_recordset(null::weft.role_grants,$1::json)",
      [kept?.rows],
    );
    expect(await state()).toBe(true);
  }
  await changePlugin(business, COMPANY, owner, "disable", VENDITE_ID);
  expect(await state(), "Sales off").toBe(false);
  await changePlugin(business, COMPANY, owner, "enable", VENDITE_ID);
  expect(await state()).toBe(true);
  const free = await sale([contact], {}, { money: null, lines: unpriced() });
  expect(await view(free.id), "no total").toMatchObject({ total: null, editable: false });
});
const unpriced = () =>
  sampleSalesRevision(owner.id, []).document.lines.map((line) => ({ ...line, money: null }));

it("records the payment on the buyer, without the amount, and exports means and day", async () => {
  const people = [await buyer("Bruno Neri"), await buyer("Carla Neri"), await buyer("Dora Neri")];
  people.sort();
  const [first, , last] = people as [string, string, string];
  const [named] = await sql<{ name: string }>("select name from weft.contacts where id=$1", [last]);
  const ordered = await sale(people, {}, { contact: ` ${named?.name.toUpperCase()} ` });
  expect((await view(ordered.id)).contact, "buyer").toBe(last);
  expect((await view((await sale(people)).id)).contact, "first").toBe(first);

  const contact = await buyer();
  const { id } = await sale([contact]);
  await before(id, "receipt", "100");
  const mine = await pay(id, receipt(id, "777", { means: "transfer" }));
  await pay(id, reversal(id, "777", mine, { reason: "refund" }));
  const history = await readRecordHistory(business, COMPANY, giulia, "contact", contact, null);
  const facts = history?.rows.filter((row) => row.action === "core.payment.historic_recorded");
  expect(facts).toHaveLength(2);
  const kept = await sql<{ body: unknown }>(
    `select c.body from weft.audit_facts f join weft.audit_content c on c.fact_id=f.id
      where f.target_id=$1 and f.action_id='core.payment.historic_recorded' order by f.occurred_at`,
    [contact],
  );
  expect(kept.map((row) => row.body)).toEqual([
    { previous: ["receipt", id] },
    { previous: ["reversal", id] },
  ]);
  // Only an owner who is responsible for the person exports or erases.
  await sql("update weft.contacts set assignee=$2 where id=$1", [contact, owner.id]);
  const exported = await personRights(business, COMPANY, owner, contact, "export");
  expect((exported as unknown as { data: { payments: unknown } }).data.payments, "export").toEqual([
    expect.objectContaining({ amount: "100", means: null, date: null }),
    expect.objectContaining({ amount: "777", means: "transfer", date: "2024-02-29", reason: null }),
    expect.objectContaining({ kind: "reversal", means: "cash", reason: "refund" }),
  ]);
  // Imported sales keep a whole erasure waiting for the owner, and the movements with them.
  expect(await personRights(business, COMPANY, owner, contact, "erase")).toMatchObject({
    review: true,
  });
  expect(await rows(id)).toHaveLength(3);
});

it("keeps the buyer of an order when somebody corrects the name of the contact", async () => {
  const people = [await buyer("Elio Neri"), await buyer("Fabia Neri"), await buyer("Gina Neri")];
  people.sort();
  const [first, second, last] = people as [string, string, string];
  const name = async (id: string) =>
    (await sql<{ name: string }>("select name from weft.contacts where id=$1", [id]))[0]?.name ??
    "";
  const correct = async (id: string, to: string) =>
    changeContactDetails(business, COMPANY, giulia, id, [
      { field: "name", from: await name(id), to },
    ]);
  const printed = await name(last);
  const ordered = await sale(people, {}, { contact: printed });
  const other = await sale(people, {}, { contact: "Nobody Neri" });
  await changeContactDetails(business, COMPANY, giulia, last, [
    { field: "kind", from: "person", to: "company" },
    { field: "name", from: printed, to: "Neri Arredi" },
  ]);
  expect((await view(ordered.id)).contact, "corrected").toBe(last);
  expect((await view(other.id)).contact, "another order").toBe(first);
  await correct(last, "Neri Arredi e figli");
  expect((await view(ordered.id)).contact, "corrected twice").toBe(last);
  await pay(ordered.id, receipt(ordered.id, "100"));
  const facts = await sql<{ target: string }>(
    `select target_id target from weft.audit_facts
      where action_id='core.payment.historic_recorded' and target_id=any($1)`,
    [people],
  );
  expect(facts, "history").toEqual([{ target: last }]);
  // Who has the printed name now comes before who had it.
  const given = await name(second);
  const { id } = await sale(people, {}, { contact: given });
  await correct(second, "Neri Casa");
  expect((await view(id)).contact, "had the name").toBe(second);
  await correct(last, given);
  expect((await view(id)).contact, "has the name").toBe(last);
});
