// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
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
  installPlugin,
  issueInstallCode,
  JOBS_ROLE,
  listDeals,
  listPrices,
  listQuoteLines,
  listQuotes,
  MIGRATOR_ROLE,
  mayCreateQuote,
  mayReadQuotes,
  mergeContacts,
  type PersonActor,
  performAction,
  QuoteDeniedError,
  QuoteInputError,
  RUNTIME_ROLE,
  readRecordHistory,
  readRoles,
  removeQuoteLine,
  setPersonRoles,
  setPersonSites,
  setPrice,
  undoHistory,
  unmergeContacts,
  VENDITE_ID,
  venditeUserDisable,
  withCompany,
} from "../../src/index.ts";
import * as gate from "../../src/plugin-runner/gate.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";

const companyId = randomUUID();
const passwordHash = async () => "hash-of-a-fixture-password";
const CHAIR = "Sedia in faggio";
const NOTE = "Nota a mano";
const KIND = "vendite.product";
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
  const barrier = vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  expect(await installOfficialPlugin(business, companyId, owner, VENDITE_ID)).toEqual({
    answer: "installed",
  });
  barrier.mockRestore();
  const product = await createProduct(business, companyId, owner, CHAIR);
  const variant = await createVariant(business, companyId, owner, product, "Naturale");
  const list = await createPriceList(business, companyId, owner, "Listino", "EUR", true);
  await setPrice(business, companyId, owner, list, variant, 12_000n);
  const price = (await listPrices(business, companyId, owner)).find(
    (row) => row.variantId === variant && row.priceListId === list,
  );
  if (price === undefined) throw new Error("the chair has no price");
  priceId = price.id;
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

it("keeps a quote and its deal on the same contact and the same site", async () => {
  const chiara = await createContact(business, companyId, owner, {
    kind: "person",
    name: "Chiara Verdi",
    siteId: milano,
  });
  const pia = await createContact(business, companyId, owner, {
    kind: "person",
    name: "Pia Costa",
    siteId: milano,
  });
  const olga = await createContact(business, companyId, owner, {
    kind: "person",
    name: "Olga Neri",
    siteId: torino,
  });
  const lamp = await createDeal(business, companyId, owner, chiara, "Lampada");
  const linked = await createQuote(business, companyId, owner, chiara, "Lampada", lamp);
  await mergeContacts(business, companyId, owner, anna, chiara);
  await unmergeContacts(business, companyId, owner, anna, chiara);
  const back = (await listQuotes(business, companyId, owner, chiara)).find(
    (quote) => quote.id === linked,
  );
  expect(back?.contactId).toBe(chiara);
  expect(back?.dealId).toBe(lamp);
  expect(
    (await listDeals(business, companyId, owner, chiara)).find((deal) => deal.id === lamp)
      ?.contactId,
  ).toBe(chiara);
  const admin = await database.connect("admin");
  try {
    await expect(
      admin.query("update weft.quotes set contact_id = $1 where id = $2", [pia, linked]),
    ).rejects.toThrow(/follows the contact and site/);
    await expect(
      admin.query("update weft.quotes set contact_id = $1 where id = $2", [olga, linked]),
    ).rejects.toThrow(/follows the contact and site/);
    await expect(
      admin.query("update weft.deals set contact_id = $1 where id = $2", [pia, lamp]),
    ).rejects.toThrow(/follows the contact and site/);
    await expect(
      admin.query("update weft.deals set contact_id = $1 where id = $2", [olga, lamp]),
    ).rejects.toThrow(/follows the contact and site/);
    const quote = await admin.query<{ contact_id: string }>(
      "select contact_id from weft.quotes where id = $1",
      [linked],
    );
    const deal = await admin.query<{ contact_id: string }>(
      "select contact_id from weft.deals where id = $1",
      [lamp],
    );
    expect(quote.rows[0]?.contact_id).toBe(chiara);
    expect(deal.rows[0]?.contact_id).toBe(chiara);
  } finally {
    await admin.end();
  }
});

it("refuses to undo a merge after a new quote links a deal the merge moved", async () => {
  const daria = await createContact(business, companyId, owner, {
    kind: "person",
    name: "Daria Fontana",
    siteId: milano,
  });
  const moved = await createDeal(business, companyId, owner, daria, "Tavolo");
  await createQuote(business, companyId, owner, daria, "Tavolo", moved);
  await mergeContacts(business, companyId, owner, anna, daria);
  const later = await createQuote(business, companyId, owner, anna, "Tavolo dopo", moved);
  await expect(unmergeContacts(business, companyId, owner, anna, daria)).rejects.toThrow(
    /cannot be undone/,
  );
  expect(await listQuotes(business, companyId, owner, daria)).toEqual([]);
  const stayed = (await listQuotes(business, companyId, owner, anna)).find(
    (quote) => quote.id === later,
  );
  expect(stayed?.contactId).toBe(anna);
  expect(stayed?.dealId).toBe(moved);
  const admin = await database.connect("admin");
  try {
    const row = await admin.query<{ merged_into: string }>(
      "select merged_into from weft.contacts where id = $1",
      [daria],
    );
    expect(row.rows[0]?.merged_into).toBe(anna);
  } finally {
    await admin.end();
  }
});

it("refuses a line kind whose capability the provider does not declare", async () => {
  const raw = JSON.parse(
    await readFile(
      new URL("../../../plugin-manifest/fixtures/bottega.manifest.json", import.meta.url),
      "utf8",
    ),
  ) as {
    id: string;
    providesCapabilities: Record<string, string>;
    data: { adds: { lineKinds: unknown[] }; grants: { fields?: string[] }[] };
  };
  raw.id = "com.example.badkind";
  raw.providesCapabilities = {};
  const quoted = raw.data.grants[2];
  if (quoted === undefined) throw new Error("the fixture grant is missing");
  quoted.fields = ["lines[kind=bottega.chair].ext"];
  raw.data.adds.lineKinds = [
    {
      key: "bottega.chair",
      schema: "./schemas/shelf-line.json",
      printable: true,
      capability: "sales.quotes",
      version: "1",
      itemRef: "price",
    },
  ];
  await expect(installPlugin(business, companyId, owner, JSON.stringify(raw))).rejects.toThrow(
    /does not declare/,
  );
  const admin = await database.connect("admin");
  try {
    const left = await admin.query(
      "select id from weft.plugins where company_id = $1 and plugin_id = $2",
      [companyId, "com.example.badkind"],
    );
    expect(left.rowCount).toBe(0);
  } finally {
    await admin.end();
  }
});

async function personWithRole(
  name: string,
  bundles: { resource: string; operation: string; fields: string[]; scope: string }[],
): Promise<PersonActor> {
  const migrator = new pg.Pool({ connectionString: database.urlFor(MIGRATOR_ROLE) });
  try {
    const roleId = await withCompany(migrator, companyId, async (client) => {
      const made = await client.query<{ id: string }>(
        "insert into weft.roles (company_id, name) values ($1, $2) returning id",
        [companyId, `Ruolo di ${name}`],
      );
      const id = made.rows[0]?.id;
      if (id === undefined) throw new Error("the role was not created");
      for (const bundle of bundles) {
        await client.query(
          `insert into weft.role_grants
             (company_id, role_id, resource, operation, fields, scope)
           values ($1, $2, $3, $4, $5, $6)`,
          [companyId, id, bundle.resource, bundle.operation, bundle.fields, bundle.scope],
        );
      }
      return id;
    });
    const id = await createPerson(
      business,
      companyId,
      owner,
      { name, email: `${name.toLowerCase()}@example.test` },
      passwordHash,
    );
    await setPersonRoles(business, companyId, owner, id, [roleId]);
    await setPersonSites(business, companyId, owner, id, [milano]);
    return actor(id);
  } finally {
    await migrator.end();
  }
}

it("creates a quote only when one bundle covers the title and the deal", async () => {
  const titleOnly = await personWithRole("Tessa", [
    { resource: "quote", operation: "create", fields: ["title"], scope: "all" },
  ]);
  const split = await personWithRole("Nico", [
    { resource: "quote", operation: "create", fields: ["title"], scope: "all" },
    { resource: "quote", operation: "create", fields: ["deal"], scope: "all" },
  ]);
  const both = await personWithRole("Dario", [
    { resource: "quote", operation: "create", fields: ["title", "deal"], scope: "all" },
  ]);
  const deal = await createDeal(business, companyId, giulia, anna, "Scaffale");
  const plain = await createQuote(business, companyId, titleOnly, anna, "Solo titolo");
  expect(plain).toBeTruthy();
  await expect(
    createQuote(business, companyId, titleOnly, anna, "Con affare", deal),
  ).rejects.toBeInstanceOf(QuoteDeniedError);
  await expect(
    createQuote(business, companyId, split, anna, "Due fasci", deal),
  ).rejects.toBeInstanceOf(QuoteDeniedError);
  const covered = await createQuote(business, companyId, both, anna, "Un fascio", deal);
  expect(
    (await listQuotes(business, companyId, giulia, anna)).some((quote) => quote.id === covered),
  ).toBe(true);
});

it("hides a deal on a quote the reader cannot see", async () => {
  const titleOnly = await personWithRole("Lina", [
    { resource: "quote", operation: "read", fields: ["title"], scope: "all" },
  ]);
  const withDeal = await personWithRole("Remo", [
    { resource: "quote", operation: "read", fields: ["title", "deal"], scope: "all" },
  ]);
  const hidden = (await listQuotes(business, companyId, titleOnly, anna)).find(
    (quote) => quote.id === quoteId,
  );
  const shown = (await listQuotes(business, companyId, withDeal, anna)).find(
    (quote) => quote.id === quoteId,
  );
  expect(hidden?.dealId).toBeNull();
  expect(shown?.dealId).toBeTruthy();
  expect(shown?.title).toBe("Due sedie");
});

it("drops quote line bodies when the audit retention sweep runs", async () => {
  const line = await addQuoteLine(business, companyId, giulia, quoteId, {
    kind: KIND,
    priceId,
    body: CHAIR,
    quantity: 1,
  });
  const admin = await database.connect("admin");
  try {
    await admin.query(
      `update weft.audit_facts set occurred_at = '2000-01-01Z'
        where company_id = $1
          and id in (
            select id from weft.quote_line_facts where company_id = $1 and line_id = $2
          )`,
      [companyId, line],
    );
    await admin.query(
      "update weft.audit_retention set next_pass = statement_timestamp() where company_id = $1",
      [companyId],
    );
  } finally {
    await admin.end();
  }
  const jobs = new pg.Pool({ connectionString: database.urlFor(JOBS_ROLE) });
  try {
    await withCompany(jobs, companyId, (client) =>
      client.query("select weft.sweep_audit_retention()"),
    );
  } finally {
    await jobs.end();
  }
  const check = await database.connect("admin");
  try {
    const left = await check.query(
      "select id from weft.quote_line_facts where company_id = $1 and line_id = $2",
      [companyId, line],
    );
    expect(left.rowCount).toBe(0);
  } finally {
    await check.end();
  }
  const lines = await listQuoteLines(business, companyId, giulia, quoteId);
  expect(lines?.some((row) => row.id === line)).toBe(true);
});

it("refuses a quote write when sales quotes are not enabled", async () => {
  const disabled = await venditeUserDisable(business, companyId, owner);
  expect(disabled.answer === "disabled" || disabled.answer === "unchanged").toBe(true);
  const id = randomUUID();
  await expect(
    performAction(business, {
      companyId,
      actor: giulia,
      via: "web",
      action: "core.quote.created@1",
      target: { kind: "quote", id },
      input: { id, contactId: anna, dealId: null, title: "Spento" },
    }),
  ).rejects.toThrow(/sales quotes are not enabled/);
  await expect(createQuote(business, companyId, giulia, anna, "Spento")).rejects.toBeInstanceOf(
    QuoteInputError,
  );
  await expect(
    addQuoteLine(business, companyId, giulia, quoteId, {
      kind: UNKNOWN,
      priceId: null,
      body: NOTE,
      quantity: 1,
    }),
  ).rejects.toBeInstanceOf(QuoteInputError);
  await expect(
    removeQuoteLine(business, companyId, giulia, quoteId, firstChair),
  ).rejects.toBeInstanceOf(QuoteInputError);
  const readable = await listQuotes(business, companyId, giulia, anna);
  expect(readable.some((quote) => quote.id === quoteId)).toBe(true);
  expect(await listQuoteLines(business, companyId, giulia, quoteId)).not.toBeNull();
});
