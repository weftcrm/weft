// SPDX-License-Identifier: AGPL-3.0-only
// Numbering and revisions (S37). Quote and order series, gap-free allocation
// under concurrency and rollback, year rollover in the company time zone,
// validation at save, isolation between companies and sites, cancellation
// and revisions, and Sales off.
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, type MockInstance, vi } from "vitest";
import {
  addQuoteLine,
  BUSINESS_ROLE,
  cancelQuote,
  changeNumbering,
  changePlugin,
  changeQuoteRule,
  createContact,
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
  listQuotes,
  NumberingDeniedError,
  NumberingInputError,
  type PersonActor,
  performAction,
  QuoteDeniedError,
  QuoteInputError,
  QuoteSalesOffError,
  QuoteTaxError,
  RUNTIME_ROLE,
  readNumbering,
  readQuoteDocument,
  readRecordHistory,
  readRoles,
  reviseQuote,
  selectRegime,
  setPersonRoles,
  setPersonSites,
  setPrice,
  VENDITE_ID,
  venditeUserDisable,
  withCompany,
} from "../../src/index.ts";
import * as gate from "../../src/plugin-runner/gate.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";

const passwordHash = async () => "hash-of-a-fixture-password";
const CHAIR = "Sedia in faggio";
const KIND = "vendite.product";
const DEFAULT = "{prefix}-{year}/{seq:4}";

interface Company {
  id: string;
  owner: PersonActor;
  milano: string;
  anna: string;
  priceId: string;
}

let database: TestDatabase;
let runtime: pg.Pool;
let business: pg.Pool;
let admin: pg.Pool;
let first: Company;
let second: Company;
let giulia: PersonActor;
let luca: PersonActor;
let paolo: PersonActor;
let barrier: MockInstance<typeof gate.targetBarrierStatus>;

async function actor(id: string): Promise<PersonActor> {
  return { kind: "user", id, session: await openFullSession(database, id) };
}

async function member(
  company: Company,
  name: string,
  key: string,
  siteId: string,
): Promise<PersonActor> {
  const role = (await readRoles(business, company.id, company.owner)).find(
    (item) => item.readyKey === key,
  );
  if (role === undefined) throw new Error(`${key} is missing`);
  const id = await createPerson(
    business,
    company.id,
    company.owner,
    { name, email: `${name.toLowerCase()}@example.test` },
    passwordHash,
  );
  await setPersonRoles(business, company.id, company.owner, id, [role.id]);
  await setPersonSites(business, company.id, company.owner, id, [siteId]);
  return actor(id);
}

async function company(name: string, ownerEmail: string): Promise<Company> {
  const id = randomUUID();
  await withCompany(runtime, id, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, $2)", [id, name]),
  );
  const code = await issueInstallCode(runtime, id);
  const owner = await actor(
    await createOwner(runtime, id, { code, name: "Marco", email: ownerEmail }, passwordHash),
  );
  const milano = await createSite(business, id, owner, "Milano");
  const anna = await createContact(business, id, owner, {
    kind: "person",
    name: "Anna Bianchi",
    siteId: milano,
  });
  await installOfficialPlugin(business, id, owner, "com.weft.tax-it");
  await installOfficialPlugin(business, id, owner, VENDITE_ID);
  await selectRegime(business, id, owner, "it");
  const product = await createProduct(business, id, owner, CHAIR);
  const variant = await createVariant(business, id, owner, product, "Naturale");
  const list = await createPriceList(business, id, owner, "Listino", "EUR", true);
  await setPrice(business, id, owner, list, variant, 12_000n);
  const price = (await listPrices(business, id, owner)).find((row) => row.variantId === variant);
  if (price === undefined) throw new Error("the chair has no price");
  return { id, owner, milano, anna, priceId: price.id };
}

/** The number of a quote as its reader sees it. */
async function numberOf(company: Company, who: PersonActor, quote: string): Promise<string> {
  const found = (await listQuotes(business, company.id, who, null)).find((q) => q.id === quote);
  if (!found?.number) throw new Error("the quote has no number");
  return found.number;
}

/** The current year in the company time zone, as the database sees it now. */
async function localYear(companyId: string): Promise<number> {
  const result = await admin.query<{ year: number }>(
    "select date_part('year', statement_timestamp() at time zone c.time_zone)::integer as year from weft.companies c where c.id = $1",
    [companyId],
  );
  return result.rows[0]?.year ?? 0;
}

/** Allocates as the database does inside a creating transaction. */
async function allocate(
  client: pg.PoolClient,
  companyId: string,
  kind: "quote" | "order",
  instant: string,
): Promise<{ number: string; year: number; seq: number }> {
  await client.query("select set_config('weft.company_id', $1, true)", [companyId]);
  const result = await client.query<{ number: string; year: number; seq: number }>(
    "select * from weft.document_number_next($1, $2)",
    [kind, instant],
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error("no number");
  return row;
}

async function allocated(
  companyId: string,
  kind: "quote" | "order",
  instant: string,
): Promise<string> {
  const client = await admin.connect();
  try {
    await client.query("begin");
    const row = await allocate(client, companyId, kind, instant);
    await client.query("commit");
    return row.number;
  } finally {
    client.release();
  }
}

async function bareCompany(name: string, timeZone = "Europe/Rome"): Promise<string> {
  const id = randomUUID();
  await withCompany(runtime, id, (client) =>
    client.query("insert into weft.companies (id, name, time_zone) values ($1, $2, $3)", [
      id,
      name,
      timeZone,
    ]),
  );
  return id;
}

async function chair(company: Company, who: PersonActor, quote: string): Promise<string> {
  return addQuoteLine(business, company.id, who, quote, {
    kind: KIND,
    priceId: company.priceId,
    category: "standard",
    body: CHAIR,
    quantity: 1,
  });
}

function nextOf(number: string, by = 1): string {
  const [head, seq] = number.split("/");
  return `${head}/${String(Number(seq) + by).padStart(4, "0")}`;
}

beforeAll(async () => {
  database = await createTestDatabase();
  runtime = new pg.Pool({ connectionString: database.urlFor(RUNTIME_ROLE) });
  business = new pg.Pool({ connectionString: database.urlFor(BUSINESS_ROLE), max: 30 });
  admin = new pg.Pool({ connectionString: database.adminUrl, max: 20 });
  // This file needs more than one company in one database.
  await admin.query("drop index weft.companies_one_company");
  barrier = vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  first = await company("Bottega Esempio", "marco@example.test");
  second = await company("Seconda Bottega", "marco@seconda.example.test");
  const torino = await createSite(business, first.id, first.owner, "Torino");
  giulia = await member(first, "Giulia", "sales", first.milano);
  paolo = await member(first, "Paolo", "site_manager", first.milano);
  luca = await member(first, "Luca", "sales", torino);
  // Giulia's own contact, so her sales role may quote for it.
  first.anna = await createContact(business, first.id, giulia, {
    kind: "person",
    name: "Anna Bianchi",
    siteId: first.milano,
  });
}, 120_000);

afterAll(async () => {
  barrier?.mockRestore();
  await admin?.end();
  await business?.end();
  await runtime?.end();
  await database?.drop();
});

describe("series and format", () => {
  it("starts the default quote and order series at PRV-2027/0001 and ORD-2027/0001 on separate counters", async () => {
    const id = await bareCompany("Terza Bottega");
    expect(await allocated(id, "quote", "2027-03-01T10:00:00Z")).toBe("PRV-2027/0001");
    expect(await allocated(id, "quote", "2027-03-01T10:00:01Z")).toBe("PRV-2027/0002");
    expect(await allocated(id, "order", "2027-03-01T10:00:02Z")).toBe("ORD-2027/0001");
    expect(await allocated(id, "quote", "2027-03-01T10:00:03Z")).toBe("PRV-2027/0003");
    expect(await allocated(id, "order", "2027-03-01T10:00:04Z")).toBe("ORD-2027/0002");
    const counters = await admin.query(
      "select kind, year, last_seq from weft.document_counters where company_id = $1 order by kind",
      [id],
    );
    expect(counters.rows).toEqual([
      { kind: "order", year: 2027, last_seq: 2 },
      { kind: "quote", year: 2027, last_seq: 3 },
    ]);
  });

  it("rolls the year over in the company time zone and restarts the sequence at 1", async () => {
    const rome = await bareCompany("Bottega Romana");
    // 22:59 UTC on 31 December is 23:59 in Rome; 23:00 UTC is midnight there.
    expect(await allocated(rome, "quote", "2027-12-31T22:00:00Z")).toBe("PRV-2027/0001");
    expect(await allocated(rome, "quote", "2027-12-31T22:59:59Z")).toBe("PRV-2027/0002");
    expect(await allocated(rome, "quote", "2027-12-31T23:00:00Z")).toBe("PRV-2028/0001");
    expect(await allocated(rome, "order", "2027-12-31T23:30:00Z")).toBe("ORD-2028/0001");
    // A UTC company is still in 2027 at the same instant.
    const utc = await bareCompany("Bottega UTC", "UTC");
    expect(await allocated(utc, "quote", "2027-12-31T23:30:00Z")).toBe("PRV-2027/0001");
    expect(await allocated(utc, "quote", "2028-01-01T00:00:00Z")).toBe("PRV-2028/0001");
  });

  it("prints a number longer than N digits in full", async () => {
    const render = async (template: string, prefix: string, seq: number) =>
      (
        await admin.query<{ n: string }>(
          "select weft.document_number_render($1, $2, 2027, $3) as n",
          [template, prefix, seq],
        )
      ).rows[0]?.n;
    expect(await render(DEFAULT, "PRV", 12345)).toBe("PRV-2027/12345");
    expect(await render("{prefix}-{year}-{seq:4}", "P", 12)).toBe("P-2027-0012");
    expect(await render("{year}{prefix}{seq}", "Q", 7)).toBe("2027Q7");
    expect(await render("{prefix}/{seq:1}/{year}", "X", 10)).toBe("X/10/2027");
  });
});

describe("gap-free allocation", () => {
  it("numbers the first quote of the year and the next one consecutively", async () => {
    const year = await localYear(first.id);
    const one = await createQuote(business, first.id, giulia, first.anna, "Due sedie");
    const two = await createQuote(business, first.id, giulia, first.anna, "Tavolo");
    expect(await numberOf(first, giulia, one)).toBe(`PRV-${year}/0001`);
    expect(await numberOf(first, giulia, two)).toBe(`PRV-${year}/0002`);
  });

  it("gives consecutive numbers with no gap and no duplicate to concurrent sessions", async () => {
    const before = (await listQuotes(business, first.id, first.owner, null)).length;
    const people = [first.owner, giulia, paolo];
    const ids = await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        createQuote(
          business,
          first.id,
          people[index % people.length] ?? giulia,
          first.anna,
          `Concorrente ${index}`,
        ),
      ),
    );
    const seqs = (await listQuotes(business, first.id, first.owner, null))
      .filter((quote) => ids.includes(quote.id))
      .map((quote) => Number(quote.number?.split("/")[1]))
      .sort((a, b) => a - b);
    expect(seqs).toEqual(Array.from({ length: 12 }, (_, index) => before + index + 1));
  });

  it("holds the counter row until commit, so concurrent transactions with rollbacks leave no gap", async () => {
    const id = await bareCompany("Bottega Parallela");
    const clients = await Promise.all(Array.from({ length: 10 }, () => admin.connect()));
    try {
      const committed = await Promise.all(
        clients.map(async (client, index) => {
          await client.query("begin");
          const row = await allocate(client, id, "order", "2027-06-01T10:00:00Z");
          // Every third transaction fails after taking its number.
          if (index % 3 === 0) {
            await client.query("rollback");
            return null;
          }
          await client.query("commit");
          return row.seq;
        }),
      );
      const kept = committed.filter((seq) => seq !== null).sort((a, b) => a - b);
      expect(kept).toEqual(Array.from({ length: 6 }, (_, index) => index + 1));
    } finally {
      for (const client of clients) client.release();
    }
  });

  it("leaves no gap when the save fails after the number was taken", async () => {
    const last = await createQuote(business, first.id, first.owner, first.anna, "Prima");
    const lastNumber = await numberOf(first, first.owner, last);
    // With line discounts only, a document discount is refused after the
    // insert that took the number; the transaction rolls back.
    await changeQuoteRule(business, first.id, first.owner, "none");
    await expect(
      createQuote(business, first.id, first.owner, first.anna, "Sconto", null, 500),
    ).rejects.toBeInstanceOf(QuoteInputError);
    await changeQuoteRule(business, first.id, first.owner, "before_tax");
    // A disabled tax pack refuses the snapshot after the number trigger ran.
    await changePlugin(business, first.id, first.owner, "disable", "com.weft.tax-it");
    await expect(
      createQuote(business, first.id, first.owner, first.anna, "Senza pacchetto"),
    ).rejects.toBeInstanceOf(QuoteTaxError);
    await changePlugin(business, first.id, first.owner, "enable", "com.weft.tax-it");
    const next = await createQuote(business, first.id, first.owner, first.anna, "Dopo");
    expect(await numberOf(first, first.owner, next)).toBe(nextOf(lastNumber));
    // A transaction rolled back after allocation gives its number back.
    const client = await admin.connect();
    try {
      await client.query("begin");
      const taken = await allocate(client, first.id, "quote", new Date().toISOString());
      expect(taken.number).toBe(nextOf(lastNumber, 2));
      await client.query("rollback");
    } finally {
      client.release();
    }
    const after = await createQuote(business, first.id, first.owner, first.anna, "Ancora");
    expect(await numberOf(first, first.owner, after)).toBe(nextOf(lastNumber, 2));
  });
});

describe("settings", () => {
  it("reads the default series for the owner and refuses people without the Sales settings grant", async () => {
    expect(await readNumbering(business, second.id, second.owner)).toEqual({
      quote: { kind: "quote", prefix: "PRV", template: DEFAULT },
      order: { kind: "order", prefix: "ORD", template: DEFAULT },
    });
    expect(await readNumbering(business, first.id, giulia)).toBeNull();
    expect(await readNumbering(business, first.id, paolo)).toBeNull();
    await expect(
      changeNumbering(business, first.id, giulia, {
        quotePrefix: "Q",
        quoteTemplate: DEFAULT,
        orderPrefix: "O",
        orderTemplate: DEFAULT,
      }),
    ).rejects.toBeInstanceOf(NumberingDeniedError);
  });

  it("refuses invalid templates and prefixes at save, in core and in the database", async () => {
    const base = {
      quotePrefix: "PRV",
      quoteTemplate: DEFAULT,
      orderPrefix: "ORD",
      orderTemplate: DEFAULT,
    };
    const cases: [Partial<typeof base>, string][] = [
      [{ quoteTemplate: "{prefix}-{year}" }, "template_seq"],
      [{ orderTemplate: "{prefix}-{year}/{seq}{seq:3}" }, "template_seq"],
      [{ quoteTemplate: "{year}/{seq:4}" }, "template_prefix"],
      [{ orderTemplate: "{prefix}{prefix}-{year}/{seq}" }, "template_prefix"],
      [{ quoteTemplate: "{prefix}-{seq:4}" }, "template_year"],
      [{ quoteTemplate: "{prefix}-{year}/{seq:0}" }, "template_invalid"],
      [{ quoteTemplate: "{prefix}-{anno}/{year}/{seq}" }, "template_invalid"],
      [{ quoteTemplate: "{prefix}-{year}/{seq:10}" }, "template_invalid"],
      [{ quotePrefix: "" }, "prefix_empty"],
      [{ orderPrefix: "   " }, "prefix_empty"],
      [{ quotePrefix: "P{x}" }, "prefix_invalid"],
      [{ quotePrefix: "ORD" }, "prefix_same"],
      [{ orderPrefix: " prv " }, "prefix_same"],
      [{ quotePrefix: "ord", orderPrefix: "ORD " }, "prefix_same"],
    ];
    for (const [input, problem] of cases) {
      const error = await changeNumbering(business, second.id, second.owner, {
        ...base,
        ...input,
      }).catch((caught: unknown) => caught);
      expect(error, JSON.stringify(input)).toBeInstanceOf(NumberingInputError);
      expect((error as NumberingInputError).problem, JSON.stringify(input)).toBe(problem);
    }
    // The database refuses the same configurations when core is bypassed.
    for (const [input] of cases) {
      await expect(
        performAction(business, {
          companyId: second.id,
          actor: second.owner,
          via: "web",
          action: "core.catalog.numbering_changed@1",
          target: { kind: "catalog", id: second.id },
          input: { ...base, ...input },
        }),
        JSON.stringify(input),
      ).rejects.toThrow();
    }
    expect(await readNumbering(business, second.id, second.owner)).toEqual({
      quote: { kind: "quote", prefix: "PRV", template: DEFAULT },
      order: { kind: "order", prefix: "ORD", template: DEFAULT },
    });
  });

  it("applies a template change to new numbers only and audits it", async () => {
    const year = await localYear(second.id);
    const old = await createQuote(business, second.id, second.owner, second.anna, "Prima");
    expect(await numberOf(second, second.owner, old)).toBe(`PRV-${year}/0001`);
    const saved = await changeNumbering(business, second.id, second.owner, {
      quotePrefix: "  P ",
      quoteTemplate: "{prefix}-{year}-{seq:6}",
      orderPrefix: "O",
      orderTemplate: "{prefix}{year}.{seq}",
    });
    expect(saved.quote.prefix).toBe("P");
    expect(await numberOf(second, second.owner, old)).toBe(`PRV-${year}/0001`);
    const next = await createQuote(business, second.id, second.owner, second.anna, "Dopo");
    expect(await numberOf(second, second.owner, next)).toBe(`P-${year}-000002`);
    expect(await readNumbering(business, second.id, second.owner)).toEqual({
      quote: { kind: "quote", prefix: "P", template: "{prefix}-{year}-{seq:6}" },
      order: { kind: "order", prefix: "O", template: "{prefix}{year}.{seq}" },
    });
    const facts = await admin.query<{ previous: string[] }>(
      `select c.body->'previous' as previous from weft.audit_facts f
         join weft.audit_content c on c.fact_id = f.id
        where f.company_id = $1 and f.action_id = 'core.catalog.numbering_changed'
          and f.outcome = 'succeeded'`,
      [second.id],
    );
    expect(facts.rows.map((row) => row.previous)).toEqual([
      ["PRV", DEFAULT, "ORD", DEFAULT, "P", "{prefix}-{year}-{seq:6}", "O", "{prefix}{year}.{seq}"],
    ]);
    await changeNumbering(business, second.id, second.owner, {
      quotePrefix: "PRV",
      quoteTemplate: DEFAULT,
      orderPrefix: "ORD",
      orderTemplate: DEFAULT,
    });
  });
});

describe("isolation", () => {
  it("keeps each company on its own counters and settings", async () => {
    const counters = () =>
      admin.query(
        "select kind, year, last_seq from weft.document_counters where company_id = $1 order by kind, year",
        [first.id],
      );
    const before = await counters();
    const year = await localYear(second.id);
    const fresh = await createQuote(business, second.id, second.owner, second.anna, "Altro");
    expect(await numberOf(second, second.owner, fresh)).toBe(`PRV-${year}/0003`);
    expect((await listQuotes(business, first.id, first.owner, null)).some((q) => q.id === fresh)).toBe(
      false,
    );
    expect((await counters()).rows).toEqual(before.rows);
    // The business role reads series and counters only through the definer functions.
    await expect(
      withCompany(business, first.id, (client) =>
        client.query("select company_id from weft.document_counters"),
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(
      withCompany(business, first.id, (client) =>
        client.query("select company_id from weft.document_series"),
      ),
    ).rejects.toThrow(/permission denied/);
    expect((await readNumbering(business, first.id, first.owner))?.quote.prefix).toBe("PRV");
  });

  it("does not show or change a quote of another site", async () => {
    const quote = await createQuote(business, first.id, giulia, first.anna, "Milano");
    expect((await listQuotes(business, first.id, luca, null)).some((q) => q.id === quote)).toBe(
      false,
    );
    await expect(reviseQuote(business, first.id, luca, quote)).rejects.toBeInstanceOf(
      QuoteDeniedError,
    );
    await expect(cancelQuote(business, first.id, luca, quote)).rejects.toBeInstanceOf(
      QuoteDeniedError,
    );
    expect(
      (await listQuotes(business, first.id, giulia, null)).find((q) => q.id === quote)?.status,
    ).toBe("draft");
  });
});

describe("cancellation and revisions", () => {
  it("keeps the number of a cancelled quote and never gives it again", async () => {
    const quote = await createQuote(business, first.id, giulia, first.anna, "Annullato");
    const number = await numberOf(first, giulia, quote);
    await cancelQuote(business, first.id, giulia, quote);
    const cancelled = (await listQuotes(business, first.id, giulia, null)).find(
      (q) => q.id === quote,
    );
    expect(cancelled).toMatchObject({ number, status: "cancelled", canEdit: false });
    await expect(chair(first, giulia, quote)).rejects.toBeInstanceOf(QuoteInputError);
    await expect(cancelQuote(business, first.id, giulia, quote)).rejects.toBeInstanceOf(
      QuoteInputError,
    );
    await expect(reviseQuote(business, first.id, giulia, quote)).rejects.toBeInstanceOf(
      QuoteInputError,
    );
    const next = await createQuote(business, first.id, giulia, first.anna, "Dopo annullato");
    expect(await numberOf(first, giulia, next)).toBe(nextOf(number));
  });

  it("keeps the number in revision 2 and leaves revision 1 readable with its totals", async () => {
    const one = await createQuote(business, first.id, giulia, first.anna, "Due sedie");
    await chair(first, giulia, one);
    await chair(first, giulia, one);
    const number = await numberOf(first, giulia, one);
    const firstDoc = await readQuoteDocument(business, first.id, giulia, one);
    expect(firstDoc?.totals?.payableMinor).toBe(24_000n);
    const two = await reviseQuote(business, first.id, giulia, one);
    const quotes = await listQuotes(business, first.id, giulia, first.anna);
    expect(quotes.find((q) => q.id === one)).toMatchObject({
      number,
      revision: 1,
      revisionOf: null,
      status: "superseded",
      canEdit: false,
    });
    expect(quotes.find((q) => q.id === two)).toMatchObject({
      number,
      revision: 2,
      revisionOf: one,
      status: "draft",
      canEdit: true,
    });
    const secondDoc = await readQuoteDocument(business, first.id, giulia, two);
    expect(secondDoc?.totals).toEqual(firstDoc?.totals);
    expect(secondDoc?.lines.map((line) => line.money)).toEqual(
      firstDoc?.lines.map((line) => line.money),
    );
    // Revision 2 gains a chair; revision 1 keeps its lines and totals.
    await chair(first, giulia, two);
    expect((await readQuoteDocument(business, first.id, giulia, two))?.totals?.payableMinor).toBe(
      36_000n,
    );
    expect(await readQuoteDocument(business, first.id, giulia, one)).toEqual(firstDoc);
    await expect(chair(first, giulia, one)).rejects.toBeInstanceOf(QuoteInputError);
    await expect(reviseQuote(business, first.id, giulia, one)).rejects.toBeInstanceOf(
      QuoteInputError,
    );
    // Undo of a line added to revision 1 is no longer offered.
    const history = await readRecordHistory(business, first.id, giulia, "quote", one, null);
    expect(history?.rows.some((row) => row.canUndo)).toBe(false);
    const three = await reviseQuote(business, first.id, giulia, two);
    expect(await numberOf(first, giulia, three)).toBe(number);
    const revisions = (await listQuotes(business, first.id, giulia, first.anna))
      .filter((q) => q.number === number)
      .map((q) => [q.revision, q.status]);
    expect(revisions).toEqual([
      [1, "superseded"],
      [2, "superseded"],
      [3, "draft"],
    ]);
  });

  it("refuses a new revision without a ready tax pack and keeps the draft", async () => {
    const quote = await createQuote(business, first.id, giulia, first.anna, "Pacchetto");
    await chair(first, giulia, quote);
    await changePlugin(business, first.id, first.owner, "disable", "com.weft.tax-it");
    try {
      await expect(reviseQuote(business, first.id, giulia, quote)).rejects.toBeInstanceOf(
        QuoteTaxError,
      );
    } finally {
      await changePlugin(business, first.id, first.owner, "enable", "com.weft.tax-it");
    }
    const found = (await listQuotes(business, first.id, giulia, null)).filter(
      (q) => q.id === quote || q.revisionOf === quote,
    );
    expect(found.map((q) => [q.status, q.revision])).toEqual([["draft", 1]]);
  });
});

describe("Sales off", () => {
  it("keeps numbers readable and refuses every numbering and revision write", async () => {
    const quote = await createQuote(business, first.id, giulia, first.anna, "Spento");
    const number = await numberOf(first, giulia, quote);
    const writes = async () => {
      await expect(reviseQuote(business, first.id, giulia, quote)).rejects.toBeInstanceOf(
        QuoteSalesOffError,
      );
      await expect(cancelQuote(business, first.id, giulia, quote)).rejects.toBeInstanceOf(
        QuoteSalesOffError,
      );
      await expect(
        changeNumbering(business, first.id, first.owner, {
          quotePrefix: "Q",
          quoteTemplate: DEFAULT,
          orderPrefix: "O",
          orderTemplate: DEFAULT,
        }),
      ).rejects.toBeInstanceOf(QuoteSalesOffError);
      expect(await numberOf(first, giulia, quote)).toBe(number);
      expect((await readNumbering(business, first.id, first.owner))?.quote.prefix).toBe("PRV");
    };
    barrier.mockResolvedValue("barrier_report_stale");
    try {
      await writes();
    } finally {
      barrier.mockResolvedValue("barrier_ready");
    }
    expect((await venditeUserDisable(business, first.id, first.owner)).answer).toBe("disabled");
    try {
      await writes();
    } finally {
      expect(await changePlugin(business, first.id, first.owner, "enable", VENDITE_ID)).toEqual({
        answer: "enabled",
      });
    }
  });
});
