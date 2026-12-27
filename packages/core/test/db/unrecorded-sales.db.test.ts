// SPDX-License-Identifier: AGPL-3.0-only
// Contacts and documents of an older system that left something out (0175): who added or wrote them,
// the taxes of a total, the number of an order. An import says so with a field of its own, the
// database refuses the same hole on what was not imported, and every reader says it in words.
//
// The database starts at 0173, with imported rows and a merge, and is upgraded. Only invented
// people of "Bottega Esempio" appear, at example.test.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { loadShippedMigrations, migrate } from "../../src/admin.ts";
import { readAfterSales } from "../../src/after-sales.ts";
import { asViewer } from "../../src/contacts.ts";
import { fingerprintImportRecord } from "../../src/import/map.ts";
import { hashImportToken } from "../../src/import/session.ts";
import {
  AFTER_SALES,
  BUSINESS_ROLE,
  checkRegime,
  closeImportSession,
  createContact,
  createOrder,
  createOwner,
  createPerson,
  createQuote,
  createSite,
  handOverContact,
  importAfterSales,
  importContact,
  importPayment,
  importSalesRevision,
  installOfficialPlugin,
  issueInstallCode,
  listSalesRevisions,
  MIGRATOR_ROLE,
  mergeContacts,
  openImportSession,
  personRights,
  postHistoricPayment,
  RUNTIME_ROLE,
  readContact,
  readPayments,
  readReceivables,
  readRecordHistory,
  readRoles,
  readSalesRevision,
  reviseQuote,
  type SalesRevision,
  selectRegime,
  setPersonRoles,
  setPersonSites,
  undoHistory,
  unmergeContacts,
  VENDITE_ID,
  withCompany,
} from "../../src/index.ts";
import * as gate from "../../src/plugin-runner/gate.ts";
import { loadPrintFonts, printCoverage } from "../../src/print.ts";
import { downloadSalesCopy, salesPrintInput } from "../../src/quote-print.ts";
import {
  createTestDatabase,
  openFullSession,
  sampleSalesRevision,
  type TestDatabase,
  type WebActor,
} from "../../src/testing.ts";
import { installIncluded } from "./included-pack.ts";
import { applyMutant } from "./record-permission.mutants.ts";
import { SALES_MUTANTS } from "./unrecorded-sales.mutants.ts";

const COMPANY = randomUUID();
const TOTAL = "150000";
/** The declared total of a document whose taxes nobody recorded. */
const UNTAXED = { currency: "EUR", payableMinor: TOTAL, taxesNotRecorded: true };
let database: TestDatabase;
let business: pg.Pool;
let admin: pg.Client;
let owner: WebActor;
/** Giulia and Marta sell in Milano, Luca in Torino. */
let giulia: WebActor;
let marta: WebActor;
let luca: WebActor;
let milano = "";
let barrier: { mockRestore(): void } | undefined;
type Kind = "contacts" | "sales" | "payments" | "after_sales";
let open: { kind: Kind; session: Awaited<ReturnType<typeof openImportSession>> } | undefined;
let next = 100;
/** Written before the upgrade. */
const old = {
  contact: "",
  contactRow: {},
  sale: {},
  saleRow: {},
  kept: "",
  gone: "",
  papers: "",
  mixed: "",
  mixedRow: {},
  yen: "",
  twice: {},
};
/** Documents with a field that the version before ignored, and the same rows for a second import. */
const ignored: { name: string; row: Values; id: string }[] = [];
/** What this version reads of them on a database that stops at 0174. */
const before: { name: string; read: SalesRevision | null; number: string | null | undefined }[] =
  [];

type Values = Record<string, unknown>;
const signedIn = async (id: string): Promise<WebActor> => ({
  kind: "user",
  id,
  credential: { kind: "web", session: await openFullSession(database, id) },
});
const sql = async <Row extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await admin.query<Row>(text, values)).rows;
/** The SQLSTATE of a refusal, also inside a failed action, or "done". */
const outcome = (work: Promise<unknown>) =>
  work.then(
    () => "done",
    (error) => String(error.code ?? error.cause?.code ?? error.constructor.name),
  );
/** What a refusal says, also inside a failed action, or "done". */
const said = (work: Promise<unknown>) =>
  work.then(
    () => "done",
    (error) => String(error.cause?.message ?? error.message),
  );
const violated = async (text: string, values: unknown[] = []) => {
  try {
    await admin.query(text, values);
    return "done";
  } catch (error) {
    const { constraint, column } = error as { constraint?: string; column?: string };
    return constraint ?? column;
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

const contactRow = (values: Values = {}) => ({
  sourceTable: "people",
  sourceKey: randomUUID(),
  kind: "person",
  name: "Anna Bianchi",
  siteId: milano,
  assigneeId: giulia.id,
  createdById: marta.id,
  createdAt: "2019-10-10T08:00:00.000Z",
  ...values,
});
const NOBODY = { createdById: undefined, authorNotRecorded: true };
// The rows of these tests are also wrong on purpose, so the database answers and not the types.
const addContact = async (row: Values) =>
  importContact(business, COMPANY, owner, await session("contacts"), row as never);
/** The functions of the database, without the checks of the library. Only one takes a declaration. */
const directContact = async (row: ReturnType<typeof contactRow>, more: unknown[] = []) => {
  const { sessionId, token, batchKey } = await session("contacts");
  const {
    sourceTable,
    sourceKey,
    batch = batchKey,
    ...fields
  } = row as typeof row & {
    batch?: string | null;
  };
  const fingerprint = fingerprintImportRecord({
    ...fields,
    source: null,
    address: null,
    email: null,
    phone: null,
  });
  const args = [
    ...[randomUUID(), sessionId, hashImportToken(token), sourceTable, sourceKey, 1, fingerprint],
    ...[batch, randomUUID(), row.kind, row.name, null, null, row.siteId, row.assigneeId],
    ...[row.createdById, row.createdAt, null, null, null, ...more],
  ];
  const places = args.map((_, index) => `$${index + 1}`).join(",");
  const name = more.length ? "import_contact_declared" : "import_apply_contact";
  const answer = await asViewer(business, COMPANY, owner, (client) =>
    client.query(`select weft.${name}(${places}) as answer`, args),
  );
  return answer.rows[0].answer as { targetId: string; receiptId: string };
};

/** A numbered order with all its taxes. `document` changes it, and undefined takes a field away. */
const saleRow = (contact: string, values: Values = {}, document: Values = {}) => {
  next += 1;
  const base = sampleSalesRevision(marta.id, [contact]);
  return {
    ...base,
    sequence: next,
    sourceTable: "orders",
    sourceKey: String(next),
    ...values,
    document: { ...base.document, number: `ORD-${next}`, ...document },
  };
};
const { money: TAXED } = sampleSalesRevision("", []).document;
const plain = [{ id: "one", text: "Table and chairs", quantity: 1, extensions: [], money: null }];
const untaxed = { money: UNTAXED, lines: plain };
/** The fields of an order that has a label in place of its number. */
const labelled = (contact: string, label: unknown, values: Values = {}, document: Values = {}) =>
  saleRow(
    contact,
    { year: undefined, sequence: undefined, ...values },
    { number: undefined, label, ...document },
  );
const importSale = async (row: Values) =>
  importSalesRevision(business, COMPANY, owner, await session("sales"), row as never);
const directSale = async (row: Values) => {
  const { sessionId, token, batchKey } = await session("sales");
  const { sourceTable, sourceKey, ...rest } = row;
  return asViewer(business, COMPANY, owner, (client) =>
    client.query("select weft.import_sales_revision($1,$2,$3,$4,$5,$6)", [
      sessionId,
      hashImportToken(token),
      batchKey,
      sourceTable,
      sourceKey,
      JSON.stringify(rest),
    ]),
  );
};
const saved = async (work: Promise<{ outcome: string; targetId?: string }>) => {
  const answer = await work;
  if (answer.outcome !== "applied" || !answer.targetId) throw new Error(answer.outcome);
  return answer.targetId;
};
/** Until a review, only who follows the contact reads an imported sale. */
const released = async (work: Promise<{ outcome: string; targetId?: string }>) => {
  const id = await saved(work);
  await sql(
    "update weft.record_subjects set restricted=false where kind='sales_revision' and record_id=$1",
    [id],
  );
  return id;
};
const buyer = (name = "Anna Bianchi", who = giulia) =>
  createContact(business, COMPANY, who, { kind: "person", name, siteId: milano });
const counters = () =>
  sql("select kind,year,last_seq from weft.document_counters order by kind,year");
const pay = (item: string, amount: string, more: Values = {}) =>
  postHistoricPayment(business, COMPANY, giulia, item, randomUUID(), {
    kind: "receipt",
    revision: item,
    amount,
    means: "cash",
    paidOn: "2024-02-29",
    confirmed: true,
    ...more,
  } as never) as Promise<string>;
const importPaid = async (revision: string, amount: string, more: Values = {}) =>
  importPayment(business, COMPANY, owner, await session("payments"), {
    sourceTable: "ledger",
    sourceKey: randomUUID(),
    authorId: marta.id,
    createdAt: "2019-11-02T08:00:00Z",
    kind: "receipt",
    revision,
    amount,
    ...more,
  } as never);
const listed = async (id: string, who = giulia) =>
  (await listSalesRevisions(business, COMPANY, who)).find((row) => row.id === id);
const toCollect = async (id: string, who = giulia) =>
  (await readReceivables(business, COMPANY, who)).rows.find((row) => row.latest === id);

beforeAll(async () => {
  database = await createTestDatabase({ migrate: false });
  business = database.pool(BUSINESS_ROLE);
  admin = await database.connect("admin");
  const runtime = database.pool(RUNTIME_ROLE);
  const migrator = await database.connect(MIGRATOR_ROLE);
  const shipped = await loadShippedMigrations();
  const at = shipped.findIndex(({ name }) => name === "0173_unrecorded_author") + 1;
  await migrate(migrator, shipped.slice(0, at));
  await withCompany(runtime, COMPANY, (client) =>
    client.query("insert into weft.companies(id,name) values($1,'Bottega Esempio')", [COMPANY]),
  );
  const hash = async () => "scrypt:test-only-hash";
  const code = await issueInstallCode(runtime, COMPANY);
  owner = await signedIn(
    await createOwner(runtime, COMPANY, { code, name: "Paolo", email: "paolo@example.test" }, hash),
  );
  milano = await createSite(business, COMPANY, owner, "Milano");
  const torino = await createSite(business, COMPANY, owner, "Torino");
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
  giulia = await member("Giulia", "site_manager", milano);
  marta = await member("Marta", "site_manager", milano);
  luca = await member("Luca", "site_manager", torino);

  const row = contactRow({ sourceKey: "before" });
  old.contactRow = row;
  old.contact = (await directContact(row)).targetId;
  old.saleRow = saleRow(old.contact);
  old.sale = await importSale(old.saleRow);
  // The version before kept the first author in the contact and took the last one in the receipt.
  const twice = contactRow({ sourceKey: "twice", name: "Twice" });
  await addContact(twice);
  old.twice = { ...twice, createdById: owner.id };
  await addContact(old.twice);
  // A merge that was already undone, with imported contacts. Its digest is older than the column.
  // The new code also imports here, before the migration, as it did.
  old.kept = (await addContact(contactRow({ name: "Kept" }))).targetId;
  old.gone = (await directContact(contactRow({ name: "Kept twin" }))).targetId;
  await mergeContacts(business, COMPANY, giulia, old.kept, old.gone);
  await unmergeContacts(business, COMPANY, giulia, old.kept, old.gone);

  // What the version before took: fields that it ignored, and a second currency on received money.
  old.papers = (await directContact(contactRow({ name: "Papers" }))).targetId;
  const odd: [string, Values, Values][] = [
    ["a label beside a number", {}, { label: "Ignored", money: null, lines: plain }],
    ["taxes declared false", {}, { money: { ...TAXED, taxesNotRecorded: false } }],
    ["taxes declared", {}, { money: { ...TAXED, taxesNotRecorded: true } }],
    ["an author declared", { authorNotRecorded: true }, {}],
    ["a currency without cents", {}, { money: { ...TAXED, currency: "JPY" } }],
  ];
  for (const [name, values, document] of odd) {
    const row = saleRow(old.papers, values, document);
    ignored.push({ name, row, id: await released(importSale(row)) });
  }
  const paid = saleRow(old.papers);
  const first = await released(importSale(paid));
  await importPaid(first, "1102");
  const other = { ...paid.document, revision: 2, money: { ...TAXED, currency: "USD" } };
  old.mixedRow = { ...paid, sourceKey: "mixed", previousId: first, document: other };
  old.mixed = await released(importSale(old.mixedRow));
  const yen = saleRow(old.papers, {}, { money: { ...TAXED, currency: "JPY" } });
  old.yen = await released(importSale(yen));
  await importPaid(old.yen, "500");

  await migrate(migrator, shipped.slice(0, at + 1));
  expect(shipped[at]?.name).toBe("0174_order_cancellation");
  for (const { name, id } of ignored)
    before.push({
      name,
      read: await readSalesRevision(business, COMPANY, giulia, id),
      number: (await listed(id))?.number,
    });
  await migrate(migrator, shipped);
  barrier = vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  for (const plugin of ["com.weft.tax-it", VENDITE_ID, AFTER_SALES])
    await installOfficialPlugin(business, COMPANY, owner, plugin);
  await selectRegime(business, COMPANY, owner, "it");
  await applyMutant(admin, SALES_MUTANTS, process.env.WEFT_RECORD_MUTANT);
});

afterAll(async () => {
  barrier?.mockRestore();
  await database?.drop();
});

it("keeps what was imported before the upgrade, and the same package answers the same", async () => {
  expect(await addContact(old.contactRow), "contact").toMatchObject({
    outcome: "skipped",
    targetId: old.contact,
  });
  expect(await importSale(old.saleRow), "sale").toEqual({ ...old.sale, outcome: "skipped" });
  expect(await readContact(business, COMPANY, giulia, old.contact)).toMatchObject({
    createdById: marta.id,
    createdByName: "Marta",
  });
  const id = (old.sale as { targetId: string }).targetId;
  const { number } = (old.saleRow as ReturnType<typeof saleRow>).document;
  // Without a declaration every answer is the one of before, with no new field.
  expect(await listed(id)).toEqual({ id, kind: "order", number, revision: 1 });
  const row = await toCollect(id);
  expect(row).toMatchObject({ number, shared: null, total: "1102" });
  for (const field of ["label", "taxesNotRecorded", "sharedLabels"])
    expect(row).not.toHaveProperty(field);
  // A later revision goes on the document that was there before.
  const second = saleRow(
    old.contact,
    { sequence: (old.saleRow as { sequence: number }).sequence, previousId: id },
    { number, revision: 2 },
  );
  expect((await importSale(second)).outcome, "revision").toBe("applied");

  const undone = (
    await readRecordHistory(business, COMPANY, owner, "contact", old.kept)
  )?.rows.find(({ action }) => action === "core.contact.unmerged");
  expect(undone?.canUndo, "merge repeated").toBe(true);
  await undoHistory(business, COMPANY, owner, "contact", old.kept, undone?.id as string);
});

it("does not read as a declaration what the version before ignored", async () => {
  expect(
    await addContact({ ...old.contactRow, authorNotRecorded: true }),
    "same contact",
  ).toMatchObject({ outcome: "skipped", targetId: old.contact });
  for (const { name, row, id } of ignored) {
    expect(await importSale(row).catch(String), `same row with ${name}`).toMatchObject({
      outcome: "skipped",
      targetId: id,
    });
    const { sourceKey: _key, document, ...rest } = row as ReturnType<typeof saleRow>;
    const { label: _label, ...paper } = document as Values;
    const money = paper.money as Values | null;
    delete money?.taxesNotRecorded;
    const { authorNotRecorded: _declared, sourceTable: _table, ...kept } = rest as Values;
    // The answer of the database itself: the reader of the library applies the same rule again.
    const answer = await asViewer(business, COMPANY, giulia, (client) =>
      client.query("select item from weft.sales_history($1,null) item", [id]),
    );
    expect(answer.rows[0]?.item, `read with ${name}`).toEqual(
      JSON.parse(JSON.stringify({ ...kept, document: paper })),
    );
    expect(await listed(id), `listed with ${name}`).toEqual({
      id,
      kind: "order",
      number: document.number,
      revision: 1,
    });
    expect(await downloadSalesCopy(business, COMPANY, giulia, id, "it"), "copy").toBeDefined();
  }
  // The same answers for who asks what Weft keeps about a person.
  await sql("update weft.contacts set assignee=$2 where id=$1", [old.papers, owner.id]);
  const exported = (await personRights(
    business,
    COMPANY,
    owner,
    old.papers,
    "export",
  )) as never as {
    data: { salesRevisions: { authorNotRecorded?: true; document: { label?: string } }[] };
  };
  expect(JSON.stringify(exported.data.salesRevisions), "exported before").not.toMatch(
    /NotRecorded|Ignored/,
  );
});

it("reads the number and the author that are there on a database without this migration", () => {
  expect(before).toHaveLength(ignored.length);
  for (const [index, { name, read, number }] of before.entries()) {
    const row = ignored[index]?.row as ReturnType<typeof saleRow>;
    const { document, authorId } = row;
    expect(number, `listed with ${name}`).toBe(document.number);
    expect(read, name).toMatchObject({ authorId, document: { number: document.number } });
    expect(JSON.stringify(read), name).not.toMatch(/NotRecorded|Ignored/);
    // The page and the PDF copy both take their words from here.
    const printed = salesPrintInput(read as SalesRevision, "en");
    expect(printed.number, `printed with ${name}`).toBe(document.number);
    expect(printed, name).not.toHaveProperty("labelled");
    expect(printed, name).not.toHaveProperty("authorNotRecorded");
  }
});

it("refuses money on a balance that already has two currencies, and says why", async () => {
  await sql("update weft.contacts set assignee=$2 where id=$1", [old.papers, giulia.id]);
  const view = await readPayments(business, COMPANY, giulia, old.mixed);
  expect(view, "two currencies").toMatchObject({
    currencies: ["EUR", "USD"],
    currency: null,
    total: null,
    editable: false,
    net: "1102",
  });
  const movement = view?.events[0]?.id;
  const why = "the revisions of this balance have more than one currency: EUR, USD";
  expect(await said(pay(old.mixed, "100")), "new payment").toBe(why);
  expect(
    await said(pay(old.mixed, "100", { kind: "reversal", movement, reason: "mistake" })),
    "new reversal",
  ).toBe(why);
  expect(await said(importPaid(old.mixed, "100")), "imported payment").toBe(why);
  const { rows, totals } = await readReceivables(business, COMPANY, giulia);
  expect(
    rows.find(({ latest }) => latest === old.mixed),
    "listed without a sum",
  ).toMatchObject({ currency: null, currencies: ["EUR", "USD"] });
  expect(
    totals.map(({ currency }) => currency),
    "no total of two currencies",
  ).not.toContain(null);
});

it("keeps an order with two currencies to collect when its last revision has no amount", async () => {
  await sql("update weft.contacts set assignee=$2 where id=$1", [old.papers, giulia.id]);
  const row = old.mixedRow as ReturnType<typeof saleRow>;
  const document = { ...row.document, revision: 3, money: null, lines: plain };
  const last = await released(
    importSale({ ...row, sourceKey: "mixed again", previousId: old.mixed, document }),
  );
  expect(await toCollect(last)).toMatchObject({
    currencies: ["EUR", "USD"],
    currency: null,
    total: null,
    net: "1102",
  });
});

it("refuses money on a balance in a currency without cents, and reads it as before", async () => {
  await sql("update weft.contacts set assignee=$2 where id=$1", [old.papers, giulia.id]);
  const seen = async () => {
    const view = await readPayments(business, COMPANY, giulia, old.yen);
    const { currency, total, net } = (await toCollect(old.yen)) ?? {};
    expect({ currency, total, net }, "listed").toEqual({
      currency: "JPY",
      total: "1102",
      net: "500",
    });
    expect(view, "no cents").toMatchObject({
      currency: "JPY",
      total: "1102",
      net: "500",
      editable: false,
      currencyWithoutCents: "JPY",
    });
    expect(view, "one currency").not.toHaveProperty("currencies");
    return view?.events.map(({ id }) => id);
  };
  const [movement] = (await seen()) ?? [];
  const why = "Weft does not count the currency of this balance in cents: JPY";
  const undo = { kind: "reversal", movement, reason: "mistake" };
  expect(await said(pay(old.yen, "100")), "new payment").toBe(why);
  expect(await said(pay(old.yen, "100", undo)), "new reversal").toBe(why);
  expect(await said(importPaid(old.yen, "100")), "imported payment").toBe(why);
  for (const more of [{ kind: "reversal" }, { kind: "plan", count: 2 }, { kind: "void" }])
    expect(await said(importPaid(old.yen, "100", more)), `imported ${more.kind}`).toBe(why);
  expect(await seen(), "nothing written").toEqual([movement]);
  // A balance in euros next to it still takes money.
  const euros = await readPayments(business, COMPANY, giulia, ignored[1]?.id as string);
  expect(euros, "euros").toMatchObject({ currency: "EUR", editable: true });
  expect(euros, "euros").not.toHaveProperty("currencyWithoutCents");
});

it("keeps one currency for all the documents of one balance", async () => {
  const contact = await buyer("Franca Gialli");
  const dollars = { ...untaxed, money: { ...UNTAXED, currency: "USD" } };
  const why = /^the currency USD differs from the other revisions of the same balance: EUR$/;
  // Received money, on an order with a label.
  const labelRow = labelled(contact, "Archive 200", {}, untaxed);
  const paid = await released(importSale(labelRow));
  await pay(paid, "50000");
  const next = (previousId: string, row: Values, document: Values): Values => ({
    ...row,
    sourceKey: randomUUID(),
    previousId,
    document: { ...(row.document as Values), revision: 2, ...document },
  });
  expect(await said(importSale(next(paid, labelRow, dollars))), "paid order").toMatch(why);
  // The same for a numbered order that nobody paid yet.
  const row = saleRow(contact);
  const order = await released(importSale(row));
  expect(
    await said(importSale(next(order, row, { money: { ...TAXED, currency: "USD" } }))),
    "numbered order",
  ).toMatch(why);
  // A revision without an amount says no currency.
  const silent = next(order, row, { money: null, lines: plain });
  expect(await outcome(importSale(silent)), "no amount").toBe("done");
  // And for the orders of one quote, and the quote itself.
  const quoteRow = saleRow(contact, { kind: "quote" }, untaxed);
  const quote = await released(importSale(quoteRow));
  const link = { quoteId: quote, evidence: "Acceptance" };
  expect(await said(importSale(saleRow(contact, link, dollars))), "order of a quote").toMatch(why);
  await released(importSale(saleRow(contact, link, untaxed)));
  expect(await said(importSale(saleRow(contact, link, dollars))), "second order").toMatch(why);
  expect(await said(importSale(next(quote, quoteRow, dollars))), "quote").toMatch(why);
  expect(await outcome(importSale(next(quote, quoteRow, {}))), "same currency").toBe("done");
  const empty = { money: null, lines: plain };
  const bare = await released(importSale(saleRow(contact, { kind: "quote" }, empty)));
  const both = { ...link, quoteId: bare };
  await released(importSale(saleRow(contact, both, untaxed)));
  expect(await said(importSale(saleRow(contact, both, dollars))), "orders alone").toMatch(why);
  // Another balance has its own currency.
  expect(await outcome(importSale(saleRow(contact, {}, dollars))), "other balance").toBe("done");
});

it("stops a contact that has no author and does not say so, or says both", async () => {
  const wrong: [string, Values][] = [
    ["missing", { createdById: undefined }],
    ["null", { createdById: null }],
    ["both", { authorNotRecorded: true }],
    ["null and declared", { createdById: null, authorNotRecorded: true }],
    ["false", { createdById: undefined, authorNotRecorded: false }],
    ["text", { createdById: undefined, authorNotRecorded: "true" }],
  ];
  for (const [name, values] of wrong)
    expect(await outcome(addContact(contactRow({ ...values, name: "Refused" }))), name).toBe(
      "ImportInputError",
    );
  const direct = (createdById: unknown, ...more: unknown[]) =>
    outcome(directContact(contactRow({ name: "Refused", createdById }) as never, more));
  expect(await direct(null), "database missing").toBe("22023");
  expect(await direct(null, false), "database false").toBe("22023");
  expect(await direct(null, null), "database null").toBe("22023");
  expect(await direct(marta.id, true), "database both").toBe("22023");
  expect(await direct(randomUUID(), false), "database unknown person").toBe("22023");
  const noBatch = contactRow({ name: "Refused", createdById: null, batch: null });
  expect(await outcome(directContact(noBatch as never, [true])), "database no batch").toBe("22023");
  expect(await sql("select from weft.contacts where name='Refused'")).toEqual([]);
});

it("imports a contact whose author is not recorded, and learns the author later", async () => {
  const row = contactRow({ ...NOBODY, name: "Bruno Neri" });
  const first = await addContact(row);
  expect(first.outcome).toBe("applied");
  expect(await addContact(row), "again").toEqual({ ...first, outcome: "skipped" });
  const contact = first.targetId;
  const read = (who: WebActor) => readContact(business, COMPANY, who, contact);
  expect(await read(giulia)).toMatchObject({ createdById: null, createdByName: null });
  const origin = async () =>
    (await readRecordHistory(business, COMPANY, giulia, "contact", contact))?.rows.find(
      ({ action }) => action === "core.contact.imported",
    );
  expect(await origin(), "history").toMatchObject({
    imported: true,
    originalAuthorNotRecorded: true,
    originalOccurredAt: expect.any(String),
  });
  expect(await origin()).not.toHaveProperty("originalAuthorName");
  // An empty author opens nothing to anybody.
  expect(await read(luca)).toBeNull();

  const known = { ...row, createdById: marta.id, authorNotRecorded: undefined };
  expect((await addContact(known)).outcome).toBe("updated");
  expect(await read(giulia), "learned").toMatchObject({
    createdById: marta.id,
    createdByName: "Marta",
  });
  expect(await origin()).toMatchObject({ originalAuthorName: "Marta" });
  expect(await origin()).not.toHaveProperty("originalAuthorNotRecorded");
  // From here it is a contact with an author: it keeps the first one, and every reader says it.
  const same = async (id: string, name: string) => {
    expect((await readContact(business, COMPANY, giulia, id))?.createdByName, name).toBe("Marta");
    const history = await readRecordHistory(business, COMPANY, giulia, "contact", id);
    expect(
      history?.rows.find(({ action }) => action === "core.contact.imported"),
      `${name} in the history`,
    ).toMatchObject({ originalAuthorName: "Marta" });
    expect(
      await sql("select original_author from weft.import_records where target_id=$1", [id]),
      `${name} in the receipt`,
    ).toEqual([{ original_author: marta.id }]);
  };
  await same(contact, "learned once");
  const paolo = { ...known, createdById: owner.id };
  expect((await addContact(paolo)).outcome).toBe("updated");
  await same(contact, "another author");
  expect((await addContact(paolo)).outcome).toBe("skipped");
  expect((await addContact(row)).outcome).toBe("updated");
  await same(contact, "declared again");
  // The same for a contact that had its author from the start, also before the upgrade.
  const started = contactRow({ name: "Started", createdById: marta.id });
  const { targetId } = await addContact(started);
  await addContact({ ...started, createdById: owner.id });
  await same(targetId, "from the start");
  const before = old.contactRow as ReturnType<typeof contactRow>;
  await addContact({ ...before, createdById: owner.id });
  await same(old.contact, "before the upgrade");
});

it("leaves a receipt that already named another author to an import that changes the contact", async () => {
  // The query of the guide.
  const differ = () =>
    sql<{ contact: string }>(`select c.id as contact, r.source, r.source_table, r.source_key,
        c.created_by as contact_author, r.original_author as receipt_author
      from weft.import_records r
      join weft.contacts c on c.company_id = r.company_id and c.id = r.target_id
      where r.target_kind = 'contact' and r.original_author is distinct from c.created_by`);
  const { sourceKey } = old.twice as ReturnType<typeof contactRow>;
  const wrong = { source_key: sourceKey, contact_author: marta.id, receipt_author: owner.id };
  expect(await differ()).toEqual([expect.objectContaining(wrong)]);
  expect((await addContact(old.twice)).outcome).toBe("skipped");
  expect(await differ(), "same row again").toEqual([expect.objectContaining(wrong)]);
  expect((await addContact({ ...old.twice, name: "Twice again" })).outcome).toBe("updated");
  expect(await differ(), "changed row").toEqual([]);
});

it("merges, passes, exports and erases contacts and documents without an author", async () => {
  const kept = (await addContact(contactRow({ ...NOBODY, name: "Whole" }))).targetId;
  const gone = (await addContact(contactRow({ ...NOBODY, name: "Whole twin" }))).targetId;
  const sale = labelled(
    gone,
    "Archive 12",
    { authorId: undefined, authorNotRecorded: true },
    untaxed,
  );
  const id = await saved(importSale(sale));
  await mergeContacts(business, COMPANY, giulia, kept, gone);
  expect(await listSalesRevisions(business, COMPANY, giulia, kept)).toHaveLength(1);
  await unmergeContacts(business, COMPANY, giulia, kept, gone);
  expect(await listSalesRevisions(business, COMPANY, giulia, kept)).toEqual([]);
  expect(await readContact(business, COMPANY, giulia, gone)).toMatchObject({ createdById: null });
  await handOverContact(business, COMPANY, giulia, gone, {
    from: giulia.id,
    to: marta.id,
    reason: "given",
    family: [],
  });
  expect(await readContact(business, COMPANY, marta, gone)).toMatchObject({ createdById: null });
  expect(await listed(id, marta), "passed").toMatchObject({ label: "Archive 12", number: null });
  await sql("update weft.contacts set assignee=$2 where id=$1", [gone, owner.id]);
  const exported = (await personRights(business, COMPANY, owner, gone, "export")) as unknown as {
    data: { salesRevisions: unknown[] };
  };
  expect(exported.data.salesRevisions, "exported").toEqual([
    {
      kind: "order",
      number: null,
      revision: 1,
      authorNotRecorded: true,
      document: expect.objectContaining({ label: "Archive 12", money: UNTAXED }),
    },
  ]);
  expect(await personRights(business, COMPANY, owner, gone, "erase")).not.toBeNull();
});

it("imports a document whose author is not recorded, with each of its revisions", async () => {
  const contact = await buyer();
  const none = { authorId: undefined, authorNotRecorded: true };
  const wrong: [string, Values][] = [
    ["missing", { authorId: undefined }],
    ["null", { authorId: null }],
    ["both", { authorNotRecorded: true }],
    ["null and declared", { authorId: null, authorNotRecorded: true }],
    ["false", { authorId: undefined, authorNotRecorded: false }],
    ["text", { authorId: undefined, authorNotRecorded: "true" }],
    ["unknown person", { authorId: randomUUID() }],
  ];
  for (const [name, values] of wrong)
    expect(await outcome(importSale(saleRow(contact, values))), `author ${name}`).toBe("22023");
  for (const kind of ["quote", "order"]) {
    const row = saleRow(contact, { ...none, kind });
    const first = await importSale(row);
    expect(first.outcome, kind).toBe("applied");
    expect(await importSale(row), "again").toEqual({ ...first, outcome: "skipped" });
    const id = await saved(Promise.resolve(first));
    const more = { previousId: id, sourceKey: `${row.sourceKey}-2` };
    const document = { ...row.document, revision: 2 };
    const second = await saved(importSale({ ...row, ...more, document }));
    // One revision may have an author when the other has none.
    await saved(
      importSale({
        ...row,
        authorId: marta.id,
        authorNotRecorded: undefined,
        previousId: second,
        sourceKey: `${row.sourceKey}-3`,
        document: { ...row.document, revision: 3 },
      }),
    );
    expect(await readSalesRevision(business, COMPANY, giulia, second), "read").toMatchObject({
      authorNotRecorded: true,
    });
    expect(
      await sql("select original_author from weft.import_records where target_id=$1", [second]),
    ).toEqual([{ original_author: null }]);
    expect(await readSalesRevision(business, COMPANY, luca, second), "no right").toBeNull();
  }
});

it("takes a known total whose taxes were not recorded, and no tax beside it", async () => {
  const contact = await buyer();
  const line = sampleSalesRevision(marta.id, [contact]).document.lines[0];
  const wrong: [string, Values][] = [
    ["no declaration", { money: { currency: "EUR", payableMinor: TOTAL }, lines: plain }],
    ["false", { money: { ...UNTAXED, taxesNotRecorded: false }, lines: plain }],
    ["text", { money: { ...UNTAXED, taxesNotRecorded: "true" }, lines: plain }],
    ["complete too", { money: { ...TAXED, taxesNotRecorded: true } }],
    ["a rate", { money: { ...UNTAXED, rates: [] }, lines: plain }],
    ["a net amount", { money: { ...UNTAXED, netMinor: TOTAL }, lines: plain }],
    ["no currency", { money: { ...UNTAXED, currency: undefined }, lines: plain }],
    ["a wrong currency", { money: { ...UNTAXED, currency: "euro" }, lines: plain }],
    ["no total", { money: { ...UNTAXED, payableMinor: undefined }, lines: plain }],
    ["a number", { money: { ...UNTAXED, payableMinor: 1500 }, lines: plain }],
    ["no cents", { money: { ...UNTAXED, currency: "JPY" }, lines: plain }],
    ["three decimals", { money: { ...UNTAXED, currency: "KWD" }, lines: plain }],
    ["complete, no cents", { money: { ...TAXED, currency: "JPY" } }],
    ["a taxed line", { money: UNTAXED, lines: [line] }],
  ];
  for (const [name, document] of wrong) {
    expect(await outcome(importSale(saleRow(contact, {}, document))), `library ${name}`).not.toBe(
      "done",
    );
    expect(await outcome(directSale(saleRow(contact, {}, document))), `taxes ${name}`).toBe(
      "22023",
    );
  }
  const quote = saleRow(contact, { kind: "quote" }, untaxed);
  expect(await importSale(quote), "quote").toMatchObject({
    outcome: "applied",
    lineGrossGapMinor: null,
  });
  const row = saleRow(contact, {}, untaxed);
  const id = await released(importSale(row));
  expect((await importSale(row)).outcome).toBe("skipped");
  expect(await listed(id), "list").toMatchObject({ taxesNotRecorded: true });
  expect((await readSalesRevision(business, COMPANY, giulia, id))?.document.money).toEqual(UNTAXED);

  // It is an order to collect, like the others.
  expect(await toCollect(id), "to collect").toMatchObject({
    total: TOTAL,
    net: "0",
    currency: "EUR",
    taxesNotRecorded: true,
  });
  const movement = await pay(id, "50000");
  await pay(id, "20000", { kind: "reversal", movement, reason: "mistake" });
  expect(await readPayments(business, COMPANY, giulia, id), "paid").toMatchObject({
    total: TOTAL,
    net: "30000",
    editable: true,
  });
  await pay(id, "120000");
  expect(await toCollect(id), "settled").toBeUndefined();
});

it("gives an order without a number a label, which is never a number", async () => {
  const contact = await buyer();
  const taken = saleRow(contact);
  await saved(importSale(taken));
  const before = await counters();
  const wrong: [string, Values][] = [
    ["neither", labelled(contact, undefined)],
    ["both", labelled(contact, "Both", {}, { number: "ORD-both" })],
    ["a null number", labelled(contact, "Null number", {}, { number: null })],
    ["a sequence", labelled(contact, "Sequence", { sequence: 7 })],
    ["a year", labelled(contact, "Year", { year: 2019 })],
    ["a quote", labelled(contact, "Quote", { kind: "quote" })],
    ["empty", labelled(contact, "")],
    ["spaces", labelled(contact, " Archive ")],
    ["control", labelled(contact, "Archive\n1")],
    ["another space first", labelled(contact, "\u00a0Archive")],
    ["another space inside", labelled(contact, "Archive\u20031")],
    ["two spaces", labelled(contact, "Archive  1")],
    ["a direction", labelled(contact, "Archive \u202e1")],
    ["an invisible character", labelled(contact, "Archive\u200b1")],
    ["a picture", labelled(contact, "Archive \u{1f4e6}")],
    ["a letter in two parts", labelled(contact, "Perche\u0301")],
    ["long", labelled(contact, "x".repeat(121))],
    ["not a text", labelled(contact, 12)],
    ["a number that exists", labelled(contact, taken.document.number.toLowerCase())],
  ];
  for (const [name, row] of wrong)
    expect(await outcome(importSale(row)), `label ${name}`).toBe("22023");

  const row = labelled(contact, "Archive 7");
  const id = await released(importSale(row));
  expect((await importSale(row)).outcome, "again").toBe("skipped");
  expect(await outcome(importSale(labelled(contact, "ARCHIVE 7"))), "same label").toBe("23505");
  expect(await listed(id), "list").toEqual({
    id,
    kind: "order",
    number: null,
    label: "Archive 7",
    revision: 1,
  });
  const second = labelled(contact, "Archive 7", { previousId: id }, { revision: 2 });
  const other = labelled(contact, "Archive 8", { previousId: id }, { revision: 2 });
  expect(await outcome(importSale(other)), "revision with another label").toBe("22023");
  const latest = await released(importSale(second));
  expect(
    (await listSalesRevisions(business, COMPANY, giulia, null, { number: "Archive 7" })).map(
      (item) => item.id,
    ),
    "found by its label",
  ).toEqual([latest, id]);
  expect(await counters(), "counters").toEqual(before);
  expect(
    await sql("select from weft.document_numbers where document_id=any($1)", [[id, latest]]),
    "numbers",
  ).toEqual([]);

  // The label blocks nothing: a document that has that text as its number stays another document.
  const real = saleRow(contact, {}, { number: "Archive 7" });
  const numbered = await released(importSale(real));
  expect(await toCollect(latest), "label to collect").toMatchObject({
    number: null,
    label: "Archive 7",
  });
  expect(await toCollect(numbered), "number to collect").toMatchObject({ number: "Archive 7" });
  await pay(latest, "100");
  expect(await readPayments(business, COMPANY, giulia, numbered), "apart").toMatchObject({
    net: "0",
  });
  expect(await readPayments(business, COMPANY, giulia, id), "one balance").toMatchObject({
    net: "100",
    number: null,
    label: "Archive 7",
    latest,
    events: [{ number: null, label: "Archive 7" }],
  });

  // Page after page, the labels follow the numbers and nothing is lost or repeated.
  const all = await listSalesRevisions(business, COMPANY, owner);
  const walked: string[] = [];
  for (const [index, item] of all.entries()) {
    const after = { number: item.number, revision: item.revision };
    const rest = await listSalesRevisions(business, COMPANY, owner, null, {
      after: item.label ? { ...after, label: item.label } : after,
    });
    expect(rest[0]?.id, `page after ${index}`).toBe(all[index + 1]?.id);
    walked.push(item.label ? "label" : "number");
  }
  expect(walked).toEqual([...walked].sort().reverse());
});

it("takes in a label only what every reader handles", async () => {
  const taken = (
    await sql<{ char: string }>(
      `select chr(i) as char from generate_series(1,65535) i
        where i not between 55296 and 57343 and weft.sales_label('a'||chr(i)||'b')`,
    )
  ).map(({ char }) => char);
  const text = taken.join("");
  expect(printCoverage(await loadPrintFonts())(text), "printed").toEqual([]);
  expect(
    taken.filter(
      (char) => char !== " " && (char.trim() !== char || /[\p{C}\p{Z}\p{M}]/u.test(char)),
    ),
    "plain",
  ).toEqual([]);
  for (const char of "Aàçñőłß 0/.-_#(&)'’–€№ΩЖ") expect(text, `takes ${char}`).toContain(char);
  // The list searches the text as it was imported.
  const contact = await buyer("Gino Àlberti");
  const label = "Perché n° 7/b – “Però”";
  const id = await released(importSale(labelled(contact, label)));
  const found = await listSalesRevisions(business, COMPANY, giulia, null, { number: label.trim() });
  expect(found.map((item) => item.id)).toEqual([id]);
  expect(await downloadSalesCopy(business, COMPANY, giulia, id, "en"), "copy").toBeDefined();
});

it("keeps one balance for the orders of one quote, with and without a number", async () => {
  const contact = await buyer();
  const quote = await released(importSale(saleRow(contact, { kind: "quote" }, untaxed)));
  const link = { quoteId: quote, evidence: "Acceptance" };
  const only = await released(importSale(labelled(contact, "Alone", link, untaxed)));
  expect(await readPayments(business, COMPANY, giulia, only)).toMatchObject({
    shared: null,
    editable: true,
  });
  const row = saleRow(contact, link, untaxed);
  const both = await released(importSale(row));
  const { number } = row.document;
  const names = { shared: [number], sharedLabels: ["Alone"] };
  expect(await readPayments(business, COMPANY, giulia, both), "payments").toMatchObject({
    ...names,
    editable: false,
  });
  const found = (await readReceivables(business, COMPANY, giulia)).rows.find(
    ({ sharedLabels }) => sharedLabels,
  );
  expect(found, "to collect").toMatchObject(names);
});

it("finds an order by its label in after-sales, and shows it as one", async () => {
  const contact = await buyer("Carla Verdi");
  const order = await released(importSale(labelled(contact, "Archive 90")));
  const queue = (search: string) => readAfterSales(business, COMPANY, giulia, { search });
  expect((await queue("archive 90")).choices, "by label").toMatchObject([
    { contact, order, number: null, label: "Archive 90" },
  ]);
  expect((await queue("Carla")).choices, "by name").toMatchObject([
    { order: null, number: null, label: null },
    { order, label: "Archive 90" },
  ]);
  await importAfterSales(business, COMPANY, owner, await session("after_sales"), {
    sourceTable: "cases",
    sourceKey: "one",
    site: milano,
    contact,
    kind: "delivery",
    order,
    detail: "Delivery",
    history: [{ author: marta.id, at: "2019-10-10T08:00:00Z", state: "open" }],
  } as never);
  expect((await readAfterSales(business, COMPANY, giulia)).cases, "case").toMatchObject([
    { number: null, label: "Archive 90" },
  ]);
});

it("refuses in the database each of these holes on what was not imported", async () => {
  const contact = await buyer("Written here");
  expect(
    await violated("update weft.contacts set created_by=null where id=$1", [contact]),
    "contact",
  ).toBe("contacts_author_recorded");
  const sale = (values: Values, document: Values, columns: Values = {}) => {
    const row = saleRow(contact, values, document);
    const { sourceKey: _key, sourceTable: _table, ...payload } = row;
    const made = { number: row.document.number, label: null, kind: "order", ...columns };
    return violated(
      `insert into weft.sales_revisions(company_id,id,kind,number,label,revision,payload)
        values($1,gen_random_uuid(),$2,$3,$4,1,$5)`,
      [COMPANY, made.kind, made.number, made.label, JSON.stringify(payload)],
    );
  };
  expect(await sale({ authorId: undefined, authorNotRecorded: true }, {}), "author").toBe(
    "sales_revisions_author_recorded",
  );
  expect(await sale({}, untaxed), "taxes").toBe("sales_revisions_taxes_recorded");
  expect(await sale({}, {}, { number: null, label: "Here" }), "label").toBe(
    "sales_revisions_label",
  );
  expect(await sale({}, {}, { number: null }), "no name").toBe("sales_revisions_name");
  // With a receipt a label is still only of an order, and still a short clean text.
  const id = await saved(importSale(labelled(contact, "Imported")));
  const again = (change: string, payload = "payload") =>
    violated(
      `insert into weft.sales_revisions(company_id,id,kind,number,label,revision,payload,receipt_id)
        select company_id,gen_random_uuid(),${change},9,${payload},receipt_id
        from weft.sales_revisions where id=$1`,
      [id],
    );
  expect(await again("'quote',null,'Other'"), "label of a quote").toBe("sales_revisions_label");
  expect(await again("'order',null,' Other'"), "label with a space").toBe("sales_revisions_label");
  expect(await again("'order',null,'IMPORTED'"), "label used").toBe("sales_revisions_label_key");
  expect(await again("'order','ORD-two','Two'"), "two names").toBe("sales_revisions_name");
  const yen = JSON.stringify({ ...UNTAXED, currency: "JPY" });
  expect(
    await again(
      `'order','ORD-yen',null`,
      `jsonb_set(payload,'{document}',payload->'document'||'{"money":${yen}}')`,
    ),
    "total without cents",
  ).toBe("sales_revisions_taxes_recorded");
  // The receipt is the one of the row itself, not only one of the company.
  const receipt = "(select id from weft.import_records where target_id=$1)";
  expect(await again("'order','ORD-copy',null"), "receipt of another sale").toBe(
    "sales_revisions_receipt",
  );
  expect(
    await violated(`update weft.contacts set created_by=null,receipt_id=${receipt} where id=$2`, [
      old.contact,
      contact,
    ]),
    "receipt of another contact",
  ).toBe("contacts_receipt");
  expect(
    await violated(
      `insert into weft.notes(company_id,contact_id,body,author,receipt_id)
        values($2,$3,'Note',null,${receipt})`,
      [old.contact, COMPANY, contact],
    ),
    "receipt of another note",
  ).toBe("notes_receipt");
  expect(
    await violated(
      `insert into weft.contact_status_changes(company_id,id,contact_id,from_status,to_status,changed_at,receipt_id)
        select $2,gen_random_uuid(),$3,min(id::text)::uuid,max(id::text)::uuid,now(),${receipt}
          from weft.contact_statuses`,
      [old.contact, COMPANY, contact],
    ),
    "receipt of another status",
  ).toBe("contact_status_changes_receipt");
  expect(
    await violated(
      `insert into weft.activities(company_id,id,contact_id,origin_id,kind,title,created_by,assignee,
          scheduled_at,scheduled_local,time_zone,completed,receipt_id)
        values($2,gen_random_uuid(),$3,$3,'task','Task',$4,$4,'2019-10-10T08:00Z','2019-10-10T08:00','UTC',true,${receipt})`,
      [old.contact, COMPANY, contact, giulia.id],
    ),
    "receipt of another activity",
  ).toBe("activities_receipt");
  // What a person writes has its number and its taxes, whatever was imported.
  expect(
    await sql(
      `select attrelid::regclass::text as table,attname as column from pg_attribute
        where attrelid in ('weft.quotes'::regclass,'weft.order_revisions'::regclass) and attnotnull
          and attname in ('number','tax_snapshot','document') order by 1,2`,
    ),
    "written in Weft",
  ).toEqual([
    { table: "weft.order_revisions", column: "document" },
    { table: "weft.order_revisions", column: "number" },
    { table: "weft.order_revisions", column: "tax_snapshot" },
    { table: "weft.quotes", column: "number" },
  ]);
});

it("makes nothing in Weft out of an imported document", async () => {
  const contact = await buyer("Daria Blu");
  const id = await released(importSale(labelled(contact, "Archive 99", {}, untaxed)));
  expect(await outcome(reviseQuote(business, COMPANY, giulia, id)), "revised").not.toBe("done");
  expect(await sql("select from weft.quotes where contact_id=$1", [contact])).toEqual([]);
  // A new document of the same person starts from the rules of new documents.
  const quote = await createQuote(business, COMPANY, giulia, contact, "New");
  expect(await sql("select number from weft.quotes where id=$1", [quote])).toEqual([
    { number: expect.stringMatching(/\d/) },
  ]);
});

it("imports the payments of an order without a number and without its taxes", async () => {
  const contact = await buyer("Elena Rosa");
  const id = await released(importSale(labelled(contact, "Archive 100", {}, untaxed)));
  const answer = await importPaid(id, "30000");
  expect(answer.outcome).toBe("applied");
  expect(await toCollect(id)).toMatchObject({ net: "30000", total: TOTAL, label: "Archive 100" });
});

it("keeps an imported quote and its linked order historical under an included regime", async () => {
  const contact = await buyer("Gina Verde");
  const quote = await released(importSale(saleRow(contact, { kind: "quote" }, untaxed)));
  await installIncluded(business, COMPANY, owner);
  await selectRegime(business, COMPANY, owner, "fy");
  try {
    await checkRegime(business, COMPANY, owner, "com.example.tax-fy");
    expect(await outcome(createOrder(business, COMPANY, giulia, quote))).not.toBe("done");
    const order = await released(
      importSale(
        labelled(contact, "Archive linked", { quoteId: quote, evidence: "Acceptance" }, untaxed),
      ),
    );
    expect(await listed(order)).toMatchObject({ taxesNotRecorded: true });
    expect((await readSalesRevision(business, COMPANY, giulia, order))?.document.money).toEqual(
      UNTAXED,
    );
  } finally {
    await selectRegime(business, COMPANY, owner, "it");
  }
});
