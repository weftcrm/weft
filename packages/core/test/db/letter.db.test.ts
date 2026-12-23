// SPDX-License-Identifier: AGPL-3.0-only
// Cover letter and supplier share (S103). Duration, open counts and the closed
// field list are owner settings. A free-text decision is bound to that text
// and that quote revision. Visit does not consume an open. Only a confirmed
// download counts. A resume of the same download does not count twice.
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, type MockInstance, vi } from "vitest";
import {
  addQuoteLine,
  approveQuoteLetter,
  BUSINESS_ROLE,
  cancelQuote,
  changeShareSettings,
  createContact,
  createOwner,
  createPriceList,
  createProduct,
  createQuote,
  createSite,
  createVariant,
  decideShareText,
  defaultShareFields,
  installOfficialPlugin,
  issueInstallCode,
  issueQuoteShare,
  listPrices,
  listShareFreeTexts,
  loadPrintFonts,
  openShareDownload,
  type PersonActor,
  personRights,
  previewQuoteShare,
  printQuoteLetter,
  QuoteInputError,
  RUNTIME_ROLE,
  readPrintedText,
  readQuoteLetter,
  readQuoteShare,
  readShareSettings,
  reviseQuote,
  revokeQuoteShare,
  SHARE_FILE_NAME,
  saveQuoteLetter,
  selectRegime,
  sendQuoteLetter,
  setPrice,
  VENDITE_ID,
  withCompany,
} from "../../src/index.ts";
import * as gate from "../../src/plugin-runner/gate.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";

const passwordHash = async () => "hash-of-a-fixture-password";
const CHAIR = "Sedia in faggio";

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
let barrier: MockInstance<typeof gate.targetBarrierStatus>;

async function actor(id: string): Promise<PersonActor> {
  return {
    kind: "user",
    id,
    credential: { kind: "web" as const, session: await openFullSession(database, id) },
  };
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

async function chairs(target: Company, title = "Due sedie"): Promise<string> {
  const quote = await createQuote(business, target.id, target.owner, target.anna, title);
  await addQuoteLine(business, target.id, target.owner, quote, {
    kind: "vendite.product",
    priceId: target.priceId,
    category: "standard",
    body: CHAIR,
    quantity: 2,
  });
  return quote;
}

async function decideAll(quote: string): Promise<void> {
  const listed = await listShareFreeTexts(business, first.id, first.owner, quote);
  if (!listed) throw new Error("free texts missing");
  for (const item of listed.texts) {
    await decideShareText(business, first.id, first.owner, quote, {
      hash: item.hash,
      choice: "include",
    });
  }
}

async function bytesOf(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const part of stream as unknown as AsyncIterable<Uint8Array>) {
    parts.push(Buffer.from(part));
  }
  return Buffer.concat(parts);
}

function printed(bytes: Buffer, fonts: Awaited<ReturnType<typeof loadPrintFonts>>): string {
  return readPrintedText(bytes, fonts)
    .runs.map((run) => run.text)
    .join("\n");
}

function tokenOf(url: string): { asset: string; token: string } {
  const parsed = new URL(url, "https://weft.example.test");
  const asset = parsed.searchParams.get("file") ?? "";
  const token = parsed.hash.slice(1);
  return { asset, token };
}

const closing: Promise<void>[] = [];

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
  admin = pool(database.adminUrl, 10);
  await admin.query("drop index weft.companies_one_company");
  barrier = vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  first = await company("Bottega Esempio", "marco@example.test");
}, 120_000);

afterAll(async () => {
  barrier?.mockRestore();
  await admin?.end();
  await business?.end();
  await runtime?.end();
  await Promise.all(closing);
  await database?.drop();
});

describe("cover letter", () => {
  it("saves, approves and prints a handwritten letter bound to that revision", async () => {
    const quote = await chairs(first, "Lettera");
    const saved = await saveQuoteLetter(
      business,
      first.id,
      first.owner,
      quote,
      "Gentile fornitore,\nin allegato il preventivo.",
    );
    expect(saved).toMatchObject({ approved: false, sent: false, state: "draft" });
    const approved = await approveQuoteLetter(business, first.id, first.owner, quote);
    expect(approved.approved).toBe(true);
    const printedLetter = await printQuoteLetter(business, first.id, first.owner, quote);
    expect(printedLetter.fileName).toBe(SHARE_FILE_NAME);
    const fonts = await loadPrintFonts();
    const text = printed(printedLetter.bytes, fonts);
    expect(text).toContain("Bottega Esempio");
    expect(text).toContain("Gentile fornitore,");
    expect(text).not.toContain("12000");
    expect(text).not.toContain("Anna Bianchi");
    await expect(printQuoteLetter(business, first.id, first.owner, quote)).resolves.toMatchObject({
      fileName: SHARE_FILE_NAME,
    });
    const changed = await saveQuoteLetter(
      business,
      first.id,
      first.owner,
      quote,
      "Testo nuovo dopo l'approvazione.",
    );
    expect(changed.approved).toBe(false);
    await expect(printQuoteLetter(business, first.id, first.owner, quote)).rejects.toBeInstanceOf(
      QuoteInputError,
    );
  });

  it("refuses to print a letter that is not approved", async () => {
    const quote = await chairs(first, "Senza approvazione");
    await saveQuoteLetter(business, first.id, first.owner, quote, "Bozza.");
    await expect(printQuoteLetter(business, first.id, first.owner, quote)).rejects.toBeInstanceOf(
      QuoteInputError,
    );
  });

  it("refuses to send a letter when the contact has no conversation", async () => {
    const quote = await chairs(first, "Senza conversazione");
    await saveQuoteLetter(business, first.id, first.owner, quote, "Testo da inviare.");
    await approveQuoteLetter(business, first.id, first.owner, quote);
    await expect(sendQuoteLetter(business, first.id, first.owner, quote)).rejects.toBeInstanceOf(
      QuoteInputError,
    );
    const letter = await readQuoteLetter(business, first.id, first.owner, quote);
    expect(letter?.state).toBe("approved");
    expect(letter?.approved).toBe(true);
  });
});

describe("supplier share settings", () => {
  it("starts with thirty minutes, three opens and the closed field list", async () => {
    const settings = await readShareSettings(business, first.id, first.owner);
    expect(settings).toMatchObject({
      seconds: 1800,
      maxOpens: 3,
      warningAck: false,
      fields: defaultShareFields(),
    });
  });

  it("refuses an unknown field key and an off field without the owner warning", async () => {
    await expect(
      changeShareSettings(business, first.id, first.owner, {
        seconds: 1800,
        opens: 3,
        fields: { extra: true },
        warning: false,
      }),
    ).rejects.toBeInstanceOf(QuoteInputError);
    await expect(
      changeShareSettings(business, first.id, first.owner, {
        seconds: 1800,
        opens: 3,
        fields: { customer_name: true },
        warning: false,
      }),
    ).rejects.toBeInstanceOf(QuoteInputError);
    const saved = await changeShareSettings(business, first.id, first.owner, {
      seconds: 1800,
      opens: 3,
      fields: { customer_name: true },
      warning: true,
    });
    expect(saved.fields.customer_name).toBe(true);
    expect(saved.warningAck).toBe(true);
    await changeShareSettings(business, first.id, first.owner, {
      seconds: 1800,
      opens: 3,
      fields: defaultShareFields(),
      warning: false,
    });
  });

  it("refuses a duration or an open count past the owner caps", async () => {
    await expect(
      changeShareSettings(business, first.id, first.owner, {
        seconds: 604801,
        opens: 3,
        fields: defaultShareFields(),
        warning: false,
      }),
    ).rejects.toBeInstanceOf(QuoteInputError);
    await expect(
      changeShareSettings(business, first.id, first.owner, {
        seconds: 1800,
        opens: 11,
        fields: defaultShareFields(),
        warning: false,
      }),
    ).rejects.toBeInstanceOf(QuoteInputError);
  });
});

describe("supplier document", () => {
  it("refuses generation until every free text of that revision is decided", async () => {
    const quote = await chairs(first, "Testi liberi");
    await expect(issueQuoteShare(business, first.id, first.owner, quote)).rejects.toBeInstanceOf(
      QuoteInputError,
    );
    const listed = await listShareFreeTexts(business, first.id, first.owner, quote);
    expect(listed?.texts.map((item) => item.original)).toEqual(["Testi liberi", CHAIR]);
    expect(listed?.texts.every((item) => item.choice === null)).toBe(true);
  });

  it("lists a repeated line body once, because the decision is bound to that text", async () => {
    const quote = await chairs(first, "Due sedie");
    await addQuoteLine(business, first.id, first.owner, quote, {
      kind: "vendite.product",
      priceId: first.priceId,
      category: "standard",
      body: CHAIR,
      quantity: 2,
    });
    await addQuoteLine(business, first.id, first.owner, quote, {
      kind: "vendite.note",
      priceId: null,
      body: "Nota a mano",
      quantity: 1,
    });
    const listed = await listShareFreeTexts(business, first.id, first.owner, quote);
    expect(listed?.texts.map((item) => item.original)).toEqual(["Due sedie", CHAIR, "Nota a mano"]);
  });

  it("issues one file, preview does not consume, a confirmed download counts once", async () => {
    const quote = await chairs(first, "Due sedie");
    await decideAll(quote);
    const issued = await issueQuoteShare(business, first.id, first.owner, quote);
    expect(issued.url).toMatch(/^\/files\/s\?file=[0-9a-f-]{36}#[A-Za-z0-9_-]{43}$/);
    expect(issued.seconds).toBe(1800);
    const { asset, token } = tokenOf(issued.url);
    const preview = await previewQuoteShare(business, first.id, asset, token);
    expect(preview).toMatchObject({ company: "Bottega Esempio", fileName: SHARE_FILE_NAME });
    const afterPreview = await readQuoteShare(business, first.id, first.owner, quote);
    expect(afterPreview?.opensUsed).toBe(0);
    expect(afterPreview?.live).toBe(true);
    const download = randomUUID();
    const opened = await openShareDownload(business, first.id, asset, token, download);
    if (opened === undefined) throw new Error("the share cannot be downloaded");
    const bytes = await bytesOf(opened.body);
    expect(opened.displayName).toBe(SHARE_FILE_NAME);
    expect(bytes.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    const fonts = await loadPrintFonts();
    const text = printed(bytes, fonts);
    expect(text).toContain("Bottega Esempio");
    expect(text).toContain(CHAIR);
    expect(text).not.toContain("Anna Bianchi");
    expect(text).not.toContain("12000");
    expect(text).not.toContain("120,00");
    const afterFirst = await readQuoteShare(business, first.id, first.owner, quote);
    expect(afterFirst?.opensUsed).toBe(1);
    const resumed = await openShareDownload(business, first.id, asset, token, download);
    if (resumed === undefined) throw new Error("the same download cannot resume");
    expect(await bytesOf(resumed.body)).toEqual(bytes);
    const afterResume = await readQuoteShare(business, first.id, first.owner, quote);
    expect(afterResume?.opensUsed).toBe(1);
    expect(await previewQuoteShare(business, first.id, asset, "x".repeat(43))).toBeNull();
    expect(await previewQuoteShare(business, first.id, randomUUID(), token)).toBeNull();
    const second = await openShareDownload(business, first.id, asset, token, randomUUID());
    if (second === undefined) throw new Error("the second download cannot open");
    await bytesOf(second.body);
    const third = await openShareDownload(business, first.id, asset, token, randomUUID());
    if (third === undefined) throw new Error("the third download cannot open");
    await bytesOf(third.body);
    expect(await openShareDownload(business, first.id, asset, token, randomUUID())).toBeUndefined();
    const afterCap = await readQuoteShare(business, first.id, first.owner, quote);
    expect(afterCap?.opensUsed).toBe(3);
  });

  it("does not let concurrent confirmed downloads pass the open cap", async () => {
    const quote = await chairs(first, "Aperture concorrenti");
    await decideAll(quote);
    const issued = await issueQuoteShare(business, first.id, first.owner, quote);
    const { asset, token } = tokenOf(issued.url);
    const opened = await Promise.all(
      [0, 1, 2, 3].map(() => openShareDownload(business, first.id, asset, token, randomUUID())),
    );
    const ok = opened.filter((row) => row !== undefined);
    expect(ok).toHaveLength(3);
    await Promise.all(ok.map((row) => bytesOf(row.body)));
    const share = await readQuoteShare(business, first.id, first.owner, quote);
    expect(share?.opensUsed).toBe(3);
  });

  it("includes the customer name only after the owner enables that field", async () => {
    const quote = await chairs(first, "Nome cliente");
    await decideAll(quote);
    await changeShareSettings(business, first.id, first.owner, {
      seconds: 1800,
      opens: 3,
      fields: { customer_name: true },
      warning: true,
    });
    const issued = await issueQuoteShare(business, first.id, first.owner, quote);
    const { asset, token } = tokenOf(issued.url);
    const opened = await openShareDownload(business, first.id, asset, token, randomUUID());
    if (opened === undefined) throw new Error("the named share cannot be downloaded");
    const fonts = await loadPrintFonts();
    const text = printed(await bytesOf(opened.body), fonts);
    expect(text).toContain("Anna Bianchi");
    expect(text).not.toContain("12000");
    await changeShareSettings(business, first.id, first.owner, {
      seconds: 1800,
      opens: 3,
      fields: defaultShareFields(),
      warning: false,
    });
  });

  it("refuses a new revision until its free texts are decided again", async () => {
    const quote = await chairs(first, "Revisione");
    await decideAll(quote);
    const next = await reviseQuote(business, first.id, first.owner, quote);
    await expect(issueQuoteShare(business, first.id, first.owner, next)).rejects.toBeInstanceOf(
      QuoteInputError,
    );
    await decideAll(next);
    const issued = await issueQuoteShare(business, first.id, first.owner, next);
    expect(issued.url).toMatch(/^\/files\/s\?file=[0-9a-f-]{36}#[A-Za-z0-9_-]{43}$/);
  });

  it("stops a live share when the quote is cancelled", async () => {
    const quote = await chairs(first, "Annullato");
    await decideAll(quote);
    const issued = await issueQuoteShare(business, first.id, first.owner, quote);
    const { asset, token } = tokenOf(issued.url);
    expect(await previewQuoteShare(business, first.id, asset, token)).not.toBeNull();
    await cancelQuote(business, first.id, first.owner, quote);
    expect(await previewQuoteShare(business, first.id, asset, token)).toBeNull();
    expect(await openShareDownload(business, first.id, asset, token, randomUUID())).toBeUndefined();
  });

  it("revokes immediately, and a missing or revoked code looks the same", async () => {
    const quote = await chairs(first, "Revoca");
    await decideAll(quote);
    const issued = await issueQuoteShare(business, first.id, first.owner, quote);
    const { asset, token } = tokenOf(issued.url);
    expect(await revokeQuoteShare(business, first.id, first.owner, quote)).toBe(true);
    expect(await previewQuoteShare(business, first.id, asset, token)).toBeNull();
    expect(await openShareDownload(business, first.id, asset, token, randomUUID())).toBeUndefined();
    const share = await readQuoteShare(business, first.id, first.owner, quote);
    expect(share?.live).toBe(false);
  });

  it("exports letter and share facts, then erases them with the subject", async () => {
    const subject = await createContact(business, first.id, first.owner, {
      kind: "person",
      name: "Luca Verdi",
      siteId: first.milano,
    });
    const quote = await createQuote(business, first.id, first.owner, subject, "Diritti");
    await addQuoteLine(business, first.id, first.owner, quote, {
      kind: "vendite.product",
      priceId: first.priceId,
      category: "standard",
      body: CHAIR,
      quantity: 2,
    });
    await saveQuoteLetter(business, first.id, first.owner, quote, "Lettera per i diritti.");
    await approveQuoteLetter(business, first.id, first.owner, quote);
    await decideAll(quote);
    await issueQuoteShare(business, first.id, first.owner, quote);
    const exported = await personRights(business, first.id, first.owner, subject, "export");
    const quotes = (
      exported as {
        data?: {
          quotes?: Array<{
            title?: string;
            letter?: { body?: string; state?: string } | null;
            shares?: Array<{ revoked?: boolean; opens?: number }>;
          }>;
        };
      } | null
    )?.data?.quotes;
    expect(quotes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          title: "Diritti",
          letter: expect.objectContaining({
            body: "Lettera per i diritti.",
            state: "approved",
          }),
          shares: [expect.objectContaining({ revoked: false, opens: 0 })],
        }),
      ]),
    );
    expect(await personRights(business, first.id, first.owner, subject, "erase")).toMatchObject({
      review: true,
    });
  });
});
