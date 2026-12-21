// SPDX-License-Identifier: AGPL-3.0-only
// Conversations on PostgreSQL 18 and 19 (S83): channel/line/state filters,
// restricted free-text visibility and site-move revocation, minimal cross-site
// duplicate notices, idempotent outbound replies, text-free service alerts,
// and S60 historical archive import with zero outbound effects.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asViewer } from "../../src/contacts.ts";
import {
  BUSINESS_ROLE,
  CONVERSATIONS_ID,
  closeImportSession,
  createContact,
  createOwner,
  createPerson,
  createSite,
  ensureDefaultConversationChannels,
  importConversation,
  installOfficialPlugin,
  issueInstallCode,
  listConversationAlerts,
  listConversationTemplates,
  listConversationThreads,
  openImportSession,
  RUNTIME_ROLE,
  readConversationThread,
  readRoles,
  receiveConversationMessage,
  saveConversationTemplate,
  sendConversationReply,
  setPersonRoles,
  setPersonSites,
  withCompany,
} from "../../src/index.ts";
import {
  createTestDatabase,
  openFullSession,
  type TestDatabase,
  type WebActor,
} from "../../src/testing.ts";

let database: TestDatabase;
let runtime: pg.Pool;
let business: pg.Pool;
let admin: pg.Client;

const COMPANY = randomUUID();
let milanoSiteId = "";
let torinoSiteId = "";
let owner: WebActor;
let giulia: WebActor;
let luca: WebActor;
let reader: WebActor;

beforeAll(async () => {
  database = await createTestDatabase();
  runtime = database.pool(RUNTIME_ROLE);
  business = database.pool(BUSINESS_ROLE);
  admin = await database.connect("admin");

  await withCompany(runtime, COMPANY, async (client) => {
    await client.query("insert into weft.companies (id, name) values ($1, $2)", [
      COMPANY,
      "Bottega Esempio",
    ]);
  });

  const code = await issueInstallCode(runtime, COMPANY);
  const ownerId = await createOwner(
    runtime,
    COMPANY,
    { code, name: "Marco Rossi", email: "marco@example.test" },
    async () => "scrypt:test-only-hash",
  );
  owner = {
    kind: "user",
    id: ownerId,
    credential: { kind: "web", session: await openFullSession(database, ownerId) },
  };

  milanoSiteId = await createSite(business, COMPANY, owner, "Milano");
  torinoSiteId = await createSite(business, COMPANY, owner, "Torino");
  const roles = await readRoles(business, COMPANY, owner);
  const salesRole = roles.find((r) => r.readyKey === "sales");
  const readOnlyRole = roles.find((r) => r.readyKey === "read_only");
  if (!salesRole || !readOnlyRole) throw new Error("Expected ready roles");

  const giuliaId = await createPerson(
    business,
    COMPANY,
    owner,
    { name: "Giulia Bianchi", email: "giulia@example.test" },
    async () => "scrypt:giulia",
  );
  await setPersonRoles(business, COMPANY, owner, giuliaId, [salesRole.id]);
  await setPersonSites(business, COMPANY, owner, giuliaId, [milanoSiteId]);
  giulia = {
    kind: "user",
    id: giuliaId,
    credential: { kind: "web", session: await openFullSession(database, giuliaId) },
  };

  const lucaId = await createPerson(
    business,
    COMPANY,
    owner,
    { name: "Luca Verdi", email: "luca@example.test" },
    async () => "scrypt:luca",
  );
  await setPersonRoles(business, COMPANY, owner, lucaId, [salesRole.id]);
  await setPersonSites(business, COMPANY, owner, lucaId, [torinoSiteId]);
  luca = {
    kind: "user",
    id: lucaId,
    credential: { kind: "web", session: await openFullSession(database, lucaId) },
  };

  const readerId = await createPerson(
    business,
    COMPANY,
    owner,
    { name: "Clara Neri", email: "clara@example.test" },
    async () => "scrypt:clara",
  );
  await setPersonRoles(business, COMPANY, owner, readerId, [readOnlyRole.id]);
  await setPersonSites(business, COMPANY, owner, readerId, [milanoSiteId]);
  reader = {
    kind: "user",
    id: readerId,
    credential: { kind: "web", session: await openFullSession(database, readerId) },
  };

  const installed = await installOfficialPlugin(business, COMPANY, owner, CONVERSATIONS_ID);
  expect(installed.answer).toBe("installed");
  const channels = await ensureDefaultConversationChannels(business, COMPANY, owner);
  expect(channels.map((c) => `${c.kind}:${c.lineKey}`)).toEqual([
    "email:default",
    "simulated:sales",
    "simulated:support",
  ]);
});

afterAll(async () => {
  await database?.drop();
});

describe("conversations on PostgreSQL (S83)", () => {
  it("filters threads by channel, line, state and contact, and hides restricted text from non-assignees until reviewed", async () => {
    const contactId = await createContact(business, COMPANY, giulia, {
      kind: "person",
      name: "Anna Conti",
      siteId: milanoSiteId,
      source: "website",
      email: "anna.conti@example.test",
    });

    const emailInbound = await receiveConversationMessage(business, COMPANY, giulia, {
      kind: "email",
      lineKey: "default",
      externalId: "email-ext-1",
      contactId,
      subject: "Delivery question",
      body: "Ordinary operational email text.",
      origin: "email",
      label: "operational",
    });
    expect(emailInbound.restricted).toBe(false);

    const salesInbound = await receiveConversationMessage(business, COMPANY, giulia, {
      kind: "simulated",
      lineKey: "sales",
      externalId: "sales-ext-1",
      contactId,
      body: "Sensitive customer note kept restricted.",
      origin: "whatsapp",
      label: "health",
    });
    expect(salesInbound.restricted).toBe(true);

    // Filter by channel kind and line key.
    const emailList = await listConversationThreads(business, COMPANY, giulia, {
      kind: "email",
      lineKey: "default",
      contactId,
    });
    expect(emailList.rows.map((r) => r.id)).toEqual([emailInbound.threadId]);

    const salesList = await listConversationThreads(business, COMPANY, giulia, {
      kind: "simulated",
      lineKey: "sales",
      contactId,
    });
    expect(salesList.rows.map((r) => r.id)).toEqual([salesInbound.threadId]);
    expect(salesList.rows[0]?.hasRestrictedMessages).toBe(true);

    // Assignee (Giulia) sees the restricted message; Owner (non-assignee) does not.
    const ownerRead = await readConversationThread(business, COMPANY, owner, salesInbound.threadId);
    expect(ownerRead?.messages).toEqual([]);
    expect(ownerRead?.hiddenRestrictedCount).toBe(1);

    const giuliaAlerts = await listConversationAlerts(business, COMPANY, giulia);
    const firstAlert = giuliaAlerts[0];
    expect(firstAlert).toBeDefined();
    if (!firstAlert) throw new Error("Expected alert");
    expect(Object.keys(firstAlert).sort()).toEqual([
      "createdAt",
      "href",
      "id",
      "threadId",
      "unreadCount",
    ]);

    const giuliaRead = await readConversationThread(
      business,
      COMPANY,
      giulia,
      salesInbound.threadId,
    );
    expect(giuliaRead?.messages.map((m) => m.body)).toEqual([
      "Sensitive customer note kept restricted.",
    ]);
    expect(giuliaRead?.hiddenRestrictedCount).toBe(0);

    // Authorized assignee reclassifies with a recorded reason -> Owner can now read it.
    await asViewer(business, COMPANY, giulia, (client) =>
      client.query("select weft.review_record('conversation_message', $1, $2)", [
        salesInbound.messageId,
        "Verified as ordinary operational inquiry",
      ]),
    );
    const ownerAfterReview = await readConversationThread(
      business,
      COMPANY,
      owner,
      salesInbound.threadId,
    );
    expect(ownerAfterReview?.messages.map((m) => m.body)).toEqual([
      "Sensitive customer note kept restricted.",
    ]);

    // Move contact to Torino -> Giulia loses access to both thread and unread alerts.
    await receiveConversationMessage(business, COMPANY, owner, {
      kind: "simulated",
      lineKey: "support",
      externalId: "support-ext-1",
      contactId,
      body: "New support ping before site move.",
      origin: "whatsapp",
      label: "operational",
    });
    const alertsBeforeMove = await listConversationAlerts(business, COMPANY, giulia);
    expect(alertsBeforeMove.length).toBeGreaterThan(0);

    await admin.query(
      "update weft.contacts set site_id = $1, assignee = $2 where company_id = $3 and id = $4",
      [torinoSiteId, luca.id, COMPANY, contactId],
    );
    const alertsAfterMove = await listConversationAlerts(business, COMPANY, giulia);
    expect(alertsAfterMove.some((a) => a.threadId === emailInbound.threadId)).toBe(false);
    expect(
      await readConversationThread(business, COMPANY, giulia, emailInbound.threadId),
    ).toBeNull();
  });

  it("detects cross-site duplicates with minimal notice and enforces idempotent replies", async () => {
    await createContact(business, COMPANY, luca, {
      kind: "person",
      name: "Pietro Fontana",
      siteId: torinoSiteId,
      source: "website",
      email: "pietro.fontana@example.test",
      phone: "+390115550199",
    });

    // Giulia (Milano) receives an unlinked inbound message matching Luca's Torino contact.
    const inbound = await receiveConversationMessage(business, COMPANY, giulia, {
      kind: "simulated",
      lineKey: "support",
      externalId: "dup-ext-1",
      peerAddress: "pietro.fontana@example.test",
      peerPhone: "+390115550199",
      body: "Hello from an existing customer in another site.",
      origin: "whatsapp",
      label: "operational",
    });
    expect(inbound.crossSiteDuplicate).toEqual({
      exists: true,
      siteName: "Torino",
      assigneeName: "Luca Verdi",
    });

    // Idempotent outbound reply: same clientKey never creates a duplicate row.
    const sent1 = await sendConversationReply(business, COMPANY, giulia, {
      threadId: inbound.threadId,
      clientKey: "reply-idem-0001",
      body: "Thank you, checking with the team.",
    });
    const sent2 = await sendConversationReply(business, COMPANY, giulia, {
      threadId: inbound.threadId,
      clientKey: "reply-idem-0001",
      body: "Thank you, checking with the team.",
    });
    expect(sent1.deduplicated).toBe(false);
    expect(sent2.deduplicated).toBe(true);
    expect(sent2.messageId).toBe(sent1.messageId);

    // Read-only viewer cannot send replies.
    await expect(
      sendConversationReply(business, COMPANY, reader, {
        threadId: inbound.threadId,
        clientKey: "reply-ro-0001",
        body: "Should be denied",
      }),
    ).rejects.toThrow();

    // Shared quick replies and templates across channels.
    const saved = await saveConversationTemplate(business, COMPANY, giulia, {
      kind: "quick_reply",
      slug: "check_status",
      title: "Status check",
      body: "Hello {{contact_name}}, we checked {{reference}}.",
      channels: ["email", "simulated"],
    });
    expect(saved.template.variables).toEqual(["contact_name", "reference"]);
    const templates = await listConversationTemplates(business, COMPANY, giulia, {
      kind: "quick_reply",
      channel: "email",
    });
    expect(templates.some((tpl) => tpl.slug === "check_status")).toBe(true);
  });

  it("imports historical conversation archives via S60 with zero alerts or outbound effects", async () => {
    const contactId = await createContact(business, COMPANY, giulia, {
      kind: "person",
      name: "Marta Galli",
      siteId: milanoSiteId,
      source: "website",
      email: "marta.galli@example.test",
    });

    const alertsBefore = await admin.query<{ count: string }>(
      "select count(*)::text as count from weft.conversation_alerts where company_id = $1",
      [COMPANY],
    );
    const effectsBefore = await admin.query<{ count: string }>(
      "select count(*)::text as count from weft.external_effects where company_id = $1",
      [COMPANY],
    );

    const session = await openImportSession(business, COMPANY, owner, {
      source: "legacy_crm",
      adapterKind: "conversations",
      batchKey: "conv-batch-1",
    });

    const row = {
      sourceTable: "legacy_messages",
      sourceKey: "msg-1001",
      channelKind: "whatsapp_web" as const,
      lineKey: "sales",
      channelLabel: "Sales line",
      externalThreadId: "ext-thread-100",
      externalId: "ext-msg-1001",
      direction: "inbound" as const,
      deliveryStatus: "received" as const,
      threadState: "archived" as const,
      contactId,
      authorId: giulia.id,
      body: "Historical message with uncertain classification.",
      sentAt: "2025-11-15T10:30:00Z",
      origin: "whatsapp",
      label: "uncertain",
    };

    const applied = await importConversation(business, COMPANY, owner, session, row);
    expect(applied.outcome).toBe("applied");

    // Replaying exact same payload skips idempotently.
    const skipped = await importConversation(business, COMPANY, owner, session, row);
    expect(skipped.outcome).toBe("skipped");
    if (applied.outcome === "applied" && skipped.outcome === "skipped") {
      expect(skipped.targetId).toBe(applied.targetId);
    }

    // Mutated payload on same source key triggers conflict.
    const conflict = await importConversation(business, COMPANY, owner, session, {
      ...row,
      body: "Altered historical text.",
    });
    expect(conflict.outcome).toBe("conflict");

    await closeImportSession(business, COMPANY, owner, session, "completed");

    // Zero alerts or outbound effects emitted during historical import.
    const alertsAfter = await admin.query<{ count: string }>(
      "select count(*)::text as count from weft.conversation_alerts where company_id = $1",
      [COMPANY],
    );
    const effectsAfter = await admin.query<{ count: string }>(
      "select count(*)::text as count from weft.external_effects where company_id = $1",
      [COMPANY],
    );
    expect(alertsAfter.rows[0]?.count).toBe(alertsBefore.rows[0]?.count);
    expect(effectsAfter.rows[0]?.count).toBe(effectsBefore.rows[0]?.count);

    // Imported uncertain message is restricted: Giulia (assignee) reads it, Owner does not.
    if (applied.outcome === "applied") {
      const ownerThread = await readConversationThread(business, COMPANY, owner, applied.threadId);
      expect(ownerThread?.state).toBe("archived");
      expect(ownerThread?.messages).toEqual([]);
      expect(ownerThread?.hiddenRestrictedCount).toBe(1);

      const giuliaThread = await readConversationThread(
        business,
        COMPANY,
        giulia,
        applied.threadId,
      );
      expect(giuliaThread?.messages).toHaveLength(1);
      expect(giuliaThread?.messages[0]?.imported).toBe(true);
      expect(giuliaThread?.messages[0]?.body).toBe(
        "Historical message with uncertain classification.",
      );
    }
  });
});
