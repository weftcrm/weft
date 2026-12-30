// SPDX-License-Identifier: AGPL-3.0-only
// The money of an older system that nobody wrote down in full (0177): a payment without its day, its
// means or its author, and a balance that is to verify until a person, or the import, says what was
// paid in all. What is to verify is never money to collect.
//
// The database starts one version before, with imported payments, and is upgraded. Only invented
// people of "Bottega Esempio" appear, at example.test.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { loadShippedMigrations, migrate } from "../../src/admin.ts";
import { asViewer } from "../../src/contacts.ts";
import { performAction } from "../../src/core-actions.ts";
import {
  BUSINESS_ROLE,
  balanceConfirmation,
  cancelOrder,
  closeImportSession,
  createContact,
  createOwner,
  createPerson,
  createSite,
  importPayment,
  importSalesRevision,
  installOfficialPlugin,
  issueInstallCode,
  MIGRATOR_ROLE,
  openImportSession,
  type PaymentView,
  personRights,
  postHistoricPayment,
  RUNTIME_ROLE,
  readOrderCancellation,
  readPayments,
  readReceivables,
  readRecordHistory,
  readRefunds,
  readRoles,
  readSalesRevision,
  reversiblePayments,
  selectRegime,
  setPersonRoles,
  setPersonSites,
  VENDITE_ID,
  withCompany,
} from "../../src/index.ts";
import * as gate from "../../src/plugin-runner/gate.ts";
import { loadPrintFonts, loadPrintTemplate, renderQuotePdf } from "../../src/print.ts";
import { downloadPaymentCopy, salesPrintInput } from "../../src/quote-print.ts";
import {
  createTestDatabase,
  openFullSession,
  sampleSalesRevision,
  type TestDatabase,
  type WebActor,
} from "../../src/testing.ts";
import { BALANCE_MUTANTS } from "./balance-to-verify.mutants.ts";
import { applyMutant } from "./record-permission.mutants.ts";

const COMPANY = randomUUID();
/** The total of each imported document. */
const TOTAL = "1102";
let database: TestDatabase;
let business: pg.Pool;
let admin: pg.Client;
let owner: WebActor;
/** Giulia and Marta sell in Milano, Rita only reads there, Luca sells in Torino. */
let giulia: WebActor;
let marta: WebActor;
let rita: WebActor;
let luca: WebActor;
let milano = "";
let torino = "";
let barrier: { mockRestore(): void } | undefined;
type Kind = "sales" | "payments";
let open: { kind: Kind; session: Awaited<ReturnType<typeof openImportSession>> } | undefined;
let next = 100;
type Values = Record<string, unknown>;
/** Written before the upgrade. */
const old = {
  sale: "",
  quote: "",
  rows: [] as Values[],
  kept: [] as Values[],
  native: "",
  /** What the database of that version answered to each new field, and the rows that asked. */
  refused: {} as Values,
  later: {} as { document: Values; mark: Values },
};

const signedIn = async (id: string): Promise<WebActor> => ({
  kind: "user",
  id,
  credential: { kind: "web", session: await openFullSession(database, id) },
});
const sql = async <Row extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await admin.query<Row>(text, values)).rows;
/** What a refusal says, also inside a failed action, or "done". */
const said = (work: Promise<unknown>) =>
  work.then(
    () => "done",
    (error) => {
      let cause = error as Error;
      while (cause.cause instanceof Error) cause = cause.cause;
      return cause.message;
    },
  );
const violated = async (text: string, values: unknown[] = []) => {
  try {
    await admin.query(text, values);
    return "done";
  } catch (error) {
    return (error as { constraint?: string }).constraint ?? String(error);
  }
};

/** A company has one open import at a time, so another kind of rows closes the last one. */
async function session(kind: Kind) {
  if (open?.kind !== kind) {
    if (open) await closeImportSession(business, COMPANY, owner, open.session, "completed");
    const input = { source: "old", adapterKind: kind, batchKey: randomUUID() };
    open = { kind, session: await openImportSession(business, COMPANY, owner, input) };
  }
  return open.session;
}
const buyer = (name = "Anna Bianchi", who = giulia, siteId = milano) =>
  createContact(business, COMPANY, who, { kind: "person", name, siteId });

/** An order, or a quote, with a number and a total. */
const saleRow = (contact: string, values: Values = {}, document: Values = {}) => {
  next += 1;
  const base = sampleSalesRevision(marta.id, [contact]);
  return {
    ...base,
    sequence: next,
    sourceTable: "orders",
    sourceKey: String(next),
    ...values,
    document: { ...base.document, number: `DOC-${next}`, ...document },
  };
};
// The rows of these tests are also wrong on purpose, so the database answers and not the types.
const importSale = async (row: Values) =>
  importSalesRevision(business, COMPANY, owner, await session("sales"), row as never);
/** Imports a document and lets the shop see it: until a review only who follows the contact does. */
const sale = async (values: Values = {}, document: Values = {}, contact?: string) => {
  const answer = await importSale(saleRow(contact ?? (await buyer()), values, document));
  if (answer.outcome !== "applied") throw new Error(answer.outcome);
  await sql(
    "update weft.record_subjects set restricted=false where kind='sales_revision' and record_id=$1",
    [answer.targetId],
  );
  return answer.targetId;
};
const doubtful = (document: Values = {}, contact?: string) =>
  sale({ balance: "to_verify" }, document, contact);
const paidRow = (revision: string, amount: string, more: Values = {}) => ({
  sourceTable: "ledger",
  sourceKey: randomUUID(),
  authorId: marta.id,
  createdAt: "2019-11-02T08:00:00Z",
  kind: "receipt",
  revision,
  amount,
  ...more,
});
const importRow = async (row: Values) =>
  importPayment(business, COMPANY, owner, await session("payments"), row as never);
const importPaid = async (revision: string, amount: string, more: Values = {}) => {
  const answer = await importRow(paidRow(revision, amount, more));
  if (answer.outcome !== "applied") throw new Error(answer.outcome);
  return answer.targetId;
};
/** An entry about the balance itself, which has no amount of its own. */
const about = (kind: string, revision: string, more: Values = {}) =>
  importRow(paidRow(revision, "", { kind, amount: undefined, ...more }));

const view = async (item: string, who = giulia) => {
  const found = await readPayments(business, COMPANY, who, item);
  if (!found) throw new Error("Missing payments");
  return found;
};
const event = (found: PaymentView, id: string) => found.events.find((entry) => entry.id === id);
const post = (item: string, data: Values, who = giulia, request = randomUUID()) =>
  postHistoricPayment(business, COMPANY, who, item, request, {
    revision: item,
    confirmed: true,
    ...data,
  } as never) as Promise<string>;
const confirm = (item: string, paid: string, who = giulia, request = randomUUID(), more = {}) =>
  post(item, { kind: "confirmation", paid, ...more }, who, request);
const takeBack = (item: string, movement: string, who = giulia, more = {}) =>
  post(item, { kind: "withdrawal", movement, ...more }, who);
const moved = { means: "cash", paidOn: "2024-02-29" };
const pay = (item: string, amount: string, more: Values = {}) =>
  post(item, { kind: "receipt", amount, ...moved, ...more });
const undo = (item: string, amount: string, movement: string) =>
  post(item, { kind: "reversal", amount, movement, reason: "mistake", ...moved });
/** Where the page shows a document, with its figures. */
const listed = async (item: string, who = giulia) => {
  const { rows, toVerify } = await readReceivables(business, COMPANY, who);
  const [due, doubt] = [rows, toVerify.rows].map((list) =>
    list.filter((row) => row.latest === item),
  );
  return { due, doubt };
};
const euros = async (who = giulia) => {
  const { totals, toVerify } = await readReceivables(business, COMPANY, who);
  const total = totals.find(({ currency }) => currency === "EUR");
  return { due: BigInt(total?.due ?? 0), orders: total?.orders ?? 0, doubt: toVerify.count };
};
/** The entries of a document that opens its own balance. */
const ledger = (item: string) =>
  sql<{ kind: string; amount: string | null }>(
    "select kind,amount::text from weft.payment_events where lineage=$1 order by recorded_at,id",
    [item],
  );
const count = async () =>
  (await sql<{ n: number }>("select count(*)::int n from weft.payment_events"))[0]?.n;

const OLDER = "imports nothing that the database of the version before would lose";
const BEFORE = "keeps what was imported before the upgrade, and says that its day is not known";
const HOLES = "imports a payment without its day, its means or its author, and says so";
const CONSTRAINT = "refuses in the database each of these holes on what was not imported";
const DOUBT = "keeps a balance to verify apart, with no amount due, until it is confirmed";
const CONFIRM = "confirms a balance once, with what is not recorded yet";
const TWO = "does not let two people at once confirm twice";
const BACK = "brings the balance back to verify when its confirmation is reversed, also of zero";
const UNKNOWN = "leaves to verify a document without a known total";
const QUOTES = "collects an accepted quote without an order only when its balance is confirmed";
const GIVEN = "takes a confirmed balance from the import, in the row of the document or on its own";
const RIGHTS = "lets only a person who manages the payments of the document confirm";
const PAGES = "shows the balances to verify 50 at a time, and by shop";
const EXPORT = "exports what is not known in the same way";
const SHARED = "keeps to verify two orders that share the total of one quote";
const LATER = "reverses a confirmation also when a second order of the quote is imported after it";
const OLD_FORM = "answers an old form as done only while its revision is the last and has a total";
const ERASED = "takes nothing for a contact whose data were erased";
const REVISED = "reverses a confirmation also when a later revision has no known total";
const COPY = "asks in the copy for a payment only for what is still due";
const PLAN = "counts a confirmation in an instalment plan as a payment";

beforeAll(async () => {
  database = await createTestDatabase({ migrate: false });
  business = database.pool(BUSINESS_ROLE);
  admin = await database.connect("admin");
  // As every connection of the program: a contact that this one erases belongs to a company.
  await sql("select set_config('weft.company_id',$1,false)", [COMPANY]);
  const runtime = database.pool(RUNTIME_ROLE);
  const migrator = await database.connect(MIGRATOR_ROLE);
  const shipped = await loadShippedMigrations();
  await migrate(
    migrator,
    shipped.slice(
      0,
      shipped.findIndex(({ name }) => name === "0177_balance_to_verify"),
    ),
  );
  await withCompany(runtime, COMPANY, (client) =>
    client.query("insert into weft.companies(id,name) values($1,'Bottega Esempio')", [COMPANY]),
  );
  const hash = async () => "scrypt:test-only-hash";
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
  barrier = vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  for (const plugin of ["com.weft.tax-it", VENDITE_ID])
    await installOfficialPlugin(business, COMPANY, owner, plugin);
  await selectRegime(business, COMPANY, owner, "it");

  old.sale = await sale();
  old.quote = await sale({ kind: "quote" });
  old.rows = [paidRow(old.sale, "300"), paidRow(old.quote, "100")];
  for (const row of old.rows) await importRow(row);
  await pay(old.sale, "2");
  // A payment that Weft took before it asked for the day and the means.
  old.native = randomUUID();
  await sql(
    `insert into weft.payment_events(company_id,id,request_id,actor,lineage,revision_id,kind,amount,input)
      values($1,$2,gen_random_uuid(),$3,$4,$4,'receipt',1,'{"kind":"receipt","amount":"1"}')`,
    [COMPANY, old.native, giulia.id, old.sale],
  );
  const written = "select (select count(*) from weft.import_records)::int n";
  const [before] = await sql(written);
  const contact = await buyer();
  old.later = {
    document: saleRow(contact, { balance: "to_verify" }),
    mark: paidRow(old.sale, "", { kind: "unverified", amount: undefined }),
  };
  const paid = { paid: "500", createdAt: "2026-01-10T09:00:00Z", authorId: marta.id };
  const given = saleRow(contact, { balance: paid });
  const word = { kind: "confirmation", amount: undefined, paid: "500" };
  const nobody = { authorId: undefined, authorNotRecorded: true };
  old.refused = {
    document: await said(importSale(old.later.document)),
    "document, paid": await said(importSale(given)),
    mark: await said(importRow(old.later.mark)),
    word: await said(importRow(paidRow(old.sale, "", word))),
    author: await said(importRow(paidRow(old.sale, "1", nobody))),
    "both forms": await said(importRow(paidRow(old.sale, "1", { authorNotRecorded: true }))),
    means: await said(importRow(paidRow(old.sale, "1", { means: "cash" }))),
    day: await said(importRow(paidRow(old.sale, "1", { paidOn: "2019-11-01" }))),
    "nothing written": await sql(written),
  };
  old.refused["written before"] = [before];
  const kept = "select * from weft.payment_events order by id";
  old.kept = await sql(kept);
  await migrate(
    migrator,
    shipped.filter(({ version }) => version <= 182),
  );
  expect(await readOrderCancellation(business, COMPANY, giulia, old.sale)).toBeNull();
  expect(await view(old.sale)).toMatchObject({ historical: true, cancelled: false });
  await migrate(migrator, shipped);
  expect(await sql(kept)).toEqual(old.kept.map((row) => expect.objectContaining(row)));
  await applyMutant(admin, BALANCE_MUTANTS, process.env.WEFT_RECORD_MUTANT);
});

afterAll(async () => {
  barrier?.mockRestore();
  await database?.drop();
});

it(OLDER, async () => {
  const { "nothing written": after, "written before": before, ...said_ } = old.refused;
  const older = (field: string) =>
    `invalid import input (${field}): this database is older than the field. Update Weft, then import the row again`;
  expect(said_).toEqual({
    document: older("balance"),
    "document, paid": older("balance"),
    mark: older("kind"),
    word: older("kind"),
    author: older("authorNotRecorded"),
    "both forms": older("authorNotRecorded"),
    means: older("means"),
    day: older("paidOn"),
  });
  expect(after, "nothing written").toEqual(before);
  // The same rows come in after the update, with all that they say.
  const answer = (await importSale(old.later.document)) as { outcome: string; targetId: string };
  expect(answer).toMatchObject({ outcome: "applied" });
  expect((await ledger(answer.targetId)).map(({ kind }) => kind)).toEqual(["unverified"]);
});

it(BEFORE, async () => {
  for (const row of old.rows) expect(await importRow(row)).toMatchObject({ outcome: "skipped" });
  const found = await view(old.sale);
  expect(found).toMatchObject({ net: "303", total: TOTAL, editable: true });
  expect(found, "no doubt").not.toHaveProperty("balance");
  const [imported, ...ours] = found.events;
  expect(imported, "imported day").toMatchObject({ amount: "300", dateNotRecorded: true });
  expect(ours).toHaveLength(2);
  // Weft wrote these two, so the day of the record is a day that it knows.
  for (const entry of ours) expect(entry, "our day").not.toHaveProperty("dateNotRecorded");
  for (const entry of found.events) expect(entry).not.toHaveProperty("authorNotRecorded");
  const [row] = (await listed(old.sale)).due ?? [];
  expect(row, "still to collect").toMatchObject({ total: TOTAL, net: "303" });
  expect(row).not.toHaveProperty("quote");
  expect(await listed(old.quote), "quote without a word").toEqual({ due: [], doubt: [] });
  await pay(old.sale, "1");
});

it(HOLES, async () => {
  const item = await sale();
  const nobody = { authorId: undefined, authorNotRecorded: true };
  const row = paidRow(item, "100", nobody);
  const made = await importRow(row);
  const whole = await importPaid(item, "200", { means: "cheque", paidOn: "1999-12-31" });
  const day = await importPaid(item, "10", { paidOn: "2019-11-01", means: null });
  const back = await importPaid(item, "5", { kind: "reversal" });
  const found = await view(item);
  expect(event(found, (made as { targetId: string }).targetId), "all holes").toMatchObject({
    author: null,
    authorNotRecorded: true,
    dateNotRecorded: true,
    means: null,
    paidOn: null,
  });
  expect(event(found, whole), "known").toMatchObject({
    author: "Marta",
    means: "cheque",
    paidOn: "1999-12-31",
  });
  for (const id of [whole, day])
    expect(event(found, id), "known day").not.toHaveProperty("dateNotRecorded");
  expect(event(found, back), "reversal").toMatchObject({ dateNotRecorded: true });
  expect(found.net).toBe("305");

  const written = await count();
  expect(await importRow(row), "again").toMatchObject({ outcome: "skipped" });
  const invalid = "invalid day or means of a historic payment";
  const wrong: [string, Values, string][] = [
    ["no author", { authorId: undefined }, "invalid payment import"],
    ["null author", { authorId: null }, "invalid payment import"],
    ["both", { authorNotRecorded: true }, "invalid import declaration"],
    ["false", { ...nobody, authorNotRecorded: false }, "invalid import declaration"],
    ["means", { means: "gold" }, invalid],
    ["day in words", { paidOn: "yesterday" }, invalid],
    ["day as a number", { paidOn: 20240229 }, invalid],
    ["day too old", { paidOn: "1899-12-31" }, invalid],
    ["day to come", { paidOn: "2999-01-01" }, invalid],
  ];
  for (const [name, values, message] of wrong)
    expect(await said(importRow(paidRow(item, "1", values))), name).toBe(message);
  expect(await count(), "nothing written").toBe(written);
});

it(CONSTRAINT, async () => {
  const item = await sale();
  const receipt = await importPaid(item, "10");
  const add = (columns: Values) => {
    const row = {
      company_id: COMPANY,
      request_id: randomUUID(),
      actor: giulia.id,
      lineage: item,
      revision_id: item,
      kind: "receipt",
      amount: "1",
      input: moved as Values,
      ...columns,
    };
    const names = Object.keys(row);
    return violated(
      `insert into weft.payment_events(${names}) values(${names.map((_, i) => `$${i + 1}`)})`,
      Object.values(row),
    );
  };
  const nobody = { ...moved, authorNotRecorded: true };
  const [imported] = await sql<{ id: string }>(
    "select id from weft.import_records where target_id=$1",
    [receipt],
  );
  const [document] = await sql<{ id: string }>(
    "select id from weft.import_records where target_id=$1",
    [item],
  );
  expect(await add({ actor: null, input: nobody }), "author").toBe(
    "payment_events_author_recorded",
  );
  for (const kind of ["receipt", "reversal"])
    for (const input of [{}, { means: "cash" }, { paidOn: "2024-02-29" }])
      expect(await add({ kind, input }), "day and means").toBe("payment_events_moved");
  expect(await add({ kind: "unverified", amount: null }), "doubt").toBe(
    "payment_events_unverified",
  );
  expect(await add({ from_document: true }), "document").toBe("payment_events_document");
  // The receipt is the one of the entry itself, or the one of the document that it came with.
  expect(await add({ receipt_id: imported?.id, input: {} }), "receipt of another").toBe(
    "payment_events_receipt",
  );
  expect(await add({ receipt_id: document?.id, input: {} }), "receipt of a document").toBe(
    "payment_events_receipt",
  );
  expect(
    await add({ receipt_id: document?.id, from_document: true, actor: null, input: {} }),
    "author without a word",
  ).toBe("payment_events_author_recorded");
  expect(await add({ amount: "0" }), "zero").toBe("payment_events_amount_check");
  expect(await add({ kind: "confirmation", amount: "-1" }), "less").toBe(
    "payment_events_amount_check",
  );
});

it(DOUBT, async () => {
  const before = await euros();
  const contact = await buyer("Bruno Neri");
  const row = saleRow(contact, { balance: "to_verify" });
  const answer = await importSale(row);
  const inRow = (answer as { targetId: string }).targetId;
  await sql(
    "update weft.record_subjects set restricted=false where kind='sales_revision' and record_id=$1",
    [inRow],
  );
  const alone = await sale();
  expect((await euros()).due, "without a word").toBe(before.due + 1102n);
  const mark = paidRow(alone, "", { kind: "unverified", amount: undefined });
  await importRow(mark);
  const paid = await importPaid(alone, "300");
  await importPaid(alone, "802", { kind: "plan", count: 2, firstDue: "2020-01-31" });
  expect(await euros(), "not in the total").toEqual({ ...before, doubt: before.doubt + 2 });
  expect(await listed(inRow), "in the row").toEqual({
    due: [],
    doubt: [
      expect.objectContaining({
        contact,
        name: "Bruno Neri",
        total: TOTAL,
        net: "0",
        day: "2019-10-10",
      }),
    ],
  });
  const { due, doubt } = await listed(alone);
  expect(due, "not late").toEqual([]);
  expect(doubt?.[0], "alone").toMatchObject({ total: TOTAL, net: "300", currency: "EUR" });
  for (const field of ["due", "late", "plan"]) expect(doubt?.[0]).not.toHaveProperty(field);

  const written = await count();
  expect(await importSale(row), "row again").toMatchObject({ outcome: "skipped" });
  expect(await importRow(mark), "mark again").toMatchObject({ outcome: "skipped" });
  expect(await count(), "second run").toBe(written);
  // The document does not repeat a word that a person can change.
  const [stored] = await sql<{ payload: Values }>(
    "select payload from weft.sales_revisions where id=$1",
    [inRow],
  );
  expect(stored?.payload).not.toHaveProperty("balance");

  const found = await view(alone);
  expect(found, "said").toMatchObject({ balance: "to_verify", net: "300", editable: true });
  expect(await said(pay(alone, "1")), "new payment").toBe("balance to verify");
  await undo(alone, "50", paid);
  expect((await view(alone)).net, "reversal").toBe("250");
  expect(await said(undo(alone, "251", paid)), "more than it").toBe("payment exceeds balance");
});

it(CONFIRM, async () => {
  const contact = await buyer("Carla Neri");
  const item = await doubtful({}, contact);
  await importPaid(item, "300");
  const wrong: [string, string, Values, string][] = [
    ["less", "299", {}, "more is already recorded than the amount paid in all"],
    ["more", "1103", {}, "payment exceeds balance"],
    ["not whole", "3.5", {}, "invalid amount paid in all"],
    ["negative", "-1", {}, "invalid amount paid in all"],
    ["unknown key", "500", { note: "Anna" }, "invalid movement"],
    ["not confirmed", "500", { confirmed: false }, "payment denied"],
    ["stale", "500", { revision: randomUUID() }, "stale payment"],
  ];
  for (const [name, paid, more, message] of wrong)
    expect(await said(confirm(item, paid, giulia, randomUUID(), more)), name).toBe(message);
  expect(await ledger(item), "nothing written").toHaveLength(2);

  const before = await euros();
  const request = randomUUID();
  const made = await confirm(item, "500", giulia, request);
  const found = await view(item);
  expect(found, "confirmed").toMatchObject({ balance: "confirmed", net: "500" });
  expect(event(found, made), "entry").toMatchObject({
    kind: "confirmation",
    paid: "500",
    amount: "200",
    author: "Giulia",
    imported: false,
  });
  expect(balanceConfirmation(found)?.id).toBe(made);
  expect(await euros(), "to collect").toEqual({
    due: before.due + 602n,
    orders: before.orders + 1,
    doubt: before.doubt - 1,
  });

  expect(await confirm(item, "500", giulia, request), "same request").toBe(made);
  expect(await confirm(item, "500", marta).catch(String), "another person").toBe(made);
  expect(await said(confirm(item, "600", marta)), "another amount").toBe(
    "the balance of these documents is already confirmed",
  );
  expect(await ledger(item), "once").toHaveLength(3);
  await pay(item, "602");
  expect((await listed(item)).due, "paid").toEqual([]);
  // Who still has the old page open does not hear that 500 was confirmed again.
  expect(await said(confirm(item, "500", marta)), "old page").toBe(
    "the balance of these documents is already confirmed",
  );

  const history = await readRecordHistory(business, COMPANY, giulia, "contact", contact, null);
  const facts = history?.rows.filter(
    ({ action, outcome }) => outcome === "succeeded" && action === "core.payment.balance_confirmed",
  );
  expect(facts, "history").toHaveLength(1);
  // An order that nobody put in doubt has nothing to confirm.
  expect(await said(confirm(await sale(), "0")), "no doubt").toBe("nothing to verify");
});

it(TWO, async () => {
  const item = await doubtful();
  await sql(`create function public.slow_payment() returns trigger language plpgsql as
    $$ begin perform pg_sleep(1); return new; end $$`);
  await sql(`create trigger slow_payment before insert on weft.payment_events
    for each row execute function public.slow_payment()`);
  try {
    const both = [confirm(item, "400"), confirm(item, "700", marta)];
    const answers = await Promise.all(both.map(said));
    expect(
      answers.filter((answer) => answer === "done"),
      "one",
    ).toHaveLength(1);
  } finally {
    await sql("drop trigger slow_payment on weft.payment_events");
    await sql("drop function public.slow_payment()");
  }
  expect(await ledger(item)).toHaveLength(2);
});

it(BACK, async () => {
  const contact = await buyer("Dora Neri");
  const item = await doubtful({}, contact);
  const zero = await confirm(item, "0");
  expect((await listed(item)).due?.[0], "all to pay").toMatchObject({ total: TOTAL, net: "0" });
  expect(await said(takeBack(item, randomUUID())), "another entry").toBe("stale payment");
  expect(await said(takeBack(item, zero, giulia, { amount: "5" })), "a part").toBe(
    "invalid movement",
  );
  await takeBack(item, zero, marta);
  const again = await view(item);
  expect(again, "again to verify").toMatchObject({ balance: "to_verify", net: "0" });
  expect(again.withdrawable, "taken back").toBeUndefined();
  expect((await listed(item)).doubt, "list").toHaveLength(1);
  expect(await said(takeBack(item, zero)), "twice").toBe("payment denied");

  // The second word counts, and a payment recorded after it stays when it goes.
  const second = await confirm(item, "900");
  const later = await pay(item, "150");
  const open = await view(item);
  expect(open.net).toBe("1050");
  expect(reversiblePayments(open), "form").toEqual([
    expect.objectContaining({ id: later, left: 150n }),
  ]);
  await takeBack(item, second);
  expect(await view(item), "with a payment").toMatchObject({ balance: "to_verify", net: "150" });
  await undo(item, "150", later);

  // An imported reversal names no payment, so what is left of one can be more than what it covers.
  const mixed = await doubtful();
  const paid = await importPaid(mixed, "500");
  await importPaid(mixed, "200", { kind: "reversal" });
  const word = await confirm(mixed, "800");
  expect(reversiblePayments(await view(mixed))[0]?.left, "form left").toBe(300n);
  expect(await said(undo(mixed, "301", paid)), "money of the confirmation").toBe(
    "payment exceeds balance",
  );
  await undo(mixed, "300", paid);
  await takeBack(mixed, word);
  expect((await view(mixed)).net, "never below zero").toBe("0");

  const history = await readRecordHistory(business, COMPANY, giulia, "contact", contact, null);
  const steps = history?.rows.filter(
    ({ action, outcome }) => outcome === "succeeded" && action.startsWith("core.payment.balance_"),
  );
  expect(steps?.map(({ action }) => action).sort(), "both steps").toEqual([
    "core.payment.balance_confirmed",
    "core.payment.balance_confirmed",
    "core.payment.balance_reopened",
    "core.payment.balance_reopened",
  ]);
});

it(UNKNOWN, async () => {
  const plain = [{ id: "one", text: "Table", quantity: 1, extensions: [], money: null }];
  const item = await doubtful({ money: null, lines: plain });
  expect((await listed(item)).doubt?.[0], "listed").toMatchObject({ total: null, currency: null });
  expect(await view(item), "said").toMatchObject({
    balance: "to_verify",
    total: null,
    editable: false,
  });
  expect(await said(confirm(item, "0")), "person").toBe("Payment denied");
  const unknown = "the total of this document is not known, so its balance cannot be confirmed";
  expect(await said(about("confirmation", item, { paid: "0" })), "import").toBe(unknown);
  expect((await view(item)).balance).toBe("to_verify");
});

it(REVISED, async () => {
  const contact = await buyer("Ida Neri");
  const plain = [{ id: "one", text: "Table", quantity: 1, extensions: [], money: null }];
  next += 1;
  const sequence = next;
  const first = await sale(
    { balance: "to_verify", sequence },
    { number: `DOC-${sequence}` },
    contact,
  );
  const paid = await importPaid(first, "300");
  const word = await confirm(first, "500");
  const revised = async (revision: number, previousId: string, document: Values) =>
    sale({ previousId, sequence }, { number: `DOC-${sequence}`, revision, ...document }, contact);
  const before = await euros();
  const second = await revised(2, first, { money: null, lines: plain });
  expect(await view(second), "said").toMatchObject({
    balance: "to_verify",
    total: null,
    net: "500",
    editable: true,
  });
  const { due, doubt } = await listed(second);
  expect(due, "nothing to collect").toEqual([]);
  expect(doubt, "in a list").toEqual([expect.objectContaining({ total: null, net: "500" })]);
  expect(await euros(), "not in the total").toMatchObject({ doubt: before.doubt + 1 });
  // Only the confirmation can go: the money of a document without a total takes nothing else.
  expect(await said(undo(second, "50", paid)), "reversal of a payment").toBe("payment denied");
  expect(await said(pay(second, "1")), "payment").toBe("payment denied");
  expect(await said(confirm(second, "600", marta)), "confirmation").toBe("payment denied");
  await takeBack(second, word);
  expect(await view(second), "reversed").toMatchObject({
    balance: "to_verify",
    net: "300",
    editable: false,
  });
  expect((await listed(second)).doubt, "still in the list").toHaveLength(1);
  // A later revision that has a total again makes the balance one that a person can confirm.
  const third = await revised(3, second, {});
  await confirm(third, "300");
  expect((await listed(third)).due?.[0], "to collect").toMatchObject({ total: TOTAL, net: "300" });
});

it(ERASED, async () => {
  const contact = await buyer("Lino Neri");
  const item = await doubtful({}, contact);
  const other = await doubtful({}, contact);
  const word = await confirm(other, "10");
  await sql("update weft.contacts set erased_at=now() where id=$1", [contact]);
  expect(await said(confirm(item, "0")), "confirmation").toBe("Payment denied");
  expect(await said(takeBack(other, word)), "reversal").toBe("Payment denied");
  expect(await readPayments(business, COMPANY, giulia, item), "page").toBeNull();
});

it(QUOTES, async () => {
  const contact = await buyer("Elio Neri");
  const quote = await sale({ kind: "quote" }, {}, contact);
  const paid = await importPaid(quote, "100");
  expect(await view(quote), "closed").toMatchObject({ editable: false, contact: null });
  expect(await listed(quote), "without a word").toEqual({ due: [], doubt: [] });
  await about("unverified", quote);
  const { due, doubt } = await listed(quote);
  expect(due).toEqual([]);
  expect(doubt?.[0], "to verify").toMatchObject({ quote: true, net: "100" });
  expect(await said(confirm(quote, "400", luca)), "another shop").toBe("Payment denied");
  const word = await confirm(quote, "400");
  expect((await listed(quote)).due?.[0], "confirmed").toMatchObject({
    quote: true,
    total: TOTAL,
    net: "400",
  });
  await undo(quote, "50", paid);
  await pay(quote, "50");

  // The order of the same sale comes later. The money is on the one balance that both have.
  const before = await euros();
  const order = await sale({ quoteId: quote, evidence: "Same sale" }, {}, contact);
  expect(await listed(quote), "no longer the quote").toEqual({ due: [], doubt: [] });
  const [row] = (await listed(order)).due ?? [];
  expect(row, "the order").toMatchObject({ total: TOTAL, net: "400" });
  expect(row).not.toHaveProperty("quote");
  expect(await euros(), "once").toEqual(before);
  await takeBack(order, word);
  expect((await listed(order)).doubt, "order to verify").toHaveLength(1);
  expect((await view(quote)).balance).toBe("to_verify");
});

it(GIVEN, async () => {
  const said_ = { paid: "500", createdAt: "2026-01-10T09:00:00Z", authorId: marta.id };
  const row = saleRow(await buyer(), { balance: { ...said_, means: "transfer" } });
  const answer = await importSale(row);
  const inRow = (answer as { targetId: string }).targetId;
  const found = await view(inRow);
  expect(found, "in the row").toMatchObject({ balance: "confirmed", net: "500" });
  expect(found.events, "row entry").toEqual([
    expect.objectContaining({
      kind: "confirmation",
      paid: "500",
      amount: "500",
      author: "Marta",
      means: "transfer",
      paidOn: null,
      imported: true,
    }),
  ]);
  expect(new Date(found.events[0]?.date ?? 0).toISOString()).toBe("2026-01-10T09:00:00.000Z");
  const nobody = { authorId: undefined, authorNotRecorded: true };
  const own = await sale();
  await importPaid(own, "200");
  await about("confirmation", own, { paid: "500", paidOn: "2019-12-01", ...nobody });
  const alone = await view(own);
  expect(alone, "on its own").toMatchObject({ balance: "confirmed", net: "500" });
  expect(balanceConfirmation(alone), "part").toMatchObject({
    amount: "300",
    paidOn: "2019-12-01",
    authorNotRecorded: true,
  });
  expect((await listed(own)).due?.[0]).toMatchObject({ net: "500" });

  const written = await count();
  expect(await importSale(row), "again").toMatchObject({ outcome: "skipped" });
  const already = "the balance of these documents is already confirmed";
  expect(await said(importPaid(own, "1")), "one more payment").toBe(already);
  expect(await said(importPaid(own, "1", { kind: "reversal" })), "one more reversal").toBe(already);
  expect(await said(about("unverified", own)), "doubt after").toBe(already);
  expect(await said(about("confirmation", own, { paid: "500" })), "twice").toBe(already);
  const invalid = "invalid balance";
  const wrong: [string, unknown, string][] = [
    ["another word", "paid", invalid],
    ["null", null, invalid],
    ["no day of the word", { ...said_, createdAt: undefined }, invalid],
    ["no author", { ...said_, authorId: undefined }, invalid],
    ["unknown key", { ...said_, note: "x" }, invalid],
    ["a kind", { ...said_, paid: undefined, kind: "receipt" }, invalid],
    ["a revision", { ...said_, revision: inRow }, invalid],
    ["means", { ...said_, means: "gold" }, invalid],
    ["no amount", { ...said_, paid: undefined }, "invalid amount paid in all"],
    ["number", { ...said_, paid: "1.5" }, "invalid amount paid in all"],
    ["too much", { ...said_, paid: "1103" }, "payment exceeds balance"],
  ];
  const contact = await buyer();
  for (const [name, balance, message] of wrong)
    expect(await said(importSale(saleRow(contact, { balance }))), name).toBe(message);
  expect(await said(about("unverified", await sale(), { amount: "5" })), "amount of a doubt").toBe(
    invalid,
  );
  expect(await count(), "nothing written").toBe(written);
  // What moves no money still comes in, and so does a payment once the balance is open again.
  await importPaid(own, "5", { kind: "void" });
  await takeBack(own, balanceConfirmation(await view(own))?.id as string);
  await importPaid(own, "1");
  expect(await view(own), "open again").toMatchObject({ balance: "to_verify", net: "201" });
});

it(RIGHTS, async () => {
  const item = await doubtful();
  expect(await said(confirm(item, "0", luca)), "another shop").toBe("Payment denied");
  expect(await said(confirm(item, "0", rita)), "reader").toBe("Payment denied");
  expect((await listed(item, rita)).doubt, "reader sees it").toHaveLength(1);
  expect(await listed(item, luca), "another shop sees nothing").toEqual({ due: [], doubt: [] });
  // The history says what was done, so one kind of entry never goes under the name of another.
  const contact = (await view(item)).contact as string;
  const call = (action: string, data: Values) =>
    performAction(business, {
      companyId: COMPANY,
      actor: giulia,
      via: "web",
      action,
      target: { kind: "contact", id: contact },
      input: { item, request: randomUUID(), data: { revision: item, confirmed: true, ...data } },
    });
  const word = { kind: "confirmation", paid: "0" };
  expect(await said(call("core.payment.historic_recorded@1", word)), "as a payment").not.toBe(
    "done",
  );
  expect(await said(call("core.payment.balance_reopened@1", word)), "as a reversal").not.toBe(
    "done",
  );
  expect((await view(item)).balance).toBe("to_verify");
  expect(await said(call("core.payment.balance_confirmed@1", word)), "as itself").toBe("done");
});

it(PAGES, async () => {
  const contact = await buyer("Fabio Neri", luca, torino);
  const made: string[] = [];
  for (let day = 0; day < 51; day++)
    made.push(
      await doubtful(
        { date: new Date(Date.UTC(2001, 0, 60 - day)).toISOString().slice(0, 10) },
        contact,
      ),
    );
  const kept = await sale({}, {}, contact);
  const first = await readReceivables(business, COMPANY, luca, { shop: torino });
  expect(first.toVerify.count, "all of them").toBe(51);
  expect(first.toVerify.rows.map((row) => row.latest)).toEqual(made.slice(1).reverse());
  const second = await readReceivables(business, COMPANY, luca, {
    shop: torino,
    verify: first.toVerify.next,
  });
  expect(
    second.toVerify.rows.map((row) => row.latest),
    "rest",
  ).toEqual(made.slice(0, 1));
  expect(second.toVerify.next).toBeNull();
  // Each list turns its own pages.
  expect(
    second.rows.map((row) => row.latest),
    "to collect",
  ).toEqual([kept]);
  const [row] = second.rows;
  const after = { due: null, day: row?.day as string, root: row?.root as string };
  const past = await readReceivables(business, COMPANY, luca, { shop: torino, after });
  expect(past.rows, "past the end").toEqual([]);
  expect(past.toVerify.rows).toHaveLength(50);
  expect((await readReceivables(business, COMPANY, owner, { shop: milano })).toVerify.rows).toEqual(
    expect.not.arrayContaining([expect.objectContaining({ latest: made[0] })]),
  );
  expect(first.shops.map(({ id }) => id)).toContain(torino);
});

it(EXPORT, async () => {
  const contact = await buyer("Gina Neri");
  const item = await doubtful({}, contact);
  await importPaid(item, "100", { authorId: undefined, authorNotRecorded: true });
  await importPaid(item, "50", moved);
  await confirm(item, "200");
  await sql("update weft.contacts set assignee=$2 where id=$1", [contact, owner.id]);
  const exported = (await personRights(business, COMPANY, owner, contact, "export")) as unknown as {
    data: { payments: Values[] };
  };
  const of = (kind: string, amount: string | null) =>
    exported.data.payments.find((row) => row.kind === kind && row.amount === amount);
  expect(of("receipt", "100"), "not known").toMatchObject({
    date: null,
    means: null,
    dateNotRecorded: true,
    authorNotRecorded: true,
  });
  expect(of("receipt", "50"), "known").toMatchObject({ date: "2024-02-29", means: "cash" });
  expect(of("receipt", "50")).not.toHaveProperty("dateNotRecorded");
  expect(of("unverified", null), "doubt").toBeDefined();
  expect(of("confirmation", "50"), "word").toMatchObject({ paid: "200" });
});

it(SHARED, async () => {
  const contact = await buyer();
  const quote = await sale({ kind: "quote" }, {}, contact);
  const link = { quoteId: quote, evidence: "Same sale" };
  await sale(link, {}, contact);
  const other = await sale(link, {}, contact);
  await about("unverified", other);
  const { toVerify } = await readReceivables(business, COMPANY, giulia);
  const [row] = toVerify.rows.filter((entry) => entry.root === quote);
  expect(row?.shared, "names").toHaveLength(2);
  expect(await said(confirm(row?.latest as string, "0")), "person").toBe("Payment denied");
  // The import has the rule of the page.
  const several = "several orders share this balance, so it cannot be confirmed";
  expect(await said(about("confirmation", other, { paid: "0" })), "import").toBe(several);
  const balance = { paid: "0", createdAt: "2026-01-10T09:00:00Z", authorId: marta.id };
  expect(await said(importSale(saleRow(contact, { ...link, balance }))), "in the row").toBe(
    several,
  );
});

it(LATER, async () => {
  const contact = await buyer("Nora Neri");
  const quote = await sale({ kind: "quote" }, {}, contact);
  const link = { quoteId: quote, evidence: "Same sale" };
  const first = await sale({ ...link, balance: "to_verify" }, {}, contact);
  const paid = await importPaid(first, "100");
  const word = await confirm(first, "400");
  expect(await view(first), "one order").toMatchObject({ editable: true, withdrawable: true });
  const second = await sale(link, {}, contact);
  const found = await view(first);
  expect(found, "shared").toMatchObject({
    balance: "confirmed",
    net: "400",
    editable: false,
    withdrawable: true,
  });
  expect(found.shared, "names").toHaveLength(2);
  const { latest } = found;
  const at = { revision: latest };

  // Nothing else can be written on a balance that two orders share.
  const receipt = { kind: "receipt", amount: "1", ...moved, ...at };
  expect(await said(post(first, receipt)), "payment").toBe("payment denied");
  const part = { kind: "reversal", amount: "1", movement: paid, reason: "mistake", ...moved };
  expect(await said(post(first, { ...part, ...at })), "reversal").toBe("payment denied");
  for (const amount of ["400", "500"])
    expect(await said(confirm(first, amount, marta, randomUUID(), at)), `confirms ${amount}`).toBe(
      "payment denied",
    );

  // Who only reads, or cannot work on each of the documents, cannot take it back either.
  const denied = async (who: WebActor, name: string) => {
    expect((await readPayments(business, COMPANY, who, first))?.withdrawable, name).toBeUndefined();
    expect(await said(takeBack(first, word, who, at)), name).toBe("Payment denied");
  };
  await denied(rita, "reader");
  expect(await said(takeBack(first, word, luca, at)), "another shop").toBe("Payment denied");
  const direct = (contact: string) =>
    performAction(business, {
      companyId: COMPANY,
      actor: giulia,
      via: "web",
      action: "core.payment.balance_reopened@1",
      target: { kind: "contact", id: contact },
      input: {
        item: first,
        request: randomUUID(),
        data: { kind: "withdrawal", movement: word, confirmed: true, ...at },
      },
    });
  // A review can give each document its own contacts.
  const people = [contact, await buyer("Olga Neri"), await buyer("Pia Neri")];
  const names = ["quote", "first order", "second order"];
  for (const [index, document] of [quote, first, second].entries())
    await sql(
      "update weft.record_subjects set subject_id=$2 where kind='sales_revision' and record_id=$1",
      [document, people[index]],
    );
  for (const [index, name] of names.entries()) {
    const erase = "update weft.contacts set erased_at=$2 where id=$1";
    await sql(erase, [people[index], new Date()]);
    await denied(giulia, `erased, ${name}`);
    expect(await said(direct(people[(index + 1) % 3] as string)), "direct").toMatch(
      /payment denied|does not admit the call/,
    );
    // Nothing brings an erased contact back, so only a test can.
    await sql("set session_replication_role=replica");
    await sql(erase, [people[index], null]);
    await sql("set session_replication_role=origin");
  }
  const scope = `update weft.role_grants g set scope=$1 from weft.roles r where r.id=g.role_id
    and r.ready_key='site_manager' and g.resource='quote' and g.operation='update'`;
  const assign = "update weft.contacts set assignee=$2 where id=$1";
  await sql(scope, ["own"]);
  try {
    for (const person of people) await sql(assign, [person, marta.id]);
    expect((await view(first, marta)).withdrawable, "own documents").toBe(true);
    for (const [index, name] of names.entries()) {
      await sql(assign, [people[index], giulia.id]);
      await denied(marta, `of a colleague, ${name}`);
      await sql(assign, [people[index], marta.id]);
    }
    for (const person of people) await sql(assign, [person, giulia.id]);
  } finally {
    await sql(scope, ["site"]);
  }

  expect(await said(takeBack(first, paid, giulia, at)), "a payment").toBe("stale payment");
  expect(await said(takeBack(first, randomUUID(), giulia, at)), "another entry").toBe(
    "stale payment",
  );
  expect(await said(takeBack(first, word, giulia, { revision: randomUUID() })), "stale").toBe(
    "stale payment",
  );
  const before = await euros();
  await takeBack(second, word, giulia, at);
  const after = await view(first);
  expect(after, "to verify").toMatchObject({ balance: "to_verify", net: "100", editable: false });
  expect(after.withdrawable, "once").toBeUndefined();
  expect(
    after.events.map(({ kind }) => kind),
    "both steps",
  ).toEqual(expect.arrayContaining(["confirmation", "withdrawal"]));
  expect((await listed(latest)).doubt, "in the list").toEqual([
    expect.objectContaining({ net: "100" }),
  ]);
  expect((await euros()).doubt, "counted").toBe(before.doubt + 1);
  expect(await said(takeBack(first, word, marta, at)), "twice").toBe("Payment denied");
  expect(await said(confirm(first, "300", marta, randomUUID(), at)), "again").toBe(
    "Payment denied",
  );
  expect((await view(first)).net, "nothing more").toBe("100");
});

it(OLD_FORM, async () => {
  const contact = await buyer("Sara Neri");
  const plain = [{ id: "one", text: "Table", quantity: 1, extensions: [], money: null }];
  next += 1;
  const sequence = next;
  const number = `DOC-${sequence}`;
  const first = await sale({ balance: "to_verify", sequence }, { number }, contact);
  await importPaid(first, "300");
  const request = randomUUID();
  const word = await confirm(first, "600", giulia, request);
  const revised = (revision: number, previousId: string, document: Values) =>
    sale({ previousId, sequence }, { number, revision, ...document }, contact);
  const second = await revised(2, first, { money: null, lines: plain });
  expect((await view(second)).balance).toBe("to_verify");
  // The page says "to verify", so nobody may hear that the balance was saved.
  expect(await said(confirm(first, "600", marta)), "old form").toBe("payment denied");
  expect(await said(confirm(second, "600", marta)), "no total").toBe("payment denied");
  expect(await confirm(first, "600", giulia, request), "same request").toBe(word);
  const third = await revised(3, second, {});
  expect(await said(confirm(first, "600", marta)), "older revision").toBe("stale payment");
  expect(await confirm(third, "600", marta), "last revision").toBe(word);
  expect(await confirm(first, "600", giulia, request), "same request, later").toBe(word);
  expect(await ledger(first), "nothing written").toHaveLength(3);
});

it(PLAN, async () => {
  const item = await doubtful();
  await importPaid(item, "1102", { kind: "plan", count: 2, firstDue: "2024-01-31" });
  const word = await confirm(item, "551");
  expect((await listed(item)).due?.[0], "second instalment").toMatchObject({ due: "2024-02-29" });
  await takeBack(item, word);
  await confirm(item, "0");
  expect((await listed(item)).due?.[0], "first instalment").toMatchObject({
    due: "2024-01-31",
    late: true,
  });
});

it(COPY, async () => {
  const account = await importRow({
    ...paidRow("", ""),
    revision: undefined,
    amount: undefined,
    kind: "account",
    details: "Bank IT00",
  });
  const { targetId } = account as { targetId: string };
  const copy = async (item: string) =>
    (await downloadPaymentCopy(business, COMPANY, giulia, item, targetId, "en"))?.body;
  const item = await doubtful();
  expect(await copy(item), "to verify").toBeUndefined();
  const word = await confirm(item, "0");
  // Nothing was received: the bytes are those of the document with the bank account, and no more.
  const whole = await copy(item);
  const row = await readSalesRevision(business, COMPANY, giulia, item);
  const input = salesPrintInput(row as never, "en");
  const [base, fonts] = await Promise.all([loadPrintTemplate(), loadPrintFonts()]);
  const template = {
    ...base,
    labels: { ...base.labels, en: { ...base.labels.en, title: "Payment copy" } },
  };
  const drawn = async (more: Values) => {
    const terms = "Bank account\nBank IT00";
    return new Uint8Array(
      (await renderQuotePdf(template, fonts, { ...input, terms, ...more })).bytes,
    );
  };
  expect(whole, "nothing received").toEqual(await drawn({}));
  await takeBack(item, word);
  await confirm(item, "500");
  expect(await copy(item), "a part received").toEqual(await drawn({ received: 500n }));
  await pay(item, "602");
  expect(await copy(item), "nothing due").toBeUndefined();
  const unknown = await sale(
    {},
    {
      money: null,
      lines: [{ ...input.lines[0], id: "one", quantity: 1, extensions: [], money: null }],
    },
  );
  expect(await copy(unknown), "no total, nothing received").toBeDefined();
  await importPaid(unknown, "5");
  expect(await copy(unknown), "no total, a part received").toBeUndefined();
});

it("writes nothing for a request that nobody claimed", async () => {
  const item = await doubtful();
  const call = randomUUID();
  const { contact } = await view(item);
  const attempt = asViewer(business, COMPANY, giulia, async (client) => {
    await client.query(
      "select weft.open_person_attempt($1,'web','core.payment.balance_confirmed',1,'contact',$2,'test',60)",
      [call, contact],
    );
    await client.query("select weft.post_historic_payment($1,$2,$3,$4)", [
      call,
      item,
      randomUUID(),
      { kind: "confirmation", revision: item, paid: "0", confirmed: true },
    ]);
  });
  expect(await said(attempt)).toBe("unclaimed payment");
});

it("closes a doubtful imported sale once, also after a repeat of the import", async () => {
  const row = saleRow(await buyer(), { balance: "to_verify" });
  const result = await importSale(row);
  if (result.outcome !== "applied") throw new Error(result.outcome);
  const item = result.targetId;
  await sql(
    "update weft.record_subjects set restricted=false where kind='sales_revision' and record_id=$1",
    [item],
  );
  expect((await listed(item)).doubt).toHaveLength(1);
  const asked = await readOrderCancellation(business, COMPANY, marta, item);
  expect(asked?.unknown).toBe(true);
  await cancelOrder(business, COMPANY, marta, item, {
    seen: asked?.seen ?? "",
    reason: "Never delivered",
  });
  expect(await listed(item)).toEqual({ due: [], doubt: [] });
  expect(await importSale(row)).toMatchObject({ outcome: "skipped" });
  expect(await view(item)).toMatchObject({
    cancelled: true,
    unknown: true,
    cancellation: { reason: "Never delivered" },
  });
  expect(await view(item)).not.toHaveProperty("balance");
  expect(await said(confirm(item, "10"))).not.toBe("done");
  expect((await readRefunds(business, COMPANY, giulia)).rows.some((r) => r.latest === item)).toBe(
    false,
  );
  const history = await readRecordHistory(business, COMPANY, giulia, "quote", item);
  expect(history?.rows.filter((r) => r.action === "core.order.cancelled")).toMatchObject([
    { reason: "Never delivered" },
  ]);
});

it("refunds receipts and confirmed money once on the same sale", async () => {
  const contact = await buyer();
  const quote = await sale({ kind: "quote" }, {}, contact);
  await about("unverified", quote);
  const paid = await importPaid(quote, "100");
  const word = await confirm(quote, "400");
  const order = await sale({ quoteId: quote, evidence: "Same sale" }, {}, contact);
  expect(await readOrderCancellation(business, COMPANY, giulia, quote)).toBeNull();
  const asked = await readOrderCancellation(business, COMPANY, giulia, order);
  await cancelOrder(business, COMPANY, giulia, order, {
    seen: asked?.seen ?? "",
    reason: "Duplicate order",
  });
  for (const item of [quote, order]) {
    expect(await listed(item)).toEqual({ due: [], doubt: [] });
    expect(await view(item)).toMatchObject({ cancelled: true, net: "400", total: "0" });
  }
  const refunds = async () =>
    (await readRefunds(business, COMPANY, giulia)).rows.filter((r) => r.root === quote);
  expect(await refunds()).toMatchObject([{ latest: order, net: "400", imported: true }]);
  expect(await said(pay(order, "1"))).not.toBe("done");
  expect(await said(takeBack(order, word))).not.toBe("done");
  expect(reversiblePayments(await view(order))).toHaveLength(2);
  await undo(order, "100", paid);
  await undo(order, "300", word);
  expect(await refunds()).toEqual([]);
});

it("can close an order with no recorded total without putting a price on it", async () => {
  const item = await doubtful({
    money: null,
    lines: [{ id: "one", text: "Table", quantity: 1, extensions: [], money: null }],
  });
  const state = await readOrderCancellation(business, COMPANY, giulia, item);
  expect(state?.unknown).toBe(true);
  await cancelOrder(business, COMPANY, giulia, item, {
    seen: state?.seen ?? "",
    reason: "Never sold",
  });
  expect(await view(item)).toMatchObject({ cancelled: true, total: null, unknown: true });
  expect(await listed(item)).toEqual({ due: [], doubt: [] });
});
