// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  addQuoteLine,
  BUSINESS_ROLE,
  createContact,
  createDeal,
  createOwner,
  createPerson,
  createPriceList,
  createProduct,
  createQuote,
  createSite,
  createVariant,
  installOfficialPlugin,
  issueInstallCode,
  listPrices,
  listQuoteLines,
  listQuotes,
  mayCreateQuote,
  mayReadQuotes,
  type PersonActor,
  QuoteDeniedError,
  QuoteInputError,
  RUNTIME_ROLE,
  readRecordHistory,
  readRoles,
  registerQuoteLineKind,
  setPersonRoles,
  setPersonSites,
  setPrice,
  undoHistory,
  withCompany,
} from "../../src/index.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";

const companyId = randomUUID();
const passwordHash = async () => "hash-of-a-fixture-password";
const CHAIR = "Sedia in faggio";
const NOTE = "Nota a mano";
const KIND = "bottega.chair";
const UNKNOWN = "atelier.note";

let database: TestDatabase;
let runtime: pg.Pool;
let business: pg.Pool;
let owner: PersonActor;
let giulia: PersonActor;
let luca: PersonActor;
let paolo: PersonActor;
let elena: PersonActor;
let nina: PersonActor;
let rita: PersonActor;
let milano: string;
let torino: string;
let anna: string;
let priceId: string;
let quoteId: string;
let firstChair: string;
let secondChair: string;

async function actor(id: string): Promise<PersonActor> {
  return { kind: "user", id, session: await openFullSession(database, id) };
}

async function role(key: string): Promise<string> {
  const found = (await readRoles(business, companyId, owner)).find((item) => item.readyKey === key);
  if (found === undefined) throw new Error(`${key} is missing`);
  return found.id;
}

async function member(name: string, roleId: string, siteId: string): Promise<PersonActor> {
  const id = await createPerson(
    business,
    companyId,
    owner,
    { name, email: `${name.toLowerCase()}@example.test` },
    passwordHash,
  );
  await setPersonRoles(business, companyId, owner, id, [roleId]);
  await setPersonSites(business, companyId, owner, id, [siteId]);
  return actor(id);
}

beforeAll(async () => {
  database = await createTestDatabase();
  runtime = new pg.Pool({ connectionString: database.urlFor(RUNTIME_ROLE) });
  business = new pg.Pool({ connectionString: database.urlFor(BUSINESS_ROLE) });
  await withCompany(runtime, companyId, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [
      companyId,
    ]),
  );
  const code = await issueInstallCode(runtime, companyId);
  owner = await actor(
    await createOwner(
      runtime,
      companyId,
      { code, name: "Marco", email: "marco@example.test" },
      passwordHash,
    ),
  );
  milano = await createSite(business, companyId, owner, "Milano");
  torino = await createSite(business, companyId, owner, "Torino");
  giulia = await member("Giulia", await role("sales"), milano);
  luca = await member("Luca", await role("sales"), torino);
  paolo = await member("Paolo", await role("site_manager"), milano);
  elena = await member("Elena", await role("site_manager"), torino);
  nina = await member("Nina", await role("warehouse"), milano);
  rita = await member("Rita", await role("read_only"), milano);
  anna = await createContact(business, companyId, giulia, {
    kind: "person",
    name: "Anna Bianchi",
    siteId: milano,
  });
  expect(await installOfficialPlugin(business, companyId, owner, "com.weft.tax-it")).toEqual({
    answer: "installed",
  });
  const product = await createProduct(business, companyId, owner, CHAIR);
  const variant = await createVariant(business, companyId, owner, product, "Naturale");
  const list = await createPriceList(business, companyId, owner, "Listino", "EUR", true);
  await setPrice(business, companyId, owner, list, variant, 12_000n);
  const price = (await listPrices(business, companyId, owner)).find(
    (row) => row.variantId === variant && row.priceListId === list,
  );
  if (price === undefined) throw new Error("the chair has no price");
  priceId = price.id;
  await registerQuoteLineKind(business, companyId, giulia, {
    key: KIND,
    capability: "tax.regime",
    printable: true,
    itemRef: "price",
  });
  const deal = await createDeal(business, companyId, giulia, anna, CHAIR);
  quoteId = await createQuote(business, companyId, giulia, anna, "Due sedie", deal);
  firstChair = await addQuoteLine(business, companyId, giulia, quoteId, {
    kind: KIND,
    priceId,
    body: CHAIR,
    quantity: 1,
  });
  secondChair = await addQuoteLine(business, companyId, giulia, quoteId, {
    kind: KIND,
    priceId,
    body: CHAIR,
    quantity: 1,
  });
  await addQuoteLine(business, companyId, giulia, quoteId, {
    kind: UNKNOWN,
    priceId: null,
    body: NOTE,
    quantity: 1,
  });
});

afterAll(async () => {
  await business?.end();
  await runtime?.end();
  await database?.drop();
});

it("drafts a quote for Anna with two chairs that name a price-list item by id", async () => {
  const quotes = await listQuotes(business, companyId, giulia, anna);
  expect(quotes).toHaveLength(1);
  expect(quotes[0]).toMatchObject({
    id: quoteId,
    contactId: anna,
    contactName: "Anna Bianchi",
    title: "Due sedie",
    status: "draft",
    canEdit: true,
  });
  expect(quotes[0]?.dealId).toBeTruthy();
  const lines = await listQuoteLines(business, companyId, giulia, quoteId);
  const chairs = lines?.filter((line) => line.id === firstChair || line.id === secondChair) ?? [];
  expect(chairs).toHaveLength(2);
  expect(chairs.every((line) => line.priceId === priceId && line.quantity === 1)).toBe(true);
  expect(chairs.map((line) => line.body)).toEqual([CHAIR, CHAIR]);
  expect(chairs.map((line) => line.position)).toEqual([1, 2]);
  expect(chairs.every((line) => line.known && line.kind === KIND && line.text === CHAIR)).toBe(
    true,
  );
});

it("keeps an unknown line kind readable as text", async () => {
  const lines = await listQuoteLines(business, companyId, giulia, quoteId);
  const note = lines?.find((line) => line.kind === UNKNOWN);
  expect(note).toMatchObject({
    priceId: null,
    body: NOTE,
    text: NOTE,
    known: false,
    quantity: 1,
  });
  const printed = await listQuoteLines(business, companyId, rita, quoteId);
  expect(printed?.find((line) => line.kind === UNKNOWN)?.text).toBe(NOTE);
  await expect(
    addQuoteLine(business, companyId, giulia, quoteId, {
      kind: UNKNOWN,
      priceId,
      body: NOTE,
      quantity: 1,
    }),
  ).rejects.toBeInstanceOf(QuoteInputError);
});

it("keeps Anna's Milano quote away from Torino", async () => {
  expect(await listQuotes(business, companyId, luca, null)).toEqual([]);
  expect(await listQuotes(business, companyId, luca, anna)).toEqual([]);
  expect(await listQuotes(business, companyId, elena, anna)).toEqual([]);
  expect(await mayCreateQuote(business, companyId, luca, anna)).toBe(false);
  await expect(createQuote(business, companyId, luca, anna, "Lampada")).rejects.toBeInstanceOf(
    QuoteDeniedError,
  );
  await expect(
    addQuoteLine(business, companyId, luca, quoteId, {
      kind: UNKNOWN,
      priceId: null,
      body: NOTE,
      quantity: 1,
    }),
  ).rejects.toBeInstanceOf(QuoteDeniedError);
  expect(await listQuoteLines(business, companyId, luca, quoteId)).toBeNull();
  const seen = await listQuotes(business, companyId, paolo, anna);
  expect(seen.map((quote) => quote.id)).toEqual([quoteId]);
  expect(seen[0]?.canEdit).toBe(true);
});

it("refuses a quote line from read only and from warehouse", async () => {
  expect(await mayReadQuotes(business, companyId, rita)).toBe(true);
  expect(await mayReadQuotes(business, companyId, nina)).toBe(false);
  const readable = await listQuotes(business, companyId, rita, anna);
  expect(readable[0]?.canEdit).toBe(false);
  expect(await listQuotes(business, companyId, nina, null)).toEqual([]);
  expect(await listQuoteLines(business, companyId, nina, quoteId)).toBeNull();
  await expect(
    addQuoteLine(business, companyId, rita, quoteId, {
      kind: UNKNOWN,
      priceId: null,
      body: NOTE,
      quantity: 1,
    }),
  ).rejects.toBeInstanceOf(QuoteDeniedError);
  await expect(createQuote(business, companyId, nina, anna, "Scaffale")).rejects.toBeInstanceOf(
    QuoteDeniedError,
  );
  await expect(
    addQuoteLine(business, companyId, nina, quoteId, {
      kind: UNKNOWN,
      priceId: null,
      body: NOTE,
      quantity: 1,
    }),
  ).rejects.toBeInstanceOf(QuoteDeniedError);
});

it("undoes an added quote line", async () => {
  const extra = await addQuoteLine(business, companyId, giulia, quoteId, {
    kind: KIND,
    priceId,
    body: CHAIR,
    quantity: 1,
  });
  const before = await listQuoteLines(business, companyId, giulia, quoteId);
  expect(before?.some((line) => line.id === extra)).toBe(true);
  const history = await readRecordHistory(business, companyId, giulia, "quote", quoteId, null);
  const added = history?.rows.find((row) => row.action === "core.quote_line.added" && row.canUndo);
  expect(history?.rows.some((row) => row.action === "core.quote.created" && !row.canUndo)).toBe(
    true,
  );
  expect(added?.id).toBeTruthy();
  await undoHistory(business, companyId, giulia, "quote", quoteId, added?.id ?? "");
  const after = await listQuoteLines(business, companyId, giulia, quoteId);
  expect(after?.some((line) => line.id === extra)).toBe(false);
  expect(after?.filter((line) => line.priceId === priceId).map((line) => line.id)).toEqual([
    firstChair,
    secondChair,
  ]);
  const again = await readRecordHistory(business, companyId, giulia, "quote", quoteId, null);
  const undone = again?.rows.find((row) => row.id === added?.id);
  expect(undone?.canUndo).toBe(false);
});
