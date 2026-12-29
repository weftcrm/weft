// SPDX-License-Identifier: AGPL-3.0-only
// Send a published quote by email (G3c, migration 0182).
// Verifies byte-for-byte PDF fingerprint, double-click idempotency, uncertain
// delivery fence, customer reply joining the opened conversation, handover,
// merged/erased contacts, disconnected mailbox, replaced operator, refusals,
// permission boundaries, mailbox isolation (list/count/search/export/MCP),
// large PDF protected-link fallback, and quote_mail thread mark guard.
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { asViewer } from "../../src/contacts.ts";
import { storeObjectBytes } from "../../src/files.ts";
import {
  ASSISTANT_ROLE,
  addQuoteLine,
  BUSINESS_ROLE,
  CONVERSATIONS_ID,
  ContactInputError,
  cancelQuote,
  changeContactDetails,
  changePrintSettings,
  closeImportSession,
  configureMailbox,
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
  handOverContact,
  importConversation,
  installOfficialPlugin,
  issueInstallCode,
  listConversationAlerts,
  listConversationThreads,
  listPrices,
  MIGRATOR_ROLE,
  mergeContacts,
  openImportSession,
  openShareDownload,
  opposeMail,
  type PersonActor,
  personRights,
  previewQuoteShare,
  printQuote,
  QUOTE_EMAIL_MAX_ATTACHMENT_BYTES,
  QuoteDeniedError,
  QuoteInputError,
  RUNTIME_ROLE,
  readConversationQueue,
  readConversationThread,
  readQuoteEmailView,
  readQuoteShare,
  readRoles,
  receiveConversationMessage,
  reviseQuote,
  revokeMailbox,
  revokeQuoteShare,
  selectRegime,
  sendConversationReply,
  sendQuoteEmail,
  setPersonRoles,
  setPersonSites,
  setPrice,
  simulateMail,
  unmergeContacts,
  VENDITE_ID,
  withCompany,
} from "../../src/index.ts";
import * as gate from "../../src/plugin-runner/gate.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";
import { QUOTE_EMAIL_MUTANTS } from "./quote-email.mutants.ts";
import { applyMutant } from "./record-permission.mutants.ts";

const passwordHash = async () => "hash-of-a-fixture-password";

interface SentMail {
  from: string;
  to: string;
  messageId: string;
  subject: string;
  body: string;
  attachment: { name: string; data: string } | null;
}

describe("quote email (0182)", () => {
  let db: TestDatabase;
  let admin: pg.Pool;
  let business: pg.Pool;
  let runtime: pg.Pool;
  let assistant: pg.Pool;
  let fileRootDir: string;
  let companyId: string;
  let milano: string;
  let torino: string;
  let owner: PersonActor;
  let sellerA: PersonActor;
  let sellerB: PersonActor;
  let torinoSeller: PersonActor;
  let readOnlyUser: PersonActor;
  let noEmailSeller: PersonActor;
  let noReadSeller: PersonActor;
  let priceId: string;

  async function actorFor(userId: string): Promise<PersonActor> {
    return {
      kind: "user",
      id: userId,
      credential: { kind: "web", session: await openFullSession(db, userId) },
    };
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
    return actorFor(id);
  }

  async function makeQuote(
    by: PersonActor,
    contactId: string,
    title = "Preventivo email",
    doPrint = true,
  ) {
    const quoteId = await createQuote(business, companyId, by, contactId, title);
    await addQuoteLine(business, companyId, by, quoteId, {
      kind: "vendite.product",
      priceId,
      category: "standard",
      body: "Sedia in legno",
      quantity: 2,
    });
    let printId: string | null = null;
    let printSha256: string | null = null;
    if (doPrint) {
      const printed = await printQuote(business, companyId, by, quoteId, "it", fileRootDir);
      printId = printed.id;
      printSha256 = printed.sha256;
    }
    return { quoteId, printId, printSha256 };
  }

  beforeAll(async () => {
    vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
    fileRootDir = mkdtempSync(join(tmpdir(), "weft-quote-email-"));
    db = await createTestDatabase();
    admin = db.pool(MIGRATOR_ROLE);
    business = db.pool(BUSINESS_ROLE);
    runtime = db.pool(RUNTIME_ROLE);
    assistant = db.pool(ASSISTANT_ROLE);

    companyId = randomUUID();
    await withCompany(runtime, companyId, (client) =>
      client.query("insert into weft.companies(id, name, time_zone) values ($1, $2, $3)", [
        companyId,
        "Bottega Esempio",
        "Europe/Rome",
      ]),
    );
    const code = await issueInstallCode(runtime, companyId);
    const ownerId = await createOwner(
      runtime,
      companyId,
      { code, name: "Titolare", email: "owner@example.test" },
      passwordHash,
    );
    owner = await actorFor(ownerId);
    milano = await createSite(business, companyId, owner, "Milano");
    torino = await createSite(business, companyId, owner, "Torino");
    await setPersonSites(business, companyId, owner, owner.id, [milano, torino]);

    const roles = await readRoles(business, companyId, owner);
    const salesRole = roles.find((r) => r.readyKey === "sales")?.id;
    const readOnlyRole = roles.find((r) => r.readyKey === "read_only")?.id;
    if (!salesRole || !readOnlyRole) throw new Error("missing built-in roles");

    sellerA = await member("Giulia", salesRole, milano);
    sellerB = await member("Marco", salesRole, milano);
    torinoSeller = await member("Luca", salesRole, torino);
    readOnlyUser = await member("Elena", readOnlyRole, milano);

    // Custom role: quote read+update in site, contact read WITHOUT email.
    const noEmailRole = await createCustomRole(business, companyId, owner, {
      name: "No email seller",
      required: false,
      bundles: [
        { resource: "contact", operation: "read", fields: ["name", "notes"], scope: "site" },
        { resource: "contact", operation: "update", fields: ["notes"], scope: "site" },
        { resource: "quote", operation: "read", fields: ["title", "lines"], scope: "site" },
        { resource: "quote", operation: "update", fields: ["lines"], scope: "site" },
      ],
    });
    noEmailSeller = await member("Paolo", noEmailRole, milano);

    // Custom role: quote update WITHOUT quote read, contact email visible.
    const noReadRole = await createCustomRole(business, companyId, owner, {
      name: "No quote read",
      required: false,
      bundles: [
        {
          resource: "contact",
          operation: "read",
          fields: ["name", "email", "notes"],
          scope: "site",
        },
        { resource: "quote", operation: "update", fields: ["lines"], scope: "site" },
      ],
    });
    noReadSeller = await member("Sara", noReadRole, milano);

    // Install official plugins: tax-it, vendite, conversations, email.
    for (const id of ["com.weft.tax-it", VENDITE_ID, CONVERSATIONS_ID, "com.weft.email"]) {
      await installOfficialPlugin(business, companyId, owner, id);
    }
    await selectRegime(business, companyId, owner, "it");

    const product = await createProduct(business, companyId, owner, "Sedia");
    const variant = await createVariant(business, companyId, owner, product, "Faggio");
    const list = await createPriceList(business, companyId, owner, "Listino", "EUR", true);
    await setPrice(business, companyId, owner, list, variant, 10_000n);
    const price = (await listPrices(business, companyId, owner)).find(
      (row) => row.variantId === variant,
    );
    if (!price) throw new Error("missing price");
    priceId = price.id;

    // Connect Milano shop mailbox operated by owner (NOT sellerA!).
    await configureMailbox(
      { business, companyId, actor: owner },
      {
        address: "milano@shop.test",
        operator: owner.id,
        site: milano,
        delegated: true,
        consentPurpose: "service",
      },
    );

    await applyMutant(admin, QUOTE_EMAIL_MUTANTS, process.env.WEFT_QUOTE_EMAIL_MUTANT);
  }, 60_000);

  afterAll(async () => {
    vi.restoreAllMocks();
    await db?.drop();
    rmSync(fileRootDir, { recursive: true, force: true });
  });

  it("attaches the exact stored PDF bytes (same SHA-256), deduplicates double clicks, and handles uncertain results without resending", async () => {
    const contact = await createContact(business, companyId, sellerA, {
      kind: "person",
      name: "Anna Verdi",
      email: "anna@customer.test",
      siteId: milano,
    });
    await changePrintSettings(business, companyId, owner, {
      terms: "Esempio. ".repeat(3500),
      privacy: "Notice. ".repeat(1200),
      companyDetails: "",
    });
    const { quoteId, printId, printSha256 } = await makeQuote(sellerA, contact);
    await changePrintSettings(business, companyId, owner, { terms: "", companyDetails: "" });
    const view = await readQuoteEmailView(business, companyId, sellerA, quoteId);
    expect(view?.canSend).toBe(true);
    expect(view?.mailbox?.address).toBe("milano@shop.test");
    expect(view?.recipients).toEqual(["anna@customer.test"]);
    expect(view?.print?.mode).toBe("attachment");

    const sent: SentMail[] = [];
    const clientKey = randomUUID();
    const res1 = await sendQuoteEmail(
      business,
      companyId,
      sellerA,
      quoteId,
      {
        printId,
        revision: 1,
        recipient: "anna@customer.test",
        subject: "Preventivo personalizzato",
        body: "Buongiorno Anna, ecco il preventivo.",
        clientKey,
      },
      {
        root: fileRootDir,
        transport: async (mail) => {
          sent.push(mail);
          return true;
        },
      },
    );
    expect(res1.deduplicated).toBe(false);
    expect(res1.deliveryStatus).toBe("sent");
    expect(res1.deliveryMode).toBe("attachment");
    expect(sent).toHaveLength(1);
    const firstMail = sent[0];
    expect(firstMail?.from).toBe("milano@shop.test");
    expect(firstMail?.to).toBe("anna@customer.test");
    expect(firstMail?.attachment).not.toBeNull();
    const attachedBytes = Buffer.from(firstMail?.attachment?.data ?? "", "base64");
    expect(createHash("sha256").update(attachedBytes).digest("hex")).toBe(printSha256);

    // Double click / retry with same clientKey sends NOTHING a second time.
    const res2 = await sendQuoteEmail(
      business,
      companyId,
      sellerA,
      quoteId,
      {
        printId,
        revision: 1,
        recipient: "anna@customer.test",
        subject: "Preventivo personalizzato",
        body: "Buongiorno Anna, ecco il preventivo.",
        clientKey,
      },
      {
        root: fileRootDir,
        transport: async () => {
          throw new Error("transport must not be called on double click");
        },
      },
    );
    expect(res2.deduplicated).toBe(true);
    expect(res2.sendId).toBe(res1.sendId);
    expect(res2.deliveryStatus).toBe("sent");
    expect(sent).toHaveLength(1);

    // Uncertain result: transport returns false -> status stays 'uncertain', never resent.
    const uncertainKey = randomUUID();
    let calls = 0;
    const resU = await sendQuoteEmail(
      business,
      companyId,
      sellerA,
      quoteId,
      {
        printId,
        revision: 1,
        seenSendId: res1.sendId,
        seenSendStatus: "sent",
        recipient: "anna@customer.test",
        subject: "Secondo invio",
        body: "Testo",
        clientKey: uncertainKey,
      },
      {
        root: fileRootDir,
        transport: async () => {
          calls += 1;
          return false;
        },
      },
    );
    expect(resU.deliveryStatus).toBe("uncertain");
    expect(calls).toBe(1);

    // Retrying with the same key returns uncertain and never calls transport again.
    const resU2 = await sendQuoteEmail(
      business,
      companyId,
      sellerA,
      quoteId,
      {
        printId,
        revision: 1,
        recipient: "anna@customer.test",
        subject: "Secondo invio",
        body: "Testo",
        clientKey: uncertainKey,
      },
      {
        root: fileRootDir,
        transport: async () => {
          calls += 1;
          return true;
        },
      },
    );
    expect(resU2.deduplicated).toBe(true);
    expect(resU2.deliveryStatus).toBe("uncertain");
    expect(calls).toBe(1);
  });

  it("joins customer replies into the opened conversation, supports replying back, and follows handover", async () => {
    const contact = await createContact(business, companyId, sellerA, {
      kind: "person",
      name: "Carlo Bianchi",
      email: "carlo@customer.test",
      siteId: milano,
    });
    const { quoteId, printId } = await makeQuote(sellerA, contact);
    let sentMsgId = "";
    const res = await sendQuoteEmail(
      business,
      companyId,
      sellerA,
      quoteId,
      {
        printId,
        revision: 1,
        recipient: "carlo@customer.test",
        subject: "Preventivo Carlo",
        body: "In allegato il preventivo.",
        clientKey: randomUUID(),
      },
      {
        root: fileRootDir,
        transport: async (mail) => {
          sentMsgId = mail.messageId;
          return true;
        },
      },
    );
    expect(res.deliveryStatus).toBe("sent");

    // SellerA (assignee) opens the thread; SellerB (another Milano seller) cannot.
    const threadBefore = await readConversationThread(business, companyId, sellerA, res.threadId);
    expect(threadBefore?.messages).toHaveLength(1);
    expect(await readConversationThread(business, companyId, sellerB, res.threadId)).toBeNull();

    // Customer replies with In-Reply-To matching sentMsgId -> joins res.threadId and alerts sellerA!
    const delivered = await simulateMail(
      { business, companyId, actor: owner },
      {
        kind: "message",
        authenticated: true,
        from: "carlo@customer.test",
        to: "milano@shop.test",
        messageId: `<reply-${randomUUID()}@customer.test>`,
        inReplyTo: sentMsgId,
        references: [sentMsgId],
        subject: "Re: Preventivo Carlo",
        body: "Grazie, va benissimo!",
      },
    );
    expect(delivered).toBe(true);

    const alertsA = await listConversationAlerts(business, companyId, sellerA);
    expect(alertsA.some((a) => a.threadId === res.threadId)).toBe(true);
    const threadAfter = await readConversationThread(business, companyId, sellerA, res.threadId);
    expect(threadAfter?.messages.map((m) => m.direction)).toEqual(["outbound", "inbound"]);

    // An unrelated email from the same customer (no In-Reply-To) does NOT join the quote thread!
    await simulateMail(
      { business, companyId, actor: owner },
      {
        kind: "message",
        authenticated: true,
        from: "carlo@customer.test",
        to: "milano@shop.test",
        messageId: `<other-${randomUUID()}@customer.test>`,
        subject: "Altra domanda",
        body: "Email separata senza header di risposta.",
      },
    );
    const threadStillTwo = await readConversationThread(business, companyId, sellerA, res.threadId);
    expect(threadStillTwo?.messages).toHaveLength(2);

    // SellerA replies back from the opened thread using the same shop mailbox!
    let replyFrom = "";
    const replyRes = await sendConversationReply(business, companyId, sellerA, {
      threadId: res.threadId,
      clientKey: randomUUID(),
      body: "Perfetto, procediamo!",
      transport: async (mail) => {
        replyFrom = mail.from;
        return true;
      },
    });
    expect(replyRes.deliveryStatus).toBe("sent");
    expect(replyFrom).toBe("milano@shop.test");

    // Handover from sellerA to sellerB: sellerB now reads the thread, sellerA no longer does!
    await handOverContact(business, companyId, owner, contact, {
      from: sellerA.id,
      to: sellerB.id,
      reason: "given",
    });
    expect(await readConversationThread(business, companyId, sellerA, res.threadId)).toBeNull();
    const threadForB = await readConversationThread(business, companyId, sellerB, res.threadId);
    expect(threadForB?.messages).toHaveLength(3);
  });

  it("keeps other mailbox threads hidden from non-operator sellers across lists, counts, search, export and MCP", async () => {
    const secretSubject = `Riservato-${randomUUID().slice(0, 8)}`;
    await simulateMail(
      { business, companyId, actor: owner },
      {
        kind: "message",
        authenticated: true,
        from: "estraneo@other.test",
        to: "milano@shop.test",
        messageId: `<secret-${randomUUID()}@other.test>`,
        subject: secretSubject,
        body: "Messaggio riservato del titolare.",
      },
    );
    const ownerThreads = await listConversationThreads(business, companyId, owner, {});
    const secretThread = ownerThreads.rows.find((t) => t.contactName === "estraneo@other.test");
    expect(secretThread).toBeDefined();
    const secretId = secretThread?.id ?? "";

    const contact = await createContact(business, companyId, sellerA, {
      kind: "person",
      name: "Lucia Neri",
      email: "lucia@customer.test",
      siteId: milano,
    });
    const { quoteId, printId } = await makeQuote(sellerA, contact);
    const sent = await sendQuoteEmail(
      business,
      companyId,
      sellerA,
      quoteId,
      {
        printId,
        revision: 1,
        recipient: "lucia@customer.test",
        subject: "Preventivo Lucia",
        body: "Ecco il preventivo.",
        clientKey: randomUUID(),
      },
      { root: fileRootDir, transport: async () => true },
    );
    expect(sent.deliveryStatus).toBe("sent");

    // SellerA must NOT see secretThread in list, count, search, direct read, or alerts.
    const listA = await listConversationThreads(business, companyId, sellerA, {});
    expect(
      listA.rows.some((t) => t.id === secretId),
      "other thread hidden in list",
    ).toBe(false);
    expect(listA.rows.some((t) => t.id === sent.threadId)).toBe(true);

    const queueA = await readConversationQueue(business, companyId, sellerA, {
      search: "estraneo@other.test",
    });
    expect(
      queueA.rows.some((t) => t.id === secretId),
      "other thread hidden in search",
    ).toBe(false);
    expect(queueA.waiting, "other thread not counted in waiting").toBe(0);
    expect(
      await readConversationThread(business, companyId, sellerA, secretId),
      "other thread hidden on direct read",
    ).toBeNull();
    const alertsA = await listConversationAlerts(business, companyId, sellerA);
    expect(alertsA.some((a) => a.threadId === secretId)).toBe(false);

    // Export of Lucia (taken by owner per person_request rules) includes Lucia's quote email, NEVER secretThread.
    await handOverContact(business, companyId, owner, contact, {
      from: sellerA.id,
      to: owner.id,
      reason: "given",
    });
    const exported = await personRights(business, companyId, owner, contact, "export");
    const serialized = JSON.stringify(exported);
    expect(serialized).toContain("Ecco il preventivo.");
    expect(serialized).not.toContain(secretSubject);

    // MCP / weft_assistant has zero access to quote_email_* functions.
    await expect(
      withCompany(assistant, companyId, (client) =>
        client.query("select weft.quote_email_view($1)", [quoteId]),
      ),
    ).rejects.toThrow();
  });

  it("enforces permissions, shop boundary, email visibility and refusals", async () => {
    const contact = await createContact(business, companyId, sellerA, {
      kind: "person",
      name: "Dario Conti",
      email: "dario@customer.test",
      siteId: milano,
    });
    const { quoteId, printId } = await makeQuote(sellerA, contact);

    // Read-only user in the same shop: view says canSend=false, send refused.
    expect(
      (await readQuoteEmailView(business, companyId, readOnlyUser, quoteId))?.canSend,
      "read-only refused",
    ).toBe(false);
    await expect(
      sendQuoteEmail(
        business,
        companyId,
        readOnlyUser,
        quoteId,
        {
          printId,
          revision: 1,
          recipient: "dario@customer.test",
          subject: "Sub",
          body: "Body",
          clientKey: randomUUID(),
        },
        { root: fileRootDir, transport: async () => true },
      ),
      "read-only refused",
    ).rejects.toThrow(QuoteDeniedError);

    expect(
      (await readQuoteEmailView(business, companyId, torinoSeller, quoteId))?.canSend ?? false,
      "other-shop seller refused",
    ).toBe(false);
    await expect(
      sendQuoteEmail(
        business,
        companyId,
        torinoSeller,
        quoteId,
        {
          printId,
          revision: 1,
          recipient: "dario@customer.test",
          subject: "Sub",
          body: "Body",
          clientKey: randomUUID(),
        },
        { root: fileRootDir, transport: async () => true },
      ),
      "other-shop seller refused",
    ).rejects.toThrow(QuoteDeniedError);

    expect(
      (await readQuoteEmailView(business, companyId, noEmailSeller, quoteId))?.canSend,
      "no-email-visibility refused",
    ).toBe(false);
    await expect(
      sendQuoteEmail(
        business,
        companyId,
        noEmailSeller,
        quoteId,
        {
          printId,
          revision: 1,
          recipient: "dario@customer.test",
          subject: "Sub",
          body: "Body",
          clientKey: randomUUID(),
        },
        { root: fileRootDir, transport: async () => true },
      ),
      "no-email-visibility refused",
    ).rejects.toThrow(QuoteDeniedError);

    // Direct check for noReadSeller (who has quote update without quote read).
    const noReadOk = await withCompany(admin, companyId, (client) =>
      client.query<{ ok: boolean }>(
        "select weft.quote_email_contact_ok($1, q) as ok from weft.quotes q where q.id = $2",
        [noReadSeller.id, quoteId],
      ),
    );
    expect(noReadOk.rows[0]?.ok, "no-quote-read refused").toBe(false);
    await expect(
      sendQuoteEmail(
        business,
        companyId,
        noReadSeller,
        quoteId,
        {
          printId,
          revision: 1,
          recipient: "dario@customer.test",
          subject: "Sub",
          body: "Body",
          clientKey: randomUUID(),
        },
        { root: fileRootDir, transport: async () => true },
      ),
      "no-quote-read refused",
    ).rejects.toThrow(QuoteDeniedError);

    // Direct check for an owner who is NOT a member of Milano (has scope='all' grant, but not in site!).
    await setPersonSites(business, companyId, owner, owner.id, [torino]);
    const otherShopOwnerOk = await withCompany(admin, companyId, (client) =>
      client.query<{ ok: boolean }>(
        "select weft.quote_email_contact_ok($1, q) as ok from weft.quotes q where q.id = $2",
        [owner.id, quoteId],
      ),
    );
    expect(otherShopOwnerOk.rows[0]?.ok, "other-shop seller refused").toBe(false);
    await setPersonSites(business, companyId, owner, owner.id, [milano, torino]);

    // Contact refusal (mail opposition) stops sending.
    await opposeMail({ business, companyId, actor: owner }, "dario@customer.test");
    const viewRefused = await readQuoteEmailView(business, companyId, sellerA, quoteId);
    expect(viewRefused?.canSend).toBe(false);
    expect(viewRefused?.reason).toBe("refused");
    await expect(
      sendQuoteEmail(
        business,
        companyId,
        sellerA,
        quoteId,
        {
          printId,
          revision: 1,
          recipient: "dario@customer.test",
          subject: "Sub",
          body: "Body",
          clientKey: randomUUID(),
        },
        { root: fileRootDir, transport: async () => true },
      ),
      "opposed contact refused",
    ).rejects.toThrow(QuoteInputError);
  });

  it("refuses contact without email, quote not published, superseded revision, cancelled quote, and erased contact", async () => {
    const noEmailContact = await createContact(business, companyId, sellerA, {
      kind: "person",
      name: "Senza Email",
      siteId: milano,
    });
    const qNoEmail = await makeQuote(sellerA, noEmailContact);
    const vNoEmail = await readQuoteEmailView(business, companyId, sellerA, qNoEmail.quoteId);
    expect(vNoEmail?.canSend).toBe(false);
    expect(vNoEmail?.reason).toBe("no_email");

    const c2 = await createContact(business, companyId, sellerA, {
      kind: "person",
      name: "Non Stampato",
      email: "unprinted@customer.test",
      siteId: milano,
    });
    const qUnprinted = await makeQuote(sellerA, c2, "Bozza", false);
    const vUnprinted = await readQuoteEmailView(business, companyId, sellerA, qUnprinted.quoteId);
    expect(vUnprinted?.canSend).toBe(false);
    expect(vUnprinted?.reason).toBe("not_published");

    const qRev = await makeQuote(sellerA, c2, "Revisionabile", true);
    await reviseQuote(business, companyId, sellerA, qRev.quoteId);
    await expect(
      sendQuoteEmail(
        business,
        companyId,
        sellerA,
        qRev.quoteId,
        {
          printId: qRev.printId,
          revision: 1,
          recipient: "unprinted@customer.test",
          subject: "Vecchia",
          body: "Testo",
          clientKey: randomUUID(),
        },
        { root: fileRootDir, transport: async () => true },
      ),
    ).rejects.toThrow(/superseded/);

    const qCanc = await makeQuote(sellerA, c2, "Annullato", true);
    await cancelQuote(business, companyId, sellerA, qCanc.quoteId);
    await expect(
      sendQuoteEmail(
        business,
        companyId,
        sellerA,
        qCanc.quoteId,
        {
          printId: qCanc.printId,
          revision: 1,
          recipient: "unprinted@customer.test",
          subject: "Annullato",
          body: "Testo",
          clientKey: randomUUID(),
        },
        { root: fileRootDir, transport: async () => true },
      ),
    ).rejects.toThrow(/cancelled/);

    const cErase = await createContact(business, companyId, sellerA, {
      kind: "person",
      name: "Da Cancellare",
      email: "erase@customer.test",
      siteId: milano,
    });
    const qErase = await makeQuote(sellerA, cErase, "Preventivo da cancellare", true);
    await withCompany(admin, companyId, (client) =>
      client.query("update weft.contacts set erased_at = now() where id = $1", [cErase]),
    );
    const vErased = await readQuoteEmailView(business, companyId, sellerA, qErase.quoteId);
    expect(vErased).toBeNull();
    await expect(
      sendQuoteEmail(
        business,
        companyId,
        sellerA,
        qErase.quoteId,
        {
          printId: qErase.printId,
          revision: 1,
          recipient: "erase@customer.test",
          subject: "Erased",
          body: "Testo",
          clientKey: randomUUID(),
        },
        { root: fileRootDir, transport: async () => true },
      ),
    ).rejects.toThrow(/erased|not allowed/);
  });

  it("handles merged contacts, disconnected mailbox, and replaced operator", async () => {
    const cOld = await createContact(business, companyId, sellerA, {
      kind: "person",
      name: "Vecchio Contatto",
      email: "merged@customer.test",
      siteId: milano,
    });
    const cSurv = await createContact(business, companyId, sellerB, {
      kind: "person",
      name: "Contatto Superstite",
      siteId: milano,
    });
    const qMerge = await makeQuote(sellerA, cOld, "Preventivo unito", true);
    let sentId = "";
    const res = await sendQuoteEmail(
      business,
      companyId,
      sellerA,
      qMerge.quoteId,
      {
        printId: qMerge.printId,
        revision: 1,
        recipient: "merged@customer.test",
        subject: "Preventivo unito",
        body: "Testo",
        clientKey: randomUUID(),
      },
      {
        root: fileRootDir,
        transport: async (m) => {
          sentId = m.messageId;
          return true;
        },
      },
    );
    await mergeContacts(business, companyId, owner, cSurv, cOld);
    const okReply = await simulateMail(
      { business, companyId, actor: owner },
      {
        kind: "message",
        authenticated: true,
        from: "merged@customer.test",
        to: "milano@shop.test",
        messageId: `<merged-reply-${randomUUID()}@customer.test>`,
        inReplyTo: sentId,
        references: [sentId],
        subject: "Re: Preventivo unito",
        body: "Risposta dopo fusione.",
      },
    );
    expect(okReply).toBe(true);
    const mergedThread = await readConversationThread(business, companyId, sellerB, res.threadId);
    expect(mergedThread?.messages.some((m) => m.body === "Risposta dopo fusione.")).toBe(true);
    // SellerA no longer sees the thread after merge into SellerB's contact.
    expect(await readConversationThread(business, companyId, sellerA, res.threadId)).toBeNull();

    const cTorino = await createContact(business, companyId, torinoSeller, {
      kind: "person",
      name: "Cliente Torino",
      email: "torino@customer.test",
      siteId: torino,
    });
    const qTorino = await makeQuote(torinoSeller, cTorino);
    const vNoBox = await readQuoteEmailView(business, companyId, torinoSeller, qTorino.quoteId);
    expect(vNoBox?.canSend).toBe(false);
    expect(vNoBox?.reason).toBe("no_mailbox");

    const roles = await readRoles(business, companyId, owner);
    const mgrRole = roles.find((r) => r.readyKey === "site_manager")?.id;
    if (!mgrRole) throw new Error("missing site_manager role");
    const op1 = await member("OperatoreUno", mgrRole, torino);
    const op2 = await member("OperatoreDue", mgrRole, torino);
    await configureMailbox(
      { business, companyId, actor: owner },
      {
        address: "torino@shop.test",
        operator: op1.id,
        site: torino,
        delegated: true,
        consentPurpose: "service",
      },
    );
    await deactivatePerson(business, companyId, owner, op1.id);
    const vDeact = await readQuoteEmailView(business, companyId, torinoSeller, qTorino.quoteId);
    expect(vDeact?.canSend).toBe(false);
    expect(vDeact?.reason).toBe("no_mailbox");

    await configureMailbox(
      { business, companyId, actor: owner },
      {
        address: "torino@shop.test",
        operator: op2.id,
        site: torino,
        delegated: true,
        consentPurpose: "service",
      },
    );
    const vReplaced = await readQuoteEmailView(business, companyId, torinoSeller, qTorino.quoteId);
    expect(vReplaced?.canSend).toBe(true);
    expect(vReplaced?.mailbox?.address).toBe("torino@shop.test");

    await revokeMailbox({ business, companyId, actor: owner }, vReplaced?.mailbox?.id ?? "");
    const vRevoked = await readQuoteEmailView(business, companyId, torinoSeller, qTorino.quoteId);
    expect(vRevoked?.canSend).toBe(false);
    expect(vRevoked?.reason).toBe("no_mailbox");
  });

  it("refuses a previously published incomplete PDF before email when both texts are now required", async () => {
    const contact = await createContact(business, companyId, sellerA, {
      kind: "person",
      name: "Guest",
      email: "guest@customer.test",
      siteId: milano,
    });
    const { quoteId, printId } = await makeQuote(sellerA, contact);
    await changePrintSettings(business, companyId, owner, {
      terms: "Sale",
      privacy: "Notice",
      requireTexts: true,
      companyDetails: "",
    });
    try {
      expect(await readQuoteEmailView(business, companyId, sellerA, quoteId)).toMatchObject({
        canSend: false,
        reason: "missing_texts",
      });
      const transport = vi.fn(async () => true);
      await expect(
        sendQuoteEmail(
          business,
          companyId,
          sellerA,
          quoteId,
          {
            printId,
            revision: 1,
            recipient: "guest@customer.test",
            subject: "Quote",
            body: "Attached",
            clientKey: randomUUID(),
          },
          { root: fileRootDir, transport },
        ),
      ).rejects.toThrow(/missing_texts/);
      expect(transport).not.toHaveBeenCalled();
    } finally {
      await changePrintSettings(business, companyId, owner, { terms: "", companyDetails: "" });
    }
  });

  it("offers the right print again after a wrong one and a reprint of the right one", async () => {
    const contact = await createContact(business, companyId, sellerA, {
      kind: "person",
      name: "Return",
      email: "return@customer.test",
      siteId: milano,
    });
    const { quoteId } = await makeQuote(sellerA, contact, "Return", false);
    const print = async (terms: string) => {
      await changePrintSettings(business, companyId, owner, { terms, companyDetails: "" });
      return printQuote(business, companyId, sellerA, quoteId, "it", fileRootDir);
    };
    const offered = async () =>
      (await readQuoteEmailView(business, companyId, sellerA, quoteId))?.print?.id;
    try {
      const right = await print("Consegna in trenta giorni.");
      const wrong = await print("Consegna in tre giorni.");
      expect(await offered()).toBe(wrong.id);
      await print("Consegna in trenta giorni.");
      expect(await offered()).toBe(right.id);
    } finally {
      await changePrintSettings(business, companyId, owner, { terms: "", companyDetails: "" });
    }
  });

  it("falls back to the existing protected /files/s link when the stored PDF exceeds 512 KiB", async () => {
    const contact = await createContact(business, companyId, sellerA, {
      kind: "person",
      name: "Grande Pdf",
      email: "large@customer.test",
      siteId: milano,
    });
    const { quoteId } = await makeQuote(sellerA, contact, "Preventivo grande", false);
    await changePrintSettings(business, companyId, owner, {
      terms: "Sale",
      privacy: "A\n".repeat(29_997) + "AB",
      companyDetails: "",
    });
    const big = await printQuote(business, companyId, sellerA, quoteId, "it", fileRootDir);
    await changePrintSettings(business, companyId, owner, { terms: "", companyDetails: "" });
    const bigPrintId = big.id;
    expect(big.byteSize).toBeGreaterThan(QUOTE_EMAIL_MAX_ATTACHMENT_BYTES);

    const view = await readQuoteEmailView(business, companyId, sellerA, quoteId);
    expect(view?.canSend).toBe(true);
    expect(view?.print?.mode).toBe("link");

    await expect(
      sendQuoteEmail(
        business,
        companyId,
        sellerA,
        quoteId,
        {
          printId: bigPrintId,
          revision: 1,
          recipient: "large@customer.test",
          subject: "Troppo grande",
          body: "Testo",
          clientKey: randomUUID(),
          mode: "attachment",
        },
        { root: fileRootDir, transport: async () => true },
      ),
    ).rejects.toThrow(/too_large/);

    let sentMail: SentMail | null = null;
    const res = await sendQuoteEmail(
      business,
      companyId,
      sellerA,
      quoteId,
      {
        printId: bigPrintId,
        revision: 1,
        recipient: "large@customer.test",
        subject: "Preventivo con link",
        body: "Scarica il preventivo dal link.",
        clientKey: randomUUID(),
        mode: "link",
        baseUrl: "https://crm.example.test",
      },
      {
        root: fileRootDir,
        transport: async (mail) => {
          sentMail = mail;
          return true;
        },
      },
    );
    expect(res.deliveryStatus).toBe("sent");
    expect(res.deliveryMode).toBe("link");
    expect(res.shareUrl).toMatch(/^https:\/\/crm\.example\.test\/files\/s\?file=/);
    const captured = sentMail as SentMail | null;
    expect(captured?.attachment).toBeNull();
    expect(captured?.body).toContain(res.shareUrl ?? "");

    const parsedUrl = new URL(res.shareUrl ?? "");
    const assetId = parsedUrl.searchParams.get("file") ?? "";
    const token = parsedUrl.hash.slice(1);
    const preview = await previewQuoteShare(business, companyId, assetId, token);
    expect(preview).not.toBeNull();
    expect(preview && "outdated" in preview).toBe(false);
    const download = await openShareDownload(business, companyId, assetId, token, randomUUID());
    expect(download).toBeDefined();
    expect(download?.byteSize).toBe(big.byteSize);
    const downloaded = await new Response(download!.body).arrayBuffer();
    expect(createHash("sha256").update(new Uint8Array(downloaded)).digest("hex")).toBe(big.sha256);
  });

  it("prevents runtime and import from forging the quote_mail thread mark", async () => {
    const boxes = await withCompany(admin, companyId, (client) =>
      client.query<{ channel_id: string }>(
        "select channel_id from weft.mailboxes where address = 'milano@shop.test'",
      ),
    );
    const channelId = boxes.rows[0]?.channel_id;
    // Direct writes by runtime/business/assistant roles are denied by RLS/grants.
    for (const pool of [business, runtime, assistant]) {
      await expect(
        withCompany(pool, companyId, (client) =>
          client.query(
            `insert into weft.conversation_threads(company_id, channel_id, received_by, peer_address, quote_mail)
             values ($1, $2, $3, 'forged@example.test', true)`,
            [companyId, channelId, owner.id],
          ),
        ),
      ).rejects.toThrow();
    }
    // Privileged migrator insert without calling quote_email_begin is refused by trigger,
    // even if a session setting is forged!
    await expect(
      withCompany(admin, companyId, async (client) => {
        await client.query("select pg_catalog.set_config('weft.quote_mail_thread', 'on', true)");
        await client.query(
          `insert into weft.conversation_threads(company_id, channel_id, received_by, peer_address, quote_mail)
           values ($1, $2, $3, 'forged@example.test', true)`,
          [companyId, channelId, owner.id],
        );
      }),
      "runtime insert refused",
    ).rejects.toThrow(/quote mail thread denied/);

    // Real paths (ordinary message, mail plugin simulator, plugin channel message, historical import)
    // must ALL leave quote_mail = false on every created thread.
    const beforeThreads = await withCompany(admin, companyId, (client) =>
      client.query<{ id: string }>(
        "select id from weft.conversation_threads where company_id = $1",
        [companyId],
      ),
    );
    const priorIds = new Set(beforeThreads.rows.map((r) => r.id));

    const ordinary = await receiveConversationMessage(business, companyId, owner, {
      kind: "simulated",
      lineKey: "sim_check",
      peerName: "Mario",
      peerAddress: "mario@sim.test",
      subject: "Ciao",
      body: "Messaggio ordinario",
    });
    const pluginMsg = await receiveConversationMessage(business, companyId, owner, {
      kind: "email",
      lineKey: "plugin_mail_check",
      peerName: "Plugin Peer",
      peerAddress: "plugin-peer@customer.test",
      subject: "Plugin inbound",
      body: "Messaggio da canale plugin",
    });
    const simOk = await simulateMail(
      { business, companyId, actor: owner },
      {
        kind: "message",
        authenticated: true,
        from: "ordinary-inbound@customer.test",
        to: "milano@shop.test",
        messageId: `<ord-${randomUUID()}@customer.test>`,
        subject: "Inbound ordinario",
        body: "Testo",
      },
    );
    expect(simOk).toBe(true);
    const impSession = await openImportSession(business, companyId, owner, {
      adapterKind: "conversations",
      source: "legacy",
      batchKey: "b1",
    });
    const imp = await importConversation(business, companyId, owner, impSession, {
      sourceTable: "legacy_messages",
      sourceKey: `conv-${randomUUID()}`,
      channelKind: "email",
      lineKey: "legacy_mail",
      channelLabel: "Legacy",
      externalThreadId: `ext-t-${randomUUID()}`,
      externalId: `ext-m-${randomUUID()}`,
      direction: "outbound",
      deliveryStatus: "sent",
      threadState: "open",
      peerAddress: "legacy@customer.test",
      subject: "Storico",
      sentAt: "2024-01-10T10:00:00Z",
      body: "Messaggio storico",
      authorId: owner.id,
      origin: "email",
      label: "operational",
    });
    await closeImportSession(business, companyId, owner, impSession, "completed");
    expect(imp.outcome).toBe("applied");
    const afterThreads = await withCompany(admin, companyId, (client) =>
      client.query<{ id: string; peer_address: string | null; quote_mail: boolean }>(
        "select id, peer_address, quote_mail from weft.conversation_threads where company_id = $1",
        [companyId],
      ),
    );
    const created = afterThreads.rows.filter((r) => !priorIds.has(r.id));
    expect(created.length).toBeGreaterThanOrEqual(4);
    expect(created.some((r) => r.id === ordinary.threadId)).toBe(true);
    expect(created.some((r) => r.id === pluginMsg.threadId)).toBe(true);
    expect(created.some((r) => r.peer_address === "ordinary-inbound@customer.test")).toBe(true);
    expect(created.some((r) => r.peer_address === "legacy@customer.test")).toBe(true);
    expect(created.every((r) => r.quote_mail === false)).toBe(true);
  });

  it("P1.1: refuses a second tab send until the page refreshes with the latest send id", async () => {
    const contact = await createContact(business, companyId, sellerA, {
      kind: "person",
      name: "Due Schede",
      email: "twotabs@customer.test",
      siteId: milano,
    });
    const { quoteId, printId } = await makeQuote(sellerA, contact, "Preventivo due schede");
    let calls = 0;
    const [a, b] = await Promise.allSettled([
      sendQuoteEmail(
        business,
        companyId,
        sellerA,
        quoteId,
        {
          printId,
          revision: 1,
          recipient: "twotabs@customer.test",
          subject: "Preventivo",
          body: "Testo",
          clientKey: randomUUID(),
          seenSendId: null,
        } as Parameters<typeof sendQuoteEmail>[4] & { seenSendId: string | null },
        {
          root: fileRootDir,
          transport: async () => {
            calls += 1;
            return true;
          },
        },
      ),
      sendQuoteEmail(
        business,
        companyId,
        sellerA,
        quoteId,
        {
          printId,
          revision: 1,
          recipient: "twotabs@customer.test",
          subject: "Preventivo",
          body: "Testo",
          clientKey: randomUUID(),
          seenSendId: null,
        } as Parameters<typeof sendQuoteEmail>[4] & { seenSendId: string | null },
        {
          root: fileRootDir,
          transport: async () => {
            calls += 1;
            return true;
          },
        },
      ),
    ]);
    const ok = [a, b].filter((r) => r.status === "fulfilled");
    const err = [a, b].filter((r) => r.status === "rejected");
    expect(ok).toHaveLength(1);
    expect(err).toHaveLength(1);
    expect(calls).toBe(1);
    const firstId = ok[0]?.status === "fulfilled" ? ok[0].value.sendId : "";
    // Intentional resend from refreshed page with seenSendId = firstId succeeds.
    const resend = await sendQuoteEmail(
      business,
      companyId,
      sellerA,
      quoteId,
      {
        printId,
        revision: 1,
        recipient: "twotabs@customer.test",
        subject: "Preventivo reinvio",
        body: "Testo reinvio",
        clientKey: randomUUID(),
        seenSendId: firstId,
        seenSendStatus: "sent",
      },
      { root: fileRootDir, transport: async () => true },
    );
    expect(resend.deliveryStatus).toBe("sent");
  });

  it("P1.2 & P3.1: quote_email_live rechecks current recipient and envelope, and claim verifies attachment SHA-256", async () => {
    const contact = await createContact(business, companyId, sellerA, {
      kind: "person",
      name: "Cambio Email",
      email: "old-addr@customer.test",
      siteId: milano,
    });
    const { quoteId, printId } = await makeQuote(sellerA, contact, "Preventivo live check");
    // Record a send whose transport leaves it uncertain, then check claim SHA-256 and live recipient.
    const badClaim = await sendQuoteEmail(
      business,
      companyId,
      sellerA,
      quoteId,
      {
        printId,
        revision: 1,
        recipient: "old-addr@customer.test",
        subject: "Oggetto",
        body: "Testo",
        clientKey: randomUUID(),
      },
      { root: fileRootDir, transport: async () => false },
    );
    expect(badClaim.deliveryStatus).toBe("uncertain");

    // P3.1: direct claim with wrong attachment bytes (different SHA-256) must return no row!
    const q3 = await makeQuote(sellerA, contact, "Tamper2");
    const unc = await sendQuoteEmail(
      business,
      companyId,
      sellerA,
      q3.quoteId,
      {
        printId: q3.printId,
        revision: 1,
        recipient: "old-addr@customer.test",
        subject: "Sub",
        body: "Body",
        clientKey: randomUUID(),
      },
      { root: fileRootDir, transport: async () => false },
    );
    // Reset message to queued to test claim SHA-256 guard directly as weft_business.
    await withCompany(admin, companyId, (client) =>
      client.query(
        "update weft.conversation_messages set delivery_status = 'queued', mail_attachment = null where id = $1",
        [unc.messageId],
      ),
    );
    const storedPrint = await withCompany(admin, companyId, (client) =>
      client.query<{ byte_size: string }>(
        "select byte_size::text from weft.quote_prints where id = $1",
        [q3.printId],
      ),
    );
    const sameLenFake = Buffer.alloc(Number(storedPrint.rows[0]?.byte_size ?? 10), 0x41);
    const wrongClaim = await asViewer(business, companyId, sellerA, (client) =>
      client.query<{ status: string; reason: string | null }>(
        "select status, reason from weft.quote_email_claim($1, $2)",
        [unc.sendId, { name: "fake.pdf", data: sameLenFake.toString("base64") }],
      ),
    );
    expect(wrongClaim.rows[0]?.status, "claim rejects mismatched attachment sha256").toBe("failed");
    expect(wrongClaim.rows[0]?.reason).toBe("print_mismatch");

    // P1.2: install a gateway key, change contact email after claim, verify quote_email_live returns false!
    const keyRef = randomUUID();
    const emailPlugin = await withCompany(admin, companyId, (client) =>
      client.query<{ id: string }>(
        "select id from weft.plugins where plugin_id = 'com.weft.email'",
      ),
    );
    await withCompany(admin, companyId, (client) =>
      client.query(
        `insert into weft.connector_keys(company_id, id, plugin, connector, origin, key_id, sealed)
         values ($1, $2, $3, 'conversation_mail', 'https://mail.example.test', $4, $5)`,
        [companyId, keyRef, emailPlugin.rows[0]?.id, "a".repeat(32), Buffer.alloc(32, 1)],
      ),
    );
    const chRow = await withCompany(admin, companyId, (client) =>
      client.query<{ id: string }>(
        "select id from weft.contact_channels where company_id = $1 and contact_id = $2 and kind = 'email'",
        [companyId, contact],
      ),
    );
    await changeContactDetails(business, companyId, sellerA, contact, [
      {
        field: "email",
        id: chRow.rows[0]?.id ?? "",
        from: "old-addr@customer.test",
        to: "new-addr@customer.test",
      },
    ]);
    const liveAfterChange = await asViewer(business, companyId, sellerA, (client) =>
      client.query<{ ok: boolean }>("select weft.quote_email_live($1, $2, $3, $4, $5, $6) as ok", [
        badClaim.sendId,
        keyRef,
        "milano@shop.test",
        "old-addr@customer.test",
        "Oggetto",
        "Testo",
      ]),
    );
    expect(liveAfterChange.rows[0]?.ok, "live check refuses old address").toBe(false);
    // Clean up inserted test connector key so later tests see a clean state.
    await withCompany(admin, companyId, (client) =>
      client.query("delete from weft.connector_keys where id = $1", [keyRef]),
    );
  });

  it("P1.3: completes full erasure for a contact with attached send, link send, and uncertain send", async () => {
    const contact = await createContact(business, companyId, owner, {
      kind: "person",
      name: "Da Eliminare Tutto",
      email: "full-erase@customer.test",
      siteId: milano,
    });
    // 1. Attached send (sent)
    const q1 = await makeQuote(owner, contact, "Preventivo allegato");
    const s1 = await sendQuoteEmail(
      business,
      companyId,
      owner,
      q1.quoteId,
      {
        printId: q1.printId,
        revision: 1,
        recipient: "full-erase@customer.test",
        subject: "Allegato da cancellare",
        body: "Testo allegato",
        clientKey: randomUUID(),
      },
      { root: fileRootDir, transport: async () => true },
    );
    expect(s1.deliveryStatus).toBe("sent");

    // 2. Uncertain send
    const q2 = await makeQuote(owner, contact, "Preventivo incerto");
    const s2 = await sendQuoteEmail(
      business,
      companyId,
      owner,
      q2.quoteId,
      {
        printId: q2.printId,
        revision: 1,
        recipient: "full-erase@customer.test",
        subject: "Incerto da cancellare",
        body: "Testo incerto",
        clientKey: randomUUID(),
      },
      { root: fileRootDir, transport: async () => false },
    );
    expect(s2.deliveryStatus).toBe("uncertain");

    // 3. Large PDF link send
    const q3 = await makeQuote(owner, contact, "Preventivo link", false);
    const bigPdf = Buffer.concat([
      Buffer.from("%PDF-1.4\n"),
      Buffer.alloc(QUOTE_EMAIL_MAX_ATTACHMENT_BYTES + 2048, 0x20),
      Buffer.from("\n%%EOF\n"),
    ]);
    await storeObjectBytes(fileRootDir, companyId, bigPdf);
    const bigPrintId = randomUUID();
    await withCompany(admin, companyId, (client) =>
      client.query(
        `insert into weft.quote_prints(company_id, id, quote_id, sha256, byte_size, language, template_version, printed_by, published_at)
         values ($1, $2, $3, $4, $5, 'it', 1, $6, clock_timestamp())`,
        [
          companyId,
          bigPrintId,
          q3.quoteId,
          createHash("sha256").update(bigPdf).digest(),
          bigPdf.byteLength,
          owner.id,
        ],
      ),
    );
    const s3 = await sendQuoteEmail(
      business,
      companyId,
      owner,
      q3.quoteId,
      {
        printId: bigPrintId,
        revision: 1,
        recipient: "full-erase@customer.test",
        subject: "Link da cancellare",
        body: "Testo link",
        clientKey: randomUUID(),
        mode: "link",
        baseUrl: "https://crm.example.test",
      },
      { root: fileRootDir, transport: async () => true },
    );
    expect(s3.deliveryStatus).toBe("sent");
    const parsed = new URL(s3.shareUrl ?? "");
    const assetId = parsed.searchParams.get("file") ?? "";
    const token = parsed.hash.slice(1);
    expect(await previewQuoteShare(business, companyId, assetId, token)).not.toBeNull();

    // Whole erasure via normal personRights path: contact has quotes so erase
    // enters review and runs hold_subject, removing quote_shares and private_assets
    // without quote_email_sends blocking deletion (share_id becomes null).
    const firstStep = await personRights(business, companyId, owner, contact, "erase");
    expect(firstStep).toMatchObject({ review: false });
    // Link is already closed and PDF asset deleted!
    expect(await previewQuoteShare(business, companyId, assetId, token)).toBeNull();
    const afterHold = await withCompany(admin, companyId, (client) =>
      client.query<{ shares: string; assets: string; non_null_share: string }>(
        `select
           (select count(*)::text from weft.quote_shares where company_id = $1 and quote_id = $2) as shares,
           (select count(*)::text from weft.private_assets where company_id = $1 and id = $3) as assets,
           (select count(*)::text from weft.quote_email_sends where company_id = $1 and quote_id = $2 and share_id is not null) as non_null_share`,
        [companyId, q3.quoteId, assetId],
      ),
    );
    expect(afterHold.rows[0]).toEqual({ shares: "0", assets: "0", non_null_share: "0" });
    // Unaccepted quotes are erased with the contact, so no send is possible on any of the three.
    for (const qid of [q1.quoteId, q2.quoteId, q3.quoteId]) {
      const heldView = await readQuoteEmailView(business, companyId, owner, qid);
      expect(heldView).toBeNull();
    }
    expect(s1.deliveryStatus).toBe("sent");
    expect(s2.deliveryStatus).toBe("uncertain");
  });

  it("P1.4: hides recipient and subject from former sender who lost thread and email visibility", async () => {
    const contact = await createContact(business, companyId, sellerA, {
      kind: "person",
      name: "Riservato Vista",
      email: "hidden-view@customer.test",
      siteId: milano,
    });
    const { quoteId, printId } = await makeQuote(sellerA, contact, "Preventivo vista");
    await sendQuoteEmail(
      business,
      companyId,
      sellerA,
      quoteId,
      {
        printId,
        revision: 1,
        recipient: "hidden-view@customer.test",
        subject: "Oggetto riservato",
        body: "Testo",
        clientKey: randomUUID(),
      },
      { root: fileRootDir, transport: async () => true },
    );
    // Hand over contact to sellerB, and put sellerA on a role that reads quotes in Milano without contact email.
    await handOverContact(business, companyId, owner, contact, {
      from: sellerA.id,
      to: sellerB.id,
      reason: "given",
    });
    const quoteOnlyRole = await createCustomRole(business, companyId, owner, {
      name: "Quote reader no email",
      required: false,
      bundles: [
        { resource: "contact", operation: "read", fields: ["name"], scope: "site" },
        { resource: "quote", operation: "read", fields: ["title", "lines"], scope: "site" },
      ],
    });
    const roles = await readRoles(business, companyId, owner);
    const salesRole = roles.find((r) => r.readyKey === "sales")?.id ?? "";
    await setPersonRoles(business, companyId, owner, sellerA.id, [quoteOnlyRole]);
    try {
      const view = await readQuoteEmailView(business, companyId, sellerA, quoteId);
      expect(view?.canSend).toBe(false);
      expect(view?.sends).toHaveLength(1);
      expect(view?.sends[0]?.recipient, "former sender recipient hidden").toBeNull();
      expect(view?.sends[0]?.subject, "former sender subject hidden").toBeNull();
      expect(view?.sends[0]?.mailbox, "former sender mailbox hidden").toBeNull();
      expect(view?.sends[0]?.threadId, "former sender threadId hidden").toBeNull();
      expect(view?.sends[0]?.deliveryMode, "former sender deliveryMode hidden").toBeNull();
      expect(view?.sends[0]?.canOpenThread).toBe(false);
      expect(view?.sends[0]?.createdAt).toBeTruthy();
      expect(view?.sends[0]?.deliveryStatus).toBe("sent");
    } finally {
      await setPersonRoles(business, companyId, owner, sellerA.id, [salesRole]);
    }
  });

  it("P2.1: retries a queued send left before claim with the same clientKey and actually sends it", async () => {
    const contact = await createContact(business, companyId, sellerA, {
      kind: "person",
      name: "Coda Retry",
      email: "queued-retry@customer.test",
      siteId: milano,
    });
    const { quoteId, printId } = await makeQuote(sellerA, contact, "Preventivo coda");
    const key = randomUUID();
    // Simulate a send recorded as queued (before claim) by resetting after uncertain.
    const initial = await sendQuoteEmail(
      business,
      companyId,
      sellerA,
      quoteId,
      {
        printId,
        revision: 1,
        recipient: "queued-retry@customer.test",
        subject: "In coda",
        body: "Testo coda",
        clientKey: key,
      },
      { root: fileRootDir, transport: async () => false },
    );
    await withCompany(admin, companyId, (client) =>
      client.query(
        "update weft.conversation_messages set delivery_status = 'queued', mail_attachment = null where id = $1",
        [initial.messageId],
      ),
    );
    let transportCalls = 0;
    const retried = await sendQuoteEmail(
      business,
      companyId,
      sellerA,
      quoteId,
      {
        printId,
        revision: 1,
        recipient: "queued-retry@customer.test",
        subject: "In coda",
        body: "Testo coda",
        clientKey: key,
      },
      {
        root: fileRootDir,
        transport: async () => {
          transportCalls += 1;
          return true;
        },
      },
    );
    expect(transportCalls).toBe(1);
    expect(retried.deliveryStatus).toBe("sent");
    expect(retried.sendId).toBe(initial.sendId);
  });

  it("P2.2: lets mailbox operator read the quote thread and delivers replies to operator if assignee loses role", async () => {
    const contact = await createContact(business, companyId, sellerA, {
      kind: "person",
      name: "Operatore e Ruolo",
      email: "op-thread@customer.test",
      siteId: milano,
    });
    const { quoteId, printId } = await makeQuote(sellerA, contact, "Preventivo operatore");
    let sentMsgId = "";
    const sent = await sendQuoteEmail(
      business,
      companyId,
      sellerA,
      quoteId,
      {
        printId,
        revision: 1,
        recipient: "op-thread@customer.test",
        subject: "Preventivo operatore",
        body: "Testo",
        clientKey: randomUUID(),
      },
      {
        root: fileRootDir,
        transport: async (m) => {
          sentMsgId = m.messageId;
          return true;
        },
      },
    );
    // Mailbox operator (owner) CAN read the thread for sellerA's contact in Milano!
    const opThread = await readConversationThread(business, companyId, owner, sent.threadId);
    expect(opThread, "mailbox operator reads quote thread").not.toBeNull();
    // Another seller in Milano (sellerB) still CANNOT read it.
    expect(await readConversationThread(business, companyId, sellerB, sent.threadId)).toBeNull();
    // Even another owner in Milano who is NOT the mailbox operator CANNOT read it ("Nobody else").
    const roles = await readRoles(business, companyId, owner);
    const ownerRole = roles.find((r) => r.readyKey === "owner")?.id ?? "";
    const salesRole = roles.find((r) => r.readyKey === "sales")?.id ?? "";
    const readOnlyRole = roles.find((r) => r.readyKey === "read_only")?.id ?? "";
    await setPersonRoles(business, companyId, owner, sellerB.id, [ownerRole]);
    try {
      expect(
        await readConversationThread(business, companyId, sellerB, sent.threadId),
        "other seller cannot read quote thread",
      ).toBeNull();
    } finally {
      await setPersonRoles(business, companyId, owner, sellerB.id, [salesRole]);
    }

    // Remove sellerA's role (give read_only, which lacks contact update notes -> mail_reader_ok is false).
    await setPersonRoles(business, companyId, owner, sellerA.id, [readOnlyRole]);
    try {
      const delivered = await simulateMail(
        { business, companyId, actor: owner },
        {
          kind: "message",
          authenticated: true,
          from: "op-thread@customer.test",
          to: "milano@shop.test",
          messageId: `<op-reply-${randomUUID()}@customer.test>`,
          inReplyTo: sentMsgId,
          references: [sentMsgId],
          subject: "Re: Preventivo operatore",
          body: "Risposta mentre il venditore ha perso il ruolo.",
        },
      );
      expect(delivered).toBe(true);
      const opAlerts = await listConversationAlerts(business, companyId, owner);
      expect(opAlerts.some((a) => a.threadId === sent.threadId)).toBe(true);
    } finally {
      await setPersonRoles(business, companyId, owner, sellerA.id, [salesRole]);
    }
  });

  it("P2.3 & P2.4: keeps email links independent from each other and ordinary panel, and exports subject and recipient", async () => {
    const contact = await createContact(business, companyId, owner, {
      kind: "person",
      name: "Link e Export",
      email: "links-export@customer.test",
      siteId: milano,
    });
    const { quoteId } = await makeQuote(owner, contact, "Preventivo link multipli", false);
    const bigPdf = Buffer.concat([
      Buffer.from("%PDF-1.4\n"),
      Buffer.alloc(QUOTE_EMAIL_MAX_ATTACHMENT_BYTES + 2048, 0x20),
      Buffer.from("\n%%EOF\n"),
    ]);
    await storeObjectBytes(fileRootDir, companyId, bigPdf);
    const bigPrintId = randomUUID();
    await withCompany(admin, companyId, (client) =>
      client.query(
        `insert into weft.quote_prints(company_id, id, quote_id, sha256, byte_size, language, template_version, printed_by, published_at)
         values ($1, $2, $3, $4, $5, 'it', 1, $6, clock_timestamp())`,
        [
          companyId,
          bigPrintId,
          quoteId,
          createHash("sha256").update(bigPdf).digest(),
          bigPdf.byteLength,
          owner.id,
        ],
      ),
    );
    const s1 = await sendQuoteEmail(
      business,
      companyId,
      owner,
      quoteId,
      {
        printId: bigPrintId,
        revision: 1,
        recipient: "links-export@customer.test",
        subject: "Oggetto esportato",
        body: "Primo link",
        clientKey: randomUUID(),
        mode: "link",
        baseUrl: "https://crm.example.test",
      },
      { root: fileRootDir, transport: async () => true },
    );
    const u1 = new URL(s1.shareUrl ?? "");
    const a1 = u1.searchParams.get("file") ?? "";
    const t1 = u1.hash.slice(1);

    // Ordinary supplier-link panel must NOT show the email link as its own!
    const ordinaryPanel = await readQuoteShare(business, companyId, owner, quoteId);
    expect(ordinaryPanel?.live).toBe(false);

    // Revoking ordinary panel does NOT close the email link.
    await revokeQuoteShare(business, companyId, owner, quoteId);
    expect(await previewQuoteShare(business, companyId, a1, t1)).not.toBeNull();

    // A second email link send (even uncertain) does NOT revoke the first email link!
    await sendQuoteEmail(
      business,
      companyId,
      owner,
      quoteId,
      {
        printId: bigPrintId,
        revision: 1,
        recipient: "links-export@customer.test",
        subject: "Secondo link",
        body: "Secondo link",
        clientKey: randomUUID(),
        mode: "link",
        baseUrl: "https://crm.example.test",
        seenSendId: s1.sendId,
        seenSendStatus: s1.deliveryStatus,
      },
      { root: fileRootDir, transport: async () => false },
    );
    expect(await previewQuoteShare(business, companyId, a1, t1)).not.toBeNull();

    // P2.4: export contains both subject and recipient on the message!
    const exported = await personRights(business, companyId, owner, contact, "export");
    const messages = (exported as { data?: { messages?: Array<Record<string, unknown>> } })?.data
      ?.messages;
    expect(
      messages?.some(
        (m) => m.subject === "Oggetto esportato" && m.recipient === "links-export@customer.test",
      ),
    ).toBe(true);

    // Cancelling the quote closes the email link too.
    await cancelQuote(business, companyId, owner, quoteId);
    expect(await previewQuoteShare(business, companyId, a1, t1)).toBeNull();
  });

  it("P2.6: treats a non-test mailbox without a connected gateway as not connected", async () => {
    const roma = await createSite(business, companyId, owner, "Roma");
    await setPersonSites(business, companyId, owner, owner.id, [milano, torino, roma]);
    // Remove any conversation_mail connector_keys so Roma's real-domain mailbox has no gateway.
    await withCompany(admin, companyId, (client) =>
      client.query("delete from weft.connector_keys where connector = 'conversation_mail'"),
    );
    await configureMailbox(
      { business, companyId, actor: owner },
      {
        address: "roma@shop.example",
        operator: owner.id,
        site: roma,
        delegated: true,
        consentPurpose: "service",
      },
    );
    const cRoma = await createContact(business, companyId, owner, {
      kind: "person",
      name: "Cliente Roma",
      email: "roma@customer.example",
      siteId: roma,
    });
    const qRoma = await makeQuote(owner, cRoma, "Preventivo Roma");
    const view = await readQuoteEmailView(business, companyId, owner, qRoma.quoteId);
    expect(view?.canSend).toBe(false);
    expect(view?.reason).toBe("no_mailbox");
  });

  it("P2.5: returns null without error when the database is at the previous migration (42883)", async () => {
    const missingFnErr = Object.assign(
      new Error("function weft.quote_email_view(uuid) does not exist"),
      {
        code: "42883",
      },
    );
    const fakePool = {
      connect: async () => ({
        on: () => undefined,
        removeListener: () => undefined,
        query: async (sql: string) => {
          if (sql.includes("quote_email_view")) throw missingFnErr;
          if (sql.includes("prove_")) return { rows: [{ person: owner.id }] };
          return { rows: [] };
        },
        release: () => undefined,
      }),
    } as unknown as pg.Pool;
    const view = await readQuoteEmailView(fakePool, companyId, owner, randomUUID());
    expect(view).toBeNull();
  });

  it("R2-P1: erasure request closes and wipes all quote-email threads (attached, link, uncertain, queued, reply) and blocks post-request replies", {
    timeout: 20_000,
  }, async () => {
    const emailAddr = "r2p1-wipe@customer.test";
    const subjMark = "SUBJ_R2P1_9f4a";
    const bodyMark = "BODY_R2P1_7c2e";
    const replyMark = "REPLY_R2P1_5b1d";
    const afterMark = "AFTER_R2P1_3e8f";
    const contact = await createContact(business, companyId, owner, {
      kind: "person",
      name: "Cancellazione Completa R2",
      email: emailAddr,
      siteId: milano,
    });
    // 1. Attached send (sent) + customer reply inside thread
    const q1 = await makeQuote(owner, contact, "R2P1 Allegato");
    let attachedMsgId = "";
    const s1 = await sendQuoteEmail(
      business,
      companyId,
      owner,
      q1.quoteId,
      {
        printId: q1.printId,
        revision: 1,
        recipient: emailAddr,
        subject: `${subjMark} allegato`,
        body: `${bodyMark} allegato`,
        clientKey: randomUUID(),
      },
      {
        root: fileRootDir,
        transport: async (m) => {
          attachedMsgId = m.messageId;
          return true;
        },
      },
    );
    expect(s1.deliveryStatus).toBe("sent");
    expect(
      await simulateMail(
        { business, companyId, actor: owner },
        {
          kind: "message",
          authenticated: true,
          from: emailAddr,
          to: "milano@shop.test",
          messageId: `<r2p1-reply-${randomUUID()}@customer.test>`,
          inReplyTo: attachedMsgId,
          references: [attachedMsgId],
          subject: `Re: ${subjMark}`,
          body: `${replyMark} risposta cliente`,
        },
      ),
    ).toBe(true);

    // 2. Link send (sent)
    const q2 = await makeQuote(owner, contact, "R2P1 Link", false);
    const bigPdf = Buffer.concat([
      Buffer.from("%PDF-1.4\n"),
      Buffer.alloc(QUOTE_EMAIL_MAX_ATTACHMENT_BYTES + 1024, 0x20),
      Buffer.from("\n%%EOF\n"),
    ]);
    await storeObjectBytes(fileRootDir, companyId, bigPdf);
    const bigPrintId = randomUUID();
    await withCompany(admin, companyId, (client) =>
      client.query(
        `insert into weft.quote_prints(company_id, id, quote_id, sha256, byte_size, language, template_version, printed_by, published_at)
         values ($1, $2, $3, $4, $5, 'it', 1, $6, clock_timestamp())`,
        [
          companyId,
          bigPrintId,
          q2.quoteId,
          createHash("sha256").update(bigPdf).digest(),
          bigPdf.byteLength,
          owner.id,
        ],
      ),
    );
    const s2 = await sendQuoteEmail(
      business,
      companyId,
      owner,
      q2.quoteId,
      {
        printId: bigPrintId,
        revision: 1,
        recipient: emailAddr,
        subject: `${subjMark} link`,
        body: `${bodyMark} link`,
        clientKey: randomUUID(),
        baseUrl: "https://weft.example.test",
      },
      { root: fileRootDir, transport: async () => true },
    );
    expect(s2.deliveryStatus).toBe("sent");
    const parsed = new URL(s2.shareUrl ?? "");
    const assetId = parsed.searchParams.get("file") ?? "";
    const token = parsed.hash.slice(1);

    // 3. Uncertain send (attached)
    const q3 = await makeQuote(owner, contact, "R2P1 Incerto");
    const s3 = await sendQuoteEmail(
      business,
      companyId,
      owner,
      q3.quoteId,
      {
        printId: q3.printId,
        revision: 1,
        recipient: emailAddr,
        subject: `${subjMark} incerto`,
        body: `${bodyMark} incerto`,
        clientKey: randomUUID(),
      },
      { root: fileRootDir, transport: async () => false },
    );
    expect(s3.deliveryStatus).toBe("uncertain");

    // 4. Queued send (stopped before claim)
    const q4 = await makeQuote(owner, contact, "R2P1 Coda");
    const s4 = await sendQuoteEmail(
      business,
      companyId,
      owner,
      q4.quoteId,
      {
        printId: q4.printId,
        revision: 1,
        recipient: emailAddr,
        subject: `${subjMark} coda`,
        body: `${bodyMark} coda`,
        clientKey: randomUUID(),
      },
      { root: fileRootDir, transport: async () => false },
    );
    await withCompany(admin, companyId, (client) =>
      client.query(
        "update weft.conversation_messages set delivery_status = 'queued', mail_attachment = null where id = $1",
        [s4.messageId],
      ),
    );

    // Trigger erasure request as owner via weft_business (unaccepted quotes erase immediately).
    const eraseRes = await personRights(business, companyId, owner, contact, "erase");
    expect(eraseRes).toMatchObject({ review: false });

    // All 4 threads are closed immediately for everyone (including owner/operator) and alerts cleared.
    const threadIds = [s1.threadId, s2.threadId, s3.threadId, s4.threadId];
    for (const tid of threadIds) {
      expect(
        await readConversationThread(business, companyId, owner, tid),
        "erased quote thread closed immediately",
      ).toBeNull();
    }
    expect(await previewQuoteShare(business, companyId, assetId, token)).toBeNull();

    // Check DB rows: threads wiped/closed, messages wiped, queued became failed, sent/uncertain kept result.
    const msgState = await withCompany(admin, companyId, (client) =>
      client.query<{
        id: string;
        body: string;
        mail_attachment: unknown;
        external_id: string | null;
        delivery_status: string;
      }>(
        `select id, body, mail_attachment, external_id, delivery_status
           from weft.conversation_messages where thread_id = any($1)`,
        [threadIds],
      ),
    );
    expect(msgState.rows.length).toBeGreaterThanOrEqual(5);
    expect(
      msgState.rows.every(
        (m) => m.body === "—" && m.mail_attachment === null && m.external_id === null,
      ),
    ).toBe(true);
    expect(msgState.rows.find((m) => m.id === s1.messageId)?.delivery_status).toBe("sent");
    expect(msgState.rows.find((m) => m.id === s3.messageId)?.delivery_status).toBe("uncertain");
    expect(msgState.rows.find((m) => m.id === s4.messageId)?.delivery_status).toBe("failed");

    const threadState = await withCompany(admin, companyId, (client) =>
      client.query<{
        peer_address: string | null;
        subject: string | null;
        state: string;
        awaiting_reply: boolean;
      }>(
        `select peer_address, subject, state, awaiting_reply
           from weft.conversation_threads where id = any($1)`,
        [threadIds],
      ),
    );
    expect(
      threadState.rows.every(
        (t) =>
          t.peer_address === null &&
          t.subject === null &&
          t.state === "closed" &&
          t.awaiting_reply === false,
      ),
    ).toBe(true);

    // Unaccepted quotes are erased and hidden from CRM (0186).
    const viewAfter = await readQuoteEmailView(business, companyId, owner, q1.quoteId);
    expect(viewAfter).toBeNull();

    // A customer reply arriving AFTER the erasure request must NOT reopen the thread or store text there.
    expect(
      await simulateMail(
        { business, companyId, actor: owner },
        {
          kind: "message",
          authenticated: true,
          from: emailAddr,
          to: "milano@shop.test",
          messageId: `<r2p1-after-${randomUUID()}@customer.test>`,
          inReplyTo: attachedMsgId,
          references: [attachedMsgId],
          subject: "Nuovo messaggio dopo richiesta",
          body: `${afterMark} dopo cancellazione`,
        },
      ),
    ).toBe(true);
    const msgsInQuoteThreads = await withCompany(admin, companyId, (client) =>
      client.query<{ body: string }>(
        "select body from weft.conversation_messages where thread_id = any($1)",
        [threadIds],
      ),
    );
    expect(msgsInQuoteThreads.rows.some((m) => m.body.includes(afterMark))).toBe(false);

    // Whole-DB scan across all weft and weft_index_data tables for subject, body, reply, and email markers.
    const scanHits = await withCompany(admin, companyId, async (client) => {
      const tables = await client.query<{ table_schema: string; table_name: string }>(
        `select table_schema, table_name from information_schema.tables
          where table_schema in ('weft', 'weft_index_data') and table_type = 'BASE TABLE'
          order by table_schema, table_name`,
      );
      const hits: Record<string, string[]> = {
        [subjMark]: [],
        [bodyMark]: [],
        [replyMark]: [],
        [emailAddr]: [],
      };
      for (const tbl of tables.rows) {
        const fq = `"${tbl.table_schema}"."${tbl.table_name}"`;
        for (const marker of Object.keys(hits)) {
          const found = await client.query<{ n: number }>(
            `select 1 as n from ${fq} t where t::text like $1 limit 1`,
            [`%${marker}%`],
          );
          if (found.rows.length > 0) hits[marker]?.push(`${tbl.table_schema}.${tbl.table_name}`);
        }
      }
      return hits;
    });
    expect(scanHits[subjMark]).toEqual([]);
    expect(scanHits[bodyMark]).toEqual([]);
    expect(scanHits[replyMark]).toEqual([]);
    // Email address remains ONLY in:
    // 1. weft.contact_channels & weft.duplicate_keys (contact held under quote privacy review),
    // 2. weft.conversation_threads ONLY on the new unlinked inbound thread created by the post-request email
    //    (zero matches on any of the 4 quote-email threads).
    // With 0186 unaccepted quotes are erased with the contact, so only the new unlinked
    // inbound thread in weft.conversation_threads holds the email address.
    expect(scanHits[emailAddr]).toEqual(["weft.conversation_threads"]);
    const qmailHits = await withCompany(admin, companyId, (client) =>
      client.query(
        "select id from weft.conversation_threads where id = any($1) and (peer_address like $2 or peer_name like $2)",
        [threadIds, `%${emailAddr}%`],
      ),
    );
    expect(qmailHits.rows).toHaveLength(0);
  });

  it("R2-P2.1: claim distinguishes busy (uncertain) from definitive failure (gateway gone, quote cancelled) and writes failed with reason", async () => {
    const contact = await createContact(business, companyId, owner, {
      kind: "person",
      name: "Claim Ragione",
      email: "claim-reason@customer.test",
      siteId: milano,
    });
    // 1. Busy (uncertain) stays uncertain and returns status 'busy'
    const qBusy = await makeQuote(owner, contact, "Claim Busy");
    const sBusy = await sendQuoteEmail(
      business,
      companyId,
      owner,
      qBusy.quoteId,
      {
        printId: qBusy.printId,
        revision: 1,
        recipient: "claim-reason@customer.test",
        subject: "Busy",
        body: "Busy body",
        clientKey: randomUUID(),
      },
      { root: fileRootDir, transport: async () => false },
    );
    expect(sBusy.deliveryStatus).toBe("uncertain");
    const busyClaim = await asViewer(business, companyId, owner, (client) =>
      client.query<{ status: string; reason: string | null }>(
        "select status, reason from weft.quote_email_claim($1, $2)",
        [sBusy.sendId, null],
      ),
    );
    expect(busyClaim.rows[0]).toMatchObject({ status: "busy" });

    // 2. Quote cancelled between begin and claim -> writes 'failed' with reason 'cancelled'
    const qCancel = await makeQuote(owner, contact, "Claim Cancel");
    const sCancel = await sendQuoteEmail(
      business,
      companyId,
      owner,
      qCancel.quoteId,
      {
        printId: qCancel.printId,
        revision: 1,
        recipient: "claim-reason@customer.test",
        subject: "Cancel",
        body: "Cancel body",
        clientKey: randomUUID(),
      },
      { root: fileRootDir, transport: async () => false },
    );
    await withCompany(admin, companyId, (client) =>
      client.query(
        "update weft.conversation_messages set delivery_status = 'queued', mail_attachment = null where id = $1",
        [sCancel.messageId],
      ),
    );
    await cancelQuote(business, companyId, owner, qCancel.quoteId);
    const cancelClaim = await asViewer(business, companyId, owner, (client) =>
      client.query<{ status: string; reason: string | null }>(
        "select status, reason from weft.quote_email_claim($1, $2)",
        [sCancel.sendId, null],
      ),
    );
    expect(cancelClaim.rows[0]).toMatchObject({ status: "failed", reason: "cancelled" });
    const cancelStatus = await withCompany(admin, companyId, (client) =>
      client.query<{ delivery_status: string }>(
        "select delivery_status from weft.conversation_messages where id = $1",
        [sCancel.messageId],
      ),
    );
    expect(cancelStatus.rows[0]?.delivery_status).toBe("failed");
  });

  it("R2-P2.2: second reader sees every send of the quote with date and result after already_sent", async () => {
    const contact = await createContact(business, companyId, sellerA, {
      kind: "person",
      name: "Secondo Lettore",
      email: "second-reader@customer.test",
      siteId: milano,
    });
    const { quoteId, printId } = await makeQuote(sellerA, contact, "Preventivo secondo lettore");
    await sendQuoteEmail(
      business,
      companyId,
      sellerA,
      quoteId,
      {
        printId,
        revision: 1,
        recipient: "second-reader@customer.test",
        subject: "Oggetto riservato",
        body: "Testo riservato",
        clientKey: randomUUID(),
      },
      { root: fileRootDir, transport: async () => true },
    );
    // Give readOnlyUser (who cannot open sellerA's thread) a quote view: must see date + result only!
    const roView = await readQuoteEmailView(business, companyId, readOnlyUser, quoteId);
    expect(roView?.latestSendId).toBeTruthy();
    expect(roView?.sends).toHaveLength(1);
    expect(roView?.sends[0]?.createdAt).toBeTruthy();
    expect(roView?.sends[0]?.deliveryStatus).toBe("sent");
    expect(roView?.sends[0]?.canOpenThread).toBe(false);
    expect(roView?.sends[0]?.threadId).toBeNull();
    expect(roView?.sends[0]?.mailbox).toBeNull();
    expect(roView?.sends[0]?.deliveryMode).toBeNull();
  });

  it("R2-P2.3: routes reply alert to mailbox operator when assignee loses the shop site", async () => {
    const roles = await readRoles(business, companyId, owner);
    const ownerRole = roles.find((r) => r.readyKey === "owner")?.id ?? "";
    const salesRole = roles.find((r) => r.readyKey === "sales")?.id ?? "";
    // Create a second owner (global role) assigned to a Milano contact, while owner stays Milano's mailbox operator.
    const owner2 = await member("TitolareDue", ownerRole, milano);
    await setPersonSites(business, companyId, owner, owner2.id, [milano, torino]);
    const contact = await createContact(business, companyId, owner2, {
      kind: "person",
      name: "Sede Persa",
      email: "site-lost@customer.test",
      siteId: milano,
    });
    const { quoteId, printId } = await makeQuote(owner2, contact, "Preventivo sede persa");
    let sentMsgId = "";
    const sent = await sendQuoteEmail(
      business,
      companyId,
      owner2,
      quoteId,
      {
        printId,
        revision: 1,
        recipient: "site-lost@customer.test",
        subject: "Sede persa",
        body: "Testo",
        clientKey: randomUUID(),
      },
      {
        root: fileRootDir,
        transport: async (m) => {
          sentMsgId = m.messageId;
          return true;
        },
      },
    );
    // Remove Milano from owner2's sites (keeps global owner role, loses Milano site).
    await setPersonSites(business, companyId, owner, owner2.id, [torino]);
    try {
      expect(await readConversationThread(business, companyId, owner2, sent.threadId)).toBeNull();
      expect(
        await readConversationThread(business, companyId, owner, sent.threadId),
      ).not.toBeNull();
      const delivered = await simulateMail(
        { business, companyId, actor: owner },
        {
          kind: "message",
          authenticated: true,
          from: "site-lost@customer.test",
          to: "milano@shop.test",
          messageId: `<sitelost-reply-${randomUUID()}@customer.test>`,
          inReplyTo: sentMsgId,
          references: [sentMsgId],
          subject: "Re: Sede persa",
          body: "Risposta dopo rimozione sede.",
        },
      );
      expect(delivered).toBe(true);
      const opAlerts = await listConversationAlerts(business, companyId, owner);
      expect(
        opAlerts.some((a) => a.threadId === sent.threadId),
        "operator gets alert when assignee loses site",
      ).toBe(true);
    } finally {
      await setPersonSites(business, companyId, owner, owner2.id, [milano, torino]);
      expect(salesRole).toBeTruthy();
    }
  });

  it("R2-P2.4: retry of a queued link send returns the real sent link, and retry after sent returns no new link", async () => {
    const contact = await createContact(business, companyId, owner, {
      kind: "person",
      name: "Retry Link",
      email: "retry-link@customer.test",
      siteId: milano,
    });
    const { quoteId } = await makeQuote(owner, contact, "Preventivo retry link", false);
    const bigPdf = Buffer.concat([
      Buffer.from("%PDF-1.4\n"),
      Buffer.alloc(QUOTE_EMAIL_MAX_ATTACHMENT_BYTES + 1024, 0x20),
      Buffer.from("\n%%EOF\n"),
    ]);
    await storeObjectBytes(fileRootDir, companyId, bigPdf);
    const bigPrintId = randomUUID();
    await withCompany(admin, companyId, (client) =>
      client.query(
        `insert into weft.quote_prints(company_id, id, quote_id, sha256, byte_size, language, template_version, printed_by, published_at)
         values ($1, $2, $3, $4, $5, 'it', 1, $6, clock_timestamp())`,
        [
          companyId,
          bigPrintId,
          quoteId,
          createHash("sha256").update(bigPdf).digest(),
          bigPdf.byteLength,
          owner.id,
        ],
      ),
    );
    const key = randomUUID();
    const first = await sendQuoteEmail(
      business,
      companyId,
      owner,
      quoteId,
      {
        printId: bigPrintId,
        revision: 1,
        recipient: "retry-link@customer.test",
        subject: "Link retry",
        body: "Testo link",
        clientKey: key,
        baseUrl: "https://weft.example.test",
      },
      { root: fileRootDir, transport: async () => false },
    );
    const originalUrl = first.shareUrl ?? "";
    expect(originalUrl).toContain("/files/s?file=");
    // Simulate crash before claim by resetting to queued.
    await withCompany(admin, companyId, (client) =>
      client.query(
        "update weft.conversation_messages set delivery_status = 'queued' where id = $1",
        [first.messageId],
      ),
    );
    let sentBody = "";
    const retried = await sendQuoteEmail(
      business,
      companyId,
      owner,
      quoteId,
      {
        printId: bigPrintId,
        revision: 1,
        recipient: "retry-link@customer.test",
        subject: "Link retry",
        body: "Testo link",
        clientKey: key,
        baseUrl: "https://weft.example.test",
      },
      {
        root: fileRootDir,
        transport: async (m) => {
          sentBody = m.body;
          return true;
        },
      },
    );
    expect(retried.deliveryStatus).toBe("sent");
    expect(retried.shareUrl).toBe(originalUrl);
    expect(sentBody).toContain(originalUrl);
    const parsed = new URL(retried.shareUrl ?? "");
    expect(
      await previewQuoteShare(
        business,
        companyId,
        parsed.searchParams.get("file") ?? "",
        parsed.hash.slice(1),
      ),
    ).not.toBeNull();

    // Retry again after already sent: must NOT return a newly generated URL.
    const retriedAfterSent = await sendQuoteEmail(
      business,
      companyId,
      owner,
      quoteId,
      {
        printId: bigPrintId,
        revision: 1,
        recipient: "retry-link@customer.test",
        subject: "Link retry",
        body: "Testo link",
        clientKey: key,
        baseUrl: "https://weft.example.test",
      },
      { root: fileRootDir, transport: async () => true },
    );
    expect(retriedAfterSent.deliveryStatus).toBe("sent");
    expect(retriedAfterSent.shareUrl).toBeUndefined();
  });

  it("R3-P1 & P2.2: at most one send can still leave per quote (two tabs, two people, cancel, revise, lost permission)", {
    timeout: 20_000,
  }, async () => {
    const contact = await createContact(business, companyId, sellerA, {
      kind: "person",
      name: "Un Solo Invio",
      email: "one-send-rule@customer.test",
      siteId: milano,
    });
    // 1. Two tabs (same seller): K1 stopped before claim (queued), K2 sent from refreshed page -> K1 becomes failed, retrying K1 does NOT send!
    const q1 = await makeQuote(sellerA, contact, "Due schede coda");
    const k1 = randomUUID();
    const s1 = await sendQuoteEmail(
      business,
      companyId,
      sellerA,
      q1.quoteId,
      {
        printId: q1.printId,
        revision: 1,
        recipient: "one-send-rule@customer.test",
        subject: "K1",
        body: "Body K1",
        clientKey: k1,
      },
      { root: fileRootDir, transport: async () => false },
    );
    await withCompany(admin, companyId, (client) =>
      client.query(
        "update weft.conversation_messages set delivery_status = 'queued', mail_attachment = null where id = $1",
        [s1.messageId],
      ),
    );
    const transported: string[] = [];
    const s2 = await sendQuoteEmail(
      business,
      companyId,
      sellerA,
      q1.quoteId,
      {
        printId: q1.printId,
        revision: 1,
        seenSendId: s1.sendId,
        seenSendStatus: "queued",
        recipient: "one-send-rule@customer.test",
        subject: "K2",
        body: "Body K2",
        clientKey: randomUUID(),
      },
      {
        root: fileRootDir,
        transport: async (m) => {
          transported.push(m.subject);
          return true;
        },
      },
    );
    expect(s2.deliveryStatus).toBe("sent");
    // K1 must already be 'failed' in DB!
    const s1Status = await withCompany(admin, companyId, (client) =>
      client.query<{ delivery_status: string }>(
        "select delivery_status from weft.conversation_messages where id = $1",
        [s1.messageId],
      ),
    );
    expect(s1Status.rows[0]?.delivery_status).toBe("failed");
    // Old tab retries K1 -> must NOT call transport!
    const retryK1 = await sendQuoteEmail(
      business,
      companyId,
      sellerA,
      q1.quoteId,
      {
        printId: q1.printId,
        revision: 1,
        recipient: "one-send-rule@customer.test",
        subject: "K1",
        body: "Body K1",
        clientKey: k1,
      },
      {
        root: fileRootDir,
        transport: async (m) => {
          transported.push(m.subject);
          return true;
        },
      },
    );
    expect(retryK1.deliveryStatus).toBe("failed");
    expect(transported).toEqual(["K2"]);

    // 2. Two people (sellerA stops before claim, owner sends from refreshed page, sellerA retries) -> transport gets 1 message!
    const q2 = await makeQuote(sellerA, contact, "Due persone coda");
    const kSeller = randomUUID();
    const sSeller = await sendQuoteEmail(
      business,
      companyId,
      sellerA,
      q2.quoteId,
      {
        printId: q2.printId,
        revision: 1,
        recipient: "one-send-rule@customer.test",
        subject: "Seller",
        body: "Body seller",
        clientKey: kSeller,
      },
      { root: fileRootDir, transport: async () => false },
    );
    await withCompany(admin, companyId, (client) =>
      client.query(
        "update weft.conversation_messages set delivery_status = 'queued', mail_attachment = null where id = $1",
        [sSeller.messageId],
      ),
    );
    const twoPeopleSent: string[] = [];
    const sOwner = await sendQuoteEmail(
      business,
      companyId,
      owner,
      q2.quoteId,
      {
        printId: q2.printId,
        revision: 1,
        seenSendId: sSeller.sendId,
        seenSendStatus: "queued",
        recipient: "one-send-rule@customer.test",
        subject: "Owner",
        body: "Body owner",
        clientKey: randomUUID(),
      },
      {
        root: fileRootDir,
        transport: async (m) => {
          twoPeopleSent.push(m.subject);
          return true;
        },
      },
    );
    expect(sOwner.deliveryStatus).toBe("sent");
    const sellerRetry = await sendQuoteEmail(
      business,
      companyId,
      sellerA,
      q2.quoteId,
      {
        printId: q2.printId,
        revision: 1,
        recipient: "one-send-rule@customer.test",
        subject: "Seller",
        body: "Body seller",
        clientKey: kSeller,
      },
      {
        root: fileRootDir,
        transport: async (m) => {
          twoPeopleSent.push(m.subject);
          return true;
        },
      },
    );
    expect(sellerRetry.deliveryStatus).toBe("failed");
    expect(twoPeopleSent).toEqual(["Owner"]);

    // 3. Direct claim of an older queued send when a newer send exists -> refused with 'already_sent'.
    await withCompany(admin, companyId, (client) =>
      client.query(
        "update weft.conversation_messages set delivery_status = 'queued' where id = $1",
        [sSeller.messageId],
      ),
    );
    const oldClaim = await asViewer(business, companyId, sellerA, (client) =>
      client.query<{ status: string; reason: string | null }>(
        "select status, reason from weft.quote_email_claim($1, $2)",
        [sSeller.sendId, null],
      ),
    );
    expect(oldClaim.rows[0]).toMatchObject({ status: "failed", reason: "already_sent" });

    // 4. Cancelling a quote marks its queued send as 'failed' immediately.
    const q3 = await makeQuote(sellerA, contact, "Annulla coda");
    const s3 = await sendQuoteEmail(
      business,
      companyId,
      sellerA,
      q3.quoteId,
      {
        printId: q3.printId,
        revision: 1,
        recipient: "one-send-rule@customer.test",
        subject: "Q3",
        body: "Body Q3",
        clientKey: randomUUID(),
      },
      { root: fileRootDir, transport: async () => false },
    );
    await withCompany(admin, companyId, (client) =>
      client.query(
        "update weft.conversation_messages set delivery_status = 'queued' where id = $1",
        [s3.messageId],
      ),
    );
    await cancelQuote(business, companyId, sellerA, q3.quoteId);
    const s3After = await withCompany(admin, companyId, (client) =>
      client.query<{ delivery_status: string }>(
        "select delivery_status from weft.conversation_messages where id = $1",
        [s3.messageId],
      ),
    );
    expect(s3After.rows[0]?.delivery_status).toBe("failed");

    // 5. Replacing (revising) a quote marks its queued send as 'failed' immediately.
    const q4 = await makeQuote(sellerA, contact, "Sostituisci coda");
    const s4 = await sendQuoteEmail(
      business,
      companyId,
      sellerA,
      q4.quoteId,
      {
        printId: q4.printId,
        revision: 1,
        recipient: "one-send-rule@customer.test",
        subject: "Q4",
        body: "Body Q4",
        clientKey: randomUUID(),
      },
      { root: fileRootDir, transport: async () => false },
    );
    await withCompany(admin, companyId, (client) =>
      client.query(
        "update weft.conversation_messages set delivery_status = 'queued' where id = $1",
        [s4.messageId],
      ),
    );
    await reviseQuote(business, companyId, sellerA, q4.quoteId);
    const s4After = await withCompany(admin, companyId, (client) =>
      client.query<{ delivery_status: string }>(
        "select delivery_status from weft.conversation_messages where id = $1",
        [s4.messageId],
      ),
    );
    expect(s4After.rows[0]?.delivery_status).toBe("failed");

    // 6. Repeated attempt after losing permission writes 'failed' before answering!
    const q5 = await makeQuote(sellerA, contact, "Permesso perso coda");
    const k5 = randomUUID();
    const s5 = await sendQuoteEmail(
      business,
      companyId,
      sellerA,
      q5.quoteId,
      {
        printId: q5.printId,
        revision: 1,
        recipient: "one-send-rule@customer.test",
        subject: "Q5",
        body: "Body Q5",
        clientKey: k5,
      },
      { root: fileRootDir, transport: async () => false },
    );
    await withCompany(admin, companyId, (client) =>
      client.query(
        "update weft.conversation_messages set delivery_status = 'queued' where id = $1",
        [s5.messageId],
      ),
    );
    const roles = await readRoles(business, companyId, owner);
    const salesRole = roles.find((r) => r.readyKey === "sales")?.id ?? "";
    const readOnlyRole = roles.find((r) => r.readyKey === "read_only")?.id ?? "";
    await setPersonRoles(business, companyId, owner, sellerA.id, [readOnlyRole]);
    try {
      const retryDenied = await sendQuoteEmail(
        business,
        companyId,
        sellerA,
        q5.quoteId,
        {
          printId: q5.printId,
          revision: 1,
          recipient: "one-send-rule@customer.test",
          subject: "Q5",
          body: "Body Q5",
          clientKey: k5,
        },
        { root: fileRootDir, transport: async () => true },
      );
      expect(retryDenied.deliveryStatus).toBe("failed");
      expect(retryDenied.failureReason).toBe("denied");
      const s5After = await withCompany(admin, companyId, (client) =>
        client.query<{ delivery_status: string }>(
          "select delivery_status from weft.conversation_messages where id = $1",
          [s5.messageId],
        ),
      );
      expect(s5After.rows[0]?.delivery_status).toBe("failed");
    } finally {
      await setPersonRoles(business, companyId, owner, sellerA.id, [salesRole]);
    }
  });

  it("R3-P2.1: PG_CONTEXT check does not depend on English lc_messages", async () => {
    const defs = await withCompany(admin, companyId, (client) =>
      client.query<{ name: string; def: string }>(
        `select proname as name, pg_get_functiondef(oid) as def
           from pg_proc
          where pronamespace = 'weft'::regnamespace
            and proname in ('quote_mail_thread_guard', 'mail_prepare')`,
      ),
    );
    expect(defs.rows).toHaveLength(2);
    for (const row of defs.rows) {
      expect(row.def).toContain("%weft.quote_email_begin(%");
      expect(row.def).not.toContain("%function weft.quote_email_begin(%");
    }
    // Verify the exact LIKE pattern matches Italian, German and French translated PG_CONTEXT lines.
    const samples = [
      "funzione PL/pgSQL weft.quote_email_begin(uuid,uuid,uuid,integer,text,text,text,text,text,uuid,bytea,bytea,text,uuid) riga 142 a INSERT",
      "PL/pgSQL-Funktion weft.quote_email_begin(uuid,uuid,uuid,integer,text,text,text,text,text,uuid,bytea,bytea,text,uuid) Zeile 142 bei INSERT",
      "fonction PL/pgSQL weft.quote_email_begin(uuid,uuid,uuid,integer,text,text,text,text,text,uuid,bytea,bytea,text,uuid), ligne 142 à INSERT",
    ];
    for (const sample of samples) {
      const ok = await admin.query<{ m: boolean }>(
        "select $1 like '%weft.quote_email_begin(%' as m",
        [sample],
      );
      expect(ok.rows[0]?.m).toBe(true);
    }
  });

  it("R4-P1.1: stale seenSendStatus refuses K2 in all four sequences and quote_email_live refuses non-newest send", {
    timeout: 25_000,
  }, async () => {
    // Sequence 1: K1 stopped before claim (queued); owner opens page (seen queued);
    // seller retries K1 (sent); owner sends K2 from stale page -> refused already_sent, transport gets ["K1"].
    {
      const c = await createContact(business, companyId, sellerA, {
        kind: "person",
        name: "Seq1",
        email: "seq1@customer.test",
        siteId: milano,
      });
      const { quoteId, printId } = await makeQuote(sellerA, c, "Seq1");
      const transported: string[] = [];
      const k1 = randomUUID();
      const first = await sendQuoteEmail(
        business,
        companyId,
        sellerA,
        quoteId,
        {
          printId,
          revision: 1,
          recipient: "seq1@customer.test",
          subject: "K1",
          body: "Body K1",
          clientKey: k1,
        },
        { root: fileRootDir, transport: async () => false },
      );
      await withCompany(admin, companyId, (client) =>
        client.query(
          "update weft.conversation_messages set delivery_status = 'queued' where id = $1",
          [first.messageId],
        ),
      );
      const ownerView = await readQuoteEmailView(business, companyId, owner, quoteId);
      expect(ownerView?.latestSendId).toBe(first.sendId);
      expect(ownerView?.latestSendStatus).toBe("queued");

      // Seller retries K1 -> sent.
      const retried = await sendQuoteEmail(
        business,
        companyId,
        sellerA,
        quoteId,
        {
          printId,
          revision: 1,
          recipient: "seq1@customer.test",
          subject: "K1",
          body: "Body K1",
          clientKey: k1,
        },
        {
          root: fileRootDir,
          transport: async (m) => {
            transported.push(m.subject);
            return true;
          },
        },
      );
      expect(retried.deliveryStatus).toBe("sent");

      // Owner submits K2 from stale page that showed (first.sendId, "queued").
      await expect(
        sendQuoteEmail(
          business,
          companyId,
          owner,
          quoteId,
          {
            printId,
            revision: 1,
            seenSendId: first.sendId,
            seenSendStatus: "queued",
            recipient: "seq1@customer.test",
            subject: "K2",
            body: "Body K2",
            clientKey: randomUUID(),
          },
          {
            root: fileRootDir,
            transport: async (m) => {
              transported.push(m.subject);
              return true;
            },
          },
        ),
      ).rejects.toThrow(/already_sent/);
      expect(transported).toEqual(["K1"]);
    }

    // Sequence 2: Same person, two tabs: tab 2 opened while K1 queued, tab 1 retries K1 -> sent, tab 2 sends K2.
    {
      const c = await createContact(business, companyId, sellerA, {
        kind: "person",
        name: "Seq2",
        email: "seq2@customer.test",
        siteId: milano,
      });
      const { quoteId, printId } = await makeQuote(sellerA, c, "Seq2");
      const transported: string[] = [];
      const k1 = randomUUID();
      const first = await sendQuoteEmail(
        business,
        companyId,
        sellerA,
        quoteId,
        {
          printId,
          revision: 1,
          recipient: "seq2@customer.test",
          subject: "K1",
          body: "Body K1",
          clientKey: k1,
        },
        { root: fileRootDir, transport: async () => false },
      );
      await withCompany(admin, companyId, (client) =>
        client.query(
          "update weft.conversation_messages set delivery_status = 'queued' where id = $1",
          [first.messageId],
        ),
      );
      await sendQuoteEmail(
        business,
        companyId,
        sellerA,
        quoteId,
        {
          printId,
          revision: 1,
          recipient: "seq2@customer.test",
          subject: "K1",
          body: "Body K1",
          clientKey: k1,
        },
        {
          root: fileRootDir,
          transport: async (m) => {
            transported.push(m.subject);
            return true;
          },
        },
      );
      await expect(
        sendQuoteEmail(
          business,
          companyId,
          sellerA,
          quoteId,
          {
            printId,
            revision: 1,
            seenSendId: first.sendId,
            seenSendStatus: "queued",
            recipient: "seq2@customer.test",
            subject: "K2",
            body: "Body K2",
            clientKey: randomUUID(),
          },
          {
            root: fileRootDir,
            transport: async (m) => {
              transported.push(m.subject);
              return true;
            },
          },
        ),
      ).rejects.toThrow(/already_sent/);
      expect(transported).toEqual(["K1"]);
    }

    // Sequence 3: Page opened while K1 is at transport (uncertain), K1 finishes sent, page sends K2.
    {
      const c = await createContact(business, companyId, sellerA, {
        kind: "person",
        name: "Seq3",
        email: "seq3@customer.test",
        siteId: milano,
      });
      const { quoteId, printId } = await makeQuote(sellerA, c, "Seq3");
      const transported: string[] = [];
      let releaseK1!: () => void;
      let k1Entered!: () => void;
      const entered = new Promise<void>((resolve) => {
        k1Entered = resolve;
      });
      const gateK1 = new Promise<void>((resolve) => {
        releaseK1 = resolve;
      });
      const k1Promise = sendQuoteEmail(
        business,
        companyId,
        sellerA,
        quoteId,
        {
          printId,
          revision: 1,
          recipient: "seq3@customer.test",
          subject: "K1",
          body: "Body K1",
          clientKey: randomUUID(),
        },
        {
          root: fileRootDir,
          transport: async (m) => {
            k1Entered();
            await gateK1;
            transported.push(m.subject);
            return true;
          },
        },
      );
      await entered;
      const duringView = await readQuoteEmailView(business, companyId, owner, quoteId);
      expect(duringView?.latestSendId).toBeTruthy();
      expect(duringView?.latestSendStatus).toBe("uncertain");
      releaseK1();
      const k1Res = await k1Promise;
      expect(k1Res.deliveryStatus).toBe("sent");

      await expect(
        sendQuoteEmail(
          business,
          companyId,
          owner,
          quoteId,
          {
            printId,
            revision: 1,
            seenSendId: duringView!.latestSendId,
            seenSendStatus: "uncertain",
            recipient: "seq3@customer.test",
            subject: "K2",
            body: "Body K2",
            clientKey: randomUUID(),
          },
          {
            root: fileRootDir,
            transport: async (m) => {
              transported.push(m.subject);
              return true;
            },
          },
        ),
      ).rejects.toThrow(/already_sent/);
      expect(transported).toEqual(["K1"]);
    }

    // Sequence 4: K1 already in claim (uncertain) not yet sent; K2 from stale queued page refused;
    // and if K2 IS registered from an uncertain page, quote_email_live refuses K1 (only K2 leaves).
    {
      const c = await createContact(business, companyId, sellerA, {
        kind: "person",
        name: "Seq4",
        email: "seq4@customer.test",
        siteId: milano,
      });
      const { quoteId, printId } = await makeQuote(sellerA, c, "Seq4");
      const transported: string[] = [];
      const k1 = await sendQuoteEmail(
        business,
        companyId,
        sellerA,
        quoteId,
        {
          printId,
          revision: 1,
          recipient: "seq4@customer.test",
          subject: "K1",
          body: "Body K1",
          clientKey: randomUUID(),
        },
        { root: fileRootDir, transport: async () => false },
      );
      expect(k1.deliveryStatus).toBe("uncertain");

      // Stale page that saw "queued" is refused.
      await expect(
        sendQuoteEmail(
          business,
          companyId,
          owner,
          quoteId,
          {
            printId,
            revision: 1,
            seenSendId: k1.sendId,
            seenSendStatus: "queued",
            recipient: "seq4@customer.test",
            subject: "K2-stale",
            body: "Body K2",
            clientKey: randomUUID(),
          },
          {
            root: fileRootDir,
            transport: async (m) => {
              transported.push(m.subject);
              return true;
            },
          },
        ),
      ).rejects.toThrow(/already_sent/);

      // Page that explicitly saw "uncertain" registers and sends K2.
      const k2 = await sendQuoteEmail(
        business,
        companyId,
        owner,
        quoteId,
        {
          printId,
          revision: 1,
          seenSendId: k1.sendId,
          seenSendStatus: "uncertain",
          recipient: "seq4@customer.test",
          subject: "K2",
          body: "Body K2",
          clientKey: randomUUID(),
        },
        {
          root: fileRootDir,
          transport: async (m) => {
            transported.push(m.subject);
            return true;
          },
        },
      );
      expect(k2.deliveryStatus).toBe("sent");
      expect(transported).toEqual(["K2"]);

      // Now quote_email_live for K1 MUST return false because K2 is newer!
      const emailPlugin = await withCompany(admin, companyId, (client) =>
        client.query<{ id: string }>(
          "select id from weft.plugins where plugin_id = 'com.weft.email'",
        ),
      );
      const keyRef = randomUUID();
      await withCompany(admin, companyId, (client) =>
        client.query(
          `insert into weft.connector_keys(company_id, id, plugin, connector, origin, key_id, sealed)
           values ($1, $2, $3, 'conversation_mail', 'https://mail-gw.example', $4, $5)
           on conflict (company_id, plugin, connector) do update set id = excluded.id, origin = excluded.origin`,
          [companyId, keyRef, emailPlugin.rows[0]?.id, "c".repeat(32), Buffer.alloc(32, 3)],
        ),
      );
      try {
        const liveK1 = await asViewer(business, companyId, sellerA, async (client) => {
          const r = await client.query<{ ok: boolean }>(
            "select weft.quote_email_live($1, $2, $3, $4, $5, $6) as ok",
            [k1.sendId, keyRef, "milano@shop.test", "seq4@customer.test", "K1", "Body K1"],
          );
          return r.rows[0]?.ok;
        });
        expect(liveK1, "liveK1").toBe(false);
      } finally {
        await withCompany(admin, companyId, (client) =>
          client.query("delete from weft.connector_keys where id = $1", [keyRef]),
        );
      }
    }
  });

  it("R4-Merge-Undo: refuses undo after quote email on moved quote (queued/uncertain/sent/failed/bounced), allows without/survivor-quote, handles race and pre-merge email with merge-time replies", {
    timeout: 30_000,
  }, async () => {
    // 1. Sent during merge on moved quote -> undo refused with merge_quote_email.
    {
      const cA = await createContact(business, companyId, sellerA, {
        kind: "person",
        name: "UndoBlock Sent A",
        email: "ub-sent-a@customer.test",
        siteId: milano,
      });
      const cB = await createContact(business, companyId, sellerB, {
        kind: "person",
        name: "UndoBlock Sent B",
        email: "ub-sent-b@customer.test",
        siteId: milano,
      });
      const { quoteId, printId } = await makeQuote(sellerA, cA, "Preventivo Sent");
      await mergeContacts(business, companyId, owner, cB, cA);
      const sent = await sendQuoteEmail(
        business,
        companyId,
        owner,
        quoteId,
        {
          printId,
          revision: 1,
          recipient: "ub-sent-b@customer.test",
          subject: "Inviato in fusione",
          body: "Corpo",
          clientKey: randomUUID(),
        },
        { root: fileRootDir, transport: async () => true },
      );
      expect(sent.deliveryStatus).toBe("sent");
      let refused: unknown;
      try {
        await unmergeContacts(business, companyId, owner, cB, cA);
      } catch (e) {
        refused = e;
      }
      expect(refused).toBeInstanceOf(ContactInputError);
      expect((refused as ContactInputError).problem).toBe("merge_quote_email");
    }

    // 2. Uncertain and queued during merge also block undo; failed does NOT block undo.
    {
      const cA = await createContact(business, companyId, sellerA, {
        kind: "person",
        name: "UndoBlock State A",
        email: "ub-state-a@customer.test",
        siteId: milano,
      });
      const cB = await createContact(business, companyId, sellerB, {
        kind: "person",
        name: "UndoBlock State B",
        email: "ub-state-b@customer.test",
        siteId: milano,
      });
      const { quoteId, printId } = await makeQuote(sellerA, cA, "Preventivo State");
      await mergeContacts(business, companyId, owner, cB, cA);
      const unc = await sendQuoteEmail(
        business,
        companyId,
        owner,
        quoteId,
        {
          printId,
          revision: 1,
          recipient: "ub-state-b@customer.test",
          subject: "Incerto in fusione",
          body: "Corpo",
          clientKey: randomUUID(),
        },
        { root: fileRootDir, transport: async () => false },
      );
      expect(unc.deliveryStatus).toBe("uncertain");
      await expect(unmergeContacts(business, companyId, owner, cB, cA)).rejects.toMatchObject({
        problem: "merge_quote_email",
      });

      // Queued also blocks undo.
      await withCompany(admin, companyId, (client) =>
        client.query(
          "update weft.conversation_messages set delivery_status = 'queued' where id = $1",
          [unc.messageId],
        ),
      );
      await expect(unmergeContacts(business, companyId, owner, cB, cA)).rejects.toMatchObject({
        problem: "merge_quote_email",
      });
    }

    // 2b. P1.1: Failed before transport (real path: Sales barrier missing) still blocks undo!
    {
      const cA = await createContact(business, companyId, sellerA, {
        kind: "person",
        name: "UndoBlock PreFail A",
        email: "ub-prefail-a@customer.test",
        siteId: milano,
      });
      const cB = await createContact(business, companyId, sellerB, {
        kind: "person",
        name: "UndoBlock PreFail B",
        email: "ub-prefail-b@customer.test",
        siteId: milano,
      });
      const { quoteId, printId } = await makeQuote(sellerA, cA, "Preventivo PreFail");
      await mergeContacts(business, companyId, owner, cB, cA);
      const key = randomUUID();
      const first = await sendQuoteEmail(
        business,
        companyId,
        owner,
        quoteId,
        {
          printId,
          revision: 1,
          recipient: "ub-prefail-a@customer.test",
          subject: "Fallito prima del trasporto",
          body: "Corpo",
          clientKey: key,
        },
        { root: fileRootDir, transport: async () => false },
      );
      await withCompany(admin, companyId, (client) =>
        client.query(
          "update weft.conversation_messages set delivery_status = 'queued' where id = $1",
          [first.messageId],
        ),
      );
      const barrierSpy = vi
        .spyOn(gate, "targetBarrierStatus")
        .mockResolvedValue("barrier_report_missing");
      try {
        const failedRes = await sendQuoteEmail(
          business,
          companyId,
          owner,
          quoteId,
          {
            printId,
            revision: 1,
            recipient: "ub-prefail-a@customer.test",
            subject: "Fallito prima del trasporto",
            body: "Corpo",
            clientKey: key,
          },
          { root: fileRootDir, transport: async () => true },
        );
        expect(failedRes.deliveryStatus).toBe("failed");
        expect(failedRes.failureReason).toBe("sales_off");
      } finally {
        barrierSpy.mockResolvedValue("barrier_ready");
      }
      await expect(unmergeContacts(business, companyId, owner, cB, cA)).rejects.toMatchObject({
        problem: "merge_quote_email",
      });
    }

    // 2c. P1.1: Bounced email (real path: simulateMail kind='bounce') still blocks undo!
    {
      const cA = await createContact(business, companyId, sellerA, {
        kind: "person",
        name: "UndoBlock Bounce A",
        email: "ub-bounce-a@customer.test",
        siteId: milano,
      });
      const cB = await createContact(business, companyId, sellerB, {
        kind: "person",
        name: "UndoBlock Bounce B",
        email: "ub-bounce-b@customer.test",
        siteId: milano,
      });
      const { quoteId, printId } = await makeQuote(sellerA, cA, "Preventivo Bounce");
      await mergeContacts(business, companyId, owner, cB, cA);
      let bouncedMsgId = "";
      const sent = await sendQuoteEmail(
        business,
        companyId,
        owner,
        quoteId,
        {
          printId,
          revision: 1,
          recipient: "ub-bounce-a@customer.test",
          subject: "Tornata indietro",
          body: "Corpo",
          clientKey: randomUUID(),
        },
        {
          root: fileRootDir,
          transport: async (m) => {
            bouncedMsgId = m.messageId;
            return true;
          },
        },
      );
      expect(sent.deliveryStatus).toBe("sent");
      expect(
        await simulateMail(
          { business, companyId, actor: owner },
          {
            kind: "bounce",
            authenticated: true,
            from: "mailer-daemon@customer.test",
            to: "milano@shop.test",
            messageId: bouncedMsgId,
            subject: "Undelivered Mail",
            body: "User unknown",
          },
        ),
      ).toBe(true);
      await expect(unmergeContacts(business, companyId, owner, cB, cA)).rejects.toMatchObject({
        problem: "merge_quote_email",
      });
    }

    // 3. Without a quote email, and with a quote email of a quote that already belonged to survivor B -> undo allowed.
    {
      const cA = await createContact(business, companyId, sellerA, {
        kind: "person",
        name: "UndoAllow Surv A",
        email: "ub-surv-a@customer.test",
        siteId: milano,
      });
      const cB = await createContact(business, companyId, sellerB, {
        kind: "person",
        name: "UndoAllow Surv B",
        email: "ub-surv-b@customer.test",
        siteId: milano,
      });
      await makeQuote(sellerA, cA, "Preventivo A mai inviato");
      const qB = await makeQuote(sellerB, cB, "Preventivo di B");
      await mergeContacts(business, companyId, owner, cB, cA);
      const sentB = await sendQuoteEmail(
        business,
        companyId,
        owner,
        qB.quoteId,
        {
          printId: qB.printId,
          revision: 1,
          recipient: "ub-surv-b@customer.test",
          subject: "Preventivo di B",
          body: "Corpo B",
          clientKey: randomUUID(),
        },
        { root: fileRootDir, transport: async () => true },
      );
      expect(sentB.deliveryStatus).toBe("sent");
      // Undo succeeds because the emailed quote already belonged to B.
      await unmergeContacts(business, companyId, owner, cB, cA);
    }

    // 4. Race between send and undo in both orders (serialized via team lock, zero deadlocks).
    for (const undoFirst of [true, false]) {
      const tag = undoFirst ? "undo-first" : "send-first";
      const cA = await createContact(business, companyId, sellerA, {
        kind: "person",
        name: `Race ${tag} A`,
        email: `race-${tag}-a@customer.test`,
        siteId: milano,
      });
      const cB = await createContact(business, companyId, sellerB, {
        kind: "person",
        name: `Race ${tag} B`,
        email: `race-${tag}-b@customer.test`,
        siteId: milano,
      });
      const { quoteId, printId } = await makeQuote(sellerA, cA, `Race ${tag}`);
      await mergeContacts(business, companyId, owner, cB, cA);
      const sendCall = () =>
        sendQuoteEmail(
          business,
          companyId,
          owner,
          quoteId,
          {
            printId,
            revision: 1,
            recipient: `race-${tag}-b@customer.test`,
            subject: `Race ${tag}`,
            body: "Corpo",
            clientKey: randomUUID(),
          },
          { root: fileRootDir, transport: async () => true },
        );
      const undoCall = () => unmergeContacts(business, companyId, owner, cB, cA);
      const [firstRes, secondRes] = await Promise.allSettled(
        undoFirst ? [undoCall(), sendCall()] : [sendCall(), undoCall()],
      );
      // Exactly one of the two must succeed and the other must fail cleanly (never both succeed!).
      const bothSucceeded = firstRes.status === "fulfilled" && secondRes.status === "fulfilled";
      expect(bothSucceeded).toBe(false);
      expect(firstRes.status === "fulfilled" || secondRes.status === "fulfilled").toBe(true);
    }

    // 5. Email sent BEFORE the merge, then merge and undo: thread, messages, files and reply go back with A.
    {
      const cA = await createContact(business, companyId, sellerA, {
        kind: "person",
        name: "PreMerge A",
        email: "premerge-a@customer.test",
        siteId: milano,
      });
      const cB = await createContact(business, companyId, sellerB, {
        kind: "person",
        name: "PreMerge B",
        email: "premerge-b@customer.test",
        siteId: milano,
      });
      const { quoteId, printId } = await makeQuote(sellerA, cA, "Preventivo pre-merge");
      let sentMsgId = "";
      const sent = await sendQuoteEmail(
        business,
        companyId,
        sellerA,
        quoteId,
        {
          printId,
          revision: 1,
          recipient: "premerge-a@customer.test",
          subject: "Prima della fusione",
          body: "Corpo pre-merge",
          clientKey: randomUUID(),
        },
        {
          root: fileRootDir,
          transport: async (m) => {
            sentMsgId = m.messageId;
            return true;
          },
        },
      );
      expect(sent.deliveryStatus).toBe("sent");
      // Customer replies with an attachment before merge.
      expect(
        await simulateMail(
          { business, companyId, actor: owner },
          {
            kind: "message",
            authenticated: true,
            from: "premerge-a@customer.test",
            to: "milano@shop.test",
            messageId: `<premerge-att-${randomUUID()}@customer.test>`,
            inReplyTo: sentMsgId,
            references: [sentMsgId],
            subject: "Re: Prima della fusione",
            body: "Allegato pre-merge",
            attachments: [
              {
                name: "pre.txt",
                data: Buffer.from("contenuto pre-merge").toString("base64"),
              },
            ],
          },
        ),
      ).toBe(true);

      // Merge A -> B.
      await mergeContacts(business, companyId, owner, cB, cA);

      // P2.1: Incoming reply R1 with attachment during merge, and outgoing reply by sellerB during merge!
      expect(
        await simulateMail(
          { business, companyId, actor: owner },
          {
            kind: "message",
            authenticated: true,
            from: "premerge-a@customer.test",
            to: "milano@shop.test",
            messageId: `<duringmerge-att-${randomUUID()}@customer.test>`,
            inReplyTo: sentMsgId,
            references: [sentMsgId],
            subject: "Re: Prima della fusione",
            body: "R1 durante fusione",
            attachments: [
              {
                name: "r1.txt",
                data: Buffer.from("allegato durante fusione").toString("base64"),
              },
            ],
          },
        ),
      ).toBe(true);
      await sendConversationReply(business, companyId, sellerB, {
        threadId: sent.threadId,
        body: "Risposta venditore durante fusione",
        clientKey: randomUUID(),
      });

      // R6-P2.1: Before undo, sellerB sees subject, initial quote email, R0, R1, their own reply, and both files!
      const threadB = await readConversationThread(business, companyId, sellerB, sent.threadId);
      expect(threadB).not.toBeNull();
      expect(threadB?.subject).toBe("Prima della fusione");
      expect(threadB?.hiddenRestrictedCount).toBe(0);
      expect(threadB?.messages.some((m) => m.body === "Corpo pre-merge")).toBe(true);
      expect(threadB?.messages.some((m) => m.body === "Allegato pre-merge")).toBe(true);
      expect(threadB?.messages.some((m) => m.body === "R1 durante fusione")).toBe(true);
      expect(threadB?.messages.some((m) => m.body === "Risposta venditore durante fusione")).toBe(
        true,
      );
      expect(
        threadB?.messages.some((m) => m.attachments.some((a) => a.displayName === "pre.txt")),
      ).toBe(true);
      expect(
        threadB?.messages.some((m) => m.attachments.some((a) => a.displayName === "r1.txt")),
      ).toBe(true);

      // Undo merge!
      await unmergeContacts(business, companyId, owner, cB, cA);

      // Customer reply R2 after undo joins the restored thread and alerts sellerA.
      expect(
        await simulateMail(
          { business, companyId, actor: owner },
          {
            kind: "message",
            authenticated: true,
            from: "premerge-a@customer.test",
            to: "milano@shop.test",
            messageId: `<postundo-reply-${randomUUID()}@customer.test>`,
            inReplyTo: sentMsgId,
            references: [sentMsgId],
            subject: "Re: Prima della fusione",
            body: "Risposta cliente dopo undo",
          },
        ),
      ).toBe(true);
      const alertsA = await listConversationAlerts(business, companyId, sellerA);
      expect(alertsA.some((a) => a.threadId === sent.threadId)).toBe(true);

      // Seller A sees EVERYTHING: initial email, R0, R1 + r1.txt, outgoing reply during merge, R2!
      const threadA = await readConversationThread(business, companyId, sellerA, sent.threadId);
      expect(threadA).not.toBeNull();
      expect(threadA?.contactId).toBe(cA);
      expect(threadA?.messages.some((m) => m.body === "Corpo pre-merge")).toBe(true);
      expect(threadA?.messages.some((m) => m.body === "Allegato pre-merge")).toBe(true);
      expect(threadA?.messages.some((m) => m.body === "R1 durante fusione")).toBe(true);
      expect(threadA?.messages.some((m) => m.body === "Risposta venditore durante fusione")).toBe(
        true,
      );
      expect(threadA?.messages.some((m) => m.body === "Risposta cliente dopo undo")).toBe(true);
      expect(
        threadA?.messages.some((m) => m.attachments.some((a) => a.displayName === "pre.txt")),
      ).toBe(true);
      const r1AssetId = threadA?.messages
        .flatMap((m) => m.attachments)
        .find((a) => a.displayName === "r1.txt")?.id;
      expect(r1AssetId).toBeTruthy();
      expect(await readConversationThread(business, companyId, sellerB, sent.threadId)).toBeNull();

      // Seller A can reply on the restored thread.
      await sendConversationReply(business, companyId, sellerA, {
        threadId: sent.threadId,
        body: "Risposta dopo undo",
        clientKey: randomUUID(),
      });

      // Export of A has everything; export of B has none of it.
      await handOverContact(business, companyId, owner, cA, {
        from: sellerA.id,
        to: owner.id,
        reason: "given",
      });
      await handOverContact(business, companyId, owner, cB, {
        from: sellerB.id,
        to: owner.id,
        reason: "given",
      });
      const expA = (await personRights(business, companyId, owner, cA, "export")) as {
        data?: { messages?: Array<{ body?: string }> };
      } | null;
      const expB = (await personRights(business, companyId, owner, cB, "export")) as {
        data?: { messages?: Array<{ body?: string }> };
      } | null;
      const bodiesA = (expA?.data?.messages ?? []).map((m) => m.body);
      expect(bodiesA).toContain("Corpo pre-merge");
      expect(bodiesA).toContain("Allegato pre-merge");
      expect(bodiesA).toContain("R1 durante fusione");
      expect(bodiesA).toContain("Risposta venditore durante fusione");
      expect(bodiesA).toContain("Risposta cliente dopo undo");
      expect(expB?.data?.messages ?? []).toHaveLength(0);

      // Erasure of B finishes with review: false (no asset blocker from R1),
      // and erasure of A immediately wipes R1's file (private_assets = 0) and
      // enters review only for the quote (never for asset).
      expect(await personRights(business, companyId, owner, cB, "erase")).toMatchObject({
        review: false,
      });
      const eraseA = (await personRights(business, companyId, owner, cA, "erase")) as {
        review?: boolean;
        modules?: string[];
      };
      expect(eraseA.review).toBe(false);
      expect(eraseA.modules ?? []).not.toContain("asset");
      const leftover = await withCompany(admin, companyId, (client) =>
        client.query<{ id: string }>("select id from weft.private_assets where id = $1", [
          r1AssetId,
        ]),
      );
      expect(leftover.rows).toHaveLength(0);
    }
  });

  it("R5-P3.1: stores and returns handed_over after handover and bounced after bounce", async () => {
    // 1. Handover to colleague while queued -> failure_reason = 'handed_over'.
    {
      const c = await createContact(business, companyId, sellerA, {
        kind: "person",
        name: "P31 Handover",
        email: "p31-handover@customer.test",
        siteId: milano,
      });
      const { quoteId, printId } = await makeQuote(sellerA, c, "P31 Handover");
      const key = randomUUID();
      const first = await sendQuoteEmail(
        business,
        companyId,
        sellerA,
        quoteId,
        {
          printId,
          revision: 1,
          recipient: "p31-handover@customer.test",
          subject: "Handover",
          body: "Body",
          clientKey: key,
        },
        { root: fileRootDir, transport: async () => false },
      );
      await withCompany(admin, companyId, (client) =>
        client.query(
          "update weft.conversation_messages set delivery_status = 'queued' where id = $1",
          [first.messageId],
        ),
      );
      await handOverContact(business, companyId, owner, c, {
        from: sellerA.id,
        to: sellerB.id,
        reason: "given",
      });
      const row = await withCompany(admin, companyId, (client) =>
        client.query<{ failure_reason: string | null }>(
          "select failure_reason from weft.quote_email_sends where id = $1",
          [first.sendId],
        ),
      );
      expect(row.rows[0]?.failure_reason).toBe("handed_over");
      const retried = await sendQuoteEmail(
        business,
        companyId,
        owner,
        quoteId,
        {
          printId,
          revision: 1,
          recipient: "p31-handover@customer.test",
          subject: "Handover",
          body: "Body",
          clientKey: key,
        },
        { root: fileRootDir, transport: async () => true },
      );
      expect(retried.deliveryStatus).toBe("failed");
      expect(retried.failureReason).toBe("handed_over");
      const viewAfterHandover = await readQuoteEmailView(business, companyId, owner, quoteId);
      expect(viewAfterHandover?.sends[0]?.failureReason).toBe("handed_over");
    }

    // 2. Bounced email -> failure_reason = 'bounced'.
    {
      const c = await createContact(business, companyId, owner, {
        kind: "person",
        name: "P31 Bounce",
        email: "p31-bounce@customer.test",
        siteId: milano,
      });
      const { quoteId, printId } = await makeQuote(owner, c, "P31 Bounce");
      const key = randomUUID();
      let sentMsgId = "";
      const sent = await sendQuoteEmail(
        business,
        companyId,
        owner,
        quoteId,
        {
          printId,
          revision: 1,
          recipient: "p31-bounce@customer.test",
          subject: "Bounce",
          body: "Body",
          clientKey: key,
        },
        {
          root: fileRootDir,
          transport: async (m) => {
            sentMsgId = m.messageId;
            return true;
          },
        },
      );
      expect(sent.deliveryStatus).toBe("sent");
      expect(
        await simulateMail(
          { business, companyId, actor: owner },
          {
            kind: "bounce",
            authenticated: true,
            from: "mailer-daemon@customer.test",
            to: "milano@shop.test",
            messageId: sentMsgId,
            subject: "Undelivered",
            body: "No such user",
          },
        ),
      ).toBe(true);
      const row = await withCompany(admin, companyId, (client) =>
        client.query<{ failure_reason: string | null }>(
          "select failure_reason from weft.quote_email_sends where id = $1",
          [sent.sendId],
        ),
      );
      expect(row.rows[0]?.failure_reason).toBe("bounced");
      const retried = await sendQuoteEmail(
        business,
        companyId,
        owner,
        quoteId,
        {
          printId,
          revision: 1,
          recipient: "p31-bounce@customer.test",
          subject: "Bounce",
          body: "Body",
          clientKey: key,
        },
        { root: fileRootDir, transport: async () => true },
      );
      expect(retried.deliveryStatus).toBe("failed");
      expect(retried.failureReason).toBe("bounced");
      const viewAfterBounce = await readQuoteEmailView(business, companyId, owner, quoteId);
      expect(viewAfterBounce?.sends[0]?.failureReason).toBe("bounced");
    }
  });

  it("R6-P3.2: erasing B during merge immediately deletes A's files in the quote-email thread", async () => {
    const cA = await createContact(business, companyId, sellerA, {
      kind: "person",
      name: "EraseMerge A",
      email: "erasemerge-a@customer.test",
      siteId: milano,
    });
    const cB = await createContact(business, companyId, sellerB, {
      kind: "person",
      name: "EraseMerge B",
      email: "erasemerge-b@customer.test",
      siteId: milano,
    });
    const { quoteId, printId } = await makeQuote(sellerA, cA, "Preventivo EraseMerge");
    let sentMsgId = "";
    const sent = await sendQuoteEmail(
      business,
      companyId,
      sellerA,
      quoteId,
      {
        printId,
        revision: 1,
        recipient: "erasemerge-a@customer.test",
        subject: "EraseMerge",
        body: "Corpo",
        clientKey: randomUUID(),
      },
      {
        root: fileRootDir,
        transport: async (m) => {
          sentMsgId = m.messageId;
          return true;
        },
      },
    );
    expect(sent.deliveryStatus).toBe("sent");
    expect(
      await simulateMail(
        { business, companyId, actor: owner },
        {
          kind: "message",
          authenticated: true,
          from: "erasemerge-a@customer.test",
          to: "milano@shop.test",
          messageId: `<em-r0-${randomUUID()}@customer.test>`,
          inReplyTo: sentMsgId,
          references: [sentMsgId],
          subject: "Re: EraseMerge",
          body: "R0",
          attachments: [{ name: "r0.txt", data: Buffer.from("r0").toString("base64") }],
        },
      ),
    ).toBe(true);
    await mergeContacts(business, companyId, owner, cB, cA);
    expect(
      await simulateMail(
        { business, companyId, actor: owner },
        {
          kind: "message",
          authenticated: true,
          from: "erasemerge-a@customer.test",
          to: "milano@shop.test",
          messageId: `<em-r1-${randomUUID()}@customer.test>`,
          inReplyTo: sentMsgId,
          references: [sentMsgId],
          subject: "Re: EraseMerge",
          body: "R1",
          attachments: [{ name: "r1.txt", data: Buffer.from("r1").toString("base64") }],
        },
      ),
    ).toBe(true);
    const threadBefore = await readConversationThread(business, companyId, sellerB, sent.threadId);
    const assetIds = (threadBefore?.messages ?? []).flatMap((m) => m.attachments.map((a) => a.id));
    expect(assetIds).toHaveLength(2);

    await handOverContact(business, companyId, owner, cB, {
      from: sellerB.id,
      to: owner.id,
      reason: "given",
    });
    expect(await personRights(business, companyId, owner, cB, "erase")).toMatchObject({
      review: true,
    });
    const remaining = await withCompany(admin, companyId, (client) =>
      client.query<{ id: string }>(
        "select id from weft.private_assets where id = any($1::uuid[])",
        [assetIds],
      ),
    );
    expect(remaining.rows, "merged contact files deleted immediately on erase").toHaveLength(0);
  });

  it("R4-P3.1-P3.3: abandon closes queued send when permission or sales barrier is lost (never uncertain), and automatic closure keeps its reason", {
    timeout: 25_000,
  }, async () => {
    const roles = await readRoles(business, companyId, owner);
    const salesRole = roles.find((r) => r.readyKey === "sales");
    const warehouseRole = roles.find((r) => r.readyKey === "warehouse");
    expect(salesRole && warehouseRole).toBeTruthy();

    // P3.1: Seller loses quote read permission (switched to warehouse) -> retry closes queued send to failed ('denied').
    {
      const c = await createContact(business, companyId, sellerA, {
        kind: "person",
        name: "P31 LostRead",
        email: "p31-lost@customer.test",
        siteId: milano,
      });
      const { quoteId, printId } = await makeQuote(sellerA, c, "P31");
      const key = randomUUID();
      const first = await sendQuoteEmail(
        business,
        companyId,
        sellerA,
        quoteId,
        {
          printId,
          revision: 1,
          recipient: "p31-lost@customer.test",
          subject: "P31",
          body: "Body",
          clientKey: key,
        },
        { root: fileRootDir, transport: async () => false },
      );
      await withCompany(admin, companyId, (client) =>
        client.query(
          "update weft.conversation_messages set delivery_status = 'queued' where id = $1",
          [first.messageId],
        ),
      );
      await setPersonRoles(business, companyId, owner, sellerA.id, [warehouseRole!.id]);
      try {
        const retried = await sendQuoteEmail(
          business,
          companyId,
          sellerA,
          quoteId,
          {
            printId,
            revision: 1,
            recipient: "p31-lost@customer.test",
            subject: "P31",
            body: "Body",
            clientKey: key,
          },
          { root: fileRootDir, transport: async () => true },
        );
        expect(retried.deliveryStatus).toBe("failed");
        expect(retried.failureReason).toBe("denied");
      } finally {
        await setPersonRoles(business, companyId, owner, sellerA.id, [salesRole!.id]);
      }
      const st = await withCompany(admin, companyId, (client) =>
        client.query<{ delivery_status: string }>(
          "select delivery_status from weft.conversation_messages where id = $1",
          [first.messageId],
        ),
      );
      expect(st.rows[0]?.delivery_status).toBe("failed");
    }

    // P3.2: Link send queued + Sales barrier missing on retry -> failed ('sales_off'), NEVER uncertain, 0 transport calls.
    {
      const c = await createContact(business, companyId, owner, {
        kind: "person",
        name: "P32 LinkBarrier",
        email: "p32-link@customer.test",
        siteId: milano,
      });
      const { quoteId } = await makeQuote(owner, c, "P32 Link", false);
      const bigPdf = Buffer.concat([
        Buffer.from("%PDF-1.4\n"),
        Buffer.alloc(QUOTE_EMAIL_MAX_ATTACHMENT_BYTES + 1024, 0x20),
        Buffer.from("\n%%EOF\n"),
      ]);
      await storeObjectBytes(fileRootDir, companyId, bigPdf);
      const bigPrintId = randomUUID();
      await withCompany(admin, companyId, (client) =>
        client.query(
          `insert into weft.quote_prints(company_id, id, quote_id, sha256, byte_size, language, template_version, printed_by, published_at)
           values ($1, $2, $3, $4, $5, 'it', 1, $6, clock_timestamp())`,
          [
            companyId,
            bigPrintId,
            quoteId,
            createHash("sha256").update(bigPdf).digest(),
            bigPdf.byteLength,
            owner.id,
          ],
        ),
      );
      const key = randomUUID();
      const first = await sendQuoteEmail(
        business,
        companyId,
        owner,
        quoteId,
        {
          printId: bigPrintId,
          revision: 1,
          recipient: "p32-link@customer.test",
          subject: "P32 Link",
          body: "Body",
          clientKey: key,
          baseUrl: "https://weft.example.test",
        },
        { root: fileRootDir, transport: async () => false },
      );
      await withCompany(admin, companyId, (client) =>
        client.query(
          "update weft.conversation_messages set delivery_status = 'queued' where id = $1",
          [first.messageId],
        ),
      );
      let transportCalls = 0;
      const barrierSpy = vi
        .spyOn(gate, "targetBarrierStatus")
        .mockResolvedValue("barrier_report_missing");
      try {
        const retried = await sendQuoteEmail(
          business,
          companyId,
          owner,
          quoteId,
          {
            printId: bigPrintId,
            revision: 1,
            recipient: "p32-link@customer.test",
            subject: "P32 Link",
            body: "Body",
            clientKey: key,
            baseUrl: "https://weft.example.test",
          },
          {
            root: fileRootDir,
            transport: async () => {
              transportCalls++;
              return true;
            },
          },
        );
        expect(retried.deliveryStatus).toBe("failed");
        expect(retried.failureReason).toBe("sales_off");
        expect(transportCalls).toBe(0);
      } finally {
        barrierSpy.mockResolvedValue("barrier_ready");
      }
    }

    // P3.3: Automatic closure on quote cancel stores failure_reason = 'cancelled' and retry returns it.
    {
      const c = await createContact(business, companyId, owner, {
        kind: "person",
        name: "P33 CancelReason",
        email: "p33-cancel@customer.test",
        siteId: milano,
      });
      const { quoteId, printId } = await makeQuote(owner, c, "P33 Cancel");
      const key = randomUUID();
      const first = await sendQuoteEmail(
        business,
        companyId,
        owner,
        quoteId,
        {
          printId,
          revision: 1,
          recipient: "p33-cancel@customer.test",
          subject: "P33",
          body: "Body",
          clientKey: key,
        },
        { root: fileRootDir, transport: async () => false },
      );
      await withCompany(admin, companyId, (client) =>
        client.query(
          "update weft.conversation_messages set delivery_status = 'queued' where id = $1",
          [first.messageId],
        ),
      );
      await cancelQuote(business, companyId, owner, quoteId);
      const retried = await sendQuoteEmail(
        business,
        companyId,
        owner,
        quoteId,
        {
          printId,
          revision: 1,
          recipient: "p33-cancel@customer.test",
          subject: "P33",
          body: "Body",
          clientKey: key,
        },
        { root: fileRootDir, transport: async () => true },
      );
      expect(retried.deliveryStatus).toBe("failed");
      expect(retried.failureReason).toBe("cancelled");
    }
  });

  it("R3-P3.1: DNS failure before transport ends as failed, not uncertain", async () => {
    const genova = await createSite(business, companyId, owner, "Genova");
    await setPersonSites(business, companyId, owner, owner.id, [milano, torino, genova]);
    const emailPlugin = await withCompany(admin, companyId, (client) =>
      client.query<{ id: string }>(
        "select id from weft.plugins where plugin_id = 'com.weft.email'",
      ),
    );
    const keyRef = randomUUID();
    await withCompany(admin, companyId, (client) =>
      client.query(
        `insert into weft.connector_keys(company_id, id, plugin, connector, origin, key_id, sealed)
         values ($1, $2, $3, 'conversation_mail', 'https://no-such-gateway-host.invalid', $4, $5)
         on conflict (company_id, plugin, connector) do update set id = excluded.id, origin = excluded.origin`,
        [companyId, keyRef, emailPlugin.rows[0]?.id, "b".repeat(32), Buffer.alloc(32, 2)],
      ),
    );
    try {
      await configureMailbox(
        { business, companyId, actor: owner },
        {
          address: "genova@shop.example",
          operator: owner.id,
          site: genova,
          delegated: true,
          consentPurpose: "service",
        },
      );
      const cGenova = await createContact(business, companyId, owner, {
        kind: "person",
        name: "Cliente Genova",
        email: "genova@customer.example",
        siteId: genova,
      });
      const qGenova = await makeQuote(owner, cGenova, "Preventivo Genova");
      const res = await sendQuoteEmail(
        business,
        companyId,
        owner,
        qGenova.quoteId,
        {
          printId: qGenova.printId,
          revision: 1,
          recipient: "genova@customer.example",
          subject: "DNS fail",
          body: "Body",
          clientKey: randomUUID(),
        },
        { root: fileRootDir },
      );
      expect(res.deliveryStatus).toBe("failed");
    } finally {
      await withCompany(admin, companyId, (client) =>
        client.query("delete from weft.connector_keys where id = $1", [keyRef]),
      );
    }
  });

  it("R3-P3.2: retry of a queued link send returns the system-appended link, not a user-typed link in the body", async () => {
    const contact = await createContact(business, companyId, owner, {
      kind: "person",
      name: "Link Nel Testo",
      email: "user-link-body@customer.test",
      siteId: milano,
    });
    const { quoteId } = await makeQuote(owner, contact, "Preventivo link nel testo", false);
    const bigPdf = Buffer.concat([
      Buffer.from("%PDF-1.4\n"),
      Buffer.alloc(QUOTE_EMAIL_MAX_ATTACHMENT_BYTES + 1024, 0x20),
      Buffer.from("\n%%EOF\n"),
    ]);
    await storeObjectBytes(fileRootDir, companyId, bigPdf);
    const bigPrintId = randomUUID();
    await withCompany(admin, companyId, (client) =>
      client.query(
        `insert into weft.quote_prints(company_id, id, quote_id, sha256, byte_size, language, template_version, printed_by, published_at)
         values ($1, $2, $3, $4, $5, 'it', 1, $6, clock_timestamp())`,
        [
          companyId,
          bigPrintId,
          quoteId,
          createHash("sha256").update(bigPdf).digest(),
          bigPdf.byteLength,
          owner.id,
        ],
      ),
    );
    const key = randomUUID();
    const userTypedUrl = `https://weft.example.test/files/s?file=${randomUUID()}#userTypedToken123`;
    const first = await sendQuoteEmail(
      business,
      companyId,
      owner,
      quoteId,
      {
        printId: bigPrintId,
        revision: 1,
        recipient: "user-link-body@customer.test",
        subject: "Due link",
        body: `Ecco un vecchio link ${userTypedUrl} e sotto quello vero:`,
        clientKey: key,
        baseUrl: "https://weft.example.test",
      },
      { root: fileRootDir, transport: async () => false },
    );
    const systemUrl = first.shareUrl ?? "";
    expect(systemUrl).not.toBe(userTypedUrl);
    await withCompany(admin, companyId, (client) =>
      client.query(
        "update weft.conversation_messages set delivery_status = 'queued' where id = $1",
        [first.messageId],
      ),
    );
    const retried = await sendQuoteEmail(
      business,
      companyId,
      owner,
      quoteId,
      {
        printId: bigPrintId,
        revision: 1,
        recipient: "user-link-body@customer.test",
        subject: "Due link",
        body: `Ecco un vecchio link ${userTypedUrl} e sotto quello vero:`,
        clientKey: key,
        baseUrl: "https://weft.example.test",
      },
      { root: fileRootDir, transport: async () => true },
    );
    expect(retried.deliveryStatus).toBe("sent");
    expect(retried.shareUrl).toBe(systemUrl);
  });
});
