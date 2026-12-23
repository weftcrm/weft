// SPDX-License-Identifier: AGPL-3.0-only
// Automatic appointment reminders on WhatsApp Web (S88b), on PostgreSQL 18 and
// 19, against a simulated gateway only. A reminder may reach a person who never
// wrote. STOP, a manual objection and a refusal or withdrawal for the checked
// purpose still win, and replies keep the first-contact and 24-hour rules.

import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  AFTER_SALES,
  addContactActivity,
  BUSINESS_ROLE,
  CONVERSATIONS_ID,
  changeAfterSales,
  createContact,
  createOwner,
  createPerson,
  createSite,
  installOfficialPlugin,
  issueInstallCode,
  JOBS_ROLE,
  personRights,
  RUNTIME_ROLE,
  readContactActivities,
  readRoles,
  runConversationSequences,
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
import {
  saveWebLine,
  saveWebReminderLine,
  saveWebReminderSite,
  sendWebReminder,
  webLineWebhook,
  webReminderStatus,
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
const secrets: Record<string, string> = {};
const phones: Record<string, string> = {
  sales: "12025550100",
  desk: "12025550101",
  turin: "12025550102",
};

type Sent = { session: string; chatId: string; text: string };
let sent: Sent[] = [];
let mode: "ok" | "lost" | "limited" = "ok";
const transport = async (url: string, init: RequestInit) => {
  const session = /sessions\/([^/]+)/.exec(url)?.[1] ?? "";
  if (init.method === "GET")
    return Response.json({ id: session, phone: phones[session], status: "ready" });
  const body = JSON.parse(String(init.body)) as { chatId: string; text: string };
  if (mode === "limited") return new Response(null, { status: 429 });
  sent.push({ session, ...body });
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
  runConversationSequences(jobs, COMPANY, new Date(at).toISOString(), transport);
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
    const step = JSON.stringify({
      delayMinutes: -1440,
      webWindow: ["09:00", "19:00"],
      webSite: milano,
    });
    const plan = async (anchor: string, now: string) =>
      (
        await sql(
          "select weft.web_reminder_plan($1::timestamptz,$2::jsonb,$3::timestamptz) as at",
          [anchor, step, now],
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
    // Turning the line on plans every future appointment of the site.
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
    await saveWebReminderSite(scope(), site({ line: "desk" }));
    const next = await meeting(wes, "2054-06-06T10:00", "call");
    await run("2054-06-05T08:00:00Z");
    expect(sent.map((s) => s.session)).toEqual(["desk"]);
    expect(await status(next)).toMatchObject({ state: "sent" });
    const exported = (await personRights(business, COMPANY, owner, wes, "export")) as unknown as {
      data: { sequences: { reminder: string | null }[] };
    };
    expect(exported.data.sequences.map((s) => s.reminder)).toContain("choose_line");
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
    expect(sent).toHaveLength(1);
  });
});
