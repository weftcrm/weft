// SPDX-License-Identifier: AGPL-3.0-only
// Cover letter and supplier share (S103). Duration, open counts and the closed
// field list are owner settings. A free-text decision is bound to that text
// and that quote revision. Visit does not consume an open. Every request that
// starts from the beginning of the file consumes one open.
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, type MockInstance, vi } from "vitest";
import { asViewer } from "../../src/contacts.ts";
import { performAction } from "../../src/core-actions.ts";
import {
  addQuoteLine,
  approveQuoteLetter,
  BUSINESS_ROLE,
  CONVERSATIONS_ID,
  cancelQuote,
  capabilityTokenHash,
  changePlugin,
  changeShareSettings,
  closeQuoteLetterSend,
  createContact,
  createCustomRole,
  createOwner,
  createPerson,
  createPriceList,
  createProduct,
  createQuote,
  createSite,
  createVariant,
  deactivatePerson,
  decideShareText,
  defaultShareFields,
  ensureDefaultConversationChannels,
  installOfficialPlugin,
  issueAssetLink,
  issueInstallCode,
  issueQuoteShare,
  letterAssistant,
  letterBodyHash,
  listLetterMailTargets,
  listPrices,
  listShareFreeTexts,
  loadPrintFonts,
  mergeContacts,
  openAssetDownload,
  openShareDownload,
  type PersonActor,
  personRights,
  previewLetterDraft,
  previewQuoteShare,
  previewQuoteShareDocument,
  printQuoteLetter,
  QuoteDeniedError,
  QuoteInputError,
  QuoteSalesOffError,
  RUNTIME_ROLE,
  readContact,
  readPrintedText,
  readQuoteLetter,
  readQuoteShare,
  readRoles,
  readShareSettings,
  receiveConversationMessage,
  reviseQuote,
  revokeQuoteShare,
  SHARE_FILE_NAME,
  saveQuoteLetter,
  selectRegime,
  sendQuoteLetter,
  setPersonRoles,
  setPersonSites,
  setPrice,
  VENDITE_ID,
  withCompany,
} from "../../src/index.ts";
import * as gate from "../../src/plugin-runner/gate.ts";
import { LETTER_SENT_REF, SHARE_SETTINGS_CHANGED_REF } from "../../src/quote-actions.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";

const passwordHash = async () => "hash-of-a-fixture-password";
const CHAIR = "Sedia in faggio";

interface Company {
  id: string;
  owner: PersonActor;
  milano: string;
  torino: string;
  anna: string;
  mailAnna: string;
  giulia: PersonActor;
  rita: PersonActor;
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

async function role(key: string): Promise<string> {
  const found = (await readRoles(business, first.id, first.owner)).find(
    (item) => item.readyKey === key,
  );
  if (found === undefined) throw new Error(`${key} is missing`);
  return found.id;
}

async function member(name: string, roleId: string, siteId: string): Promise<PersonActor> {
  const id = await createPerson(
    business,
    first.id,
    first.owner,
    { name, email: `${name.toLowerCase()}@example.test` },
    passwordHash,
  );
  await setPersonRoles(business, first.id, first.owner, id, [roleId]);
  await setPersonSites(business, first.id, first.owner, id, [siteId]);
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
  const torino = await createSite(business, id, owner, "Torino");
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
  return {
    id,
    owner,
    milano,
    torino,
    anna,
    mailAnna: "",
    giulia: owner,
    rita: owner,
    priceId: price.id,
  };
}

async function chairs(
  target: Company,
  title = "Due sedie",
  contact = target.anna,
  who: PersonActor = target.owner,
  body = CHAIR,
): Promise<string> {
  const quote = await createQuote(business, target.id, who, contact, title);
  await addQuoteLine(business, target.id, who, quote, {
    kind: "vendite.product",
    priceId: target.priceId,
    category: "standard",
    body,
    quantity: 2,
  });
  return quote;
}

async function giuliaContact(name: string): Promise<string> {
  return createContact(business, first.id, first.giulia, {
    kind: "person",
    name,
    siteId: first.milano,
  });
}

async function shown(quote: string) {
  const letter = await readQuoteLetter(business, first.id, first.owner, quote);
  if (!letter) throw new Error("the letter is missing");
  return { revision: letter.revision, hash: letter.hash };
}

async function approveShown(quote: string, who: PersonActor = first.owner) {
  const letter = await readQuoteLetter(business, first.id, who, quote);
  if (!letter) throw new Error("the letter is missing");
  return approveQuoteLetter(business, first.id, who, quote, {
    revision: letter.revision,
    hash: letter.hash,
  });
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

async function issueShown(quote: string, who: PersonActor = first.owner) {
  const preview = await previewQuoteShareDocument(business, first.id, who, quote);
  return issueQuoteShare(business, first.id, who, quote, {
    revision: preview.revision,
    hash: preview.hash,
  });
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
  first.giulia = await member("Giulia", await role("sales"), first.milano);
  first.rita = await member("Rita", await role("read_only"), first.milano);
  first.mailAnna = await createContact(business, first.id, first.owner, {
    kind: "person",
    name: "Anna Conti",
    siteId: first.milano,
    email: "anna.conti@example.test",
  });
  expect(await installOfficialPlugin(business, first.id, first.owner, CONVERSATIONS_ID)).toEqual({
    answer: "installed",
  });
  await ensureDefaultConversationChannels(business, first.id, first.owner);
  await receiveConversationMessage(business, first.id, first.owner, {
    kind: "email",
    lineKey: "default",
    externalId: "email-letter-1",
    contactId: first.mailAnna,
    subject: "Delivery question",
    body: "Ordinary operational email text.",
    origin: "email",
    label: "operational",
  });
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
    expect(saved.hash).toBe(letterBodyHash(saved.body));
    const approved = await approveShown(quote);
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

  it("refuses to send a letter that is not approved", async () => {
    const quote = await chairs(first, "Invio senza approvazione", first.mailAnna);
    await saveQuoteLetter(business, first.id, first.owner, quote, "Bozza da non inviare.");
    const mail = await listLetterMailTargets(business, first.id, first.owner, quote);
    expect(mail.length).toBeGreaterThan(0);
    await expect(
      sendQuoteLetter(business, first.id, first.owner, quote, {
        ...(await shown(quote)),
        threadId: mail[0]!.threadId,
        recipient: mail[0]!.recipient,
      }),
    ).rejects.toBeInstanceOf(QuoteInputError);
    const letter = await readQuoteLetter(business, first.id, first.owner, quote);
    expect(letter?.state).toBe("draft");
    expect(letter?.approved).toBe(false);
  });

  it("refuses to send a letter when the contact has no conversation", async () => {
    const quote = await chairs(first, "Senza conversazione");
    await saveQuoteLetter(business, first.id, first.owner, quote, "Testo da inviare.");
    await approveShown(quote);
    await expect(
      sendQuoteLetter(business, first.id, first.owner, quote, {
        ...(await shown(quote)),
        threadId: randomUUID(),
        recipient: "anna.conti@example.test",
      }),
    ).rejects.toBeInstanceOf(QuoteInputError);
    const letter = await readQuoteLetter(business, first.id, first.owner, quote);
    expect(letter?.state).toBe("approved");
    expect(letter?.approved).toBe(true);
  });

  it("refuses approval of a hash the page did not show", async () => {
    const quote = await chairs(first, "Hash visto");
    await saveQuoteLetter(business, first.id, first.owner, quote, "Testo visto dal titolare.");
    const seen = await shown(quote);
    await saveQuoteLetter(business, first.id, first.owner, quote, "Testo cambiato da altri.");
    await expect(
      approveQuoteLetter(business, first.id, first.owner, quote, seen),
    ).rejects.toBeInstanceOf(QuoteInputError);
    const letter = await readQuoteLetter(business, first.id, first.owner, quote);
    expect(letter?.approved).toBe(false);
    expect(letter?.body).toBe("Testo cambiato da altri.");
  });

  it("refuses approval of a revision the page did not show", async () => {
    const quote = await chairs(first, "Revisione vista");
    await saveQuoteLetter(business, first.id, first.owner, quote, "Testo.");
    const seen = await shown(quote);
    await expect(
      approveQuoteLetter(business, first.id, first.owner, quote, {
        revision: seen.revision + 1,
        hash: seen.hash,
      }),
    ).rejects.toBeInstanceOf(QuoteInputError);
  });

  it("lets a reader print an approved letter and refuses every write", async () => {
    const quote = await chairs(first, "Sola lettura");
    await saveQuoteLetter(business, first.id, first.owner, quote, "Lettera da stampare.");
    await approveShown(quote);
    await expect(printQuoteLetter(business, first.id, first.rita, quote)).resolves.toMatchObject({
      fileName: SHARE_FILE_NAME,
    });
    await expect(
      saveQuoteLetter(business, first.id, first.rita, quote, "Scritta da sola lettura."),
    ).rejects.toBeInstanceOf(QuoteDeniedError);
    await expect(approveShown(quote, first.rita)).rejects.toBeInstanceOf(QuoteDeniedError);
    await decideAll(quote);
    await expect(issueShown(quote, first.rita)).rejects.toBeInstanceOf(QuoteDeniedError);
  });

  it("refuses a letter draft while the record assistant is off", async () => {
    const contact = await giuliaContact("Assistente Giulia");
    const quote = await chairs(first, "Assistente spento", contact, first.giulia);
    const view = await letterAssistant(business, first.id, first.giulia, quote);
    expect(view.enabled).toBe(false);
    expect(view.providers).toEqual([]);
    await expect(
      previewLetterDraft(business, first.id, first.giulia, quote, {
        question: "Bozza con testo sanitario possibile.",
        revision: "none",
        selected: [],
        source: null,
        stamp: view.stamp,
      }),
    ).rejects.toThrow(/assistant_changed|ai_policy/);
  });

  it("refuses writes on a superseded or cancelled quote", async () => {
    const quote = await chairs(first, "Superato");
    await saveQuoteLetter(business, first.id, first.owner, quote, "Lettera.");
    await approveShown(quote);
    const next = await reviseQuote(business, first.id, first.owner, quote);
    await expect(
      saveQuoteLetter(business, first.id, first.owner, quote, "Dopo la revisione."),
    ).rejects.toBeInstanceOf(QuoteDeniedError);
    await expect(approveShown(quote)).rejects.toBeInstanceOf(QuoteDeniedError);
    await saveQuoteLetter(business, first.id, first.owner, next, "Nuova revisione.");
    await cancelQuote(business, first.id, first.owner, next);
    await expect(
      saveQuoteLetter(business, first.id, first.owner, next, "Dopo l'annullo."),
    ).rejects.toBeDefined();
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

  it("lets the database refuse unknown keys and a missing warning around TypeScript", async () => {
    const run = (input: Record<string, unknown>) =>
      performAction(business, {
        companyId: first.id,
        actor: first.owner,
        via: "web",
        action: SHARE_SETTINGS_CHANGED_REF,
        target: { kind: "catalog", id: first.id },
        input: input as never,
      });
    await expect(
      run({ seconds: 1800, opens: 3, fields: { extra: false }, warning: false }),
    ).rejects.toBeDefined();
    await expect(
      run({ seconds: 1800, opens: 3, fields: { prices: true }, warning: false }),
    ).rejects.toBeDefined();
    await expect(
      run({ seconds: 1800, opens: 3, fields: { customer_name: true }, warning: false }),
    ).rejects.toBeDefined();
  });
});

describe("supplier document", () => {
  it("refuses generation until every free text of that revision is decided", async () => {
    const quote = await chairs(first, "Testi liberi");
    await expect(
      previewQuoteShareDocument(business, first.id, first.owner, quote),
    ).rejects.toBeInstanceOf(QuoteInputError);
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
    const preview = await previewQuoteShareDocument(business, first.id, first.owner, quote);
    expect(preview.fields.reference).toBe(true);
    expect(preview.pdf.length).toBeGreaterThan(0);
    const issued = await issueQuoteShare(business, first.id, first.owner, quote, {
      revision: preview.revision,
      hash: preview.hash,
    });
    expect(issued.url).toMatch(/^\/files\/s\?file=[0-9a-f-]{36}#[A-Za-z0-9_-]{43}$/);
    expect(issued.seconds).toBe(1800);
    const { asset, token } = tokenOf(issued.url);
    const publicPreview = await previewQuoteShare(business, first.id, asset, token);
    expect(publicPreview).toMatchObject({ company: "Bottega Esempio", fileName: SHARE_FILE_NAME });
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
    const reused = await openShareDownload(business, first.id, asset, token, download);
    if (reused === undefined) throw new Error("a new start from the beginning cannot open");
    expect(await bytesOf(reused.body)).toEqual(bytes);
    const afterReuse = await readQuoteShare(business, first.id, first.owner, quote);
    expect(afterReuse?.opensUsed).toBe(2);
    expect(await previewQuoteShare(business, first.id, asset, "x".repeat(43))).toBeNull();
    expect(await previewQuoteShare(business, first.id, randomUUID(), token)).toBeNull();
    const third = await openShareDownload(business, first.id, asset, token, randomUUID());
    if (third === undefined) throw new Error("the third download cannot open");
    await bytesOf(third.body);
    expect(await openShareDownload(business, first.id, asset, token, download)).toBeUndefined();
    const afterCap = await readQuoteShare(business, first.id, first.owner, quote);
    expect(afterCap?.opensUsed).toBe(3);
  });

  it("does not let concurrent confirmed downloads pass the open cap", async () => {
    const quote = await chairs(first, "Aperture concorrenti");
    await decideAll(quote);
    const issued = await issueShown(quote);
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
    const issued = await issueShown(quote);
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
    await expect(
      previewQuoteShareDocument(business, first.id, first.owner, next),
    ).rejects.toBeInstanceOf(QuoteInputError);
    await decideAll(next);
    const issued = await issueShown(next);
    expect(issued.url).toMatch(/^\/files\/s\?file=[0-9a-f-]{36}#[A-Za-z0-9_-]{43}$/);
  });

  it("stops a live share when the quote is cancelled", async () => {
    const quote = await chairs(first, "Annullato");
    await decideAll(quote);
    const issued = await issueShown(quote);
    const { asset, token } = tokenOf(issued.url);
    expect(await previewQuoteShare(business, first.id, asset, token)).not.toBeNull();
    await cancelQuote(business, first.id, first.owner, quote);
    expect(await previewQuoteShare(business, first.id, asset, token)).toBeNull();
    expect(await openShareDownload(business, first.id, asset, token, randomUUID())).toBeUndefined();
  });

  it("stops a live share when the quote is superseded", async () => {
    const quote = await chairs(first, "Revisione chiusa");
    await decideAll(quote);
    const issued = await issueShown(quote);
    const { asset, token } = tokenOf(issued.url);
    expect(await previewQuoteShare(business, first.id, asset, token)).not.toBeNull();
    await reviseQuote(business, first.id, first.owner, quote);
    expect(await previewQuoteShare(business, first.id, asset, token)).toBeNull();
  });

  it("revokes immediately, and a missing or revoked code looks the same", async () => {
    const quote = await chairs(first, "Revoca");
    await decideAll(quote);
    const issued = await issueShown(quote);
    const { asset, token } = tokenOf(issued.url);
    expect(await revokeQuoteShare(business, first.id, first.owner, quote)).toBe(true);
    expect(await previewQuoteShare(business, first.id, asset, token)).toBeNull();
    expect(await openShareDownload(business, first.id, asset, token, randomUUID())).toBeUndefined();
    const share = await readQuoteShare(business, first.id, first.owner, quote);
    expect(share?.live).toBe(false);
  });

  it("refuses a contact field the issuer cannot see, without naming the value", async () => {
    const roleId = await createCustomRole(business, first.id, first.owner, {
      name: "Preventivi senza recapiti",
      required: false,
      bundles: [
        { resource: "quote", operation: "read", fields: ["title", "lines"], scope: "all" },
        { resource: "quote", operation: "update", fields: ["lines"], scope: "all" },
        { resource: "contact", operation: "read", fields: ["name", "files"], scope: "all" },
      ],
    });
    const nora = await member("Nora", roleId, first.milano);
    const subject = await createContact(business, first.id, first.owner, {
      kind: "person",
      name: "Verdi Tre",
      siteId: first.milano,
      address: "Via Nascosta 7",
      phone: "+39 333 000 1111",
    });
    const seen = await readContact(business, first.id, nora, subject);
    expect(seen?.address).toBeNull();
    await changeShareSettings(business, first.id, first.owner, {
      seconds: 1800,
      opens: 3,
      fields: { delivery_address: true, delivery_phone: true },
      warning: true,
    });
    try {
      const quote = await chairs(first, "Recapiti", subject);
      await decideAll(quote);
      await expect(
        previewQuoteShareDocument(business, first.id, nora, quote),
      ).rejects.toMatchObject({
        message: expect.stringContaining("share field refused"),
      });
      try {
        await previewQuoteShareDocument(business, first.id, nora, quote);
      } catch (error) {
        expect(String(error)).not.toContain("Via Nascosta 7");
        expect(String(error)).not.toContain("333");
      }
    } finally {
      await changeShareSettings(business, first.id, first.owner, {
        seconds: 1800,
        opens: 3,
        fields: defaultShareFields(),
        warning: false,
      });
    }
  });

  it("refuses an internal file link on a supplier share file", async () => {
    const quote = await chairs(first, "Seconda via");
    await decideAll(quote);
    const issued = await issueShown(quote);
    const { asset, token } = tokenOf(issued.url);
    expect(await issueAssetLink(business, first.id, first.owner, asset)).toBeUndefined();
    expect(await previewQuoteShare(business, first.id, asset, token)).not.toBeNull();
    expect(await openAssetDownload(business, first.id, first.owner, asset, token)).toBeUndefined();
  });

  it("refuses issue when the shown PDF hash does not match", async () => {
    const quote = await chairs(first, "Anteprima");
    await decideAll(quote);
    const preview = await previewQuoteShareDocument(business, first.id, first.owner, quote);
    await expect(
      issueQuoteShare(business, first.id, first.owner, quote, {
        revision: preview.revision,
        hash: "0".repeat(64),
      }),
    ).rejects.toBeInstanceOf(QuoteInputError);
  });

  it("exports letter, share and text facts, then erases them after cancel", async () => {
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
    await approveShown(quote);
    await decideAll(quote);
    const issued = await issueShown(quote);
    const exported = await personRights(business, first.id, first.owner, subject, "export");
    const quotes = (
      exported as {
        data?: {
          quotes?: Array<{
            title?: string;
            letter?: { body?: string; state?: string } | null;
            shares?: Array<{ revoked?: boolean; opens?: number }>;
            texts?: Array<{ original?: string; choice?: string }>;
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
          texts: expect.arrayContaining([
            expect.objectContaining({ original: "Diritti", choice: "include" }),
          ]),
        }),
      ]),
    );
    expect(await personRights(business, first.id, first.owner, subject, "erase")).toMatchObject({
      review: true,
    });
    await cancelQuote(business, first.id, first.owner, quote);
    expect(await personRights(business, first.id, first.owner, subject, "resolve")).toEqual({
      review: false,
    });
    const left = (
      await admin.query(
        `select (select count(*) from weft.quote_letters where quote_id=$1)::int letters,
                (select count(*) from weft.quote_shares where quote_id=$1)::int shares,
                (select count(*) from weft.quote_share_texts where quote_id=$1)::int texts,
                (select count(*) from weft.private_assets where id=$2)::int assets`,
        [quote, issued.asset],
      )
    ).rows[0];
    expect(left).toEqual({ letters: 0, shares: 0, texts: 0, assets: 0 });
  });
});

describe("letter send and share guards", () => {
  it("sends only by mail, shows the recipient, and refuses a changed recipient", async () => {
    const quote = await chairs(first, "Invio posta", first.mailAnna);
    await saveQuoteLetter(business, first.id, first.owner, quote, "Lettera da inviare.");
    await approveShown(quote);
    const mail = await listLetterMailTargets(business, first.id, first.owner, quote);
    expect(mail.length).toBeGreaterThan(0);
    expect(mail[0]?.recipient).toBe("anna.conti@example.test");
    expect(mail[0]?.channel.length).toBeGreaterThan(0);
    await admin.query(
      "update weft.contact_channels set value=$2 where contact_id=$1 and kind='email'",
      [first.mailAnna, "altra@example.test"],
    );
    await expect(
      sendQuoteLetter(business, first.id, first.owner, quote, {
        ...(await shown(quote)),
        threadId: mail[0]!.threadId,
        recipient: mail[0]!.recipient,
      }),
    ).rejects.toMatchObject({ message: expect.stringContaining("recipient") });
    await admin.query(
      "update weft.contact_channels set value=$2 where contact_id=$1 and kind='email'",
      [first.mailAnna, "anna.conti@example.test"],
    );
    const letter = await readQuoteLetter(business, first.id, first.owner, quote);
    expect(letter?.state).toBe("approved");
  });

  it("refuses send of a hash the page did not show, and a second send", async () => {
    const quote = await chairs(first, "Hash invio", first.mailAnna);
    await saveQuoteLetter(business, first.id, first.owner, quote, "Testo approvato.");
    await approveShown(quote);
    const mail = await listLetterMailTargets(business, first.id, first.owner, quote);
    const seen = await shown(quote);
    await expect(
      sendQuoteLetter(business, first.id, first.owner, quote, {
        revision: seen.revision,
        hash: "0".repeat(64),
        threadId: mail[0]!.threadId,
        recipient: mail[0]!.recipient,
      }),
    ).rejects.toBeInstanceOf(QuoteInputError);
    const sent = await sendQuoteLetter(business, first.id, first.owner, quote, {
      ...seen,
      threadId: mail[0]!.threadId,
      recipient: mail[0]!.recipient,
    });
    expect(["sent", "uncertain"]).toContain(sent.state);
    await expect(
      sendQuoteLetter(business, first.id, first.owner, quote, {
        ...seen,
        threadId: mail[0]!.threadId,
        recipient: mail[0]!.recipient,
      }),
    ).rejects.toBeInstanceOf(QuoteInputError);
    await expect(
      saveQuoteLetter(business, first.id, first.owner, quote, "Dopo l'invio."),
    ).rejects.toBeInstanceOf(QuoteInputError);
    await expect(
      approveQuoteLetter(business, first.id, first.owner, quote, seen),
    ).rejects.toBeInstanceOf(QuoteInputError);
  });

  it("refuses send when the stored hash no longer matches the approved hash", async () => {
    const quote = await chairs(first, "Hash approvato", first.mailAnna);
    await saveQuoteLetter(business, first.id, first.owner, quote, "Testo approvato.");
    await approveShown(quote);
    const changed = "Testo cambiato in archivio.";
    await admin.query(
      "update weft.quote_letters set body=$2, body_hash=decode($3,'hex') where quote_id=$1",
      [quote, changed, letterBodyHash(changed)],
    );
    const seen = await shown(quote);
    expect(seen.hash).toBe(letterBodyHash(changed));
    await expect(
      performAction(business, {
        companyId: first.id,
        actor: first.owner,
        via: "web",
        action: LETTER_SENT_REF,
        target: { kind: "quote", id: quote },
        input: {
          revision: seen.revision,
          hash: Buffer.from(seen.hash, "hex"),
        },
      }),
    ).rejects.toBeDefined();
    const letter = await readQuoteLetter(business, first.id, first.owner, quote);
    expect(letter?.state).toBe("approved");
    expect(letter?.approved).toBe(false);
  });

  it("turns a stopped send into uncertain, and only the owner close leaves that state", async () => {
    const quote = await chairs(first, "Invio fermo");
    await saveQuoteLetter(business, first.id, first.owner, quote, "Da inviare.");
    await approveShown(quote);
    const seen = await shown(quote);
    await performAction(business, {
      companyId: first.id,
      actor: first.owner,
      via: "web",
      action: LETTER_SENT_REF,
      target: { kind: "quote", id: quote },
      input: {
        revision: seen.revision,
        hash: Buffer.from(seen.hash, "hex"),
      },
    });
    await expect(
      asViewer(business, first.id, first.giulia, (client) =>
        client.query("select weft.quote_letter_finish_send($1,'sent')", [quote]),
      ),
    ).rejects.toBeDefined();
    const recovered = await readQuoteLetter(business, first.id, first.owner, quote);
    expect(recovered?.state).toBe("uncertain");
    const closed = await closeQuoteLetterSend(business, first.id, first.owner, quote, "approved");
    expect(closed.state).toBe("approved");
    const audit = await admin.query(
      "select action_id from weft.audit_facts where company_id=$1 and action_id='core.quote.letter_send_closed' order by occurred_at desc limit 1",
      [first.id],
    );
    expect(audit.rowCount).toBe(1);
  });

  it("closes a live share when sales is off, the issuer is gone, or the file expires", async () => {
    const quote = await chairs(first, "Guardie apertura");
    await decideAll(quote);
    const issued = await issueShown(quote);
    const { asset, token } = tokenOf(issued.url);
    await admin.query(
      "update weft.quote_shares set expires_at = clock_timestamp() - interval '1 second' where asset_id=$1",
      [asset],
    );
    expect(await previewQuoteShare(business, first.id, asset, token)).toBeNull();
    const expiredFile = await chairs(first, "File scaduto");
    await decideAll(expiredFile);
    const expiredIssued = await issueShown(expiredFile);
    const expired = tokenOf(expiredIssued.url);
    await admin.query(
      "update weft.private_assets set expires_at = clock_timestamp() - interval '1 second' where id=$1",
      [expired.asset],
    );
    expect(await previewQuoteShare(business, first.id, expired.asset, expired.token)).toBeNull();
    expect((await readQuoteShare(business, first.id, first.owner, expiredFile))?.live).toBe(false);
    const again = await chairs(first, "File vivo");
    await decideAll(again);
    const live = await issueShown(again);
    const opened = tokenOf(live.url);
    await admin.query("update weft.private_assets set revoked_at = clock_timestamp() where id=$1", [
      opened.asset,
    ]);
    expect(await previewQuoteShare(business, first.id, opened.asset, opened.token)).toBeNull();
    expect((await readQuoteShare(business, first.id, first.owner, again))?.live).toBe(false);
  });

  it("closes a live share when the issuer is deactivated or moved", async () => {
    const contact = await giuliaContact("Emittente Giulia");
    const quote = await chairs(first, "Emittente", contact, first.giulia);
    const listed = await listShareFreeTexts(business, first.id, first.giulia, quote);
    if (!listed) throw new Error("free texts missing");
    for (const item of listed.texts) {
      await decideShareText(business, first.id, first.giulia, quote, {
        hash: item.hash,
        choice: "include",
      });
    }
    const preview = await previewQuoteShareDocument(business, first.id, first.giulia, quote);
    const issued = await issueQuoteShare(business, first.id, first.giulia, quote, {
      revision: preview.revision,
      hash: preview.hash,
    });
    const { asset, token } = tokenOf(issued.url);
    expect(await previewQuoteShare(business, first.id, asset, token)).not.toBeNull();
    await setPersonSites(business, first.id, first.owner, first.giulia.id, [first.torino]);
    expect(await previewQuoteShare(business, first.id, asset, token)).toBeNull();
    await setPersonSites(business, first.id, first.owner, first.giulia.id, [first.milano]);
    const nextContact = await giuliaContact("Emittente spento Giulia");
    const next = await chairs(first, "Emittente spento", nextContact, first.giulia);
    const nextListed = await listShareFreeTexts(business, first.id, first.giulia, next);
    if (!nextListed) throw new Error("free texts missing");
    for (const item of nextListed.texts) {
      await decideShareText(business, first.id, first.giulia, next, {
        hash: item.hash,
        choice: "include",
      });
    }
    const other = await previewQuoteShareDocument(business, first.id, first.giulia, next);
    const second = await issueQuoteShare(business, first.id, first.giulia, next, {
      revision: other.revision,
      hash: other.hash,
    });
    const again = tokenOf(second.url);
    await deactivatePerson(business, first.id, first.owner, first.giulia.id);
    expect(await previewQuoteShare(business, first.id, again.asset, again.token)).toBeNull();
    first.giulia = await member("GiuliaDue", await role("sales"), first.milano);
  });

  it("closes a live share when the issuer can read the quote but cannot update it", async () => {
    const contact = await giuliaContact("Emittente sola lettura");
    const quote = await chairs(first, "Sola lettura dopo emissione", contact, first.giulia);
    const listed = await listShareFreeTexts(business, first.id, first.giulia, quote);
    if (!listed) throw new Error("free texts missing");
    for (const item of listed.texts) {
      await decideShareText(business, first.id, first.giulia, quote, {
        hash: item.hash,
        choice: "include",
      });
    }
    const preview = await previewQuoteShareDocument(business, first.id, first.giulia, quote);
    const issued = await issueQuoteShare(business, first.id, first.giulia, quote, {
      revision: preview.revision,
      hash: preview.hash,
    });
    const { asset, token } = tokenOf(issued.url);
    expect(await previewQuoteShare(business, first.id, asset, token)).not.toBeNull();
    await setPersonRoles(business, first.id, first.owner, first.giulia.id, [
      await role("read_only"),
    ]);
    try {
      expect((await readQuoteShare(business, first.id, first.giulia, quote))?.live).toBe(false);
      expect(await previewQuoteShare(business, first.id, asset, token)).toBeNull();
    } finally {
      await setPersonRoles(business, first.id, first.owner, first.giulia.id, [await role("sales")]);
    }
  });

  it("closes a live share when a rights hold is recorded and the file is still open", async () => {
    const subject = await createContact(business, first.id, first.owner, {
      kind: "person",
      name: "Pendente file vivo",
      siteId: first.milano,
    });
    const quote = await chairs(first, "Diritti senza revoca file", subject);
    await decideAll(quote);
    const issued = await issueShown(quote);
    const { asset, token } = tokenOf(issued.url);
    expect(await previewQuoteShare(business, first.id, asset, token)).not.toBeNull();
    await admin.query(
      `insert into weft.person_rights (company_id, ordinal, operation, subject_id)
       select $1, coalesce(max(ordinal), 0) + 1, 5, $2 from weft.person_rights where company_id=$1`,
      [first.id, subject],
    );
    expect(await previewQuoteShare(business, first.id, asset, token)).toBeNull();
    expect(await readQuoteShare(business, first.id, first.owner, quote)).toBeNull();
  });

  it("closes a live share when rights are pending or the contact is merged", async () => {
    const subject = await createContact(business, first.id, first.owner, {
      kind: "person",
      name: "Pendente Uno",
      siteId: first.milano,
    });
    const quote = await chairs(first, "Diritti aperti", subject);
    await decideAll(quote);
    const issued = await issueShown(quote);
    const { asset, token } = tokenOf(issued.url);
    expect(await personRights(business, first.id, first.owner, subject, "erase")).toMatchObject({
      review: true,
    });
    expect(await previewQuoteShare(business, first.id, asset, token)).toBeNull();
    const survivor = await createContact(business, first.id, first.owner, {
      kind: "person",
      name: "Superstite",
      siteId: first.milano,
    });
    const absorbed = await createContact(business, first.id, first.owner, {
      kind: "person",
      name: "Assorbito",
      siteId: first.milano,
    });
    const mergedQuote = await chairs(first, "Fusione", absorbed);
    await decideAll(mergedQuote);
    const merged = await issueShown(mergedQuote);
    const link = tokenOf(merged.url);
    await mergeContacts(business, first.id, first.owner, survivor, absorbed);
    expect(await previewQuoteShare(business, first.id, link.asset, link.token)).toBeNull();
    const erased = await createContact(business, first.id, first.owner, {
      kind: "person",
      name: "Cancellato",
      siteId: first.milano,
    });
    const erasedQuote = await chairs(first, "Cancellato", erased);
    await decideAll(erasedQuote);
    const erasedShare = await issueShown(erasedQuote);
    const erasedLink = tokenOf(erasedShare.url);
    expect(
      await previewQuoteShare(business, first.id, erasedLink.asset, erasedLink.token),
    ).not.toBeNull();
    await admin.query("update weft.contacts set erased_at=clock_timestamp() where id=$1", [erased]);
    expect(
      await previewQuoteShare(business, first.id, erasedLink.asset, erasedLink.token),
    ).toBeNull();
  });

  it("refuses a later chunk without a recorded download of this open", async () => {
    const quote = await chairs(first, "Pezzo");
    await decideAll(quote);
    const issued = await issueShown(quote);
    const { asset, token } = tokenOf(issued.url);
    const opened = await openShareDownload(business, first.id, asset, token, randomUUID());
    if (opened === undefined) throw new Error("the share cannot be downloaded");
    await bytesOf(opened.body);
    const hash = capabilityTokenHash(token);
    const missing = await withCompany(business, first.id, async (client) => {
      const result = await client.query("select * from weft.asset_chunk($1,$2,$3,$4)", [
        asset,
        hash,
        1,
        randomUUID(),
      ]);
      return result.rowCount;
    });
    expect(missing).toBe(0);
  });

  it("refuses a download whose stored type is not the file type", async () => {
    const quote = await chairs(first, "Tipo file");
    await decideAll(quote);
    const issued = await issueShown(quote);
    const { asset, token } = tokenOf(issued.url);
    await admin.query("alter table weft.private_assets disable trigger immutable_original");
    try {
      await admin.query("update weft.private_assets set media_type='image/png' where id=$1", [
        asset,
      ]);
      expect(
        await openShareDownload(business, first.id, asset, token, randomUUID()),
      ).toBeUndefined();
    } finally {
      await admin.query("alter table weft.private_assets enable trigger immutable_original");
    }
  });

  it("keeps excluded and corrected texts out of the original wording", async () => {
    const quote = await chairs(
      first,
      "Testo da togliere",
      first.anna,
      first.owner,
      "Descrizione originale",
    );
    const listed = await listShareFreeTexts(business, first.id, first.owner, quote);
    if (!listed) throw new Error("free texts missing");
    for (const item of listed.texts) {
      await decideShareText(business, first.id, first.owner, quote, {
        hash: item.hash,
        choice: item.original === "Testo da togliere" ? "exclude" : "correct",
        corrected: item.original === "Testo da togliere" ? undefined : "Sedia corretta",
      });
    }
    const issued = await issueShown(quote);
    const { asset, token } = tokenOf(issued.url);
    const opened = await openShareDownload(business, first.id, asset, token, randomUUID());
    if (opened === undefined) throw new Error("the share cannot be downloaded");
    const fonts = await loadPrintFonts();
    const text = printed(await bytesOf(opened.body), fonts);
    expect(text).not.toContain("Testo da togliere");
    expect(text).toContain("Sedia corretta");
    expect(text).not.toContain("Descrizione originale");
  });

  it("includes address and phone only when those fields are on", async () => {
    const subject = await createContact(business, first.id, first.owner, {
      kind: "person",
      name: "Recapito Uno",
      siteId: first.milano,
      address: "Via Aperta 3",
      phone: "+39 333 111 2222",
    });
    const quote = await chairs(first, "Senza recapito", subject);
    await decideAll(quote);
    const closed = await issueShown(quote);
    const closedLink = tokenOf(closed.url);
    const closedFile = await openShareDownload(
      business,
      first.id,
      closedLink.asset,
      closedLink.token,
      randomUUID(),
    );
    if (closedFile === undefined) throw new Error("the closed share cannot be downloaded");
    const fonts = await loadPrintFonts();
    const hidden = printed(await bytesOf(closedFile.body), fonts);
    expect(hidden).not.toContain("Via Aperta 3");
    expect(hidden).not.toContain("333");
    await changeShareSettings(business, first.id, first.owner, {
      seconds: 1800,
      opens: 3,
      fields: { delivery_address: true, delivery_phone: true },
      warning: true,
    });
    try {
      const openQuote = await chairs(first, "Con recapito", subject);
      await decideAll(openQuote);
      const issued = await issueShown(openQuote);
      const link = tokenOf(issued.url);
      const opened = await openShareDownload(
        business,
        first.id,
        link.asset,
        link.token,
        randomUUID(),
      );
      if (opened === undefined) throw new Error("the open share cannot be downloaded");
      const shownText = printed(await bytesOf(opened.body), fonts);
      expect(shownText).toContain("Via Aperta 3");
      expect(shownText).toContain("333");
    } finally {
      await changeShareSettings(business, first.id, first.owner, {
        seconds: 1800,
        opens: 3,
        fields: defaultShareFields(),
        warning: false,
      });
    }
  });

  it("refuses a description that has no decision", async () => {
    const quote = await chairs(first, "Senza decisione");
    const listed = await listShareFreeTexts(business, first.id, first.owner, quote);
    if (!listed) throw new Error("free texts missing");
    await decideShareText(business, first.id, first.owner, quote, {
      hash: listed.texts[0]!.hash,
      choice: "include",
    });
    await expect(
      previewQuoteShareDocument(business, first.id, first.owner, quote),
    ).rejects.toBeInstanceOf(QuoteInputError);
  });

  it("refuses letter reads when rights are pending, the contact is merged, or the person is off", async () => {
    const pending = await createContact(business, first.id, first.owner, {
      kind: "person",
      name: "Pendente Due",
      siteId: first.milano,
    });
    const pendingQuote = await chairs(first, "Lettera pendente", pending);
    await saveQuoteLetter(business, first.id, first.owner, pendingQuote, "Lettera.");
    expect(await personRights(business, first.id, first.owner, pending, "erase")).toMatchObject({
      review: true,
    });
    expect(await readQuoteLetter(business, first.id, first.owner, pendingQuote)).toBeNull();
    const survivor = await createContact(business, first.id, first.owner, {
      kind: "person",
      name: "Superstite Due",
      siteId: first.milano,
    });
    const absorbed = await createContact(business, first.id, first.owner, {
      kind: "person",
      name: "Assorbito Due",
      siteId: first.milano,
    });
    const mergedQuote = await chairs(first, "Lettera fusa", absorbed);
    await saveQuoteLetter(business, first.id, first.owner, mergedQuote, "Lettera.");
    await mergeContacts(business, first.id, first.owner, survivor, absorbed);
    expect((await readQuoteLetter(business, first.id, first.owner, mergedQuote))?.body).toBe(
      "Lettera.",
    );
    await admin.query("update weft.quotes set contact_id=$2 where id=$1", [mergedQuote, absorbed]);
    expect(await readQuoteLetter(business, first.id, first.owner, mergedQuote)).toBeNull();
    await admin.query("update weft.quotes set contact_id=$2 where id=$1", [mergedQuote, survivor]);
    await admin.query("update weft.contacts set erased_at=clock_timestamp() where id=$1", [
      survivor,
    ]);
    expect(await readQuoteLetter(business, first.id, first.owner, mergedQuote)).toBeNull();
    const offContact = await giuliaContact("Persona spenta Giulia");
    const quote = await chairs(first, "Persona spenta", offContact, first.giulia);
    await saveQuoteLetter(business, first.id, first.giulia, quote, "Lettera.");
    await deactivatePerson(business, first.id, first.owner, first.giulia.id);
    await expect(readQuoteLetter(business, first.id, first.giulia, quote)).resolves.toBeNull();
    const client = await admin.connect();
    try {
      await client.query("begin");
      await client.query("select set_config('weft.company_id',$1,true)", [first.id]);
      await expect(
        client.query("select weft.quote_letter_ready($1,$2)", [first.giulia.id, quote]),
      ).rejects.toThrow(/the quote does not exist/);
      await client.query("rollback");
    } finally {
      client.release();
    }
    first.giulia = await member("GiuliaTre", await role("sales"), first.milano);
  });

  it("refuses letter reads on a cancelled quote", async () => {
    const quote = await chairs(first, "Lettera annullata");
    await saveQuoteLetter(business, first.id, first.owner, quote, "Lettera.");
    await cancelQuote(business, first.id, first.owner, quote);
    expect(await readQuoteLetter(business, first.id, first.owner, quote)).toBeNull();
  });

  it("closes a live share when sales is turned off", async () => {
    const quote = await chairs(first, "Vendite spente");
    await decideAll(quote);
    const issued = await issueShown(quote);
    const { asset, token } = tokenOf(issued.url);
    expect(await previewQuoteShare(business, first.id, asset, token)).not.toBeNull();
    expect(await changePlugin(business, first.id, first.owner, "disable", VENDITE_ID)).toEqual({
      answer: "disabled",
    });
    try {
      expect(await previewQuoteShare(business, first.id, asset, token)).toBeNull();
      expect(await readQuoteLetter(business, first.id, first.owner, quote)).not.toBeNull();
      await expect(
        saveQuoteLetter(business, first.id, first.owner, quote, "Dopo spegnimento."),
      ).rejects.toBeInstanceOf(QuoteSalesOffError);
      await expect(
        previewQuoteShareDocument(business, first.id, first.owner, quote),
      ).rejects.toBeInstanceOf(QuoteSalesOffError);
    } finally {
      expect(await changePlugin(business, first.id, first.owner, "enable", VENDITE_ID)).toEqual({
        answer: "enabled",
      });
    }
  });

  it("refuses issue when the shown revision is not the source revision", async () => {
    const quote = await chairs(first, "Revisione sorgente");
    await decideAll(quote);
    const preview = await previewQuoteShareDocument(business, first.id, first.owner, quote);
    await expect(
      issueQuoteShare(business, first.id, first.owner, quote, {
        revision: preview.revision + 1,
        hash: preview.hash,
      }),
    ).rejects.toBeInstanceOf(QuoteInputError);
  });
});
