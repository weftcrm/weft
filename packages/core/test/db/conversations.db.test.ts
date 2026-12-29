// SPDX-License-Identifier: AGPL-3.0-only
// Conversations on PostgreSQL 18 and 19 (S83): channel/line/state filters,
// restricted free-text visibility and site-move revocation, minimal cross-site
// duplicate notices, idempotent outbound replies, text-free service alerts,
// and S60 historical archive import with zero outbound effects.

import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SimulatedChannelAdapter } from "@weft/plugin-conversations";
import type { reply } from "@weft/plugin-email/send";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  changeInbound,
  listInbound,
  MAIL_BYTES,
  receiveInbound,
} from "../../src/connectors/inbound.ts";
import { asViewer } from "../../src/contacts.ts";
import {
  configureMailbox,
  linkMail,
  mailboxSettings,
  mailStatus,
  opposeMail,
  revokeMailbox,
  verifyMail,
} from "../../src/conversation-mail.ts";
import { performAction } from "../../src/core-actions.ts";
import { writeOriginal } from "../../src/import/assets.ts";
import { hashImportToken } from "../../src/import/session.ts";
import {
  AFTER_SALES,
  addContactActivity,
  attachContactFile,
  BUSINESS_ROLE,
  CONVERSATIONS_ID,
  changeAfterSales,
  changeContactTask,
  changeConversationEnrollment,
  changePlugin,
  checkContactDuplicates,
  closeImportSession,
  createContact,
  createOwner,
  createPerson,
  createSite,
  DUPLICATE_CHECK_BUDGET,
  deactivatePerson,
  enrollConversationSequence,
  ensureDefaultConversationChannels,
  fileObjectPath,
  importAfterSales,
  importConversation,
  importConversationSequence,
  installOfficialPlugin,
  installPlugin,
  isConnectedLine,
  issueAssetLink,
  issueInstallCode,
  issuePluginContext,
  JOBS_ROLE,
  listConversationAlerts,
  listConversationChannels,
  listConversationEnrollments,
  listConversationSequences,
  listConversationTemplates,
  listConversationThreads,
  mergeContacts,
  openAssetDownload,
  openImportSession,
  RUNTIME_ROLE,
  reactivatePerson,
  readContactActivities,
  readContactDuplicates,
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
  setAssetImportLimit,
  setConversationChannelActive,
  setPersonRoles,
  setPersonSites,
  setPluginAnchor,
  unmergeContacts,
  withCompany,
} from "../../src/index.ts";
import { sweepMail } from "../../src/mail/sweep.ts";
import {
  createTestDatabase,
  openFullSession,
  type TestDatabase,
  type WebActor,
} from "../../src/testing.ts";
import {
  controlWebLine,
  saveWebLine,
  sendAppointmentReminder,
  webLines,
  webLineWebhook,
  webReviews,
} from "../../src/web-lines.ts";
import {
  collectWhatsAppMedia,
  listApproved,
  whatsappManage,
  whatsappMedia,
  whatsappWebhook,
} from "../../src/whatsapp.ts";
import { underErasureLock } from "./rights-lock.ts";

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
  /** The kinds of the lines that reach real people, as the page of the conversations sees them. */
  const connectedKinds = async () =>
    (await listConversationChannels(business, COMPANY, owner))
      .filter(isConnectedLine)
      .map((line) => line.kind);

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

  it("checks the access once for each unread alert, also without statistics", async () => {
    const contact = (siteId: string) =>
      createContact(business, COMPANY, owner, {
        kind: "person",
        name: "Alert Fixture",
        siteId,
        source: "website",
      });
    const near = await contact(milanoSiteId);
    const far = await contact(torinoSiteId);
    const tables = ["conversation_threads", "conversation_alerts"];
    const before = await listConversationAlerts(business, COMPANY, giulia);
    // 400 threads that Giulia may open and 5 that she may not. Of her alerts, 6 are unread and
    // one of these is on a thread that she may not open. Two have the same time.
    await admin.query("begin");
    await admin.query("set local session_replication_role = replica");
    await admin.query(
      `insert into weft.conversation_threads(company_id, channel_id, contact_id, received_by, external_thread_id)
       select $1, (select id from weft.conversation_channels where company_id=$1 and kind='simulated' limit 1),
         case when n <= 400 then $2::uuid else $3::uuid end, $4, 'alert-fixture-' || n
       from generate_series(1, 405) n`,
      [COMPANY, near, far, owner.id],
    );
    await admin.query(
      `insert into weft.conversation_alerts(company_id, recipient_id, thread_id, unread_count, read_at, created_at)
       select $1, r.id, t.id, n, case when r.id=$2 and (n <= 5 or n = 401) then null else now() end,
         '2100-01-01'::timestamptz + (n / 2) * interval '1 minute'
       from weft.conversation_threads t, unnest(array[$2, $3]::uuid[]) r(id),
         lateral (select replace(t.external_thread_id, 'alert-fixture-', '')::int as n) x
       where t.external_thread_id like 'alert-fixture-%'`,
      [COMPANY, giulia.id, owner.id],
    );
    await admin.query("commit");
    try {
      for (const table of tables) {
        await admin.query(`alter table weft.${table} set (autovacuum_enabled = false)`);
        await admin.query("select pg_clear_relation_stats('weft', $1)", [table]);
        await admin.query("delete from pg_statistic where starelid = $1::regclass", [
          `weft.${table}`,
        ]);
      }
      const expected = (
        await admin.query(
          `select a.id from weft.conversation_alerts a join weft.conversation_threads t on t.id=a.thread_id
           where a.recipient_id=$1 and a.read_at is null and t.contact_id=$2
             and t.external_thread_id like 'alert-fixture-%'
           order by a.created_at desc, a.id`,
          [giulia.id, near],
        )
      ).rows.map(({ id }) => id);
      expect(expected).toHaveLength(5);
      // Only connections that open from now on count the calls of a function.
      await admin.query(`alter database ${database.name} set track_functions = 'pl'`);
      const counting = database.pool(BUSINESS_ROLE, 1);
      const list = (setting?: string) =>
        asViewer(counting, COMPANY, giulia, async (client) => {
          if (setting) await client.query(`set local ${setting} = off`);
          // The view adds up the calls of the connection, so only the difference counts.
          const calls = async () =>
            (
              await client.query<{ calls: number }>(
                `select coalesce(sum(calls), 0)::int as calls from pg_stat_xact_user_functions
                 where schemaname='weft' and funcname='conversation_thread_visible'`,
              )
            ).rows[0]?.calls ?? 0;
          const start = await calls();
          const { rows } = await client.query("select * from weft.conversation_alerts_list()");
          return { ids: rows.map(({ id }) => id), calls: (await calls()) - start };
        });
      const unread = (
        await admin.query(
          "select from weft.conversation_alerts where recipient_id=$1 and read_at is null",
          [giulia.id],
        )
      ).rowCount;
      // A plan is a choice of the planner, so the test also takes away its best ones.
      for (const setting of [undefined, "enable_hashjoin", "enable_indexscan", "enable_nestloop"]) {
        const { ids, calls } = await list(setting);
        expect(ids, setting).toEqual([...expected, ...before.map(({ id }) => id)]);
        expect(calls, setting).toBe(unread);
      }
      expect((await listConversationAlerts(business, COMPANY, owner)).map(({ id }) => id)).toEqual(
        expect.not.arrayContaining(expected),
      );
    } finally {
      await admin.query(`alter database ${database.name} reset track_functions`);
      for (const table of tables)
        await admin.query(`alter table weft.${table} reset (autovacuum_enabled)`);
      await admin.query(
        `delete from weft.conversation_alerts a using weft.conversation_threads t
         where t.id=a.thread_id and t.external_thread_id like 'alert-fixture-%'`,
      );
      await admin.query(
        "delete from weft.conversation_threads where external_thread_id like 'alert-fixture-%'",
      );
    }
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

  it("counts one check for the same unlinked conversation, says when the budget is spent, and opens no way around it", {
    timeout: 30_000,
  }, async () => {
    const spent = async (who = giulia) =>
      (await admin.query("select from weft.duplicate_checks where person=$1", [who.id])).rowCount;
    const forget = () =>
      admin.query("delete from weft.duplicate_checks where company_id=$1", [COMPANY]);
    const read = async (id: string, who = giulia) => {
      const thread = await readConversationThread(business, COMPANY, who, id);
      if (!thread) throw new Error("Expected a thread");
      return {
        elsewhere: thread.crossSiteDuplicate,
        limited: thread.duplicateCheckLimited ?? false,
      };
    };
    const change = (id: string, values: { phone?: string; peer?: string | null }) =>
      admin.query(
        "update weft.conversation_threads set peer_phone=coalesce($2,peer_phone), wa_peer=$3 where id=$1",
        [id, values.phone ?? null, values.peer ?? null],
      );
    const phone = (n: number) => `+3901155508${String(n).padStart(2, "0")}`;
    const notice = {
      elsewhere: { exists: true, siteName: "Torino", assigneeName: "Luca Verdi" },
      limited: false,
    };
    const nothing = { elsewhere: null, limited: false };
    const waits = { elsewhere: null, limited: true };
    await createContact(business, COMPANY, luca, {
      kind: "person",
      name: "Ida Torinese",
      siteId: torinoSiteId,
      source: "website",
      phone: phone(0),
    });
    const threads: string[] = [];
    for (let n = 0; n <= DUPLICATE_CHECK_BUDGET.checks; n++) {
      await forget();
      const { threadId } = await receiveConversationMessage(business, COMPANY, giulia, {
        kind: "simulated",
        lineKey: "support",
        externalId: `budget-${n}`,
        peerPhone: phone(n),
        body: "Good morning",
        label: "operational",
      });
      threads.push(threadId);
    }
    const [first, second, ...others] = threads as [string, string, ...string[]];
    const last = others.at(-1) as string;
    await forget();

    // The same values are one check, however many times they are read, also at once.
    for (let n = 0; n < DUPLICATE_CHECK_BUDGET.checks + 5; n++)
      expect(await read(first)).toEqual(notice);
    expect(await spent()).toBe(1);
    await Promise.all([read(second), read(second), read(second)]);
    expect(await spent()).toBe(2);
    // A new message changes none of the values, so reading it costs nothing. Entering one by hand is
    // a check of its own, as in the form.
    await receiveConversationMessage(business, COMPANY, giulia, {
      kind: "simulated",
      lineKey: "support",
      externalId: "budget-1-again",
      peerPhone: phone(1),
      body: "Are you open?",
      label: "operational",
    });
    expect(await spent()).toBe(3);
    expect(
      (await readConversationThread(business, COMPANY, giulia, second))?.messages,
    ).toHaveLength(2);
    expect(await spent()).toBe(3);
    // Every change of a value is a new check: another number, the former one again, a name.
    await change(second, { phone: "+390115550999" });
    expect(await read(second)).toEqual(nothing);
    expect(await spent()).toBe(4);
    await change(second, { phone: phone(1) });
    await read(second);
    expect(await spent()).toBe(5);
    await admin.query("update weft.conversation_threads set peer_name='Zoe Prova' where id=$1", [
      second,
    ]);
    await read(second);
    await read(second);
    expect(await spent()).toBe(6);

    // A WhatsApp conversation has no such notice, so it asks nothing.
    await change(first, { peer: "u:1@lid" });
    expect(await read(first)).toEqual(nothing);
    await change(first, { phone: "+390115550998", peer: "u:1@lid" });
    await read(first);
    expect(await spent()).toBe(6);
    await change(first, { phone: phone(0) });

    // The owner reads every contact: nothing is hidden, so nothing is asked.
    await admin.query("update weft.conversation_threads set received_by=$2 where id=$1", [
      first,
      owner.id,
    ]);
    expect(await read(first, owner)).toEqual(nothing);
    expect(await spent(owner)).toBe(0);
    await admin.query("update weft.conversation_threads set received_by=$2 where id=$1", [
      first,
      giulia.id,
    ]);

    // Trying one number after another stops at the same limit as before.
    await forget();
    for (const id of threads.slice(0, -1)) expect((await read(id)).limited).toBe(false);
    expect(await spent()).toBe(DUPLICATE_CHECK_BUDGET.checks);
    expect(await read(last)).toEqual(waits);
    // Also when the number exists, and by changing a conversation that was paid for.
    await change(last, { phone: "+390115550199" });
    expect(await read(last)).toEqual(waits);
    await change(second, { phone: "+390115550199" });
    expect(await read(second)).toEqual(waits);
    // What was answered stays readable. It buys nothing in the form.
    expect(await read(first)).toEqual(notice);
    expect(await checkContactDuplicates(business, COMPANY, giulia, { phone: phone(0) })).toEqual({
      state: "limited",
    });
    expect(await spent()).toBe(DUPLICATE_CHECK_BUDGET.checks);

    // The answer belongs to who paid for it: a colleague pays for the same values.
    const give = (who: WebActor) =>
      admin.query("update weft.conversation_threads set received_by=$2 where id=$1", [
        first,
        who.id,
      ]);
    await give(luca);
    await read(first, luca);
    expect(await spent(luca)).toBe(1);
    await give(giulia);
    // Out of the window it is a new check.
    await forget();
    await read(first);
    await admin.query("update weft.duplicate_checks set checked_at=now()-interval '11 minutes'");
    expect(await read(first)).toEqual(notice);
    expect(await spent()).toBe(1);
    // Clearing the values of the conversation, as an erasure does, gives no check back.
    await admin.query("update weft.conversation_threads set peer_phone=null where id=$1", [first]);
    expect(await read(first)).toEqual(nothing);
    expect(await spent()).toBe(1);
    await forget();
  });

  it("keeps one budget for conversations, form and page at once, and an erasure gives none of it back", {
    timeout: 60_000,
  }, async () => {
    const { personRights } = await import("../../src/index.ts");
    const { runOnce } = await import("../../src/jobs.ts");
    const checks = async () =>
      (
        await admin.query<{ rows: number; conversations: number; pages: number }>(
          `select count(*)::int rows, count(conversation_revision)::int conversations,
             count(contact_id)::int pages from weft.duplicate_checks where company_id=$1`,
          [COMPANY],
        )
      ).rows[0];
    const forget = () =>
      admin.query("delete from weft.duplicate_checks where company_id=$1", [COMPANY]);
    /** Checks of the form that giulia made before, some minutes ago. */
    const spend = (n: number, minutes = 0) =>
      admin.query(
        `insert into weft.duplicate_checks(company_id,person,checked_at)
         select $1,$2,now()-make_interval(mins=>$4) from generate_series(1,$3)`,
        [COMPANY, giulia.id, n, minutes],
      );
    const receive = async (externalId: string, peerPhone: string) =>
      (
        await receiveConversationMessage(business, COMPANY, giulia, {
          kind: "simulated",
          lineKey: "support",
          externalId,
          peerPhone,
          body: "Good morning",
          label: "operational",
        })
      ).threadId;
    const phone = "+390115550701";
    const same = await receive("erasure-same", phone);
    const other = await receive("erasure-other", "+390115550702");
    const person = (name: string, value: string) =>
      createContact(business, COMPANY, giulia, {
        kind: "person",
        name,
        siteId: milanoSiteId,
        source: "website",
        phone: value,
      });
    const subject = await person("Erminia Prova", phone);
    const kept = await person("Fulvia Prova", "+390115550703");
    await admin.query("update weft.contacts set assignee=$2 where id=$1", [subject, owner.id]);
    const thread = (id: string) => readConversationThread(business, COMPANY, giulia, id);
    const page = (id: string) => readContactDuplicates(business, COMPANY, giulia, id);
    const form = () =>
      checkContactDuplicates(business, COMPANY, giulia, { phone: "+390115550704" });

    // One place left, and a conversation, the form and a page ask at the same moment.
    await forget();
    await spend(DUPLICATE_CHECK_BUDGET.checks - 1);
    const [a, b, c] = await Promise.all([thread(other), form(), page(kept)]);
    expect(
      [a?.duplicateCheckLimited === true, b.state === "limited", c?.limited === true].filter(
        Boolean,
      ),
    ).toHaveLength(2);
    expect((await checks())?.rows).toBe(DUPLICATE_CHECK_BUDGET.checks);

    // What a check keeps: ids and a count of changes. The same values in another conversation
    // or contact leave nothing in common, so no value can be recognised in it.
    const records = () =>
      admin.query<{ contact_id: string | null; conversation_revision: string | null }>(
        `select contact_id, conversation_revision from weft.duplicate_checks
          where company_id=$1 and coalesce(contact_id::text,conversation_revision) is not null
          order by checked_at`,
        [COMPANY],
      );
    await forget();
    await spend(DUPLICATE_CHECK_BUDGET.checks - 4);
    await thread(same);
    await thread(other);
    await page(subject);
    await page(kept);
    expect((await records()).rows).toEqual([
      { contact_id: null, conversation_revision: `${same}:0` },
      { contact_id: null, conversation_revision: `${other}:0` },
      { contact_id: subject, conversation_revision: null },
      { contact_id: kept, conversation_revision: null },
    ]);
    // The page paid for the ids of the rows it compared, which are random.
    const paid = await admin.query<{ ids: boolean; values: boolean }>(
      `select d.keys_digest = weft.duplicate_keys_digest(d.id, k.ids) ids,
          d.keys_digest = weft.duplicate_keys_digest(d.id, k.keys) values
         from weft.duplicate_checks d
         cross join lateral (
           select to_jsonb(array_agg(id order by id))::text ids,
             to_jsonb(array[array_agg(kind order by kind,key),array_agg(key order by kind,key)])::text keys
           from weft.duplicate_keys where contact_id=d.contact_id
         ) k where d.contact_id=$1`,
      [kept],
    );
    expect(paid.rows).toEqual([{ ids: true, values: false }]);

    // An erasure while a read of the conversation is still open: the read commits after it, and
    // what both left names no value. No check comes back. (An open read of the page holds the
    // contact, so the erasure waits for it.)
    await forget();
    await spend(DUPLICATE_CHECK_BUDGET.checks - 2);
    await page(subject);
    let finish = () => {};
    const erased = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let waiting = 0;
    const slow = new Proxy(business, {
      get(pool, name) {
        if (name !== "connect") return Reflect.get(pool, name, pool);
        return async () =>
          new Proxy(await pool.connect(), {
            get(client, key) {
              const value = Reflect.get(client, key, client);
              if (typeof value !== "function") return value;
              return async (...args: unknown[]) => {
                if (key === "query" && String(args[0]).toLowerCase() === "commit") {
                  waiting++;
                  await erased;
                }
                return value.apply(client, args);
              };
            },
          });
      },
    });
    const open = readConversationThread(slow, COMPANY, giulia, same);
    try {
      await expect.poll(() => waiting).toBe(1);
      expect(await personRights(business, COMPANY, owner, subject, "erase")).toEqual({
        review: false,
      });
    } finally {
      finish();
    }
    expect((await open)?.duplicateCheckLimited).toBeUndefined();
    const after = await records();
    expect(after.rows).toHaveLength(2);
    expect(after.rows).toContainEqual({ contact_id: null, conversation_revision: `${same}:0` });
    expect(after.rows).toContainEqual({ contact_id: subject, conversation_revision: null });
    expect(
      (await admin.query("select from weft.duplicate_keys where contact_id=$1", [subject]))
        .rowCount,
    ).toBe(0);
    expect((await checks())?.rows).toBe(DUPLICATE_CHECK_BUDGET.checks);
    expect(await form()).toEqual({ state: "limited" });
    expect((await thread(other))?.duplicateCheckLimited).toBe(true);

    // Any number of rows out of the window: none counts, and the worker removes them all.
    await forget();
    await spend(500, 11);
    expect((await thread(same))?.duplicateCheckLimited).toBeUndefined();
    await admin.query("update weft.duplicate_checks set checked_at=now()-interval '11 minutes'");
    await spend(500, 11);
    const jobs = database.pool(JOBS_ROLE);
    for (let left = (await checks())?.rows ?? 0; left > 0; left -= 100)
      await runOnce(jobs, COMPANY);
    expect((await checks())?.rows).toBe(0);

    // A row out of the window that another call holds is no check, and nobody waits for it.
    await thread(same);
    await admin.query("update weft.duplicate_checks set checked_at=now()-interval '11 minutes'");
    await spend(DUPLICATE_CHECK_BUDGET.checks - 1);
    const holder = await database.connect("admin");
    await holder.query("begin");
    await holder.query(
      "select from weft.duplicate_checks where checked_at<now()-interval '10 minutes' for update",
    );
    expect((await thread(same))?.duplicateCheckLimited).toBeUndefined();
    expect(await form()).toEqual({ state: "limited" });
    await holder.query("rollback");
    await forget();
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

    // Old messages bring an active line with a plain name: nobody connected it.
    const lines = await listConversationChannels(business, COMPANY, owner);
    expect(lines).toContainEqual(
      expect.objectContaining({ kind: "whatsapp_web", lineKey: "sales", active: true }),
    );
    expect(lines.filter(isConnectedLine)).toEqual([]);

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
  it("skips a pre-0099 whitespace-only receipt but rejects new blank messages", async () => {
    const session = await openImportSession(business, COMPANY, owner, {
      source: "legacy_blank",
      adapterKind: "conversations",
      batchKey: "legacy",
    });
    const row = {
      channelKind: "email" as const,
      lineKey: "default",
      direction: "inbound" as const,
      body: "   ",
      sentAt: "2024-01-01T10:00:00Z",
    };
    const apply = () =>
      importConversation(business, COMPANY, owner, session, {
        ...row,
        sourceTable: "mail",
        sourceKey: "blank",
      });
    await expect(apply()).rejects.toThrow(/text or attachments/);
    // Seed the exact version-one receipt that the old importer would have stored.
    const targetId = randomUUID();
    await admin.query(
      `insert into weft.import_records(company_id,session_id,source,source_table,source_key,
      transform_version,fingerprint,target_kind,target_id,outcome,batch_key,original_created_at)
      values ($1,$2,'legacy_blank','mail','blank',1,sha256(convert_to($3::jsonb::text,'UTF8')),
      'conversation_message',$4,'applied','legacy',$5)`,
      [
        COMPANY,
        session.sessionId,
        JSON.stringify({ ...row, threadState: "archived", origin: "email", label: "uncertain" }),
        targetId,
        row.sentAt,
      ],
    );
    expect(await apply()).toMatchObject({ outcome: "skipped", targetId });
    await closeImportSession(business, COMPANY, owner, session, "completed");
  });

  it("publishes historical attachments atomically and checks the thread on outstanding links", async () => {
    const create = (name: string) =>
      createContact(business, COMPANY, giulia, {
        kind: "person",
        name,
        siteId: milanoSiteId,
        source: "website",
      });
    const contactId = await create("Archive contact");
    const fileSubject = await create("Original subject");
    const source = { source: "archive_mail", adapterKind: "conversations", batchKey: "batch" };
    let session = await openImportSession(business, COMPANY, owner, source);
    const bytes = Buffer.from("%PDF-1.4 archive");
    const file = {
      sourceTable: "originals",
      sourceKey: "first",
      displayName: "first.pdf",
      authorId: giulia.id,
      createdAt: "2024-01-01T10:00:00Z",
      subjects: [fileSubject],
      purpose: "operational" as const,
      bytes,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
    const second = { ...file, sourceKey: "second", displayName: "second.pdf" };
    const row = {
      sourceTable: "mail",
      sourceKey: "one",
      channelKind: "email" as const,
      lineKey: "default",
      direction: "inbound" as const,
      contactId,
      body: "",
      sentAt: file.createdAt,
    };
    const apply = (attachments: (typeof file)[]) =>
      importConversation(business, COMPANY, owner, session, { ...row, attachments });
    // A caller cannot commit just the first file, even outside the kit.
    await expect(
      asViewer(business, COMPANY, owner, (client) =>
        writeOriginal(client, session, file, "conversations"),
      ),
    ).rejects.toThrow("unlinked conversation attachment");
    await expect(apply([])).rejects.toThrow(/text or attachments/);
    await expect(apply([{ ...file, sha256: "0".repeat(64) }])).rejects.toThrow("file_malformed");
    await expect(apply([{ ...file, bytes: Buffer.alloc(0) }])).rejects.toThrow("file_empty");
    await setAssetImportLimit(business, COMPANY, owner, bytes.length);
    const large = Buffer.concat([bytes, bytes]);
    await expect(
      apply([
        file,
        { ...second, bytes: large, sha256: createHash("sha256").update(large).digest("hex") },
      ]),
    ).rejects.toThrow("file_too_big");
    await expect(apply([file, { ...second, sha256: "0".repeat(64) }])).rejects.toThrow(
      "file_malformed",
    );
    expect(await apply([file, file])).toEqual({ outcome: "conflict" });
    const records = async () =>
      (
        await admin.query(
          "select * from weft.import_records where company_id=$1 and source=$2 order by source_key",
          [COMPANY, source.source],
        )
      ).rows;
    expect(await records()).toEqual([]);
    const result = await apply([file, second]);
    if (result.outcome !== "applied") throw new Error("Missing archive");
    const before = await records();
    expect(before).toHaveLength(3);
    expect(JSON.stringify(before)).not.toContain(".pdf");
    await closeImportSession(business, COMPANY, owner, session, "aborted");
    session = await openImportSession(business, COMPANY, owner, { ...source, batchKey: "resume" });
    expect(await apply([file, second])).toMatchObject({
      outcome: "skipped",
      targetId: result.targetId,
    });
    expect(await apply([{ ...file, sourceKey: "new-file" }])).toEqual({ outcome: "conflict" });
    expect(await apply([second, file])).toEqual({ outcome: "conflict" });
    expect(await records()).toEqual(before);
    await closeImportSession(business, COMPANY, owner, session, "completed");
    await setAssetImportLimit(business, COMPANY, owner, 67108864);
    const read = () => readConversationThread(business, COMPANY, giulia, result.threadId);
    const message = (await read())?.messages[0];
    expect(message?.body).toBe("");
    expect(message?.attachments.map((a) => a.displayName)).toEqual(["first.pdf", "second.pdf"]);
    const id = message?.attachments[0]?.id;
    if (!id) throw new Error("Missing attachment");
    const token = (await issueAssetLink(business, COMPANY, giulia, id))?.split("#")[1];
    if (!token) throw new Error("Missing link");
    const open = () => openAssetDownload(business, COMPANY, giulia, id, token);
    expect(await open()).toBeDefined();
    await setPersonSites(business, COMPANY, owner, giulia.id, [torinoSiteId]);
    expect(await read()).toBeNull();
    expect(await open()).toBeUndefined();
    await setPersonSites(business, COMPANY, owner, giulia.id, [milanoSiteId]);
    expect(await open()).toBeDefined();
    const survivor = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "New assignee",
      siteId: milanoSiteId,
      source: "website",
    });
    await mergeContacts(business, COMPANY, owner, survivor, contactId);
    expect((await read())?.messages).toEqual([]);
    expect(await open()).toBeUndefined();
    expect(await issueAssetLink(business, COMPANY, giulia, id)).toBeUndefined();
  });

  it("exports and erases historical attachments only for a sole subject", async () => {
    const { personRights } = await import("../../src/index.ts");
    const create = (name: string) =>
      createContact(business, COMPANY, owner, { kind: "person", siteId: milanoSiteId, name });
    const sole = await create("Single");
    const shared = await create("Thread");
    const other = await create("Other");
    const session = await openImportSession(business, COMPANY, owner, {
      source: "mail_rights",
      adapterKind: "conversations",
      batchKey: "batch",
    });
    const bytes = Buffer.from("%PDF-1.4 archive");
    for (const [contactId, subject] of [
      [sole, sole],
      [shared, other],
    ] as const) {
      const row = await importConversation(business, COMPANY, owner, session, {
        sourceTable: "mail",
        sourceKey: contactId,
        channelKind: "email",
        lineKey: "default",
        direction: "inbound",
        contactId,
        body: "",
        sentAt: "2024-01-01T10:00:00Z",
        attachments: [
          {
            sourceTable: "files",
            sourceKey: subject,
            displayName: "original.pdf",
            authorId: owner.id,
            createdAt: "2024-01-01T10:00:00Z",
            subjects: [subject],
            purpose: "operational",
            bytes,
            sha256: createHash("sha256").update(bytes).digest("hex"),
          },
        ],
      });
      expect(row.outcome).toBe("applied");
    }
    await closeImportSession(business, COMPANY, owner, session, "completed");
    const request = (id: string, op: "export" | "erase") =>
      personRights(business, COMPANY, owner, id, op);
    expect(await request(sole, "export")).toMatchObject({
      review: false,
      data: { originals: [{ bytes: bytes.toString("base64") }] },
    });
    expect(await request(sole, "erase")).toEqual({ review: false });
    expect(
      (
        await admin.query(
          `select from weft.conversation_attachments a join weft.conversation_messages m on m.id=a.message_id join weft.conversation_threads t on t.id=m.thread_id where t.contact_id=$1`,
          [sole],
        )
      ).rowCount,
    ).toBe(0);
    for (const subject of [shared, other]) {
      expect(await request(subject, "export")).toMatchObject({
        review: true,
        data: { originals: [] },
      });
      expect(await request(subject, "erase")).toEqual({ review: true });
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
      triggerKind: "manual",
      channelKind: "whatsapp_web",
      lineKey: "unconfigured",
      steps: [
        { delayMinutes: 0, body: "Appointment reminder for tomorrow.", sendHourUtc: "16:00Z" },
      ],
    });
    const missingEnrId = await enrollConversationSequence(business, COMPANY, giulia, {
      intentId: randomUUID(),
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
      intentId: randomUUID(),
      sequenceId: seq.id,
      contactId,
      startAt: "2026-12-21T10:00:00.000Z",
    });
    const inactiveRun = await runConversationSequences(jobs, COMPANY, "2026-12-21T10:01:00.000Z");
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
      intentId: randomUUID(),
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
    await receiveConversationMessage(business, COMPANY, giulia, {
      kind: "email",
      lineKey: "default",
      contactId,
      body: "Still waiting",
    });
    const sweep2 = await runConversationSequences(
      jobs,
      COMPANY,
      new Date(Date.now() + 25 * 60_000).toISOString(),
    );
    expect(sweep2.unansweredAlerted).toBe(0);

    await sendConversationReply(business, COMPANY, giulia, {
      threadId,
      clientKey: randomUUID(),
      body: "Answer",
    });
    await receiveConversationMessage(business, COMPANY, giulia, {
      kind: "email",
      lineKey: "default",
      contactId,
      body: "New question",
    });
    expect(
      (
        await runConversationSequences(
          jobs,
          COMPANY,
          new Date(Date.now() + 30 * 60000).toISOString(),
        )
      ).unansweredAlerted,
    ).toBe(1);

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

    {
      const pausedRow = {
        sourceTable: "sequence_enrollments",
        sourceKey: "enr-legacy-1",
        sequenceSlug: "legacy_followup",
        sequenceName: "Legacy follow-up",
        triggerKind: "manual" as const,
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

      await expect(
        asViewer(business, COMPANY, owner, (c) =>
          c.query("select weft.import_conversation_sequence($1,$2,$3,$4,$5,$6)", [
            session.sessionId,
            hashImportToken(session.token),
            session.batchKey,
            pausedRow.sourceTable,
            "malformed",
            JSON.stringify({
              ...pausedRow,
              steps: [{ stepOrder: 1, body: "Bad", delayMinutes: -1 }],
              currentStep: 1,
            }),
          ]),
        ),
      ).rejects.toThrow("invalid sequence step");
      const collision = await importConversationSequence(business, COMPANY, owner, session, {
        ...pausedRow,
        sourceKey: "different",
        sequenceName: "Other",
      });
      expect.soft(collision.outcome).toBe("conflict");
      await importConversationSequence(business, COMPANY, owner, session, {
        ...pausedRow,
        sourceKey: "open",
        state: "active",
        nextDueAt: "2026-12-10T10:00:00.000Z",
      });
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
      expect(blockedRun.uncertainBlocked).toBe(0);
      if (first.outcome !== "applied") throw new Error("Expected import");
      expect(
        (
          await changeConversationEnrollment(business, COMPANY, giulia, {
            enrollmentId: first.targetId,
            op: "resume",
          })
        ).changed,
      ).toBe(false);
      await closeImportSession(business, COMPANY, owner, session, "completed");
      if (uncertainRes.outcome !== "applied") throw new Error("Expected import");
      expect(
        (
          await changeConversationEnrollment(business, COMPANY, giulia, {
            enrollmentId: uncertainRes.targetId,
            op: "resume",
          })
        ).reason,
      ).toBe("uncertain_step");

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
    }
  });

  const setup = async (slug: string, lineKey = "sales") => {
    const contactId = await createContact(business, COMPANY, giulia, {
      name: slug,
      siteId: milanoSiteId,
      source: "walk_in",
      kind: "person",
    });
    const definition = {
      slug,
      name: slug,
      channelKind: "simulated" as const,
      lineKey,
      steps: [
        { delayMinutes: 0, body: "Private A" },
        { delayMinutes: 0, body: "Private B" },
      ],
    };
    const { id: sequenceId } = await saveConversationSequence(business, COMPANY, owner, definition);
    const input = { sequenceId, contactId, intentId: randomUUID() };
    const enroll = () => enrollConversationSequence(business, COMPANY, giulia, input);
    const run = () => runConversationSequences(database.pool(JOBS_ROLE), COMPANY);
    const list = () => listConversationEnrollments(business, COMPANY, giulia, { contactId });
    return { definition, input, enroll, run, list };
  };

  it("limits definition metadata and tenant controls to authorized viewers", async () => {
    const { definition, input } = await setup("metadata");
    expect.soft(await listConversationSequences(business, COMPANY, reader)).toEqual([]);
    expect
      .soft(JSON.stringify(await listConversationSequences(business, COMPANY, luca)))
      .not.toContain("Private A");
    await expect
      .soft(saveConversationSequence(business, COMPANY, giulia, definition))
      .rejects.toThrow();
    await expect.soft(runConversationSequencesNow(business, COMPANY, giulia)).rejects.toThrow();
    const { threadId } = await receiveConversationMessage(business, COMPANY, giulia, {
      kind: "simulated",
      lineKey: "support",
      contactId: input.contactId,
      body: "Hello",
    });
    await expect
      .soft(enrollConversationSequence(business, COMPANY, giulia, { ...input, threadId }))
      .rejects.toThrow();
  });

  it("keeps a disabled line off through replay, new intake and default setup", async () => {
    const line = { kind: "simulated" as const, lineKey: "support" };
    const receive = (externalId: string) =>
      receiveConversationMessage(business, COMPANY, owner, {
        ...line,
        externalId,
        peerName: "Example",
        body: "Incoming",
      });
    await receive("line-one");
    await setConversationChannelActive(business, COMPANY, owner, { ...line, active: false });
    expect((await receive("line-one")).deduplicated).toBe(true);
    await receive("line-two");
    const channels = await ensureDefaultConversationChannels(business, COMPANY, owner);
    await setConversationChannelActive(business, COMPANY, owner, { ...line, active: true });
    expect(channels.find((c) => c.kind === line.kind && c.lineKey === line.lineKey)?.active).toBe(
      false,
    );
  });

  it("deduplicates concurrent and reconnected retries of one form intent and enforces R1 per contact", async () => {
    const { enroll, input } = await setup("intent");
    const [a, b] = await Promise.all([enroll(), enroll()]);
    expect.soft(b).toBe(a);
    expect.soft(await enroll()).toBe(a);
    // R1: a different intent for the same contact and sequence is rejected while active.
    await expect(
      enrollConversationSequence(business, COMPANY, giulia, {
        ...input,
        intentId: randomUUID(),
      }),
    ).rejects.toThrow(/already enrolled/i);
    // Another contact can still enroll in the same sequence.
    const otherContact = await createContact(business, COMPANY, giulia, {
      name: "Second Intent Contact",
      siteId: milanoSiteId,
      source: "walk_in",
      kind: "person",
    });
    expect(
      await enrollConversationSequence(business, COMPANY, giulia, {
        ...input,
        contactId: otherContact,
        intentId: randomUUID(),
      }),
    ).not.toBe(a);
  });

  it("pins steps across edits and suspends dispatch while disabled", async () => {
    const { definition, enroll, run, list } = await setup("snapshot");
    await enroll();
    await run();
    const edited = { ...definition, steps: [{ delayMinutes: 0, body: "Replacement" }] };
    await saveConversationSequence(business, COMPANY, owner, { ...edited, active: false });
    await run();
    expect.soft((await list())[0]?.state).toBe("active");
    await saveConversationSequence(business, COMPANY, owner, edited);
    await run();
    const thread = await readConversationThread(
      business,
      COMPANY,
      giulia,
      (await list())[0]!.threadId!,
    );
    expect(thread?.messages.map((m) => m.body)).toEqual(["Private A", "Private B"]);
  });

  it("stops a threadless sequence when its assigned owner loses the site", async () => {
    const { input, run, definition } = await setup("owner_site");
    const contactId = await createContact(business, COMPANY, owner, {
      kind: "person",
      name: "Assigned owner",
      siteId: milanoSiteId,
    });
    const { threadId } = await receiveConversationMessage(business, COMPANY, owner, {
      kind: "simulated",
      lineKey: "sales",
      contactId,
      body: "Incoming",
    });
    const enroll = () =>
      enrollConversationSequence(business, COMPANY, owner, {
        ...input,
        contactId,
        intentId: randomUUID(),
      });
    const id = await enroll();
    await admin.query(
      `with attachment as (
      insert into weft.files(company_id,contact_id,sha256,byte_size,media_type,display_name,added_by,published_at)
      values($1,$2,decode(repeat('ab',32),'hex'),20,'application/pdf','sample.pdf',$3,now()) returning id)
      update weft.conversation_messages set attachment_file_id=(select id from attachment) where thread_id=$4`,
      [COMPANY, contactId, owner.id, threadId],
    );
    const exported = await asViewer(
      business,
      COMPANY,
      owner,
      async (c) =>
        (await c.query("select weft.person_request($1,'export') as result", [contactId])).rows[0]
          .result,
    );
    expect(exported).toMatchObject({
      sequences: [{ name: definition.name }],
      messages: [{ body: "Incoming" }],
      files: [{ name: "sample.pdf" }],
    });
    const automatic = {
      ...definition,
      slug: "owner_site_auto",
      triggerKind: "before_appointment" as const,
      steps: [{ delayMinutes: -60, body: "Reminder" }],
    };
    await saveConversationSequence(business, COMPANY, owner, automatic);
    try {
      await setPersonSites(business, COMPANY, owner, owner.id, [torinoSiteId]);
      await run();
      await expect(enroll()).rejects.toThrow();
      await addContactActivity(business, COMPANY, owner, contactId, {
        kind: "meeting",
        title: "Ordinary meeting",
        localTime: "2054-03-30T10:00",
        assignee: null,
      });
      expect(
        (
          await admin.query(
            "select id, state, thread_id from weft.conversation_sequence_enrollments where contact_id=$1",
            [contactId],
          )
        ).rows,
      ).toEqual([{ id, state: "stopped_access", thread_id: null }]);
      expect(
        (await admin.query("select assignee from weft.contacts where id=$1", [contactId])).rows[0]
          .assignee,
      ).toBe(owner.id);
    } finally {
      await setPersonSites(business, COMPANY, owner, owner.id, [milanoSiteId, torinoSiteId]);
      await saveConversationSequence(business, COMPANY, owner, { ...automatic, active: false });
    }
    const thread = await readConversationThread(business, COMPANY, owner, threadId);
    expect(thread?.messages.map((m) => m.body)).toEqual(["Incoming"]);
  });

  it("waits behind the team barrier and rechecks access across both lines", async () => {
    const { input, enroll, run, list } = await setup("barrier");
    await enroll();
    const second = await setup("barrier_other", "support");
    await enrollConversationSequence(business, COMPANY, giulia, {
      ...second.input,
      contactId: input.contactId,
    });
    await admin.query("begin");
    const started = Date.now();
    try {
      await admin.query("select weft.lock_team($1)", [COMPANY]);
      const pending = run();
      while (
        Date.now() - started < 1200 &&
        !(
          await admin.query(
            "select from pg_locks where locktype='advisory' and not granted and pg_backend_pid()=any(pg_blocking_pids(pid))",
          )
        ).rowCount
      )
        await new Promise((resolve) => setTimeout(resolve, 10));
      await admin.query("update weft.contacts set site_id=$1 where id=$2", [
        torinoSiteId,
        input.contactId,
      ]);
      await admin.query("commit");
      await pending;
      const states = await listConversationEnrollments(business, COMPANY, owner, {
        contactId: input.contactId,
      });
      expect(states.map((e) => e.state)).toEqual(["stopped_access", "stopped_access"]);
      expect(await list()).toHaveLength(0);
    } catch (error) {
      await admin.query("rollback");
      throw error;
    }
  });

  it("commits an adapter receipt and one body-free fact per simulated step", async () => {
    const { enroll, run } = await setup("receipt");
    const id = await enroll();
    await run();
    const { rows } = await admin.query(
      "select m.external_id,f.outcome from weft.conversation_messages m join weft.audit_facts f on f.id=m.id and f.action_id='core.conversations.message.sent' where m.client_key=$1",
      [`seq:${id}:step:1`],
    );
    expect(rows).toEqual([{ external_id: expect.stringMatching(/^sim:/), outcome: "succeeded" }]);
  });

  it("rejects activity binding and temporal sequences for manual enrollment while accepting temporal definitions", async () => {
    const { definition, input } = await setup("manual_only");
    const temporal = await saveConversationSequence(business, COMPANY, owner, {
      ...definition,
      slug: "temporal_manual_guard",
      triggerKind: "before_appointment",
      steps: [{ delayMinutes: -60, body: "Before appointment reminder." }],
      active: false,
    });
    expect(temporal.sequence.triggerKind).toBe("before_appointment");
    await expect
      .soft(
        enrollConversationSequence(business, COMPANY, giulia, {
          ...input,
          sequenceId: temporal.id,
        }),
      )
      .rejects.toThrow(/manual/i);
    await expect(
      enrollConversationSequence(business, COMPANY, giulia, { ...input, activityId: randomUUID() }),
    ).rejects.toThrow(/manual/i);
  });

  it("rechecks the effective recipient after merge and undo", async () => {
    const { input, enroll, run, list } = await setup("undo_guard");
    const survivor = await createContact(business, COMPANY, giulia, {
      kind: "person",
      name: "Survivor",
      siteId: milanoSiteId,
      source: "website",
    });
    const other = await receiveConversationMessage(business, COMPANY, giulia, {
      kind: "simulated",
      lineKey: "sales",
      contactId: survivor,
      body: "Initial",
    });
    await expect(
      enrollConversationSequence(business, COMPANY, giulia, { ...input, threadId: other.threadId }),
    ).rejects.toThrow();
    await expect(enrollConversationSequence(business, COMPANY, owner, input)).rejects.toThrow();
    await enroll();
    await mergeContacts(business, COMPANY, owner, survivor, input.contactId);
    await run();
    expect((await list())[0]?.threadId).toBe(other.threadId);
    await unmergeContacts(business, COMPANY, owner, survivor, input.contactId);
    await run();
    expect((await list())[0]).toMatchObject({ state: "stopped_access", threadId: null });
  });

  it.each(["inbound", "delivery"])(
    "serializes both lines with %s first at the team lock",
    async (first) => {
      const { input, enroll, run, list } = await setup("first_" + first);
      await enroll();
      const second = await setup("second_" + first, "support");
      await enrollConversationSequence(business, COMPANY, giulia, {
        ...second.input,
        contactId: input.contactId,
      });
      const inbound = () =>
        receiveConversationMessage(business, COMPANY, giulia, {
          kind: "simulated",
          lineKey: "support",
          contactId: input.contactId,
          body: "Reply",
        });
      const waitFor = async (count: number) => {
        for (let i = 0; i < 100; i++) {
          const result = await admin.query(
            "select from pg_locks l join pg_locks b using(locktype,database,classid,objid,objsubid) where l.locktype='advisory' and b.pid=pg_backend_pid() and not l.granted",
          );
          if (result.rowCount === count) return;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw new Error("Missing team lock waiter");
      };
      await admin.query("begin");
      try {
        await admin.query("select weft.lock_team($1)", [COMPANY]);
        const a = first === "inbound" ? inbound() : run();
        await waitFor(1);
        const b = first === "inbound" ? run() : inbound();
        await waitFor(2);
        await admin.query("commit");
        await Promise.all([a, b]);
        expect((await list()).map((e) => e.state)).toEqual(["stopped_reply", "stopped_reply"]);
        const result = await admin.query(
          "select from weft.conversation_messages m join weft.conversation_threads t on t.id=m.thread_id where t.contact_id=$1 and m.direction='outbound'",
          [input.contactId],
        );
        expect(result.rowCount).toBe(first === "inbound" ? 0 : 2);
      } finally {
        await admin.query("rollback");
      }
    },
  );

  it("rolls back interrupted simulation before advancing and retries with the same step key", async () => {
    const { enroll, run, list } = await setup("interrupted");
    const id = await enroll();
    const spy = vi.spyOn(SimulatedChannelAdapter.prototype, "send");
    try {
      const key = `seq:${id}:step:1`;
      spy.mockImplementationOnce(async () => {
        throw new Error("Simulator interrupted");
      });
      await expect(run()).rejects.toThrow("Simulator interrupted");
      expect((await list())[0]).toMatchObject({ currentStep: 1, threadId: null });
      await run();
      expect(spy.mock.calls.filter(([request]) => request.clientKey === key)).toHaveLength(2);
      expect((await list())[0]?.currentStep).toBe(2);
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps historical activity references and aborted sessions inert", async () => {
    const { input, run, list } = await setup("inert");
    for (const state of ["completed", "aborted"] as const) {
      const session = await openImportSession(business, COMPANY, owner, {
        source: "history",
        adapterKind: "conversation_sequences",
        adapterVersion: 1,
        batchKey: "archive-" + state,
      });
      const activityId = randomUUID();
      const receipt = await importConversationSequence(business, COMPANY, owner, session, {
        sourceTable: "sequence_enrollments",
        sourceKey: state,
        sequenceSlug: "archive_" + state,
        sequenceName: "Sensitive history",
        channelKind: "simulated",
        lineKey: "sales",
        steps: [{ delayMinutes: 0, body: "Restricted archive" }],
        contactId: input.contactId,
        authorId: giulia.id,
        state: "active",
        nextDueAt: "2026-01-01T10:00:00Z",
        ...(state === "completed" ? { activityId, triggerKind: "after_activity" as const } : {}),
      });
      await closeImportSession(business, COMPANY, owner, session, state);
      if (receipt.outcome !== "applied") throw new Error("Expected import");
      expect(
        (
          await changeConversationEnrollment(business, COMPANY, giulia, {
            enrollmentId: receipt.targetId,
            op: "resume",
          })
        ).changed,
      ).toBe(false);
      if (state === "completed")
        expect(
          (
            await admin.query(
              "select historical_activity_id from weft.conversation_sequence_enrollments where id=$1",
              [receipt.targetId],
            )
          ).rows[0].historical_activity_id,
        ).toBe(activityId);
    }
    await run();
    expect((await list()).map((e) => e.state)).toEqual(["paused", "paused"]);
    expect(JSON.stringify(await listConversationSequences(business, COMPANY, owner))).not.toContain(
      "Sensitive history",
    );
    expect(
      JSON.stringify(
        await listConversationEnrollments(business, COMPANY, owner, { contactId: input.contactId }),
      ),
    ).not.toContain("Sensitive history");
  });

  it("masks names without a name grant and never widens an unknown contact filter", async () => {
    const { input, enroll } = await setup("field_mask");
    await enroll();
    const grants = await admin.query(
      "select id,fields from weft.role_grants where role_id in(select id from weft.roles where ready_key='site_manager') and resource='contact' and operation='read'",
    );
    try {
      await admin.query(
        "update weft.role_grants set fields=array_remove(fields,'name') where id=any($1)",
        [grants.rows.map((g) => g.id)],
      );
      const rows = await listConversationEnrollments(business, COMPANY, giulia, {
        contactId: input.contactId,
      });
      expect(rows[0]?.contactName).toBe("");
      expect(
        await listConversationEnrollments(business, COMPANY, giulia, { contactId: randomUUID() }),
      ).toEqual([]);
    } finally {
      for (const row of grants.rows)
        await admin.query("update weft.role_grants set fields=$1 where id=$2", [
          row.fields,
          row.id,
        ]);
    }
  });

  it("retains a pending wait until the assignee has access again", async () => {
    const { input } = await setup("pending_alert");
    const { threadId } = await receiveConversationMessage(business, COMPANY, giulia, {
      kind: "simulated",
      lineKey: "support",
      contactId: input.contactId,
      body: "Waiting",
    });
    const marker = async () =>
      (
        await admin.query(
          "select unanswered_alerted_at from weft.conversation_threads where id=$1",
          [threadId],
        )
      ).rows[0].unanswered_alerted_at;
    const run = () =>
      runConversationSequences(
        database.pool(JOBS_ROLE),
        COMPANY,
        new Date(Date.now() + 3600000).toISOString(),
      );
    await admin.query("update weft.contacts set site_id=$1 where id=$2", [
      torinoSiteId,
      input.contactId,
    ]);
    await run();
    expect(await marker()).toBeNull();
    await admin.query("update weft.contacts set assignee=$1 where id=$2", [
      luca.id,
      input.contactId,
    ]);
    await run();
    expect(await marker()).not.toBeNull();
    expect(
      (await listConversationAlerts(business, COMPANY, luca)).some((a) => a.threadId === threadId),
    ).toBe(true);
  });

  it("refuses an active inbound line with no registered adapter", async () => {
    const { input, enroll, run, list } = await setup("no_adapter", "custom");
    await receiveConversationMessage(business, COMPANY, giulia, {
      kind: "simulated",
      lineKey: "custom",
      contactId: input.contactId,
      body: "Inbound only",
    });
    await enroll();
    await run();
    expect((await list())[0]).toMatchObject({ lastError: "channel_missing", currentStep: 1 });
  });

  it("advances past fifty unavailable enrollments", async () => {
    const blocked = await setup("unavailable", "absent");
    for (let i = 0; i < 51; i++) {
      const cId = await createContact(business, COMPANY, giulia, {
        name: `Unavailable ${i}`,
        siteId: milanoSiteId,
        source: "walk_in",
        kind: "person",
      });
      await enrollConversationSequence(business, COMPANY, giulia, {
        sequenceId: blocked.input.sequenceId,
        contactId: cId,
        intentId: randomUUID(),
      });
    }
    const { enroll, run, list } = await setup("fair");
    await enroll();
    await run();
    await run();
    expect((await list())[0]?.currentStep).toBe(2);
  });

  // The activity API currently exposes edits only for tasks. Exercise
  // the database trigger directly for meeting changes.
  async function moveMeeting(id: string, at: string) {
    await admin.query("begin");
    try {
      await admin.query("select set_config('weft.company_id',$1,true)", [COMPANY]);
      await admin.query("update weft.activities set scheduled_at=$1 where id=$2", [at, id]);
      await admin.query("commit");
    } catch (error) {
      await admin.query("rollback");
      throw error;
    }
  }

  it("auto-enrolls before_appointment and after_activity with team time-zone DST, recalculates on reschedule, and audits without text (S97w)", async () => {
    const jobs = database.pool(JOBS_ROLE);
    await ensureDefaultConversationChannels(business, COMPANY, owner);
    const contactId = await createContact(business, COMPANY, giulia, {
      name: "Dario Temporal",
      siteId: milanoSiteId,
      source: "walk_in",
      kind: "person",
    });

    const beforeSeq = await saveConversationSequence(business, COMPANY, owner, {
      slug: "s97w_before_appt",
      name: "Appointment reminders",
      triggerKind: "before_appointment",
      channelKind: "simulated",
      lineKey: "sales",
      steps: [
        { delayMinutes: -1440, body: "Secret reminder 24h before.", sendHourLocal: "16:00" },
        { delayMinutes: -120, body: "Secret reminder 2h before." },
      ],
    });
    const afterSeq = await saveConversationSequence(business, COMPANY, owner, {
      slug: "s97w_after_act",
      name: "Post-activity follow-up",
      triggerKind: "after_activity",
      channelKind: "simulated",
      lineKey: "sales",
      steps: [{ delayMinutes: 60, body: "Secret post-activity check-in.", sendHourLocal: "09:00" }],
    });

    try {
      // Schedule a meeting on 2054-03-30 10:00 Europe/Rome (CEST, +02:00 => 08:00Z).
      // Step 1: -1440m => 2054-03-29 10:00 CEST; latest 16:00 <= that is 2054-03-28 16:00 CET = 15:00Z.
      await addContactActivity(business, COMPANY, giulia, contactId, {
        kind: "meeting",
        title: "Consultation",
        localTime: "2054-03-30T10:00",
        assignee: null,
      });
      const activities = await readContactActivities(business, COMPANY, giulia, contactId);
      const meeting = activities?.rows[0];
      expect(meeting).toBeDefined();

      const enrs1 = await listConversationEnrollments(business, COMPANY, giulia, { contactId });
      const beforeEnr = enrs1.find((e) => e.sequenceId === beforeSeq.id);
      expect(beforeEnr).toBeDefined();
      expect(beforeEnr?.triggerKind).toBe("before_appointment");
      expect(beforeEnr?.activityId).toBe(meeting!.id);
      expect(beforeEnr?.state).toBe("active");
      expect(beforeEnr?.nextDueAt).toBe("2054-03-28T15:00:00.000Z");

      // Send step 1; step 2 becomes due 2h before appointment (2054-03-30T06:00Z).
      await runConversationSequences(jobs, COMPANY, "2054-03-28T15:05:00.000Z");
      const afterStep1 = (
        await listConversationEnrollments(business, COMPANY, giulia, { contactId })
      ).find((e) => e.id === beforeEnr!.id);
      expect(afterStep1?.currentStep).toBe(2);
      const delivered = await readConversationThread(
        business,
        COMPANY,
        giulia,
        afterStep1!.threadId!,
      );
      expect(delivered?.messages.map((m) => m.body)).toEqual(["Secret reminder 24h before."]);
      expect(afterStep1?.nextDueAt).toBe("2054-03-30T06:00:00.000Z");

      // Reschedule meeting to 2054-03-31 10:00 CEST => step 2 recalculates to 2054-03-31T06:00Z.
      await moveMeeting(meeting!.id, "2054-03-31T08:00:00Z");
      const afterMove = (
        await listConversationEnrollments(business, COMPANY, giulia, { contactId })
      ).find((e) => e.id === beforeEnr!.id);
      expect(afterMove?.currentStep).toBe(2);
      expect(afterMove?.nextDueAt).toBe("2054-03-31T06:00:00.000Z");
      expect(afterMove?.anchorAt).toBe("2054-03-31T08:00:00.000Z");

      // Running at the old due time does NOT send step 2 early.
      const earlyRun = await runConversationSequences(jobs, COMPANY, "2054-03-30T06:05:00.000Z");
      expect(earlyRun.sent).toBe(0);

      await moveMeeting(meeting!.id, "2020-01-01T10:00:00Z");
      await addContactActivity(business, COMPANY, giulia, contactId, {
        kind: "task",
        title: "Internal follow-up",
        localTime: "2054-04-02T10:00",
        assignee: giulia.id,
      });
      const task = (await readContactActivities(business, COMPANY, giulia, contactId))!.rows.find(
        (a) => a.kind === "task",
      )!;
      await changeContactTask(business, COMPANY, giulia, contactId, {
        operation: "complete",
        task: task.id,
        revision: task.revision!,
      });
      const afterComplete = await listConversationEnrollments(business, COMPANY, giulia, {
        contactId,
      });
      expect(afterComplete.find((e) => e.id === beforeEnr!.id)).toMatchObject({
        state: "stopped_activity",
        stopReason: "appointment_passed",
        nextDueAt: null,
      });
      const afterEnr = afterComplete.find((e) => e.sequenceId === afterSeq.id);
      expect(afterEnr).toBeDefined();
      expect(afterEnr?.triggerKind).toBe("after_activity");
      expect(afterEnr?.activityId).toBe(task.id);
      expect(afterEnr?.state).toBe("active");

      // Deliver the after_activity step at its scheduled local send time.
      const afterSend = await runConversationSequences(jobs, COMPANY, afterEnr!.nextDueAt!);
      expect(afterSend.sent).toBeGreaterThanOrEqual(1);
      const afterDelivered = (
        await listConversationEnrollments(business, COMPANY, giulia, { contactId })
      ).find((e) => e.id === afterEnr!.id);
      expect(afterDelivered?.state).toBe("completed");
      const threadAfter = await readConversationThread(
        business,
        COMPANY,
        giulia,
        afterDelivered!.threadId!,
      );
      expect(threadAfter?.messages.some((m) => m.body === "Secret post-activity check-in.")).toBe(
        true,
      );

      // Verify DST fall-back (2026-10-25 Europe/Rome) directly in SQL function.
      const dstChecks = await admin.query<{ before_due: Date; after_due: Date }>(
        `select
           weft.conversation_sequence_due('2026-10-25T01:00:00Z'::timestamptz, 0, '02:30', null, 'Europe/Rome', 'before') as before_due,
           weft.conversation_sequence_due('2026-10-24T20:00:00Z'::timestamptz, 60, '09:00', null, 'Europe/Rome', 'after') as after_due`,
      );
      expect(dstChecks.rows[0]?.before_due.toISOString()).toBe("2026-10-25T00:30:00.000Z");
      expect(dstChecks.rows[0]?.after_due.toISOString()).toBe("2026-10-25T08:00:00.000Z");

      // Verify audit facts for enrolled, recalculated, and stopped with ZERO message text.
      const audit = await admin.query(
        `select f.action_id, f.actor_kind, f.actor_name, f.target_kind, f.target_id, c.body
           from weft.audit_facts f join weft.audit_content c on c.fact_id = f.id
          where f.company_id = $1 and c.body->>'enrollment_id'=$2`,
        [COMPANY, beforeEnr!.id],
      );
      for (const action of ["enrolled", "recalculated", "stopped"]) {
        expect(audit.rows).toContainEqual(
          expect.objectContaining({
            action_id: "core.conversations.sequence." + action,
            actor_kind: "system",
            actor_name: "sequence_lifecycle",
            target_kind: "contact",
            target_id: contactId,
            body: expect.objectContaining({
              acting_for_user: giulia.id,
              enrollment_id: beforeEnr!.id,
              sequence_id: beforeSeq.id,
              activity_id: meeting!.id,
              anchor_at: expect.any(String),
              stop_reason: action === "stopped" ? "appointment_passed" : null,
            }),
          }),
        );
      }
      expect(JSON.stringify(audit.rows)).not.toContain("Secret");
    } finally {
      await saveConversationSequence(business, COMPANY, owner, {
        slug: "s97w_before_appt",
        name: "Appointment reminders",
        triggerKind: "before_appointment",
        channelKind: "simulated",
        lineKey: "sales",
        steps: [{ delayMinutes: -60, body: "Disabled." }],
        active: false,
      });
      await saveConversationSequence(business, COMPANY, owner, {
        slug: "s97w_after_act",
        name: "Post-activity follow-up",
        triggerKind: "after_activity",
        channelKind: "simulated",
        lineKey: "sales",
        steps: [{ delayMinutes: 60, body: "Disabled." }],
        active: false,
      });
    }
  });

  it("ignores internal tasks, stops on after-sales cancellation, and contact visibility loss, and supports after-sales rescheduling (S97w)", async () => {
    const jobs = database.pool(JOBS_ROLE);
    await ensureDefaultConversationChannels(business, COMPANY, owner);
    await installOfficialPlugin(business, COMPANY, owner, AFTER_SALES);

    const contactId = await createContact(business, COMPANY, giulia, {
      name: "Marta Cancel",
      siteId: milanoSiteId,
      source: "walk_in",
      kind: "person",
    });
    const seq = await saveConversationSequence(business, COMPANY, owner, {
      slug: "s97w_cancel_seq",
      name: "Cancel test reminder",
      triggerKind: "before_appointment",
      channelKind: "simulated",
      lineKey: "sales",
      steps: [{ delayMinutes: -60, body: "Reminder before slot." }],
    });

    try {
      await addContactActivity(business, COMPANY, giulia, contactId, {
        kind: "task",
        title: "Internal",
        localTime: "2054-12-28T15:00",
        assignee: giulia.id,
      });
      await addContactActivity(business, COMPANY, giulia, contactId, {
        kind: "call",
        title: "Past call",
        localTime: "2020-12-28T15:00",
        assignee: null,
      });
      expect(
        await listConversationEnrollments(business, COMPANY, giulia, { contactId }),
      ).toHaveLength(0);

      // After-sales appointment: schedule -> reschedule -> cancel.
      const ticketId = await changeAfterSales(business, COMPANY, giulia, {
        op: "create",
        kind: "ticket",
        contact: contactId,
        detail: "Support visit",
      });
      expect(ticketId).toBeTruthy();
      await changeAfterSales(business, COMPANY, giulia, {
        op: "assign",
        id: ticketId!,
        version: 1,
        assignee: giulia.id,
      });
      await changeAfterSales(business, COMPANY, giulia, {
        op: "schedule",
        id: ticketId!,
        version: 2,
        local: "2054-12-29T10:00",
      });
      const asEnr = (
        await listConversationEnrollments(business, COMPANY, giulia, { contactId })
      ).find((e) => e.afterSalesId === ticketId);
      expect(asEnr?.state).toBe("active");
      expect(asEnr?.nextDueAt).toBe("2054-12-29T08:00:00.000Z");

      await changeAfterSales(business, COMPANY, giulia, {
        op: "schedule",
        id: ticketId!,
        version: 3,
        local: "2054-12-30T11:00",
      });
      const asMoved = (
        await listConversationEnrollments(business, COMPANY, giulia, { contactId })
      ).find((e) => e.id === asEnr!.id);
      expect(asMoved?.nextDueAt).toBe("2054-12-30T09:00:00.000Z");

      await addContactActivity(business, COMPANY, giulia, contactId, {
        kind: "call",
        title: "Next appointment",
        localTime: "2054-12-31T10:00",
        assignee: null,
      });
      const upcoming = await listConversationEnrollments(business, COMPANY, giulia, { contactId });
      expect(upcoming.filter((e) => e.state === "active")).toHaveLength(2);
      await changeAfterSales(business, COMPANY, giulia, {
        op: "cancel",
        id: ticketId!,
        version: 4,
        reason: "Customer cancelled",
        confirmed: true,
      });
      expect(
        (await listConversationEnrollments(business, COMPANY, giulia, { contactId })).find(
          (e) => e.id === asEnr!.id,
        ),
      ).toMatchObject({ state: "stopped_activity", stopReason: "appointment_cancelled" });

      const next = upcoming.find((e) => e.activityId !== null)!;
      expect((await runConversationSequences(jobs, COMPANY, next.nextDueAt!)).sent).toBe(1);
      expect(
        (await listConversationEnrollments(business, COMPANY, giulia, { contactId })).find(
          (e) => e.id === next.id,
        )?.state,
      ).toBe("completed");

      // Contact visibility loss stops with contact_not_visible.
      const lostContact = await createContact(business, COMPANY, giulia, {
        name: "Moved Contact",
        siteId: milanoSiteId,
        source: "walk_in",
        kind: "person",
      });
      await addContactActivity(business, COMPANY, giulia, lostContact, {
        kind: "meeting",
        title: "Showroom visit",
        localTime: "2054-12-22T10:00",
        assignee: null,
      });
      await admin.query("update weft.contacts set site_id = $1 where company_id = $2 and id = $3", [
        torinoSiteId,
        COMPANY,
        lostContact,
      ]);
      const runLost = await runConversationSequences(jobs, COMPANY, "2054-12-22T08:05:00.000Z");
      expect(runLost.sent).toBe(0);
      const ownerView = await listConversationEnrollments(business, COMPANY, owner, {
        contactId: lostContact,
      });
      expect(ownerView.find((e) => e.sequenceId === seq.id)).toMatchObject({
        state: "stopped_access",
        stopReason: "contact_not_visible",
      });
    } finally {
      await saveConversationSequence(business, COMPANY, owner, {
        slug: "s97w_cancel_seq",
        name: "Cancel test reminder",
        triggerKind: "before_appointment",
        channelKind: "simulated",
        lineKey: "sales",
        steps: [{ delayMinutes: -60, body: "Disabled." }],
        active: false,
      });
    }
  });

  it("keeps independent appointment reminders, skips expired steps and stops a late worker", async () => {
    const jobs = database.pool(JOBS_ROLE);
    const contactId = await createContact(business, COMPANY, giulia, {
      name: "Calendar",
      siteId: milanoSiteId,
      source: "walk_in",
      kind: "person",
    });
    const definition = {
      slug: "calendar_slots",
      name: "Calendar slots",
      triggerKind: "before_appointment" as const,
      channelKind: "simulated" as const,
      lineKey: "sales",
      steps: [
        { delayMinutes: -1440, body: "Day before" },
        { delayMinutes: -60, body: "Hour before" },
      ],
    };
    await saveConversationSequence(business, COMPANY, owner, definition);
    try {
      const near = new Date(Date.now() + 6 * 3600000);
      const local = (
        await admin.query(
          "select to_char($1::timestamptz at time zone 'Europe/Rome','YYYY-MM-DD\"T\"HH24:MI') as t",
          [near],
        )
      ).rows[0].t;
      for (const localTime of [local, "2055-02-02T10:00", "2055-02-03T10:00"]) {
        await addContactActivity(business, COMPANY, giulia, contactId, {
          kind: "meeting",
          title: "Visit",
          localTime,
          assignee: null,
        });
      }
      const list = async () =>
        (await listConversationEnrollments(business, COMPANY, giulia, { contactId })).sort((a, b) =>
          a.anchorAt!.localeCompare(b.anchorAt!),
        );
      const rows = await list();
      expect(rows).toHaveLength(3);
      expect(rows[0]).toMatchObject({ state: "active", currentStep: 2 });
      await moveMeeting(rows[1]!.activityId!, near.toISOString());
      expect((await list()).find((e) => e.id === rows[1]!.id)?.currentStep).toBe(2);
      const skipped = await admin.query(
        "select body from weft.audit_content where body->>'enrollment_id'=any($1::text[]) and body->>'skipped_step'='1'",
        [[rows[0]!.id, rows[1]!.id]],
      );
      expect(skipped.rows).toHaveLength(2);
      await moveMeeting(rows[1]!.activityId!, "2020-01-01T00:00:00Z");
      await addContactActivity(business, COMPANY, giulia, contactId, {
        kind: "meeting",
        title: "Short notice",
        localTime: "2055-02-04T10:00",
        assignee: null,
      });
      const shortNotice = (await list()).at(-1)!;
      await moveMeeting(shortNotice.activityId!, new Date(Date.now() + 1800000).toISOString());
      expect((await list()).find((e) => e.id === shortNotice.id)).toMatchObject({
        state: "stopped_activity",
        stopReason: "steps_expired",
        nextDueAt: null,
      });
      expect((await runConversationSequences(jobs, COMPANY, rows[0]!.anchorAt!)).sent).toBe(0);
      expect((await list()).filter((e) => e.stopReason === "appointment_passed")).toHaveLength(2);
      expect((await runConversationSequences(jobs, COMPANY, rows[2]!.nextDueAt!)).sent).toBe(1);
      expect((await runConversationSequences(jobs, COMPANY, "2055-02-03T10:00:00Z")).sent).toBe(0);
    } finally {
      await saveConversationSequence(business, COMPANY, owner, { ...definition, active: false });
    }
  });

  it("keeps imported scheduled and resolved cases inert after a live change", async () => {
    await installOfficialPlugin(business, COMPANY, owner, AFTER_SALES);
    const contact = await createContact(business, COMPANY, giulia, {
      name: "History",
      siteId: milanoSiteId,
      source: "walk_in",
      kind: "person",
    });
    const definitions = (["before_appointment", "after_activity"] as const).map((triggerKind) => ({
      slug: "history_" + triggerKind,
      name: "History",
      triggerKind,
      channelKind: "simulated" as const,
      lineKey: "sales",
      steps: [
        { delayMinutes: triggerKind === "after_activity" ? 0 : -60, body: "No historical send" },
      ],
    }));
    for (const def of definitions) await saveConversationSequence(business, COMPANY, owner, def);
    try {
      const id = await changeAfterSales(business, COMPANY, giulia, {
        op: "create",
        kind: "ticket",
        contact,
        detail: "Live",
      });
      await changeAfterSales(business, COMPANY, giulia, {
        op: "assign",
        id: id!,
        version: 1,
        assignee: giulia.id,
      });
      const session = await openImportSession(business, COMPANY, owner, {
        source: "archive",
        adapterKind: "after_sales",
        batchKey: "historical_cases",
      });
      try {
        for (const state of ["scheduled", "resolved"] as const) {
          expect(
            await importAfterSales(business, COMPANY, owner, session, {
              kind: "ticket",
              detail: "Imported",
              contact,
              site: milanoSiteId,
              sourceTable: "cases",
              sourceKey: state,
              history: [
                {
                  state,
                  author: giulia.id,
                  at: "2020-01-01T00:00:00Z",
                  assignee: giulia.id,
                  ...(state === "scheduled" ? { appointment: "2055-01-01T12:00:00Z" } : {}),
                },
              ],
            }),
          ).toMatchObject({ outcome: "applied" });
        }
      } finally {
        await closeImportSession(business, COMPANY, owner, session, "completed");
      }
      expect(
        (
          await admin.query("select from weft.activity_completion_events where contact_id=$1", [
            contact,
          ])
        ).rows,
      ).toHaveLength(0);
      expect(
        await listConversationEnrollments(business, COMPANY, owner, { contactId: contact }),
      ).toHaveLength(0);
      expect(
        (await runConversationSequences(database.pool(JOBS_ROLE), COMPANY, "2055-01-01T11:30:00Z"))
          .sent,
      ).toBe(0);
    } finally {
      for (const def of definitions)
        await saveConversationSequence(business, COMPANY, owner, { ...def, active: false });
    }
  });

  it.each([true, false])(
    "preserves delivered steps when the advanced contact survives the merge: %s",
    async (survives) => {
      const jobs = database.pool(JOBS_ROLE);
      const contact = (name: string) =>
        createContact(business, COMPANY, giulia, {
          name,
          siteId: milanoSiteId,
          source: "walk_in",
          kind: "person",
        });
      const first = await contact("Advanced");
      const second = await contact("Later");
      const seq = await saveConversationSequence(business, COMPANY, owner, {
        slug: "progress_" + survives,
        name: "Progress",
        triggerKind: "manual",
        channelKind: "simulated",
        lineKey: "sales",
        steps: [
          { delayMinutes: 0, body: "Progress one" },
          { delayMinutes: 60, body: "Progress two" },
        ],
      });
      const enroll = (contactId: string) =>
        enrollConversationSequence(business, COMPANY, giulia, {
          sequenceId: seq.id,
          contactId,
          intentId: randomUUID(),
          startAt: "2026-12-21T09:00:00Z",
        });
      await enroll(first);
      await runConversationSequences(jobs, COMPANY, "2026-12-21T09:01:00Z");
      await enroll(second);
      const survivor = survives ? first : second;
      await mergeContacts(business, COMPANY, owner, survivor, survives ? second : first);
      await runConversationSequences(jobs, COMPANY, "2026-12-21T10:02:00Z");
      await runConversationSequences(jobs, COMPANY, "2026-12-21T11:03:00Z");
      const threads = await listConversationThreads(business, COMPANY, giulia, {
        contactId: survivor,
      });
      const messages = (
        await Promise.all(
          threads.rows.map((t) => readConversationThread(business, COMPANY, giulia, t.id)),
        )
      ).flatMap((t) => t!.messages.map((m) => m.body));
      expect(messages.sort()).toEqual(["Progress one", "Progress two"]);
    },
  );

  it("prevents duplicate sends after contact merge (R1), under concurrent workers, and keeps imported temporal sequences inert (S97w)", async () => {
    const jobs = database.pool(JOBS_ROLE);
    await ensureDefaultConversationChannels(business, COMPANY, owner);

    const survivor = await createContact(business, COMPANY, giulia, {
      name: "Merge Survivor R1",
      siteId: milanoSiteId,
      source: "walk_in",
      kind: "person",
    });
    const absorbed = await createContact(business, COMPANY, giulia, {
      name: "Merge Absorbed R1",
      siteId: milanoSiteId,
      source: "walk_in",
      kind: "person",
    });

    const seq = await saveConversationSequence(business, COMPANY, owner, {
      slug: "s97w_merge_r1",
      name: "Merge dedup sequence",
      triggerKind: "manual",
      channelKind: "simulated",
      lineKey: "sales",
      steps: [{ delayMinutes: 0, body: "Single delivery after merge." }],
    });

    const e1 = await enrollConversationSequence(business, COMPANY, giulia, {
      sequenceId: seq.id,
      contactId: survivor,
      intentId: randomUUID(),
      startAt: "2026-12-21T09:00:00.000Z",
    });
    const e2 = await enrollConversationSequence(business, COMPANY, giulia, {
      sequenceId: seq.id,
      contactId: absorbed,
      intentId: randomUUID(),
      startAt: "2026-12-21T09:00:00.000Z",
    });

    await mergeContacts(business, COMPANY, owner, survivor, absorbed);
    const afterMerge = await listConversationEnrollments(business, COMPANY, giulia, {
      contactId: survivor,
    });
    expect(afterMerge.find((e) => e.id === e1)?.state).toBe("active");
    expect(afterMerge.find((e) => e.id === e2)).toMatchObject({
      state: "stopped_duplicate",
      stopReason: "contact_merged",
    });

    // Race 3 concurrent workers on the single remaining active enrollment.
    const runs = await Promise.all([
      runConversationSequences(jobs, COMPANY, "2026-12-21T09:05:00.000Z"),
      runConversationSequences(jobs, COMPANY, "2026-12-21T09:05:00.000Z"),
      runConversationSequences(jobs, COMPANY, "2026-12-21T09:05:00.000Z"),
    ]);
    expect(runs.reduce((sum, r) => sum + r.sent, 0)).toBe(1);

    const threads = await listConversationThreads(business, COMPANY, giulia, {
      contactId: survivor,
    });
    const detail = await readConversationThread(business, COMPANY, giulia, threads.rows[0]!.id);
    expect(detail?.messages.filter((m) => m.body === "Single delivery after merge.")).toHaveLength(
      1,
    );

    // Imported historical temporal sequence (before_appointment with negative delay) remains non-executable.
    const session = await openImportSession(business, COMPANY, owner, {
      source: "legacy-temporal",
      adapterKind: "conversation_sequences",
      adapterVersion: 1,
      batchKey: "temporal-hist-1",
    });
    const imported = await importConversationSequence(business, COMPANY, owner, session, {
      sourceTable: "sequence_enrollments",
      sourceKey: "hist-before-1",
      sequenceSlug: "hist_before_appt",
      sequenceName: "Historical before appointment",
      triggerKind: "before_appointment",
      channelKind: "simulated",
      lineKey: "sales",
      steps: [{ delayMinutes: -1440, body: "Historical reminder.", sendHourLocal: "16:00" }],
      contactId: survivor,
      authorId: giulia.id,
      state: "active",
      nextDueAt: "2026-01-01T10:00:00.000Z",
    });
    await closeImportSession(business, COMPANY, owner, session, "completed");
    expect(imported.outcome).toBe("applied");
    if (imported.outcome === "applied") {
      expect(
        (
          await changeConversationEnrollment(business, COMPANY, giulia, {
            enrollmentId: imported.targetId,
            op: "resume",
          })
        ).changed,
      ).toBe(false);
    }
    const postImportRun = await runConversationSequences(jobs, COMPANY, "2026-12-21T10:00:00.000Z");
    expect(postImportRun.sent).toBe(0);
  });

  it("filters temporal events, reclassifies appointments and preserves site scope (S97x)", async () => {
    const plugin = "com.example.visits";
    const card = {
      format: 2,
      id: plugin,
      version: "1.0.0",
      publisher: "example",
      engines: { weft: ">=0.1.0 <1.0.0" },
      requiresCapabilities: {},
      providesCapabilities: {},
      actions: [],
      ui: [],
      data: {
        grants: [],
        export: false,
        search: [],
        adds: { sequenceTypes: ["consult", "repair"], sequenceLines: ["north", "south"] },
      },
    };
    expect(await installPlugin(business, COMPANY, owner, JSON.stringify(card))).toEqual({
      answer: "installed",
    });
    const contactId = await createContact(business, COMPANY, giulia, {
      name: "Temporal filters",
      siteId: milanoSiteId,
      source: "walk_in",
      kind: "person",
    });
    const base = {
      name: "Visits",
      triggerKind: "before_appointment",
      channelKind: "simulated",
      lineKey: "sales",
      steps: [{ delayMinutes: -60, body: "Visit" }],
    } as const;
    const definitions = [
      { ...base, slug: "visits_all" },
      {
        ...base,
        slug: "visits_consult",
        triggerFilter: { kind: "meeting", plugin, type: "consult", line: "north" },
      },
      {
        ...base,
        slug: "visits_repair",
        triggerFilter: { kind: "meeting", plugin, type: "repair", line: "north" },
      },
      {
        ...base,
        slug: "visits_done",
        triggerKind: "after_activity",
        steps: [{ delayMinutes: 0, body: "Done" }],
        triggerFilter: { kind: "task", outcome: "completed" },
      },
      {
        ...base,
        slug: "visits_other",
        triggerKind: "after_activity",
        steps: [{ delayMinutes: 0, body: "Other" }],
        triggerFilter: { kind: "task", outcome: "resolved" },
      },
    ] as const;
    const ids: string[] = [];
    for (const definition of definitions)
      ids.push((await saveConversationSequence(business, COMPANY, owner, definition)).id);
    const rows = async () =>
      (await listConversationEnrollments(business, COMPANY, giulia, { contactId })).filter((row) =>
        ids.includes(row.sequenceId),
      );
    const active = async () =>
      (await rows())
        .filter((row) => row.state === "active")
        .map((row) => row.sequenceId)
        .sort();
    try {
      expect(
        (await listConversationSequences(business, COMPANY, owner)).find((row) => row.id === ids[1])
          ?.triggerFilter,
      ).toEqual(definitions[1].triggerFilter);
      await addContactActivity(business, COMPANY, giulia, contactId, {
        kind: "meeting",
        title: "Visit",
        localTime: "2054-03-30T10:00",
        assignee: null,
      });
      const id = (await rows())[0]!.activityId!;
      expect(await active()).toEqual([ids[0]]);
      const target = {
        companyId: COMPANY,
        actor: giulia,
        pluginId: plugin,
        operation: "core.plugin.records@1",
        targetId: contactId,
      } as const;
      const token = await issuePluginContext(business, target);
      expect(token).toBeTruthy();
      const classify = (type: string, line: string) =>
        setPluginAnchor(business, target, token!, { source: "activity", id, type, line });
      expect(await classify("unknown", "north")).toBe(false);
      expect(
        await setPluginAnchor(business, { ...target, pluginId: CONVERSATIONS_ID }, token!, {
          source: "activity",
          id,
          type: "consult",
        }),
      ).toBe(false);
      expect(await classify("consult", "south")).toBe(true);
      expect(await active()).toEqual([ids[0]]);
      expect(await classify("consult", "north")).toBe(true);
      expect(await active()).toEqual([ids[0], ids[1]].sort());
      expect(await listConversationEnrollments(business, COMPANY, luca, { contactId })).toEqual([]);
      expect(await classify("repair", "north")).toBe(true);
      expect(await active()).toEqual([ids[0], ids[2]].sort());
      expect((await rows()).find((row) => row.sequenceId === ids[1])).toMatchObject({
        state: "stopped_activity",
        stopReason: "filter_mismatch",
        nextDueAt: null,
      });
      await moveMeeting(id, "2054-03-31T08:00:00Z");
      expect((await rows()).find((row) => row.sequenceId === ids[2])?.nextDueAt).toBe(
        "2054-03-31T07:00:00.000Z",
      );
      expect(await changePlugin(business, COMPANY, owner, "disable", plugin)).toEqual({
        answer: "disabled",
      });
      await moveMeeting(id, "2054-04-01T08:00:00Z");
      expect(await active()).toEqual([ids[0]]);
      expect(await classify("consult", "north")).toBe(false);
      await addContactActivity(business, COMPANY, giulia, contactId, {
        kind: "task",
        title: "Task",
        localTime: "2054-03-30T10:00",
        assignee: giulia.id,
      });
      const task = (await readContactActivities(business, COMPANY, giulia, contactId))!.rows.find(
        (a) => a.kind === "task",
      )!;
      await changeContactTask(business, COMPANY, giulia, contactId, {
        operation: "complete",
        task: task.id,
        revision: task.revision!,
      });
      expect(await active()).toEqual([ids[0], ids[3]].sort());
    } finally {
      for (const { slug } of definitions)
        await saveConversationSequence(business, COMPANY, owner, { ...base, slug, active: false });
    }
  });

  it("claims a shared queue once and reconciles early receipts without replay", {
    timeout: 30000,
  }, async () => {
    vi.stubEnv("WEFT_VAULT_KEY", randomBytes(32).toString("hex"));
    try {
      const scope = { business, companyId: COMPANY, actor: owner };
      expect(
        (await installOfficialPlugin(business, COMPANY, owner, "com.weft.whatsapp-business"))
          .answer,
      ).toBe("installed");
      await setPersonSites(business, COMPANY, owner, giulia.id, [milanoSiteId]);
      const config = {
        account: "100",
        line: "200",
        site: milanoSiteId,
        operators: [giulia.id, owner.id],
        delegated: true,
        purpose: "archive",
      };
      const app = randomUUID();
      await whatsappManage(scope, "save", config, {
        app,
        verify: randomUUID(),
        token: randomUUID(),
      });
      expect(await connectedKinds()).toContain("whatsapp_business");
      const webhook = async (
        event: unknown,
        key: string = app,
        account = "100",
        line = "200",
        field = "messages",
        binding = "100",
      ) => {
        const body = JSON.stringify({
          entry: [
            {
              id: account,
              changes: [
                {
                  field,
                  value: { metadata: { phone_number_id: line }, ...(event as object) },
                },
              ],
            },
          ],
        });
        return whatsappWebhook(
          scope,
          new Request("https://example.test/api/connectors/whatsapp?account=" + binding, {
            method: "POST",
            body,
            headers: {
              "x-hub-signature-256":
                "sha256=" + createHmac("sha256", key).update(body).digest("hex"),
            },
          }),
        );
      };
      const pages = vi.fn(async (url: string) => {
        const u = new URL(url);
        expect(u.origin).toBe("https://graph.facebook.com");
        expect(u.searchParams.get("status")).toBe("APPROVED");
        const after = u.searchParams.get("after");
        if (after) expect(after).toBe("next+page");
        return Response.json({
          data: [
            { name: after ? "second" : "first", language: "it", status: "APPROVED" },
            { name: "hidden", language: "it", status: "PAUSED" },
          ],
          ...(!after
            ? { paging: { next: "https://example.test/wrong", cursors: { after: "next+page" } } }
            : {}),
        });
      });
      expect((await listApproved("100", scope, pages)).map((t) => t.name)).toEqual([
        "first",
        "second",
      ]);
      let pageCount = 0;
      const endless = async () => {
        if (++pageCount > 100) throw Error("Unexpected extra request");
        return Response.json({
          data: [],
          paging: { next: "more", cursors: { after: String(pageCount) } },
        });
      };
      await expect(listApproved("100", scope, endless)).rejects.toThrow("exceeds 100 pages");
      expect(pageCount).toBe(100);
      const over = "x".repeat(4194305);
      for (const key of [app, "wrong"]) {
        expect(
          await whatsappWebhook(
            scope,
            new Request("https://example.test/api/connectors/whatsapp?account=100", {
              method: "POST",
              body: over,
              headers: {
                "x-hub-signature-256":
                  "sha256=" + createHmac("sha256", key).update(over).digest("hex"),
              },
            }),
          ),
        ).toBe(413);
        expect(await whatsappManage(scope, "settings")).toMatchObject({ oversize: 1 });
      }
      const identity = { wa_id: "16505550123", user_id: "US.1234", parent_user_id: "US.ENT.2345" };
      const pref = (
        value: string,
        timestamp: number,
        detail = "User requested to " + value + " marketing messages",
      ) =>
        webhook(
          {
            messaging_product: "whatsapp",
            contacts: [identity],
            user_preferences: [
              { ...identity, category: "marketing_messages", value, detail, timestamp },
            ],
          },
          app,
          "100",
          "200",
          "user_preferences",
        );
      const opposed = async (key: string) =>
        (
          await admin.query(
            "select from weft.wa_oppositions where company_id=$1 and identity_key=weft.wa_key($1,$2) and (manual or stopped)",
            [COMPANY, key],
          )
        ).rowCount;
      await pref("stop", 1731705720);
      expect(await opposed("p:" + identity.wa_id)).toBe(1);
      expect(await opposed("u:" + identity.user_id)).toBe(1);
      expect(await opposed("u:" + identity.parent_user_id)).toBe(1);
      await pref("resume", 1731705721, "Automatic change");
      expect(await opposed("u:" + identity.user_id)).toBe(1);
      await pref("resume", 1731705721);
      await pref("stop", 1731705720);
      expect(await opposed("p:" + identity.wa_id)).toBe(0);
      expect(await opposed("u:" + identity.user_id)).toBe(0);
      const event = {
        messages: [
          {
            from: "1234567",
            id: "wamid.in",
            type: "text",
            text: { body: "example" },
            timestamp: String(Math.floor(Date.now() / 1000)),
          },
        ],
      };
      expect(await webhook(event, "invalid")).toBe(403);
      expect(await webhook(event, app, "101")).toBe(403);
      const old = (
        await admin.query("select version from weft.wa_keys where company_id=$1", [COMPANY])
      ).rows[0].version;
      await whatsappManage(scope, "save", config, {
        app,
        verify: randomUUID(),
        token: randomUUID(),
      });
      await expect(
        asViewer(business, COMPANY, owner, (c) =>
          c.query("select weft.wa_ingest('100',$1,'[]')", [old]),
        ),
      ).rejects.toThrow();
      expect(
        (await admin.query("select from weft.wa_events where company_id=$1", [COMPANY])).rowCount,
      ).toBe(0);
      await webhook({
        statuses: [
          {
            id: "wamid.stop",
            status: "failed",
            recipient_id: identity.wa_id,
            recipient_user_id: identity.user_id,
            errors: [{ code: 131050 }],
          },
        ],
      });
      expect(await opposed("p:" + identity.wa_id)).toBe(1);
      expect(await webhook({ ...event, padding: "x".repeat(3100000) })).toBe(200);
      expect(await webhook(event)).toBe(200);
      expect(await webhook(event)).toBe(200);
      const threads = (await listConversationThreads(business, COMPANY, giulia)).rows.filter((t) =>
        t.lineKey.startsWith("wa_"),
      );
      expect(threads).toHaveLength(1);
      const thread = threads[0]!.id;
      expect(await readConversationThread(business, COMPANY, luca, thread)).toBeNull();
      const claims = await Promise.allSettled(
        [giulia, owner].map((actor) => whatsappManage({ ...scope, actor }, "claim", { thread })),
      );
      expect(claims.filter((c) => c.status === "fulfilled")).toHaveLength(1);
      const actor = claims[0]?.status === "fulfilled" ? giulia : owner;
      const transport = vi.fn(async () => {
        for (const status of ["read", "sent", "delivered", "read"])
          expect(await webhook({ statuses: [{ id: "wamid.out", status }] })).toBe(200);
        return Response.json({ messages: [{ id: "wamid.out" }] });
      });
      const send = (clientKey: string) =>
        sendConversationReply(business, COMPANY, actor, {
          threadId: thread,
          body: "reply",
          clientKey,
          whatsappTransport: transport,
        });
      const first = await send("whatsapp.001");
      expect(transport).toHaveBeenCalledTimes(1);
      expect(
        (await readConversationThread(business, COMPANY, actor, thread))?.messages.map(
          (m) => m.deliveryStatus,
        ),
      ).toEqual(["received", "read"]);
      await send("whatsapp.001");
      expect(transport).toHaveBeenCalledTimes(1);
      const invoke = (op: string, mid: string) =>
        asViewer(
          business,
          COMPANY,
          actor,
          async (c) =>
            (
              await c.query("select weft.wa_dispatch($1,$2,$3) as value", [
                op,
                mid,
                { clientKey: randomUUID() },
              ])
            ).rows[0].value,
        );
      expect(await invoke("claim", first.messageId)).toBeNull();
      const dropped = vi.fn(async () => {
        throw Error("uncertain");
      });
      const uncertain = () =>
        sendConversationReply(business, COMPANY, actor, {
          threadId: thread,
          body: "test",
          clientKey: "lost-answer",
          whatsappTransport: dropped,
        });
      expect((await uncertain()).deliveryStatus).toBe("uncertain");
      expect((await uncertain()).deduplicated).toBe(true);
      expect(dropped).toHaveBeenCalledTimes(1);
      const lost = await uncertain();
      await whatsappManage(scope, "save", { ...config, delegated: false });
      await expect(invoke("live", lost.messageId)).rejects.toThrow();
      await whatsappManage(scope, "save", config);
      for (const mode of ["delegate", "key", "settled"]) {
        const raceKey = randomUUID();
        const race = vi.fn(async () => {
          if (mode === "settled")
            await admin.query(
              "update weft.conversation_messages set delivery_status='failed' where client_key=$1",
              [raceKey],
            );
          else if (mode === "delegate")
            await whatsappManage(scope, "save", { ...config, delegated: false });
          else
            await whatsappManage(scope, "save", config, {
              app,
              verify: randomUUID(),
              token: randomUUID(),
            });
          return Response.json({ id: "333" });
        });
        expect(
          (
            await sendConversationReply(business, COMPANY, actor, {
              threadId: thread,
              body: "receipt",
              clientKey: raceKey,
              whatsappUpload: { name: "example.pdf", bytes: Buffer.from("%PDF-1.4 example") },
              whatsappTransport: race,
            })
          ).deliveryStatus,
        ).toBe("uncertain");
        expect(race).toHaveBeenCalledTimes(1);
        await whatsappManage(scope, "save", config);
      }
      const asActor = { ...scope, actor };
      await whatsappManage(asActor, "release", { thread });
      await whatsappManage(scope, "assign", { thread, target: giulia.id });
      const asGiulia = { ...scope, actor: giulia };
      const incoming = {
        ...event.messages[0],
        id: "wamid.pdf",
        type: "document",
        document: { id: "456", filename: "example.pdf" },
      };
      await webhook({ messages: [incoming] });
      const last = (await readConversationThread(business, COMPANY, giulia, thread))?.messages.find(
        (m) => m.externalId === "wamid.pdf",
      );
      if (!last?.media) throw Error("Missing attachment");
      const media = vi.fn(async (url: string) =>
        url.includes("graph.facebook.com")
          ? Response.json({ url: "https://lookaside.fbsbx.com/example" })
          : new Response("%PDF-1.4 sample"),
      );
      await expect(whatsappMedia({ ...scope, actor: luca }, last.id, media)).rejects.toThrow();
      expect(media).not.toHaveBeenCalled();
      const jobs = database.pool(JOBS_ROLE);
      await collectWhatsAppMedia(jobs, COMPANY, media);
      expect(media).toHaveBeenCalledTimes(2);
      expect(
        (
          await admin.query(
            "select display_name,media_type from weft.private_assets where display_name='example.pdf'",
          )
        ).rows[0],
      ).toMatchObject({ media_type: "application/pdf" });
      await webhook({ messages: [{ ...incoming, id: "wamid.large" }] });
      await collectWhatsAppMedia(jobs, COMPANY, async () => {
        throw RangeError("oversize");
      });
      expect(
        (await readConversationThread(business, COMPANY, giulia, thread))?.messages.find(
          (m) => m.externalId === "wamid.large",
        )?.skipped,
      ).toHaveLength(1);
      await webhook({
        messages: [
          {
            ...incoming,
            id: "wamid.hostile",
            document: { id: "991", filename: "../a.html", mime_type: "image/jpeg" },
          },
        ],
      });
      await collectWhatsAppMedia(jobs, COMPANY, media);
      expect(
        (await admin.query("select media_type from weft.private_assets where display_name='a.pdf'"))
          .rows[0],
      ).toMatchObject({ media_type: "application/pdf" });
      await webhook({ messages: [{ ...incoming, id: "wamid.missing" }] });
      const missing = vi.fn(async () => new Response(null, { status: 404 }));
      await collectWhatsAppMedia(jobs, COMPANY, missing);
      expect(missing).toHaveBeenCalledTimes(1);
      const notices = async () =>
        (
          await admin.query(
            "select from weft.notifications where kind='wa_waiting' and recipient=$1",
            [owner.id],
          )
        ).rowCount!;
      const before = await notices();
      await admin.query(
        "update weft.conversation_messages set wa_retry=now(),wa_attempts=15 where external_id='wamid.missing'",
      );
      await collectWhatsAppMedia(jobs, COMPANY, missing);
      expect(missing).toHaveBeenCalledTimes(2);
      expect(await notices()).toBe(before + 1);
      expect(
        (await readConversationThread(business, COMPANY, giulia, thread))?.messages.find(
          (m) => m.externalId === "wamid.missing",
        )?.skipped,
      ).toHaveLength(1);
      const update = (operation: string, time: number, body: string) =>
        webhook({
          messages: [
            {
              ...event.messages[0],
              text: undefined,
              id: "edit" + time + operation,
              type: operation,
              timestamp: String(time),
              [operation]: { original_message_id: "wamid.in", message: { text: { body } } },
            },
          ],
        });
      const original = async () =>
        (await readConversationThread(business, COMPANY, giulia, thread))?.messages.find(
          (m) => m.externalId === "wamid.in",
        )?.body;
      await update("edit", 42, "latest");
      await update("edit", 41, "stale");
      expect(await original()).toBe("[Modificato] latest");
      await update("revoke", 43, "");
      await update("edit", 44, "restored");
      expect(await original()).toBe("[Messaggio eliminato]");
      await webhook({
        messages: ["location", "contacts", "reaction", "unsupported", "future"].map((type) => ({
          ...event.messages[0],
          id: "wamid." + type,
          type,
          text: undefined,
          location: { latitude: 0, longitude: 10 },
          contacts: [{ name: { formatted_name: "Fixture" } }],
        })),
      });
      expect(
        (await readConversationThread(business, COMPANY, giulia, thread))?.messages.map(
          (m) => m.body,
        ),
      ).toEqual(
        expect.arrayContaining([
          "[Posizione] 0 · 10",
          "[Contatto] Fixture",
          "[Reazione rimossa]",
          "[Messaggio non supportato: future]",
          "[Messaggio non supportato: unsupported]",
        ]),
      );
      expect(
        (await readConversationThread(business, COMPANY, giulia, thread))?.messages.find(
          (m) => m.id === last.id,
        )?.attachments,
      ).toHaveLength(1);
      const revoke = (original: string, from = "1234567") =>
        webhook({
          messages: [
            {
              ...event.messages[0],
              from,
              id: "revoke." + original + "." + from,
              type: "revoke",
              revoke: { original_message_id: original },
            },
          ],
        });
      const pdf = async () =>
        (await readConversationThread(business, COMPANY, giulia, thread))?.messages.find(
          (m) => m.id === last.id,
        );
      const asset = (await pdf())?.attachments[0]?.id;
      if (!asset) throw Error("Missing file");
      const token = (await issueAssetLink(business, COMPANY, giulia, asset))?.split("#")[1];
      if (!token) throw Error("Missing link");
      expect(await openAssetDownload(business, COMPANY, giulia, asset, token)).toBeDefined();
      await revoke("wamid.pdf");
      expect((await pdf())?.attachments).toHaveLength(0);
      expect(await openAssetDownload(business, COMPANY, giulia, asset, token)).toBeUndefined();
      expect(await issueAssetLink(business, COMPANY, giulia, asset)).toBeUndefined();
      expect(
        (await admin.query("select from weft.private_assets where id=$1", [asset])).rowCount,
      ).toBe(0);
      await revoke("wamid.before");
      await webhook({ messages: [{ ...incoming, id: "wamid.before" }] });
      expect(
        (
          await admin.query(
            "select wa_media,wa_removed from weft.conversation_messages where external_id='wamid.before'",
          )
        ).rows[0],
      ).toEqual({ wa_media: null, wa_removed: true });
      await webhook({ messages: [{ ...incoming, id: "wamid.race" }] });
      await collectWhatsAppMedia(jobs, COMPANY, async (url) => {
        if (url.includes("lookaside")) await revoke("wamid.race");
        return media(url);
      });
      expect(
        (
          await admin.query(
            "select wa_media,wa_lease,body from weft.conversation_messages where external_id='wamid.race'",
          )
        ).rows[0],
      ).toEqual({ wa_media: null, wa_lease: null, body: "[Messaggio eliminato]" });
      expect(
        (await readConversationThread(business, COMPANY, giulia, thread))?.messages.find(
          (m) => m.externalId === "wamid.race",
        )?.attachments,
      ).toHaveLength(0);
      const contact = await createContact(business, COMPANY, giulia, {
        kind: "person",
        name: "Shared Number",
        siteId: milanoSiteId,
        source: "website",
        phone: "+1 234 567",
      });
      await whatsappManage(asGiulia, "link", { thread, target: contact });
      expect(await readConversationThread(business, COMPANY, owner, thread)).toBeNull();
      const root = await mkdtemp(join(tmpdir(), "wa-files-"));
      vi.stubEnv("WEFT_FILE_ROOT", root);
      try {
        const bytes = Buffer.alloc(5000000);
        bytes.write("%PDF-1.4 example");
        const tempPath = join(root, randomUUID());
        await writeFile(tempPath, bytes);
        const attachmentFileId = await attachContactFile(
          runtime,
          business,
          COMPANY,
          giulia,
          contact,
          {
            displayName: "offer.pdf",
            tempPath,
            byteSize: bytes.length,
            mediaType: "application/pdf",
            sha256: createHash("sha256").update(bytes).digest(),
          },
          root,
        );
        const upload = vi.fn(async (url: string, options: RequestInit) => {
          if (url.endsWith("/media")) {
            const file = (options.body as FormData).get("file") as File;
            expect(file.size).toBe(bytes.length);
            expect(file.type).toBe("application/pdf");
            expect(file.name).toBe("offer.pdf");
            return Response.json({ id: "891" });
          }
          expect(JSON.parse(String(options.body))).toMatchObject({
            type: "document",
            document: { id: "891", filename: "offer.pdf" },
          });
          return Response.json({ messages: [{ id: "wamid.offer" }] });
        });
        const sendFile = () =>
          sendConversationReply(business, COMPANY, giulia, {
            threadId: thread,
            body: "Offer",
            clientKey: randomUUID(),
            attachmentFileId,
            whatsappTransport: upload,
          });
        expect((await sendFile()).deliveryStatus).toBe("sent");
        expect(upload).toHaveBeenCalledTimes(2);
        const grants = await admin.query(
          "select id,fields from weft.role_grants where role_id in(select id from weft.roles where ready_key='site_manager') and resource='contact' and operation='read'",
        );
        try {
          const revokeDuringUpload = vi.fn(async () => {
            await admin.query(
              "update weft.role_grants set fields=array_remove(fields,'files') where id=any($1)",
              [grants.rows.map((g) => g.id)],
            );
            return Response.json({ id: "892" });
          });
          const interrupted = await sendConversationReply(business, COMPANY, giulia, {
            threadId: thread,
            body: "Offer",
            clientKey: randomUUID(),
            attachmentFileId,
            whatsappTransport: revokeDuringUpload,
          });
          expect(interrupted.deliveryStatus).toBe("uncertain");
          expect(revokeDuringUpload).toHaveBeenCalledTimes(1);
          await expect(sendFile()).rejects.toThrow();
          expect(upload).toHaveBeenCalledTimes(2);
        } finally {
          for (const row of grants.rows)
            await admin.query("update weft.role_grants set fields=$1 where id=$2", [
              row.fields,
              row.id,
            ]);
        }
        const path = fileObjectPath(root, COMPANY, createHash("sha256").update(bytes).digest());
        bytes[100] = 1;
        await writeFile(path, bytes);
        await expect(sendFile()).rejects.toThrow("File changed");
        bytes[100] = 0;
        await writeFile(path, bytes);
        expect(upload).toHaveBeenCalledTimes(2);
        await admin.query("update weft.contacts set assignee=$1 where id=$2", [owner.id, contact]);
        await expect(sendFile()).rejects.toThrow();
        expect(upload).toHaveBeenCalledTimes(2);
        await admin.query("update weft.contacts set assignee=$1 where id=$2", [giulia.id, contact]);
      } finally {
        await rm(root, { recursive: true });
      }
      await admin.query(
        "update weft.conversation_threads set wa_last=now()-interval '24 hours' where id=$1",
        [thread],
      );
      const probe = (template: boolean, transportImpl: typeof fetch) =>
        sendConversationReply(business, COMPANY, giulia, {
          threadId: thread,
          body: "approved",
          clientKey: randomUUID(),
          whatsappTransport: transportImpl,
          ...(template ? { approvedTemplate: { name: "approved", language: "it" } } : {}),
        });
      await expect(probe(false, transport)).rejects.toThrow();
      await expect(probe(true, transport)).rejects.toThrow();
      const evidence = {
        state: "wa.state",
        proof: "wa.proof",
        purposes: ["archive"],
        fields: { purpose: "use", proofRef: "proof", revoked: "withdrawn", revokedAt: "when" },
      };
      const plugin = (
        await admin.query(
          "update weft.plugins set manifest=jsonb_set(manifest,'{data,consentEvidence}',$2) where company_id=$1 and plugin_id='com.weft.conversations' returning id",
          [COMPANY, evidence],
        )
      ).rows[0].id;
      for (const resource of ["wa.proof", "wa.state"]) {
        const record = (
          await admin.query(
            "insert into weft.plugin_company_records(company_id,plugin,resource,record_key,label,value) values($1,$2,$3,$3,'evidence',$4) returning id",
            [COMPANY, plugin, resource, { use: "archive", withdrawn: false, proof: "wa.proof" }],
          )
        ).rows[0].id;
        await admin.query(
          "insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted) values($1,'plugin',$2,$3,'whatsapp','uncertain',true)",
          [COMPANY, record, contact],
        );
      }
      let approved = false;
      const meta = vi.fn(async (url: Parameters<typeof fetch>[0]) =>
        String(url).includes("message_templates")
          ? Response.json({
              data: [
                { name: "approved", language: "it", status: approved ? "APPROVED" : "PAUSED" },
              ],
            })
          : Response.json({ messages: [{ id: "wamid.template" }] }),
      );
      await expect(probe(true, meta)).rejects.toThrow();
      expect(meta).toHaveBeenCalledTimes(1);
      approved = true;
      expect((await probe(true, meta)).deliveryStatus).toBe("sent");
      expect(meta).toHaveBeenCalledTimes(3);
      await whatsappManage(scope, "save", { ...config, operators: [owner.id] });
      await webhook({ messages: [{ ...event.messages[0], id: "wamid.private" }] });
      const waiting = (await listConversationThreads(business, COMPANY, owner)).rows.find(
        (r) => r.lineKey.startsWith("wa_") && r.contactId === null,
      );
      if (!waiting) throw Error("Missing anonymous queue entry");
      expect(await readConversationThread(business, COMPANY, owner, waiting.id)).toMatchObject({
        contactId: null,
        contactName: "1234567",
        crossSiteDuplicate: null,
      });
      await whatsappManage(scope, "claim", { thread: waiting.id });
      await whatsappManage(scope, "save", config);
      await webhook({ messages: [{ ...event.messages[0], id: "wamid.refresh" }] });
      await admin.query("select set_config('weft.company_id',$1,false)", [COMPANY]);
      await admin.query(
        "update weft.plugin_company_records set value=jsonb_set(value,'{withdrawn}','true') where plugin=$1 and resource='wa.state'",
        [plugin],
      );
      await admin.query("reset weft.company_id");
      await expect(probe(false, meta)).rejects.toThrow();
      await expect(
        sendConversationReply(business, COMPANY, owner, {
          threadId: waiting.id,
          body: "revoked",
          clientKey: randomUUID(),
          whatsappTransport: meta,
        }),
      ).rejects.toThrow();
      expect(meta).toHaveBeenCalledTimes(3);
      await admin.query(
        "update weft.plugins set manifest=manifest#-'{data,consentEvidence}' where id=$1",
        [plugin],
      );
      await whatsappManage(scope, "save", { ...config, line: "201" });
      const bsuid = {
        ...event.messages[0],
        id: "wamid.cross",
        from: undefined,
        from_user_id: "opaque",
      };
      await webhook({ messages: [bsuid] }, app, "100", "201");
      const cross = (await listConversationThreads(business, COMPANY, giulia)).rows.find(
        (r) => r.channelLabel === "WhatsApp 201",
      );
      if (!cross) throw Error("Missing second line");
      await whatsappManage(asGiulia, "claim", { thread: cross.id });
      const reply = vi.fn(async (_url: string, options: RequestInit) => {
        const body = JSON.parse(String(options.body));
        expect(body.recipient).toBe("opaque");
        expect(body.to).toBeUndefined();
        return Response.json({
          contacts: [{ user_id: "opaque" }],
          messages: [{ id: "wamid.crossreply" + randomUUID() }],
        });
      });
      const replyCross = () =>
        sendConversationReply(business, COMPANY, giulia, {
          threadId: cross.id,
          clientKey: randomUUID(),
          body: "answer",
          whatsappTransport: reply,
        });
      expect((await replyCross()).deliveryStatus).toBe("sent");
      await whatsappManage(
        scope,
        "save",
        { ...config, account: "102", line: "202" },
        { app, verify: randomUUID(), token: randomUUID() },
      );
      const preference = (user_id: string, value: string, timestamp: number, wa_id?: string) =>
        webhook(
          {
            user_preferences: [
              {
                user_id,
                wa_id,
                category: "marketing_messages",
                value,
                detail: "User requested to " + value + " marketing messages",
                timestamp,
              },
            ],
          },
          app,
          "102",
          "202",
          "user_preferences",
          "102",
        );
      await preference("different-portfolio", "stop", 100);
      expect(await opposed("u:different-portfolio")).toBe(1);
      expect(await opposed("u:opaque")).toBe(0);
      await preference("opaque", "stop", 100);
      await expect(replyCross()).rejects.toThrow();
      await preference("opaque", "resume", 101);
      expect(await opposed("u:opaque")).toBe(0);
      // The former subscriber stops before the new one reports the same number.
      await webhook(
        { messages: [{ ...bsuid, id: "wamid.previous", from_user_id: "previous" }] },
        app,
        "100",
        "201",
      );
      const previous = (await listConversationThreads(business, COMPANY, giulia)).rows.find(
        (r) => r.channelLabel === "WhatsApp 201" && r.id !== cross.id,
      );
      if (!previous) throw Error("Missing former subscriber");
      await whatsappManage(asGiulia, "claim", { thread: previous.id });
      const oldTransport = vi.fn(async () =>
        Response.json({
          contacts: [{ user_id: "previous" }],
          messages: [{ id: "wamid.previousreply" }],
        }),
      );
      const replyPrevious = () =>
        sendConversationReply(business, COMPANY, giulia, {
          threadId: previous.id,
          clientKey: randomUUID(),
          body: "answer",
          whatsappTransport: oldTransport,
        });
      const number = "1234567";
      await preference("previous", "stop", 101, number);
      await webhook({
        messages: [{ ...event.messages[0], id: "wamid.phone", from_user_id: "opaque" }],
      });
      await expect(replyCross()).rejects.toThrow();
      await preference("opaque", "resume", 102, number);
      expect(await opposed("u:previous")).toBe(1);
      expect(await opposed("p:" + number)).toBe(0);
      await expect(replyPrevious()).rejects.toThrow();
      expect(oldTransport).not.toHaveBeenCalled();
      expect((await replyCross()).deliveryStatus).toBe("sent");
      const request = (op: string) =>
        asViewer(
          business,
          COMPANY,
          owner,
          async (c) =>
            (await c.query("select weft.person_request($1,$2) as result", [contact, op])).rows[0]
              .result,
        );
      await admin.query("update weft.contacts set assignee=$1 where id=$2", [owner.id, contact]);
      expect((await request("export")).messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            whatsapp: expect.objectContaining({ sender: "1234567", opposed: false }),
          }),
        ]),
      );
      await admin.query("update weft.contacts set assignee=$1 where id=$2", [giulia.id, contact]);
      await preference("previous", "resume", 103, number);
      expect((await replyPrevious()).deliveryStatus).toBe("sent");
      expect(await opposed("u:opaque")).toBe(0);
      await whatsappManage(asGiulia, "oppose", { thread });
      await preference("opaque", "resume", 104, number);
      await expect(replyCross()).rejects.toThrow();
      expect(reply).toHaveBeenCalledTimes(2);
      await webhook({
        messages: [
          { ...event.messages[0], id: "wamid.no-phone", from: undefined, from_user_id: "opaque" },
        ],
      });
      const opaque = (await listConversationThreads(business, COMPANY, giulia)).rows.find(
        (r) => r.channelLabel === "WhatsApp 200" && r.contactId === null,
      );
      if (!opaque) throw Error("Missing opaque sender");
      await whatsappManage(asGiulia, "claim", { thread: opaque.id });
      await expect(
        sendConversationReply(business, COMPANY, giulia, {
          threadId: opaque.id,
          clientKey: "opposed-opaque",
          body: "test",
          whatsappTransport: transport,
        }),
      ).rejects.toThrow();
      const blocked = () =>
        sendConversationReply(business, COMPANY, giulia, {
          threadId: thread,
          body: "test",
          clientKey: "blocked-answer",
          whatsappTransport: transport,
        });
      await expect(blocked()).rejects.toThrow();
      await whatsappManage(scope, "save", { ...config, operators: [giulia.id] });
      await setPersonSites(business, COMPANY, owner, giulia.id, [torinoSiteId]);
      await webhook({ messages: [{ ...incoming, id: "wamid.pending" }] });
      expect(await whatsappManage(scope, "settings")).toMatchObject({ pending: 1 });
      media.mockClear();
      await collectWhatsAppMedia(jobs, COMPANY, media);
      expect(media).toHaveBeenCalledTimes(2);
      await webhook({ messages: [{ ...incoming, id: "wamid.quarantine" }] });
      await collectWhatsAppMedia(jobs, COMPANY, media);
      expect(
        (
          await admin.query(
            "select from weft.wa_events where payload->>'id'='wamid.quarantine' and media_bytes is not null",
          )
        ).rowCount,
      ).toBe(1);
      await revoke("wamid.quarantine");
      expect(
        (
          await admin.query(
            "select from weft.wa_events where payload->>'id'='wamid.quarantine' and media_bytes is not null",
          )
        ).rowCount,
      ).toBe(0);
      await setPersonSites(business, COMPANY, owner, giulia.id, [milanoSiteId]);
      await whatsappManage(scope, "save", config);
      expect(await whatsappManage(scope, "settings")).toMatchObject({ pending: 0 });
      expect(
        (await readConversationThread(business, COMPANY, giulia, thread))?.messages.find(
          (m) => m.externalId === "wamid.pending",
        )?.attachments,
      ).toHaveLength(1);
      expect(
        (
          await admin.query(
            "select count(*)::int as n from weft.wa_events where media_bytes is not null",
          )
        ).rows[0].n,
      ).toBe(0);
      expect(
        (await readConversationThread(business, COMPANY, giulia, thread))?.messages.filter(
          (m) => m.externalId === "wamid.pending",
        ),
      ).toHaveLength(1);
      await whatsappManage(scope, "save", { ...config, delegated: false });
      await expect(send("whatsapp.002")).rejects.toThrow();
      expect(transport).toHaveBeenCalledTimes(1);
      await admin.query("update weft.contacts set assignee=$1 where id=$2", [owner.id, contact]);
      expect((await request("export")).messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            whatsapp: expect.objectContaining({ sender: "1234567", opposed: true }),
          }),
        ]),
      );
      expect(await request("erase")).toMatchObject({ review: true });
      const { decidePurposeItem } = await import("../../src/rights.ts");
      // The owner decides what the plugin holds and does not declare.
      const undecided = await admin.query<{ id: string }>(
        `select i.id from weft.purpose_erasure_items i join weft.purpose_erasures e on e.id=i.erasure_id
          where e.subject_id=$1 and e.purpose='*' and i.outcome='review'`,
        [contact],
      );
      expect(undecided.rows.length).toBeGreaterThan(0);
      for (const { id } of undecided.rows)
        expect(await decidePurposeItem(business, COMPANY, owner, id, "erase", null)).toBe(true);
      expect(await request("resolve")).toMatchObject({ review: false });
      expect(
        (
          await admin.query(
            `select t.wa_peer,t.peer_phone,m.wa_media,m.wa_template,m.wa_parent,m.external_id,m.body
        from weft.conversation_threads t join weft.conversation_messages m on t.id=m.thread_id
        where t.id=$1 and (t.wa_peer is not null or t.peer_phone is not null or m.wa_media is not null
        or m.wa_template is not null or m.wa_parent is not null or m.external_id is not null or m.body<>'—')`,
            [thread],
          )
        ).rows,
      ).toEqual([]);
      expect(
        (
          await admin.query(
            "select from weft.wa_oppositions where company_id=$1 and identity_key=weft.wa_key($1,'p:1234567')",
            [COMPANY],
          )
        ).rowCount,
      ).toBe(1);
      expect(
        (
          await admin.query(
            "select from weft.wa_events where company_id=$1 and (payload is not null or external_id like 'wamid.%')",
            [COMPANY],
          )
        ).rowCount,
      ).toBe(0);
      await webhook({ messages: [{ type: "text", from: "1234567" }] });
      expect(await whatsappManage(scope, "settings")).toMatchObject({ unprocessed: 1 });
      expect(await whatsappManage({ ...scope, actor: giulia }, "export")).toBeNull();
      const entry = String(await whatsappManage(scope, "export"));
      expect(JSON.parse(Buffer.from(entry.slice(65), "base64").toString())).toMatchObject({
        from: "1234567",
      });
      expect(await whatsappManage(scope, "export", { after: entry.slice(0, 64) })).toBeNull();
      await webhook({ messages: [{ ...incoming, from: "9876543", id: "wamid.protected" }] });
      await revoke("wamid.protected", "9999999");
      expect(
        (
          await admin.query(
            "select wa_removed from weft.conversation_messages where external_id='wamid.protected'",
          )
        ).rows[0].wa_removed,
      ).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("isolates Web sessions and fences replay, opposition and limits", {
    timeout: 60000,
  }, async () => {
    vi.stubEnv("WEFT_VAULT_KEY", randomBytes(32).toString("hex"));
    vi.stubEnv("WEFT_OPENWA_ORIGIN", "https://bridge.example");
    try {
      const scope = { business, companyId: COMPANY, actor: owner };
      const web = "com.weft.whatsapp-web";
      expect((await installOfficialPlugin(business, COMPANY, owner, web)).answer).toBe("installed");
      const secrets = [randomUUID(), randomUUID()];
      const configs = ["sales", "support"].map((session, i) => ({
        session,
        phone: "1202555010" + i,
        label: session,
        site: milanoSiteId,
        operators: [owner.id, giulia.id],
        purpose: "archive",
        delegated: true,
        ack: true,
        risk: false,
        minute: 1,
        daily: null,
      }));
      await expect(
        saveWebLine(
          scope,
          { ...configs[0]!, ack: false },
          { apiKey: randomUUID(), secret: randomUUID() },
        ),
      ).rejects.toThrow();
      for (const [i, config] of configs.entries())
        await saveWebLine(scope, config, { apiKey: randomUUID(), secret: secrets[i]! });
      expect(await webLines(scope)).toHaveLength(2);
      expect((await connectedKinds()).filter((kind) => kind === "whatsapp_web")).toHaveLength(2);
      await expect(saveWebLine(scope, { ...configs[0]!, phone: "12025550199" })).rejects.toThrow();
      await expect(saveWebLine(scope, { ...configs[0]!, daily: 100 })).rejects.toThrow();
      await expect(saveWebLine(scope, { ...configs[0]!, minute: 0 })).rejects.toThrow();
      expect(await webLines({ ...scope, actor: giulia })).toBeNull();
      const lookup = vi.fn(async (_url: string) =>
        Response.json({ contactId: "7654@lid", phone: "12025550177" }),
      );
      const receive = (
        i: number,
        data: object,
        secret = secrets[i]!,
        event = "message.received",
      ) => {
        const sessionId = configs[i]!.session;
        const body = JSON.stringify({
          sessionId,
          event,
          data,
          idempotencyKey:
            JSON.stringify(data).length + "-" + String((data as { id: string }).id) + "-" + event,
        });
        return webLineWebhook(
          scope,
          new Request("https://example.test/api/connectors/openwa?session=" + sessionId, {
            method: "POST",
            body,
            headers: {
              "X-OpenWA-Signature":
                "sha256=" + createHmac("sha256", secret).update(body).digest("hex"),
            },
          }),
          lookup,
        );
      };
      const byMessage = async (id: string) =>
        (
          await admin.query(
            "select t.id,t.contact_id,t.web_conflict,t.web_reviewed,t.state,t.peer_phone from weft.conversation_threads t join weft.conversation_messages m on m.thread_id=t.id where m.external_id=$1",
            [id],
          )
        ).rows[0];
      const msg = {
        id: "in",
        from: "123456@lid",
        chatId: "123456@lid",
        fromMe: false,
        isGroup: false,
        body: "Hello",
        timestamp: Math.floor(Date.now() / 1000),
      };
      expect(
        await receive(
          0,
          { id: "pending", status: "pending", messageId: "waiting" },
          secrets[0],
          "message.ack",
        ),
      ).toBe(204);
      expect(await receive(0, { ...msg, id: "future", timestamp: msg.timestamp + 900 })).toBe(204);
      expect((await webLines(scope))?.find((l) => l.session === "sales")?.ignored).toBe(1);
      expect(await receive(0, { ...msg, body: "x".repeat(4 * 1024 * 1024) })).toBe(413);
      expect(await receive(0, msg, secrets[1])).toBe(403);
      for (const i of [0, 1, 0]) expect(await receive(i, msg)).toBe(204);
      const threads = (await listConversationThreads(business, COMPANY, owner)).rows.filter((t) =>
        t.lineKey.startsWith("web_"),
      );
      expect(threads).toHaveLength(2);
      const thread = threads.find((t) => t.channelLabel === "sales")!.id;
      await whatsappManage(scope, "claim", { thread });
      expect(
        (await readConversationThread(business, COMPANY, owner, thread))?.messages,
      ).toHaveLength(1);
      expect(await readConversationThread(business, COMPANY, luca, thread)).toBeNull();
      let count = 0;
      const send = (clientKey: string) =>
        sendConversationReply(business, COMPANY, owner, {
          threadId: thread,
          body: "Reply",
          clientKey,
          whatsappTransport: async (url, init) => {
            if (init.method === "GET")
              return Response.json({ id: "sales", phone: configs[0]!.phone, status: "ready" });
            count++;
            expect(url).toBe("https://bridge.example/api/sessions/sales/messages/send-text");
            throw Error("lost");
          },
        });
      await admin.query("update weft.conversation_messages set imported=true where thread_id=$1", [
        thread,
      ]);
      expect((await send("web.first")).deliveryStatus).toBe("failed");
      await admin.query("update weft.conversation_messages set imported=false where thread_id=$1", [
        thread,
      ]);
      expect((await send("web.once")).deliveryStatus).toBe("uncertain");
      expect((await send("web.once")).deduplicated).toBe(true);
      expect((await send("web.limit")).deliveryStatus).toBe("failed");
      expect(
        (
          await admin.query(
            "select web_failure from weft.conversation_messages where client_key='web.limit'",
          )
        ).rows[0].web_failure,
      ).toBe("limit");
      await saveWebLine(scope, { ...configs[0]!, minute: 5, daily: 1, risk: true });
      expect((await send("web.daily")).deliveryStatus).toBe("failed");
      expect(
        (
          await admin.query(
            "select web_failure from weft.conversation_messages where client_key='web.daily'",
          )
        ).rows[0].web_failure,
      ).toBe("limit");
      await saveWebLine(scope, { ...configs[0]!, minute: 5 });
      await expect(controlWebLine({ ...scope, actor: giulia }, "sales", "qr")).rejects.toThrow();
      await setPersonSites(business, COMPANY, owner, owner.id, [torinoSiteId]);
      const otherSite = vi.fn(async () => Response.json({}));
      await expect(controlWebLine(scope, "sales", "qr", otherSite)).rejects.toThrow();
      expect(otherSite).not.toHaveBeenCalled();
      await setPersonSites(business, COMPANY, owner, owner.id, [milanoSiteId, torinoSiteId]);
      await admin.query(
        "update weft.wa_lines set web_since=now()-interval '10 days' where account='web:support'",
      );
      const ready = async () =>
        (await admin.query("select web_ready from weft.wa_lines where account='web:support'"))
          .rows[0].web_ready;
      expect(await ready()).toBeNull();
      const calls: string[] = [];
      await controlWebLine(scope, "support", "start", async (url) => {
        calls.push(url);
        return Response.json({ id: "support", phone: configs[1]!.phone, status: "ready" });
      });
      expect(calls).toEqual(["https://bridge.example/api/sessions/support/start"]);
      expect(await ready()).toBeInstanceOf(Date);
      const since = await ready();
      for (const action of ["qr", "logout", "status"] as const)
        await controlWebLine(scope, "support", action, async () =>
          Response.json({
            id: "support",
            phone: configs[1]!.phone,
            status: action === "qr" ? "qr_ready" : "ready",
            qrCode: "data:image/png;base64,ZmFrZQ==",
          }),
        );
      expect(await ready()).toEqual(since);
      const audits = async () =>
        (
          await admin.query(
            "select body->>'operation' as op from weft.audit_content where body?'operation'",
          )
        ).rows.map((r) => r.op);
      expect(await audits()).toEqual(
        expect.arrayContaining(["warningAccepted", "start", "logout", "qr"]),
      );
      const official = "com.weft.whatsapp-business";
      if (!(await admin.query("select from weft.plugins where plugin_id=$1", [official])).rowCount)
        await installOfficialPlugin(business, COMPANY, owner, official);
      expect(await changePlugin(business, COMPANY, owner, "disable", official)).toMatchObject({
        answer: "disabled",
      });
      expect(await readConversationThread(business, COMPANY, owner, thread)).toBeTruthy();
      await whatsappManage(scope, "release", { thread });
      await whatsappManage(scope, "claim", { thread });
      expect(await changePlugin(business, COMPANY, owner, "enable", official)).toMatchObject({
        answer: "enabled",
      });
      expect(await changePlugin(business, COMPANY, owner, "disable", web)).toMatchObject({
        answer: "disabled",
      });
      expect(await readConversationThread(business, COMPANY, owner, thread)).toBeNull();
      expect(await whatsappManage(scope, "settings")).toBeTruthy();
      expect(await changePlugin(business, COMPANY, owner, "enable", web)).toMatchObject({
        answer: "enabled",
      });
      expect(await readConversationThread(business, COMPANY, owner, thread)).toBeTruthy();
      const number = "12025550155";
      const contact = await createContact(business, COMPANY, giulia, {
        kind: "person",
        name: "Example",
        siteId: milanoSiteId,
        source: "website",
        phone: "+" + number,
      });
      await admin.query("update weft.contacts set assignee=$1 where id=$2", [owner.id, contact]);
      await expect(
        whatsappManage(scope, "link", { thread, phone: number, target: contact }),
      ).rejects.toThrow();
      await admin.query("update weft.contacts set assignee=$1 where id=$2", [giulia.id, contact]);
      const failedId = (
        await admin.query("select id from weft.conversation_messages where client_key='web.limit'")
      ).rows[0].id;
      await admin.query(
        "update weft.conversation_messages set delivery_status='queued' where id=$1",
        [failedId],
      );
      await asViewer(business, COMPANY, owner, async (c) => {
        await c.query("select weft.wa_dispatch('reject',$1,'{}')", [failedId]);
      });
      expect(
        (
          await admin.query("select delivery_status from weft.conversation_messages where id=$1", [
            failedId,
          ])
        ).rows[0].delivery_status,
      ).toBe("queued");
      await asViewer(business, COMPANY, owner, async (c) => {
        await c.query("select weft.web_send('claim',$1,$2)", [failedId, { version: randomUUID() }]);
      });
      expect(
        (
          await admin.query("select delivery_status from weft.conversation_messages where id=$1", [
            failedId,
          ])
        ).rows[0].delivery_status,
      ).toBe("failed");
      await receive(0, {
        ...msg,
        id: "verified",
        from: number + "@c.us",
        chatId: number + "@c.us",
        media: {
          filename: "example.pdf",
          data: Buffer.from("%PDF-1.4 example").toString("base64"),
        },
      });
      const verified = (await listConversationThreads(business, COMPANY, giulia)).rows.find(
        (row) => row.contactId === contact,
      )!.id;
      expect(
        (await readConversationThread(business, COMPANY, giulia, verified))?.messages[0]
          ?.attachments,
      ).toHaveLength(1);
      await admin.query(
        "update weft.conversation_threads set wa_last=now()-interval '25 hours' where id=$1",
        [verified],
      );
      await addContactActivity(business, COMPANY, giulia, contact, {
        kind: "meeting",
        title: "Do not send",
        localTime: "2054-03-30T10:00",
        assignee: null,
      });
      const anchor = (
        await admin.query("select id,scheduled_at from weft.activities where contact_id=$1", [
          contact,
        ])
      ).rows[0];
      const reminder = {
        kind: "activity",
        id: anchor.id,
        site: milanoSiteId,
        at: anchor.scheduled_at.toISOString(),
        locale: "it",
      } as const;
      const operator = { ...scope, actor: giulia };
      const sent: string[] = [];
      const transport = async (_url: string, init: RequestInit) => {
        if (init.method === "GET")
          return Response.json({ id: "sales", phone: configs[0]!.phone, status: "ready" });
        sent.push(JSON.parse(String(init.body)).text);
        await receive(
          0,
          { id: "service", messageId: "service", status: "read" },
          secrets[0],
          "message.ack",
        );
        return Response.json({ messageId: "service", timestamp: msg.timestamp }, { status: 201 });
      };
      expect(await sendAppointmentReminder(operator, verified, reminder, transport)).toBeNull();
      const evidence = {
        state: "web.state",
        proof: "web.proof",
        purposes: ["archive"],
        fields: { purpose: "use", proofRef: "proof", revoked: "withdrawn", revokedAt: "when" },
      };
      const plugin = (
        await admin.query(
          "update weft.plugins set manifest=jsonb_set(manifest,'{data,consentEvidence}',$2) where company_id=$1 and plugin_id='com.weft.conversations' returning id",
          [COMPANY, evidence],
        )
      ).rows[0].id;
      for (const resource of ["web.proof", "web.state"]) {
        const record = (
          await admin.query(
            "insert into weft.plugin_company_records(company_id,plugin,resource,record_key,label,value) values($1,$2,$3,$3,'evidence',$4) returning id",
            [COMPANY, plugin, resource, { use: "archive", withdrawn: false, proof: "web.proof" }],
          )
        ).rows[0].id;
        await admin.query(
          "insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted) values($1,'plugin',$2,$3,'whatsapp','uncertain',true)",
          [COMPANY, record, contact],
        );
      }

      try {
        expect(
          await sendAppointmentReminder(
            operator,
            verified,
            { ...reminder, site: torinoSiteId },
            transport,
          ),
        ).toBeNull();
        expect(
          await sendAppointmentReminder(
            operator,
            verified,
            { ...reminder, at: "2055-01-01T10:00:00Z" },
            transport,
          ),
        ).toBeNull();
        await admin.query(
          "insert into weft.consent_refusals(company_id,plugin,purpose,subject,decided_at,version) values($1,$2,'archive',$3,now(),'1')",
          [COMPANY, plugin, contact],
        );
        expect(await sendAppointmentReminder(operator, verified, reminder, transport)).toBeNull();
        await admin.query(
          "delete from weft.consent_refusals where company_id=$1 and plugin=$2 and subject=$3",
          [COMPANY, plugin, contact],
        );
        expect(await sendAppointmentReminder(operator, verified, reminder, transport)).toBe("sent");
        expect(sent).toEqual([
          "Promemoria appuntamento presso Bottega Esempio (Milano) il 30/03/2054 10:00.",
        ]);
        expect(await sendAppointmentReminder(operator, verified, reminder, transport)).toBeNull();
        expect(
          (
            await admin.query(
              "select delivery_status from weft.conversation_messages where external_id='service'",
            )
          ).rows[0].delivery_status,
        ).toBe("read");
        const later = "2054-03-31T08:00:00Z";
        await moveMeeting(anchor.id, later);
        const identity = { ...msg, from: "22222@lid", chatId: "22222@lid", senderPhone: number };
        await receive(0, { ...identity, id: "original-person" });
        // A phone-only history and the current privacy ID are not evidence of reuse.
        expect(await byMessage("original-person")).toMatchObject({
          contact_id: contact,
          web_conflict: false,
        });
        await admin.query(
          "update weft.conversation_threads set state='archived',archived_at=now() where id=(select thread_id from weft.conversation_messages where external_id='original-person')",
        );
        await receive(0, {
          ...identity,
          from: "33333@lid",
          chatId: "33333@lid",
          id: "possible-reuse",
          body: "Before correction",
        });
        const pending = await byMessage("possible-reuse");
        expect(pending).toMatchObject({ contact_id: null, web_conflict: true });
        expect(
          await sendAppointmentReminder(operator, verified, { ...reminder, at: later }, transport),
        ).toBeNull();
        await whatsappManage(scope, "resolve", { thread: pending.id, target: contact });
        expect(
          await sendAppointmentReminder(
            operator,
            verified,
            { ...reminder, at: later, locale: "en" },
            async (url, init) => {
              await moveMeeting(anchor.id, "2054-04-01T08:00:00Z");
              return transport(url, init);
            },
          ),
        ).toBe("failed");
        const revised = { ...reminder, at: "2054-04-01T08:00:00Z" };
        // Observe cleanup before claim can independently reject a stale reminder.
        const staged = () =>
          admin
            .query(
              "select delivery_status,web_failure from weft.conversation_messages where thread_id=$1 and web_appointment is not null",
              [pending.id],
            )
            .then((r) => r.rows);
        let before: Awaited<ReturnType<typeof staged>> | undefined;
        let after: Awaited<ReturnType<typeof staged>> | undefined;
        let corrected = "";
        expect(
          await sendAppointmentReminder(operator, pending.id, revised, async (url, init) => {
            before = await staged();
            corrected = String(await whatsappManage(scope, "resolve", { thread: pending.id }));
            after = await staged();
            return transport(url, init);
          }),
        ).toBe("failed");
        expect(before).toEqual([{ delivery_status: "queued", web_failure: null }]);
        expect(after).toEqual([{ delivery_status: "failed", web_failure: "blocked" }]);
        expect(corrected).not.toBe(pending.id);
        expect(await byMessage("possible-reuse")).toMatchObject({
          contact_id: contact,
          state: "archived",
        });
        await moveMeeting(anchor.id, "2054-04-02T08:00:00Z");
        const restored = { ...revised, at: "2054-04-02T08:00:00Z" };
        expect(await sendAppointmentReminder(operator, pending.id, restored, transport)).toBeNull();
        expect(sent).toHaveLength(1);
        await whatsappManage(scope, "resolve", { thread: corrected, target: contact });
        await receive(0, {
          ...identity,
          from: "33333@lid",
          chatId: "33333@lid",
          id: "restored-in",
          body: "After correction",
        });
        expect(await byMessage("restored-in")).toMatchObject({
          id: corrected,
          contact_id: contact,
        });
        expect(
          await sendAppointmentReminder(operator, corrected, restored, async (_url, init) =>
            init.method === "GET"
              ? Response.json({ id: "sales", phone: configs[0]!.phone, status: "ready" })
              : Response.json({ messageId: "restored" }, { status: 201 }),
          ),
        ).toBe("sent");
        // Even a still-eligible thread for this number must wait for the merge review.
        const alternate = await createContact(business, COMPANY, giulia, {
          kind: "person",
          name: "Alternate",
          siteId: milanoSiteId,
          source: "website",
        });
        await admin.query(
          "insert into weft.contact_channels(company_id,contact_id,kind,value) values($1,$2,'phone',$3)",
          [COMPANY, alternate, "+" + number],
        );
        const rerouted = await whatsappManage(scope, "resolve", {
          thread: corrected,
          target: alternate,
        });
        expect(rerouted).not.toBe(corrected);
        await mergeContacts(business, COMPANY, owner, contact, alternate);
        const hold = (
          await admin.query(
            "select id from weft.conversation_threads where peer_phone=$1 and state='open' and web_conflict and contact_id is null",
            [number],
          )
        ).rows[0];
        expect(hold).toBeDefined();
        await moveMeeting(anchor.id, "2054-04-03T08:00:00Z");
        const next = { ...restored, at: "2054-04-03T08:00:00Z" };
        expect(await sendAppointmentReminder(operator, verified, next, transport)).toBeNull();
        await unmergeContacts(business, COMPANY, owner, contact, alternate);
        expect(await sendAppointmentReminder(operator, verified, next, transport)).toBeNull();
        await whatsappManage(operator, "resolve", { thread: hold.id, target: contact });
        expect(
          await sendAppointmentReminder(operator, verified, next, async (_url, init) =>
            init.method === "GET"
              ? Response.json({ id: "sales", phone: configs[0]!.phone, status: "ready" })
              : Response.json({ messageId: "after-review" }, { status: 201 }),
          ),
        ).toBe("sent");
        await admin.query("delete from weft.contact_channels where contact_id=$1", [alternate]);
      } finally {
        await admin.query(
          "update weft.plugins set manifest=manifest#-'{data,consentEvidence}' where id=$1",
          [plugin],
        );
      }
      // Two contacts for the same privacy ID require review. Other chats remain usable.
      const former = await createContact(business, COMPANY, giulia, {
        kind: "person",
        name: "Other",
        siteId: milanoSiteId,
        source: "website",
        phone: "+12025550157",
      });
      await saveWebLine(scope, { ...configs[0]!, minute: 20 });
      const opaque = { ...msg, from: "98765@lid", chatId: "98765@lid" };
      await receive(0, { ...opaque, id: "known", senderPhone: "12025550157" });
      await receive(0, { ...opaque, id: "conflict", senderPhone: number });
      expect((await webLines(scope))?.find((row) => row.session === "sales")?.conflict).toBe(true);
      const known = (await listConversationThreads(business, COMPANY, giulia)).rows.find(
        (row) => row.contactId === former,
      )!;
      expect(
        (
          await sendConversationReply(business, COMPANY, giulia, {
            threadId: known.id,
            clientKey: "web.conflict",
            body: "Reply",
            whatsappTransport: transport,
          })
        ).deliveryStatus,
      ).toBe("failed");
      expect((await send("web.unrelated")).deliveryStatus).toBe("uncertain");
      const review = (await byMessage("conflict")).id;
      expect(
        (await readConversationThread(business, COMPANY, owner, review))?.queue?.conflict,
      ).toBe(true);
      await expect(
        whatsappManage({ ...scope, actor: luca }, "resolve", { thread: review }),
      ).rejects.toThrow();
      await expect(whatsappManage(operator, "resolve", { thread: known.id })).rejects.toThrow();
      await whatsappManage(scope, "resolve", { thread: review });
      expect(await whatsappManage(scope, "resolve", { thread: review })).toBe(review);
      await receive(0, { ...opaque, id: "reviewed", senderPhone: number });
      expect(await byMessage("reviewed")).toMatchObject({ contact_id: null, web_conflict: false });
      const other = await createContact(business, COMPANY, giulia, {
        kind: "person",
        name: "Original",
        siteId: milanoSiteId,
        source: "website",
        phone: "+12025550156",
      });
      const identified = {
        ...msg,
        from: "55555@lid",
        chatId: "55555@lid",
        senderPhone: "12025550156",
      };
      await receive(0, { ...identified, id: "before-merge" });
      expect((await byMessage("before-merge")).contact_id).toBe(other);
      const survivor = await createContact(business, COMPANY, giulia, {
        kind: "person",
        name: "Survivor",
        siteId: milanoSiteId,
        source: "website",
      });
      await mergeContacts(business, COMPANY, owner, survivor, other);
      await receive(0, { ...identified, id: "after-merge" });
      expect(await byMessage("after-merge")).toMatchObject({
        contact_id: survivor,
        web_conflict: false,
      });
      const duplicate = await createContact(business, COMPANY, giulia, {
        kind: "person",
        name: "Duplicate",
        siteId: milanoSiteId,
        source: "website",
      });
      await admin.query(
        "insert into weft.contact_channels(company_id,contact_id,kind,value) values($1,$2,'phone','+12025550156')",
        [COMPANY, duplicate],
      );
      await receive(0, { ...identified, id: "duplicate" });
      const multiple = await byMessage("duplicate");
      expect(multiple).toMatchObject({ contact_id: null, web_conflict: false });
      await whatsappManage(scope, "claim", { thread: multiple.id });
      expect(
        (
          await sendConversationReply(business, COMPANY, owner, {
            threadId: multiple.id,
            body: "Reply",
            clientKey: "web.duplicate",
            whatsappTransport: async (_url, init) =>
              init.method === "GET"
                ? Response.json({ id: "sales", phone: configs[0]!.phone, status: "ready" })
                : Response.json({ messageId: "dup-response" }, { status: 201 }),
          })
        ).deliveryStatus,
      ).toBe("sent");
      await admin.query("delete from weft.contact_channels where contact_id=$1", [duplicate]);
      const recycled = { ...identified, from: "55556@lid", chatId: "55556@lid" };
      await receive(0, { ...recycled, id: "recycled", body: "STOP" });
      const held = await byMessage("recycled");
      expect(held).toMatchObject({ contact_id: null, web_conflict: true });
      await whatsappManage(operator, "resolve", { thread: held.id, target: survivor });
      await receive(0, { ...recycled, id: "confirmed-again" });
      expect(await byMessage("confirmed-again")).toMatchObject({
        contact_id: survivor,
        web_conflict: false,
      });
      expect(await byMessage("recycled")).toMatchObject({
        contact_id: survivor,
        web_conflict: false,
      });
      const fresh = await whatsappManage(scope, "resolve", { thread: held.id });
      await whatsappManage(operator, "resolve", { thread: fresh, target: survivor });
      expect(await audits()).toEqual(expect.arrayContaining(["confirmed", "unlinked"]));
      for (const key of ["p:12025550156", "u:55555@lid", "u:55556@lid"]) {
        expect(
          (await admin.query("select weft.wa_opposed($1,$2) as stopped", [COMPANY, key])).rows[0]
            .stopped,
        ).toBe(true);
      }
      await receive(0, {
        ...msg,
        id: "lookup",
        from: "7654@lid",
        chatId: "7654@lid",
        body: "STOP",
      });
      expect(lookup.mock.calls[0]?.[0]).toBe(
        "https://bridge.example/api/sessions/sales/contacts/7654%40lid/phone",
      );
      expect((await byMessage("lookup")).peer_phone).toBe("12025550177");
      await saveWebLine(scope, { ...configs[0]!, minute: 20 });
      await sendConversationReply(business, COMPANY, owner, {
        threadId: thread,
        body: "Reply",
        clientKey: "web.remote",
        whatsappTransport: async (_url, init) =>
          init.method === "GET"
            ? Response.json({ id: "sales", phone: configs[0]!.phone, status: "ready" })
            : new Response(null, { status: 429 }),
      });
      expect(
        (
          await admin.query(
            "select delivery_status,web_failure from weft.conversation_messages where client_key='web.remote'",
          )
        ).rows[0],
      ).toMatchObject({ delivery_status: "failed", web_failure: "limit" });
      // The first sender arrived before the contact existed.
      const sales = (await readRoles(business, COMPANY, owner)).find(
        (r) => r.readyKey === "sales",
      )!;
      const sellerId = await createPerson(
        business,
        COMPANY,
        owner,
        { name: "Alex", email: "alex-web@example.test" },
        async () => "scrypt:alex",
      );
      await setPersonRoles(business, COMPANY, owner, sellerId, [sales.id]);
      await setPersonSites(business, COMPANY, owner, sellerId, [milanoSiteId]);
      const seller: WebActor = {
        kind: "user",
        id: sellerId,
        credential: { kind: "web", session: await openFullSession(database, sellerId) },
      };
      const asSeller = { ...scope, actor: seller };
      await saveWebLine(scope, {
        ...configs[0]!,
        operators: [owner.id, giulia.id, sellerId],
        minute: 30,
      });
      const deliverId = async (id: string, lid: string, senderPhone: string) => {
        await receive(0, { ...msg, id, from: lid + "@lid", chatId: lid + "@lid", senderPhone });
        return byMessage(id);
      };
      const recycledPhone = "12025550161";
      const first = await deliverId("early", "81011", recycledPhone);
      expect(first).toMatchObject({ contact_id: null, web_conflict: false });
      await expect(whatsappManage(scope, "resolve", { thread: first.id })).rejects.toThrow();
      const createPeer = (actor: WebActor, phone: string, siteId = milanoSiteId) =>
        createContact(business, COMPANY, actor, {
          kind: "person",
          name: "Peer " + phone,
          siteId,
          source: "website",
          phone: "+" + phone,
        });
      const candidate = await createPeer(seller, recycledPhone);
      const second = await deliverId("following", "81012", recycledPhone);
      expect(second).toMatchObject({ contact_id: null, web_conflict: true });
      await whatsappManage(asSeller, "claim", { thread: second.id });
      await expect(whatsappManage(asSeller, "resolve", { thread: second.id })).rejects.toThrow();
      await expect(
        whatsappManage(asSeller, "link", { thread: second.id, target: candidate }),
      ).rejects.toThrow();
      // A claim does not authorize an operator to override a manager's non-link.
      await whatsappManage(operator, "resolve", { thread: second.id });
      expect(
        (await readConversationThread(business, COMPANY, seller, second.id))?.queue,
      ).toMatchObject({ reviewed: true, mine: true, linked: false, contacts: [] });
      await expect(
        whatsappManage(asSeller, "link", { thread: second.id, target: candidate }),
      ).rejects.toThrow();
      await expect(
        whatsappManage(asSeller, "resolve", { thread: second.id, target: candidate }),
      ).rejects.toThrow();
      expect(await deliverId("after-decision", "81012", recycledPhone)).toMatchObject({
        id: second.id,
        contact_id: null,
      });
      await whatsappManage(operator, "assign", { thread: second.id, target: giulia.id });
      expect(await byMessage("following")).toMatchObject({ contact_id: null });
      await whatsappManage(operator, "assign", { thread: second.id, target: sellerId });
      // The owner has access to both sites and is in the queue, but this contact belongs to the other site.
      const outside = await createPeer(owner, recycledPhone, torinoSiteId);
      expect(
        (await readConversationThread(business, COMPANY, owner, second.id))?.queue?.contacts.map(
          (c) => c.id,
        ),
      ).toEqual([candidate]);
      await expect(
        whatsappManage(scope, "resolve", { thread: second.id, target: outside }),
      ).rejects.toThrow();
      await whatsappManage(operator, "assign", { thread: second.id, target: giulia.id });
      expect(await readConversationThread(business, COMPANY, seller, second.id)).toBeNull();
      await whatsappManage(scope, "resolve", { thread: second.id, target: candidate });
      expect(await byMessage("following")).toMatchObject({
        contact_id: candidate,
        web_conflict: false,
      });

      expect(await readConversationThread(business, COMPANY, giulia, second.id)).toBeNull();
      expect(await webReviews(operator)).toContainEqual(
        expect.objectContaining({
          thread: second.id,
          contacts: [expect.objectContaining({ id: candidate })],
        }),
      );
      expect(await webReviews(asSeller)).toEqual([]);
      expect(await webReviews({ ...scope, actor: luca })).toEqual([]);
      await expect(
        whatsappManage({ ...scope, actor: luca }, "resolve", { thread: second.id }),
      ).rejects.toThrow();
      await expect(whatsappManage(asSeller, "resolve", { thread: second.id })).rejects.toThrow();
      expect(await deliverId("after-confirm", "81012", recycledPhone)).toMatchObject({
        id: second.id,
        contact_id: candidate,
      });
      const decisions = async (id: string) =>
        (
          await admin.query(
            "select body->>'operation' as op from weft.audit_content where body->>'target'=$1 and body?'operation'",
            [id],
          )
        ).rows
          .map((r) => r.op)
          .sort();
      const subjects = async () =>
        (
          await admin.query(
            "select distinct subject_id from weft.record_subjects s join weft.conversation_messages m on s.record_id=m.id where m.thread_id=$1 and s.kind='conversation_message'",
            [second.id],
          )
        ).rows.map((r) => r.subject_id);
      const history = async (actor: WebActor, id: string) =>
        (await readConversationThread(business, COMPANY, actor, id))?.messages.map(
          (m) => m.externalId,
        );
      // A confirmation can assign existing queue history, just like queue assignment.
      expect(await history(seller, second.id)).toEqual(
        expect.arrayContaining(["following", "after-decision", "after-confirm"]),
      );
      expect(await subjects()).toEqual([candidate]);
      expect(
        await whatsappManage(operator, "resolve", { thread: second.id, target: candidate }),
      ).toBe(second.id);
      // Correct while a reply waits for the bridge. No POST may leave the archive.
      let replacement = "";
      const correct = vi.fn(async () => {
        replacement = String(await whatsappManage(operator, "resolve", { thread: second.id }));
        return Response.json({ id: "sales", phone: configs[0]!.phone, status: "ready" });
      });
      expect(
        (
          await sendConversationReply(business, COMPANY, seller, {
            threadId: second.id,
            clientKey: "web.correct",
            body: "Private reply",
            whatsappTransport: correct,
          })
        ).deliveryStatus,
      ).toBe("failed");
      expect(correct).toHaveBeenCalledTimes(1);
      expect(replacement).not.toBe(second.id);
      expect(await subjects()).toEqual([candidate]);
      expect(await byMessage("after-confirm")).toMatchObject({
        state: "archived",
        contact_id: candidate,
      });
      expect(await history(giulia, second.id)).toBeUndefined();
      expect(await history(seller, second.id)).toContain("after-confirm");
      expect(await history(giulia, replacement)).toEqual([]);
      await expect(whatsappManage(operator, "resolve", { thread: second.id })).rejects.toThrow();
      expect(await deliverId("corrected", "81012", recycledPhone)).toMatchObject({
        id: replacement,
        contact_id: null,
        web_reviewed: true,
        web_conflict: false,
      });
      expect(await history(giulia, replacement)).toEqual(["corrected"]);
      await whatsappManage(asSeller, "claim", { thread: replacement });
      await expect(
        whatsappManage(asSeller, "link", { thread: replacement, target: candidate }),
      ).rejects.toThrow();
      await whatsappManage(scope, "resolve", { thread: replacement, target: candidate });
      expect(await history(seller, replacement)).toEqual(["corrected"]);
      expect(await decisions(second.id)).toEqual(["confirmed", "confirmed", "unlinked"]);
      expect(await decisions(replacement)).toEqual(["confirmed", "unlinked"]);
      // A direct correction to a different assignee is also a fresh conversation.
      const reassigned = await createPeer(giulia, recycledPhone);
      const direct = String(
        await whatsappManage(operator, "resolve", { thread: replacement, target: reassigned }),
      );
      expect(direct).not.toBe(replacement);
      expect(await history(giulia, replacement)).toBeUndefined();
      expect(await history(giulia, direct)).toEqual([]);
      expect(await deliverId("direct", "81012", recycledPhone)).toMatchObject({
        id: direct,
        contact_id: reassigned,
      });
      expect(await history(giulia, direct)).toEqual(["direct"]);
      await expect(
        whatsappManage(operator, "join", { thread: direct, target: replacement }),
      ).rejects.toThrow();

      // Merging into the new assignee's contact cannot recover the old messages.
      await mergeContacts(business, COMPANY, owner, reassigned, candidate);
      expect(await history(giulia, second.id)).toBeUndefined();
      expect(await history(giulia, replacement)).toBeUndefined();
      expect(await history(giulia, direct)).toEqual(["direct"]);
      await unmergeContacts(business, COMPANY, owner, reassigned, candidate);
      expect(await history(seller, second.id)).toContain("after-confirm");

      // An operator may merge, but only a reviewer can resume this pair.
      const mergePhone = "12025550165";
      const chosen = await createPeer(seller, mergePhone);
      await deliverId("merge-first", "81015", mergePhone);
      const decided = await deliverId("merge-second", "81016", mergePhone);
      await whatsappManage(operator, "resolve", { thread: decided.id, target: chosen });
      const destination = (name: string) =>
        createContact(business, COMPANY, seller, {
          kind: "person",
          name,
          siteId: milanoSiteId,
          source: "website",
        });
      const middle = await destination("Middle");
      const last = await destination("Last");
      const pendingMerge = async () => {
        const rows = (
          await admin.query(
            "select id,contact_id,web_conflict,web_reviewed from weft.conversation_threads where wa_peer='u:81016@lid' and state='open'",
          )
        ).rows;
        expect(rows).toEqual([
          { id: expect.any(String), contact_id: null, web_conflict: true, web_reviewed: false },
        ]);
        return rows[0].id;
      };
      await mergeContacts(business, COMPANY, seller, middle, chosen);
      const pendingId = await pendingMerge();
      expect(await decisions(pendingId)).toEqual(["mergeReview"]);
      expect(await history(giulia, decided.id)).toBeUndefined();
      expect(await history(giulia, pendingId)).toEqual([]);
      await mergeContacts(business, COMPANY, seller, last, middle);
      expect(await pendingMerge()).toBe(pendingId);
      expect(await deliverId("merge-chain", "81016", mergePhone)).toMatchObject({
        id: pendingId,
        contact_id: null,
        web_conflict: true,
      });
      await unmergeContacts(business, COMPANY, seller, last, middle);
      expect(await pendingMerge()).toBe(pendingId);
      await expect(
        whatsappManage(asSeller, "resolve", { thread: pendingId, target: middle }),
      ).rejects.toThrow();
      await whatsappManage(operator, "resolve", { thread: pendingId, target: middle });
      expect(await deliverId("merge-confirm", "81016", mergePhone)).toMatchObject({
        id: pendingId,
        contact_id: middle,
        web_conflict: false,
      });
      // Undo returns the phone to the original contact after the new decision.
      await unmergeContacts(business, COMPANY, seller, middle, chosen);
      const undoId = await pendingMerge();
      expect(undoId).not.toBe(pendingId);
      expect(await decisions(undoId)).toEqual(["unmergeReview"]);
      await whatsappManage(scope, "resolve", { thread: undoId, target: chosen });
      expect(await deliverId("undo-confirm", "81016", mergePhone)).toMatchObject({
        id: undoId,
        contact_id: chosen,
        web_conflict: false,
      });
      // A number conflict may already have opened review before the merge.
      await admin.query("delete from weft.contact_channels where contact_id=$1", [chosen]);
      const newPeer = await createPeer(seller, mergePhone);
      await receive(0, {
        ...msg,
        id: "stop-before-merge",
        from: "81016@lid",
        chatId: "81016@lid",
        senderPhone: mergePhone,
        body: "STOP",
      });
      const heldAgain = await byMessage("stop-before-merge");
      expect(heldAgain).toMatchObject({ contact_id: null, web_conflict: true });
      await mergeContacts(business, COMPANY, seller, middle, chosen);
      expect(await pendingMerge()).toBe(heldAgain.id);
      await whatsappManage(operator, "resolve", { thread: heldAgain.id, target: newPeer });
      expect(await deliverId("after-stop", "81016", mergePhone)).toMatchObject({
        id: heldAgain.id,
        contact_id: newPeer,
        web_conflict: false,
      });
      for (const key of ["p:" + mergePhone, "u:81015@lid", "u:81016@lid"]) {
        expect(
          (await admin.query("select weft.wa_opposed($1,$2) as stopped", [COMPANY, key])).rows[0]
            .stopped,
        ).toBe(true);
      }
      // Leaving a reassigned phone unlinked must not approve a later privacy ID.
      const movedPhone = "12025550164";
      const previous = await createPeer(giulia, movedPhone);
      await deliverId("previous", "81013", movedPhone);
      await admin.query("delete from weft.contact_channels where contact_id=$1", [previous]);
      const current = await createPeer(giulia, movedPhone);
      const changed = await deliverId("changed", "81013", movedPhone);
      expect(changed).toMatchObject({ contact_id: null, web_conflict: true });
      await whatsappManage(operator, "resolve", { thread: changed.id });
      expect(await byMessage("changed")).toMatchObject({ contact_id: null, web_conflict: false });
      const nextOwner = await deliverId("next-owner", "81014", movedPhone);
      expect(nextOwner).toMatchObject({ contact_id: null, web_conflict: true });
      await whatsappManage(operator, "resolve", { thread: nextOwner.id, target: current });
      expect((await byMessage("next-owner")).contact_id).toBe(current);

      for (const archived of [true, false]) {
        const phone = archived ? "12025550162" : "12025550163";
        const old = await deliverId("old-" + phone, archived ? "82011" : "83011", phone);
        await admin.query(
          "update weft.conversation_threads set state='archived',archived_at=now() where id=$1",
          [old.id],
        );
        if (!archived) {
          await admin.query("delete from weft.conversation_alerts where thread_id=$1", [old.id]);
          await admin.query("delete from weft.conversation_messages where thread_id=$1", [old.id]);
          await admin.query("delete from weft.conversation_threads where id=$1", [old.id]);
        }
        const target = await createPeer(giulia, phone);
        const next = await deliverId("next-" + phone, archived ? "82012" : "83012", phone);
        expect(next).toMatchObject({ contact_id: null, web_conflict: true });
        await whatsappManage(operator, "resolve", { thread: next.id, target });
        expect(await byMessage("next-" + phone)).toMatchObject({
          contact_id: target,
          web_conflict: false,
        });
      }

      // A late first connection still starts at twenty, independently of the minute budget.
      await saveWebLine(scope, { ...configs[1]!, minute: 30 });
      const supportThread = threads.find((t) => t.channelLabel === "support")!.id;
      await whatsappManage(scope, "claim", { thread: supportThread });
      const attempt = async (i: number) =>
        sendConversationReply(business, COMPANY, owner, {
          threadId: supportThread,
          clientKey: "web.warm." + i,
          body: "Reply",
          whatsappTransport: async (_url, init) =>
            init.method === "GET"
              ? Response.json({ id: "support", phone: configs[1]!.phone, status: "ready" })
              : Response.json({ messageId: "warm-" + i }, { status: 201 }),
        });
      await admin.query("update weft.wa_lines set web_ready=null where account='web:support'");
      expect((await attempt(1)).deliveryStatus).toBe("sent");
      expect(await ready()).toBeInstanceOf(Date);
      for (let i = 2; i <= 20; i++) expect((await attempt(i)).deliveryStatus).toBe("sent");
      expect((await attempt(21)).deliveryStatus).toBe("failed");
      expect(
        (
          await admin.query(
            "select web_failure from weft.conversation_messages where client_key='web.warm.21'",
          )
        ).rows[0].web_failure,
      ).toBe("limit");
      await receive(1, { ...msg, id: "stop", body: "STOP" });
      expect((await send("web.blocked")).deliveryStatus).toBe("failed");
      await receive(1, { ...msg, id: "resolve", senderPhone: number });
      await admin.query("update weft.conversation_threads set wa_last=now() where id=$1", [
        verified,
      ]);
      expect(
        (
          await sendConversationReply(business, COMPANY, giulia, {
            threadId: verified,
            clientKey: "web.related",
            body: "Reply",
            whatsappTransport: transport,
          })
        ).deliveryStatus,
      ).toBe("failed");
      await receive(0, { ...msg, id: "remove", revokedId: "later" }, secrets[0], "message.revoked");
      await receive(0, { ...msg, id: "later", body: "removed text" });
      expect(
        (
          await admin.query(
            "select wa_removed from weft.conversation_messages where external_id='later'",
          )
        ).rows[0].wa_removed,
      ).toBe(true);
      expect(count).toBe(2);
      await admin.query("delete from weft.record_subjects where kind='plugin' and subject_id=$1", [
        contact,
      ]);
      await admin.query("update weft.contacts set assignee=$1 where id=$2", [owner.id, contact]);
      const erase = async (op: string) =>
        asViewer(
          business,
          COMPANY,
          owner,
          async (c) =>
            (await c.query("select weft.person_request($1,$2) as result", [contact, op])).rows[0]
              .result,
        );
      expect((await erase("export")).messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ body: "Before correction" }),
          expect.objectContaining({ body: "After correction" }),
        ]),
      );
      const copies = (
        await admin.query(
          "select id from weft.conversation_messages where external_id in ('restored-in','possible-reuse')",
        )
      ).rows.map((r) => r.id);
      expect(copies).toHaveLength(2);
      if ((await erase("erase")).review) await erase("resolve");
      expect(
        (
          await admin.query(
            "select body,external_id from weft.conversation_messages where id=any($1::uuid[])",
            [copies],
          )
        ).rows,
      ).toEqual([
        { body: "—", external_id: null },
        { body: "—", external_id: null },
      ]);
      expect(
        (
          await admin.query(
            "select id from weft.conversation_threads where contact_id=$1 and (wa_peer is not null or web_reviewed or web_conflict)",
            [contact],
          )
        ).rows,
      ).toEqual([]);
      expect(
        (
          await admin.query(
            "select from weft.conversation_messages where thread_id=$1 and (web_appointment is not null or web_failure is not null)",
            [verified],
          )
        ).rowCount,
      ).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("keeps Web history readable through absence, merge, undo and correction", {
    timeout: 60000,
  }, async () => {
    vi.stubEnv("WEFT_VAULT_KEY", randomBytes(32).toString("hex"));
    try {
      const web = "com.weft.whatsapp-web";
      if (!(await admin.query("select from weft.plugins where plugin_id=$1", [web])).rowCount)
        await installOfficialPlugin(business, COMPANY, owner, web);
      const role = (await readRoles(business, COMPANY, owner)).find((r) => r.readyKey === "sales")!;
      const signIn = async (id: string): Promise<WebActor> => ({
        kind: "user",
        id,
        credential: { kind: "web", session: await openFullSession(database, id) },
      });
      const seller = async (name: string) => {
        const id = await createPerson(
          business,
          COMPANY,
          owner,
          { name, email: name + "@example.test" },
          async () => "scrypt:test",
        );
        await setPersonRoles(business, COMPANY, owner, id, [role.id]);
        await setPersonSites(business, COMPANY, owner, id, [milanoSiteId]);
        return signIn(id);
      };
      let first = await seller("FirstSeller");
      const second = await seller("SecondSeller");
      const scope = { business, companyId: COMPANY, actor: owner };
      const line = {
        session: "cover",
        phone: "12025550183",
        label: "Coverage",
        site: milanoSiteId,
        operators: [first.id, second.id, owner.id],
        purpose: "archive",
        delegated: true,
        ack: true,
        risk: false,
        minute: 20,
        daily: null,
      };
      await saveWebLine(scope, line, { apiKey: randomUUID(), secret: randomUUID() });
      const { version } = (
        await admin.query("select version from weft.wa_keys where account='web:cover'")
      ).rows[0];
      const phone = "12025550181";
      const deliver = async (id: string, extra: Record<string, unknown> = {}, media = false) => {
        const event = {
          kind: "message",
          id,
          phone,
          user: "88181@lid",
          body: id,
          time: Math.floor(Date.now() / 1000),
          operation: "",
          ...extra,
        };
        await withCompany(business, COMPANY, async (c) => {
          await c.query("select weft.web_receive('web:cover',$1,$2,$3,$4)", [
            version,
            randomUUID(),
            event,
            media ? Buffer.from("%PDF-1.4 example") : null,
          ]);
        });
        return (
          await admin.query(
            "select thread_id from weft.conversation_messages where external_id=$1",
            [id],
          )
        ).rows[0]?.thread_id as string;
      };
      const decide = async (thread: string, target: string | null) =>
        String(await whatsappManage({ ...scope, actor: giulia }, "resolve", { thread, target }));
      const read = (who: WebActor, id: string) =>
        readConversationThread(business, COMPANY, who, id);
      const bodies = async (who: WebActor, id: string) =>
        (await read(who, id))?.messages.map((m) => m.body);
      const alerts = async (who: WebActor) =>
        (await listConversationAlerts(business, COMPANY, who)).map((a) => a.threadId);
      const contact = (actor: WebActor, name: string, number?: string) =>
        createContact(business, COMPANY, actor, {
          kind: "person",
          siteId: milanoSiteId,
          name,
          ...(number ? { phone: "+" + number } : {}),
        });
      const exportFor = (id: string) =>
        asViewer(
          business,
          COMPANY,
          owner,
          async (c) =>
            (await c.query("select weft.person_request($1,'export') result", [id])).rows[0].result,
        );
      // One privacy ID changes numbers. There is no second ID in the retained graph.
      const previous = await contact(second, "Previous", "12025550182");
      const earlier = await deliver("earlier-number", { phone: "12025550182" });
      const chosen = await contact(first, "Chosen", phone);
      const linked = await deliver("queue-before-confirmation");
      // A hold on the previous number is not an unlinked pending queue for that number.
      expect(await deliver("still-earlier", { phone: "12025550182" })).toBe(earlier);
      expect(await read(giulia, earlier)).toBeNull();
      await decide(linked, chosen);
      expect(await deliver("private-text")).toBe(linked);
      const inaccessible = async () => {
        for (const who of [second, giulia, owner]) expect(await read(who, linked)).toBeNull();
      };
      await inaccessible();
      const covers: string[] = [];
      for (const reason of ["holiday", "site", "deactivated"]) {
        if (reason === "holiday") await saveWebLine(scope, { ...line, operators: [second.id] });
        else if (reason === "site")
          await setPersonSites(business, COMPANY, owner, first.id, [torinoSiteId]);
        else await deactivatePerson(business, COMPANY, owner, first.id);
        const cover = await deliver(reason);
        covers.push(cover);
        expect(cover).not.toBe(linked);
        if (reason !== "deactivated") {
          expect(await read(first, linked)).toBeNull();
          expect(await alerts(first)).not.toContain(linked);
        }
        expect(await alerts(second)).toContain(cover);
        expect(await alerts(second)).not.toContain(linked);
        expect(await read(giulia, linked)).toBeNull();
        expect(await read(second, linked)).toBeNull();
        expect(await bodies(owner, linked)).toContain("private-text");
        expect((await read(owner, linked))?.queue).toMatchObject({ available: false, mine: false });
        expect(await bodies(second, cover)).toEqual([reason]);
        await whatsappManage({ ...scope, actor: second }, "claim", { thread: cover });
        // An otherwise valid link must not override the decision during coverage.
        await admin.query(
          "insert into weft.contact_channels(company_id,contact_id,kind,value) values($1,$2,'phone',$3)",
          [COMPANY, previous, "+" + phone],
        );
        await expect(
          whatsappManage({ ...scope, actor: second }, "link", { thread: cover, target: previous }),
        ).rejects.toThrow();
        await admin.query("delete from weft.contact_channels where contact_id=$1 and value=$2", [
          previous,
          "+" + phone,
        ]);
        expect(await deliver(reason + "-again")).toBe(cover);
        expect(await bodies(giulia, cover)).toEqual(
          expect.arrayContaining([reason, reason + "-again"]),
        );
        if (reason === "holiday") await saveWebLine(scope, line);
        else if (reason === "site")
          await setPersonSites(business, COMPANY, owner, first.id, [milanoSiteId]);
        else {
          await reactivatePerson(business, COMPANY, owner, first.id);
          first = await signIn(first.id);
        }
        expect(await deliver(reason + "-returned")).toBe(linked);
        expect(await alerts(first)).toContain(linked);
        expect(await bodies(first, linked)).not.toContain(reason);
        expect(await read(second, cover)).toMatchObject({ state: "archived", contactId: null });
        expect(await read(first, cover)).toBeNull();
        await inaccessible();
      }
      expect(
        (
          await admin.query(
            "select from weft.audit_content where body->>'target'=$1 and body->>'operation'='recoveryRead'",
            [linked],
          )
        ).rowCount,
      ).toBeGreaterThan(0);
      // Even if the only operator loses access, the site reviewers can recover the queue.
      await saveWebLine(scope, { ...line, operators: [first.id] });
      await setPersonSites(business, COMPANY, owner, first.id, [torinoSiteId]);
      const alone = await deliver("no-operators");
      expect(await alerts(giulia)).toContain(alone);
      expect(await bodies(giulia, alone)).toEqual(["no-operators"]);
      expect(await read(giulia, linked)).toBeNull();
      await setPersonSites(business, COMPANY, owner, first.id, [milanoSiteId]);
      await saveWebLine(scope, line);
      expect(await deliver("back-on-line")).toBe(linked);
      const survivor = await contact(owner, "Survivor");
      await mergeContacts(business, COMPANY, owner, survivor, chosen);
      await inaccessible();
      expect(await read(first, linked)).toMatchObject({
        state: "archived",
        contactId: chosen,
        hiddenRestrictedCount: 0,
      });
      expect(await bodies(first, linked)).toContain("private-text");
      expect(
        (await listConversationThreads(business, COMPANY, first, { contactId: chosen })).rows.map(
          (t) => t.id,
        ),
      ).toContain(linked);
      // The export includes readable coverage in the merge tree, never the hidden decision.
      const merged = await exportFor(survivor);
      expect(merged.review).toBe(true);
      expect(merged.messages.map((m: { body: string }) => m.body).sort()).toEqual([
        "deactivated",
        "deactivated-again",
        "holiday",
        "holiday-again",
        "no-operators",
        "site",
        "site-again",
      ]);
      // Without a retained second ID, only the pending pair prevents an automatic link.
      const pending = await deliver("pending-after-merge");
      expect(await read(giulia, pending)).toMatchObject({
        contactId: null,
        queue: { conflict: true },
      });
      await saveWebLine(scope, { ...line, operators: [second.id] });
      expect(await bodies(owner, linked)).toContain("private-text");
      expect(await read(first, linked)).toBeNull();
      expect(await read(giulia, linked)).toBeNull();
      await saveWebLine(scope, line);
      await unmergeContacts(business, COMPANY, owner, survivor, chosen);
      expect(await deliver("pending-after-undo")).toBe(pending);
      await decide(pending, chosen);
      await deliver("original-document", { name: "original.pdf", mime: "application/pdf" }, true);
      await mergeContacts(business, COMPANY, owner, survivor, chosen);
      const attachment = (await read(first, pending))?.messages.find(
        (m) => m.body === "original-document",
      )?.attachments[0];
      expect(attachment).toBeDefined();
      const token = (await issueAssetLink(business, COMPANY, first, attachment!.id))?.split("#")[1];
      if (!token) throw new Error("Missing original link");
      expect(
        await openAssetDownload(business, COMPANY, first, attachment!.id, token),
      ).toBeDefined();
      expect(
        await openAssetDownload(business, COMPANY, owner, attachment!.id, token),
      ).toBeUndefined();
      expect(await issueAssetLink(business, COMPANY, owner, attachment!.id)).toBeUndefined();
      await unmergeContacts(business, COMPANY, owner, survivor, chosen);
      const latest = await deliver("correction-queue");
      await admin.query(
        "insert into weft.contact_channels(company_id,contact_id,kind,value) values($1,$2,'phone',$3)",
        [COMPANY, survivor, "+" + phone],
      );

      await decide(latest, survivor);
      expect(await deliver("before-correction")).toBe(latest);
      expect((await exportFor(survivor)).review).toBe(false);
      const corrected = await decide(latest, null);
      expect(await exportFor(survivor)).toMatchObject({
        review: true,
        messages: expect.arrayContaining([expect.objectContaining({ body: "before-correction" })]),
      });
      expect(await read(giulia, latest)).toBeNull();
      expect(await bodies(giulia, corrected)).toEqual([]);
      const archived = await read(owner, latest);
      for (const operation of ["edit", "revoke"]) {
        await deliver("late-" + operation, {
          operation,
          original: "before-correction",
          time: Math.floor(Date.now() / 1000) + (operation === "edit" ? 1 : 2),
        });
        expect(await read(owner, latest)).toMatchObject({
          state: "archived",
          awaitingReply: false,
          lastMessageAt: archived!.lastMessageAt,
        });
      }
      expect(
        (
          await admin.query(
            "select wa_removed from weft.conversation_messages where external_id='before-correction'",
          )
        ).rows[0].wa_removed,
      ).toBe(true);
      expect(await deliver("after-correction")).toBe(corrected);
      expect(await bodies(giulia, corrected)).toEqual(["after-correction"]);
      const everyone = [first, second, giulia, owner];
      const checkReaders = async (id: string, readers: WebActor[]) => {
        for (const who of everyone) {
          expect(Boolean(await read(who, id)), id + " for " + who.id).toBe(readers.includes(who));
        }
      };
      await checkReaders(earlier, [second]);
      for (const cover of covers) await checkReaders(cover, [second, giulia, owner]);
      await checkReaders(alone, everyone);
      await checkReaders(linked, [first]);
      await checkReaders(pending, [first]);
      await checkReaders(latest, [owner]);
      await checkReaders(corrected, everyone);

      // Each decision owns its coverage for person rights only, even after archival.
      for (const [index, end] of ["return", "correction", "merge", "conflict", "erase"].entries()) {
        await saveWebLine(scope, line);
        const number = "1202555018" + (4 + index);
        const identity = { phone: number, user: "884" + index + "@lid" };
        await deliver("seed-" + end, { phone: number, user: "885" + index + "@lid" });
        const subject = await contact(owner, "Subject " + end, number);
        const decision = await deliver("confirm-" + end, identity);
        await decide(decision, subject);
        await saveWebLine(scope, { ...line, operators: [second.id] });
        const cover = await deliver(
          "cover-" + end,
          { ...identity, name: end + ".pdf", mime: "application/pdf" },
          true,
        );
        await whatsappManage({ ...scope, actor: second }, "claim", { thread: cover });
        const original = (await read(second, cover))!.messages[0]!.attachments[0]!.id;
        expect(await read(second, decision)).toBeNull();
        expect(await read(first, cover)).toBeNull();
        // Stage a real reply before transport claim.
        await performAction(business, {
          companyId: COMPANY,
          actor: second,
          via: "web",
          action: "core.conversations.message.sent@1",
          target: { kind: "user", id: second.id },
          input: [cover, randomUUID(), "queued-" + end, null],
        });
        const status = async () =>
          (
            await admin.query(
              "select delivery_status from weft.conversation_messages where thread_id=$1 and direction='outbound'",
              [cover],
            )
          ).rows[0].delivery_status;
        expect(await status()).toBe("queued");
        const visible = {
          messages: expect.arrayContaining([
            expect.objectContaining({ body: "cover-" + end }),
            expect.objectContaining({ body: "queued-" + end }),
          ]),
          originals: [
            expect.objectContaining({
              name: end + ".pdf",
              bytes: Buffer.from("%PDF-1.4 example").toString("base64"),
            }),
          ],
        };
        expect(await exportFor(subject)).toMatchObject({ ...visible, review: false });
        if (end === "return") {
          await changePlugin(business, COMPANY, owner, "disable", web);
          expect(await exportFor(subject)).toMatchObject({
            review: true,
            messages: [],
            originals: [],
          });
          await changePlugin(business, COMPANY, owner, "enable", web);
          await saveWebLine(scope, line);
          expect(await deliver("returned-" + end, identity)).toBe(decision);
        } else if (end === "correction") {
          await decide(decision, null);
        } else if (end === "merge") {
          const parent = await contact(owner, "Parent");
          await mergeContacts(business, COMPANY, owner, parent, subject);
          expect(await exportFor(parent)).toMatchObject(visible);
          await unmergeContacts(business, COMPANY, owner, parent, subject);
        } else if (end === "conflict") {
          await admin.query("delete from weft.contact_channels where contact_id=$1", [subject]);
          await contact(second, "New holder", number);
          const pending = await deliver("conflicting", identity);
          expect((await read(giulia, pending))?.queue?.conflict).toBe(true);
        } else {
          // A separate subject binding must not be exported or erased with this person.
          await deliver(
            "other-person",
            { ...identity, name: "other.pdf", mime: "application/pdf" },
            true,
          );
          await admin.query(
            `insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
             select company_id,'conversation_message',id,$1,'whatsapp','uncertain',true
             from weft.conversation_messages where external_id='other-person'`,
            [previous],
          );
          const mixed = await exportFor(subject);
          expect(mixed).toMatchObject({ ...visible, review: true });
          expect(mixed.messages).not.toContainEqual(
            expect.objectContaining({ body: "other-person" }),
          );
        }
        if (end !== "erase") {
          expect((await read(second, cover))?.state).toBe("archived");
          expect(await status()).toBe("failed");
          expect(await exportFor(subject)).toMatchObject(visible);
        }
        if (end === "return") {
          await admin.query("update weft.private_assets set revoked_at=now() where id=$1", [
            original,
          ]);
          expect(await exportFor(subject)).toMatchObject({
            review: true,
            messages: visible.messages,
            originals: [],
          });
        }
        const { personRights } = await import("../../src/rights.ts");
        expect(await personRights(business, COMPANY, owner, subject, "erase")).toEqual({
          review: false,
        });
        expect(await status()).toBe("failed");
        expect(await read(second, cover)).toBeNull();
        expect(
          (
            await admin.query(
              "select state,peer_name,peer_phone,wa_peer,web_cover from weft.conversation_threads where id=$1",
              [cover],
            )
          ).rows,
        ).toEqual([
          { state: "closed", peer_name: null, peer_phone: null, wa_peer: null, web_cover: null },
        ]);
        expect(
          (await admin.query("select from weft.private_assets where id=$1", [original])).rowCount,
        ).toBe(0);
        expect(
          (
            await admin.query(
              `select m.body,m.external_id,x.id is not null as attached
           from weft.conversation_messages m left join weft.conversation_attachments x on x.message_id=m.id
           where m.thread_id=$1 and (m.body<>'—' or m.external_id is not null or x.id is not null)`,
              [cover],
            )
          ).rows,
        ).toEqual(
          end === "erase"
            ? [{ body: "other-person", external_id: "other-person", attached: true }]
            : [],
        );
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
  // One mailbox from its set-up to the erasure of a person. Each test goes on from the one before.
  // Many steps on the database: a slow computer needs more than the usual 5 seconds.
  describe("the mailbox of a site", { timeout: 30000 }, () => {
    type Scope = Parameters<typeof configureMailbox>[0];
    let scope: Scope;
    let operator: Scope;
    let config: Parameters<typeof configureMailbox>[1];
    let issued: Extract<Awaited<ReturnType<typeof changeInbound>>, object>;
    let box = "";
    let threadId = "";
    let cid = "";
    let asset = "";
    const receive = (mail: unknown, event = randomUUID(), length?: number) => {
      const timestamp = String(Math.floor(Date.now() / 1000));
      const body = JSON.stringify(mail);
      const signature = createHmac("sha256", Buffer.from(issued.secret, "hex"))
        .update([issued.reference, "receive", timestamp, event, body].join("\n"))
        .digest("hex");
      return receiveInbound(
        scope,
        new Request("https://example.test/api/connectors/mail", {
          method: "POST",
          body,
          headers: {
            ...(length ? { "content-length": String(length) } : {}),
            "x-weft-action": "receive",
            "x-weft-reference": issued.reference,
            "x-weft-event": event,
            "x-weft-timestamp": timestamp,
            "x-weft-signature": signature,
          },
        }),
      );
    };
    const mail = {
      kind: "message",
      to: "support@example.test",
      from: "peer@example.test",
      authenticated: true,
      messageId: "<one@example.test>",
      body: "First",
      subject: "Order",
      attachment: { name: "notes.txt", data: "YWJj" },
    };
    const threads = async () =>
      (await listConversationThreads(business, COMPANY, giulia)).rows.filter((t) =>
        t.lineKey.startsWith("mail_"),
      );
    const read = () => readConversationThread(business, COMPANY, giulia, threadId);
    const latest = async () =>
      readConversationThread(business, COMPANY, giulia, (await threads())[0]!.id);
    const transport = vi.fn(async (_request: ReturnType<typeof reply>) => true);
    const probe = (id: string) =>
      sendConversationReply(business, COMPANY, giulia, {
        threadId: id,
        clientKey: randomUUID(),
        body: "Check",
        transport,
      });
    const rejected = randomUUID();

    beforeAll(() => {
      vi.stubEnv("WEFT_VAULT_KEY", randomBytes(32).toString("hex"));
      scope = { business, companyId: COMPANY, actor: owner };
      operator = { ...scope, actor: giulia };
      config = {
        address: mail.to,
        operator: giulia.id,
        site: milanoSiteId,
        delegated: true,
        consentPurpose: "archive",
      };
    });
    afterAll(() => {
      vi.unstubAllEnvs();
    });

    it("is set up by the owner, with a purpose for the consent and one gateway", async () => {
      expect((await installOfficialPlugin(business, COMPANY, owner, "com.weft.email")).answer).toBe(
        "installed",
      );
      await setPersonSites(business, COMPANY, owner, giulia.id, [milanoSiteId]);
      await expect(configureMailbox(scope, { ...config, consentPurpose: "" })).rejects.toThrow();
      await configureMailbox(scope, config);
      expect(await connectedKinds()).toContain("email");
      const settings = await mailboxSettings(scope);
      expect(settings?.boxes[0]).toMatchObject({ ...config, days: 30 });
      expect(await mailboxSettings(operator)).toBeNull();
      box = settings!.boxes[0]!.id;
      const entry = (await listInbound(scope)).find((e) => e.plugin === "com.weft.email");
      if (!entry) throw new Error("Missing gateway");
      const gateway = await changeInbound(scope, { ...entry, disconnect: false });
      if (typeof gateway !== "object") throw new Error("Missing reference");
      issued = gateway;
    });

    it("quarantines blocked mail, warns before the end and delivers what is left", async () => {
      await setPersonSites(business, COMPANY, owner, giulia.id, [torinoSiteId]);
      const event = randomUUID();
      expect(await receive(mail, event)).toBe(true);
      expect(await receive(mail, event)).toBe(true);
      expect(await mailStatus(scope)).toBe(1);
      expect(await mailStatus(operator)).toBeNull();
      const bell = async () =>
        (
          await admin.query(
            "select kind from weft.notifications where company_id=$1 and recipient=$2 and kind like 'mail_%' order by created_at",
            [COMPANY, owner.id],
          )
        ).rows.map((r) => r.kind);
      expect(await receive({ ...mail, messageId: "<expire@example.test>" })).toBe(true);
      expect(await bell()).toEqual(["mail_blocked"]);
      await admin.query(
        "update weft.connector_inbox set mail_expiry=now()-interval '1 day' where company_id=$1 and mail_pending and event_id<>$2",
        [COMPANY, event],
      );
      const sweep = () => sweepMail(database.pool(JOBS_ROLE), COMPANY);
      await sweep();
      await sweep();
      expect(await bell()).toEqual(["mail_blocked", "mail_expiring"]);
      expect(await mailStatus(scope)).toBe(2);
      await admin.query(
        "update weft.connector_inbox set mail_warned=now()-interval '2 days' where company_id=$1 and mail_warned is not null",
        [COMPANY],
      );
      await sweep();
      expect(await mailStatus(scope)).toBe(1);
      await setPersonSites(business, COMPANY, owner, giulia.id, [milanoSiteId]);
      await configureMailbox(scope, config);
      expect(await mailStatus(scope)).toBe(0);
      expect(await receive(mail)).toBe(true);
      expect(await threads()).toHaveLength(1);
      threadId = (await threads())[0]!.id;
      // A mailbox conversation has no notice of another site: reading it makes no check.
      await admin.query("delete from weft.duplicate_checks where person=$1", [giulia.id]);
      expect((await read())?.messages).toHaveLength(1);
      expect(
        (await admin.query("select from weft.duplicate_checks where person=$1", [giulia.id]))
          .rowCount,
      ).toBe(0);
      expect(await readConversationThread(business, COMPANY, owner, threadId)).toBeNull();
    });

    it("threads redelivery, replies and bounces by mailbox", async () => {
      expect(await receive({ ...mail, messageId: "<two@example.test>", body: "Second" })).toBe(
        true,
      );
      expect(await threads()).toHaveLength(2);
      const send = () =>
        sendConversationReply(business, COMPANY, giulia, {
          threadId,
          clientKey: "mail-test-001",
          body: "Answer",
          transport,
          mailAttachment: mail.attachment,
        });
      await expect(revokeMailbox(operator, box)).rejects.toThrow();
      await revokeMailbox(scope, box);
      expect((await mailboxSettings(scope))?.boxes[0]?.delegated).toBe(false);
      await expect(send()).rejects.toThrow();
      await configureMailbox(scope, config);
      expect((await send()).deliveryStatus).toBe("sent");
      expect((await send()).deduplicated).toBe(true);
      expect(transport).toHaveBeenCalledTimes(1);
      const answer = transport.mock.calls[0]![0];
      expect(answer).toMatchObject({
        to: mail.from,
        inReplyTo: mail.messageId,
        attachment: mail.attachment,
      });
      expect(
        await receive({
          ...mail,
          messageId: "<three@example.test>",
          inReplyTo: answer.messageId,
          body: "Third",
        }),
      ).toBe(true);
      const bounce = { kind: "bounce", to: mail.to, messageId: answer.messageId };
      expect(await receive(bounce)).toBe(true);
      expect(await receive(bounce)).toBe(true);
      expect((await read())?.messages.map((m) => [m.body, m.deliveryStatus])).toEqual([
        ["First", "received"],
        ["Answer", "failed"],
        ["Third", "received"],
      ]);
      expect((await read())?.messages[0]?.attachments).toMatchObject([
        { displayName: mail.attachment.name },
      ]);
    });

    it("asks the consent of the person, also outside the assignment of the operator", async () => {
      cid = await createContact(business, COMPANY, giulia, {
        kind: "person",
        name: "Test Peer",
        email: mail.from,
        siteId: milanoSiteId,
        source: "website",
      });
      asset = (await read())!.messages[0]!.attachments[0]!.id;
      expect(await issueAssetLink(business, COMPANY, giulia, asset, 300)).toBeTruthy();
      expect(await issueAssetLink(business, COMPANY, owner, asset, 300)).toBeUndefined();
      // A revoked state may belong to a person outside the operator's assignment.
      const evidence = {
        state: "test.state",
        purposes: ["archive"],
        fields: { purpose: "use", revoked: "withdrawn", revokedAt: "when" },
      };
      const plugin = (
        await admin.query(
          "update weft.plugins set manifest=jsonb_set(manifest,'{data,consentEvidence}',$2) where company_id=$1 and plugin_id='com.weft.conversations' returning id",
          [COMPANY, evidence],
        )
      ).rows[0].id;
      await admin.query("select set_config('weft.company_id',$1,false)", [COMPANY]);
      const record = (
        await admin.query(
          "insert into weft.plugin_company_records(company_id,plugin,resource,record_key,label,value) values($1,$2,'test.state','one','state',$3) returning id",
          [COMPANY, plugin, { use: "archive", withdrawn: true }],
        )
      ).rows[0].id;
      await admin.query(
        "insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted) values($1,'plugin',$2,$3,'email','uncertain',true)",
        [COMPANY, record, cid],
      );
      await admin.query("reset weft.company_id");
      await expect(probe(threadId)).rejects.toThrow();
      expect((await read())?.contactId).toBeNull();
      await linkMail(operator, threadId, cid);
      await expect(probe(threadId)).rejects.toThrow();
      await admin.query("update weft.plugin_company_records set value=$1 where id=$2", [
        { use: "archive", withdrawn: false },
        record,
      ]);
      await admin.query(
        "update weft.plugins set manifest=manifest#-'{data,consentEvidence}' where id=$1",
        [plugin],
      );
      expect(transport).not.toHaveBeenCalled();
    });

    it("keeps mail without authentication apart until the operator verifies it", async () => {
      for (const authenticated of [false, undefined]) {
        const messageId = "<" + randomUUID() + "@example.test>";
        expect(
          await receive({ ...mail, authenticated, messageId, inReplyTo: mail.messageId }),
        ).toBe(true);
        const unverified = (await threads())[0]!.id;
        expect(unverified).not.toBe(threadId);
        const detail = () => readConversationThread(business, COMPANY, giulia, unverified);
        expect((await detail())?.verified).toBe(false);
        await expect(probe(unverified)).rejects.toThrow();
        await expect(verifyMail(scope, unverified)).rejects.toThrow();
        await verifyMail(operator, unverified);
        expect((await detail())?.verified).toBe(true);
      }
      expect(transport).not.toHaveBeenCalled();
    });

    it("refuses malformed mail once and cleans what it keeps", async () => {
      expect(await receive({ ...mail, to: "invalid" }, rejected)).toBe(422);
      expect(await receive({ ...mail, to: "invalid" }, rejected)).toBe(422);
      expect((await mailboxSettings(scope))?.failed).toBe(1);
      expect(await receive(mail, randomUUID(), MAIL_BYTES + 1)).toBe(413);
      expect((await mailboxSettings(scope))?.failed).toBe(2);
      const retry = randomUUID();
      const malformed = {
        ...mail,
        from: "josé@exämple.test",
        subject: "First\r\nBcc: no",
        body: "a\0b",
        messageId: undefined,
        inReplyTo: mail.messageId,
      };
      const before = (await threads()).length;
      expect(await receive(malformed, retry)).toBe(true);
      expect(await receive(malformed, retry)).toBe(true);
      expect(await threads()).toHaveLength(before + 1);
      const clean = await readConversationThread(
        business,
        COMPANY,
        giulia,
        (await threads())[0]!.id,
      );
      expect(clean?.messages[0]).toMatchObject({
        body: "ab",
        externalId: expect.stringMatching(/^<[a-f0-9]{64}@inbound\.invalid>$/),
      });
      expect(clean?.subject).toBe("First  Bcc: no");
    });

    it("keeps the files within the limit of the company, and no reply after an objection", async () => {
      const attachments = [
        { name: "Quote (1).pdf", data: Buffer.alloc(2 * 1024 * 1024, 65).toString("base64") },
        { name: "Invoice n.12.pdf", data: Buffer.alloc(40000, 66).toString("base64") },
      ];
      const files = {
        ...mail,
        attachment: undefined,
        attachments,
        from: "o'brien@example.test",
        messageId: "<id$!@example.test>",
        subject: "Hi\tthere",
        body: "",
      };
      expect(await receive(files, rejected)).toBe(true);
      expect((await latest())?.messages[0]).toMatchObject({
        body: "",
        attachments: attachments.map((file) => ({ displayName: file.name })),
      });
      await setAssetImportLimit(business, COMPANY, owner, 41000);
      expect(
        await receive({ ...files, messageId: "<limit@example.test>", body: "x".repeat(10001) }),
      ).toBe(true);
      const truncated = (await latest())!.messages[0]!;
      expect(truncated.body).toHaveLength(10000);
      expect(truncated.body.endsWith("[…]")).toBe(true);
      expect(truncated.skipped).toEqual([2097152]);
      expect(truncated.attachments).toHaveLength(1);
      await setAssetImportLimit(business, COMPANY, owner, 67108864);
      await expect(opposeMail(operator, files.from)).rejects.toThrow();
      await opposeMail(scope, files.from);
      await expect(probe((await latest())!.id)).rejects.toThrow();
      expect(transport).not.toHaveBeenCalled();
    });

    it("receives the largest mail without a second copy in memory", async () => {
      // Stream exactly the wire limit without preallocating a second test body.
      // maxRSS is in KiB on both Linux and macOS. Include the PostgreSQL driver.
      const prefix = Buffer.from(
        JSON.stringify({ ...mail, attachment: undefined, messageId: "<peak@example.test>" }).slice(
          0,
          -1,
        ) + ',"attachment":{"name":"large.pdf","data":"',
      );
      const suffix = Buffer.from('"}}');
      const padding = (MAIL_BYTES - prefix.length - suffix.length) % 4;
      const fill = Buffer.alloc(64 * 1024, 65);
      function* chunks() {
        yield prefix;
        for (
          let left = MAIL_BYTES - prefix.length - suffix.length - padding;
          left > 0;
          left -= fill.length
        )
          yield fill.subarray(0, Math.min(left, fill.length));
        yield suffix;
        yield Buffer.alloc(padding, 32);
      }
      const peakEvent = randomUUID();
      const timestamp = String(Math.floor(Date.now() / 1000));
      const mac = createHmac("sha256", Buffer.from(issued.secret, "hex")).update(
        [issued.reference, "receive", timestamp, peakEvent, ""].join("\n"),
      );
      for (const chunk of chunks()) mac.update(chunk);
      const iterator = chunks();
      const peakRequest = new Request("https://example.test/api/connectors/mail", {
        method: "POST",
        duplex: "half",
        body: new ReadableStream({
          pull(controller) {
            const item = iterator.next();
            if (item.done) controller.close();
            else controller.enqueue(item.value);
          },
        }),
        headers: {
          "x-weft-action": "receive",
          "x-weft-reference": issued.reference,
          "x-weft-event": peakEvent,
          "x-weft-timestamp": timestamp,
          "x-weft-signature": mac.digest("hex"),
        },
      } as RequestInit);
      const baseline = process.memoryUsage.rss();
      expect(await receiveInbound(scope, peakRequest)).toBe(true);
      const peak = process.resourceUsage().maxRSS * 1024 - baseline;
      console.info("Mail peak RSS increase (MiB)", Math.ceil(peak / 1048576));
      expect(peak).toBeLessThan(360 * 1048576);
      expect((await latest())?.messages[0]?.attachments).toHaveLength(1);
    });

    it("records who did what without the content, and empties the inbox", async () => {
      const facts = (
        await admin.query(
          "select f.action_id,c.body from weft.audit_facts f left join weft.audit_content c on c.fact_id=f.id where f.company_id=$1 and f.action_id like 'core.conversations.mail%'",
          [COMPANY],
        )
      ).rows;
      expect(new Set(facts.map((f) => f.action_id))).toEqual(
        new Set([
          "core.conversations.mailbox.saved",
          "core.conversations.mail.linked",
          "core.conversations.mail.verified",
          "core.conversations.mail.opposed",
        ]),
      );
      for (const fact of facts)
        expect(
          Object.keys(fact.body).every((key) => ["target", "operator", "delegated"].includes(key)),
        ).toBe(true);
      expect(JSON.stringify(facts)).not.toMatch(/@|First|Order/);
      expect(
        (
          await admin.query(
            "select from weft.connector_inbox where company_id=$1 and connector='conversation_mail' and octet_length(payload)>0",
            [COMPANY],
          )
        ).rowCount,
      ).toBe(0);
    });

    it("follows the site of the operator, and sends an uncertain reply once", async () => {
      expect((await read())?.contactId).toBe(cid);
      await setPersonSites(business, COMPANY, owner, giulia.id, [torinoSiteId]);
      expect(await read()).toBeNull();
      expect(await issueAssetLink(business, COMPANY, giulia, asset, 300)).toBeUndefined();
      await setPersonSites(business, COMPANY, owner, giulia.id, [milanoSiteId]);
      const lost = vi.fn(async () => {
        throw new Error("provider details");
      });
      const uncertain = () =>
        sendConversationReply(business, COMPANY, giulia, {
          threadId,
          clientKey: "mail-lost-response",
          body: "Check",
          transport: lost,
        });
      expect((await uncertain()).deliveryStatus).toBe("uncertain");
      expect((await uncertain()).deduplicated).toBe(true);
      expect(lost).toHaveBeenCalledTimes(1);
      expect(await receive({ ...mail, kind: "opposition" })).toBe(true);
      await expect(
        sendConversationReply(business, COMPANY, giulia, {
          threadId,
          clientKey: "mail-test-002",
          body: "Blocked",
          transport,
        }),
      ).rejects.toThrow();
      expect(transport).not.toHaveBeenCalled();
    });

    it("exports and erases the mail of a person, and keeps the objection", async () => {
      const { personRights } = await import("../../src/rights.ts");
      await configureMailbox(scope, { ...config, operator: owner.id });
      // No attachment or other reason for review. Only mailbox visibility changes.
      const sender = "plain@example.test";
      const plain = await createContact(business, COMPANY, owner, {
        kind: "person",
        siteId: milanoSiteId,
        name: "Plain",
        email: sender,
      });
      await receive({
        ...mail,
        from: sender,
        messageId: "<plain@example.test>",
        attachment: undefined,
      });
      const plainThread = (await listConversationThreads(business, COMPANY, owner)).rows.find((t) =>
        t.lineKey.startsWith("mail_"),
      )!;
      await linkMail(scope, plainThread.id, plain);
      const exportPlain = () => personRights(business, COMPANY, owner, plain, "export");
      expect(await exportPlain()).toMatchObject({
        review: false,
        data: { messages: [expect.objectContaining({ body: mail.body })] },
      });
      await configureMailbox(scope, config);
      expect(await readConversationThread(business, COMPANY, owner, plainThread.id)).toBeNull();
      expect(await exportPlain()).toMatchObject({ review: true, data: { messages: [] } });
      await configureMailbox(scope, { ...config, operator: owner.id });
      const peer = "erase@example.test";
      const subject = await createContact(business, COMPANY, owner, {
        kind: "person",
        siteId: milanoSiteId,
        name: "Mail",
        email: peer,
      });
      const inbound = { ...mail, from: peer, messageId: "<erase@example.test>" };
      await underErasureLock(
        admin,
        COMPANY,
        subject,
        () => receive(inbound),
        async () => {
          expect(
            (
              await admin.query(
                "select id from weft.plugins where plugin_id='com.weft.email' for update nowait",
              )
            ).rowCount,
          ).toBe(1);
        },
      );
      const thread = (await listConversationThreads(business, COMPANY, owner)).rows.find((t) =>
        t.lineKey.startsWith("mail_"),
      )!;
      await linkMail(scope, thread.id, subject);
      const replyToPeer = () =>
        sendConversationReply(business, COMPANY, owner, {
          threadId: thread.id,
          clientKey: randomUUID(),
          body: "Receipt",
          mailAttachment: mail.attachment,
          transport,
        });
      await replyToPeer();
      await opposeMail(scope, peer);
      const exported = await personRights(business, COMPANY, owner, subject, "export");
      expect(exported).toMatchObject({
        data: {
          mailOppositions: [peer],
          messages: expect.arrayContaining([
            expect.objectContaining({ attachment: mail.attachment }),
          ]),
        },
      });
      expect(await personRights(business, COMPANY, owner, subject, "erase")).toEqual({
        review: false,
      });
      expect(
        (
          await admin.query(
            "select from weft.conversation_messages where thread_id=$1 and (mail_attachment is not null or mail_parent is not null or body<>'—')",
            [thread.id],
          )
        ).rowCount,
      ).toBe(0);
      expect(
        (
          await admin.query(
            "select from weft.mail_oppositions where company_id=$1 and address=weft.mail_suppression_key($1,$2) and octet_length(address)=32",
            [COMPANY, peer],
          )
        ).rowCount,
      ).toBe(1);
      await receive({ ...inbound, messageId: "<again@example.test>" });
      const again = (await listConversationThreads(business, COMPANY, owner)).rows.find((t) =>
        t.lineKey.startsWith("mail_"),
      )!;
      await expect(
        sendConversationReply(business, COMPANY, owner, {
          threadId: again.id,
          clientKey: randomUUID(),
          body: "Blocked",
          transport,
        }),
      ).rejects.toThrow();
      expect(await receive({ ...mail, from: "broken\rheader", messageId: undefined })).toBe(true);
      expect(await mailStatus(scope)).toBe(1);
    });
  });

  it("locks the team before plugin cleanup cascades through an active appointment", async () => {
    const jobs = database.pool(JOBS_ROLE);
    await installOfficialPlugin(business, COMPANY, owner, AFTER_SALES);
    const contactId = await createContact(business, COMPANY, giulia, {
      kind: "person",
      name: "Cleanup",
      siteId: milanoSiteId,
      source: "website",
    });
    await saveConversationSequence(business, COMPANY, owner, {
      slug: "cleanup_appt",
      name: "Cleanup",
      triggerKind: "before_appointment",
      channelKind: "simulated",
      lineKey: "sales",
      steps: [{ delayMinutes: -60, body: "Appointment" }],
    });
    const id = await changeAfterSales(business, COMPANY, giulia, {
      op: "create",
      kind: "ticket",
      contact: contactId,
      detail: "Visit",
    });
    await changeAfterSales(business, COMPANY, giulia, {
      op: "assign",
      id: id!,
      version: 1,
      assignee: giulia.id,
    });
    await changeAfterSales(business, COMPANY, giulia, {
      op: "schedule",
      id: id!,
      version: 2,
      local: "2054-12-29T10:00",
    });
    expect(await changePlugin(business, COMPANY, owner, "uninstall", AFTER_SALES)).toMatchObject({
      answer: "uninstalled",
    });
    const plugin = (
      await admin.query(
        "update weft.plugins set retain_until=now()-interval '1 day' where company_id=$1 and plugin_id=$2 returning id",
        [COMPANY, AFTER_SALES],
      )
    ).rows[0].id;
    const swept = await underErasureLock(
      admin,
      COMPANY,
      contactId,
      () => withCompany(jobs, COMPANY, (c) => c.query("select weft.sweep_plugins() n")),
      async () => {
        expect(
          (await admin.query("select id from weft.plugins where id=$1 for update nowait", [plugin]))
            .rowCount,
        ).toBe(1);
        expect(
          (
            await admin.query(
              "select id from weft.conversation_sequence_enrollments where after_sales_id=$1 and state='active' for update nowait",
              [id],
            )
          ).rowCount,
        ).toBeGreaterThan(0);
      },
    );
    expect(swept.rows[0].n).toBeGreaterThan(0);
    expect((await admin.query("select from weft.after_sales where id=$1", [id])).rowCount).toBe(0);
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
