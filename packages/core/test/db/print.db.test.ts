// SPDX-License-Identifier: AGPL-3.0-only
// Print (S38). A quote revision prints as a PDF stored by the file store of
// S23 under its sha256: the bytes on disk, the hash, the same hash for the
// same revision printed again, the grants and the sites that read a print,
// Sales off (stored prints stay readable, new prints are refused), the
// sale terms and company details boxes of the Sales settings, and the
// sweeper of S23, which keeps the bytes a print names.
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, type MockInstance, vi } from "vitest";
import {
  addQuoteLine,
  BUSINESS_ROLE,
  cancelQuote,
  changePlugin,
  changePrintSettings,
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
  JOBS_ROLE,
  listPrices,
  listQuotePrints,
  listQuotes,
  openQuotePrintDownload,
  type PersonActor,
  PRINT_DETAILS_MAX,
  PRINT_TERMS_MAX,
  PrintSettingsDeniedError,
  PrintSettingsInputError,
  printQuote,
  QuoteDeniedError,
  QuoteInputError,
  QuoteSalesOffError,
  RUNTIME_ROLE,
  readPrintSettings,
  readRoles,
  reviseQuote,
  selectRegime,
  setPersonRoles,
  setPersonSites,
  setPrice,
  sweepStoredFiles,
  VENDITE_ID,
  venditeUserDisable,
  withCompany,
} from "../../src/index.ts";
import * as gate from "../../src/plugin-runner/gate.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";

const passwordHash = async () => "hash-of-a-fixture-password";
const CHAIR = "Sedia in faggio";
const TAX_IT = "com.weft.tax-it";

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
let jobs: pg.Pool;
let admin: pg.Pool;
let root: string;
let first: Company;
let second: Company;
let giulia: PersonActor;
let luca: PersonActor;
let piero: PersonActor;
let paolo: PersonActor;
/** A contact of Milano that Giulia added, so her sales role may quote for it. */
let hers: string;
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

/** A quote of two chairs for Anna, made by `who`. */
async function chairs(
  target: Company,
  who: PersonActor,
  title = "Due sedie",
  contact = target.anna,
): Promise<string> {
  const quote = await createQuote(business, target.id, who, contact, title);
  await addQuoteLine(business, target.id, who, quote, {
    kind: "vendite.product",
    priceId: target.priceId,
    category: "standard",
    body: CHAIR,
    quantity: 2,
  });
  return quote;
}

async function bytesOf(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const part of stream as unknown as AsyncIterable<Uint8Array>) {
    parts.push(Buffer.from(part));
  }
  return Buffer.concat(parts);
}

function objectPath(companyId: string, sha256: string): string {
  return path.join(root, companyId, sha256);
}

async function numberOf(target: Company, quote: string): Promise<string | null | undefined> {
  return (await listQuotes(business, target.id, target.owner, null)).find(
    (item) => item.id === quote,
  )?.number;
}

const closing: Promise<void>[] = [];

/** A pool whose late socket errors at the drop of the database are expected. */
function pool(connectionString: string, max: number): pg.Pool {
  const made = new pg.Pool({ connectionString, max });
  made.on("connect", (client) => {
    client.on("error", () => undefined);
    closing.push(new Promise<void>((resolve) => client.once("end", () => resolve())));
  });
  return made;
}

beforeAll(async () => {
  database = await createTestDatabase();
  runtime = pool(database.urlFor(RUNTIME_ROLE), 10);
  business = pool(database.urlFor(BUSINESS_ROLE), 20);
  jobs = pool(database.urlFor(JOBS_ROLE), 5);
  admin = pool(database.adminUrl, 10);
  root = await mkdtemp(path.join(tmpdir(), "weft-print-"));
  // This file needs more than one company in one database.
  await admin.query("drop index weft.companies_one_company");
  barrier = vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  first = await company("Bottega Esempio", "marco@example.test");
  second = await company("Seconda Bottega", "marco@seconda.example.test");
  const torino = await createSite(business, first.id, first.owner, "Torino");
  giulia = await member(first, "Giulia", "sales", first.milano);
  luca = await member(first, "Luca", "sales", torino);
  piero = await member(first, "Piero", "warehouse", first.milano);
  paolo = await member(first, "Paolo", "site_manager", first.milano);
  hers = await createContact(business, first.id, giulia, {
    kind: "person",
    name: "Anna Bianchi",
    siteId: first.milano,
  });
}, 120_000);

afterAll(async () => {
  barrier?.mockRestore();
  await admin?.end();
  await jobs?.end();
  await business?.end();
  await runtime?.end();
  await Promise.all(closing);
  await database?.drop();
  if (root) await rm(root, { recursive: true, force: true });
});

describe("storage and sha256", () => {
  it("stores the PDF of a quote in the file store under the sha256 of its bytes", async () => {
    const quote = await chairs(first, first.owner);
    const print = await printQuote(business, first.id, first.owner, quote, "it", root);
    const onDisk = await readFile(objectPath(first.id, print.sha256));
    expect(onDisk.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    expect(createHash("sha256").update(onDisk).digest("hex")).toBe(print.sha256);
    expect(onDisk.byteLength).toBe(print.byteSize);
    expect(print).toMatchObject({ language: "it", templateVersion: 1 });
    const row = await admin.query<{ sha256: Buffer; byte_size: string; published: boolean }>(
      `select sha256, byte_size, published_at is not null as published
         from weft.quote_prints where id = $1`,
      [print.id],
    );
    expect(row.rows[0]?.sha256.toString("hex")).toBe(print.sha256);
    expect(Number(row.rows[0]?.byte_size)).toBe(onDisk.byteLength);
    expect(row.rows[0]?.published).toBe(true);
    const download = await openQuotePrintDownload(
      business,
      first.id,
      first.owner,
      quote,
      print.id,
      root,
    );
    if (download === undefined) throw new Error("the print cannot be downloaded");
    const number = await numberOf(first, quote);
    expect(download.fileName).toBe(`${number?.replace("/", "-")}-r1.pdf`);
    expect(download.sha256).toBe(print.sha256);
    expect(await bytesOf(download.body)).toEqual(onDisk);
  });

  it("gives the same bytes, hash and print for the same revision printed twice", async () => {
    const quote = await chairs(first, first.owner, "Ripetuta");
    const one = await printQuote(business, first.id, first.owner, quote, "it", root);
    const two = await printQuote(business, first.id, first.owner, quote, "it", root);
    expect(two.id).toBe(one.id);
    expect(two.sha256).toBe(one.sha256);
    // Another person printing the same revision gets the same bytes too.
    const three = await printQuote(business, first.id, paolo, quote, "it", root);
    expect(three.sha256).toBe(one.sha256);
    const english = await printQuote(business, first.id, first.owner, quote, "en", root);
    expect(english.sha256).not.toBe(one.sha256);
    expect(
      (await listQuotePrints(business, first.id, first.owner, quote)).map((p) => p.id).sort(),
    ).toEqual([one.id, english.id].sort());
    const facts = await admin.query<{ previous: string[] }>(
      `select c.body->'previous' as previous from weft.audit_facts f
         join weft.audit_content c on c.fact_id = f.id
        where f.company_id = $1 and f.action_id = 'core.quote.printed'
          and f.target_id = $2 and f.outcome = 'succeeded'
        order by f.occurred_at, f.id`,
      [first.id, quote],
    );
    expect(facts.rows).toHaveLength(4);
    expect(facts.rows[0]?.previous).toEqual([
      one.id,
      one.sha256,
      await numberOf(first, quote),
      "1",
    ]);
  });

  it("prints a superseded revision with its own number and revision, and refuses a cancelled one", async () => {
    const quote = await chairs(first, first.owner, "Rivista");
    const before = await printQuote(business, first.id, first.owner, quote, "it", root);
    const next = await reviseQuote(business, first.id, first.owner, quote);
    const after = await printQuote(business, first.id, first.owner, next, "it", root);
    expect(after.sha256).not.toBe(before.sha256);
    const again = await printQuote(business, first.id, first.owner, quote, "it", root);
    expect(again.id).toBe(before.id);
    const download = await openQuotePrintDownload(
      business,
      first.id,
      first.owner,
      next,
      after.id,
      root,
    );
    expect(download?.fileName).toMatch(/-r2\.pdf$/);
    await cancelQuote(business, first.id, first.owner, next);
    await expect(
      printQuote(business, first.id, first.owner, next, "it", root),
    ).rejects.toBeInstanceOf(QuoteInputError);
    expect(await listQuotePrints(business, first.id, first.owner, next)).toHaveLength(1);
  });

  it("prints from the quote's own snapshot when the tax pack is disabled or no regime is selected", async () => {
    const quote = await chairs(second, second.owner, "Dalla fotografia");
    const before = await printQuote(business, second.id, second.owner, quote, "it", root);
    expect(await changePlugin(business, second.id, second.owner, "disable", TAX_IT)).toEqual({
      answer: "disabled",
    });
    try {
      await admin.query("delete from weft.tax_regime_selection where company_id = $1", [second.id]);
      const after = await printQuote(business, second.id, second.owner, quote, "en", root);
      const again = await printQuote(business, second.id, second.owner, quote, "it", root);
      expect(again.id).toBe(before.id);
      expect(again.sha256).toBe(before.sha256);
      expect(after.sha256).not.toBe(before.sha256);
    } finally {
      expect(await changePlugin(business, second.id, second.owner, "enable", TAX_IT)).toEqual({
        answer: "enabled",
      });
      await selectRegime(business, second.id, second.owner, "it");
    }
  });

  it("never changes or removes a published print", async () => {
    const quote = await chairs(first, first.owner, "Fissa");
    const print = await printQuote(business, first.id, first.owner, quote, "it", root);
    await expect(
      admin.query("update weft.quote_prints set language = 'en' where id = $1", [print.id]),
    ).rejects.toMatchObject({ code: "22023" });
    await expect(
      admin.query("delete from weft.quote_prints where id = $1", [print.id]),
    ).rejects.toMatchObject({ code: "22023" });
  });

  it("keeps the bytes a print names when the sweeper of S23 meets their hash", async () => {
    const quote = await chairs(first, first.owner, "Spazzata");
    const print = await printQuote(business, first.id, first.owner, quote, "it", root);
    await admin.query(
      "insert into weft.file_byte_drops (company_id, sha256) values ($1, decode($2, 'hex'))",
      [first.id, print.sha256],
    );
    await sweepStoredFiles(jobs, first.id, root);
    expect((await stat(objectPath(first.id, print.sha256))).size).toBe(print.byteSize);
    const left = await admin.query(
      "select 1 from weft.file_byte_drops where company_id = $1 and sha256 = decode($2, 'hex')",
      [first.id, print.sha256],
    );
    expect(left.rowCount).toBe(0);
  });
});

describe("grants and sites", () => {
  it("lets a salesperson print a quote of her site and refuses a site she does not cover", async () => {
    const quote = await chairs(first, giulia, "Di Giulia", hers);
    const print = await printQuote(business, first.id, giulia, quote, "it", root);
    expect((await listQuotePrints(business, first.id, giulia, quote)).map((p) => p.id)).toEqual([
      print.id,
    ]);
    // Luca sells in Torino; Anna is a contact of Milano.
    await expect(printQuote(business, first.id, luca, quote, "it", root)).rejects.toBeInstanceOf(
      QuoteDeniedError,
    );
    expect(await listQuotePrints(business, first.id, luca, quote)).toEqual([]);
    expect(
      await openQuotePrintDownload(business, first.id, luca, quote, print.id, root),
    ).toBeUndefined();
    // The warehouse reads no quote at all.
    await expect(printQuote(business, first.id, piero, quote, "it", root)).rejects.toBeInstanceOf(
      QuoteDeniedError,
    );
    expect(await listQuotePrints(business, first.id, piero, quote)).toEqual([]);
    expect(
      await openQuotePrintDownload(business, first.id, piero, quote, print.id, root),
    ).toBeUndefined();
  });

  it("keeps the prints of one company out of every other company", async () => {
    const quote = await chairs(first, first.owner, "Della prima");
    const print = await printQuote(business, first.id, first.owner, quote, "it", root);
    await expect(
      printQuote(business, second.id, second.owner, quote, "it", root),
    ).rejects.toBeInstanceOf(QuoteDeniedError);
    expect(await listQuotePrints(business, second.id, second.owner, quote)).toEqual([]);
    expect(
      await openQuotePrintDownload(business, second.id, second.owner, quote, print.id, root),
    ).toBeUndefined();
    // A print of one quote is not downloaded through another quote.
    const other = await chairs(first, first.owner, "Altra");
    expect(
      await openQuotePrintDownload(business, first.id, first.owner, other, print.id, root),
    ).toBeUndefined();
    // The business role reads prints only through the functions.
    const seen = await withCompany(business, second.id, (client) =>
      client.query("select count(*)::int as n from weft.quote_prints"),
    ).catch((error: unknown) => error);
    expect(seen).toMatchObject({ code: "42501" });
  });
});

describe("Sales settings boxes", () => {
  it("starts empty, with no default legal text", async () => {
    expect(await readPrintSettings(business, second.id, second.owner)).toEqual({
      terms: "",
      companyDetails: "",
    });
  });

  it("saves both boxes for the owner, audited with the texts before and after", async () => {
    const terms = "Validità dell'offerta: 30 giorni.\r\nPagamento: bonifico a 30 giorni.  ";
    const details = "Via Esempio 1, 20100 Milano\nP. IVA 00000000000";
    const saved = await changePrintSettings(business, second.id, second.owner, {
      terms,
      companyDetails: details,
    });
    expect(saved).toEqual({
      terms: "Validità dell'offerta: 30 giorni.\nPagamento: bonifico a 30 giorni.",
      companyDetails: details,
    });
    expect(await readPrintSettings(business, second.id, second.owner)).toEqual(saved);
    // The other company keeps its own empty boxes.
    expect(await readPrintSettings(business, first.id, first.owner)).toEqual({
      terms: "",
      companyDetails: "",
    });
    const facts = await admin.query<{ previous: string[] }>(
      `select c.body->'previous' as previous from weft.audit_facts f
         join weft.audit_content c on c.fact_id = f.id
        where f.company_id = $1 and f.action_id = 'core.catalog.print_settings_changed'
          and f.outcome = 'succeeded'`,
      [second.id],
    );
    expect(facts.rows.map((row) => row.previous)).toEqual([
      ["", "", saved.terms, saved.companyDetails],
    ]);
  });

  it("prints different bytes once the boxes change, and the same bytes again when they are restored", async () => {
    const quote = await chairs(second, second.owner, "Con condizioni");
    const now = await changePrintSettings(business, second.id, second.owner, {
      terms: "",
      companyDetails: "",
    });
    expect(now).toEqual({ terms: "", companyDetails: "" });
    const plain = await printQuote(business, second.id, second.owner, quote, "it", root);
    await changePrintSettings(business, second.id, second.owner, {
      terms: "Consegna in 4 settimane.",
      companyDetails: "",
    });
    const withTerms = await printQuote(business, second.id, second.owner, quote, "it", root);
    expect(withTerms.sha256).not.toBe(plain.sha256);
    await changePrintSettings(business, second.id, second.owner, {
      terms: "",
      companyDetails: "",
    });
    const back = await printQuote(business, second.id, second.owner, quote, "it", root);
    expect(back.id).toBe(plain.id);
  });

  it("refuses the boxes to a role without the Sales settings grant", async () => {
    expect(await readPrintSettings(business, first.id, giulia)).toBeNull();
    await expect(
      changePrintSettings(business, first.id, giulia, { terms: "x", companyDetails: "" }),
    ).rejects.toBeInstanceOf(PrintSettingsDeniedError);
    const facts = await admin.query(
      `select 1 from weft.audit_facts
        where company_id = $1 and action_id = 'core.catalog.print_settings_changed'`,
      [first.id],
    );
    expect(facts.rowCount).toBe(0);
  });

  it("refuses a box past its length or with a control character", async () => {
    const refuse = async (terms: string, companyDetails: string, problem: string) => {
      const error = await changePrintSettings(business, second.id, second.owner, {
        terms,
        companyDetails,
      }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(PrintSettingsInputError);
      expect(error).toMatchObject({ problem });
    };
    await refuse("a".repeat(PRINT_TERMS_MAX + 1), "", "terms");
    await refuse("", "a".repeat(PRINT_DETAILS_MAX + 1), "details");
    await refuse("bell\u0007", "", "terms");
    await refuse("", "esc\u001b", "details");
    // Characters are counted as the database counts them: an emoji is one.
    await expect(
      changePrintSettings(business, second.id, second.owner, {
        terms: "è".repeat(PRINT_TERMS_MAX),
        companyDetails: "😀".repeat(PRINT_DETAILS_MAX),
      }),
    ).resolves.toMatchObject({ terms: "è".repeat(PRINT_TERMS_MAX) });
    // The database refuses the same values whatever the caller.
    await expect(
      admin.query("update weft.sales_print_settings set terms = $2 where company_id = $1", [
        second.id,
        "a".repeat(PRINT_TERMS_MAX + 1),
      ]),
    ).rejects.toMatchObject({ code: "23514", constraint: "sales_print_settings_terms" });
    await changePrintSettings(business, second.id, second.owner, { terms: "", companyDetails: "" });
  });
});

describe("Sales off", () => {
  it("keeps stored prints readable and downloadable and refuses new prints and box changes", async () => {
    const quote = await chairs(first, first.owner, "Spento");
    const print = await printQuote(business, first.id, first.owner, quote, "it", root);
    const off = async () => {
      await expect(
        printQuote(business, first.id, first.owner, quote, "en", root),
      ).rejects.toBeInstanceOf(QuoteSalesOffError);
      await expect(
        changePrintSettings(business, first.id, first.owner, { terms: "x", companyDetails: "" }),
      ).rejects.toBeInstanceOf(QuoteSalesOffError);
      expect(
        (await listQuotePrints(business, first.id, first.owner, quote)).map((p) => p.id),
      ).toEqual([print.id]);
      const download = await openQuotePrintDownload(
        business,
        first.id,
        first.owner,
        quote,
        print.id,
        root,
      );
      if (download === undefined) throw new Error("the stored print is not downloadable");
      expect(
        createHash("sha256")
          .update(await bytesOf(download.body))
          .digest("hex"),
      ).toBe(print.sha256);
      expect(await readPrintSettings(business, first.id, first.owner)).toEqual({
        terms: "",
        companyDetails: "",
      });
    };
    barrier.mockResolvedValue("barrier_report_stale");
    try {
      await off();
    } finally {
      barrier.mockResolvedValue("barrier_ready");
    }
    expect((await venditeUserDisable(business, first.id, first.owner)).answer).toBe("disabled");
    try {
      await off();
    } finally {
      expect(await changePlugin(business, first.id, first.owner, "enable", VENDITE_ID)).toEqual({
        answer: "enabled",
      });
    }
    const english = await printQuote(business, first.id, first.owner, quote, "en", root);
    expect(english.sha256).not.toBe(print.sha256);
  });
});
