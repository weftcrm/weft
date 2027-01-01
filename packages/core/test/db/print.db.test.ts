// SPDX-License-Identifier: AGPL-3.0-only
// Print (S38). A quote revision prints as a PDF stored by the file store of
// S23 under its sha256: the bytes on disk, the hash, the same hash for the
// same revision printed again, the grants and the sites that read a print,
// Sales off (stored prints stay readable, new prints are refused), the
// sale terms and company details boxes of the Sales settings, and the
// sweeper of S23, which keeps the bytes a print names.
import { createHash, randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import PDFDocument from "pdfkit";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, type MockInstance, vi } from "vitest";
import { loadShippedMigrations, migrate } from "../../src/admin.ts";
import { asViewer } from "../../src/contacts.ts";
import * as files from "../../src/files.ts";
import {
  addQuoteLine,
  BUSINESS_ROLE,
  bindSalesProvider,
  cancelQuote,
  changePlugin,
  changePrintSettings,
  changeQuoteEditions,
  changeQuoteRule,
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
  decidePurposeItem,
  downloadPaymentCopy,
  FileStoreError,
  installOfficialPlugin,
  installPlugin,
  issueInstallCode,
  JOBS_ROLE,
  listPrices,
  listQuotePrints,
  listQuotes,
  loadPrintFonts,
  mergeContacts,
  openPurposeErasures,
  openQuotePrintDownload,
  openSignedSheet,
  type PersonActor,
  PRINT_DETAILS_MAX,
  PRINT_TERMS_MAX,
  PrintGlyphError,
  PrintSettingsDeniedError,
  PrintSettingsInputError,
  performAction,
  personRights,
  pluginSlot,
  postPayment,
  printQuote,
  QuoteDeniedError,
  QuoteInputError,
  QuotePrintChoiceError,
  QuoteReprintRequiredError,
  QuoteSalesOffError,
  QuoteTaxError,
  QuoteTextsMissingError,
  quotePrintGlyphs,
  quotePrintRow,
  quotePrintTexts,
  RUNTIME_ROLE,
  readContactDuplicates,
  readContactStatus,
  readContactStatuses,
  readOrder,
  readPayments,
  readPrintedText,
  readPrintSettings,
  readPrintSettingsForm,
  readQuoteDocument,
  readQuoteEditions,
  readRecordHistory,
  readRoles,
  reconcileVenditeMenu,
  resolveSalesProvider,
  reviseOrder,
  reviseQuote,
  salesOptions,
  selectRegime,
  setPersonRoles,
  setPersonSites,
  setPrice,
  signedPrintChoices,
  sweepStoredFiles,
  undoHistory,
  unmergeContacts,
  VENDITE_ID,
  venditeAccess,
  venditeMenu,
  venditeUserDisable,
  withCompany,
} from "../../src/index.ts";
import * as gate from "../../src/plugin-runner/gate.ts";
import {
  finishPaperReview,
  movePaperReview,
  paperCommand,
  resetPaperReview,
  startPaperReview,
} from "../../src/quote-acceptance.ts";
import { reviewPage, reviewPageCount } from "../../src/quote-review-pages.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";
import { acceptQuoteFixture, preparePaperFixture } from "../paper-fixture.ts";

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
  return {
    kind: "user",
    id,
    credential: { kind: "web" as const, session: await openFullSession(database, id) },
  };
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

async function* upload(content: Buffer, print?: string, confirmed = print) {
  if (print)
    yield Buffer.from(
      `--sheet\r\nContent-Disposition: form-data; name="print"\r\n\r\n${print}\r\n`,
    );
  yield Buffer.from(
    '--sheet\r\nContent-Disposition: form-data; name="file"; filename="signed.pdf"\r\nContent-Type: application/pdf\r\n\r\n',
  );
  yield content;
  if (print && confirmed)
    yield Buffer.from(
      `\r\n--sheet\r\nContent-Disposition: form-data; name="confirmPrint"\r\n\r\n${confirmed}`,
    );
  yield Buffer.from("\r\n--sheet--\r\n");
}

interface ReviewRevisions {
  cancellation: string;
  removal: unknown[];
}
let beforePrivacy: ReviewRevisions;
let afterPrivacy: ReviewRevisions;
let earlier: Company;
let earlierQuote: string;
let reprinted: string;
beforeAll(async () => {
  database = await createTestDatabase({ migrate: false });
  const migrator = await database.connect("weft_migrator");
  const migrations = await loadShippedMigrations();
  await migrate(migrator, migrations.slice(0, 188));
  runtime = pool(database.urlFor(RUNTIME_ROLE), 10);
  business = pool(database.urlFor(BUSINESS_ROLE), 20);
  jobs = pool(database.urlFor(JOBS_ROLE), 5);
  admin = pool(database.adminUrl, 10);
  root = await mkdtemp(path.join(tmpdir(), "weft-print-"));
  // This file needs more than one company in one database.
  await admin.query("drop index weft.companies_one_company");
  barrier = vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  // Run the new code on an unmigrated installation, then upgrade in place.
  const legacy = await company("Earlier shop", "owner@earlier.example.test");
  const viewer = [business, legacy.id, legacy.owner] as const;
  expect((await readPrintSettingsForm(...viewer))?.termsMax).toBe(4000);
  const old = { terms: "a".repeat(4000), companyDetails: "" };
  await changePrintSettings(...viewer, old);
  await expect(
    changePrintSettings(...viewer, { ...old, terms: old.terms + "!" }),
  ).rejects.toMatchObject({ problem: "terms" });
  const quote = await chairs(legacy, legacy.owner);
  const original = await printQuote(...viewer, quote, "en", root);
  expect(await signedPrintChoices(...viewer, quote)).toEqual([]);
  earlier = legacy;
  earlierQuote = await chairs(legacy, legacy.owner, "Already signed");
  await printQuote(...viewer, earlierQuote, "en", root);
  await acceptQuoteFixture(
    runtime,
    ...viewer,
    earlierQuote,
    upload(Buffer.from("%PDF-1.7\nearlier sheet")),
    "multipart/form-data; boundary=sheet",
    root,
  );
  // Compare real proposal revisions on both sides of 0194. Even an extra
  // null in the quote projection would invalidate an outstanding review.
  const revisions = (): Promise<ReviewRevisions> =>
    asViewer(
      admin,
      legacy.id,
      legacy.owner,
      async (client) =>
        (
          await client.query(
            `select weft.review_initial_plan('core.quote.cancelled',q.id,'{}',null)
                  #>> '{snapshot,revision}' as cancellation,
                weft.review_line_change('core.quote_line.removed',q.id,
                  jsonb_build_object('lineId',l.id),q.tax_snapshot)->'revision' as removal
           from weft.quotes q join weft.quote_lines l on l.quote_id=q.id where q.id=$1`,
            [quote],
          )
        ).rows[0],
    );
  await migrate(migrator, migrations, 193);
  beforePrivacy = await revisions();
  await migrate(migrator, migrations, 194);
  afterPrivacy = await revisions();
  await migrate(migrator, migrations, 200);
  const pending = randomUUID();
  await asViewer(...viewer, (client) =>
    client.query("select * from weft.quote_print_reserve($1,$2,sha256('sample'),42,'it',2)", [
      quote,
      pending,
    ]),
  );
  await migrate(migrator, migrations);
  expect(await readQuoteEditions(...viewer)).toBeNull();
  expect(await revisions()).toEqual(afterPrivacy);
  expect(
    (await admin.query("select edition,published_at from weft.quote_prints where id=$1", [pending]))
      .rows,
  ).toEqual([{ edition: null, published_at: null }]);
  await asViewer(...viewer, (client) =>
    client.query("select weft.quote_print_abandon($1)", [pending]),
  );
  expect(await readPrintSettingsForm(...viewer)).toEqual({
    settings: old,
    termsMax: 60_000,
    supportsPrivacy: true,
  });
  await expect(
    admin.query("update weft.quote_prints set terms='guessed', published_at=now() where id=$1", [
      original.id,
    ]),
  ).rejects.toMatchObject({ code: "22023" });
  const { printedAt: _, ...stored } = original;
  expect(await printQuote(...viewer, quote, "en", root)).toMatchObject(stored);
  reprinted = quote;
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
    expect(print).toMatchObject({ language: "it", templateVersion: 2 });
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
    // Characters are counted as the database counts them.
    await expect(
      changePrintSettings(business, second.id, second.owner, {
        terms: "è".repeat(PRINT_TERMS_MAX),
        companyDetails: "€".repeat(PRINT_DETAILS_MAX),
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

/** The facts of `core.quote.printed` for one quote, by outcome. */
async function printFacts(target: Company, quote: string): Promise<string[]> {
  const facts = await admin.query<{ outcome: string }>(
    `select outcome from weft.audit_facts
      where company_id = $1 and action_id = 'core.quote.printed' and target_id = $2
      order by occurred_at, id`,
    [target.id, quote],
  );
  return facts.rows.map((row) => row.outcome);
}

async function rowsOf(quote: string): Promise<{ id: string; published: boolean }[]> {
  const rows = await admin.query<{ id: string; published: boolean }>(
    "select id, published_at is not null as published from weft.quote_prints where quote_id = $1",
    [quote],
  );
  return rows.rows;
}

async function dropQueued(target: Company, sha256: string): Promise<boolean> {
  const rows = await admin.query(
    "select 1 from weft.file_byte_drops where company_id = $1 and sha256 = decode($2, 'hex')",
    [target.id, sha256],
  );
  return rows.rowCount === 1;
}

describe("a print that cannot be stored", () => {
  it("records no print and no fact when the bytes cannot be written, and prints on a retry", async () => {
    const quote = await chairs(first, first.owner, "Disco pieno");
    // A file where the store expects its folder: every write fails.
    const broken = path.join(await mkdtemp(path.join(tmpdir(), "weft-print-broken-")), "root");
    await writeFile(broken, "not a folder");
    const error = await printQuote(business, first.id, first.owner, quote, "it", broken).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(Error);
    expect(await rowsOf(quote)).toEqual([]);
    expect(await printFacts(first, quote)).toEqual([]);
    expect(await listQuotePrints(business, first.id, first.owner, quote)).toEqual([]);
    const print = await printQuote(business, first.id, first.owner, quote, "it", root);
    expect(await rowsOf(quote)).toEqual([{ id: print.id, published: true }]);
    expect(await printFacts(first, quote)).toEqual(["succeeded"]);
    expect((await stat(objectPath(first.id, print.sha256))).size).toBe(print.byteSize);
    // The released reservation queued its bytes; the print that followed keeps them.
    await sweepStoredFiles(jobs, first.id, root);
    expect((await stat(objectPath(first.id, print.sha256))).size).toBe(print.byteSize);
    expect(await dropQueued(first, print.sha256)).toBe(false);
  });

  it("removes a reservation left by a stopped print after an hour, and its bytes only when nothing else names them", async () => {
    const quote = await chairs(first, first.owner, "Interrotta");
    const other = await chairs(first, first.owner, "Che tiene");
    const reserve = async (target: string, sha256: string, hoursAgo: number, published = false) => {
      const id = randomUUID();
      await admin.query(
        `insert into weft.quote_prints (company_id, id, quote_id, sha256, byte_size, language,
           template_version, printed_by, printed_at, published_at)
         values ($1, $2, $3, decode($4, 'hex'), 4, 'it', 2, $5,
           now() - make_interval(hours => $6), case when $7 then now() end)`,
        [first.id, id, target, sha256, first.owner.id, hoursAgo, published],
      );
      return id;
    };
    const lone = randomUUID().replaceAll("-", "").repeat(2);
    const shared = randomUUID().replaceAll("-", "").repeat(2);
    const fresh = randomUUID().replaceAll("-", "").repeat(2);
    for (const sha of [lone, shared, fresh]) {
      await mkdir(path.join(root, first.id), { recursive: true });
      await writeFile(objectPath(first.id, sha), "%PDF");
    }
    const stale = await reserve(quote, lone, 2);
    const staleShared = await reserve(quote, shared, 2);
    await reserve(other, shared, 0, true);
    const recent = await reserve(quote, fresh, 0);
    await sweepStoredFiles(jobs, first.id, root);
    const left = (await rowsOf(quote)).map((row) => row.id);
    expect(left).not.toContain(stale);
    expect(left).not.toContain(staleShared);
    expect(left).toContain(recent);
    // The bytes nothing names are gone; those another print names stay.
    await expect(stat(objectPath(first.id, lone))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await stat(objectPath(first.id, shared))).size).toBe(4);
    expect((await stat(objectPath(first.id, fresh))).size).toBe(4);
    expect(await printFacts(first, quote)).toEqual([]);
  });
});

describe("a reprint of bytes that are no longer stored", () => {
  it("is refused when the stored object is missing or damaged, recording no new print", async () => {
    const quote = await chairs(first, first.owner, "Ripristino parziale");
    const print = await printQuote(business, first.id, first.owner, quote, "it", root);
    expect(await printFacts(first, quote)).toEqual(["succeeded"]);
    const object = objectPath(first.id, print.sha256);
    const bytes = await readFile(object);
    // A partial restore of the storage: the row is there, its bytes are not.
    await rm(object);
    const missing = await printQuote(business, first.id, first.owner, quote, "it", root).catch(
      (caught: unknown) => caught,
    );
    expect(missing).toBeInstanceOf(FileStoreError);
    // The same size with other bytes: damaged.
    await writeFile(object, Buffer.alloc(bytes.byteLength, 0x20));
    const damaged = await printQuote(business, first.id, first.owner, quote, "it", root).catch(
      (caught: unknown) => caught,
    );
    expect(damaged).toBeInstanceOf(FileStoreError);
    expect(await printFacts(first, quote)).toEqual(["succeeded"]);
    expect(await rowsOf(quote)).toEqual([{ id: print.id, published: true }]);
    // Once the bytes are back, the reprint is the same print again.
    await writeFile(object, bytes);
    const again = await printQuote(business, first.id, first.owner, quote, "it", root);
    expect(again.id).toBe(print.id);
    expect(await printFacts(first, quote)).toEqual(["succeeded", "succeeded"]);
  });
});

describe("a stored object that fails while it is checked", () => {
  it("abandons the reservation at once and records no print when reading it back throws", async () => {
    const quote = await chairs(first, first.owner, "Lettura interrotta");
    const failing = vi.spyOn(files, "openStoredObject").mockResolvedValueOnce(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.error(new Error("read failed"));
        },
      }),
    );
    try {
      const error = await printQuote(business, first.id, first.owner, quote, "it", root).catch(
        (caught: unknown) => caught,
      );
      expect(error).toMatchObject({ message: "read failed" });
    } finally {
      failing.mockRestore();
    }
    expect(await rowsOf(quote)).toEqual([]);
    expect(await printFacts(first, quote)).toEqual([]);
    const print = await printQuote(business, first.id, first.owner, quote, "it", root);
    expect(await rowsOf(quote)).toEqual([{ id: print.id, published: true }]);
  });
});

describe("an earlier print of the same bytes", () => {
  it("is returned and offered even past the 50 newest prints of its quote", async () => {
    const quote = await chairs(first, first.owner, "Cinquanta");
    const original = await printQuote(business, first.id, first.owner, quote, "it", root);
    for (let n = 0; n < 50; n += 1) {
      await admin.query(
        `insert into weft.quote_prints (company_id, id, quote_id, sha256, byte_size, language,
           template_version, printed_by, published_at)
         values ($1, $2, $3, decode($4, 'hex'), 4, 'it', 2, $5, clock_timestamp())`,
        [first.id, randomUUID(), quote, randomUUID().replaceAll("-", "").repeat(2), first.owner.id],
      );
    }
    const listed = await listQuotePrints(business, first.id, first.owner, quote);
    expect(listed).toHaveLength(50);
    expect(listed.map((print) => print.id)).not.toContain(original.id);
    const again = await printQuote(business, first.id, first.owner, quote, "it", root);
    expect(again).toMatchObject({ id: original.id, sha256: original.sha256 });
    expect(await quotePrintRow(business, first.id, first.owner, quote, original.id)).toMatchObject({
      id: original.id,
    });
    const after = await listQuotePrints(business, first.id, first.owner, quote);
    expect(after[0]).toEqual(again);
    // The row is read under the quote's grant, as the list is.
    expect(await quotePrintRow(business, first.id, piero, quote, original.id)).toBeUndefined();
    expect(await printFacts(first, quote)).toEqual(["succeeded", "succeeded"]);
  });
});

describe("the right print, a wrong one and the right one again", () => {
  it("makes the first print the latest again, without a second copy of it", async () => {
    const quote = await chairs(first, first.owner, "Ritorno");
    const viewer = [business, first.id, first.owner] as const;
    const before = await readPrintSettings(...viewer);
    const print = async (terms: string) => {
      await changePrintSettings(...viewer, { terms, companyDetails: "" });
      return printQuote(...viewer, quote, "it", root);
    };
    const saved = async (id: string) =>
      (
        await admin.query(
          "select to_jsonb(p) - 'reprinted_at' as row from weft.quote_prints p where id = $1",
          [id],
        )
      ).rows[0].row;
    try {
      const right = await print("Consegna in trenta giorni.");
      const kept = await saved(right.id);
      const wrong = await print("Consegna in tre giorni.");
      expect((await listQuotePrints(...viewer, quote))[0]?.id).toBe(wrong.id);
      const again = await print("Consegna in trenta giorni.");
      expect(again).toMatchObject({ id: right.id, sha256: right.sha256 });
      expect(again.printedAt.getTime()).toBeGreaterThan(wrong.printedAt.getTime());
      const listed = await listQuotePrints(...viewer, quote);
      expect(listed.map(({ id }) => id)).toEqual([right.id, wrong.id]);
      expect(listed[0]).toEqual(again);
      expect((await signedPrintChoices(...viewer, quote)).map(({ id }) => id)).toEqual([
        right.id,
        wrong.id,
      ]);
      // The saved row keeps its first publication and every other value.
      expect(await saved(right.id)).toEqual(kept);
      for (const change of [
        "reprinted_at = null",
        "reprinted_at = now(), published_at = now()",
        "reprinted_at = now(), terms = 'x'",
      ]) {
        await expect(
          admin.query(`update weft.quote_prints set ${change} where id = $1`, [right.id]),
        ).rejects.toMatchObject({ code: "22023" });
      }
    } finally {
      await changePrintSettings(...viewer, {
        terms: before?.terms ?? "",
        companyDetails: before?.companyDetails ?? "",
      });
    }
  });
});

describe("what a print shows", () => {
  it("prints the boxes of the Sales settings, readable in the stored PDF, and keeps the old text in the old print", async () => {
    const quote = await chairs(first, first.owner, "Leggibile");
    const fonts = await loadPrintFonts();
    const read = async (print: { id: string }) => {
      const download = await openQuotePrintDownload(
        business,
        first.id,
        first.owner,
        quote,
        print.id,
        root,
      );
      if (!download) throw new Error("the print cannot be downloaded");
      return readPrintedText(await bytesOf(download.body), fonts).runs.map((run) => run.text);
    };
    const before = await printQuote(business, first.id, first.owner, quote, "it", root);
    await changePrintSettings(business, first.id, first.owner, {
      terms: "Consegna in 4 settimane.",
      companyDetails: "Via Esempio 1, 20100 Milano",
    });
    try {
      const after = await printQuote(business, first.id, first.owner, quote, "it", root);
      const old = await read(before);
      const now = await read(after);
      expect(old).not.toContain("Consegna in 4 settimane.");
      expect(old).not.toContain("Via Esempio 1, 20100 Milano");
      expect(now).toContain("Consegna in 4 settimane.");
      expect(now).toContain("Via Esempio 1, 20100 Milano");
      for (const text of [old, now]) {
        expect(text).toContain("Bottega Esempio");
        expect(text).toContain("Anna Bianchi");
        expect(text).toContain(CHAIR);
      }
    } finally {
      await changePrintSettings(business, first.id, first.owner, { terms: "", companyDetails: "" });
    }
  });

  it("keeps printing the quote's own prices after the catalog price changes", async () => {
    const quote = await chairs(second, second.owner, "Prezzo fermo");
    const before = await printQuote(business, second.id, second.owner, quote, "it", root);
    const price = (await listPrices(business, second.id, second.owner)).find(
      (row) => row.id === second.priceId,
    );
    if (!price) throw new Error("the chair has no price");
    await setPrice(
      business,
      second.id,
      second.owner,
      price.priceListId,
      price.variantId,
      99_900n,
      price,
    );
    try {
      const again = await printQuote(business, second.id, second.owner, quote, "it", root);
      expect(again).toMatchObject({ id: before.id, sha256: before.sha256 });
    } finally {
      await setPrice(
        business,
        second.id,
        second.owner,
        price.priceListId,
        price.variantId,
        12_000n,
        { ...price, amountMinor: 99_900n },
      );
    }
  });

  it("prints a new PDF with a new template version", async () => {
    const quote = await chairs(first, first.owner, "Nuovo modello");
    const before = await printQuote(business, first.id, first.owner, quote, "it", root);
    // A release as the server sees it: the plugins and, beside them, the fonts.
    const release = await mkdtemp(path.join(tmpdir(), "weft-print-release-"));
    const plugins = path.join(release, "plugins");
    await cp(fileURLToPath(new URL("../../../../plugins", import.meta.url)), plugins, {
      recursive: true,
    });
    await cp(
      fileURLToPath(new URL("../../print-fonts", import.meta.url)),
      path.join(release, "packages", "core", "print-fonts"),
      { recursive: true },
    );
    const file = path.join(plugins, "vendite", "content", "print", "quote.json");
    const template = JSON.parse(await readFile(file, "utf8")) as { version: number };
    await writeFile(file, JSON.stringify({ ...template, version: template.version + 1 }));
    const kept = process.env.WEFT_OFFICIAL_PLUGIN_ROOT;
    process.env.WEFT_OFFICIAL_PLUGIN_ROOT = plugins;
    try {
      const after = await printQuote(business, first.id, first.owner, quote, "it", root);
      expect(after.templateVersion).toBe(template.version + 1);
      expect(after.sha256).not.toBe(before.sha256);
      expect(after.id).not.toBe(before.id);
    } finally {
      if (kept === undefined) delete process.env.WEFT_OFFICIAL_PLUGIN_ROOT;
      else process.env.WEFT_OFFICIAL_PLUGIN_ROOT = kept;
      await rm(release, { recursive: true, force: true });
    }
  });
});

describe("characters the PDF font cannot print", () => {
  it("refuses the print of a quote with one, with no row and no fact, naming the field", async () => {
    const contact = await createContact(business, first.id, first.owner, {
      kind: "person",
      name: "黄 Bianchi",
      siteId: first.milano,
    });
    const quote = await chairs(first, first.owner, "Con un nome", contact);
    const error = await printQuote(business, first.id, first.owner, quote, "it", root).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(PrintGlyphError);
    expect(error).toMatchObject({ fields: ["contact"], characters: ["黄"] });
    expect(await rowsOf(quote)).toEqual([]);
    expect(await printFacts(first, quote)).toEqual([]);
  });

  it("refuses a frozen tax note with one in the print language only, and names it for that language", async () => {
    const quote = await chairs(first, first.owner, "Con una nota");
    await admin.query(
      `update weft.quotes
          set tax_snapshot = pg_catalog.jsonb_set(tax_snapshot, '{legalNotes}', $2::jsonb)
        where id = $1`,
      [quote, JSON.stringify([{ en: "Important end", it: "Importante 李 fine" }])],
    );
    const error = await printQuote(business, first.id, first.owner, quote, "it", root).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(PrintGlyphError);
    expect(error).toMatchObject({ fields: ["notes"], characters: ["李"] });
    expect(await rowsOf(quote)).toEqual([]);
    expect(await printFacts(first, quote)).toEqual([]);
    // The page names it from the quote, in the language it prints in.
    expect(await quotePrintGlyphs(business, first.id, first.owner, quote, "it")).toMatchObject({
      fields: ["notes"],
      characters: ["李"],
    });
    expect(await quotePrintGlyphs(business, first.id, first.owner, quote, "en")).toBeUndefined();
    const english = await printQuote(business, first.id, first.owner, quote, "en", root);
    const fonts = await loadPrintFonts();
    const text = readPrintedText(await readFile(objectPath(first.id, english.sha256)), fonts)
      .runs.map((run) => run.text)
      .join("\n");
    expect(text).toContain("Important end");
  });

  it("refuses a box with one, naming the characters, and saves nothing", async () => {
    const error = await changePrintSettings(business, second.id, second.owner, {
      terms: "Consegna 😀 黄",
      companyDetails: "",
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PrintSettingsInputError);
    expect(error).toMatchObject({ problem: "terms_font", characters: ["😀", "黄"] });
    const details = await changePrintSettings(business, second.id, second.owner, {
      terms: "",
      companyDetails: "李",
    }).catch((caught: unknown) => caught);
    expect(details).toMatchObject({ problem: "details_font", characters: ["李"] });
    expect(await readPrintSettings(business, second.id, second.owner)).toEqual({
      terms: "",
      companyDetails: "",
    });
  });
});

describe("the Sales settings grant", () => {
  it("lets a person who is not the owner save the boxes with a role that holds it, audited under her name", async () => {
    const role = randomUUID();
    await admin.query(
      "insert into weft.roles (company_id, id, name) values ($1, $2, 'Amministrazione')",
      [first.id, role],
    );
    await admin.query(
      `insert into weft.role_grants (company_id, role_id, resource, operation, fields, scope)
       values ($1, $2, 'catalog', 'update', '{regime}', 'all')`,
      [first.id, role],
    );
    const manager = (await readRoles(business, first.id, first.owner)).find(
      (item) => item.readyKey === "site_manager",
    );
    if (!manager) throw new Error("site_manager is missing");
    await setPersonRoles(business, first.id, first.owner, paolo.id, [manager.id, role]);
    const admin2 = await actor(paolo.id);
    try {
      expect(await readPrintSettings(business, first.id, admin2)).toEqual({
        terms: "",
        companyDetails: "",
      });
      // A box at its limit, typed with Windows and Unicode line breaks: kept whole.
      await expect(
        changeQuoteEditions(business, first.id, admin2, {
          operation: "scope",
          counter: 0,
          kinds: ["vendite.product"],
        }),
      ).rejects.toThrow();
      expect(await readQuoteEditions(business, first.id, first.owner)).toBeNull();
      const typed = `a\r\nb\u2028c\u2029${"x".repeat(PRINT_TERMS_MAX - 7)}Z`;
      const saved = await changePrintSettings(business, first.id, admin2, {
        terms: typed,
        companyDetails: "",
      });
      const expected = `a\nb\nc\n${"x".repeat(PRINT_TERMS_MAX - 7)}Z`;
      expect([...expected]).toHaveLength(PRINT_TERMS_MAX);
      expect(saved.terms).toBe(expected);
      expect((await readPrintSettings(business, first.id, first.owner))?.terms).toBe(expected);
      const facts = await admin.query<{ actor_id: string; previous: string[] }>(
        `select f.actor_name as actor_id, c.body->'previous' as previous from weft.audit_facts f
           join weft.audit_content c on c.fact_id = f.id
          where f.company_id = $1 and f.action_id = 'core.catalog.print_settings_changed'
            and f.outcome = 'succeeded'
          order by f.occurred_at desc, f.id desc limit 1`,
        [first.id],
      );
      expect(facts.rows[0]?.previous).toEqual(["", "", expected, ""]);
      expect(facts.rows[0]?.actor_id).toBe(paolo.id);
    } finally {
      await changePrintSettings(business, first.id, first.owner, { terms: "", companyDetails: "" });
      await setPersonRoles(business, first.id, first.owner, paolo.id, [manager.id]);
    }
  });
});

// Observe actual waiters, not elapsed time. The observer uses a separate
// connection so pg_stat_activity is read with a fresh snapshot each time.
async function waitingBehind(pid: number, statement: string) {
  let waiter: number | undefined;
  await vi.waitFor(
    async () => {
      const rows = await admin.query<{ pid: number }>(
        `select pid from pg_stat_activity
        where datname=current_database() and wait_event_type='Lock'
          and $1=any(pg_blocking_pids(pid)) and query like $2`,
        [pid, statement],
      );
      waiter = rows.rows[0]?.pid;
      expect(waiter).toBeDefined();
    },
    { timeout: 5000, interval: 20 },
  );
  if (waiter === undefined) throw new Error("no blocked query");
  return waiter;
}

describe("signed quote", () => {
  const bytes = Buffer.from("%PDF-1.7\nsigned sheet");
  const sha = createHash("sha256").update(bytes).digest("hex");
  function accept(
    id: string,
    who = giulia,
    content = bytes,
    length: number | null = null,
    print?: string,
  ) {
    return acceptQuoteFixture(
      runtime,
      business,
      first.id,
      who,
      id,
      upload(content, print),
      "multipart/form-data; boundary=sheet",
      root,
      length,
    );
  }

  it("creates one order per accepted revision and amends it with a cushion", async () => {
    const { id, priceId } = first;
    const deal = await createDeal(business, id, giulia, hers, "Sale");
    const quote = await createQuote(business, id, giulia, hers, "Chairs", deal, 1000);
    const item = {
      kind: "vendite.product",
      priceId,
      category: "standard",
      quantity: 2,
      body: CHAIR,
    };
    await addQuoteLine(business, id, giulia, quote, item);
    const key = randomUUID();
    const deposit = {
      kind: "receipt",
      amount: "2000",
      means: "card",
      paidOn: "2024-02-29",
      account: null,
      revision: quote,
      confirmed: true,
    } as const;
    const receive = () => postPayment(business, id, giulia, quote, key, deposit);
    const [a, b] = await Promise.all([receive(), receive()]);
    expect(a).toBe(b);
    const facts = async () =>
      (
        await admin.query(
          `select f.actor_name,f.outcome,c.body from weft.audit_facts f left join weft.audit_content c on c.fact_id=f.id where f.target_id=$1 and f.action_id='core.payment.recorded' order by f.occurred_at`,
          [quote],
        )
      ).rows;
    expect(await facts()).toEqual([
      {
        actor_name: giulia.id,
        outcome: "succeeded",
        body: { previous: ["receipt", "2000", quote] },
      },
    ]);
    expect(
      (await readRecordHistory(business, id, giulia, "quote", quote, null))?.rows.some(
        (row) => row.action === "core.payment.recorded",
      ),
    ).toBe(true);
    await expect(
      postPayment(business, id, giulia, quote, key, { ...deposit, amount: "1" }),
    ).rejects.toThrow();
    await expect(
      postPayment(business, id, giulia, quote, randomUUID(), { ...deposit, amount: "21600" }),
    ).rejects.toThrow();
    expect(await facts()).toHaveLength(2);
    expect((await facts())[1]).toEqual({ actor_name: giulia.id, outcome: "failed", body: null });
    await expect(
      postPayment(business, id, giulia, quote, randomUUID(), { ...deposit, confirmed: false }),
    ).rejects.toThrow();
    const account = { kind: "account", details: "Sample bank", confirmed: true } as const;
    await expect(postPayment(business, id, giulia, quote, randomUUID(), account)).rejects.toThrow();
    const bank = await postPayment(business, id, first.owner, quote, randomUUID(), account);
    if (!bank) throw new Error("Missing bank");
    // The amount to pay is what is still due, not the total that the deposit already lowered.
    const copy = await downloadPaymentCopy(business, id, giulia, quote, bank, "it");
    const shown = readPrintedText(copy?.body ?? new Uint8Array(), await loadPrintFonts()).runs.map(
      ({ text }) => text,
    );
    for (const words of ["Totale del documento", "216,00 €", "Ricevuto", "-20,00 €"])
      expect(shown).toContain(words);
    expect(shown[shown.indexOf("Residuo da pagare") + 1]).toBe("196,00 €");
    const ledger = () => readPayments(business, id, giulia, quote);
    expect(await ledger()).toMatchObject({
      total: "21600",
      net: "2000",
      events: [
        {
          revision: quote,
          author: "Giulia",
          revisionNumber: 1,
          number: expect.stringMatching(/^PRV-/),
        },
      ],
    });
    await postPayment(business, id, first.owner, quote, randomUUID(), {
      kind: "archive",
      account: bank,
      confirmed: true,
    });
    const accountFacts = await admin.query(
      `select f.action_id,f.actor_name,c.body from weft.audit_facts f join weft.audit_content c on c.fact_id=f.id where f.target_id=$1 and f.action_id like 'core.bank_account.%' order by f.action_id`,
      [id],
    );
    expect(accountFacts.rows).toEqual(
      ["core.bank_account.added", "core.bank_account.archived"].map((action_id) => ({
        action_id,
        actor_name: first.owner.id,
        body: { previous: [bank] },
      })),
    );
    const create = () => createOrder(business, id, giulia, quote);
    await expect(create()).rejects.toBeInstanceOf(QuoteInputError);
    await accept(quote);
    await expect(createOrder(business, id, luca, quote)).rejects.toBeInstanceOf(QuoteDeniedError);
    // Fail the nested customer action after the number and deal move.
    await admin.query(`create function fail_customer() returns trigger language plpgsql as $$
      begin raise exception 'fixture refusal' using errcode='42501'; end $$;
      create trigger fail_customer before insert on weft.contact_status_changes
        for each row execute function fail_customer()`);
    try {
      await expect(create()).rejects.toThrow();
      expect((await readOrder(business, id, giulia, quote))?.id).toBeNull();
      expect(
        (
          await admin.query(
            "select s.type from weft.deals d join weft.deal_stages s on d.stage_id=s.id where d.id=$1",
            [deal],
          )
        ).rows[0].type,
      ).toBe("in_progress");
    } finally {
      await admin.query(
        "drop trigger fail_customer on weft.contact_status_changes; drop function fail_customer()",
      );
    }
    const attempts = await Promise.allSettled([create(), create()]);
    expect(attempts.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    const original = await readOrder(business, id, giulia, quote);
    if (!original?.id) throw new Error("Missing order");
    expect(original.number).toMatch(/^ORD-\d{4}\/0001$/);
    expect(original.document).toEqual(await readQuoteDocument(business, id, giulia, quote));
    expect(await readOrder(business, id, luca, quote)).toBeNull();
    expect(
      (
        await admin.query(
          "select s.type from weft.deals d join weft.deal_stages s on d.stage_id=s.id where d.id=$1",
          [deal],
        )
      ).rows[0].type,
    ).toBe("won");
    const status = await readContactStatus(business, id, giulia, hers);
    expect(
      (await readContactStatuses(business, id, giulia)).find((s) => s.id === status?.statusId)
        ?.type,
    ).toBe("customer");
    const history = await readRecordHistory(business, id, giulia, "deal", deal, null);
    const move = history?.rows.find(
      (row) => row.action === "core.deal.moved" && row.outcome === "succeeded",
    );
    if (!move) throw new Error("Missing order move");
    expect(move.canUndo).toBe(false);
    await expect(undoHistory(business, id, giulia, "deal", deal, move.id)).rejects.toThrow();
    const product = await createProduct(business, id, first.owner, "Cushion");
    const variant = await createVariant(business, id, first.owner, product, "Blue");
    const list = await createPriceList(business, id, first.owner, "Accessories", "EUR", true);
    await setPrice(business, id, first.owner, list, variant, 1000n);
    const cushion = (await listPrices(business, id, first.owner)).find(
      (p) => p.variantId === variant,
    );
    const previous = original.id;
    const amend = () =>
      reviseOrder(business, id, giulia, quote, previous, {
        ...item,
        priceId: cushion?.id,
        body: "Cushion",
        quantity: 1,
      });
    const revision = await amend();
    await expect(amend()).rejects.toBeInstanceOf(QuoteInputError);
    const current = await readOrder(business, id, giulia, quote);
    expect(current).toMatchObject({
      id: revision,
      number: original.number,
      revision: 2,
      document: { totals: { payableMinor: 22500n } },
    });
    expect(current?.document?.lines[1]?.body).toBe("Cushion");
    expect(await ledger()).toMatchObject({
      latest: revision,
      total: "22500",
      net: "2000",
      events: [{ revision: quote }],
    });
    expect(await receive()).toBe(a);
    await expect(
      postPayment(business, id, giulia, quote, randomUUID(), {
        ...deposit,
        revision,
        kind: "reversal",
        movement: a,
        reason: "mistake",
        amount: "2001",
      }),
    ).rejects.toThrow();
    await postPayment(business, id, giulia, quote, randomUUID(), {
      ...deposit,
      revision,
      kind: "reversal",
      movement: a,
      reason: "mistake",
      amount: "500",
    });
    expect(await ledger()).toMatchObject({ net: "1500" });
    const listed = (actor: PersonActor) =>
      asViewer(
        business,
        id,
        actor,
        async (client) =>
          (
            await client.query("select id,revision from weft.orders_for() where quote_id=$1", [
              quote,
            ])
          ).rows,
      );
    expect(await listed(giulia)).toEqual([{ id: revision, revision: 2 }]);
    expect(await listed(luca)).toEqual([]);
    expect(
      (
        await admin.query(
          `select action_id from weft.audit_facts
      where target_id=$1 and action_id like 'core.order.%' and outcome='succeeded' order by action_id`,
          [quote],
        )
      ).rows,
    ).toEqual([{ action_id: "core.order.created" }, { action_id: "core.order.revised" }]);
    expect((await readOrder(business, id, giulia, quote, original.id))?.document).toEqual(
      original.document,
    );
    // A standalone truncate stops at the case review FK. Include both tables
    // to reach the original order immutability trigger as well.
    await expect(admin.query("truncate weft.order_revisions")).rejects.toMatchObject({
      code: "0A000",
    });
    for (const sql of [
      "update weft.order_revisions set number='changed'",
      "delete from weft.order_revisions",
      "truncate weft.order_revisions, weft.order_document_checks, weft.order_completions, weft.order_shop_checks, weft.order_cancellations, weft.order_delivery",
    ])
      await expect(admin.query(sql)).rejects.toMatchObject({ code: "42501" });
    await reviseOrder(business, id, giulia, quote, revision, {
      remove: current?.document?.lines[1]?.id ?? "",
    });
    expect((await readOrder(business, id, giulia, quote))?.document?.totals).toEqual(
      original.document?.totals,
    );
    const receipts = await admin.query(
      `select c.body->'previous' as receipt
      from weft.audit_facts f join weft.audit_content c on c.fact_id=f.id
      where f.target_id=$1 and f.action_id='core.order.revised' and f.outcome='succeeded'
      order by c.body->'previous'->>2`,
      [quote],
    );
    expect(receipts.rows.map((row) => row.receipt[3])).toEqual(["added", "removed"]);
    for (const { receipt } of receipts.rows)
      expect(JSON.parse(receipt[4])).toMatchObject({
        id: current?.document?.lines[1]?.id,
        body: "Cushion",
        price_id: cushion?.id,
        money: { unitMinor: "1000", category: "standard" },
      });
  });

  it("preserves pending quote and line review revisions across 0194", () => {
    expect(beforePrivacy).toMatchObject({
      cancellation: expect.any(String),
      removal: expect.any(Array),
    });
    expect(afterPrivacy).toEqual(beforePrivacy);
  });

  it("refers to the signed sheet after upgrading a paper acceptance from 0188", async () => {
    const viewer = [business, earlier.id, earlier.owner] as const;
    await changePrintSettings(...viewer, { terms: "Current settings", companyDetails: "" });
    await createOrder(...viewer, earlierQuote);
    const bank = await postPayment(...viewer, earlierQuote, randomUUID(), {
      kind: "account",
      details: "Sample bank",
      confirmed: true,
    });
    const copy = await downloadPaymentCopy(...viewer, earlierQuote, bank!, "en");
    const runs = readPrintedText(copy!.body, await loadPrintFonts()).runs.map((r) => r.text);
    expect(runs).toContain("See the signed sheet for the terms of sale.");
    expect(runs).not.toContain("Current settings");
    expect((await readPayments(...viewer, earlierQuote))?.source).toMatchObject({ terms: null });
  });

  it("recovers a legacy snapshot on identical bytes, before paper acceptance", async () => {
    const viewer = [business, earlier.id, earlier.owner] as const;
    await changePrintSettings(...viewer, { terms: "Later settings", companyDetails: "" });
    await acceptQuoteFixture(
      runtime,
      ...viewer,
      reprinted,
      upload(bytes),
      "multipart/form-data; boundary=sheet",
      root,
    );
    await createOrder(...viewer, reprinted);
    expect((await readPayments(...viewer, reprinted))?.source).toMatchObject({
      terms: "a".repeat(4000),
    });
    await expect(
      admin.query("update weft.quote_prints set terms='changed' where quote_id=$1", [reprinted]),
    ).rejects.toMatchObject({ code: "22023" });
  });

  it("shows separate clauses when three prints differ at the beginning and the end", async () => {
    const viewer = [business, first.id, first.owner] as const;
    const quote = await chairs(first, first.owner);
    const middle = "Consegna in quattro settimane. ".repeat(120);
    const original = `A. ${middle}Penale 10%`;
    for (const terms of [original, original.replace("A.", "B."), original.replace("10%", "90%")]) {
      await changePrintSettings(...viewer, { terms, companyDetails: "" });
      await printQuote(...viewer, quote, "it", root);
    }
    const choices = await signedPrintChoices(...viewer, quote);
    expect(choices.map((choice) => choice.excerpt)).toEqual([
      expect.stringMatching(/^A\..*Penale 90%$/),
      expect.stringMatching(/^B\..*Penale 10%$/),
      expect.stringMatching(/^A\..*Penale 10%$/),
    ]);
    for (const { excerpt } of choices) expect(excerpt?.length).toBeLessThan(250);
  });

  it("requires a published print of this revision when the texts differ", async () => {
    const viewer = [business, first.id, first.owner] as const;
    const quote = await chairs(first, first.owner);
    // Distinguish even a one-character difference at the very end.
    const shared = "Clause ".repeat(8571) + "AB";
    expect(shared.length).toBe(59_999);
    await changePrintSettings(...viewer, { terms: `${shared}1`, companyDetails: "" });
    const original = await printQuote(...viewer, quote, "en", root);
    await changePrintSettings(...viewer, { terms: `${shared}2`, companyDetails: "" });
    const later = await printQuote(...viewer, quote, "en", root);
    await changePrintSettings(...viewer, { terms: "", companyDetails: "" });
    const blank = await printQuote(...viewer, quote, "en", root);
    expect(await signedPrintChoices(...viewer, quote)).toEqual([
      { ...blank, timeZone: "Europe/Rome", excerpt: "" },
      { ...later, timeZone: "Europe/Rome", excerpt: `…${shared.slice(-40)}2` },
      { ...original, timeZone: "Europe/Rome", excerpt: `…${shared.slice(-40)}1` },
    ]);
    const other = await chairs(first, first.owner);
    const foreign = await printQuote(...viewer, other, "en", root);
    await expect(accept(quote, first.owner)).rejects.toBeInstanceOf(QuotePrintChoiceError);
    await expect(accept(quote, first.owner, bytes, null, foreign.id)).rejects.toBeInstanceOf(
      QuotePrintChoiceError,
    );
    for (const confirmed of ["", "1", later.id]) {
      await expect(
        acceptQuoteFixture(
          runtime,
          ...viewer,
          quote,
          upload(bytes, original.id, confirmed),
          "multipart/form-data; boundary=sheet",
          root,
        ),
      ).rejects.toBeInstanceOf(QuotePrintChoiceError);
    }
    await accept(quote, first.owner, bytes, null, original.id);
    expect((await readPayments(...viewer, quote))?.source).toMatchObject({
      terms: `${shared}1`,
    });
    await changePrintSettings(...viewer, { terms: "", companyDetails: "" });
    const empty = await chairs(first, first.owner);
    await printQuote(...viewer, empty, "it", root);
    await changePrintSettings(...viewer, { terms: "Later settings", companyDetails: "" });
    await accept(empty, first.owner);
    expect((await readPayments(...viewer, empty))?.source).toMatchObject({ terms: "" });
    const none = await chairs(first, first.owner);
    await expect(
      paperCommand(
        { pool: business, companyId: first.id, actor: first.owner, quote: none },
        "start",
        original.id,
      ),
    ).rejects.toBeInstanceOf(QuotePrintChoiceError);
    await changePrintSettings(...viewer, { terms: "", companyDetails: "" });
  });

  it("freezes the selected notice and versions, including when only the last character differs", async () => {
    const viewer = [business, first.id, first.owner] as const;
    const quote = await chairs(first, first.owner);
    const original = {
      terms: "Sale",
      termsVersion: "S1",
      privacy: "A".repeat(59995) + "Z",
      privacyVersion: "P1",
      companyDetails: "",
      requireTexts: true,
      english: { terms: "Other", privacy: "English", privacyVersion: "E2" },
    };
    await expect(
      changePrintSettings(...viewer, { ...original, privacy: original.privacy + "X" }),
    ).rejects.toMatchObject({ problem: "terms" });
    await expect(
      changePrintSettings(...viewer, { ...original, termsVersion: "a".repeat(33) }),
    ).rejects.toMatchObject({ problem: "version" });
    await expect(
      changePrintSettings(...viewer, { ...original, privacy: "李" }),
    ).rejects.toMatchObject({ problem: "privacy_font" });
    await changePrintSettings(...viewer, original);
    expect(await readPrintSettings(...viewer)).toEqual(original);
    expect(await quotePrintTexts(...viewer, quote)).toMatchObject({
      it: { termsVersion: "S1", privacyVersion: "P1" },
      en: { privacyVersion: "E2" },
    });
    const print = await printQuote(...viewer, quote, "it", root);
    const en = await printQuote(...viewer, quote, "en", root);
    await changePrintSettings(...viewer, {
      ...original,
      privacy: original.privacy.slice(0, -1) + "B",
    });
    await printQuote(...viewer, quote, "it", root);
    await changePrintSettings(...viewer, { ...original, privacyVersion: "P2" });
    await printQuote(...viewer, quote, "it", root);
    const choices = await signedPrintChoices(...viewer, quote);
    expect(choices).toHaveLength(4);
    expect(choices.find((c) => c.id === en.id)).toMatchObject({
      excerpt: "Other",
      privacy: { excerpt: "English" },
      privacyVersion: "E2",
    });
    expect(choices.find((c) => c.id === print.id)?.privacy?.excerpt).toMatch(/Z$/);
    expect(choices[0]?.privacyVersion).toBe("P2");
    await expect(accept(quote, first.owner)).rejects.toBeInstanceOf(QuotePrintChoiceError);
    await accept(quote, first.owner, bytes, null, print.id);
    await changePrintSettings(...viewer, { terms: "", companyDetails: "" });
    const source = (await readPayments(...viewer, quote))?.source;
    expect(source).toMatchObject({
      terms: original.terms,
      privacy: original.privacy,
      termsVersion: "S1",
      privacyVersion: "P1",
    });
    expect(source).not.toHaveProperty("english");
    const bank = await postPayment(...viewer, quote, randomUUID(), {
      kind: "account",
      details: "Example bank",
      confirmed: true,
    });
    const copy = await downloadPaymentCopy(...viewer, quote, bank!, "en");
    const runs = readPrintedText(copy!.body, await loadPrintFonts()).runs;
    expect(runs.find((r) => r.text === "Example bank")?.page).toBe(1);
    expect(runs.find((r) => r.text === "Terms of sale · S1")?.page).toBe(2);
    expect(runs.filter((r) => r.text === "Privacy notice · P1").length).toBeGreaterThan(1);
  });

  it("requires a choice when only the privacy version differs", async () => {
    const viewer = [business, first.id, first.owner] as const;
    const quote = await chairs(first, first.owner);
    const settings = { terms: "Sale", privacy: "Notice", companyDetails: "" };
    await changePrintSettings(...viewer, { ...settings, privacyVersion: "P1" });
    const firstPrint = await printQuote(...viewer, quote, "it", root);
    await changePrintSettings(...viewer, { ...settings, privacyVersion: "P2" });
    const secondPrint = await printQuote(...viewer, quote, "it", root);
    expect(await signedPrintChoices(...viewer, quote)).toMatchObject([
      { id: secondPrint.id, privacyVersion: "P2" },
      { id: firstPrint.id, privacyVersion: "P1" },
    ]);
    await expect(accept(quote, first.owner)).rejects.toBeInstanceOf(QuotePrintChoiceError);
    await accept(quote, first.owner, bytes, null, firstPrint.id);
    expect((await readPayments(...viewer, quote))?.source).toMatchObject({
      terms: "Sale",
      privacy: "Notice",
      privacyVersion: "P1",
    });
    await changePrintSettings(...viewer, { terms: "", companyDetails: "" });
  });

  it("rechecks the rule between reservation and publication", async () => {
    const viewer = [business, first.id, first.owner] as const;
    const quote = await chairs(first, first.owner);
    const print = randomUUID();
    await changePrintSettings(...viewer, { terms: "Sale", companyDetails: "" });
    await asViewer(...viewer, (client) =>
      client.query("select * from weft.quote_print_reserve_terms($1,$2,$3,30,'en',1,'Sale')", [
        quote,
        print,
        Buffer.alloc(32, 7),
      ]),
    );
    await changePrintSettings(...viewer, {
      terms: "Sale",
      privacy: "Now complete",
      companyDetails: "",
      requireTexts: true,
    });
    await expect(
      performAction(business, {
        companyId: first.id,
        actor: first.owner,
        via: "web",
        action: "core.quote.printed@1",
        target: { kind: "quote", id: quote },
        input: { print },
      }),
    ).rejects.toMatchObject({ cause: { code: "P3945" } });
    expect(await quotePrintRow(...viewer, quote, print)).toBeUndefined();
    await asViewer(...viewer, (client) =>
      client.query("select weft.quote_print_abandon($1)", [print]),
    );
    await changePrintSettings(...viewer, { terms: "", companyDetails: "" });
  });

  it("keeps a sheet signed before the rule and distinguishes a missing Weft print", async () => {
    const viewer = [business, first.id, first.owner] as const;
    const quote = await chairs(first, first.owner);
    const single = await chairs(first, first.owner);
    const none = await chairs(first, first.owner);
    await changePrintSettings(...viewer, {
      terms: "Earlier",
      termsVersion: "S1",
      companyDetails: "",
    });
    const old = await printQuote(...viewer, quote, "it", root);
    await printQuote(...viewer, single, "it", root);
    const settings = {
      terms: "Current",
      privacy: "Notice",
      companyDetails: "",
      requireTexts: true,
    };
    await changePrintSettings(...viewer, settings);
    await expect(
      paperCommand(
        { pool: business, companyId: first.id, actor: first.owner, quote: none },
        "start",
        old.id,
      ),
    ).rejects.toBeInstanceOf(QuotePrintChoiceError);
    await printQuote(...viewer, quote, "it", root);
    await accept(quote, first.owner, bytes, null, old.id);
    await accept(single, first.owner);
    for (const id of [quote, single]) {
      const source = (await readPayments(...viewer, id))?.source;
      expect(source).toMatchObject({ terms: "Earlier", termsVersion: "S1" });
      expect(source).not.toHaveProperty("privacy");
    }
    await printQuote(...viewer, none, "it", root);
    await accept(none, first.owner);
    expect((await readPayments(...viewer, none))?.source).toMatchObject({
      terms: "Current",
      privacy: "Notice",
    });
    await changePrintSettings(...viewer, { terms: "", companyDetails: "" });
  });

  it("rejects an incomplete sheet published under the rule even after another settings edit", async () => {
    const viewer = [business, first.id, first.owner] as const;
    const quote = await chairs(first, first.owner);
    const settings = { terms: "Sale", privacy: "Notice", companyDetails: "", requireTexts: true };
    await changePrintSettings(...viewer, settings);
    // Simulate a writer that missed the publication check. Paper acceptance
    // must independently enforce the original activation time.
    const print = randomUUID();
    await admin.query(
      `insert into weft.quote_prints (company_id, id, quote_id, sha256, byte_size, language,
        template_version, printed_by, published_at, terms)
        values ($1,$2,$3,$4,30,'it',2,$5,clock_timestamp(),'Sale')`,
      [first.id, print, quote, Buffer.alloc(32, 9), first.owner.id],
    );
    await changePrintSettings(...viewer, { ...settings, privacyVersion: "P2" });
    await expect(accept(quote, first.owner)).rejects.toBeInstanceOf(QuoteReprintRequiredError);
    const valid = await printQuote(...viewer, quote, "it", root);
    await expect(accept(quote, first.owner, bytes, null, print)).rejects.toBeInstanceOf(
      QuoteReprintRequiredError,
    );
    await accept(quote, first.owner, bytes, null, valid.id);
    expect((await readPayments(...viewer, quote))?.source).toMatchObject({ privacyVersion: "P2" });
    await changePrintSettings(...viewer, { terms: "", companyDetails: "" });
  });

  it("blocks missing texts on the server for prints and older clients", async () => {
    const viewer = [business, first.id, first.owner] as const;
    const quote = await chairs(first, first.owner);
    await changePrintSettings(...viewer, {
      terms: "T",
      companyDetails: "",
      requireTexts: true,
      english: { terms: "", privacy: "Notice" },
    });
    for (const lang of ["it", "en"])
      await expect(printQuote(...viewer, quote, lang, root)).rejects.toBeInstanceOf(
        QuoteTextsMissingError,
      );
    const bank = await postPayment(...viewer, quote, randomUUID(), {
      kind: "account",
      details: "Example bank",
      confirmed: true,
    });
    await expect(downloadPaymentCopy(...viewer, quote, bank!, "it")).rejects.toBeInstanceOf(
      QuoteTextsMissingError,
    );
    await expect(
      asViewer(...viewer, (client) =>
        client.query("select * from weft.quote_print_reserve($1,$2,$3,30,'en',1)", [
          quote,
          randomUUID(),
          Buffer.alloc(32),
        ]),
      ),
    ).rejects.toMatchObject({ code: "P3945" });
    await changePrintSettings(...viewer, { terms: "", companyDetails: "" });
  });

  it("keeps the bank on the amount page before long terms", async () => {
    const viewer = [business, first.id, first.owner] as const;
    const quote = await chairs(first, first.owner);
    await changePrintSettings(...viewer, {
      terms: "Inizio\n" + "W".repeat(4200),
      companyDetails: "",
    });
    const bank = await postPayment(...viewer, quote, randomUUID(), {
      kind: "account",
      details: "Demo bank",
      confirmed: true,
    });
    const copy = await downloadPaymentCopy(...viewer, quote, bank!, "it");
    const runs = readPrintedText(copy!.body, await loadPrintFonts()).runs;
    expect(runs.find((r) => r.text === "Demo bank")?.page).toBe(1);
    expect(runs.find((r) => r.text === "Inizio")?.page).toBe(2);
    await changePrintSettings(...viewer, { terms: "", companyDetails: "" });
  });

  it("keeps the terms accepted on paper for the order after a settings change", async () => {
    const buyer = await createContact(business, first.id, giulia, {
      kind: "person",
      name: "Paper buyer",
      siteId: first.milano,
    });
    const quote = await chairs(first, giulia, "Long print", buyer);
    const viewer = [business, first.id, first.owner] as const;
    const terms = "Inizio\n" + "è".repeat(59_988) + "\nFine";
    await changePrintSettings(...viewer, { terms, companyDetails: "" });
    const print = await printQuote(...viewer, quote, "it", root);
    await printQuote(...viewer, quote, "en", root);
    expect(await signedPrintChoices(...viewer, quote)).toHaveLength(2);
    await changePrintSettings(...viewer, { terms: "Changed before upload", companyDetails: "" });
    await accept(quote, giulia, bytes, null, print.id);
    await changePrintSettings(...viewer, { terms: "", companyDetails: "" });
    await createOrder(business, first.id, giulia, quote);
    expect((await readPayments(business, first.id, giulia, quote))?.source).toMatchObject({
      terms,
    });
    const stored = await openQuotePrintDownload(...viewer, quote, print.id, root);
    expect(
      createHash("sha256")
        .update(await bytesOf(stored!.body))
        .digest("hex"),
    ).toBe(print.sha256);
    await expect(
      admin.query("update weft.quotes set paper_terms='' where id=$1", [quote]),
    ).rejects.toThrow();
  });

  it("guards order creation and revision while stored orders stay readable", async () => {
    const { id, owner } = first;
    const quote = await chairs(first, giulia, "Order", hers);
    const next = await chairs(first, giulia, "Pending", hers);
    await accept(quote);
    await accept(next);
    const previous = await createOrder(business, id, giulia, quote);
    const read = () => readOrder(business, id, giulia, quote);
    const stored = await read();
    const refused = async (error: typeof QuoteTaxError | typeof QuoteSalesOffError) => {
      await expect(createOrder(business, id, giulia, next)).rejects.toBeInstanceOf(error);
      await expect(
        reviseOrder(business, id, giulia, quote, previous, {
          kind: "vendite.note",
          priceId: null,
          body: "Cushion",
          quantity: 1,
        }),
      ).rejects.toBeInstanceOf(error);
      expect((await read())?.document).toEqual(stored?.document);
    };
    barrier.mockResolvedValue("barrier_report_stale");
    try {
      await refused(QuoteSalesOffError);
      expect((await read())?.canEdit).toBe(false);
    } finally {
      barrier.mockResolvedValue("barrier_ready");
    }
    await venditeUserDisable(business, id, owner);
    try {
      await refused(QuoteSalesOffError);
    } finally {
      await changePlugin(business, id, owner, "enable", VENDITE_ID);
    }
    await installOfficialPlugin(business, id, owner, "com.weft.tax-sm");
    await changePlugin(business, id, owner, "disable", TAX_IT);
    try {
      await refused(QuoteTaxError);
    } finally {
      await changePlugin(business, id, owner, "enable", TAX_IT);
    }
    await selectRegime(business, id, owner, "sm");
    try {
      await refused(QuoteTaxError);
      await changePlugin(business, id, owner, "uninstall", "com.weft.tax-sm");
      await refused(QuoteTaxError);
    } finally {
      await selectRegime(business, id, owner, "it");
    }
    await createOrder(business, id, giulia, next);
    const number = (await readOrder(business, id, giulia, next))?.number;
    expect(Number(number?.split("/")[1])).toBe(Number(stored?.number?.split("/")[1]) + 1);
  });

  it("applies changed discount rules only to new order lines", async () => {
    const { id, owner, priceId } = first;
    const product = await createProduct(business, id, owner, "Extra cushion");
    const variant = await createVariant(business, id, owner, product, "Green");
    const list = await createPriceList(business, id, owner, "Order additions", "EUR", true);
    await setPrice(business, id, owner, list, variant, 1000n);
    const cushion = (await listPrices(business, id, owner)).find(
      (row) => row.variantId === variant,
    );
    const addition = {
      kind: "vendite.product",
      priceId: cushion?.id,
      category: "standard",
      quantity: 1,
      body: "Cushion",
    };
    try {
      for (const rule of ["before_tax", "after_tax"]) {
        await changeQuoteRule(business, id, owner, rule);
        const quote = await createQuote(business, id, giulia, hers, "Signed discount", null, 1000);
        await addQuoteLine(business, id, giulia, quote, {
          ...addition,
          priceId,
          body: CHAIR,
          quantity: 2,
        });
        await accept(quote);
        const previous = await createOrder(business, id, giulia, quote);
        const signed = await readQuoteDocument(business, id, giulia, quote);
        await changeQuoteRule(business, id, owner, "none");
        const second = await reviseOrder(business, id, giulia, quote, previous, addition);
        const revised = (await readOrder(business, id, giulia, quote))?.document;
        expect(revised?.discountBps).toBe(1000);
        expect(revised?.tax?.rule).toBe(rule);
        expect(revised?.lines[0]).toEqual(signed?.lines[0]);
        expect(revised?.lines[1]?.money?.grossMinor).toBe("1000");
        expect(revised?.totals?.payableMinor).toBe(22600n);
        await changeQuoteRule(
          business,
          id,
          owner,
          rule === "before_tax" ? "after_tax" : "before_tax",
        );
        await reviseOrder(business, id, giulia, quote, second, addition);
        const latest = (await readOrder(business, id, giulia, quote))?.document;
        expect(latest?.lines.slice(0, 2)).toEqual(revised?.lines);
        expect(latest?.totals?.payableMinor).toBe(23500n);
      }
    } finally {
      await changeQuoteRule(business, id, owner, "before_tax");
    }
  });

  it("previews the current rate and preserves signed VAT on order amendments", async () => {
    const { id, priceId } = first;
    const quote = await chairs(first, giulia, "Signed VAT", hers);
    await accept(quote);
    const signed = await readQuoteDocument(business, id, giulia, quote);
    const setRate = (rate: number) =>
      admin.query(
        `update weft.tax_regime_documents
      set document=jsonb_set(document,'{rates,1,rate_bps}',to_jsonb($2::integer))
      where company_id=$1 and regime_id='it'`,
        [id, rate],
      );
    try {
      await setRate(1500);
      const previous = await createOrder(business, id, giulia, quote);
      const preview = await readOrder(business, id, giulia, quote);
      expect(preview?.document).toEqual(signed);
      expect(preview?.categories?.find((c) => c.id === "standard")?.rate_bps).toBe(1500);
      await reviseOrder(business, id, giulia, quote, previous, {
        kind: "vendite.product",
        priceId,
        category: "standard",
        body: CHAIR,
        quantity: 1,
      });
      const doc = (await readOrder(business, id, giulia, quote))?.document;
      expect(doc?.lines[0]).toEqual(signed?.lines[0]);
      expect(doc?.lines[0]?.money?.rateBps).toBe(2200);
      expect(doc?.lines[1]?.money).toMatchObject({
        rateBps: 1500,
        netMinor: "10435",
        vatMinor: "1565",
      });
      expect(doc?.totals?.vatMinor).toBe((signed?.totals?.vatMinor ?? 0n) + 1565n);
    } finally {
      await setRate(2200);
    }
  });

  it("checks order permissions and makes a new contact a customer without a deal", async () => {
    const { id, owner, milano } = first;
    const contact = await createContact(business, id, giulia, {
      kind: "person",
      name: "Order fixture",
      siteId: milano,
    });
    const statuses = await readContactStatuses(business, id, giulia);
    const status = async () => {
      const selected = await readContactStatus(business, id, giulia, contact);
      return statuses.find((row) => row.id === selected?.statusId)?.type;
    };
    expect(await status()).toBe("open");
    const quote = await chairs(first, giulia, "No deal", contact);
    await accept(quote);
    const reader = await member(first, "Reader", "read_only", milano);
    await expect(createOrder(business, id, reader, quote)).rejects.toBeInstanceOf(QuoteDeniedError);
    const writer = await member(first, "Writer", "read_only", milano);
    const role = randomUUID();
    await admin.query("insert into weft.roles(company_id,id,name) values ($1,$2,'Order writer')", [
      id,
      role,
    ]);
    await admin.query(
      `insert into weft.role_grants(company_id,role_id,resource,operation,fields,scope) values
      ($1,$2,'quote','read','{title,lines}','all'),($1,$2,'quote','update','{lines}','all')`,
      [id, role],
    );
    await setPersonRoles(business, id, owner, writer.id, [role]);
    const restricted = await actor(writer.id);
    expect((await readOrder(business, id, restricted, quote))?.canEdit).toBe(false);
    await expect(createOrder(business, id, restricted, quote)).rejects.toBeInstanceOf(
      QuoteDeniedError,
    );
    expect(await status()).toBe("open");
    const previous = await createOrder(business, id, giulia, quote);
    expect(await status()).toBe("customer");
    expect(await readOrder(business, id, reader, quote)).toMatchObject({
      id: previous,
      canEdit: false,
    });
    for (const person of [reader, luca]) {
      await expect(
        reviseOrder(business, id, person, quote, previous, {
          kind: "vendite.note",
          priceId: null,
          body: "Note",
          quantity: 1,
        }),
      ).rejects.toBeInstanceOf(QuoteDeniedError);
    }
    const deal = await createDeal(business, id, giulia, contact, "Permission test");
    const linked = await createQuote(business, id, giulia, contact, "Linked", deal);
    await addQuoteLine(business, id, giulia, linked, {
      kind: "vendite.note",
      priceId: null,
      body: "Delivery",
      quantity: 1,
    });
    await accept(linked);
    await expect(createOrder(business, id, restricted, linked)).rejects.toBeInstanceOf(
      QuoteDeniedError,
    );
    expect((await readOrder(business, id, giulia, linked))?.id).toBeNull();
  });

  async function expectIncomplete(id: string, problem: "empty" | "no_totals", code: string) {
    // Refuse before streaming, then bypass the pre-check with a ready receipt
    // to prove quote_accept also checks the draft under its lock.
    await expect(accept(id, giulia, Buffer.alloc(0))).rejects.toMatchObject({
      name: "QuoteIncompleteError",
      problem,
    });
    const upload = randomUUID();
    await withCompany(runtime, first.id, async (client) => {
      await client.query("select weft.quote_sheet_store($1,$2,$3,decode($4,'hex'),$5,$6)", [
        upload,
        id,
        giulia.id,
        sha,
        bytes.length,
        "application/pdf",
      ]);
      await client.query("select weft.quote_sheet_hold($1)", [upload]);
    });
    try {
      await expect(
        performAction(business, {
          companyId: first.id,
          actor: giulia,
          via: "web",
          action: "core.quote.accepted@1",
          target: { kind: "quote", id },
          input: { upload },
        }),
      ).rejects.toMatchObject({ cause: { code } });
      expect(
        (await admin.query("select status, signed_upload from weft.quotes where id=$1", [id]))
          .rows[0],
      ).toEqual({ status: "draft", signed_upload: null });
    } finally {
      await withCompany(runtime, first.id, (client) =>
        client.query("select weft.file_upload_drop($1)", [upload]),
      );
    }
  }

  it("refuses acceptance without lines", async () => {
    const id = await createQuote(business, first.id, giulia, hers, "Empty");
    await expectIncomplete(id, "empty", "P3901");
  });

  it("refuses acceptance without saved totals", async () => {
    const id = await createQuote(business, first.id, giulia, hers, "Legacy");
    await addQuoteLine(business, first.id, giulia, id, {
      kind: "vendite.note",
      priceId: null,
      body: "Delivery",
      quantity: 1,
    });
    // Match a text draft created before 0044.
    await admin.query("update weft.quotes set tax_snapshot=null where id=$1", [id]);
    await expectIncomplete(id, "no_totals", "P3902");
  });

  it("requires a real upload, audits its hash and freezes the revision and lines", async () => {
    const id = await chairs(first, giulia, "Signed", hers);
    await expect(
      openSignedSheet(business, first.id, giulia, "bad-id", root),
    ).resolves.toBeUndefined();
    await expect(accept(id, giulia, bytes, 10_000_000)).rejects.toMatchObject({
      problem: "too_big",
    });
    await expect(accept(id, giulia, Buffer.alloc(0))).rejects.toThrow();
    await expect(accept(id, luca)).rejects.toThrow();
    await expect(
      performAction(business, {
        companyId: first.id,
        actor: giulia,
        via: "web",
        action: "core.quote.accepted@1",
        target: { kind: "quote", id },
        input: { upload: randomUUID() },
      }),
    ).rejects.toThrow();
    await expect(
      admin.query("update weft.quotes set status = 'accepted' where id=$1", [id]),
    ).rejects.toMatchObject({ code: "22023" });
    await expect(
      admin.query(
        `update weft.quotes set status='accepted', signed_upload=gen_random_uuid(),
         signed_sha256=sha256('fake'), signed_size=4, signed_type='application/pdf',
         accepted_by=$2, accepted_at=now() where id=$1`,
        [id, giulia.id],
      ),
    ).rejects.toMatchObject({ code: "22023" });
    await accept(id);
    const facts = await admin.query(
      `select c.body->'previous' as receipt from weft.audit_facts f join weft.audit_content c on c.fact_id=f.id
       where f.target_id=$1 and f.action_id='core.quote.accepted' and f.outcome='succeeded'`,
      [id],
    );
    expect(facts.rows).toEqual([
      {
        receipt: [
          await numberOf(first, id),
          "1",
          expect.any(String),
          sha,
          String(bytes.length),
          "application/pdf",
        ],
      },
    ]);
    expect(
      (await listQuotes(business, first.id, giulia, hers)).find((q) => q.id === id),
    ).toMatchObject({ status: "accepted", canEdit: false });
    for (const sql of [
      "update weft.quotes set title=title where id=$1",
      "update weft.quotes set status='draft' where id=$1",
      "update weft.quotes set signed_sha256=sha256('changed') where id=$1",
      "delete from weft.quotes where id=$1",
      "update weft.quote_lines set body=body where quote_id=$1",
      "delete from weft.quote_lines where quote_id=$1",
    ])
      await expect(admin.query(sql, [id])).rejects.toMatchObject({ code: "22023" });
    for (const sql of [
      "truncate weft.quote_lines",
      "truncate weft.quote_prints, weft.quote_paper_editions",
      "truncate weft.quotes cascade",
    ]) {
      await expect(admin.query(sql)).rejects.toMatchObject({ code: "42501" });
    }
    await expect(reviseQuote(business, first.id, giulia, id)).rejects.toThrow();
    await expect(printQuote(business, first.id, giulia, id, "it", root)).rejects.toThrow(
      "use the signed sheet",
    );
    await sweepStoredFiles(jobs, first.id, root);
    expect(await openSignedSheet(business, first.id, luca, id, root)).toBeUndefined();
    expect(await openSignedSheet(business, second.id, second.owner, id, root)).toBeUndefined();
    const sheet = await openSignedSheet(business, first.id, giulia, id, root);
    if (!sheet) throw new Error("signed sheet missing");
    expect(await bytesOf(sheet.body)).toEqual(bytes);
  });

  it("rebinds a quote consumer and preserves the signed bytes, external lines, order and number", async () => {
    const { id, owner } = first;
    const reader = "com.example.review";
    const replacement = "com.example.documents";
    const card = (
      plugin: string,
      requiresCapabilities: Record<string, string>,
      providesCapabilities: Record<string, string>,
      lineKinds: unknown[] = [],
    ) =>
      JSON.stringify({
        format: 2,
        id: plugin,
        version: "1.0.0",
        publisher: "example",
        engines: { weft: ">=0.1.0 <1.0.0" },
        requiresCapabilities,
        providesCapabilities,
        events: { emits: [], subscribes: [] },
        data: { grants: [], export: false, search: [], adds: { recordTypes: [], lineKinds } },
        actions: [],
      });
    const install = (manifest: string) => installPlugin(business, id, owner, manifest);
    const change = (action: "enable" | "disable", plugin: string) =>
      changePlugin(business, id, owner, action, plugin);
    const bind = (plugin: string, cap: string) =>
      bindSalesProvider(business, id, owner, plugin, cap, root);
    expect(
      await install(
        await readFile(new URL("../fixtures/quote-review.manifest.json", import.meta.url), "utf8"),
      ),
    ).toEqual({
      answer: "installed",
    });
    expect(
      await install(
        card("com.example.workshop", {}, { "sales.quotes": "1" }, [
          {
            key: "workshop.fabric",
            schema: "./views/fabric.json",
            printable: true,
            capability: "sales.quotes",
            version: "1",
            itemRef: "text",
          },
        ]),
      ),
    ).toEqual({ answer: "installed" });
    expect(await install(card("com.example.incomplete", {}, { "sales.quotes": "1" }))).toEqual({
      answer: "installed",
    });
    const types = ["sales.quote", "sales.order"];
    const candidate = JSON.parse(
      card(replacement, {}, { "sales.quotes": "1", "sales.orders": "1" }),
    );
    candidate.data.adds.recordTypes = types;
    candidate.data.grants = types.map((resource) => ({
      resource,
      op: "read",
      fields: ["number", "lines"],
    }));
    expect(await install(JSON.stringify(candidate))).toEqual({ answer: "installed" });
    candidate.id = "com.example.partial";
    candidate.data.grants[0].fields = ["number"];
    expect(await install(JSON.stringify(candidate))).toEqual({ answer: "installed" });
    const quote = await chairs(first, giulia, "Fabric", hers);
    const line = await addQuoteLine(business, id, giulia, quote, {
      kind: "workshop.fabric",
      body: "Linen",
      priceId: null,
      quantity: 1,
    });
    await accept(quote);
    const order = await createOrder(business, id, giulia, quote);
    const before = await numberOf(first, quote);
    const resolve = () => resolveSalesProvider(business, id, owner, reader, "sales.quotes");
    const tab = async () =>
      (await pluginSlot(business, id, giulia, "contact.detail.tab")).some(
        (row) => row.plugin_id === reader,
      );
    expect(await tab()).toBe(true);
    expect(await resolve()).toBe(VENDITE_ID);
    expect(
      (await salesOptions(business, id, owner)).find((row) => row.plugin === VENDITE_ID)
        ?.dependants,
    ).toEqual([reader]);
    expect(await change("disable", VENDITE_ID)).toEqual({ answer: "disabled" });
    try {
      expect(await tab()).toBe(false);
      expect(await resolve()).toBeNull();
      expect(await change("enable", reader)).toEqual({ answer: "capability_missing" });
      expect(await bindSalesProvider(business, id, giulia, replacement, "sales.quotes", root)).toBe(
        "denied",
      );
      expect(
        await bindSalesProvider(
          business,
          id,
          owner,
          replacement,
          "sales.quotes",
          path.join(root, "absent"),
        ),
      ).toBe("incompatible");
      expect(await bind("com.example.partial", "sales.quotes")).toBe("incompatible");
      expect(await bind("com.example.incomplete", "sales.quotes")).toBe("incompatible");
      expect(await bind("com.example.workshop", "sales.quotes")).toBe("incompatible");
      expect(
        (
          await admin.query(
            "select from weft.audit_facts where company_id=$1 and action_id='core.plugin.bound' and outcome='failed'",
            [id],
          )
        ).rowCount,
      ).toBe(5);
      expect(await bind(replacement, "sales.quotes")).toBe("bound");
      expect(await venditeMenu(business, id, giulia)).toBe(true);
      const reconciliationError = vi.fn();
      expect(await reconcileVenditeMenu(business, id, giulia, reconciliationError)).toBe(true);
      expect(await reconcileVenditeMenu(business, id, owner, reconciliationError)).toBe(true);
      expect(reconciliationError).not.toHaveBeenCalled();
      expect(await venditeAccess(business, id, giulia)).toBe("replacement");
      expect((await readOrder(business, id, giulia, quote))?.canEdit).toBe(false);
      expect(await bind(replacement, "sales.orders")).toBe("bound");
      expect(await change("enable", reader)).toEqual({ answer: "enabled" });
      expect(await tab()).toBe(true);
      expect(await resolve()).toBe(replacement);
      const facts = await admin.query(
        "select action_id from weft.audit_facts where company_id=$1 and action_id in ('core.plugin.bound','core.plugin.suspended') and outcome='succeeded' order by action_id",
        [id],
      );
      expect(facts.rows.map((row) => row.action_id)).toEqual([
        "core.plugin.bound",
        "core.plugin.bound",
        "core.plugin.suspended",
      ]);
      expect(await numberOf(first, quote)).toBe(before);
      const saved = await readOrder(business, id, giulia, quote);
      expect(saved).toMatchObject({ id: order, canEdit: true });
      expect(saved?.document?.lines.some((row) => row.id === line && row.text === "Linen")).toBe(
        true,
      );
      const sheet = await openSignedSheet(business, id, giulia, quote, root);
      if (!sheet) throw new Error("Missing signed sheet");
      expect(await bytesOf(sheet.body)).toEqual(bytes);
      expect(await createQuote(business, id, giulia, hers, "Replacement")).toBeTruthy();
    } finally {
      await change("enable", VENDITE_ID);
      await bind(VENDITE_ID, "sales.quotes");
      await bind(VENDITE_ID, "sales.orders");
      await change("disable", reader);
    }
  });

  it("keeps the original sheet while Sales is off and refuses a damaged object", async () => {
    const id = await chairs(first, giulia, "Stored", hers);
    const draft = await chairs(first, giulia, "Still open", hers);
    const original = Buffer.from("%PDF-1.7\noriginal");
    await accept(id, giulia, original);
    const download = () => openSignedSheet(business, first.id, giulia, id, root);
    const off = async () => {
      await expect(accept(draft)).rejects.toBeInstanceOf(QuoteSalesOffError);
      const sheet = await download();
      if (!sheet) throw new Error("signed sheet missing");
      expect(await bytesOf(sheet.body)).toEqual(original);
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
      await changePlugin(business, first.id, first.owner, "enable", VENDITE_ID);
    }
    const hash = createHash("sha256").update(original).digest("hex");
    await writeFile(objectPath(first.id, hash), Buffer.alloc(original.length));
    expect(await download()).toBeUndefined();
    await expect(accept(draft, giulia, original)).rejects.toBeInstanceOf(FileStoreError);
  });

  it("refuses a merge that moves an accepted quote and allows the reverse direction", async () => {
    const { id: company, owner, milano } = first;
    const duplicate = () =>
      createContact(business, company, owner, {
        kind: "person",
        name: "Duplicate quote contact",
        siteId: milano,
      });
    const stays = await duplicate();
    const other = await duplicate();
    const quote = await chairs(first, owner, "Signed before merge", stays);
    await accept(quote, owner);
    const candidates = await readContactDuplicates(business, company, owner, other);
    expect(candidates.seen.find((row) => row.id === stays)).toMatchObject({
      canMerge: false,
      mergeProblem: "merge_accepted",
    });
    await expect(mergeContacts(business, company, owner, other, stays)).rejects.toMatchObject({
      problem: "merge_accepted",
    });
    expect(
      (
        await admin.query(
          "select from weft.audit_facts where action_id='core.contact.merged' and target_id=$1",
          [other],
        )
      ).rowCount,
    ).toBe(0);
    expect(
      (await readContactDuplicates(business, company, owner, stays)).seen.find(
        (row) => row.id === other,
      )?.canMerge,
    ).toBe(true);
    await mergeContacts(business, company, owner, stays, other);
    expect(
      (await listQuotes(business, company, owner, stays)).find((row) => row.id === quote)?.status,
    ).toBe("accepted");
    await unmergeContacts(business, company, owner, stays, other);
    const moved = await chairs(first, owner, "Signed after merge", other);
    await mergeContacts(business, company, owner, stays, other);
    await accept(moved, owner);
    await expect(unmergeContacts(business, company, owner, stays, other)).rejects.toMatchObject({
      problem: "merge",
    });
  });

  it("does not consume a signed upload as a contact attachment", async () => {
    const id = await chairs(first, giulia, "Reserved", hers);
    const upload = randomUUID();
    await withCompany(runtime, first.id, (client) =>
      client.query("select weft.quote_sheet_store($1,$2,$3,decode($4,'hex'),$5,$6)", [
        upload,
        id,
        giulia.id,
        sha,
        bytes.length,
        "application/pdf",
      ]),
    );
    try {
      await expect(
        performAction(business, {
          companyId: first.id,
          actor: first.owner,
          via: "web",
          action: "core.contact.file_added@1",
          target: { kind: "contact", id: hers },
          input: { file: randomUUID(), upload, displayName: "signed.pdf" },
        }),
      ).rejects.toMatchObject({ cause: { code: "22023" } });
      expect(
        (await admin.query("select from weft.file_uploads where id=$1", [upload])).rowCount,
      ).toBe(1);
    } finally {
      await withCompany(runtime, first.id, (client) =>
        client.query("select weft.file_upload_drop($1)", [upload]),
      );
    }
  });

  it("serialises acceptance and revision on the same draft", async () => {
    const id = await chairs(first, giulia, "Concurrent", hers);
    const prepare = (quote: string) =>
      preparePaperFixture(
        runtime,
        business,
        first.id,
        giulia,
        quote,
        upload(bytes),
        "multipart/form-data; boundary=sheet",
        root,
      );
    const finish = await prepare(id);
    const blocker = await admin.connect();
    const { pid } = (await blocker.query("select pg_backend_pid() as pid")).rows[0];
    try {
      // Hold the status change made by revision uncommitted. The pre-check
      // still sees a draft, so acceptance must reach FOR UPDATE and wait.
      await blocker.query("begin");
      await blocker.query("update weft.quotes set status='superseded' where id=$1", [id]);
      const refused = finish().catch((error) => error);
      await waitingBehind(pid, "select weft.quote_review(%");
      await blocker.query("commit");
      expect(await refused).toBeInstanceOf(QuoteInputError);

      // Pause acceptance inside quote_fixed, after it locks the quote and
      // while the receipt's deletion waits to queue the hash for cleanup.
      const current = await chairs(first, giulia, "Accept first", hers);
      const finishCurrent = await prepare(current);
      await blocker.query("begin");
      await blocker.query("lock weft.file_byte_drops in access exclusive mode");
      const accepted = finishCurrent().catch((error) => error);
      const accepting = await waitingBehind(pid, "select weft.quote_accept(%");
      const inserted = admin
        .query(
          `insert into weft.quote_lines
        (company_id,id,quote_id,position,kind,body,quantity)
        values ($1,gen_random_uuid(),$2,2,'vendite.note','Late line',1)`,
          [first.id, current],
        )
        .catch((error) => error);
      await waitingBehind(accepting, "insert into weft.quote_lines%");
      const revision = reviseQuote(business, first.id, giulia, current).catch((error) => error);
      await waitingBehind(accepting, "select weft.%");
      await blocker.query("commit");
      expect(await accepted).toBeUndefined();
      expect(await inserted).toMatchObject({ code: "22023" });
      expect(await revision).toBeInstanceOf(QuoteInputError);
      expect(
        (await admin.query("select from weft.quote_lines where quote_id=$1", [current])).rowCount,
      ).toBe(1);
    } finally {
      await blocker.query("rollback");
      blocker.release();
    }
  }, 30000);
});

describe("approved editions", () => {
  const pair = { terms: "Sample A", termsVersion: "T1", privacy: "Sample B", privacyVersion: "P1" };
  const scope = { operation: "scope", counter: 0, kinds: ["vendite.product"] } as const;
  const boundary = "multipart/form-data; boundary=sheet";

  it("waits for the first scope without settings before publication, reuse and paper acceptance", async () => {
    const shop = await company("New studio", "scope@example.test");
    const at = [business, shop.id, shop.owner] as const;
    const q = await chairs(shop, shop.owner);
    const original = await printQuote(...at, q, "it", root);
    const pending = randomUUID();
    await asViewer(...at, (client) =>
      client.query("select * from weft.quote_print_reserve($1,$2,sha256('pending'),42,'it',2)", [
        q,
        pending,
      ]),
    );
    const publish = (print: string) =>
      performAction(business, {
        companyId: shop.id,
        actor: shop.owner,
        via: "web",
        action: "core.quote.printed@1",
        target: { kind: "quote", id: q },
        input: { print },
      });
    const finish = await preparePaperFixture(
      runtime,
      ...at,
      q,
      upload(Buffer.from("%PDF-1.7\nsample")),
      boundary,
      root,
    );
    const pause = await admin.connect();
    try {
      await pause.query("begin");
      const pid = (await pause.query("select pg_backend_pid() as pid")).rows[0].pid;
      await pause.query("lock weft.quote_edition_decisions in share mode");
      const creating = changeQuoteEditions(...at, scope);
      const writer = await waitingBehind(pid, "select weft.quote_edition_change(%");
      const results = Promise.allSettled([publish(pending), publish(original.id), finish()]);
      await waitingBehind(writer, "select weft.quote_review(%");
      await vi.waitFor(
        async () => {
          const calls = await admin.query(
            `select pid from pg_stat_activity where datname=current_database()
          and query like 'select weft.quote_print_publish(%' and $1=any(pg_blocking_pids(pid))`,
            [writer],
          );
          expect(calls.rowCount).toBe(2);
        },
        { timeout: 5000 },
      );
      await pause.query("commit");
      await creating;
      expect(await results).toMatchObject([
        { status: "rejected", reason: { cause: { code: "P3945" } } },
        { status: "rejected", reason: { cause: { code: "P3945" } } },
        { status: "rejected", reason: expect.any(QuoteReprintRequiredError) },
      ]);
      expect(
        (
          await admin.query(
            `select status,accepted_at,
        (select count(*)::int from weft.file_uploads where signed_quote=$1) as receipts,
        (select count(*)::int from weft.quote_prints where quote_id=$1 and published_at is not null) as prints,
        (select reprinted_at from weft.quote_prints where id=$2) as reused
        from weft.quotes where id=$1`,
            [q, original.id],
          )
        ).rows[0],
      ).toEqual({ status: "draft", accepted_at: null, receipts: 0, prints: 1, reused: null });
    } finally {
      await pause.query("rollback");
      pause.release();
      await asViewer(...at, (client) =>
        client.query("select weft.quote_print_abandon($1)", [pending]),
      );
    }
  }, 30000);

  it("binds the chosen bilingual sheet to the source and a fresh approval", async () => {
    const shop = await company("Sample shop", "edition@example.test");
    const at = [business, shop.id, shop.owner] as const;
    const q = await chairs(shop, shop.owner);
    const print = (lang: "it" | "en" = "it") => printQuote(...at, q, lang, root);
    const sheet = Buffer.from("%PDF-1.7\nsample");
    const accept = (choice?: string, confirm = choice) =>
      acceptQuoteFixture(runtime, ...at, q, upload(sheet, choice, confirm), boundary, root);
    const original = await print();
    expect(await readQuoteEditions(...at)).toBeNull();
    await expect(
      changeQuoteEditions(...at, { ...scope, kinds: ["unknown.kind"] }),
    ).rejects.toThrow();
    const competing = await Promise.allSettled([
      changeQuoteEditions(...at, scope),
      changeQuoteEditions(...at, scope),
    ]);
    expect(competing.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await readQuoteEditions(...at)).toMatchObject({ counter: 1, it: null, en: null });
    expect(await readQuoteEditions(business, second.id, second.owner)).toBeNull();
    await expect(print()).rejects.toBeInstanceOf(QuoteTextsMissingError);
    await expect(accept()).rejects.toBeInstanceOf(QuoteReprintRequiredError);
    const approve = async (locale: "it" | "en") => {
      const current = await readQuoteEditions(...at);
      if (!current) throw new Error("Missing scope");
      return changeQuoteEditions(...at, {
        operation: "approve",
        locale,
        counter: current.counter,
        expected: current[locale],
        reviewed: pair,
      });
    };
    const save = (patch: object = {}) =>
      changePrintSettings(...at, { companyDetails: "", ...pair, ...patch });
    await save();
    await expect(print()).rejects.toBeInstanceOf(QuoteTextsMissingError);
    await expect(approve("en")).rejects.toThrow();
    const first = await approve("it");
    await expect(print("en")).rejects.toBeInstanceOf(QuoteTextsMissingError);
    await expect(
      asViewer(...at, (client) =>
        client.query("select * from weft.quote_print_reserve($1,$2,sha256('sample'),42,'it',2)", [
          q,
          randomUUID(),
        ]),
      ),
    ).rejects.toMatchObject({ code: "P3945" });
    const old = await print();
    expect((await print()).id).toBe(old.id);
    await save({ english: pair });
    expect((await readQuoteEditions(...at))?.it).toBe(first.it);
    await approve("en");
    const english = await print("en");
    await expect(accept()).rejects.toBeInstanceOf(QuotePrintChoiceError);
    await expect(accept(old.id, english.id)).rejects.toBeInstanceOf(QuotePrintChoiceError);
    await expect(accept(original.id)).rejects.toBeInstanceOf(QuoteReprintRequiredError);
    await save({ english: pair, privacy: "Sample B!" });
    await expect(accept(old.id)).rejects.toBeInstanceOf(QuoteReprintRequiredError);
    await save({ english: pair });
    await expect(print()).rejects.toBeInstanceOf(QuoteTextsMissingError);
    const renewed = await approve("it");
    expect(renewed.it).not.toBe(first.it);
    const fresh = await print();
    expect(fresh.sha256).not.toBe(old.sha256);
    await expect(accept(old.id)).rejects.toBeInstanceOf(QuoteReprintRequiredError);
    const choices = await signedPrintChoices(...at, q);
    expect(choices.find((c) => c.id === old.id)).toMatchObject({ stale: true });
    const reference = choices.find((c) => c.id === fresh.id)?.reference;
    expect(reference).toContain(renewed.it);
    const file = await openQuotePrintDownload(...at, q, fresh.id, root);
    if (!file || !reference) throw new Error("Missing protected print");
    const pdf = readPrintedText(await bytesOf(file.body), await loadPrintFonts());
    expect(
      pdf.runs
        .map((run) => run.text)
        .join("")
        .replaceAll(" ", ""),
    ).toContain(reference.replaceAll(" ", ""));
    const prepared = await asViewer(...at, (client) =>
      client.query("select weft.quote_print_prepare($1,'it')->'edition' as edition", [q]),
    );
    const { terms, ...extras } = pair;
    await expect(
      asViewer(...at, (client) =>
        client.query(
          "select * from weft.quote_print_reserve_bound($1,$2,decode($3,'hex'),$4,'it',3,$5,$6,$7)",
          [
            q,
            randomUUID(),
            fresh.sha256,
            fresh.byteSize + 1,
            terms,
            extras,
            prepared.rows[0].edition,
          ],
        ),
      ),
    ).rejects.toMatchObject({ code: "P3945" });
    await addQuoteLine(...at, q, {
      kind: "vendite.note",
      priceId: null,
      body: "Extra line",
      quantity: 1,
    });
    await expect(accept(fresh.id)).rejects.toBeInstanceOf(QuoteReprintRequiredError);
    const chosen = await print();
    await print("en");
    await accept(chosen.id);
    const evidence = await admin.query(
      "select print_id,locale,approval from weft.quote_paper_editions where quote_id=$1",
      [q],
    );
    expect(evidence.rows).toEqual([{ print_id: chosen.id, locale: "it", approval: renewed.it }]);
    await save({ terms: "Changed" });
    const stored = await openSignedSheet(...at, q, root);
    if (!stored) throw new Error("Missing original");
    expect(await bytesOf(stored.body)).toEqual(sheet);
    await expect(print()).rejects.toThrow("use the signed sheet");
    await expect(
      admin.query("delete from weft.quote_paper_editions where quote_id=$1", [q]),
    ).rejects.toMatchObject({ code: "22023" });
    await expect(
      admin.query("delete from weft.quote_edition_decisions where company_id=$1", [shop.id]),
    ).rejects.toMatchObject({ code: "22023" });

    // An open sale blocks erasure. Finish the order before requesting review.
    const revision = await createOrder(...at, q);
    const payments = await readPayments(...at, q);
    if (!payments?.total) throw new Error("Missing order total");
    await postPayment(...at, q, randomUUID(), {
      kind: "receipt",
      revision,
      amount: String(payments.total),
      account: null,
      means: "card",
      paidOn: "2025-05-01",
      confirmed: true,
    });
    expect(await personRights(...at, shop.anna, "erase")).toMatchObject({ review: true });
    const sale = (await openPurposeErasures(...at))
      .find((entry) => entry.subject_id === shop.anna && entry.purpose === "*")
      ?.items.find((item) => item.kind === "sale");
    if (!sale) throw new Error("Missing sale review");
    expect(await decidePurposeItem(...at, sale.id, "keep", "Retention")).toBe(true);
    const retained = () =>
      admin.query(
        "select print_id from weft.quote_paper_editions where company_id=$1 and quote_id=$2",
        [shop.id, q],
      );
    expect((await retained()).rows).toEqual([{ print_id: chosen.id }]);
    expect(await decidePurposeItem(...at, sale.id, "erase", null)).toBe(true);
    expect((await retained()).rows).toEqual([]);
    expect(
      (
        await admin.query(
          "select id from weft.quote_edition_decisions where company_id=$1 and id=$2",
          [shop.id, renewed.it],
        )
      ).rows,
    ).toEqual([{ id: renewed.it }]);
  }, 60000);

  it("refuses incomplete or unreviewed pairs and never narrows a scope", async () => {
    const shop = await company("Sample studio", "reviews@example.test");
    const at = [business, shop.id, shop.owner] as const;
    const q = await chairs(shop, shop.owner);
    const print = () => printQuote(...at, q, "it", root);
    const profile = await changeQuoteEditions(...at, scope);
    const approve = {
      operation: "approve",
      locale: "it",
      expected: null,
      counter: profile.counter,
      reviewed: pair,
    } as const;
    for (const patch of [
      { termsVersion: "DRAFT" },
      { privacyVersion: "draft" },
      { terms: "Sample A!" },
      { termsVersion: "" },
      { privacyVersion: "" },
      { terms: "", termsVersion: "" },
      { privacy: "", privacyVersion: "" },
    ]) {
      await changePrintSettings(...at, { companyDetails: "", ...pair, ...patch });
      await expect(changeQuoteEditions(...at, approve)).rejects.toThrow();
      await expect(print()).rejects.toBeInstanceOf(QuoteTextsMissingError);
    }
    await changePrintSettings(...at, { companyDetails: "", ...pair });
    const approved = await changeQuoteEditions(...at, approve);
    await expect(
      changeQuoteEditions(...at, { ...approve, counter: approved.counter }),
    ).rejects.toThrow();
    const extended = await changeQuoteEditions(...at, {
      ...scope,
      counter: approved.counter,
      kinds: ["vendite.note", "vendite.product"],
    });
    expect(extended).toMatchObject({ scope: 2, it: null, en: null });
    await expect(
      changeQuoteEditions(...at, { ...scope, counter: extended.counter }),
    ).rejects.toThrow();
    await expect(print()).rejects.toBeInstanceOf(QuoteTextsMissingError);
  }, 60000);
});

describe("paper review", () => {
  const form = "multipart/form-data; boundary=sheet";
  it("serves both real pages in order and seals just the completed comparison", async () => {
    const shop = await company("Invoice desk", "desk@example.test");
    const viewer = [business, shop.id, shop.owner] as const;
    const quote = await chairs(shop, shop.owner, "Furniture");
    const ctx = { pool: business, companyId: shop.id, actor: shop.owner, quote, root };
    const print = async () => {
      const row = await printQuote(...viewer, quote, "en", root);
      return { ...row, bytes: await readFile(objectPath(shop.id, row.sha256)) };
    };
    const short = await print();
    const clauses = "Delivery at the agreed address. ".repeat(310);
    await changePrintSettings(...viewer, { companyDetails: "", terms: clauses });
    const reference = await print();
    await changePrintSettings(...viewer, {
      companyDetails: "",
      terms: clauses.replace("agreed", "second"),
    });
    const received = await print();
    const start = (bytes: Buffer, id = reference.id) =>
      startPaperReview(ctx, runtime, id, upload(bytes), form);
    const pages = await reviewPageCount(reference.bytes, "application/pdf");
    expect(pages).toBeGreaterThan(1);
    expect(await start(short.bytes)).toEqual({ pages, scans: 1 });
    await expect(start(Buffer.from("%PDF-corrupt"))).rejects.toMatchObject({
      problem: "malformed",
    });
    const repeated = new PDFDocument({ autoFirstPage: false });
    const chunks: Buffer[] = [];
    repeated.on("data", (chunk) => chunks.push(chunk));
    const done = new Promise<void>((resolve) => repeated.on("end", resolve));
    for (let i = 0; i < pages; i++) repeated.addPage().text("Same scanned page");
    repeated.end();
    await done;
    const duplicate = await start(Buffer.concat(chunks));
    if (!("turn" in duplicate)) throw new Error("Missing first page");
    const warning = await movePaperReview(ctx, "next", duplicate.turn);
    expect(warning).toMatchObject({ repeated: 1 });
    await expect(movePaperReview(ctx, "next", warning.turn)).rejects.toThrow();
    const first = await start(received.bytes);
    expect(first).toMatchObject({
      confirmed: 0,
      pages,
      scan: received.sha256,
      left: await reviewPage(reference.bytes, "application/pdf", 1),
      right: await reviewPage(received.bytes, "application/pdf", 1),
    });
    if (!("turn" in first)) throw new Error("Missing first page");
    expect(first.scan).not.toBe(reference.sha256);
    const next = (turn: string) => movePaperReview(ctx, "next", turn);
    const accept = (turn: string) => finishPaperReview(ctx, turn, reference.id, true);
    await expect(accept(first.turn)).rejects.toThrow();
    await expect(movePaperReview(ctx, "back", first.turn)).rejects.toThrow();
    const second = await next(first.turn);
    expect(second).toMatchObject({
      confirmed: 1,
      left: await reviewPage(reference.bytes, "application/pdf", 2),
      right: await reviewPage(received.bytes, "application/pdf", 2),
    });
    await expect(next(first.turn)).rejects.toThrow();
    await resetPaperReview(ctx);
    await expect(next(second.turn)).rejects.toThrow();
    const completed = async (bytes: Buffer) => {
      const initial = await start(bytes);
      if (!("turn" in initial)) throw new Error("Missing turn");
      let turn = initial.turn;
      for (let i = 1; i <= pages; i++) {
        const pair = await next(turn);
        expect(pair.confirmed).toBe(i);
        turn = pair.turn;
      }
      return turn;
    };
    const old = await completed(received.bytes);
    await expect(start(Buffer.from("%PDF-unreadable"))).rejects.toThrow();
    await expect(accept(old)).rejects.toThrow();
    const summary = await completed(reference.bytes);
    await expect(finishPaperReview(ctx, summary, reference.id, false)).rejects.toThrow();
    await expect(finishPaperReview(ctx, summary, short.id, true)).rejects.toThrow();
    await expect(next(summary)).rejects.toThrow();
    const reopened = await movePaperReview(ctx, "back", summary);
    expect(reopened.confirmed).toBe(pages - 1);
    await expect(accept(summary)).rejects.toThrow();
    const final = await next(reopened.turn);
    await expect(
      finishPaperReview({ ...ctx, actor: giulia }, final.turn, reference.id, true),
    ).rejects.toThrow();
    await Promise.all([accept(final.turn), accept(final.turn)]);
    const proof = await admin.query(
      "select print_id,scan_hash,confirmed from weft.quote_sheet_reviews where quote_id=$1 and accepted_at is not null",
      [quote],
    );
    expect(proof.rows).toEqual([
      { print_id: reference.id, scan_hash: Buffer.from(reference.sha256, "hex"), confirmed: pages },
    ]);
    expect((await readOrder(...viewer, quote))?.id).toBeNull();
    await expect(
      admin.query("delete from weft.quote_sheet_reviews where quote_id=$1", [quote]),
    ).rejects.toMatchObject({ code: "22023" });
  });

  it("rejects replaced, expired, changed and damaged sheets even at the last step", async () => {
    const quote = await chairs(first, first.owner);
    const viewer = [business, first.id, first.owner] as const;
    const ctx = { pool: business, companyId: first.id, actor: first.owner, quote, root };
    const print = await printQuote(...viewer, quote, "it", root);
    const original = await readFile(objectPath(first.id, print.sha256));
    const jpeg = Buffer.from(
      (await reviewPage(original, "application/pdf", 1)).split(",")[1]!,
      "base64",
    );
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    const summary = async (bytes: Buffer) => {
      const pair = await startPaperReview(ctx, runtime, print.id, upload(bytes), form);
      if (!("turn" in pair)) throw new Error("Missing pair");
      return (await movePaperReview(ctx, "next", pair.turn)).turn;
    };
    const finish = (turn: string) => finishPaperReview(ctx, turn, print.id, true);
    const old = await summary(png);
    const replacement = await summary(jpeg);
    await expect(finish(old)).rejects.toThrow();
    await admin.query("update weft.quote_sheet_reviews set expires=now() where quote_id=$1", [
      quote,
    ]);
    await expect(finish(replacement)).rejects.toThrow();
    const changed = await summary(jpeg);
    await admin.query("update weft.quote_lines set body='Edited' where quote_id=$1", [quote]);
    await expect(finish(changed)).rejects.toThrow();
    const damaged = await summary(jpeg);
    const location = objectPath(first.id, createHash("sha256").update(jpeg).digest("hex"));
    await writeFile(location, Buffer.alloc(jpeg.length));
    await expect(finish(damaged)).rejects.toThrow();
    expect(
      (await admin.query("select status from weft.quotes where id=$1", [quote])).rows[0].status,
    ).toBe("draft");
    await writeFile(location, jpeg);
    await finish(damaged);
    const signed = await openSignedSheet(...viewer, quote, root);
    expect(await bytesOf(signed!.body)).toEqual(jpeg);
  });
});
