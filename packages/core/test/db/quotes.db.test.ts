// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { afterAll, beforeAll, expect, it, type MockInstance, vi } from "vitest";
import {
  addQuoteLine,
  BUSINESS_ROLE,
  ContactInputError,
  cancelQuote,
  changePlugin,
  changeQuoteRule,
  createContact,
  createDeal,
  createOwner,
  createPerson,
  createPriceList,
  createProduct,
  createQuote,
  createSite,
  createVariant,
  ensureVendite,
  installOfficialPlugin,
  installPlugin,
  issueInstallCode,
  JOBS_ROLE,
  listDeals,
  listPrices,
  listQuoteLineKinds,
  listQuoteLines,
  listQuotes,
  MIGRATOR_ROLE,
  mayCreateQuote,
  mayReadQuotes,
  mergeContacts,
  type PersonActor,
  performAction,
  postPayment,
  QuoteDeniedError,
  QuoteInputError,
  QuoteSalesOffError,
  QuoteTaxError,
  quoteRule,
  quoteWritesOpen,
  RUNTIME_ROLE,
  readContactMerges,
  readPayments,
  readQuoteDocument,
  readRecordHistory,
  readRoles,
  removeQuoteLine,
  reversiblePayments,
  reviseQuote,
  selectRegime,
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
// The barrier report of this checkout may be stale. Every case runs against an
// approved report unless it says otherwise, and puts the approved one back.
let barrier: MockInstance<typeof gate.targetBarrierStatus>;

async function actor(id: string): Promise<PersonActor> {
  return {
    kind: "user",
    id,
    credential: { kind: "web" as const, session: await openFullSession(database, id) },
  };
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
  barrier = vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  expect(await installOfficialPlugin(business, companyId, owner, VENDITE_ID)).toEqual({
    answer: "installed",
  });
  await selectRegime(business, companyId, owner, "it");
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
    category: "standard",
    body: CHAIR,
    quantity: 1,
  });
  secondChair = await addQuoteLine(business, companyId, giulia, quoteId, {
    kind: KIND,
    priceId,
    category: "standard",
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
  barrier?.mockRestore();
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
    category: "standard",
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
  // The page offers no undo for that merge, and the refusal names the reason.
  const merges = await readContactMerges(business, companyId, owner, anna);
  expect(merges[0]).toMatchObject({ canUndo: false, absorbedId: null });
  const refused = await unmergeContacts(business, companyId, owner, anna, daria).catch(
    (error: unknown) => error,
  );
  expect(refused).toBeInstanceOf(ContactInputError);
  expect((refused as ContactInputError).problem).toBe("merge_quote");
  // Someone who may not undo the merge for another reason is told only that.
  const unrelated = await unmergeContacts(business, companyId, giulia, anna, daria).catch(
    (error: unknown) => error,
  );
  expect((unrelated as ContactInputError).problem).toBe("merge");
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

it("keeps a Torino merge into Milano after Giulia's later quote links its deal", async () => {
  const teo = await createContact(business, companyId, owner, {
    kind: "person",
    name: "Teo Ferri",
    siteId: torino,
  });
  const torinoDeal = await createDeal(business, companyId, owner, teo, "Credenza");
  const torinoQuote = await createQuote(business, companyId, owner, teo, "Credenza", torinoDeal);
  await mergeContacts(business, companyId, owner, anna, teo);
  const later = await createQuote(business, companyId, giulia, anna, "Credenza dopo", torinoDeal);
  const refused = await unmergeContacts(business, companyId, owner, anna, teo).catch(
    (error: unknown) => error,
  );
  expect((refused as ContactInputError).problem).toBe("merge_quote");
  const milanoQuotes = await listQuotes(business, companyId, giulia, anna);
  expect(milanoQuotes.map((quote) => quote.id)).toEqual(
    expect.arrayContaining([torinoQuote, later]),
  );
  expect(milanoQuotes.find((quote) => quote.id === later)?.dealId).toBe(torinoDeal);
  expect(await listQuotes(business, companyId, luca, null)).toEqual([]);
  expect(await listQuoteLines(business, companyId, luca, later)).toBeNull();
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
  Object.assign(raw, { engines: { weft: "^0.1.0" } });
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
    category: "standard",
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

async function venditeState(): Promise<string | undefined> {
  const admin = await database.connect("admin");
  try {
    const found = await admin.query<{ state: string }>(
      "select state from weft.plugins where company_id = $1 and plugin_id = $2",
      [companyId, VENDITE_ID],
    );
    return found.rows[0]?.state;
  } finally {
    await admin.end();
  }
}

it("refuses quote writes and undo from a salesperson while enabled Sales has a stale report", async () => {
  const extra = await addQuoteLine(business, companyId, giulia, quoteId, {
    kind: UNKNOWN,
    priceId: null,
    body: NOTE,
    quantity: 1,
  });
  const ready = await readRecordHistory(business, companyId, giulia, "quote", quoteId, null);
  const added = ready?.rows.find((row) => row.action === "core.quote_line.added" && row.canUndo);
  expect(added?.id).toBeTruthy();
  const before = await listQuoteLines(business, companyId, giulia, quoteId);
  barrier.mockResolvedValue("barrier_report_stale");
  try {
    // Sales was enabled. Giulia visits first: she cannot reconcile the plugin.
    expect(await venditeState()).toBe("enabled");
    expect(await ensureVendite(business, companyId, giulia)).toEqual({
      answer: "denied",
      menu: false,
    });
    expect(await venditeState()).toBe("enabled");
    expect(await quoteWritesOpen(business, companyId, giulia)).toBe(false);
    await expect(createQuote(business, companyId, giulia, anna, "Stantio")).rejects.toBeInstanceOf(
      QuoteSalesOffError,
    );
    await expect(
      addQuoteLine(business, companyId, giulia, quoteId, {
        kind: KIND,
        priceId,
        body: CHAIR,
        quantity: 1,
      }),
    ).rejects.toBeInstanceOf(QuoteSalesOffError);
    await expect(
      removeQuoteLine(business, companyId, giulia, quoteId, extra),
    ).rejects.toBeInstanceOf(QuoteSalesOffError);
    const stale = await readRecordHistory(business, companyId, giulia, "quote", quoteId, null);
    expect(stale?.rows.some((row) => row.canUndo)).toBe(false);
    await expect(
      undoHistory(business, companyId, giulia, "quote", quoteId, added?.id ?? ""),
    ).rejects.toBeInstanceOf(QuoteSalesOffError);
    // Each refusal comes before the action, so history records no failed change.
    const after = await readRecordHistory(business, companyId, giulia, "quote", quoteId, null);
    expect(after?.rows.map((row) => row.id)).toEqual(ready?.rows.map((row) => row.id));
    // Reads still work, and nothing changed.
    const quotes = await listQuotes(business, companyId, giulia, anna);
    expect(quotes.map((quote) => quote.title)).toContain("Due sedie");
    expect(quotes.some((quote) => quote.title === "Stantio")).toBe(false);
    const lines = await listQuoteLines(business, companyId, giulia, quoteId);
    expect(lines?.some((line) => line.id === extra)).toBe(true);
    expect(lines).toEqual(before);
    expect(await venditeState()).toBe("enabled");
  } finally {
    barrier.mockResolvedValue("barrier_ready");
  }
  await undoHistory(business, companyId, giulia, "quote", quoteId, added?.id ?? "");
  const after = await listQuoteLines(business, companyId, giulia, quoteId);
  expect(after?.some((line) => line.id === extra)).toBe(false);
});

function provider(
  id: string,
  version: string,
  kinds: readonly Record<string, unknown>[],
  publisher = "example",
): string {
  return JSON.stringify({
    format: 2,
    id,
    version: "1.0.0",
    publisher,
    engines: { weft: ">=0.1.0 <1.0.0" },
    requiresCapabilities: {},
    providesCapabilities: { "sales.quotes": version },
    events: { emits: [], subscribes: [] },
    data: {
      grants: [],
      export: false,
      search: [],
      adds: { recordTypes: [], lineKinds: kinds },
    },
    actions: [],
  });
}

function chairKind(version: string): Record<string, unknown> {
  return {
    key: "studio.chair",
    schema: "./views/chair.json",
    printable: true,
    capability: "sales.quotes",
    version,
    itemRef: "price",
  };
}

it("keeps a line kind live only while its own provider declares it", async () => {
  const STUDIO = "com.example.studio";
  expect(
    await installPlugin(business, companyId, owner, provider(STUDIO, "2", [chairKind("2")])),
  ).toEqual({ answer: "installed" });
  const kinds = await listQuoteLineKinds(business, companyId, giulia);
  expect(kinds?.find((kind) => kind.key === "studio.chair")).toMatchObject({
    provider: STUDIO,
    capability: "sales.quotes",
    capabilityVersion: "2",
    itemRef: "price",
  });
  expect(kinds?.find((kind) => kind.key === KIND)).toMatchObject({
    provider: VENDITE_ID,
    capabilityVersion: "1",
  });
  const studioLine = await addQuoteLine(business, companyId, giulia, quoteId, {
    kind: "studio.chair",
    priceId,
    category: "standard",
    body: "Sedia dello studio",
    quantity: 1,
  });

  // Sales v1 stays enabled. It provides sales.quotes too, and that does not
  // keep the studio's v2 kind live.
  expect(await changePlugin(business, companyId, owner, "disable", STUDIO)).toEqual({
    answer: "disabled",
  });
  expect(await venditeState()).toBe("enabled");
  const left = await listQuoteLineKinds(business, companyId, giulia);
  expect(left?.map((kind) => kind.key)).not.toContain("studio.chair");
  expect(left?.map((kind) => kind.key)).toContain(KIND);
  for (const price of [priceId, null]) {
    await expect(
      addQuoteLine(business, companyId, giulia, quoteId, {
        kind: "studio.chair",
        priceId: price,
        body: "Sedia dello studio",
        quantity: 1,
      }),
    ).rejects.toBeInstanceOf(QuoteInputError);
  }
  // The saved line keeps its text and its price id, read as text.
  const saved = (await listQuoteLines(business, companyId, rita, quoteId))?.find(
    (line) => line.id === studioLine,
  );
  expect(saved).toMatchObject({
    kind: "studio.chair",
    priceId,
    text: "Sedia dello studio",
    known: false,
  });

  // Another plugin cannot take a key that is already registered.
  const RIVAL = "com.example.rival";
  await expect(
    installPlugin(
      business,
      companyId,
      owner,
      provider(RIVAL, "1", [{ ...chairKind("1"), key: KIND }]),
    ),
  ).rejects.toThrow(/belongs to another plugin/);
  await expect(
    installPlugin(business, companyId, owner, provider(RIVAL, "2", [chairKind("2")])),
  ).rejects.toThrow(/belongs to another plugin/);
  const admin = await database.connect("admin");
  try {
    const rival = await admin.query(
      "select id from weft.plugins where company_id = $1 and plugin_id = $2",
      [companyId, RIVAL],
    );
    expect(rival.rowCount).toBe(0);
  } finally {
    await admin.end();
  }
  expect(
    (await listQuoteLineKinds(business, companyId, giulia))?.find((kind) => kind.key === KIND),
  ).toMatchObject({ provider: VENDITE_ID, itemRef: "price" });

  // Restored from a card that provides v3, the studio's kind follows that card.
  expect(await changePlugin(business, companyId, owner, "uninstall", STUDIO)).toEqual({
    answer: "uninstalled",
  });
  expect(
    await installPlugin(business, companyId, owner, provider(STUDIO, "3", [chairKind("3")])),
  ).toEqual({ answer: "restored" });
  expect(
    (await listQuoteLineKinds(business, companyId, giulia))?.find(
      (kind) => kind.key === "studio.chair",
    ),
  ).toMatchObject({ provider: STUDIO, capabilityVersion: "3" });
  expect(
    (await listQuoteLines(business, companyId, giulia, quoteId))?.find(
      (line) => line.id === studioLine,
    )?.known,
  ).toBe(true);
  await removeQuoteLine(business, companyId, giulia, quoteId, studioLine);
  expect(await changePlugin(business, companyId, owner, "uninstall", STUDIO)).toEqual({
    answer: "uninstalled",
  });
});

it("keeps quotes read only while Sales is disabled, whatever other plugin provides sales.quotes", async () => {
  const ATELIER = "com.example.atelier";
  const benchKind = { ...chairKind("2"), key: "atelier.bench" };
  expect(
    await installPlugin(business, companyId, owner, provider(ATELIER, "2", [benchKind])),
  ).toEqual({ answer: "installed" });
  const bench = await addQuoteLine(business, companyId, giulia, quoteId, {
    kind: "atelier.bench",
    priceId,
    category: "standard",
    body: "Panca dell'atelier",
    quantity: 1,
  });
  // The owner turns Sales off. The atelier stays enabled and still provides sales.quotes.
  expect((await venditeUserDisable(business, companyId, owner)).answer).toBe("disabled");
  try {
    expect(await quoteWritesOpen(business, companyId, giulia)).toBe(false);
    await expect(createQuote(business, companyId, giulia, anna, "Atelier")).rejects.toBeInstanceOf(
      QuoteSalesOffError,
    );
    await expect(
      addQuoteLine(business, companyId, giulia, quoteId, {
        kind: "atelier.bench",
        priceId,
        body: "Panca dell'atelier",
        quantity: 1,
      }),
    ).rejects.toBeInstanceOf(QuoteSalesOffError);
    await expect(
      removeQuoteLine(business, companyId, giulia, quoteId, bench),
    ).rejects.toBeInstanceOf(QuoteSalesOffError);
    const id = randomUUID();
    await expect(
      performAction(business, {
        companyId,
        actor: giulia,
        via: "web",
        action: "core.quote.created@1",
        target: { kind: "quote", id },
        input: { id, contactId: anna, dealId: null, title: "Atelier" },
      }),
    ).rejects.toThrow(/sales quotes are not enabled/);
    const history = await readRecordHistory(business, companyId, giulia, "quote", quoteId, null);
    const added = history?.rows.find(
      (row) => row.action === "core.quote_line.added" && row.outcome === "succeeded",
    );
    expect(added?.id).toBeTruthy();
    expect(history?.rows.some((row) => row.canUndo)).toBe(false);
    await expect(
      undoHistory(business, companyId, giulia, "quote", quoteId, added?.id ?? ""),
    ).rejects.toThrow();
    expect(
      (await listQuoteLines(business, companyId, giulia, quoteId))?.some(
        (line) => line.id === bench,
      ),
    ).toBe(true);
  } finally {
    expect(await changePlugin(business, companyId, owner, "enable", VENDITE_ID)).toEqual({
      answer: "enabled",
    });
  }
  // With Sales on again, the atelier's kind takes lines and its line can be removed.
  expect(await quoteWritesOpen(business, companyId, giulia)).toBe(true);
  await removeQuoteLine(business, companyId, giulia, quoteId, bench);
  expect(await changePlugin(business, companyId, owner, "uninstall", ATELIER)).toEqual({
    answer: "uninstalled",
  });
});

/** A role with every bundle of the owner's role but quotes, and quote reads when asked. */
async function ownerWithoutQuotes(name: string, readsQuotes: boolean): Promise<PersonActor> {
  const ownerRole = await role("owner");
  const migrator = new pg.Pool({ connectionString: database.urlFor(MIGRATOR_ROLE) });
  try {
    const roleId = await withCompany(migrator, companyId, async (client) => {
      const made = await client.query<{ id: string }>(
        "insert into weft.roles (company_id, name) values ($1, $2) returning id",
        [companyId, `Ruolo di ${name}`],
      );
      const id = made.rows[0]?.id;
      if (id === undefined) throw new Error("the role was not created");
      await client.query(
        `insert into weft.role_grants (company_id, role_id, resource, operation, fields, scope)
         select company_id, $2, resource, operation, fields, scope
           from weft.role_grants
          where company_id = $1 and role_id = $3 and resource <> 'quote'`,
        [companyId, id, ownerRole],
      );
      if (readsQuotes) {
        await client.query(
          `insert into weft.role_grants (company_id, role_id, resource, operation, fields, scope)
           values ($1, $2, 'quote', 'read', '{deal,title}', 'all')`,
          [companyId, id],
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
    await setPersonSites(business, companyId, owner, id, [milano, torino]);
    return actor(id);
  } finally {
    await migrator.end();
  }
}

it("names a later quote as the reason a merge stays only to a role that may read it", async () => {
  const ugo = await ownerWithoutQuotes("Ugo", false);
  const vera = await ownerWithoutQuotes("Vera", true);
  const absorbed = await createContact(business, companyId, owner, {
    kind: "person",
    name: "Livia Conti",
    siteId: torino,
  });
  const survivor = await createContact(business, companyId, owner, {
    kind: "person",
    name: "Livia Conti Riva",
    siteId: milano,
  });
  const moved = await createDeal(business, companyId, owner, absorbed, "Libreria");
  await mergeContacts(business, companyId, owner, survivor, absorbed);
  // Before any later quote, both roles may undo this merge.
  for (const person of [ugo, vera]) {
    expect((await readContactMerges(business, companyId, person, survivor))[0]).toMatchObject({
      canUndo: true,
    });
  }
  await createQuote(business, companyId, owner, survivor, "Libreria dopo", moved);
  expect(await listQuotes(business, companyId, ugo, survivor)).toEqual([]);
  for (const person of [ugo, vera]) {
    expect((await readContactMerges(business, companyId, person, survivor))[0]).toMatchObject({
      canUndo: false,
    });
  }
  // Without quote reads, Ugo gets the generic answer: nothing tells him a quote exists.
  const hidden = await unmergeContacts(business, companyId, ugo, survivor, absorbed).catch(
    (error: unknown) => error,
  );
  expect(hidden).toBeInstanceOf(ContactInputError);
  expect((hidden as ContactInputError).problem).toBe("merge");
  // Vera reads that quote and its deal, so she is told the reason.
  const named = await unmergeContacts(business, companyId, vera, survivor, absorbed).catch(
    (error: unknown) => error,
  );
  expect(named).toBeInstanceOf(ContactInputError);
  expect((named as ContactInputError).problem).toBe("merge_quote");
});

it("keeps a line kind with its publisher when another publisher reuses the plugin ID after retention", async () => {
  const WORKSHOP = "com.example.workshop";
  const bench = (version: string) => ({ ...chairKind(version), key: "workshop.bench" });
  expect(
    await installPlugin(business, companyId, owner, provider(WORKSHOP, "2", [bench("2")])),
  ).toEqual({ answer: "installed" });
  expect(await changePlugin(business, companyId, owner, "uninstall", WORKSHOP)).toEqual({
    answer: "uninstalled",
  });
  const admin = await database.connect("admin");
  const stored = async () =>
    (
      await admin.query<{ provider: string; publisher: string; capability_version: string }>(
        `select provider, publisher, capability_version from weft.quote_line_kinds
          where company_id = $1 and key = 'workshop.bench'`,
        [companyId],
      )
    ).rows;
  try {
    // The retention deadline passes.
    await admin.query(
      `update weft.plugins set retain_until = pg_catalog.statement_timestamp() - interval '1 day'
        where company_id = $1 and plugin_id = $2`,
      [companyId, WORKSHOP],
    );
    await expect(
      installPlugin(business, companyId, owner, provider(WORKSHOP, "3", [bench("3")], "elsewhere")),
    ).rejects.toThrow(/belongs to another plugin/);
    expect(await stored()).toEqual([
      { provider: WORKSHOP, publisher: "example", capability_version: "2" },
    ]);
    // The first publisher installs again and its kind follows the new card.
    expect(
      (await installPlugin(business, companyId, owner, provider(WORKSHOP, "3", [bench("3")])))
        .answer,
    ).toMatch(/^(installed|restored)$/);
    expect(await stored()).toEqual([
      { provider: WORKSHOP, publisher: "example", capability_version: "3" },
    ]);
    expect(await changePlugin(business, companyId, owner, "uninstall", WORKSHOP)).toEqual({
      answer: "uninstalled",
    });
  } finally {
    await admin.end();
  }
});

const draftMoney = (discount = 0) =>
  createQuote(business, companyId, giulia, anna, "Sedie", null, discount);
const documentOf = (id: string) => readQuoteDocument(business, companyId, giulia, id);
const chair = (
  id: string,
  item = priceId,
  quantity = 2,
  discountBps = 1000,
  category = "standard",
) =>
  addQuoteLine(business, companyId, giulia, id, {
    kind: KIND,
    priceId: item,
    body: CHAIR,
    quantity,
    discountBps,
    category,
  });

it("links a reversal to just one of two equal receipts under the team lock", async () => {
  const quote = await draftMoney();
  const other = await draftMoney();
  await chair(quote);
  await chair(other);
  const payment = {
    kind: "receipt",
    amount: "450",
    means: "card",
    paidOn: "2025-03-07",
    account: null,
    confirmed: true,
    revision: quote,
  } as const;
  const receive = (revision: string) =>
    postPayment(business, companyId, giulia, revision, randomUUID(), { ...payment, revision });
  const a = await receive(quote);
  const b = await receive(quote);
  const outside = await receive(other);
  const reversal = {
    ...payment,
    kind: "reversal",
    reason: "mistake",
    movement: b,
    amount: "100",
    seen: { net: "900", left: "450" },
  } as const;
  const undo = (changes = {}, request = randomUUID(), person = giulia) =>
    postPayment(business, companyId, person, quote, request, { ...reversal, ...changes });
  const ledger = async () => {
    const view = await readPayments(business, companyId, giulia, quote);
    if (!view) throw new Error("Missing ledger");
    return view;
  };
  for (const changes of [
    { movement: undefined, reason: undefined, seen: undefined },
    { movement: undefined },
    { reason: undefined },
    { reason: "other" },
    { movement: outside },
    { movement: randomUUID() },
    { revision: other },
    { confirmed: false },
    { amount: "451" },
    { seen: { net: "900", left: "449" } },
  ])
    await expect(undo(changes)).rejects.toThrow();
  for (const person of [rita, luca]) await expect(undo({}, randomUUID(), person)).rejects.toThrow();
  const request = randomUUID();
  const [id, again] = await Promise.all([undo({}, request), undo({}, request)]);
  expect(again).toBe(id);
  await expect(undo({ movement: a }, request)).rejects.toThrow();
  await expect(undo({ movement: id, seen: undefined })).rejects.toThrow();
  await expect(undo()).rejects.toThrow();
  const changed = await ledger();
  expect(changed.events.at(-1)).toMatchObject({ id, movement: b, reason: "mistake" });
  expect(reversiblePayments(changed).map((e) => [e.id, e.left])).toEqual([
    [a, 450n],
    [b, 350n],
  ]);
  // Both fit the net even together, but only one still fits this receipt.
  const rest = { amount: "350", seen: undefined };
  const race = await Promise.allSettled([undo(rest), undo(rest, randomUUID(), paolo)]);
  expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(await undo({}, request)).toBe(id);
  const result = await ledger();
  expect(result.net).toBe("450");
  expect(result.events).toHaveLength(4);
  expect(reversiblePayments(result).map((e) => e.id)).toEqual([a]);
  await expect(undo({ amount: "1", seen: undefined })).rejects.toThrow();

  // An old reversal makes the individual remainder uncertain. Even an
  // unchecked field from a legacy payload must not become a link.
  const admin = await database.connect("admin");
  await admin.query(
    `insert into weft.payment_events(company_id,request_id,actor,lineage,revision_id,kind,amount,input)
    values ($1,gen_random_uuid(),$2,$3,$4,'reversal',1,$5)`,
    [companyId, giulia.id, result.lineage, quote, { ...reversal, movement: a, amount: "1" }],
  );
  const legacy = await ledger();
  expect(legacy.events.at(-1)).toMatchObject({ movement: null, reason: null });
  expect(reversiblePayments(legacy)).toEqual([]);
  await expect(undo({ movement: a, seen: undefined })).rejects.toThrow();
  expect((await ledger()).net).toBe("449");
});

it("credits the entire net on an annulled quote and permits only explicit reversals", async () => {
  const quote = await draftMoney();
  await chair(quote);
  const item = {
    kind: "receipt",
    amount: "2500",
    means: "transfer",
    paidOn: "2024-02-29",
    account: null,
    revision: quote,
    confirmed: true,
  } as const;
  const key = randomUUID();
  const id = await postPayment(business, companyId, giulia, quote, key, item);
  await cancelQuote(business, companyId, giulia, quote);
  expect(await postPayment(business, companyId, giulia, quote, key, item)).toBe(id);
  expect(await readPayments(business, companyId, giulia, quote)).toMatchObject({
    total: "0",
    net: "2500",
    editable: true,
  });
  await expect(
    postPayment(business, companyId, giulia, quote, randomUUID(), item),
  ).rejects.toThrow();
  const reverse = (amount: string) =>
    postPayment(business, companyId, giulia, quote, randomUUID(), {
      ...item,
      kind: "reversal",
      movement: id,
      reason: "mistake",
      amount,
    });
  await reverse("101");
  await expect(reverse("2400")).rejects.toThrow();
  await reverse("2399");
  expect(await readPayments(business, companyId, giulia, quote)).toMatchObject({
    total: "0",
    net: "0",
  });
});

it("retains the deposit as credit on a cheaper revision until an explicit reversal", async () => {
  const first = await draftMoney();
  await chair(first);
  const receipt = {
    kind: "receipt",
    amount: "1001",
    means: "cash",
    paidOn: "2024-02-29",
    confirmed: true,
    account: null,
    revision: first,
  } as const;
  const key = randomUUID();
  const saved = await postPayment(business, companyId, giulia, first, key, receipt);
  const next = await reviseQuote(business, companyId, giulia, first);
  expect(await postPayment(business, companyId, giulia, first, key, receipt)).toBe(saved);
  const line = (await documentOf(next))?.lines[0];
  if (!line) throw new Error("Missing copied line");
  await removeQuoteLine(business, companyId, giulia, next, line.id);
  expect(await readPayments(business, companyId, giulia, first)).toMatchObject({
    total: "0",
    net: "1001",
    latest: next,
  });
  await expect(
    postPayment(business, companyId, giulia, next, randomUUID(), { ...receipt, revision: next }),
  ).rejects.toThrow();
  await postPayment(business, companyId, giulia, next, randomUUID(), {
    ...receipt,
    revision: next,
    kind: "reversal",
    movement: saved,
    reason: "mistake",
  });
  expect(await readPayments(business, companyId, giulia, next)).toMatchObject({
    total: "0",
    net: "0",
  });
});

it("freezes the document rule and applies each discount at its selected step", async () => {
  expect(await quoteRule(business, companyId, owner, null)).toBe("before_tax");
  expect(await quoteRule(business, companyId, giulia, null)).toBeNull();
  expect(await quoteRule(business, companyId, luca, anna)).toBeNull();
  await expect(changeQuoteRule(business, companyId, giulia, "none")).rejects.toBeInstanceOf(
    QuoteDeniedError,
  );
  const before = await draftMoney(500);
  await changeQuoteRule(business, companyId, owner, "after_tax");
  const audit = await database.connect("admin");
  const ruleFact = await audit.query(
    `select c.body from weft.audit_facts f
      join weft.audit_content c on c.company_id=f.company_id and c.fact_id=f.id
      where f.company_id=$1 and f.action_id='core.catalog.quote_rule_changed' and f.outcome='succeeded'`,
    [companyId],
  );
  await audit.end();
  expect(ruleFact.rows).toEqual([{ body: { previous: ["before_tax", "after_tax"] } }]);
  const after = await draftMoney(500);
  expect(await readQuoteDocument(business, companyId, luca, after)).toBeNull();
  await changeQuoteRule(business, companyId, owner, "none");
  await expect(draftMoney(1)).rejects.toBeInstanceOf(QuoteInputError);
  const none = await draftMoney();
  await changeQuoteRule(business, companyId, owner, "before_tax");
  for (const [id, rule, netMinor, vatMinor, grossMinor, payableMinor] of [
    [before, "before_tax", 16820n, 3700n, 20520n, 20520n],
    [after, "after_tax", 16820n, 3700n, 21600n, 20520n],
    [none, "none", 17705n, 3895n, 21600n, 21600n],
  ] as const) {
    await chair(id);
    expect(await documentOf(id)).toMatchObject({
      tax: {
        rule,
        regimeId: "it",
        pluginId: "com.weft.tax-it",
        version: "0.1.0",
        currency: "EUR",
        rounding: "half_up",
      },
      totals: { netMinor, vatMinor, grossMinor, payableMinor },
    });
    expect(await readQuoteDocument(business, companyId, luca, id)).toBeNull();
  }
  const history = await readRecordHistory(business, companyId, giulia, "quote", before, null);
  const added = history?.rows.find((row) => row.action === "core.quote_line.added");
  await undoHistory(business, companyId, giulia, "quote", before, added?.id ?? "");
  expect((await documentOf(before))?.totals?.payableMinor).toBe(0n);
});

it("recomputes net and VAT after a final discount and handles full and zero discounts", async () => {
  await changeQuoteRule(business, companyId, owner, "after_tax");
  try {
    for (const [discount, netMinor, vatMinor, payableMinor] of [
      [1000, 26557n, 5843n, 32400n],
      [10000, 0n, 0n, 0n],
      [0, 29508n, 6492n, 36000n],
    ] as const) {
      const id = await draftMoney(discount);
      expect((await documentOf(id))?.totals?.payableMinor).toBe(0n);
      await chair(id, priceId, 3, 0);
      expect((await documentOf(id))?.totals).toMatchObject({
        netMinor,
        vatMinor,
        payableMinor,
        grossMinor: 36000n,
      });
    }
  } finally {
    await changeQuoteRule(business, companyId, owner, "before_tax");
  }
});

it("allocates discount cents by largest remainder with stable rate ties across line orders", async () => {
  const variant = (await listPrices(business, companyId, owner)).find(
    (p) => p.id === priceId,
  )?.variantId;
  if (!variant) throw new Error("Missing chair");
  const list = await createPriceList(business, companyId, owner, "Piccoli importi", "EUR", true);
  await setPrice(business, companyId, owner, list, variant, 1n);
  const item = (await listPrices(business, companyId, owner)).find(
    (p) => p.priceListId === list,
  )?.id;
  if (!item) throw new Error("Missing price");
  await changeQuoteRule(business, companyId, owner, "after_tax");
  try {
    const mixed = await draftMoney(1000);
    await chair(mixed, priceId, 2, 0, "reduced");
    await chair(mixed, priceId, 1, 0);
    expect((await documentOf(mixed))?.totals).toEqual({
      netMinor: 28488n,
      vatMinor: 3912n,
      grossMinor: 36000n,
      payableMinor: 32400n,
      discountedRates: [
        { rateBps: 1000, netMinor: 19636n, vatMinor: 1964n, grossMinor: 21600n },
        { rateBps: 2200, netMinor: 8852n, vatMinor: 1948n, grossMinor: 10800n },
      ],
    });
    // At 10 cents gross the 1 cent discount is tied. At 11 cents the
    // larger share belongs to the higher rate. At 15 cents, 13.5 rounds to 14.
    for (const [standard, reducedGross, standardGross, netMinor, vatMinor] of [
      [5, 4n, 5n, 8n, 1n],
      [6, 5n, 5n, 9n, 1n],
      [10, 5n, 9n, 12n, 2n],
    ] as const) {
      const inputs = [
        [2, "reduced"],
        [standard, "standard"],
        [3, "reduced"],
      ] as const;
      for (const rows of [inputs, [inputs[1], inputs[2], inputs[0]]]) {
        const id = await draftMoney(1000);
        for (const [qty, category] of rows) await chair(id, item, qty, 0, category);
        const totals = (await documentOf(id))?.totals;
        expect(totals).toMatchObject({
          netMinor,
          vatMinor,
          payableMinor: netMinor + vatMinor,
          discountedRates: [
            { rateBps: 1000, grossMinor: reducedGross },
            { rateBps: 2200, grossMinor: standardGross },
          ],
        });
        for (const group of totals?.discountedRates ?? []) {
          expect(group.netMinor + group.vatMinor).toBe(group.grossMinor);
        }
      }
    }
  } finally {
    await changeQuoteRule(business, companyId, owner, "before_tax");
  }
});

it("keeps the document and line discounts, category and frozen unit in audit receipts after removal", async () => {
  const id = await draftMoney(375);
  const line = await chair(id, priceId, 1, 1250, "reduced");
  await removeQuoteLine(business, companyId, giulia, id, line);
  const admin = await database.connect("admin");
  try {
    const receipts = await admin.query(
      `select f.action_id, c.body->'previous' as receipt
      from weft.audit_facts f join weft.audit_content c on c.fact_id=f.id
      where f.target_id=$1 and f.outcome='succeeded' order by f.action_id`,
      [id],
    );
    const lineReceipt = [line, KIND, priceId, CHAIR, "1", "reduced", "1250", "12000"];
    expect(receipts.rows).toEqual([
      { action_id: "core.quote.created", receipt: ["Sedie", anna, "", "375"] },
      { action_id: "core.quote_line.added", receipt: lineReceipt },
      { action_id: "core.quote_line.removed", receipt: lineReceipt },
    ]);
    const facts = await admin.query(
      "select category, discount_bps, unit_minor from weft.quote_line_facts where line_id=$1",
      [line],
    );
    expect(facts.rows).toEqual(
      Array(2).fill({ category: "reduced", discount_bps: 1250, unit_minor: "12000" }),
    );
  } finally {
    await admin.end();
  }
});

it("switches the saved rate at company midnight while the UTC day stays the same", async () => {
  const admin = await database.connect("admin");
  try {
    // Freeze only this fixture's database clock for quote creation. The
    // action accepts no caller-supplied timestamp. Use a non-default zone.
    await admin.query("update weft.companies set time_zone='Asia/Tokyo' where id=$1", [companyId]);
    await admin.query(
      "alter table weft.quotes alter column created_at set default timestamptz '2013-09-30 14:59:59+00'",
    );
    const before = await draftMoney();
    await admin.query(
      "alter table weft.quotes alter column created_at set default timestamptz '2013-09-30 15:00:00+00'",
    );
    const after = await draftMoney();
    await chair(before);
    await chair(after);
    expect((await documentOf(before))?.lines[0]?.money?.rateBps).toBe(2100);
    expect((await documentOf(after))?.lines[0]?.money?.rateBps).toBe(2200);
  } finally {
    await admin.query("update weft.companies set time_zone=default where id=$1", [companyId]);
    await admin.query(
      "alter table weft.quotes alter column created_at set default pg_catalog.statement_timestamp()",
    );
    await admin.end();
  }
});

it("rounds extended lines half up and sums mixed rates and list modes", async () => {
  const variant = (await listPrices(business, companyId, owner)).find(
    (p) => p.id === priceId,
  )?.variantId;
  if (!variant) throw new Error("Missing chair");
  const list = await createPriceList(business, companyId, owner, "Netto", "EUR", false);
  await setPrice(business, companyId, owner, list, variant, 5n);
  const item = (await listPrices(business, companyId, owner)).find(
    (p) => p.priceListId === list,
  )?.id;
  if (!item) throw new Error("Missing net price");
  const id = await draftMoney();
  const sequential = await draftMoney(1000);
  await chair(sequential, item, 1, 1000, "reduced");
  expect((await documentOf(sequential))?.totals?.payableMinor).toBe(6n);
  await chair(id, item, 1, 1000, "reduced");
  await chair(id);
  await chair(id, item, 3, 10000);
  const doc = await documentOf(id);
  expect(doc?.lines[0]?.money).toMatchObject({
    unitMinor: "5",
    vatIncluded: false,
    discountBps: 1000,
    rateBps: 1000,
    netMinor: "5",
    vatMinor: "1",
    grossMinor: "6",
  });
  expect(doc?.lines[2]?.money?.grossMinor).toBe("0");
  expect(doc?.totals).toEqual({
    netMinor: 17710n,
    vatMinor: 3896n,
    grossMinor: 21606n,
    payableMinor: 21606n,
  });
  await expect(chair(id, item, 1, 10001)).rejects.toBeInstanceOf(QuoteInputError);
  await expect(chair(id, item, 1, 0, "absent")).rejects.toBeInstanceOf(QuoteInputError);
  await expect(chair(id, item, 1, -1)).rejects.toBeInstanceOf(QuoteInputError);
  await expect(
    addQuoteLine(business, companyId, giulia, id, {
      kind: UNKNOWN,
      body: NOTE,
      priceId: null,
      quantity: 1,
      discountBps: 1,
    }),
  ).rejects.toBeInstanceOf(QuoteInputError);
  expect(await documentOf(id)).toEqual(doc);
});

it("keeps the first 120 euro line and takes 130 for the next with the original pack", async () => {
  const id = await draftMoney();
  await chair(id, priceId, 1, 0);
  const first = await documentOf(id);
  const price = (await listPrices(business, companyId, owner)).find((p) => p.id === priceId);
  if (!price) throw new Error("Missing price");
  const admin = await database.connect("admin");
  await setPrice(business, companyId, owner, price.priceListId, price.variantId, 13000n, price);
  try {
    await admin.query("begin");
    await admin.query("update weft.price_lists set vat_included=false where id=$1", [
      price.priceListId,
    ]);
    await admin.query(
      `update weft.plugins set manifest=jsonb_set(manifest,'{version}','"0.9.9"') where plugin_id='com.weft.tax-it'`,
    );
    await admin.query(
      `update weft.tax_regime_documents set document=jsonb_set(document,'{rates,1,rate_bps}','1500') where regime_id='it'`,
    );
    await admin.query("commit");
    expect(await documentOf(id)).toEqual(first);
    await chair(id, priceId, 1, 0);
    const doc = await documentOf(id);
    expect(doc?.lines.map((l) => l.money)).toMatchObject([
      { unitMinor: "12000", rateBps: 2200, vatIncluded: true, grossMinor: "12000" },
      { unitMinor: "13000", rateBps: 2200, vatIncluded: false, grossMinor: "15860" },
    ]);
    expect(doc?.totals?.payableMinor).toBe(27860n);
    const later = await draftMoney();
    await chair(later, priceId, 1, 0);
    expect((await documentOf(later))?.lines[0]?.money?.rateBps).toBe(1500);
  } finally {
    await admin.query("update weft.price_lists set vat_included=true where id=$1", [
      price.priceListId,
    ]);
    await admin.query(
      `update weft.plugins set manifest=jsonb_set(manifest,'{version}','"0.1.0"') where plugin_id='com.weft.tax-it'`,
    );
    await admin.query(
      `update weft.tax_regime_documents set document=jsonb_set(document,'{rates,1,rate_bps}','2200') where regime_id='it'`,
    );
    await admin.end();
    await setPrice(business, companyId, owner, price.priceListId, price.variantId, 12000n, {
      ...price,
      amountMinor: 13000n,
    });
  }
});

it("reads frozen totals but refuses creation when the pack is disabled, unverified or missing", async () => {
  const id = await draftMoney();
  await chair(id);
  const first = await documentOf(id);
  const refused = async () => {
    expect(await documentOf(id)).toEqual(first);
    await expect(draftMoney()).rejects.toBeInstanceOf(QuoteTaxError);
  };
  await installOfficialPlugin(business, companyId, owner, "com.weft.tax-sm");
  await changePlugin(business, companyId, owner, "disable", "com.weft.tax-it");
  await refused();
  await changePlugin(business, companyId, owner, "enable", "com.weft.tax-it");
  await selectRegime(business, companyId, owner, "sm");
  await refused();
  await changePlugin(business, companyId, owner, "uninstall", "com.weft.tax-sm");
  await refused();
  await selectRegime(business, companyId, owner, "it");
});

it("refuses a quote write when sales quotes are not enabled", async () => {
  const snapshot = await documentOf(quoteId);
  const disabled = await venditeUserDisable(business, companyId, owner);
  expect(disabled.answer === "disabled" || disabled.answer === "unchanged").toBe(true);
  expect((await documentOf(quoteId))?.totals).toEqual(snapshot?.totals);
  await expect(changeQuoteRule(business, companyId, owner, "none")).rejects.toBeInstanceOf(
    QuoteSalesOffError,
  );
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
  expect(await quoteWritesOpen(business, companyId, giulia)).toBe(false);
  await expect(createQuote(business, companyId, giulia, anna, "Spento")).rejects.toBeInstanceOf(
    QuoteSalesOffError,
  );
  await expect(
    addQuoteLine(business, companyId, giulia, quoteId, {
      kind: UNKNOWN,
      priceId: null,
      body: NOTE,
      quantity: 1,
    }),
  ).rejects.toBeInstanceOf(QuoteSalesOffError);
  await expect(
    removeQuoteLine(business, companyId, giulia, quoteId, firstChair),
  ).rejects.toBeInstanceOf(QuoteSalesOffError);
  const readable = await listQuotes(business, companyId, giulia, anna);
  expect(readable.some((quote) => quote.id === quoteId)).toBe(true);
  expect(await listQuoteLines(business, companyId, giulia, quoteId)).not.toBeNull();
});

it("blocks contact merge and undo that would move sales records while Sales is off", async () => {
  expect(await changePlugin(business, companyId, owner, "enable", VENDITE_ID)).toEqual({
    answer: "enabled",
  });
  const sara = await createContact(business, companyId, owner, {
    kind: "person",
    name: "Sara Gallo",
    siteId: milano,
  });
  const survivor = await createContact(business, companyId, owner, {
    kind: "person",
    name: "Sara Gallo Rossi",
    siteId: milano,
  });
  const moved = await createQuote(business, companyId, owner, sara, "Panca");
  const disabled = await venditeUserDisable(business, companyId, owner);
  expect(disabled.answer).toBe("disabled");
  expect(await quoteWritesOpen(business, companyId, owner)).toBe(false);
  await expect(mergeContacts(business, companyId, owner, survivor, sara)).rejects.toThrow();
  await changePlugin(business, companyId, owner, "enable", VENDITE_ID);
  await mergeContacts(business, companyId, owner, survivor, sara);
  await venditeUserDisable(business, companyId, owner);
  await expect(unmergeContacts(business, companyId, owner, survivor, sara)).rejects.toThrow();
  expect((await listQuotes(business, companyId, owner, survivor))[0]?.id).toBe(moved);
  await changePlugin(business, companyId, owner, "enable", VENDITE_ID);
  await unmergeContacts(business, companyId, owner, survivor, sara);
  await venditeUserDisable(business, companyId, owner);
  expect((await listQuotes(business, companyId, owner, sara)).map((quote) => quote.id)).toEqual([
    moved,
  ]);
  expect(await listQuotes(business, companyId, owner, survivor)).toEqual([]);
  await expect(createQuote(business, companyId, owner, sara, "Panca due")).rejects.toBeInstanceOf(
    QuoteSalesOffError,
  );
});
