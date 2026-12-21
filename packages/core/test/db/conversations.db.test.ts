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
  changeConversationEnrollment,
  changePlugin,
  closeImportSession,
  createContact,
  createOwner,
  createPerson,
  createSite,
  enrollConversationSequence,
  ensureDefaultConversationChannels,
  importConversation,
  importConversationSequence,
  installOfficialPlugin,
  installPlugin,
  issueInstallCode,
  JOBS_ROLE,
  listConversationAlerts,
  listConversationEnrollments,
  listConversationSequences,
  listConversationTemplates,
  listConversationThreads,
  mergeContacts,
  openImportSession,
  RUNTIME_ROLE,
  readConversationThread,
  readConversationWaitRule,
  readRoles,
  receiveConversationMessage,
  runConversationSequences,
  runConversationSequencesNow,
  saveConversationSequence,
  saveConversationTemplate,
  saveConversationWaitRule,
  sendConversationReply,
  setConversationChannelActive,
  setPersonRoles,
  setPersonSites,
  unmergeContacts,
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
  const managerRole = roles.find((r) => r.readyKey === "site_manager");
  const readOnlyRole = roles.find((r) => r.readyKey === "read_only");
  if (!managerRole || !readOnlyRole) throw new Error("Expected ready roles");

  const giuliaId = await createPerson(
    business,
    COMPANY,
    owner,
    { name: "Giulia Bianchi", email: "giulia@example.test" },
    async () => "scrypt:giulia",
  );
  await setPersonRoles(business, COMPANY, owner, giuliaId, [managerRole.id]);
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
  await setPersonRoles(business, COMPANY, owner, lucaId, [managerRole.id]);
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
  it("resolves restricted history, reviews and replies across a merge and undo", async () => {
    const create = (actor: WebActor, name: string) =>
      createContact(business, COMPANY, actor, {
        kind: "person",
        name,
        siteId: milanoSiteId,
        source: "website",
      });
    const original = await create(giulia, "Original");
    const survivor = await create(owner, "Survivor");
    const input = {
      kind: "email" as const,
      lineKey: "default",
      body: "Private history",
      subject: "Private subject",
      contactId: original,
    };
    const first = await receiveConversationMessage(business, COMPANY, giulia, input);
    expect(first.restricted).toBe(true);
    expect(
      JSON.stringify(
        await listConversationThreads(business, COMPANY, owner, { contactId: original }),
      ),
    ).not.toContain(input.subject);
    const read = (actor: WebActor) =>
      readConversationThread(business, COMPANY, actor, first.threadId);
    expect((await read(owner))?.subject).toBeNull();
    await mergeContacts(business, COMPANY, owner, survivor, original);
    expect((await read(owner))?.messages[0]?.body).toBe(input.body);
    expect((await read(giulia))?.messages).toEqual([]);
    expect(
      (await listConversationThreads(business, COMPANY, owner, { contactId: survivor })).rows[0],
    ).toMatchObject({ id: first.threadId, contactId: survivor });
    await asViewer(business, COMPANY, owner, (c) =>
      c.query("select weft.review_record('conversation_message',$1,'Verified ordinary request')", [
        first.messageId,
      ]),
    );
    await sendConversationReply(business, COMPANY, owner, {
      threadId: first.threadId,
      clientKey: "merged-reply",
      body: "Private reply",
    });
    expect((await read(owner))?.messages[1]?.restricted).toBe(true);
    expect(
      (
        await receiveConversationMessage(business, COMPANY, owner, {
          ...input,
          contactId: survivor,
        })
      ).threadId,
    ).toBe(first.threadId);
    await unmergeContacts(business, COMPANY, owner, survivor, original);
    expect((await read(giulia))?.contactId).toBe(original);
    expect((await read(giulia))?.messages.map((m) => m.body)).toEqual([input.body]);
    expect(
      (await listConversationThreads(business, COMPANY, owner, { contactId: survivor })).rows,
    ).toEqual([]);
    await sendConversationReply(business, COMPANY, giulia, {
      threadId: first.threadId,
      clientKey: "restored-reply",
      body: "Restored reply",
    });
  });

  it("isolates unlinked deliveries and deduplicates before changing alerts and reply state", async () => {
    const input = {
      kind: "email" as const,
      lineKey: "default",
      externalId: "retry-1",
      peerAddress: "retry@example.test",
      body: "Private delivery",
    };
    const receive = () => receiveConversationMessage(business, COMPANY, giulia, input);
    const first = await receive();
    for (const actor of [luca, reader]) {
      expect(await readConversationThread(business, COMPANY, actor, first.threadId)).toBeNull();
      expect(
        (await listConversationThreads(business, COMPANY, actor)).rows.some(
          (t) => t.id === first.threadId,
        ),
      ).toBe(false);
    }
    await sendConversationReply(business, COMPANY, giulia, {
      threadId: first.threadId,
      clientKey: "test-reply",
      body: "Received",
    });
    const read = () => readConversationThread(business, COMPANY, giulia, first.threadId);
    const before = await read();
    expect(before?.messages.map((m) => m.restricted)).toEqual([true, true]);
    expect(await receive()).toMatchObject({
      deduplicated: true,
      messageId: first.messageId,
      threadId: first.threadId,
    });
    expect(
      (await listConversationAlerts(business, COMPANY, giulia)).some(
        (a) => a.threadId === first.threadId,
      ),
    ).toBe(false);
    expect(await read()).toEqual(before);
    expect(
      (
        await receiveConversationMessage(business, COMPANY, giulia, {
          ...input,
          externalId: "retry-2",
        })
      ).threadId,
    ).toBe(first.threadId);
  });

  it("denies read-only writes and cross-site intake and audits successful operations without content", async () => {
    const contactId = await createContact(business, COMPANY, luca, {
      kind: "person",
      name: "Remote",
      siteId: torinoSiteId,
      source: "website",
    });
    for (const actor of [giulia, reader]) {
      await expect(
        receiveConversationMessage(business, COMPANY, actor, {
          kind: "email",
          lineKey: "default",
          contactId,
          body: "Forbidden",
          label: "operational",
        }),
      ).rejects.toThrow();
    }
    const template = {
      kind: "quick_reply" as const,
      slug: "protected",
      title: "Protected",
      body: "Original",
      channels: ["email" as const],
    };
    await saveConversationTemplate(business, COMPANY, owner, template);
    await expect(
      saveConversationTemplate(business, COMPANY, reader, { ...template, body: "Forbidden" }),
    ).rejects.toThrow();
    await expect(ensureDefaultConversationChannels(business, COMPANY, reader)).rejects.toThrow();
    expect(
      (await listConversationTemplates(business, COMPANY, reader)).find(
        (t) => t.slug === template.slug,
      )?.body,
    ).toBe("Original");
    const inbound = await receiveConversationMessage(business, COMPANY, owner, {
      kind: "email",
      lineKey: "default",
      body: "Never audit this message",
    });
    await sendConversationReply(business, COMPANY, owner, {
      threadId: inbound.threadId,
      clientKey: "audit-reply",
      body: "Never audit this reply",
    });
    const facts = await admin.query(
      "select distinct f.action_id,c.body from weft.audit_facts f left join weft.audit_content c on c.fact_id=f.id where f.company_id=$1 and f.action_id like 'core.conversations.%' and f.outcome='succeeded' order by 1",
      [COMPANY],
    );
    expect(facts.rows).toEqual(
      ["channel.saved", "message.received", "message.sent", "template.saved"].map((event) => ({
        action_id: "core.conversations." + event,
        body: null,
      })),
    );
    expect(
      (
        await admin.query(
          "select proname from pg_proc where pronamespace='weft'::regnamespace and proname like 'conversation_%' and has_function_privilege('weft_assistant',oid,'execute')",
        )
      ).rows,
    ).toEqual([]);
  });

  it("lets owners and site managers receive restricted messages for a sales assignee without reading them", async () => {
    const sales = (await readRoles(business, COMPANY, owner)).find((r) => r.readyKey === "sales");
    if (!sales) throw new Error("Missing sales role");
    const id = await createPerson(
      business,
      COMPANY,
      owner,
      { name: "Elena Rossi", email: "elena@example.test" },
      async () => "scrypt:elena",
    );
    await setPersonRoles(business, COMPANY, owner, id, [sales.id]);
    await setPersonSites(business, COMPANY, owner, id, [milanoSiteId]);
    const seller: WebActor = {
      kind: "user",
      id,
      credential: { kind: "web", session: await openFullSession(database, id) },
    };
    const contactId = await createContact(business, COMPANY, seller, {
      kind: "person",
      name: "Sales contact",
      siteId: milanoSiteId,
      source: "website",
    });
    for (const [receiver, lineKey] of [
      [giulia, "sales"],
      [owner, "support"],
    ] as const) {
      const { threadId, restricted } = await receiveConversationMessage(
        business,
        COMPANY,
        receiver,
        {
          kind: "simulated",
          lineKey,
          contactId,
          body: "Private request",
        },
      );
      expect(restricted).toBe(true);
      const read = (actor: WebActor) => readConversationThread(business, COMPANY, actor, threadId);
      expect((await read(seller))?.messages[0]).toMatchObject({
        label: "uncertain",
        body: "Private request",
      });
      await sendConversationReply(business, COMPANY, seller, {
        threadId,
        clientKey: randomUUID(),
        body: "Private reply",
      });
      expect((await read(seller))?.messages[1]?.body).toBe("Private reply");
      expect(await read(receiver)).toMatchObject({ messages: [], hiddenRestrictedCount: 2 });
    }
  });

  it("refuses to send sequence steps when the channel is missing or inactive, and resumes from next step after pause (S94)", async () => {
    const jobs = database.pool(JOBS_ROLE);
    const contactId = await createContact(business, COMPANY, giulia, {
      name: "Dario Seq",
      siteId: milanoSiteId,
      source: "walk_in",
      kind: "person",
    });

    // 1. Missing channel (whatsapp_web:unconfigured does not exist yet): sends nothing.
    const missingSeq = await saveConversationSequence(business, COMPANY, owner, {
      slug: "missing_channel_seq",
      name: "Missing channel test",
      triggerKind: "before_appointment",
      channelKind: "whatsapp_web",
      lineKey: "unconfigured",
      steps: [
        { delayMinutes: 0, body: "Appointment reminder for tomorrow.", sendHourUtc: "16:00Z" },
      ],
    });
    const missingEnrId = await enrollConversationSequence(business, COMPANY, giulia, {
      sequenceId: missingSeq.id,
      contactId,
      startAt: "2026-12-21T15:00:00.000Z",
    });
    const missingRun = await runConversationSequences(jobs, COMPANY, "2026-12-21T16:05:00.000Z");
    expect(missingRun.sent).toBe(0);
    expect(missingRun.channelMissing).toBeGreaterThanOrEqual(1);
    const missingEnr = (
      await listConversationEnrollments(business, COMPANY, giulia, { contactId })
    ).find((e) => e.id === missingEnrId);
    expect(missingEnr?.lastError).toBe("channel_missing");
    expect(missingEnr?.currentStep).toBe(1);
    const zeroThreads = await listConversationThreads(business, COMPANY, giulia, {
      contactId,
      kind: "whatsapp_web",
    });
    expect(zeroThreads.rows).toHaveLength(0);

    // Cancel missing-channel enrollment so it does not interfere with next checks.
    await changeConversationEnrollment(business, COMPANY, giulia, {
      enrollmentId: missingEnrId,
      op: "cancel",
    });

    // 2. Inactive simulated channel also sends nothing until re-enabled; pause & resume continues from step 2.
    await ensureDefaultConversationChannels(business, COMPANY, owner);
    await setConversationChannelActive(business, COMPANY, owner, {
      kind: "simulated",
      lineKey: "sales",
      active: false,
    });

    const seq = await saveConversationSequence(business, COMPANY, owner, {
      slug: "two_step_sales",
      name: "Two-step follow-up",
      triggerKind: "manual",
      channelKind: "simulated",
      lineKey: "sales",
      steps: [
        { delayMinutes: 0, body: "Step one greeting." },
        { delayMinutes: 30, body: "Step two check-in." },
      ],
    });
    expect(
      (await listConversationSequences(business, COMPANY, giulia)).some((s) => s.id === seq.id),
    ).toBe(true);

    const enrId = await enrollConversationSequence(business, COMPANY, giulia, {
      sequenceId: seq.id,
      contactId,
      startAt: "2026-12-21T10:00:00.000Z",
    });
    const inactiveRun = await runConversationSequencesNow(
      business,
      COMPANY,
      owner,
      "2026-12-21T10:01:00.000Z",
    );
    expect(inactiveRun.sent).toBe(0);
    expect(inactiveRun.channelMissing).toBe(1);

    // Re-enable simulated:sales -> step 1 sends once, advances to step 2.
    await setConversationChannelActive(business, COMPANY, owner, {
      kind: "simulated",
      lineKey: "sales",
      active: true,
    });
    const sent1 = await runConversationSequences(jobs, COMPANY, "2026-12-21T10:02:00.000Z");
    expect(sent1.sent).toBe(1);
    const afterStep1 = (
      await listConversationEnrollments(business, COMPANY, giulia, { contactId })
    ).find((e) => e.id === enrId);
    expect(afterStep1?.currentStep).toBe(2);
    expect(afterStep1?.state).toBe("active");

    // Pause prevents step 2 from sending; stale revision returns conflict.
    const paused = await changeConversationEnrollment(business, COMPANY, giulia, {
      enrollmentId: enrId,
      op: "pause",
      expectedRevision: afterStep1!.revision,
    });
    expect(paused.changed).toBe(true);
    expect(paused.state).toBe("paused");
    const stale = await changeConversationEnrollment(business, COMPANY, giulia, {
      enrollmentId: enrId,
      op: "resume",
      expectedRevision: afterStep1!.revision,
    });
    expect(stale.changed).toBe(false);
    expect(stale.reason).toBe("conflict");

    const pausedRun = await runConversationSequences(jobs, COMPANY, "2026-12-21T11:00:00.000Z");
    expect(pausedRun.sent).toBe(0);

    // Resume continues from step 2 without re-sending step 1.
    const resumed = await changeConversationEnrollment(business, COMPANY, giulia, {
      enrollmentId: enrId,
      op: "resume",
      expectedRevision: paused.revision,
      nowIso: "2026-12-21T11:00:00.000Z",
    });
    expect(resumed.changed).toBe(true);
    expect(resumed.currentStep).toBe(2);

    const sent2 = await runConversationSequences(jobs, COMPANY, "2026-12-21T11:31:00.000Z");
    expect(sent2.sent).toBe(1);
    const completed = (
      await listConversationEnrollments(business, COMPANY, giulia, { contactId })
    ).find((e) => e.id === enrId);
    expect(completed?.state).toBe("completed");
    const thread = await readConversationThread(business, COMPANY, giulia, completed!.threadId!);
    expect(thread?.messages.map((m) => m.body)).toEqual([
      "Step one greeting.",
      "Step two check-in.",
    ]);
  });

  it("serializes a concurrent inbound reply against a due sequence step and never sends after a reply (S94)", async () => {
    const jobs = database.pool(JOBS_ROLE);
    await ensureDefaultConversationChannels(business, COMPANY, owner);
    const contactId = await createContact(business, COMPANY, giulia, {
      name: "Chiara Concurrent",
      siteId: milanoSiteId,
      source: "walk_in",
      kind: "person",
    });
    const seq = await saveConversationSequence(business, COMPANY, owner, {
      slug: "concurrent_reply_seq",
      name: "Concurrent reply guard",
      triggerKind: "manual",
      channelKind: "simulated",
      lineKey: "sales",
      steps: [
        { delayMinutes: 0, body: "Automated step 1." },
        { delayMinutes: 0, body: "Automated step 2 should never send after reply." },
      ],
    });
    const enrId = await enrollConversationSequence(business, COMPANY, giulia, {
      sequenceId: seq.id,
      contactId,
      startAt: "2026-12-21T09:00:00.000Z",
    });

    // Race a due sequence execution against an inbound reply on two separate connections.
    const [replyRes, runRes] = await Promise.all([
      receiveConversationMessage(business, COMPANY, giulia, {
        kind: "simulated",
        lineKey: "sales",
        contactId,
        body: "Customer replied concurrently!",
        externalId: `race-${randomUUID()}`,
      }),
      runConversationSequences(jobs, COMPANY, "2026-12-21T09:05:00.000Z"),
    ]);
    expect(replyRes.threadId).toBeTruthy();

    // After the race, the enrollment MUST be stopped_reply (never active).
    const afterRace = (
      await listConversationEnrollments(business, COMPANY, giulia, { contactId })
    ).find((e) => e.id === enrId);
    expect(afterRace?.state).toBe("stopped_reply");

    // Subsequent worker pass sends zero further steps.
    const laterRun = await runConversationSequences(jobs, COMPANY, "2026-12-21T10:00:00.000Z");
    expect(laterRun.sent).toBe(0);
    // At most 1 step could have committed before the reply arrived, never step 2.
    expect(runRes.sent).toBeLessThanOrEqual(1);
    const detail = await readConversationThread(business, COMPANY, giulia, replyRes.threadId);
    expect(detail?.messages.some((m) => m.body.includes("Step 2"))).toBe(false);
  });

  it("alerts the operator once per unanswered wait without customer text and respects live site moves (S94)", async () => {
    const jobs = database.pool(JOBS_ROLE);
    await ensureDefaultConversationChannels(business, COMPANY, owner);
    const ruleBefore = await readConversationWaitRule(business, COMPANY, giulia);
    expect(ruleBefore).toEqual({ unansweredMinutes: 10, enabled: true });
    await saveConversationWaitRule(business, COMPANY, owner, {
      unansweredMinutes: 10,
      enabled: true,
    });

    const contactId = await createContact(business, COMPANY, giulia, {
      name: "Fabio Waiting",
      siteId: milanoSiteId,
      source: "walk_in",
      kind: "person",
    });
    const { threadId } = await receiveConversationMessage(business, COMPANY, giulia, {
      kind: "email",
      lineKey: "default",
      contactId,
      subject: "Follow-up",
      body: "Sensitive waiting customer message.",
      externalId: `wait-${randomUUID()}`,
    });
    // Mark initial inbound alert read, then age the thread by 15 minutes.
    await readConversationThread(business, COMPANY, giulia, threadId);
    expect(
      (await listConversationAlerts(business, COMPANY, giulia)).some(
        (a) => a.threadId === threadId,
      ),
    ).toBe(false);

    const sweep1 = await runConversationSequences(
      jobs,
      COMPANY,
      new Date(Date.now() + 15 * 60_000).toISOString(),
    );
    expect(sweep1.unansweredAlerted).toBeGreaterThanOrEqual(1);
    const alerts = await listConversationAlerts(business, COMPANY, giulia);
    const waitAlert = alerts.find((a) => a.threadId === threadId);
    expect(waitAlert).toBeDefined();
    expect(JSON.stringify(waitAlert)).not.toContain("Sensitive waiting customer message");

    // Second sweep for the same wait produces ZERO duplicate alerts.
    const sweep2 = await runConversationSequences(
      jobs,
      COMPANY,
      new Date(Date.now() + 25 * 60_000).toISOString(),
    );
    expect(sweep2.unansweredAlerted).toBe(0);

    // Moving the contact to Torino immediately hides the alert from Giulia (Milano).
    await admin.query("update weft.contacts set site_id=$1 where company_id=$2 and id=$3", [
      torinoSiteId,
      COMPANY,
      contactId,
    ]);
    expect(
      (await listConversationAlerts(business, COMPANY, giulia)).some(
        (a) => a.threadId === threadId,
      ),
    ).toBe(false);
  });

  it("imports historical sequences and enrollments via S60 with zero outbound effects and blocks uncertain steps (S94)", async () => {
    const jobs = database.pool(JOBS_ROLE);
    await ensureDefaultConversationChannels(business, COMPANY, owner);
    const contactId = await createContact(business, COMPANY, giulia, {
      name: "Elena Historical",
      siteId: milanoSiteId,
      source: "walk_in",
      kind: "person",
    });
    const session = await openImportSession(business, COMPANY, owner, {
      source: "legacy-crm",
      adapterKind: "conversation_sequences",
      adapterVersion: 1,
      batchKey: "batch-seq-1",
    });

    try {
      const pausedRow = {
        sourceTable: "sequence_enrollments",
        sourceKey: "enr-legacy-1",
        sequenceSlug: "legacy_followup",
        sequenceName: "Legacy follow-up",
        triggerKind: "after_activity" as const,
        channelKind: "simulated" as const,
        lineKey: "sales",
        steps: [
          { stepOrder: 1, delayMinutes: 0, body: "Legacy step 1 (already sent)." },
          { stepOrder: 2, delayMinutes: 0, body: "Legacy step 2 (next step)." },
        ],
        contactId,
        authorId: giulia.id,
        state: "paused" as const,
        currentStep: 2,
        enrolledAt: "2026-12-10T09:00:00.000Z",
      };
      const first = await importConversationSequence(business, COMPANY, owner, session, pausedRow);
      expect(first.outcome).toBe("applied");

      // Idempotent replay skips.
      const replay = await importConversationSequence(business, COMPANY, owner, session, pausedRow);
      expect(replay.outcome).toBe("skipped");

      // Changed payload returns conflict.
      const conflict = await importConversationSequence(business, COMPANY, owner, session, {
        ...pausedRow,
        sequenceName: "Mutated name",
      });
      expect(conflict.outcome).toBe("conflict");

      // Uncertain step enrollment is preserved and never retried automatically.
      const uncertainRes = await importConversationSequence(business, COMPANY, owner, session, {
        ...pausedRow,
        sourceKey: "enr-legacy-uncertain",
        state: "active",
        currentStep: 1,
        uncertainStep: 1,
        nextDueAt: "2026-12-10T10:00:00.000Z",
      });
      expect(uncertainRes.outcome).toBe("applied");

      // Zero outbound messages created during import.
      expect(
        (await listConversationThreads(business, COMPANY, giulia, { contactId })).rows,
      ).toHaveLength(0);

      // Running worker blocks uncertain step and skips paused enrollment.
      const blockedRun = await runConversationSequences(jobs, COMPANY, "2026-12-21T12:00:00.000Z");
      expect(blockedRun.sent).toBe(0);
      expect(blockedRun.uncertainBlocked).toBeGreaterThanOrEqual(1);

      // Resuming the imported paused enrollment starts at step 2 (never re-sends step 1).
      if (first.outcome !== "applied") throw new Error("Expected applied");
      await changeConversationEnrollment(business, COMPANY, giulia, {
        enrollmentId: first.targetId,
        op: "resume",
        nowIso: "2026-12-21T12:00:00.000Z",
      });
      const resumedRun = await runConversationSequences(jobs, COMPANY, "2026-12-21T12:01:00.000Z");
      expect(resumedRun.sent).toBe(1);
      const threads = await listConversationThreads(business, COMPANY, giulia, { contactId });
      expect(threads.rows).toHaveLength(1);
      const detail = await readConversationThread(business, COMPANY, giulia, threads.rows[0]!.id);
      expect(detail?.messages.map((m) => m.body)).toEqual(["Legacy step 2 (next step)."]);
    } finally {
      await closeImportSession(business, COMPANY, owner, session, "completed");
    }
  });

  it("suspends channel consumers and rejects admission without the provider", async () => {
    const card = {
      format: 2,
      id: "com.example.channel",
      version: "1.0.0",
      publisher: "example",
      engines: { weft: ">=0.1.0 <1.0.0" },
      requiresCapabilities: { "conversations.channel": "^1" },
      providesCapabilities: {},
      data: { grants: [], export: false, search: [] },
      actions: [],
      ui: [],
    };
    expect(await installPlugin(business, COMPANY, owner, JSON.stringify(card))).toEqual({
      answer: "installed",
    });
    expect(await changePlugin(business, COMPANY, owner, "disable", CONVERSATIONS_ID)).toEqual({
      answer: "disabled",
    });
    expect(
      (
        await admin.query("select state from weft.plugins where company_id=$1 and plugin_id=$2", [
          COMPANY,
          card.id,
        ])
      ).rows,
    ).toEqual([{ state: "disabled" }]);
    expect(await changePlugin(business, COMPANY, owner, "enable", card.id)).toEqual({
      answer: "capability_missing",
    });
    expect(
      await installPlugin(
        business,
        COMPANY,
        owner,
        JSON.stringify({ ...card, id: "com.example.second" }),
      ),
    ).toEqual({ answer: "capability_missing" });
  });
});
