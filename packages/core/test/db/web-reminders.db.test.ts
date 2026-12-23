// SPDX-License-Identifier: AGPL-3.0-only
// Automatic appointment reminders on WhatsApp Web (S88b), on PostgreSQL 18 and
// 19, against a simulated gateway only. A reminder may reach a person who never
// wrote. STOP, a manual objection and a refusal or withdrawal for the checked
// purpose still win, and replies keep the first-contact and 24-hour rules.

import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { asViewer } from "../../src/contacts.ts";
import {
  AFTER_SALES,
  addContactActivity,
  BUSINESS_ROLE,
  CONVERSATIONS_ID,
  changeAfterSales,
  changeConversationEnrollment,
  createContact,
  createOwner,
  createPerson,
  createSite,
  installOfficialPlugin,
  issueInstallCode,
  JOBS_ROLE,
  MIGRATOR_ROLE,
  mergeContacts,
  personRights,
  planWebReminders,
  RUNTIME_ROLE,
  readContactActivities,
  readConversationThread,
  readRoles,
  runConversationSequences,
  saveConversationSequence,
  sendConversationReply,
  setPersonRoles,
  setPersonSites,
  unmergeContacts,
  withCompany,
} from "../../src/index.ts";
import { replayRights } from "../../src/restore.ts";
import { coreStores } from "../../src/rights.ts";
import {
  createTestDatabase,
  openFullSession,
  type TestDatabase,
  type WebActor,
} from "../../src/testing.ts";
import {
  saveWebLine,
  saveWebReminderLine,
  saveWebReminderSite,
  sendWebReminder,
  webLineWebhook,
  webReminderStatus,
  webReminderStatuses,
  webReminders,
} from "../../src/web-lines.ts";

let database: TestDatabase;
let runtime: pg.Pool;
let business: pg.Pool;
let jobs: pg.Pool;
let admin: pg.Client;

const COMPANY = randomUUID();
let milano = "";
let torino = "";
let owner: WebActor;
let giulia: WebActor;
let luca: WebActor;
let reader: WebActor;
let piero: WebActor;
const secrets: Record<string, string> = {};
const phones: Record<string, string> = {
  sales: "12025550100",
  desk: "12025550101",
  turin: "12025550102",
};

type Sent = { session: string; chatId: string; text: string };
let sent: Sent[] = [];
// When each chat last got a message from the gateway.
const stamps = new Map<string, number>();
let mode: "ok" | "lost" | "limited" = "ok";
const transport = async (url: string, init: RequestInit) => {
  const session = /sessions\/([^/]+)/.exec(url)?.[1] ?? "";
  if (init.method === "GET")
    return Response.json({ id: session, phone: phones[session], status: "ready" });
  const body = JSON.parse(String(init.body)) as { chatId: string; text: string };
  if (mode === "limited") return new Response(null, { status: 429 });
  sent.push({ session, ...body });
  stamps.set(body.chatId, Date.now());
  if (mode === "lost") throw Error("lost");
  return Response.json(
    { messageId: `m${sent.length}${randomUUID().slice(0, 8)}` },
    { status: 201 },
  );
};

const scope = () => ({ business, companyId: COMPANY, actor: owner });
// Earlier sends count toward the per-minute limit of a line.
const forget = () =>
  admin.query(
    "update weft.conversation_messages set web_attempt=web_attempt-interval '2 minutes' where web_attempt is not null",
  );

async function inCompany<T>(work: (client: pg.Client) => Promise<T>) {
  await admin.query("begin");
  try {
    await admin.query("select set_config('weft.company_id',$1,true)", [COMPANY]);
    const result = await work(admin);
    await admin.query("commit");
    return result;
  } catch (error) {
    await admin.query("rollback");
    throw error;
  }
}
const sql = (text: string, values: unknown[] = []) => inCompany((c) => c.query(text, values));

function lineConfig(session: string, site: string, minute: number, daily: number | null) {
  return {
    session,
    phone: phones[session]!,
    label: session,
    site,
    operators: [owner.id, site === torino ? luca.id : giulia.id],
    purpose: "marketing",
    delegated: false,
    ack: true,
    risk: true,
    minute,
    daily,
  };
}
async function line(session: string, site: string, minute = 5, daily: number | null = null) {
  const fresh = !secrets[session];
  secrets[session] ??= randomUUID();
  await saveWebLine(
    scope(),
    lineConfig(session, site, minute, daily),
    fresh ? { apiKey: randomUUID(), secret: secrets[session]! } : undefined,
  );
}

async function contact(name: string, phone: string | undefined, site = milano) {
  return createContact(business, COMPANY, owner, {
    kind: "person",
    name,
    siteId: site,
    source: "walk_in",
    ...(phone === undefined ? {} : { phone }),
  });
}

async function meeting(person: string, localTime: string, kind: "meeting" | "call" = "meeting") {
  const before = new Set(
    ((await readContactActivities(business, COMPANY, owner, person))?.rows ?? []).map((r) => r.id),
  );
  await addContactActivity(business, COMPANY, owner, person, {
    kind,
    title: "Visit",
    localTime,
    assignee: null,
  });
  const rows = (await readContactActivities(business, COMPANY, owner, person))?.rows ?? [];
  const found = rows.find((r) => !before.has(r.id));
  if (!found) throw Error("missing activity");
  return found.id;
}

const enrollment = async (id: string) =>
  (
    await admin.query(
      "select e.*,m.delivery_status,m.body,m.thread_id as message_thread from weft.conversation_sequence_enrollments e left join weft.conversation_messages m on m.id=e.web_message where e.activity_id=$1 or e.after_sales_id=$1",
      [id],
    )
  ).rows[0];
const status = (id: string, actor = owner, kind: "activity" | "after_sales" = "activity") =>
  webReminderStatus({ business, companyId: COMPANY, actor }, kind, id);
const run = async (at: Date | string) =>
  runConversationSequences(jobs, COMPANY, new Date(at).toISOString(), transport, { pauseMs: 0 });
const plan = () => planWebReminders(jobs, COMPANY);
const due = async (id: string) => (await enrollment(id)).next_due_at as Date;
const site = (extra: object = {}) => ({
  site: milano,
  offset: 1440,
  from: "09:00",
  until: "19:00",
  locale: "it" as const,
  ...extra,
});

function receive(session: string, data: object, event = "message.received") {
  const body = JSON.stringify({
    sessionId: session,
    event,
    data,
    idempotencyKey: `${String((data as { id: string }).id)}-${event}`,
  });
  return webLineWebhook(
    scope(),
    new Request(`https://example.test/api/connectors/openwa?session=${session}`, {
      method: "POST",
      body,
      headers: {
        "X-OpenWA-Signature": `sha256=${createHmac("sha256", secrets[session]!).update(body).digest("hex")}`,
      },
    }),
    async () => Response.json({}),
  );
}
const inbound = (session: string, phone: string, body: string) =>
  receive(session, {
    id: `in-${randomUUID()}`,
    from: `${phone}@c.us`,
    chatId: `${phone}@c.us`,
    fromMe: false,
    isGroup: false,
    body,
    timestamp: Math.floor(Date.now() / 1000),
  });

beforeAll(async () => {
  vi.stubEnv("WEFT_VAULT_KEY", randomBytes(32).toString("hex"));
  vi.stubEnv("WEFT_OPENWA_ORIGIN", "https://bridge.example");
  database = await createTestDatabase();
  runtime = database.pool(RUNTIME_ROLE);
  business = database.pool(BUSINESS_ROLE);
  jobs = database.pool(JOBS_ROLE);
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
  milano = await createSite(business, COMPANY, owner, "Milano");
  torino = await createSite(business, COMPANY, owner, "Torino");
  const roles = await readRoles(business, COMPANY, owner);
  const manager = roles.find((r) => r.readyKey === "site_manager")!;
  const readOnly = roles.find((r) => r.readyKey === "read_only")!;
  const sales = roles.find((r) => r.readyKey === "sales")!;
  const person = async (name: string, role: string, at: string): Promise<WebActor> => {
    const id = await createPerson(
      business,
      COMPANY,
      owner,
      { name, email: `${name.split(" ")[0]!.toLowerCase()}@example.test` },
      async () => `scrypt:${name}`,
    );
    await setPersonRoles(business, COMPANY, owner, id, [role]);
    await setPersonSites(business, COMPANY, owner, id, [at]);
    return {
      kind: "user",
      id,
      credential: { kind: "web", session: await openFullSession(database, id) },
    };
  };
  giulia = await person("Giulia Bianchi", manager.id, milano);
  luca = await person("Luca Verdi", manager.id, torino);
  reader = await person("Clara Neri", readOnly.id, milano);
  piero = await person("Piero Galli", sales.id, milano);
  expect((await installOfficialPlugin(business, COMPANY, owner, CONVERSATIONS_ID)).answer).toBe(
    "installed",
  );
  expect(
    (await installOfficialPlugin(business, COMPANY, owner, "com.weft.whatsapp-web")).answer,
  ).toBe("installed");
  expect((await installOfficialPlugin(business, COMPANY, owner, AFTER_SALES)).answer).toBe(
    "installed",
  );
  await admin.query("update weft.sites set time_zone='Europe/Rome' where company_id=$1", [COMPANY]);
  await line("sales", milano);
  await line("turin", torino);
}, 120000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await admin?.end();
  await database?.drop();
});

describe("WhatsApp Web appointment reminders (S88b)", { timeout: 90000 }, () => {
  it("plans the moment inside the site window, across a clock change, and refuses a late one", async () => {
    const step = JSON.stringify({ delayMinutes: -1440, webWindow: ["09:00", "19:00"] });
    const plan = async (anchor: string, now: string) =>
      (
        await sql(
          "select weft.web_reminder_plan($1::timestamptz,$2,$3::jsonb,$4::timestamptz) as at",
          [anchor, milano, step, now],
        )
      ).rows[0].at as Date | null;
    // 24 hours before, inside the window.
    expect(await plan("2054-05-20 10:00 Europe/Rome", "2054-05-01 00:00Z")).toEqual(
      new Date("2054-05-19T08:00:00Z"),
    );
    // Before the window opens: the latest moment of the previous day.
    expect(await plan("2054-05-20 08:30 Europe/Rome", "2054-05-01 00:00Z")).toEqual(
      new Date("2054-05-18T17:00:00Z"),
    );
    // After the window closes: the end of the same day.
    expect(await plan("2054-05-20 21:00 Europe/Rome", "2054-05-01 00:00Z")).toEqual(
      new Date("2054-05-19T17:00:00Z"),
    );
    // Clock change on 29 March 2054: 09:30 CEST minus 24 hours is 08:30 CET,
    // before the window, so the reminder goes at 19:00 CET two days before.
    expect(await plan("2054-03-29 09:30 Europe/Rome", "2054-03-01 00:00Z")).toEqual(
      new Date("2054-03-27T18:00:00Z"),
    );
    expect(await plan("2054-03-29 10:00 Europe/Rome", "2054-03-01 00:00Z")).toEqual(
      new Date("2054-03-28T08:00:00Z"),
    );
    // Booked the evening before: the next window moment, two hours ahead.
    expect(await plan("2054-05-20 11:00 Europe/Rome", "2054-05-19 20:00 Europe/Rome")).toEqual(
      new Date("2054-05-20T07:00:00Z"),
    );
    // Less than two hours left inside the window: too late.
    expect(await plan("2054-05-20 10:59 Europe/Rome", "2054-05-19 20:00 Europe/Rome")).toBeNull();
    expect(await plan("2054-05-20 12:00 Europe/Rome", "2054-05-20 10:30 Europe/Rome")).toBeNull();
  });

  it("keeps settings with the owner, off by default, and never uses a line of another site", async () => {
    for (const actor of [giulia, luca, reader]) {
      const as = { business, companyId: COMPANY, actor };
      expect(await webReminders(as)).toBeNull();
      expect(await saveWebReminderLine(as, "sales", true)).toBeNull();
      expect(await saveWebReminderSite(as, site())).toBeNull();
    }
    expect(await webReminders(scope())).toEqual({
      lines: { sales: false, turin: false },
      sites: [],
    });
    await expect(saveWebReminderSite(scope(), site({ line: "turin" }))).rejects.toThrow();
    await expect(saveWebReminderSite(scope(), site({ offset: 60 }))).rejects.toThrow();
    await saveWebReminderSite(scope(), site());
    const anna = await contact("Anna Conti", "+1 202 555 0111");
    const visit = await meeting(anna, "2054-05-20T10:00");
    expect(await enrollment(visit)).toBeUndefined();
    expect(await status(visit)).toBeNull();
    await saveWebReminderLine(scope(), "sales", true);
    expect((await webReminders(scope()))?.lines).toEqual({ sales: true, turin: false });
    // Turning the line on plans every future appointment of the site, in the worker.
    expect(await enrollment(visit)).toBeUndefined();
    expect(await plan()).toBe(1);
    expect(await enrollment(visit)).toMatchObject({ state: "active", web_reason: null });
    expect(await due(visit)).toEqual(new Date("2054-05-19T08:00:00Z"));
    // Torino has no reminder settings: its line stays unused.
    const toni = await contact("Toni Gallo", "+1 202 555 0112", torino);
    const there = await meeting(toni, "2054-05-20T10:00");
    expect(await enrollment(there)).toBeUndefined();
    await sql("update weft.activities set outcome_code='done' where id=$1", [visit]);
  });

  it("sends the first reminder to someone who never wrote, without consent, and refuses a reply", async () => {
    sent = [];
    const bea = await contact("Bea Russo", "+1 202 555 0120");
    const visit = await meeting(bea, "2054-05-20T10:00");
    expect(await status(visit)).toMatchObject({ state: "planned", reason: null });
    expect(await status(visit, giulia)).toMatchObject({ state: "planned" });
    expect(await status(visit, luca)).toBeNull();
    await run("2054-05-19T07:59:00Z");
    expect(sent).toEqual([]);
    await run("2054-05-19T08:00:00Z");
    expect(sent).toEqual([
      {
        session: "sales",
        chatId: "12025550120@c.us",
        text:
          "Ti scrive Bottega Esempio (Milano).\n" +
          "Promemoria appuntamento presso Bottega Esempio (Milano) il 20/05/2054 10:00.\n" +
          "Rispondi STOP per non ricevere più questi messaggi.",
      },
    ]);
    const e = await enrollment(visit);
    expect(e).toMatchObject({ state: "completed", delivery_status: "sent" });
    expect(await status(visit)).toMatchObject({ state: "sent" });
    const thread = (
      await admin.query("select * from weft.conversation_threads where id=$1", [e.message_thread])
    ).rows[0];
    expect(thread).toMatchObject({ contact_id: bea, peer_phone: "12025550120", state: "open" });
    expect(
      (
        await admin.query("select count(*)::int as n from weft.consent_refusals where subject=$1", [
          bea,
        ])
      ).rows[0].n,
    ).toBe(0);
    // The audit keeps the outcome and never the text.
    const facts = (
      await admin.query(
        "select c.body as input from weft.audit_facts f join weft.audit_content c on c.fact_id=f.id where f.company_id=$1 and f.action_id='core.conversations.reminder.outcome' and c.body->>'enrollment_id'=$2",
        [COMPANY, e.id],
      )
    ).rows;
    expect(facts.map((f) => f.input.outcome)).toEqual(["sent"]);
    expect(JSON.stringify(facts)).not.toContain("Promemoria");
    // A reply is still first contact: refused until the person writes.
    const reply = await sendConversationReply(business, COMPANY, owner, {
      threadId: thread.id,
      body: "Anything else?",
      clientKey: "reply.first",
      whatsappTransport: transport,
    }).catch(() => null);
    expect(reply?.deliveryStatus ?? "refused").not.toBe("sent");
    expect(sent).toHaveLength(1);
    await run("2054-05-19T08:10:00Z");
    expect(sent).toHaveLength(1);
    // The answer arrives in the shared queue of the line, in the same conversation.
    expect(await inbound("sales", "12025550120", "Grazie")).toBe(204);
    expect(
      (
        await admin.query(
          "select count(*)::int as n from weft.conversation_messages where thread_id=$1 and direction='inbound'",
          [thread.id],
        )
      ).rows[0].n,
    ).toBe(1);
    // STOP works from the first reply, on every later appointment.
    expect(await inbound("sales", "12025550120", " stop ")).toBe(204);
    const next = await meeting(bea, "2054-06-20T10:00", "call");
    await run("2054-06-19T08:00:00Z");
    expect(sent).toHaveLength(1);
    expect(await status(next)).toMatchObject({ state: "not_sent", reason: "opposed" });
  });

  it("uses the site language and a fixed text without notes for someone who wrote", async () => {
    sent = [];
    await saveWebReminderSite(scope(), site({ locale: "en" }));
    const carlo = await contact("Carlo Neri", "+1 202 555 0121");
    expect(await inbound("sales", "12025550121", "Hello")).toBe(204);
    const visit = await meeting(carlo, "2054-05-21T10:00");
    await sql("update weft.activities set title='Private health note' where id=$1", [visit]);
    await run("2054-05-20T08:00:00Z");
    expect(sent.map((s) => s.text)).toEqual([
      "Appointment reminder at Bottega Esempio (Milano) on 2054-05-21 10:00.\nReply STOP to stop these messages.",
    ]);
    await saveWebReminderSite(scope(), site());
  });

  it("sends nothing to a missing, invalid, several, shared or reviewed number and says why", async () => {
    sent = [];
    const dino = await contact("Dino Missing", undefined);
    const missing = await meeting(dino, "2054-05-22T10:00");
    const elsa = await contact("Elsa Local", "333 123 4567");
    const invalid = await meeting(elsa, "2054-05-22T10:00");
    const fede = await contact("Fede Two", "+1 202 555 0130");
    await sql(
      "insert into weft.contact_channels(company_id,contact_id,kind,value) values($1,$2,'phone','+1 202 555 0131')",
      [COMPANY, fede],
    );
    const several = await meeting(fede, "2054-05-22T10:00");
    // Two contacts with one number.
    const gina = await contact("Gina Shared", "+1 202 555 0140");
    await contact("Gino Shared", "+1 202 555 0140");
    const shared = await meeting(gina, "2054-05-22T10:00");
    // An arrival from the number on the line that nobody linked yet.
    const ivo = await contact("Ivo Review", "+1 202 555 0150");
    expect(await inbound("sales", "12025550150", "Ciao")).toBe(204);
    await sql(
      "update weft.conversation_threads set contact_id=null where peer_phone='12025550150'",
    );
    const review = await meeting(ivo, "2054-05-22T10:00");
    await run("2054-05-21T08:00:00Z");
    expect(await status(missing)).toMatchObject({ state: "not_sent", reason: "number_missing" });
    expect(await status(invalid)).toMatchObject({ state: "not_sent", reason: "number_invalid" });
    expect(await status(several)).toMatchObject({ state: "not_sent", reason: "number_several" });
    expect(await status(shared)).toMatchObject({ state: "not_sent", reason: "number_shared" });
    expect(await status(review)).toMatchObject({ state: "not_sent", reason: "number_review" });
    expect(sent).toEqual([]);
  });

  it("lets a manual objection, a refusal and a withdrawal win, checking exactly one purpose", async () => {
    sent = [];
    const plugin = (
      await admin.query(
        "update weft.plugins set manifest=jsonb_set(manifest,'{data,consentEvidence}',$2) where company_id=$1 and plugin_id=$3 returning id",
        [
          COMPANY,
          {
            state: "web.state",
            proof: "web.proof",
            purposes: ["marketing", "service"],
            fields: { purpose: "use", proofRef: "proof", revoked: "withdrawn", revokedAt: "when" },
          },
          CONVERSATIONS_ID,
        ],
      )
    ).rows[0].id;
    try {
      const refuse = (who: string, purpose: string) =>
        admin.query(
          "insert into weft.consent_refusals(company_id,plugin,purpose,subject,decided_at,version) values($1,$2,$3,$4,now(),'1')",
          [COMPANY, plugin, purpose, who],
        );
      // A No to advertising on a marketing line blocks while the site names no purpose.
      const lia = await contact("Lia Purpose", "+1 202 555 0160");
      await refuse(lia, "marketing");
      const first = await meeting(lia, "2054-05-24T10:00");
      await run("2054-05-23T08:00:00Z");
      expect(await status(first)).toMatchObject({ state: "not_sent", reason: "refused" });
      // The site names the service purpose: it replaces the line purpose.
      await saveWebReminderSite(scope(), site({ purpose: "service" }));
      const second = await meeting(lia, "2054-05-25T10:00", "call");
      const max = await contact("Max Refused", "+1 202 555 0161");
      await refuse(max, "service");
      const third = await meeting(max, "2054-05-25T10:00");
      const nora = await contact("Nora Withdrawn", "+1 202 555 0162");
      const record = (
        await sql(
          "insert into weft.plugin_company_records(company_id,plugin,resource,record_key,label,value) values($1,$2,'web.state','w1','evidence',$3) returning id",
          [COMPANY, plugin, { use: "service", withdrawn: true, proof: "p1" }],
        )
      ).rows[0].id;
      await sql(
        "insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted) values($1,'plugin',$2,$3,'whatsapp','uncertain',true)",
        [COMPANY, record, nora],
      );
      const fourth = await meeting(nora, "2054-05-25T10:00");
      // A manual objection on the number wins on any line.
      const olga = await contact("Olga Objection", "+1 202 555 0163");
      await sql(
        "insert into weft.wa_oppositions(company_id,identity_key,manual) values($1,weft.wa_key($1,'p:12025550163'),true)",
        [COMPANY],
      );
      const fifth = await meeting(olga, "2054-05-25T10:00");
      await run("2054-05-24T08:00:00Z");
      expect(await status(second)).toMatchObject({ state: "sent" });
      expect(await status(third)).toMatchObject({ state: "not_sent", reason: "refused" });
      expect(await status(fourth)).toMatchObject({ state: "not_sent", reason: "refused" });
      expect(await status(fifth)).toMatchObject({ state: "not_sent", reason: "opposed" });
      expect(sent.map((s) => s.chatId)).toEqual(["12025550160@c.us"]);
    } finally {
      await admin.query(
        "update weft.plugins set manifest=manifest#-'{data,consentEvidence}' where id=$1",
        [plugin],
      );
      await saveWebReminderSite(scope(), site());
    }
  });

  it("follows a moved, cancelled or completed appointment and an after-sales visit", async () => {
    sent = [];
    const pia = await contact("Pia Moved", "+1 202 555 0170");
    const visit = await meeting(pia, "2054-05-26T10:00");
    expect(await due(visit)).toEqual(new Date("2054-05-25T08:00:00Z"));
    await sql("update weft.activities set scheduled_at=$1 where id=$2", [
      "2054-05-27T08:00:00Z",
      visit,
    ]);
    expect(await due(visit)).toEqual(new Date("2054-05-26T08:00:00Z"));
    await run("2054-05-25T08:00:00Z");
    expect(sent).toEqual([]);
    await run("2054-05-26T08:00:00Z");
    expect(sent.map((s) => s.text)).toEqual([expect.stringContaining("27/05/2054 10:00")]);
    // Moved after the reminder went: one more for the new time only.
    await sql("update weft.activities set scheduled_at=$1 where id=$2", [
      "2054-05-28T08:00:00Z",
      visit,
    ]);
    expect(await status(visit)).toMatchObject({ state: "planned" });
    await run("2054-05-27T08:00:00Z");
    await run("2054-05-27T08:05:00Z");
    expect(sent.map((s) => s.text)).toEqual([
      expect.stringContaining("27/05/2054 10:00"),
      expect.stringContaining("28/05/2054 10:00"),
    ]);
    // Completed and cancelled appointments send nothing.
    const done = await meeting(pia, "2054-05-29T10:00", "call");
    await sql("update weft.activities set outcome_code='done' where id=$1", [done]);
    const cancelled = await meeting(pia, "2054-05-29T11:00");
    await sql("update weft.activities set calendar_cancelled=true where id=$1", [cancelled]);
    await run("2054-05-28T09:00:00Z");
    expect(sent).toHaveLength(2);
    expect(await status(done)).toMatchObject({ state: "not_sent", reason: "completed" });
    expect(await status(cancelled)).toMatchObject({ state: "not_sent", reason: "cancelled" });
    // A scheduled after-sales visit of the site.
    const caseId = (await changeAfterSales(business, COMPANY, owner, {
      op: "create",
      kind: "ticket",
      contact: pia,
      detail: "Boiler",
    })) as string;
    await changeAfterSales(business, COMPANY, owner, {
      op: "assign",
      id: caseId,
      version: 1,
      assignee: owner.id,
    });
    await changeAfterSales(business, COMPANY, owner, {
      op: "schedule",
      id: caseId,
      version: 2,
      local: "2054-05-30T10:00",
    });
    expect(await status(caseId, owner, "after_sales")).toMatchObject({ state: "planned" });
    expect(await status(caseId, luca, "after_sales")).toBeNull();
    await changeAfterSales(business, COMPANY, owner, {
      op: "cancel",
      id: caseId,
      version: 3,
      reason: "Not needed",
      confirmed: true,
    });
    await run("2054-05-29T08:00:00Z");
    expect(sent).toHaveLength(2);
    expect(await status(caseId, owner, "after_sales")).toMatchObject({ state: "not_sent" });
  });

  it("stops a reminder booked too late and shows it", async () => {
    const rita = await contact("Rita Late", "+1 202 555 0175");
    const soon = new Date(Date.now() + 90 * 60000);
    const local = soon.toLocaleString("sv-SE", { timeZone: "Europe/Rome" }).slice(0, 16);
    const visit = await meeting(rita, local.replace(" ", "T"));
    expect(await status(visit)).toMatchObject({ state: "not_sent", reason: "too_late" });
    const facts = (
      await admin.query(
        "select c.body->>'outcome' as outcome from weft.audit_facts f join weft.audit_content c on c.fact_id=f.id where f.company_id=$1 and f.action_id='core.conversations.reminder.outcome' and c.body->>'activity_id'=$2",
        [COMPANY, visit],
      )
    ).rows;
    expect(facts).toEqual([{ outcome: "not_sent" }]);
  });

  it("holds both line limits, retries only a certain failure, and never sends an uncertain one twice", async () => {
    sent = [];
    await forget();
    await line("sales", milano, 1);
    const sara = await contact("Sara Limit", "+1 202 555 0180");
    const teo = await contact("Teo Limit", "+1 202 555 0181");
    const first = await meeting(sara, "2054-06-01T10:00");
    const second = await meeting(teo, "2054-06-01T10:00");
    await run("2054-05-31T08:00:00Z");
    expect(sent).toHaveLength(1);
    const waiting = sent[0]!.chatId === "12025550180@c.us" ? second : first;
    expect(await enrollment(waiting)).toMatchObject({
      state: "active",
      web_reason: "limit",
      delivery_status: "queued",
    });
    expect(await status(waiting)).toMatchObject({ state: "planned", reason: "limit" });
    await run("2054-05-31T08:00:30Z");
    expect(sent).toHaveLength(1);
    // The daily cap of the line moves the retry to the next day.
    await line("sales", milano, 5, 1);
    const now = () =>
      sql(
        "update weft.conversation_sequence_enrollments set next_due_at=now() where activity_id=$1",
        [waiting],
      );
    await now();
    await run(new Date(Date.now() + 1000));
    expect(sent).toHaveLength(1);
    const tomorrow = new Date();
    tomorrow.setUTCHours(24, 0, 0, 0);
    expect((await due(waiting)).getTime()).toBeGreaterThanOrEqual(tomorrow.getTime());
    await line("sales", milano);
    // The gateway refused before accepting: certainly not sent, try again.
    mode = "limited";
    await now();
    await run(new Date(Date.now() + 1000));
    expect(await enrollment(waiting)).toMatchObject({ state: "active", delivery_status: "queued" });
    // A refused attempt counts toward neither limit of the line.
    const refused = (await enrollment(waiting)).web_message;
    expect(
      (
        await admin.query("select web_attempt from weft.conversation_messages where id=$1", [
          refused,
        ])
      ).rows[0].web_attempt,
    ).toBeNull();
    // A lost answer is uncertain: never sent again, shown as uncertain.
    mode = "lost";
    await now();
    await run(new Date(Date.now() + 1000));
    mode = "ok";
    expect(sent).toHaveLength(2);
    expect(await status(waiting)).toMatchObject({ state: "uncertain" });
    await now().catch(() => undefined);
    await run("2054-05-31T08:30:00Z");
    expect(sent).toHaveLength(2);
    expect(await enrollment(waiting)).toMatchObject({ state: "paused", web_reason: "uncertain" });
    // A retry never goes past the appointment.
    const late = await meeting(sara, "2054-06-02T10:00", "call");
    await sql(
      "update weft.conversation_sequence_enrollments set state='paused',anchor_at=now()+interval '30 seconds' where activity_id=$1",
      [late],
    );
    await sql("select weft.web_reminder_retry($1,false)", [(await enrollment(late)).id]);
    expect(await enrollment(late)).toMatchObject({ state: "stopped_channel", web_reason: "limit" });
  });

  it("survives a crash between claim and result and two workers at once", async () => {
    sent = [];
    await forget();
    const queue = (at: string) =>
      inCompany((c) => c.query("select weft.conversation_sequences_run_internal($1)", [at]));
    const ugo = await contact("Ugo Crash", "+1 202 555 0190");
    const visit = await meeting(ugo, "2054-06-03T10:00");
    // The scheduler queues the message, then the worker stops before the claim.
    await queue("2054-06-02T08:00:00Z");
    const queued = await enrollment(visit);
    expect(queued.delivery_status).toBe("queued");
    // The lease brings the same message back, sent once by two workers.
    const at = new Date(new Date(queued.next_due_at).getTime() + 1000);
    await Promise.all([run(at), run(at)]);
    expect(sent).toHaveLength(1);
    const after = await enrollment(visit);
    expect(after.web_message).toBe(queued.web_message);
    expect(after.state).toBe("completed");
    // Two direct sends of one queued message: only one reaches the gateway.
    const vera = await contact("Vera Twice", "+1 202 555 0191");
    const other = await meeting(vera, "2054-06-03T10:00");
    await queue("2054-06-02T08:00:00Z");
    const message = (await enrollment(other)).web_message;
    const results = await Promise.all([
      sendWebReminder(jobs, COMPANY, message, transport),
      sendWebReminder(jobs, COMPANY, message, transport),
    ]);
    expect(results.filter((r) => r === "sent")).toHaveLength(1);
    expect(sent).toHaveLength(2);
    // A claim committed without a result stays uncertain and is not repeated.
    const zeno = await contact("Zeno Claim", "+1 202 555 0192");
    const third = await meeting(zeno, "2054-06-03T10:00");
    await queue("2054-06-02T08:00:00Z");
    const pending = (await enrollment(third)).web_message;
    const preview = await withCompany(
      jobs,
      COMPANY,
      async (c) =>
        (await c.query("select weft.web_reminder_send('preview',$1,'{}') as r", [pending])).rows[0]
          .r,
    );
    await withCompany(jobs, COMPANY, (c) =>
      c.query("select weft.web_reminder_send('claim',$1,$2)", [
        pending,
        { version: preview.version },
      ]),
    );
    expect(await sendWebReminder(jobs, COMPANY, pending, transport)).toBeNull();
    await run("2054-06-02T09:00:00Z");
    expect(sent).toHaveLength(2);
    expect(await status(third)).toMatchObject({ state: "uncertain" });
    // Cancelled between the queue and the send: the worker checks again.
    const ada = await contact("Ada Cancelled", "+1 202 555 0195");
    const fourth = await meeting(ada, "2054-06-03T10:00");
    await queue("2054-06-02T08:00:00Z");
    const waiting = (await enrollment(fourth)).web_message;
    await sql("update weft.activities set calendar_cancelled=true where id=$1", [fourth]);
    expect(await sendWebReminder(jobs, COMPANY, waiting, transport)).toBeNull();
    expect(sent).toHaveLength(2);
  });

  it("asks the site to choose between its lines and covers export and erasure", async () => {
    sent = [];
    await line("desk", milano);
    await saveWebReminderLine(scope(), "desk", true);
    const wes = await contact("Wes Lines", "+1 202 555 0193");
    const visit = await meeting(wes, "2054-06-05T10:00");
    await run("2054-06-04T08:00:00Z");
    expect(await status(visit)).toMatchObject({ state: "not_sent", reason: "choose_line" });
    const exported = (await personRights(business, COMPANY, owner, wes, "export")) as unknown as {
      data: { sequences: { reminder: string | null }[] };
    };
    expect(exported.data.sequences.map((s) => s.reminder)).toContain("choose_line");
    // Choosing the line plans the waiting reminder again, from that line.
    await saveWebReminderSite(scope(), site({ line: "desk" }));
    await plan();
    expect(await status(visit)).toMatchObject({ state: "planned", reason: null });
    await run("2054-06-04T08:00:00Z");
    const next = await meeting(wes, "2054-06-06T10:00", "call");
    await run("2054-06-05T08:00:00Z");
    expect(sent.map((s) => s.session)).toEqual(["desk", "desk"]);
    expect(await status(visit)).toMatchObject({ state: "sent" });
    expect(await status(next)).toMatchObject({ state: "sent" });
    // A person erased before the send gets nothing.
    const yara = await contact("Yara Erased", "+1 202 555 0194");
    const last = await meeting(yara, "2054-06-07T10:00");
    await inCompany((c) =>
      c.query("select weft.conversation_sequences_run_internal($1)", ["2054-06-06T08:00:00Z"]),
    );
    const message = (await enrollment(last)).web_message;
    expect(message).toBeTruthy();
    expect(await personRights(business, COMPANY, owner, yara, "erase")).toMatchObject({
      review: false,
    });
    // Erasure cancels the queued reminder; the worker would refuse it anyway.
    expect(
      (
        await admin.query("select delivery_status from weft.conversation_messages where id=$1", [
          message,
        ])
      ).rows[0]?.delivery_status ?? "removed",
    ).not.toBe("queued");
    expect(await sendWebReminder(jobs, COMPANY, message, transport)).toBeNull();
    await run("2054-06-06T09:00:00Z");
    expect(sent).toHaveLength(2);
    // Neither the appointment time nor the reason stays on the erased person's rows.
    expect(
      (
        await admin.query(
          "select state,web_reason,web_message,web_at,anchor_at,next_due_at from weft.conversation_sequence_enrollments where contact_id=$1",
          [yara],
        )
      ).rows,
    ).toEqual([
      {
        state: "stopped_access",
        web_reason: null,
        web_message: null,
        web_at: null,
        anchor_at: null,
        next_due_at: null,
      },
    ]);
    expect(
      (
        await admin.query("select web_enrollment from weft.conversation_messages where id=$1", [
          message,
        ])
      ).rows,
    ).toEqual([{ web_enrollment: null }]);
  });
});

describe("WhatsApp Web reminders: review cases", { timeout: 90000 }, () => {
  const to = (digits: string) => sent.filter((s) => s.chatId === `${digits}@c.us`);
  const queue = (at: string) =>
    inCompany((c) => c.query("select weft.conversation_sequences_run_internal($1)", [at]));
  const threads = async (digits: string) =>
    (
      await admin.query(
        "select * from weft.conversation_threads where company_id=$1 and peer_phone=$2 order by last_message_at",
        [COMPANY, digits],
      )
    ).rows;
  const message = async (id: string) =>
    (await admin.query("select * from weft.conversation_messages where id=$1", [id])).rows[0];
  // A newer conversation of the person, on the line of the queued message.
  const newer = async (id: string) =>
    (
      await admin.query(
        "insert into weft.conversation_threads(company_id,channel_id,received_by,contact_id,claimed_by,wa_peer,peer_phone,peer_name,awaiting_reply,last_message_at) select company_id,channel_id,received_by,contact_id,claimed_by,'u:'||(100000000000000+floor(random()*1e14))::bigint||'@lid',peer_phone,peer_name,false,now()+interval '1 day' from weft.conversation_threads where id=$1 returning id,substr(wa_peer,3) as chat",
        [(await message(id)).thread_id],
      )
    ).rows[0] as { id: string; chat: string };
  // The person wrote there too, so the text stays the same and only the
  // conversation differs.
  const wrote = async (id: string) => {
    const thread = await newer(id);
    await inCompany(async (client) => {
      await client.query("set local session_replication_role=replica");
      await client.query(
        "insert into weft.conversation_messages select (jsonb_populate_record(m,jsonb_build_object('id',gen_random_uuid(),'thread_id',$2::uuid,'external_id',null))).* from weft.conversation_messages m where m.thread_id=$1 and m.direction='inbound' limit 1",
        [(await message(id)).thread_id, thread.id],
      );
    });
    return thread.chat;
  };
  const send = (op: string, id: string, args: object = {}) =>
    withCompany(
      jobs,
      COMPANY,
      async (c) =>
        (await c.query("select weft.web_reminder_send($1,$2,$3) as r", [op, id, args])).rows[0].r,
    );
  const assign = (who: string, person: string) =>
    sql("update weft.contacts set assignee=$2 where id=$1", [who, person]);
  const refuse = (plugin: string, who: string) =>
    admin.query(
      "insert into weft.consent_refusals(company_id,plugin,purpose,subject,decided_at,version) values($1,$2,'marketing',$3,now(),'1')",
      [COMPANY, plugin, who],
    );
  const salesChannel = async () =>
    (
      await admin.query(
        "select channel_id from weft.wa_lines where company_id=$1 and account='web:sales'",
        [COMPANY],
      )
    ).rows[0].channel_id as string;
  const pluginId = async (key: string) =>
    (
      await admin.query("select id from weft.plugins where company_id=$1 and plugin_id=$2", [
        COMPANY,
        key,
      ])
    ).rows[0].id as string;

  // One line per site again: the desk line of the previous block goes quiet.
  beforeAll(async () => {
    await line("sales", milano, 20);
    await saveWebReminderLine(scope(), "desk", false);
    await saveWebReminderSite(scope(), site());
    await plan();
  });
  // Earlier sends count toward the daily and per-minute limits of the line.
  beforeEach(async () => {
    sent = [];
    await admin.query(
      "update weft.conversation_messages set web_attempt=web_attempt-interval '2 days' where web_attempt is not null",
    );
  });

  it("follows the appointment's person after a merge is undone", async () => {
    const amy = await contact("Amy Split", "+1 202 555 0200");
    const bob = await contact("Bob Split", "+1 202 555 0201");
    const visit = await meeting(amy, "2055-01-10T10:00");
    await mergeContacts(business, COMPANY, owner, bob, amy);
    // Planned again while merged: the reminder names the survivor.
    await saveWebReminderSite(scope(), site());
    await plan();
    expect((await enrollment(visit)).contact_id).toBe(bob);
    await unmergeContacts(business, COMPANY, owner, bob, amy);
    await run("2055-01-09T09:00:00Z");
    expect(to("12025550201")).toEqual([]);
    expect(to("12025550200").map((s) => s.text)).toEqual([
      expect.stringContaining("10/01/2055 10:00"),
    ]);
    expect((await enrollment(visit)).contact_id).toBe(amy);
    // Queued while merged, then the merge is undone before the send.
    const cleo = await contact("Cleo Split", "+1 202 555 0202");
    const dan = await contact("Dan Split", undefined);
    const second = await meeting(cleo, "2055-01-11T10:00");
    await mergeContacts(business, COMPANY, owner, dan, cleo);
    await saveWebReminderSite(scope(), site());
    await plan();
    await queue("2055-01-10T09:00:00Z");
    const queued = await enrollment(second);
    expect(queued).toMatchObject({ contact_id: dan, delivery_status: "queued" });
    await unmergeContacts(business, COMPANY, owner, dan, cleo);
    expect(await sendWebReminder(jobs, COMPANY, queued.web_message, transport)).toBeNull();
    // The scheduler takes it back for the appointment's person, who still has
    // a conversation of that number linked to the other contact.
    expect(await enrollment(second)).toMatchObject({ state: "active", web_message: null });
    await run("2055-01-10T09:10:00Z");
    expect(to("12025550202")).toEqual([]);
    expect(await enrollment(second)).toMatchObject({
      contact_id: cleo,
      web_reason: "number_review",
    });
  });

  it("finds a refusal or withdrawal anywhere in the merge tree, also with the consent plugin off", async () => {
    const off = (
      await admin.query(
        "insert into weft.plugins(company_id,plugin_id,manifest,state) values($1,'com.example.consent',$2,'disabled') returning id",
        [
          COMPANY,
          {
            id: "com.example.consent",
            data: {
              consentEvidence: {
                state: "c.state",
                proof: "c.proof",
                purposes: ["marketing"],
                fields: {
                  purpose: "use",
                  proofRef: "proof",
                  revoked: "withdrawn",
                  revokedAt: "when",
                },
              },
            },
          },
        ],
      )
    ).rows[0].id as string;
    const plain = await pluginId("com.weft.whatsapp-web");
    // A No kept by a plugin that declares no consent evidence, given by a
    // contact that was later merged into another.
    const ola = await contact("Ola Merged", "+1 202 555 0210");
    const kai = await contact("Kai Merged", undefined);
    await refuse(plain, ola);
    await mergeContacts(business, COMPANY, owner, kai, ola);
    const first = await meeting(kai, "2055-01-13T10:00");
    const una = await contact("Una Plain", "+1 202 555 0211");
    await refuse(plain, una);
    const second = await meeting(una, "2055-01-13T10:00");
    // A withdrawal recorded by the consent plugin, now off, for a contact
    // that was later merged into another.
    const vic = await contact("Vic Withdrawn", "+1 202 555 0212");
    const record = (
      await sql(
        "insert into weft.plugin_company_records(company_id,plugin,resource,record_key,label,value) values($1,$2,'c.state','w2','evidence',$3) returning id",
        [COMPANY, off, { use: "marketing", withdrawn: true, proof: "p2" }],
      )
    ).rows[0].id;
    await sql(
      "insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted) values($1,'plugin',$2,$3,'whatsapp','uncertain',true)",
      [COMPANY, record, vic],
    );
    const wyn = await contact("Wyn Kept", undefined);
    await mergeContacts(business, COMPANY, owner, wyn, vic);
    const third = await meeting(wyn, "2055-01-13T10:00");
    await run("2055-01-12T09:00:00Z");
    for (const id of [first, second, third])
      expect(await status(id)).toMatchObject({ state: "not_sent", reason: "refused" });
    expect([...to("12025550210"), ...to("12025550211"), ...to("12025550212")]).toEqual([]);
  });

  it("keeps STOP and an objection after the number changes or a merge brings another number", async () => {
    const cora = await contact("Cora Moved", "+1 202 555 0220");
    expect(await inbound("sales", "12025550220", "Ciao")).toBe(204);
    expect(await inbound("sales", "12025550220", "STOP")).toBe(204);
    await sql(
      "update weft.contact_channels set value='+1 202 555 0221' where contact_id=$1 and kind='phone'",
      [cora],
    );
    const first = await meeting(cora, "2055-01-14T10:00");
    // An objection on the number of a contact later merged into one with another number.
    const dora = await contact("Dora Old", "+1 202 555 0222");
    expect(await inbound("sales", "12025550222", "Ciao")).toBe(204);
    await sql(
      "insert into weft.wa_oppositions(company_id,identity_key,manual) values($1,weft.wa_key($1,'p:12025550222'),true)",
      [COMPANY],
    );
    const ezra = await contact("Ezra New", undefined);
    await mergeContacts(business, COMPANY, owner, ezra, dora);
    await sql(
      "update weft.contact_channels set value='+1 202 555 0223' where contact_id=$1 and kind='phone'",
      [ezra],
    );
    const second = await meeting(ezra, "2055-01-14T10:00");
    await run("2055-01-13T09:00:00Z");
    expect(await status(first)).toMatchObject({ state: "not_sent", reason: "opposed" });
    expect(await status(second)).toMatchObject({ state: "not_sent", reason: "opposed" });
    expect([...to("12025550221"), ...to("12025550223")]).toEqual([]);
  });

  it("keeps a reminder moved inside the window to less than a day ahead", async () => {
    await saveWebReminderSite(scope(), site({ from: "00:00", until: "23:59" }));
    try {
      const gil = await contact("Gil Soon", "+1 202 555 0230");
      const visit = await meeting(gil, "2055-01-20T10:00");
      const soon = new Date(Date.now() + 4 * 3600000);
      await sql("update weft.activities set scheduled_at=$1 where id=$2", [
        soon.toISOString(),
        visit,
      ]);
      const e = await enrollment(visit);
      expect(e).toMatchObject({ state: "active", stop_reason: null });
      expect(new Date(e.next_due_at).getTime()).toBeLessThanOrEqual(Date.now() + 60000);
      await run(new Date(Date.now() + 1000));
      expect(to("12025550230")).toHaveLength(1);
    } finally {
      await saveWebReminderSite(scope(), site());
    }
  });

  it("runs the reminder path only for a managed sequence and refuses unknown step keys", async () => {
    const step = { stepOrder: 1, delayMinutes: -1440, body: "x" };
    await sql("select weft.conversation_validate_steps_for($1::jsonb,'before_appointment')", [
      JSON.stringify([step]),
    ]);
    await expect(
      sql("select weft.conversation_validate_steps_for($1::jsonb,'before_appointment')", [
        JSON.stringify([{ ...step, webWindow: ["09:00", "19:00"] }]),
      ]),
    ).rejects.toThrow(/invalid sequence step/);
    const hal = await contact("Hal Plain", "+1 202 555 0240");
    const visit = await meeting(hal, "2055-01-21T10:00");
    const managed = await enrollment(visit);
    // An ordinary sequence that copies the reminder steps stays ordinary.
    const copy = (
      await sql(
        "insert into weft.conversation_sequences(company_id,slug,name,trigger_kind,channel_kind,line_key,steps,active,created_by,updated_by) select company_id,'plain-copy',name,trigger_kind,channel_kind,line_key,steps,true,created_by,updated_by from weft.conversation_sequences where id=$1 returning id",
        [managed.sequence_id],
      )
    ).rows[0].id;
    try {
      const plain = (
        await sql(
          "insert into weft.conversation_sequence_enrollments(company_id,sequence_id,contact_id,activity_id,author_id,channel_kind,line_key,trigger_kind,anchor_at,state,current_step,next_due_at,enrolled_at,step_snapshot,name_snapshot) select company_id,$2,contact_id,activity_id,author_id,channel_kind,line_key,trigger_kind,anchor_at,state,current_step,next_due_at,enrolled_at,step_snapshot,name_snapshot from weft.conversation_sequence_enrollments where id=$1 returning id",
          [managed.id, copy],
        )
      ).rows[0].id;
      await run("2055-01-20T09:00:00Z");
      expect(to("12025550240")).toHaveLength(1);
      expect(
        (
          await admin.query(
            "select web_reason,web_message from weft.conversation_sequence_enrollments where id=$1",
            [plain],
          )
        ).rows[0],
      ).toEqual({ web_reason: null, web_message: null });
    } finally {
      await admin.query("update weft.conversation_sequences set active=false where id=$1", [copy]);
    }
    // Saving an ordinary sequence under the managed slug changes nothing.
    const before = (
      await admin.query("select slug,name,steps from weft.conversation_sequences where id=$1", [
        managed.sequence_id,
      ])
    ).rows[0];
    await saveConversationSequence(business, COMPANY, owner, {
      slug: before.slug,
      name: "Taken",
      triggerKind: "before_appointment",
      channelKind: "whatsapp_web",
      lineKey: "sales",
      steps: [{ delayMinutes: -60, body: "Other" }],
    }).catch(() => null);
    expect(
      (
        await admin.query("select slug,name,steps from weft.conversation_sequences where id=$1", [
          managed.sequence_id,
        ])
      ).rows[0],
    ).toEqual(before);
  });

  it("plans a line turned on with the site defaults, in batches, and hides a case of another site", async () => {
    const people: string[] = [];
    for (let i = 0; i < 5; i++) {
      const who = await contact(`Turin ${i}`, `+1 202 555 025${i}`, torino);
      people.push(await meeting(who, `2055-02-0${i + 1}T10:00`));
    }
    // A Milano contact whose after-sales case belongs to Torino.
    const mia = await contact("Mia Case", "+1 202 555 0259");
    const caseId = (await changeAfterSales(business, COMPANY, owner, {
      op: "create",
      kind: "ticket",
      contact: mia,
      detail: "Boiler",
    })) as string;
    await sql("update weft.after_sales set site_id=$1 where id=$2", [torino, caseId]);
    await changeAfterSales(business, COMPANY, owner, {
      op: "assign",
      id: caseId,
      version: 1,
      assignee: owner.id,
    });
    await changeAfterSales(business, COMPANY, owner, {
      op: "schedule",
      id: caseId,
      version: 2,
      local: "2055-02-10T10:00",
    });
    // Turning the line on without saving the site form uses the defaults.
    await saveWebReminderLine(scope(), "turin", true);
    expect((await webReminders(scope()))?.sites).toContainEqual(
      expect.objectContaining({ site: torino, offset: 1440, from: "09:00", until: "19:00" }),
    );
    let batches = 0;
    while (
      await withCompany(
        jobs,
        COMPANY,
        async (c) => (await c.query("select weft.web_reminder_plan_batch(2) as more")).rows[0].more,
      )
    )
      batches++;
    // Seven appointments in batches of two, then the pass ends.
    expect(batches).toBe(4);
    for (const id of people) expect(await enrollment(id)).toMatchObject({ state: "active" });
    expect(await status(caseId, owner, "after_sales")).toMatchObject({ state: "planned" });
    expect(await status(caseId, giulia, "after_sales")).toBeNull();
    // A line turned off shows why nothing goes.
    await saveWebReminderLine(scope(), "turin", false);
    expect(await status(people[0]!)).toMatchObject({ state: "not_sent", reason: "no_line" });
  });

  it("sends when nobody or a non-operator is in charge, from the shared queue, without wider rights", async () => {
    const ivy = await contact("Ivy Sales", "+1 202 555 0260");
    await assign(ivy, piero.id);
    const first = await meeting(ivy, "2055-01-22T10:00");
    // Wrote while the owner was in charge, then handed to Piero: the old
    // conversation stays with the owner's queue rights, the reminder goes shared.
    const lin = await contact("Lin Handed", "+1 202 555 0264");
    expect(await inbound("sales", "12025550264", "Ciao")).toBe(204);
    await assign(lin, piero.id);
    const handed = await meeting(lin, "2055-01-22T10:00");
    // In charge: a person of another site, never an operator of this line.
    const nil = await contact("Nil Elsewhere", "+1 202 555 0261");
    await assign(nil, luca.id);
    await meeting(nil, "2055-01-22T10:00");
    // The first operator who may write: a read-only operator is skipped.
    await sql(
      "update weft.conversation_queues q set operators=$2::uuid[] from weft.wa_lines l where l.company_id=$1 and l.account='web:sales' and q.company_id=l.company_id and q.channel_id=l.channel_id",
      [COMPANY, [reader.id, owner.id, giulia.id]],
    );
    try {
      await run("2055-01-21T09:00:00Z");
    } finally {
      await line("sales", milano, 20);
    }
    expect(to("12025550260")).toHaveLength(1);
    expect(to("12025550261")).toHaveLength(1);
    expect(to("12025550264")).toHaveLength(1);
    expect(
      (
        await admin.query("select contact_id from weft.conversation_threads where id=$1", [
          (await enrollment(handed)).message_thread,
        ])
      ).rows[0].contact_id,
    ).toBeNull();
    const e = await enrollment(first);
    const thread = (
      await admin.query("select * from weft.conversation_threads where id=$1", [e.message_thread])
    ).rows[0];
    expect(thread).toMatchObject({ contact_id: null, claimed_by: null });
    expect((await message(e.web_message)).author_id).toBe(owner.id);
    // Piero reads no conversation and sends no reply.
    expect(await readConversationThread(business, COMPANY, piero, thread.id)).toBeNull();
    const reply = await sendConversationReply(business, COMPANY, piero, {
      threadId: thread.id,
      body: "Anything else?",
      clientKey: "reply.piero",
      whatsappTransport: transport,
    }).catch(() => null);
    expect(reply?.deliveryStatus ?? "refused").not.toBe("sent");
    expect(to("12025550260")).toHaveLength(1);
    // The answer arrives in the shared queue, in the same conversation.
    expect(await inbound("sales", "12025550260", "Grazie")).toBe(204);
    expect(
      (
        await admin.query(
          "select id from weft.conversation_messages where direction='inbound' and thread_id=$1",
          [thread.id],
        )
      ).rows,
    ).toHaveLength(1);
    // Reassigned between the queue and the send: the new person in charge writes.
    const joy = await contact("Joy Moved", "+1 202 555 0262");
    const kit = await contact("Kit Moved", "+1 202 555 0263");
    await assign(joy, owner.id);
    await assign(kit, owner.id);
    const third = await meeting(joy, "2055-01-23T10:00");
    const fourth = await meeting(kit, "2055-01-23T10:00");
    await queue("2055-01-22T09:00:00Z");
    const queued = (await enrollment(third)).web_message;
    expect((await message(queued)).author_id).toBe(owner.id);
    await assign(joy, giulia.id);
    await assign(kit, giulia.id);
    // Checked again before the claim, and when the scheduler takes it back.
    expect(await sendWebReminder(jobs, COMPANY, queued, transport)).toBeNull();
    await run("2055-01-22T09:06:00Z");
    expect(to("12025550262")).toHaveLength(1);
    expect(to("12025550263")).toHaveLength(1);
    for (const id of [third, fourth])
      expect((await message((await enrollment(id)).web_message)).author_id).toBe(giulia.id);
  });

  it("lets a reminder in only where its author may write", async () => {
    const gus = await contact("Gus Held", "+1 202 555 0270");
    const visit = await meeting(gus, "2055-01-24T10:00");
    const enrolled = (await enrollment(visit)).id;
    const channel = await salesChannel();
    const thread = async (claimed: string | null) =>
      (
        await sql(
          "insert into weft.conversation_threads(company_id,channel_id,received_by,claimed_by,wa_peer,peer_phone,peer_name,awaiting_reply) values($1,$2,$3,$4,'p:12025550270','12025550270','12025550270',false) returning id",
          [COMPANY, channel, owner.id, claimed],
        )
      ).rows[0].id as string;
    const write = (into: string, author: string, reminder: string | null) =>
      sql(
        "insert into weft.conversation_messages(company_id,channel_id,thread_id,direction,author_id,client_key,delivery_status,body,origin,label,web_enrollment) values($1,$2,$3,'outbound',$4,$5,'sent','x','whatsapp','uncertain',$6)",
        [COMPANY, channel, into, author, `test:${randomUUID()}`, reminder],
      );
    const shared = await thread(null);
    const held = await thread(giulia.id);
    await expect(write(shared, owner.id, null)).rejects.toThrow();
    await expect(write(shared, reader.id, enrolled)).rejects.toThrow();
    await expect(write(held, owner.id, enrolled)).rejects.toThrow();
    await write(shared, owner.id, enrolled);
    await sql("update weft.conversation_threads set state='archived' where id=any($1)", [
      [shared, held],
    ]);
  });

  it("keeps a number under review while the shared queue holds an undecided conversation", async () => {
    const channel = await salesChannel();
    const other = (
      await admin.query("select id from weft.conversation_threads where company_id=$1 limit 1", [
        COMPANY,
      ])
    ).rows[0].id;
    const hugo = await contact("Hugo Cover", "+1 202 555 0275");
    const ines = await contact("Ines Reviewed", "+1 202 555 0276");
    for (const who of [hugo, ines]) await assign(who, piero.id);
    await sql(
      "insert into weft.conversation_threads(company_id,channel_id,received_by,wa_peer,peer_phone,peer_name,awaiting_reply,web_cover) values($1,$2,$3,'p:12025550275','12025550275','12025550275',false,$4)",
      [COMPANY, channel, owner.id, other],
    );
    await sql(
      "insert into weft.conversation_threads(company_id,channel_id,received_by,wa_peer,peer_phone,peer_name,awaiting_reply,web_reviewed) values($1,$2,$3,'p:12025550276','12025550276','12025550276',false,true)",
      [COMPANY, channel, owner.id],
    );
    const first = await meeting(hugo, "2055-01-27T10:00");
    const second = await meeting(ines, "2055-01-27T10:00");
    await run("2055-01-26T09:00:00Z");
    for (const id of [first, second])
      expect(await status(id)).toMatchObject({ state: "not_sent", reason: "number_review" });
    expect([...to("12025550275"), ...to("12025550276")]).toEqual([]);
  });

  it("opens no conversation for an opposed or refused person who never wrote", async () => {
    const kim = await contact("Kim Opposed", "+1 202 555 0271");
    await sql(
      "insert into weft.wa_oppositions(company_id,identity_key,manual) values($1,weft.wa_key($1,'p:12025550271'),true)",
      [COMPANY],
    );
    const first = await meeting(kim, "2055-01-25T10:00");
    const lou = await contact("Lou Refused", "+1 202 555 0272");
    await refuse(await pluginId(CONVERSATIONS_ID), lou);
    const second = await meeting(lou, "2055-01-25T10:00");
    await run("2055-01-24T09:00:00Z");
    expect(await status(first)).toMatchObject({ state: "not_sent", reason: "opposed" });
    expect(await status(second)).toMatchObject({ state: "not_sent", reason: "refused" });
    expect(await threads("12025550271")).toEqual([]);
    expect(await threads("12025550272")).toEqual([]);
  });

  it("puts each stored name on one clean line without links and keeps the stored name", async () => {
    const odd = "Milano\nhttps://evil.example/x \u202e www.trap.test visita\u200b shop.example";
    await admin.query("update weft.sites set name=$2 where id=$1", [milano, odd]);
    try {
      const max = await contact("Max Clean", "+1 202 555 0280");
      await meeting(max, "2055-01-26T10:00");
      await run("2055-01-25T09:00:00Z");
      expect(to("12025550280").map((s) => s.text)).toEqual([
        "Ti scrive Bottega Esempio (Milano visita shop example).\n" +
          "Promemoria appuntamento presso Bottega Esempio (Milano visita shop example) il 26/01/2055 10:00.\n" +
          "Rispondi STOP per non ricevere più questi messaggi.",
      ]);
      expect(
        (await admin.query("select name from weft.sites where id=$1", [milano])).rows[0].name,
      ).toBe(odd);
      expect(
        (await sql("select weft.web_reminder_clean($1) as v", ["\u0007\u2066 \n"])).rows[0].v,
      ).toBe("-");
    } finally {
      await admin.query("update weft.sites set name='Milano' where id=$1", [milano]);
    }
  });

  it("updates reminders still to be sent when the settings change and spaces the sends of a line", async () => {
    const ned = await contact("Ned Offset", "+1 202 555 0290");
    const visit = await meeting(ned, "2055-02-20T10:00");
    expect(await due(visit)).toEqual(new Date("2055-02-19T09:00:00Z"));
    try {
      await saveWebReminderSite(scope(), site({ offset: 2880 }));
      await plan();
      expect(await due(visit)).toEqual(new Date("2055-02-18T09:00:00Z"));
      await saveWebReminderSite(scope(), site());
      await plan();
      expect(await due(visit)).toEqual(new Date("2055-02-19T09:00:00Z"));
      // A new language replaces the queued text.
      await queue("2055-02-19T09:00:00Z");
      const queued = (await enrollment(visit)).web_message;
      await saveWebReminderSite(scope(), site({ locale: "en" }));
      await plan();
      expect((await message(queued)).delivery_status).toBe("failed");
      const oli = await contact("Oli Pace", "+1 202 555 0291");
      await meeting(oli, "2055-02-20T10:00");
      await runConversationSequences(jobs, COMPANY, "2055-02-19T09:05:00Z", transport, {
        pauseMs: 400,
      });
    } finally {
      await saveWebReminderSite(scope(), site());
    }
    expect(to("12025550290").map((s) => s.text)).toEqual([
      expect.stringContaining("Appointment reminder"),
    ]);
    expect(to("12025550291")).toHaveLength(1);
    const at = (digits: string) => stamps.get(`${digits}@c.us`)!;
    expect(Math.abs(at("12025550291") - at("12025550290"))).toBeGreaterThanOrEqual(400);
  });

  it("skips a person with a pending rights request, an imported appointment, and counts an imported message as none", async () => {
    const ray = await contact("Ray Rights", "+1 202 555 0300");
    const held = await meeting(ray, "2055-03-12T10:00");
    await admin.query(
      "insert into weft.person_rights(company_id,id,ordinal,operation,subject_id) select $1,gen_random_uuid(),coalesce(max(ordinal),0)+1,5,$2 from weft.person_rights where company_id=$1",
      [COMPANY, ray],
    );
    const bo = await contact("Bo Receipt", "+1 202 555 0301");
    const imported = await meeting(bo, "2055-03-12T10:00");
    await inCompany(async (c) => {
      await c.query("set local session_replication_role=replica");
      await c.query("update weft.activities set receipt_id=gen_random_uuid() where id=$1", [
        imported,
      ]);
    });
    const ann = await contact("Ann Imported", "+1 202 555 0302");
    expect(await inbound("sales", "12025550302", "Old")).toBe(204);
    await admin.query(
      "update weft.conversation_messages set imported=true where thread_id in (select id from weft.conversation_threads where peer_phone='12025550302')",
    );
    await meeting(ann, "2055-03-12T10:00");
    await run("2055-03-11T09:00:00Z");
    expect([...to("12025550300"), ...to("12025550301")]).toEqual([]);
    expect(await status(held)).toMatchObject({ state: "not_sent", reason: "blocked" });
    expect(to("12025550302").map((s) => s.text)).toEqual([expect.stringMatching(/^Ti scrive/)]);
  });

  it("claims only with the current key, keeps a given result, and refuses a changed text or conversation", async () => {
    const cy = await contact("Cy Key", "+1 202 555 0310");
    const dee = await contact("Dee Name", "+1 202 555 0311");
    const eve = await contact("Eve Thread", "+1 202 555 0312");
    const fred = await contact("Fred Name", "+1 202 555 0313");
    expect(await inbound("sales", "12025550312", "Hi")).toBe(204);
    const first = await meeting(cy, "2055-03-16T10:00");
    const second = await meeting(dee, "2055-03-16T10:00");
    const third = await meeting(eve, "2055-03-16T10:00");
    const fourth = await meeting(fred, "2055-03-16T10:00");
    await queue("2055-03-15T09:00:00Z");
    const [a, b, c] = await Promise.all(
      [first, second, third, fourth].map(
        async (id) => (await enrollment(id)).web_message as string,
      ),
    );
    // Another key version claims nothing.
    const preview = await send("preview", a!);
    expect(await send("claim", a!, { version: randomUUID() })).toBeNull();
    expect((await message(a!)).delivery_status).toBe("queued");
    // A result once recorded is never replaced by a later refusal.
    expect(await send("claim", a!, { version: preview.version })).toEqual({ claimed: true });
    await admin.query("update weft.conversation_messages set external_id='x-1' where id=$1", [a]);
    await send("finish", a!, { status: "limited" });
    expect((await message(a!)).delivery_status).toBe("uncertain");
    // The reply path never touches a reminder.
    expect(
      await asViewer(
        business,
        COMPANY,
        owner,
        async (client) =>
          (await client.query("select weft.web_send('preview',$1,'{}') as r", [c])).rows[0].r,
      ),
    ).toBeNull();
    expect((await message(c!)).delivery_status).toBe("queued");
    // A newer conversation of the person between the queue and the claim.
    await wrote(c!);
    expect(await sendWebReminder(jobs, COMPANY, c!, transport)).toBeNull();
    // A new company name between the queue and the claim: refused, then planned again.
    await admin.query("update weft.companies set name='Bottega Nuova' where id=$1", [COMPANY]);
    try {
      expect(await sendWebReminder(jobs, COMPANY, b!, transport)).toBeNull();
      expect(await enrollment(second)).toMatchObject({ state: "active", web_message: null });
      await run("2055-03-15T09:10:00Z");
    } finally {
      await admin.query("update weft.companies set name='Bottega Esempio' where id=$1", [COMPANY]);
    }
    // Taken back by the scheduler with the new text.
    for (const digits of ["12025550311", "12025550313"])
      expect(to(digits).map((s) => s.text)).toEqual([expect.stringContaining("Bottega Nuova")]);
    expect([...to("12025550310"), ...to("12025550312")]).toEqual([]);
  });

  it("takes a queued reminder back into the person's newer conversation", async () => {
    const gail = await contact("Gail Thread", "+1 202 555 0314");
    expect(await inbound("sales", "12025550314", "Hi")).toBe(204);
    const visit = await meeting(gail, "2055-03-18T10:00");
    await queue("2055-03-17T09:00:00Z");
    const queued = (await enrollment(visit)).web_message as string;
    const moved = await wrote(queued);
    await run("2055-03-17T09:06:00Z");
    expect(sent.filter((s) => s.chatId === moved)).toHaveLength(1);
    expect(to("12025550314")).toEqual([]);
    expect((await message(queued)).delivery_status).toBe("failed");
  });

  it("plans a late worker's reminder again inside the window", async () => {
    const fay = await contact("Fay Late", "+1 202 555 0320");
    const visit = await meeting(fay, "2055-03-20T16:00");
    expect(await due(visit)).toEqual(new Date("2055-03-19T15:00:00Z"));
    await run("2055-03-19T19:00:00Z");
    expect(to("12025550320")).toEqual([]);
    expect(await due(visit)).toEqual(new Date("2055-03-20T08:00:00Z"));
  });

  it("shows nothing for a past or unscheduled appointment", async () => {
    const rex = await contact("Rex Past", "+1 202 555 0330");
    const old = await meeting(rex, "2020-01-01T10:00");
    const next = await meeting(rex, "2055-03-25T10:00", "call");
    expect(await webReminderStatuses(scope(), "activity", [old, next])).toEqual({
      [next]: expect.objectContaining({ state: "planned", zone: "Europe/Rome" }),
    });
    const open = (await changeAfterSales(business, COMPANY, owner, {
      op: "create",
      kind: "ticket",
      contact: rex,
      detail: "Boiler",
    })) as string;
    expect(await webReminderStatuses(scope(), "after_sales", [open])).toEqual({});
  });

  it("keeps every amendment of shared functions and refuses to resume a reminder", async () => {
    const amended: [string, string][] = [
      [
        "conversation_auto_enroll(text,uuid,timestamp with time zone,text,uuid,uuid)",
        "s.web_site is null",
      ],
      [
        "conversation_sequence_save(uuid,text,text,text,text,text,jsonb,boolean,jsonb)",
        "weft.conversation_sequences.web_site is null",
      ],
      ["conversation_validate_steps_for(jsonb,text)", "'sendHourUtc','sendHourLocal'"],
      [
        "conversation_sequences_prepare(timestamp with time zone,uuid)",
        "weft.web_reminder_step(enr.id, run_at)",
      ],
      ["conversation_sequences_prepare(timestamp with time zone,uuid)", "'web', web_deliveries"],
      [
        "conversation_recalculate_anchor(uuid,uuid,timestamp with time zone,text)",
        "weft.web_reminder_track(enr.activity_id, enr.after_sales_id)",
      ],
      [
        "conversation_sequence_enrollment_change(uuid,uuid,text,uuid,timestamp with time zone)",
        "'cannot_resume'",
      ],
      [
        "wa_prepare()",
        "new.web_enrollment is not null and coalesce(weft.queue_holder(t,q),new.author_id)",
      ],
      ["web_send(text,uuid,jsonb)", "and web_enrollment is null for update"],
      ["person_request(uuid,text)", "'reminder',e.web_reason"],
      ["erase_subject(uuid)", "web_appointment=null,web_enrollment=null,"],
      ["erase_subject(uuid)", "weft.web_reminder_managed(sequence_id) is not null"],
    ];
    for (const [signature, text] of amended)
      expect(
        (
          await admin.query("select pg_get_functiondef($1::regprocedure) as src", [
            `weft.${signature}`,
          ])
        ).rows[0].src,
        signature,
      ).toContain(text);
    const sid = await contact("Sid Resume", undefined);
    const visit = await meeting(sid, "2055-03-27T10:00");
    await run("2055-03-26T09:00:00Z");
    const e = await enrollment(visit);
    expect(e).toMatchObject({ state: "stopped_channel", web_reason: "number_missing" });
    expect(
      await changeConversationEnrollment(business, COMPANY, owner, {
        enrollmentId: e.id,
        op: "resume",
      }),
    ).toMatchObject({ changed: false, reason: "cannot_resume" });
  });

  it("never sends again after a restore a reminder whose moment came before it", async () => {
    const pam = await contact("Pam Restored", "+1 202 555 0340");
    const past = await meeting(pam, "2055-04-01T10:00");
    const quin = await contact("Quin Later", "+1 202 555 0341");
    const later = await meeting(quin, "2055-04-01T10:00");
    await sql(
      "update weft.conversation_sequence_enrollments set next_due_at=now()-interval '1 hour' where activity_id=$1",
      [past],
    );
    const journal = (
      await admin.query(
        "select id,ordinal::integer,operation,subject_id as subject from weft.person_rights where company_id=$1 order by ordinal",
        [COMPANY],
      )
    ).rows;
    const migrator = database.pool(MIGRATOR_ROLE);
    await replayRights(
      migrator,
      COMPANY,
      {
        replicate: async () => undefined,
        verifiedSnapshot: async () => ({ entries: journal, head: journal.length }),
      },
      [...coreStores],
      new Map(),
    );
    expect(await status(past)).toMatchObject({ state: "not_sent", reason: "restored" });
    expect(await status(later)).toMatchObject({ state: "planned" });
    await run("2055-03-31T09:00:00Z");
    expect(to("12025550340")).toEqual([]);
    expect(to("12025550341")).toHaveLength(1);
  });
});
