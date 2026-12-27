// SPDX-License-Identifier: AGPL-3.0-only
// Automatic appointment reminders on WhatsApp Web (S88b), on PostgreSQL 18 and
// 19, against a simulated gateway only. A reminder may reach a person who never
// wrote. STOP, a manual objection and a refusal or withdrawal for the checked
// purpose still win, and replies keep the first-contact and 24-hour rules.

import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { asViewer } from "../../src/contacts.ts";
import {
  AFTER_SALES,
  addContactActivity,
  addQuoteLine,
  BUSINESS_ROLE,
  CONVERSATIONS_ID,
  cancelOrder,
  changeAfterSales,
  changeConversationEnrollment,
  createContact,
  createOrder,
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
  MIGRATOR_ROLE,
  mergeContacts,
  personRights,
  planWebReminders,
  RUNTIME_ROLE,
  readContactActivities,
  readConversationThread,
  readOrderCancellation,
  readRoles,
  runConversationSequences,
  saveConversationSequence,
  selectRegime,
  sendConversationReply,
  setPersonRoles,
  setPersonSites,
  setPrice,
  unmergeContacts,
  VENDITE_ID,
  withCompany,
} from "../../src/index.ts";
import * as gate from "../../src/plugin-runner/gate.ts";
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
import { whatsappManage } from "../../src/whatsapp.ts";
import { applyMutant } from "./record-permission.mutants.ts";
import { REMINDER_MUTANTS } from "./web-reminders.mutants.ts";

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
// What happens while the gateway holds a message for these chats, before it answers.
const holding = new Map<string, () => Promise<unknown>>();
const chat = (phone: string) => `${phone.replace(/[^0-9]/g, "")}@c.us`;
/** The messages that the gateway took for one number. */
const received = (phone: string) => sent.filter((s) => s.chatId === chat(phone)).length;
const transport = async (url: string, init: RequestInit) => {
  const session = /sessions\/([^/]+)/.exec(url)?.[1] ?? "";
  if (init.method === "GET")
    return Response.json({ id: session, phone: phones[session], status: "ready" });
  const body = JSON.parse(String(init.body)) as { chatId: string; text: string };
  const meanwhile = holding.get(body.chatId);
  holding.delete(body.chatId);
  await meanwhile?.();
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
  await applyMutant(admin, REMINDER_MUTANTS, process.env.WEFT_RECORD_MUTANT);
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

  it("sends nothing to a missing, invalid, several or shared number and says why", async () => {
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
    // An arrival from the number on the line that nobody linked yet takes the
    // reminder and becomes the person's: one open conversation for the number.
    const ivo = await contact("Ivo Arrival", "+1 202 555 0150");
    expect(await inbound("sales", "12025550150", "Ciao")).toBe(204);
    await sql(
      "update weft.conversation_threads set contact_id=null where peer_phone='12025550150'",
    );
    const arrival = await meeting(ivo, "2054-05-22T10:00");
    await run("2054-05-21T08:00:00Z");
    expect(await status(missing)).toMatchObject({ state: "not_sent", reason: "number_missing" });
    expect(await status(invalid)).toMatchObject({ state: "not_sent", reason: "number_invalid" });
    expect(await status(several)).toMatchObject({ state: "not_sent", reason: "number_several" });
    expect(await status(shared)).toMatchObject({ state: "not_sent", reason: "number_shared" });
    expect(await status(arrival)).toMatchObject({ state: "sent" });
    expect(sent.map((s) => s.chatId)).toEqual(["12025550150@c.us"]);
    expect(
      (
        await admin.query(
          "select contact_id,web_contact from weft.conversation_threads where peer_phone='12025550150' and state='open'",
        )
      ).rows,
    ).toEqual([{ contact_id: null, web_contact: ivo }]);
    await forget();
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

  /** An order of a new customer, with what a person does to its visits. */
  const sale = async (name: string, phone: string) => {
    const barrier = vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
    onTestFinished(async () => {
      barrier.mockRestore();
      // A new line sends 20 messages in a day: these leave them to the other tests.
      await admin.query(
        "update weft.conversation_messages set web_attempt=web_attempt-interval '1 day' where web_attempt is not null",
      );
    });
    if (!(await listPrices(business, COMPANY, owner))?.length) {
      await installOfficialPlugin(business, COMPANY, owner, "com.weft.tax-it");
      await installOfficialPlugin(business, COMPANY, owner, VENDITE_ID);
      await selectRegime(business, COMPANY, owner, "it");
      const product = await createProduct(business, COMPANY, owner, "Sedia");
      const variant = await createVariant(business, COMPANY, owner, product, "Rovere");
      const list = await createPriceList(business, COMPANY, owner, "Listino", "EUR", true);
      await setPrice(business, COMPANY, owner, list, variant, 10_000n);
    }
    await saveWebReminderSite(scope(), site());
    await saveWebReminderLine(scope(), "sales", true);
    const customer = await contact(name, phone);
    const quote = await createQuote(business, COMPANY, owner, customer, "Sedie");
    await addQuoteLine(business, COMPANY, owner, quote, {
      kind: "vendite.product",
      priceId: (await listPrices(business, COMPANY, owner))?.[0]?.id as string,
      category: "standard",
      body: "Sedia",
      quantity: 1,
    });
    // The signed sheet is not the subject here: the quote is signed by hand.
    await admin.query("begin");
    await admin.query("set local session_replication_role=replica");
    await admin.query(
      `update weft.quotes set status='accepted',accepted_by=$2,accepted_at=now(),signed_upload=gen_random_uuid(),
        signed_sha256=sha256('fixture'),signed_size=1,signed_type='application/pdf' where id=$1`,
      [quote, owner.id],
    );
    await admin.query("commit");
    const order = await createOrder(business, COMPANY, owner, quote);
    const change = (input: Record<string, unknown>) =>
      changeAfterSales(business, COMPANY, owner, input);
    const visit = async (kind: "ticket" | "delivery") => {
      const made = { op: "create", kind, contact: customer, order, detail: "Visit" };
      const id = (await change(made)) as string;
      await change({ op: "assign", id, version: 1, assignee: owner.id });
      await change({ op: "schedule", id, version: 2, local: "2059-03-05T10:00" });
      return id;
    };
    const asked = () => readOrderCancellation(business, COMPANY, owner, quote);
    const cancel = async () =>
      cancelOrder(business, COMPANY, owner, quote, {
        seen: (await asked())?.seen as string,
        reason: "Ha cambiato idea",
      });
    return { change, visit, asked, cancel };
  };

  it("withdraws the reminders of a cancelled order, and a visit fixed again has its own", async () => {
    const { change, visit, asked, cancel } = await sale("Vera Order", "+1 202 555 0179");
    // Another series of messages for the appointments, written by the team.
    const series = (active: boolean) =>
      saveConversationSequence(business, COMPANY, owner, {
        slug: "before_visit",
        name: "Before a visit",
        triggerKind: "before_appointment",
        channelKind: "simulated",
        lineKey: "desk",
        steps: [{ delayMinutes: -60, body: "Text" }],
        active,
      });
    await series(true);
    const of = async (id: string, channel = "whatsapp_web") =>
      (
        await admin.query(
          `select e.id,e.revision,e.state,e.stop_reason,e.anchor_at,m.delivery_status,m.web_failure
             from weft.conversation_sequence_enrollments e
             left join weft.conversation_messages m on m.id=e.web_message
             where e.after_sales_id=$1 and e.channel_kind=$2`,
          [id, channel],
        )
      ).rows;
    const delivery = await visit("delivery");
    const moved = await visit("ticket");
    const same = await visit("ticket");
    const all = [delivery, moved, same];
    const [custom] = await of(same, "simulated");
    await changeConversationEnrollment(business, COMPANY, owner, {
      enrollmentId: custom.id,
      expectedRevision: custom.revision,
      op: "pause",
    });
    // The gateway takes nothing now, so the three reminders wait in the queue.
    await forget();
    sent = [];
    mode = "limited";
    await run("2059-03-04T09:00:00Z");
    mode = "ok";
    const queued = (
      await admin.query(
        `select m.id from weft.conversation_messages m
           where m.delivery_status='queued' and m.web_appointment->>'id'=any($1)`,
        [all],
      )
    ).rows.map((row) => row.id);
    expect(queued.length, "in the queue").toBeGreaterThan(0);

    expect(await asked()).toMatchObject({ deliveries: 1, visits: 2 });
    await cancel();
    const messages = await admin.query(
      "select delivery_status,web_failure from weft.conversation_messages where id=any($1)",
      [queued],
    );
    expect(messages.rows, "withdrawn").toEqual(
      queued.map(() => ({ delivery_status: "failed", web_failure: "order_cancelled" })),
    );
    await run("2059-03-04T10:00:00Z");
    expect(sent, "nothing leaves").toEqual([]);
    for (const id of all)
      expect(await of(id), "stopped").toMatchObject([{ state: "stopped_activity" }]);

    // A person fixes a visit again: one on another day, one at the time it had before.
    await change({ op: "schedule", id: moved, version: 4, local: "2059-03-15T10:00" });
    await change({ op: "schedule", id: same, version: 4, local: "2059-03-05T10:00" });
    expect(await of(moved, "simulated"), "goes on").toMatchObject([
      { state: "active", stop_reason: null, anchor_at: new Date("2059-03-15T09:00:00Z") },
    ]);
    expect(await of(same, "simulated"), "still paused").toMatchObject([{ state: "paused" }]);
    await series(false);
    await forget();
    await run("2059-03-04T11:00:00Z");
    expect(
      sent.map((s) => s.text),
      "the same time",
    ).toEqual([expect.stringContaining("05/03/2059 10:00")]);
    await run("2059-03-14T09:30:00Z");
    await run("2059-03-14T10:00:00Z");
    expect(
      sent.map((s) => s.text),
      "the new time",
    ).toEqual([
      expect.stringContaining("05/03/2059 10:00"),
      expect.stringContaining("15/03/2059 10:00"),
    ]);
    expect(await status(delivery, owner, "after_sales")).toMatchObject({ state: "not_sent" });
  });

  // The messages of one appointment, the first one first, and its series.
  const written = async (id: string) =>
    (
      await admin.query<{ id: string; delivery_status: string; web_failure: string | null }>(
        `select id,delivery_status,web_failure from weft.conversation_messages
          where web_appointment->>'id'=$1 order by created_at`,
        [id],
      )
    ).rows;
  const again = { op: "schedule", version: 4, local: "2059-03-05T10:00" };

  it("never queues again a reminder that the gateway refuses after the cancellation", async () => {
    const phone = "+1 212 555 0180";
    const { change, visit, cancel } = await sale("Nora Tardi", phone);
    const ticket = await visit("ticket");
    await forget();
    sent = [];
    mode = "limited";
    let held = 0;
    holding.set(chat(phone), async () => {
      held = (await written(ticket)).length;
      await cancel();
    });
    await run("2059-03-04T09:00:00Z");
    mode = "ok";
    expect(held, "the gateway had it").toBe(1);
    expect(await written(ticket), "refused late").toEqual([
      { id: expect.any(String), delivery_status: "failed", web_failure: "order_cancelled" },
    ]);
    expect(await enrollment(ticket), "still stopped").toMatchObject({
      state: "stopped_activity",
      stop_reason: "appointment_unscheduled",
    });
    await run("2059-03-04T10:00:00Z");
    expect(received(phone)).toBe(0);

    // A new visit at the same time has its own message.
    await change({ ...again, id: ticket });
    await forget();
    await run("2059-03-04T11:00:00Z");
    expect(received(phone), "the new visit").toBe(1);
    expect(await written(ticket), "its own message").toMatchObject([
      { delivery_status: "failed" },
      { delivery_status: "sent" },
    ]);

    // The order has nothing to do with what happens to a later visit.
    await change({ op: "unschedule", id: ticket, version: 5 });
    await change({ ...again, id: ticket, version: 6 });
    await forget();
    mode = "limited";
    holding.set(chat(phone), () => change({ op: "unschedule", id: ticket, version: 7 }));
    await run("2059-03-04T12:00:00Z");
    mode = "ok";
    expect((await written(ticket)).at(-1), "by hand").toMatchObject({
      delivery_status: "failed",
      web_failure: "blocked",
    });
  });

  it("keeps the pause of a person when the gateway refuses the reminder later", async () => {
    const phone = "+1 212 555 0190";
    const { change, visit } = await sale("Ugo Pausa", phone);
    const ticket = await visit("ticket");
    await forget();
    mode = "limited";
    holding.set(chat(phone), async () => {
      const { id, revision } = await enrollment(ticket);
      await changeConversationEnrollment(business, COMPANY, owner, {
        enrollmentId: id,
        expectedRevision: revision,
        op: "pause",
      });
    });
    sent = [];
    await run("2059-03-04T09:00:00Z");
    mode = "ok";
    expect(await enrollment(ticket), "still paused").toMatchObject({ state: "paused" });
    expect(await written(ticket), "not sent").toMatchObject([
      { delivery_status: "failed", web_failure: "limit" },
    ]);
    await forget();
    await run("2059-03-04T10:00:00Z");
    expect(received(phone), "while paused").toBe(0);
    // A new time plans a paused reminder again, as always.
    await change({ op: "schedule", id: ticket, version: 3, local: "2059-03-06T10:00" });
    await run("2059-03-05T09:30:00Z");
    expect(received(phone), "the new time").toBe(1);
  });

  it("says that a reminder was not sent when the refusal comes after the scheduler gave up", async () => {
    const phone = "+1 212 555 0191";
    const { visit } = await sale("Ivo Attesa", phone);
    const ticket = await visit("ticket");
    await forget();
    mode = "limited";
    // The next pass finds the message without a result and pauses the reminder.
    holding.set(chat(phone), async () => {
      await run("2059-03-04T09:06:00Z");
      expect(await enrollment(ticket)).toMatchObject({ state: "paused", uncertain_step: 1 });
    });
    sent = [];
    await run("2059-03-04T09:00:00Z");
    mode = "ok";
    expect(await status(ticket, owner, "after_sales"), "known").toMatchObject({
      state: "not_sent",
      reason: "limit",
    });
    expect(await written(ticket)).toMatchObject([
      { delivery_status: "failed", web_failure: "limit" },
    ]);
    await forget();
    await run("2059-03-04T10:00:00Z");
    expect(received(phone), "never sent").toBe(0);
  });

  it("keeps the pause of a person for the reminder of a new visit", async () => {
    const phone = "+1 212 555 0188";
    const { change, visit, cancel } = await sale("Pina Pausa", phone);
    const ticket = await visit("ticket");
    const { id, revision } = await enrollment(ticket);
    await changeConversationEnrollment(business, COMPANY, owner, {
      enrollmentId: id,
      expectedRevision: revision,
      op: "pause",
    });
    await cancel();
    await change({ ...again, id: ticket });
    expect(await enrollment(ticket), "paused").toMatchObject({ state: "paused" });
    await forget();
    await run("2059-03-04T11:00:00Z");
    expect(received(phone)).toBe(0);
  });

  it.each(["limited", "ok", "lost"] as const)(
    "gives a new visit its own message when the answer for the old one is %s and comes later",
    async (answer) => {
      const phone = `+1 212 555 ${{ limited: "0181", ok: "0182", lost: "0183" }[answer]}`;
      const { change, visit, cancel } = await sale(`Olga ${answer}`, phone);
      const ticket = await visit("ticket");
      await forget();
      sent = [];
      mode = answer;
      holding.set(chat(phone), async () => {
        await cancel();
        await change({ ...again, id: ticket });
      });
      await run("2059-03-04T09:00:00Z");
      mode = "ok";
      const old = {
        limited: { delivery_status: "failed", web_failure: "order_cancelled" },
        ok: { delivery_status: "sent", web_failure: null },
        lost: { delivery_status: "uncertain", web_failure: null },
      }[answer];
      expect(await written(ticket), "the old message").toMatchObject([old]);
      expect(await enrollment(ticket), "the new visit waits").toMatchObject({
        state: "active",
        web_message: null,
      });
      sent = [];
      await forget();
      await run("2059-03-04T11:00:00Z");
      await run("2059-03-04T11:10:00Z");
      expect(received(phone), "once").toBe(1);
      expect(await written(ticket), "its own").toMatchObject([old, { delivery_status: "sent" }]);
      expect(await enrollment(ticket)).toMatchObject({ state: "completed" });
    },
  );

  it.each(["ok", "lost"] as const)(
    "gives a new visit its own message after a reminder that ended as %s before the cancellation",
    async (answer) => {
      const phone = `+1 212 555 ${{ ok: "0184", lost: "0185" }[answer]}`;
      const { change, visit, cancel } = await sale(`Pia ${answer}`, phone);
      const ticket = await visit("ticket");
      await forget();
      sent = [];
      mode = answer;
      await run("2059-03-04T09:00:00Z");
      await run("2059-03-04T09:10:00Z");
      mode = "ok";
      const [old] = await written(ticket);
      expect(received(phone), "the first").toBe(1);
      await cancel();
      await change({ ...again, id: ticket });
      sent = [];
      await forget();
      await run("2059-03-04T11:00:00Z");
      expect(received(phone), "the second").toBe(1);
      expect(await written(ticket)).toMatchObject([old, { delivery_status: "sent" }]);
    },
  );

  it("never queues again a reminder refused after a person removed the visit", async () => {
    const { change, visit } = await sale("Rosa Mano", "+1 212 555 0186");
    const ticket = await visit("ticket");
    const appointment = await meeting(
      await contact("Rino Mano", "+1 212 555 0187"),
      "2059-03-05T10:00",
    );
    // A third one waits in the queue when it loses its visit.
    const other = await sale("Rita Mano", "+1 212 555 0189");
    const waiting = await other.visit("ticket");
    const called = (off: boolean) =>
      sql("update weft.activities set calendar_cancelled=$2 where id=$1", [appointment, off]);
    holding.set(chat("+1 212 555 0186"), () =>
      change({ op: "unschedule", id: ticket, version: 3 }),
    );
    holding.set(chat("+1 212 555 0187"), () => called(true));
    await forget();
    mode = "limited";
    await run("2059-03-04T09:00:00Z");
    mode = "ok";
    expect(holding.size, "both were held").toBe(0);
    expect(await written(waiting), "waits").toMatchObject([{ delivery_status: "queued" }]);
    await other.change({ op: "unschedule", id: waiting, version: 3 });
    await other.change({ ...again, id: waiting });
    for (const id of [ticket, appointment]) {
      expect(await written(id), "refused late").toMatchObject([
        { delivery_status: "failed", web_failure: "blocked" },
      ]);
      expect(await enrollment(id), "still stopped").toMatchObject({ state: "stopped_activity" });
    }
    await change({ ...again, id: ticket });
    await called(false);
    await forget();
    await run("2059-03-04T11:00:00Z");
    for (const id of [ticket, appointment, waiting])
      expect(await written(id), "its own").toMatchObject([
        { delivery_status: "failed" },
        { delivery_status: "sent" },
      ]);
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
    // The steps below run on the real clock: the window must hold at any hour.
    await saveWebReminderSite(scope(), site({ from: "00:00", until: "23:59" }));
    try {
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
      expect(await enrollment(waiting)).toMatchObject({
        state: "active",
        delivery_status: "queued",
      });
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
      expect(await enrollment(late)).toMatchObject({
        state: "stopped_channel",
        web_reason: "limit",
      });
    } finally {
      await saveWebReminderSite(scope(), site());
    }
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
    // Wrote while the owner was in charge, then handed to Piero: the reminder
    // goes into that same linked conversation, written by the line itself.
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
    const handedThread = (
      await admin.query(
        "select t.contact_id,m.author_id from weft.conversation_threads t join weft.conversation_messages m on m.thread_id=t.id where m.id=$1",
        [(await enrollment(handed)).web_message],
      )
    ).rows[0];
    expect(handedThread).toEqual({ contact_id: lin, author_id: null });
    expect((await threads("12025550264")).filter((t) => t.state === "open")).toHaveLength(1);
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
    const thread = async (claimed: string | null, person: string | null = gus) =>
      (
        await sql(
          "insert into weft.conversation_threads(company_id,channel_id,received_by,claimed_by,wa_peer,peer_phone,peer_name,awaiting_reply,web_contact) values($1,$2,$3,$4,'p:12025550270','12025550270','12025550270',false,$5) returning id",
          [COMPANY, channel, owner.id, claimed, person],
        )
      ).rows[0].id as string;
    const write = (into: string, author: string | null, reminder: string | null) =>
      sql(
        "insert into weft.conversation_messages(company_id,channel_id,thread_id,direction,author_id,client_key,delivery_status,body,origin,label,web_enrollment) values($1,$2,$3,'outbound',$4,$5,'sent','x','whatsapp','uncertain',$6)",
        [COMPANY, channel, into, author, `test:${randomUUID()}`, reminder],
      );
    const shared = await thread(null);
    const held = await thread(giulia.id);
    // Nobody's and another person's conversation: the line writes into neither.
    const unowned = await thread(null, null);
    const other = await thread(null, await contact("Ola Other", undefined));
    await expect(write(shared, owner.id, null)).rejects.toThrow();
    await expect(write(shared, reader.id, enrolled)).rejects.toThrow();
    await expect(write(held, owner.id, enrolled)).rejects.toThrow();
    await expect(write(unowned, null, enrolled)).rejects.toThrow();
    await expect(write(other, null, enrolled)).rejects.toThrow();
    await expect(write(shared, null, null)).rejects.toThrow();
    await write(shared, owner.id, enrolled);
    await write(held, null, enrolled);
    await sql("update weft.conversation_threads set state='archived' where id=any($1)", [
      [shared, held, unowned, other],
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
      [
        "conversation_sequences_prepare(timestamp with time zone,uuid)",
        "weft.web_reminder_stop(enr.id, 'error')",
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
      ["wa_prepare()", "new.web_enrollment is not null and weft.web_reminder_owner(t)="],
      [
        "conversation_thread_visible(uuid,weft.conversation_threads)",
        "thread_row.web_contact is not null",
      ],
      [
        "conversation_thread_visible(uuid,weft.conversation_threads)",
        "m.web_enrollment is not null",
      ],
      ["web_covers(uuid[])", "weft.web_reminder_owner(t)=any(subjects)"],
      [
        "erase_subject_before_purpose(uuid)",
        "set web_contact=null,web_since=null,web_conflict=true",
      ],
      ["web_send(text,uuid,jsonb)", "and web_enrollment is null for update"],
      ["person_request(uuid,text)", "'reminder',e.web_reason"],
      ["erase_subject_before_purpose(uuid)", "web_appointment=null,web_enrollment=null,"],
      ["erase_subject_before_purpose(uuid)", "weft.web_reminder_managed(sequence_id) is not null"],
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

describe("WhatsApp Web reminders: second review", { timeout: 120000 }, () => {
  const to = (digits: string) => sent.filter((s) => s.chatId === `${digits}@c.us`);
  const queue = (at: string) =>
    inCompany((c) => c.query("select weft.conversation_sequences_run_internal($1)", [at]));
  const open = async (digits: string) =>
    (
      await admin.query(
        "select * from weft.conversation_threads where company_id=$1 and peer_phone=$2 and state='open'",
        [COMPANY, digits],
      )
    ).rows;
  const message = async (id: string) =>
    (await admin.query("select * from weft.conversation_messages where id=$1", [id])).rows[0];
  const assign = (who: string, person: string) =>
    sql("update weft.contacts set assignee=$2 where id=$1", [who, person]);
  const operators = (ids: string[]) =>
    sql(
      "update weft.conversation_queues q set operators=$2::uuid[] from weft.wa_lines l where l.company_id=$1 and l.account='web:sales' and q.company_id=l.company_id and q.channel_id=l.channel_id",
      [COMPANY, ids],
    );
  // A new number written the way the contact form writes it: the old row goes.
  const renumber = async (who: string, phone: string) => {
    await sql("delete from weft.contact_channels where contact_id=$1 and kind='phone'", [who]);
    await sql(
      "insert into weft.contact_channels(company_id,contact_id,kind,value) values($1,$2,'phone',$3)",
      [COMPANY, who, phone],
    );
  };
  const restore = async () => {
    const journal = (
      await admin.query(
        "select id,ordinal::integer,operation,subject_id as subject from weft.person_rights where company_id=$1 order by ordinal",
        [COMPANY],
      )
    ).rows;
    await replayRights(
      database.pool(MIGRATOR_ROLE),
      COMPANY,
      {
        replicate: async () => undefined,
        verifiedSnapshot: async () => ({ entries: journal, head: journal.length }),
      },
      [...coreStores],
      new Map(),
    );
  };
  const reminder = async (visit: string) => {
    const e = await enrollment(visit);
    const m = await message(e.web_message);
    const t = (
      await admin.query("select * from weft.conversation_threads where id=$1", [m.thread_id])
    ).rows[0];
    return { e, m, t };
  };

  beforeAll(async () => {
    await line("sales", milano, 60);
    await saveWebReminderSite(scope(), site());
    await plan();
  });
  beforeEach(async () => {
    sent = [];
    await admin.query(
      "update weft.conversation_messages set web_attempt=web_attempt-interval '2 days' where web_attempt is not null",
    );
  });

  it("exports and erases a reminder of the shared queue and sends a mixed conversation to review", async () => {
    const zed = await contact("Zed Shared", "+1 202 555 0700");
    const amos = await contact("Amos Mixed", "+1 202 555 0701");
    await assign(zed, piero.id);
    await assign(amos, piero.id);
    const first = await meeting(zed, "2056-01-10T10:00");
    const second = await meeting(amos, "2056-01-10T10:00");
    await run("2056-01-09T09:00:00Z");
    expect(to("12025550700")).toHaveLength(1);
    expect(to("12025550701")).toHaveLength(1);
    const { m, t } = await reminder(first);
    expect(t).toMatchObject({ contact_id: null, web_contact: zed, state: "open" });
    await assign(zed, owner.id);
    await assign(amos, owner.id);
    const exported = (await personRights(business, COMPANY, owner, zed, "export")) as unknown as {
      data: { messages: { body: string }[] };
    };
    expect(exported.data.messages.map((x) => x.body)).toContainEqual(
      expect.stringContaining("10/01/2056 10:00"),
    );
    expect(await personRights(business, COMPANY, owner, zed, "erase")).toMatchObject({
      review: false,
    });
    expect(await message(m.id)).toMatchObject({ body: "—", web_enrollment: null });
    expect(
      (await admin.query("select phone from weft.web_reminder_numbers where contact_id=$1", [zed]))
        .rows,
    ).toEqual([]);
    expect(
      (await admin.query("select * from weft.conversation_threads where id=$1", [t.id])).rows[0],
    ).toMatchObject({ state: "closed", peer_phone: null, wa_peer: null, web_contact: null });
    // The answer of another person in the same conversation stays and goes to review.
    const mixed = await reminder(second);
    expect(await inbound("sales", "12025550701", "Sono la sorella")).toBe(204);
    const bea = await contact("Bea Other", undefined);
    const theirs = (
      await admin.query(
        "select id from weft.conversation_messages where thread_id=$1 and direction='inbound'",
        [mixed.t.id],
      )
    ).rows[0].id as string;
    // The arrival was bound to the number's contact; a review gave it to Bea.
    await sql("update weft.record_subjects set subject_id=$2 where record_id=$1", [theirs, bea]);
    expect(await personRights(business, COMPANY, owner, amos, "erase")).toMatchObject({
      review: false,
    });
    expect(await message(mixed.m.id)).toMatchObject({ body: "—" });
    expect(await message(theirs)).toMatchObject({ body: "Sono la sorella" });
    expect(
      (await admin.query("select * from weft.conversation_threads where id=$1", [mixed.t.id]))
        .rows[0],
    ).toMatchObject({ state: "open", web_contact: null, web_conflict: true });
  });

  it("lets a purpose erasure stop and reach the shared conversation of a reminder", async () => {
    const pia = await contact("Pia Purpose", "+1 202 555 0780");
    await assign(pia, piero.id);
    const visit = await meeting(pia, "2056-01-12T10:00");
    await run("2056-01-11T09:00:00Z");
    expect(to("12025550780")).toHaveLength(1);
    const { m, t } = await reminder(visit);
    expect(t).toMatchObject({ contact_id: null, web_contact: pia });
    expect(await inbound("sales", "12025550780", "Ci sarò")).toBe(204);
    const arrival = (
      await admin.query(
        "select id from weft.conversation_messages where thread_id=$1 and direction='inbound'",
        [t.id],
      )
    ).rows[0].id as string;
    // An arrival still waiting on the line, from the same person.
    const fingerprint = randomUUID();
    await admin.query(
      `insert into weft.wa_events(company_id,fingerprint,account,phone_id,external_id,payload)
       select l.company_id,$2,l.account,l.phone_id,$2,case when t.wa_peer like 'u:%'
         then jsonb_build_object('user',substr(t.wa_peer,3),'body','Ancora')
         else jsonb_build_object('phone',substr(t.wa_peer,3),'body','Ancora') end
       from weft.wa_lines l join weft.conversation_threads t on t.company_id=l.company_id and t.channel_id=l.channel_id
       where t.id=$1`,
      [t.id, fingerprint],
    );
    const erasure = (
      await admin.query(
        `insert into weft.purpose_erasures(company_id,subject_id,plugin,plugin_name,purpose,source,status)
         values($1,$2,$3,'care','marketing','owner','running') returning id`,
        [COMPANY, pia, randomUUID()],
      )
    ).rows[0].id as string;
    try {
      await expect(
        sql(
          "insert into weft.conversation_messages(company_id,channel_id,thread_id,direction,body,origin) values($1,$2,$3,'inbound','Altro','whatsapp')",
          [COMPANY, t.channel_id, t.id],
        ),
      ).rejects.toMatchObject({ code: "42501", message: "purpose erasure in progress" });
      await sql("select weft.purpose_collect($1)", [erasure]);
      const items = (
        await admin.query(
          `select i.kind,coalesce(m.id,ev.fingerprint::text::uuid) as ref from weft.purpose_erasure_items i
           left join weft.conversation_messages m on i.kind='message' and m.id=i.record_id
           left join weft.wa_events ev on i.kind='event' and ev.id=i.record_id
           where i.erasure_id=$1`,
          [erasure],
        )
      ).rows;
      expect(items).toEqual(
        expect.arrayContaining([
          { kind: "message", ref: m.id },
          { kind: "message", ref: arrival },
          { kind: "event", ref: fingerprint },
        ]),
      );
    } finally {
      await admin.query("delete from weft.purpose_erasure_items where erasure_id=$1", [erasure]);
      await admin.query("delete from weft.purpose_erasures where id=$1", [erasure]);
      await admin.query("delete from weft.wa_events where fingerprint=$1", [fingerprint]);
    }
  });

  it("keeps a STOP after a change of number, a merge, its undo and a change of the person in charge", async () => {
    // Wrote from the shared queue, then STOP, then a new number and a new person in charge.
    const ana = await contact("Ana Stop", "+1 202 555 0710");
    await assign(ana, piero.id);
    expect(await inbound("sales", "12025550710", "Ciao")).toBe(204);
    expect(await inbound("sales", "12025550710", "STOP")).toBe(204);
    await renumber(ana, "+1 202 555 0711");
    await assign(ana, owner.id);
    // The earlier number is exported with the channels.
    const exported = (await personRights(business, COMPANY, owner, ana, "export")) as unknown as {
      data: { channels: { kind: string; value: string; earlier?: boolean }[] };
    };
    expect(exported.data.channels).toContainEqual({
      kind: "phone",
      value: "12025550710",
      earlier: true,
    });
    // STOP, merged into a contact without a number, undone, then a new number.
    const ben = await contact("Ben Stop", "+1 202 555 0712");
    expect(await inbound("sales", "12025550712", "STOP")).toBe(204);
    const cal = await contact("Cal Kept", undefined);
    await mergeContacts(business, COMPANY, owner, cal, ben);
    await unmergeContacts(business, COMPANY, owner, cal, ben);
    await renumber(ben, "+1 202 555 0713");
    // STOP, merged, and the survivor gets a new number while merged.
    const dee = await contact("Dee Stop", "+1 202 555 0714");
    expect(await inbound("sales", "12025550714", "STOP")).toBe(204);
    const eli = await contact("Eli Kept", undefined);
    await mergeContacts(business, COMPANY, owner, eli, dee);
    await renumber(eli, "+1 202 555 0715");
    await assign(eli, piero.id);
    const visits = [
      await meeting(ana, "2056-01-12T10:00"),
      await meeting(ben, "2056-01-12T10:00"),
      await meeting(eli, "2056-01-12T10:00"),
    ];
    await run("2056-01-11T09:00:00Z");
    for (const visit of visits)
      expect(await status(visit)).toMatchObject({ state: "not_sent", reason: "opposed" });
    expect(sent).toEqual([]);
  });

  it("never lets a claimed conversation or one failing reminder stop the others", async () => {
    // A conversation of the shared queue claimed by an operator who may see the contact.
    const fay = await contact("Fay Claimed", "+1 202 555 0720");
    await assign(fay, piero.id);
    expect(await inbound("sales", "12025550720", "Ciao")).toBe(204);
    await sql(
      "update weft.conversation_threads set claimed_by=$1 where peer_phone='12025550720' and state='open'",
      [giulia.id],
    );
    const gil = await contact("Gil Plain", "+1 202 555 0721");
    // One fails while it is prepared, one at the claim, one after the gateway took it.
    const hal = await contact("Hal Prepare", "+1 202 555 0722");
    const ida = await contact("Ida Claim", "+1 202 555 0723");
    const jon = await contact("Jon Finish", "+1 202 555 0724");
    await admin.query(`create function public.s88b_fail() returns trigger language plpgsql as $$
      begin
        if exists(select from weft.conversation_threads t where t.id=new.thread_id and (
          (tg_op='INSERT' and t.peer_phone='12025550722') or
          (tg_op='UPDATE' and t.peer_phone='12025550723' and new.delivery_status='uncertain') or
          (tg_op='UPDATE' and t.peer_phone='12025550724' and new.delivery_status='sent'))) then
          raise exception 'unexpected';
        end if;
        return new;
      end $$`);
    await admin.query(
      "create trigger s88b_fail before insert or update on weft.conversation_messages for each row when (new.web_enrollment is not null) execute function public.s88b_fail()",
    );
    const visits = [fay, gil, hal, ida, jon].map(() => "");
    try {
      for (const [n, who] of [fay, gil, hal, ida, jon].entries())
        visits[n] = await meeting(who, "2056-01-14T10:00");
      await run("2056-01-13T09:00:00Z");
    } finally {
      await admin.query("drop trigger s88b_fail on weft.conversation_messages");
      await admin.query("drop function public.s88b_fail()");
    }
    expect(to("12025550720")).toHaveLength(1);
    expect(to("12025550721")).toHaveLength(1);
    expect(to("12025550722")).toEqual([]);
    expect(to("12025550723")).toEqual([]);
    expect(to("12025550724")).toHaveLength(1);
    const claimed = await reminder(visits[0]!);
    expect(claimed.m.author_id).toBe(giulia.id);
    expect(claimed.t.claimed_by).toBe(giulia.id);
    expect(await status(visits[2]!)).toMatchObject({ state: "not_sent", reason: "error" });
    expect(await status(visits[3]!)).toMatchObject({ state: "not_sent", reason: "error" });
    // Taken by the gateway but not recorded: uncertain, never sent twice.
    expect(await status(visits[4]!)).toMatchObject({ state: "uncertain" });
    await run("2056-01-13T09:10:00Z");
    expect(to("12025550722")).toEqual([]);
    expect(to("12025550723")).toEqual([]);
    expect(to("12025550724")).toHaveLength(1);
  });

  it("keeps one conversation when the person in charge changes and back, and shows a reply to managers only", async () => {
    // Linked to the owner, handed to Piero, then back.
    const kim = await contact("Kim Handed", "+1 202 555 0730");
    await assign(kim, owner.id);
    expect(await inbound("sales", "12025550730", "Ciao")).toBe(204);
    const [linked] = await open("12025550730");
    expect(linked).toMatchObject({ contact_id: kim });
    await assign(kim, piero.id);
    const first = await meeting(kim, "2056-01-16T10:00");
    await run("2056-01-15T09:00:00Z");
    expect(to("12025550730")).toHaveLength(1);
    const handed = await reminder(first);
    expect(handed.m.author_id).toBeNull();
    expect(handed.t).toMatchObject({ id: linked.id, contact_id: kim });
    expect(await inbound("sales", "12025550730", "Grazie")).toBe(204);
    expect(await open("12025550730")).toHaveLength(1);
    expect(await readConversationThread(business, COMPANY, giulia, linked.id)).not.toBeNull();
    expect(await readConversationThread(business, COMPANY, piero, linked.id)).toBeNull();
    expect(await readConversationThread(business, COMPANY, reader, linked.id)).toBeNull();
    await assign(kim, owner.id);
    const second = await meeting(kim, "2056-01-17T10:00");
    await run("2056-01-16T09:00:00Z");
    expect(to("12025550730")).toHaveLength(2);
    const back = await reminder(second);
    expect(back.m.author_id).toBe(owner.id);
    expect(back.t.id).toBe(linked.id);
    // A linked conversation next to an older arrival nobody linked: the linked one takes it.
    const max = await contact("Max Twice", "+1 202 555 0732");
    await assign(max, piero.id);
    expect(await inbound("sales", "12025550732", "Ciao")).toBe(204);
    await assign(max, owner.id);
    expect(await inbound("sales", "12025550732", "Ancora")).toBe(204);
    const twice = await open("12025550732");
    expect(twice.map((x) => x.contact_id).sort()).toEqual([max, null].sort());
    const fifth = await meeting(max, "2056-01-17T10:00");
    // The other way: opened in the shared queue, then an operator takes charge.
    const lou = await contact("Lou Taken", "+1 202 555 0731");
    await assign(lou, piero.id);
    const third = await meeting(lou, "2056-01-17T10:00");
    await run("2056-01-16T09:05:00Z");
    const shared = await reminder(third);
    expect(shared.t).toMatchObject({ contact_id: null, web_contact: lou });
    await assign(lou, owner.id);
    const fourth = await meeting(lou, "2056-01-18T10:00");
    await run("2056-01-17T09:00:00Z");
    expect(to("12025550731")).toHaveLength(2);
    expect((await reminder(fourth)).t.id).toBe(shared.t.id);
    expect(await open("12025550731")).toHaveLength(1);
    const linkedTwice = await reminder(fifth);
    expect(linkedTwice.t).toMatchObject({ contact_id: max });
    expect(linkedTwice.m.author_id).toBe(owner.id);
    expect(await open("12025550732")).toHaveLength(2);
  });

  it("never puts the reply of another contact into a reminder's conversation", async () => {
    const xia = await contact("Xia Old", "+1 202 555 0733");
    await assign(xia, piero.id);
    const visit = await meeting(xia, "2056-01-28T10:00");
    await run("2056-01-27T09:00:00Z");
    const { t } = await reminder(visit);
    expect(t).toMatchObject({ contact_id: null, web_contact: xia });
    // The number now belongs to another contact, held by an operator.
    await renumber(xia, "+1 202 555 0734");
    const yan = await contact("Yan New", "+1 202 555 0733");
    await assign(yan, owner.id);
    expect(await inbound("sales", "12025550733", "Ciao")).toBe(204);
    expect(
      (
        await admin.query(
          "select id from weft.conversation_messages where thread_id=$1 and direction='inbound'",
          [t.id],
        )
      ).rows,
    ).toEqual([]);
    expect((await open("12025550733")).map((x) => x.contact_id)).toContain(yan);
  });

  it("never sends after a restore a reminder that was already queued", async () => {
    const mia = await contact("Mia Queued", "+1 202 555 0740");
    const visit = await meeting(mia, "2056-01-20T10:00");
    await queue("2056-01-19T09:00:00Z");
    const queued = (await enrollment(visit)).web_message as string;
    expect(await message(queued)).toMatchObject({ delivery_status: "queued" });
    await restore();
    expect(await status(visit)).toMatchObject({ state: "not_sent", reason: "restored" });
    expect(await sendWebReminder(jobs, COMPANY, queued, transport)).toBeNull();
    await run("2056-01-19T09:05:00Z");
    expect(to("12025550740")).toEqual([]);
  });

  // A generated history: random assignments, claims, replies, STOP, new
  // numbers, merges and their undo, restores and moved appointments, checked
  // against a small model of who may get a reminder and on which number.
  it("sends to the right number and never twice across a generated history", async () => {
    const seed = Number(process.env.WEFT_REMINDER_SEED ?? 20561223);
    let state = seed >>> 0;
    const random = () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(items: T[]) => items[Math.floor(random() * items.length)]!;
    let serial = 0;
    const fresh = () => {
      serial++;
      return `1202559${String(serial).padStart(4, "0")}`;
    };
    const plus = (digits: string) =>
      `+1 ${digits.slice(1, 4)} ${digits.slice(4, 7)} ${digits.slice(7)}`;
    type Person = { id: string; numbers: Set<string>; history: Set<string>; root: string };
    const people: Person[] = [];
    for (const name of ["Gen Ada", "Gen Bo", "Gen Cy", "Gen Di", "Gen Ed"]) {
      const digits = fresh();
      people.push({
        id: await contact(name, plus(digits)),
        numbers: new Set([digits]),
        history: new Set([digits]),
        root: "",
      });
    }
    for (const p of people) p.root = p.id;
    const byId = (id: string) => people.find((p) => p.id === id)!;
    const roots = () => people.filter((p) => p.root === p.id);
    const merges: { survivor: Person; absorbed: Person }[] = [];
    const busy = (p: Person) => merges.some((m) => m.survivor === p || m.absorbed === p);
    const stopped = new Set<string>();
    // Merged or undone: the model only checks that nothing wrong goes out.
    const loose = new Set<string>();
    const trace: string[] = [];
    const operations: Record<string, () => Promise<void>> = {
      assign: async () => {
        const p = pick(roots());
        const who = pick([owner.id, piero.id, luca.id]);
        trace.push(
          `assign ${p.id.slice(0, 4)} ${who === owner.id ? "owner" : who === piero.id ? "piero" : "luca"}`,
        );
        await assign(p.id, who);
      },
      claim: async () => {
        const p = pick(roots());
        trace.push(`claim ${p.id.slice(0, 4)}`);
        await sql(
          "update weft.conversation_threads set claimed_by=$1 where peer_phone=any($2) and contact_id is null and state='open'",
          [giulia.id, [...p.numbers]],
        );
      },
      reply: async () => {
        const p = pick(roots().filter((x) => x.numbers.size));
        const digits = pick([...p.numbers]);
        trace.push(`reply ${digits}`);
        expect(await inbound("sales", digits, "Ciao")).toBe(204);
      },
      stop: async () => {
        const p = pick(roots().filter((x) => x.numbers.size));
        const digits = pick([...p.numbers]);
        trace.push(`stop ${digits}`);
        expect(await inbound("sales", digits, "STOP")).toBe(204);
        stopped.add(digits);
      },
      renumber: async () => {
        const free = roots().filter((x) => !busy(x));
        if (!free.length) return;
        const p = pick(free);
        const digits = fresh();
        trace.push(`renumber ${p.id.slice(0, 4)} ${digits}`);
        await renumber(p.id, plus(digits));
        p.numbers = new Set([digits]);
        p.history.add(digits);
      },
      merge: async () => {
        const free = roots().filter((x) => !busy(x));
        if (free.length < 2) return;
        const survivor = pick(free);
        const absorbed = pick(free.filter((x) => x !== survivor));
        trace.push(`merge ${survivor.id.slice(0, 4)} ${absorbed.id.slice(0, 4)}`);
        await mergeContacts(business, COMPANY, owner, survivor.id, absorbed.id);
        merges.push({ survivor, absorbed });
        absorbed.root = survivor.id;
        // The numbers move to the survivor; each contact keeps its own history.
        for (const n of absorbed.numbers) survivor.numbers.add(n);
        loose.add(survivor.id).add(absorbed.id);
      },
      undo: async () => {
        const last = merges.pop();
        if (!last) return;
        trace.push(`undo ${last.survivor.id.slice(0, 4)} ${last.absorbed.id.slice(0, 4)}`);
        await unmergeContacts(business, COMPANY, owner, last.survivor.id, last.absorbed.id);
        last.absorbed.root = last.absorbed.id;
        for (const n of last.absorbed.numbers) last.survivor.numbers.delete(n);
      },
    };
    const names = Object.keys(operations);
    const day = (n: number) => new Date(Date.UTC(2057, 2, 1 + n)).toISOString().slice(0, 10);
    const local = (date: string, hour: number) =>
      `${date.slice(8, 10)}/${date.slice(5, 7)}/${date.slice(0, 4)} ${hour}:00`;
    for (let round = 0; round < 10; round++) {
      sent = [];
      await admin.query(
        "update weft.conversation_messages set web_attempt=web_attempt-interval '2 days' where web_attempt is not null",
      );
      for (let n = 0; n < 4; n++) {
        const name = pick(names);
        await operations[name]!();
      }
      const send = day(round * 2);
      const at = day(round * 2 + 1);
      const visits = new Map<Person, { visit: string; hour: number }>();
      for (const p of roots())
        visits.set(p, { visit: await meeting(p.id, `${at}T10:00`), hour: 10 });
      // An appointment moved after planning, and sometimes a restore before the send.
      const moved = pick(roots());
      await sql(
        "update weft.activities set scheduled_at=scheduled_at+interval '1 hour' where id=$1",
        [visits.get(moved)!.visit],
      );
      visits.get(moved)!.hour = 11;
      const restored = random() < 0.2;
      trace.push(`round ${round} move ${moved.id.slice(0, 4)}${restored ? " restore" : ""}`);
      const before = new Map<string, number>();
      for (const p of people) for (const n of p.history) before.set(n, (await open(n)).length);
      // Arrivals in a shared conversation with no reminder sent yet.
      const earlier = (
        await admin.query(
          `select m.id from weft.conversation_messages m join weft.conversation_threads t on t.id=m.thread_id
           where t.company_id=$1 and t.contact_id is null and t.web_since is null and m.direction='inbound'`,
          [COMPANY],
        )
      ).rows.map((x) => x.id as string);
      if (restored) {
        await queue(`${send}T12:00:00Z`);
        await restore();
      }
      await run(`${send}T12:05:00Z`);
      const context = `seed ${seed}: ${trace.join("; ")}`;
      const chats = sent.map((x) => x.chatId);
      expect(new Set(chats).size, context).toBe(chats.length);
      for (const p of roots()) {
        const tree = people.filter((x) => x.root === p.id);
        const opposed = tree.some((x) => [...x.history].some((n) => stopped.has(n)));
        const may = !restored && !opposed && p.numbers.size === 1;
        const got = sent.filter((x) => [...p.numbers].some((n) => x.chatId === `${n}@c.us`));
        if (!may)
          expect(got, `${context}; ${p.id.slice(0, 4)} ${[...p.numbers]} ${opposed}`).toEqual([]);
        else if (!loose.has(p.id)) {
          const why = got.length ? "" : JSON.stringify(await status(visits.get(p)!.visit));
          expect(
            got.map((x) => x.chatId),
            `${context}; ${why}`,
          ).toEqual([`${[...p.numbers][0]}@c.us`]);
          expect(got[0]!.text, context).toContain(local(at, visits.get(p)!.hour));
          const { m } = await reminder(visits.get(p)!.visit);
          expect([owner.id, giulia.id, null], context).toContain(m.author_id);
        }
      }
      // Every send went to a current number of a person the model allows.
      for (const chat of chats)
        expect(
          roots().some((p) => p.numbers.size === 1 && chat === `${[...p.numbers][0]}@c.us`),
          context,
        ).toBe(true);
      // The boundary: an arrival from before the first reminder sent in its
      // conversation never becomes the person's.
      const owners = (
        await sql(
          "select id,weft.web_message_contact(id) as owner from weft.conversation_messages where id=any($1::uuid[])",
          [earlier],
        )
      ).rows.filter((x) => x.owner !== null);
      expect(owners, context).toEqual([]);
      // A reminder never opens a second conversation for a line and a number.
      for (const [n, count] of before)
        expect((await open(n)).length, `${context}; ${n}`).toBeLessThanOrEqual(Math.max(1, count));
    }
  });

  it("picks the first operator who may see the contact, or lets the line write", async () => {
    const nia = await contact("Nia Elsewhere", "+1 202 555 0750");
    const ole = await contact("Ole Elsewhere", "+1 202 555 0751");
    await assign(nia, luca.id);
    await assign(ole, luca.id);
    // An arrival held by an operator who may not see the contact.
    const pat = await contact("Pat Held", "+1 202 555 0752");
    await assign(pat, luca.id);
    const first = await meeting(nia, "2056-01-22T10:00");
    const second = await meeting(ole, "2056-01-23T10:00");
    const third = await meeting(pat, "2056-01-22T10:00");
    try {
      await operators([piero.id, giulia.id]);
      expect(await inbound("sales", "12025550752", "Ciao")).toBe(204);
      await sql(
        "update weft.conversation_threads set claimed_by=$1 where peer_phone='12025550752' and state='open'",
        [piero.id],
      );
      await run("2056-01-21T09:00:00Z");
      // Operator of the line, but not allowed to see the person: the new
      // conversation does not show, and in the one Piero held he keeps the
      // arrival from before the reminder but never sees the reminder.
      const fresh = await reminder(first);
      expect(await readConversationThread(business, COMPANY, piero, fresh.t.id)).toBeNull();
      expect(await readConversationThread(business, COMPANY, giulia, fresh.t.id)).not.toBeNull();
      const held = await reminder(third);
      const bodies = async (who: typeof piero) =>
        ((await readConversationThread(business, COMPANY, who, held.t.id))?.messages ?? []).map(
          (x) => x.body,
        );
      expect(await bodies(piero)).toEqual(["Ciao"]);
      expect(await bodies(giulia)).toEqual(["Ciao", held.m.body]);
      await operators([piero.id]);
      await run("2056-01-22T09:00:00Z");
    } finally {
      await line("sales", milano, 60);
    }
    expect(to("12025550750")).toHaveLength(1);
    expect(to("12025550751")).toHaveLength(1);
    expect((await reminder(first)).m.author_id).toBe(giulia.id);
    expect((await reminder(second)).m.author_id).toBeNull();
    expect(to("12025550752")).toHaveLength(1);
    expect((await reminder(third)).m.author_id).toBeNull();
    // The arrival from before the reminder is not the person's: export says review.
    await assign(pat, owner.id);
    const exported = (await personRights(business, COMPANY, owner, pat, "export")) as unknown as {
      review: boolean;
      data: { messages: { body: string }[] };
    };
    expect(exported.review).toBe(true);
    expect(exported.data.messages.map((x) => x.body)).not.toContain("Ciao");
  });

  // A stranger wrote from a number, then a contact got that number and a
  // reminder: what came before the first reminder stays what it was.
  const stranger = async (digits: string, text: string, file: string) => {
    expect(await inbound("sales", digits, text)).toBe(204);
    const [t] = await open(digits);
    const m = (
      await admin.query(
        "select id from weft.conversation_messages where thread_id=$1 and body=$2",
        [t.id, text],
      )
    ).rows[0].id as string;
    const bytes = Buffer.from(`%PDF-1.4 ${text}`);
    const asset = (
      await admin.query(
        `insert into weft.private_assets(company_id,id,purpose,media_type,display_name,original,fingerprint)
         values($1,gen_random_uuid(),'operational','application/pdf',$2,$3,sha256($3)) returning id`,
        [COMPANY, file, bytes],
      )
    ).rows[0].id as string;
    await admin.query(
      "insert into weft.conversation_attachments(company_id,message_id,position,id) values($1,$2,1,$3)",
      [COMPANY, m, asset],
    );
    return { t, m, asset };
  };
  // A person answers a reminder some seconds after it, by the gateway's clock.
  const answer = (digits: string, body: string) =>
    receive("sales", {
      id: `in-${randomUUID()}`,
      from: `${digits}@c.us`,
      chatId: `${digits}@c.us`,
      fromMe: false,
      isGroup: false,
      body,
      timestamp: Math.floor(Date.now() / 1000) + 2,
    });
  const stamp = async (id: string) =>
    (
      await admin.query(
        "select web_contact,web_since,web_conflict,state from weft.conversation_threads where id=$1",
        [id],
      )
    ).rows[0];

  it("keeps a stranger's earlier message and file out of the export and erasure of the reminder's person", async () => {
    const before = await stranger(
      "12025550901",
      "Messaggio riservato di uno sconosciuto",
      "referto-sconosciuto.pdf",
    );
    expect(await readConversationThread(business, COMPANY, luca, before.t.id)).toBeNull();
    const ada = await contact("Ada Later", "+1 202 555 0901");
    await assign(ada, piero.id);
    const visit = await meeting(ada, "2058-01-10T10:00");
    await run("2058-01-09T09:00:00Z");
    expect(to("12025550901")).toHaveLength(1);
    const { m, t } = await reminder(visit);
    expect(t.id).toBe(before.t.id);
    expect(await stamp(t.id)).toMatchObject({ web_contact: ada, web_since: m.created_at });
    expect(await answer("12025550901", "Ci sarò")).toBe(204);
    // Sent before the reminder, delivered after it: still the stranger's.
    expect(
      await receive("sales", {
        id: `in-${randomUUID()}`,
        from: "12025550901@c.us",
        chatId: "12025550901@c.us",
        fromMe: false,
        isGroup: false,
        body: "Riservato in ritardo",
        timestamp: Math.floor(new Date(m.created_at).getTime() / 1000) - 3600,
      }),
    ).toBe(204);
    // The people who read the conversation before still read all of it; nobody new does.
    const bodies = (
      (await readConversationThread(business, COMPANY, giulia, t.id))?.messages ?? []
    ).map((x) => x.body);
    expect(bodies.sort()).toEqual(
      ["Messaggio riservato di uno sconosciuto", "Riservato in ritardo", m.body, "Ci sarò"].sort(),
    );
    // Stored before the reminder, whatever time the gateway gave it.
    await admin.query(
      "update weft.conversation_messages set sent_at=now()+interval '1 hour' where id=$1",
      [before.m],
    );
    expect(await readConversationThread(business, COMPANY, luca, t.id)).toBeNull();
    expect(await readConversationThread(business, COMPANY, reader, t.id)).toBeNull();
    await assign(ada, owner.id);
    const exported = (await personRights(business, COMPANY, owner, ada, "export")) as unknown as {
      review: boolean;
      data: { messages: { body: string }[]; originals: { name: string }[] };
    };
    expect(exported.review).toBe(true);
    expect(exported.data.messages.map((x) => x.body)).toEqual(
      expect.arrayContaining([m.body, "Ci sarò"]),
    );
    expect(JSON.stringify(exported)).not.toMatch(/riservato|referto/);
    expect(await personRights(business, COMPANY, owner, ada, "erase")).toMatchObject({
      review: true,
    });
    expect(await message(before.m)).toMatchObject({
      body: "Messaggio riservato di uno sconosciuto",
    });
    expect(
      (
        await admin.query(
          "select from weft.conversation_messages where body='Riservato in ritardo'",
        )
      ).rows,
    ).toHaveLength(1);
    expect(await message(m.id)).toMatchObject({ body: "—" });
    expect(
      (
        await admin.query("select display_name from weft.private_assets where id=$1", [
          before.asset,
        ])
      ).rows,
    ).toEqual([{ display_name: "referto-sconosciuto.pdf" }]);
    expect(await stamp(t.id)).toMatchObject({
      web_contact: null,
      web_since: null,
      web_conflict: true,
      state: "open",
    });
  });

  it("keeps a stranger's earlier message, file and waiting arrival out of a purpose erasure of the reminder's person", async () => {
    const before = await stranger("12025550902", "Prima del promemoria", "prima.pdf");
    const bo = await contact("Bo Purpose", "+1 202 555 0902");
    await assign(bo, piero.id);
    const visit = await meeting(bo, "2058-01-11T10:00");
    await run("2058-01-10T09:00:00Z");
    const { m, t } = await reminder(visit);
    expect(await answer("12025550902", "Dopo il promemoria")).toBe(204);
    const after = (
      await admin.query(
        "select id from weft.conversation_messages where thread_id=$1 and body='Dopo il promemoria'",
        [t.id],
      )
    ).rows[0].id as string;
    // Two arrivals still waiting: one from before the reminder, one after it.
    const event = async (fingerprint: string, at: string) =>
      admin.query(
        `insert into weft.wa_events(company_id,fingerprint,account,phone_id,external_id,payload,created_at)
         select l.company_id,$2,l.account,l.phone_id,$2,jsonb_build_object('phone','12025550902','body','x'),$3
         from weft.wa_lines l where l.company_id=$1 and l.channel_id=$4`,
        [COMPANY, fingerprint, at, t.channel_id],
      );
    const early = randomUUID();
    const late = randomUUID();
    await event(early, new Date(new Date(m.created_at).getTime() - 3600000).toISOString());
    await event(late, new Date(new Date(m.created_at).getTime() + 2000).toISOString());
    const erasure = (
      await admin.query(
        `insert into weft.purpose_erasures(company_id,subject_id,plugin,plugin_name,purpose,source,status)
         values($1,$2,$3,'care','marketing','owner','running') returning id`,
        [COMPANY, bo, randomUUID()],
      )
    ).rows[0].id as string;
    try {
      await sql("select weft.purpose_collect($1)", [erasure]);
      const items = (
        await admin.query(
          `select coalesce(m.id::text,ev.fingerprint) as ref from weft.purpose_erasure_items i
           left join weft.conversation_messages m on i.kind='message' and m.id=i.record_id
           left join weft.wa_events ev on i.kind='event' and ev.id=i.record_id
           where i.erasure_id=$1 and i.kind in ('message','event')`,
          [erasure],
        )
      ).rows.map((x) => x.ref as string);
      expect(items.sort()).toEqual([m.id, after, late].sort());
      expect(
        (
          await admin.query(
            "select record_id from weft.purpose_erasure_items where erasure_id=$1 and record_id=any($2::uuid[])",
            [erasure, [before.m, before.asset]],
          )
        ).rows,
      ).toEqual([]);
    } finally {
      await admin.query("delete from weft.purpose_erasure_items where erasure_id=$1", [erasure]);
      await admin.query("delete from weft.purpose_erasures where id=$1", [erasure]);
      await admin.query("delete from weft.wa_events where fingerprint=any($1)", [[early, late]]);
    }
  });

  it("lets the rules of a link by hand decide the whole conversation when the real sender is linked", async () => {
    const before = await stranger("12025550903", "Sono io, Cy", "cy.pdf");
    const ada = await contact("Ada Wrong", "+1 202 555 0903");
    await assign(ada, piero.id);
    const visit = await meeting(ada, "2058-01-12T10:00");
    await run("2058-01-11T09:00:00Z");
    const { m, t } = await reminder(visit);
    expect((await stamp(t.id)).web_since).not.toBeNull();
    // The real sender gets the number and an operator links the conversation.
    const cy = await contact("Cy Real", "+1 202 555 0903");
    await assign(cy, giulia.id);
    await sql("update weft.conversation_threads set claimed_by=$1 where id=$2", [giulia.id, t.id]);
    await whatsappManage({ business, companyId: COMPANY, actor: giulia }, "link", {
      thread: t.id,
      target: cy,
    });
    expect(
      (
        await admin.query(
          "select contact_id,web_contact,web_since from weft.conversation_threads where id=$1",
          [t.id],
        )
      ).rows[0],
    ).toEqual({ contact_id: cy, web_contact: null, web_since: null });
    await assign(cy, owner.id);
    await assign(ada, owner.id);
    const theirs = (await personRights(business, COMPANY, owner, cy, "export")) as unknown as {
      data: { messages: { body: string }[] };
    };
    const bodies = theirs.data.messages.map((x) => x.body);
    expect(bodies).toContain("Sono io, Cy");
    expect(bodies).not.toContain(m.body);
    const hers = (await personRights(business, COMPANY, owner, ada, "export")) as unknown as {
      data: { messages: { body: string }[] };
    };
    expect(hers.data.messages.map((x) => x.body)).not.toContain("Sono io, Cy");
    expect(before.m).toBeTruthy();
  });

  it("treats only the queued reminder as the person's before the first send", async () => {
    const before = await stranger("12025550906", "Scritto prima", "prima-coda.pdf");
    const fay = await contact("Fay Queued", "+1 202 555 0906");
    await assign(fay, piero.id);
    const visit = await meeting(fay, "2058-01-15T10:00");
    await queue("2058-01-14T09:00:00Z");
    const { m, t } = await reminder(visit);
    expect(m.delivery_status).toBe("queued");
    expect(await stamp(t.id)).toMatchObject({ web_contact: fay, web_since: null });
    await assign(fay, owner.id);
    const exported = (await personRights(business, COMPANY, owner, fay, "export")) as unknown as {
      review: boolean;
      data: { messages: { body: string }[] };
    };
    expect(exported.review).toBe(true);
    expect(exported.data.messages.map((x) => x.body)).toEqual([m.body]);
    expect(before.m).toBeTruthy();
  });

  it("keeps the boundary at the first reminder when a second one goes into the same conversation", async () => {
    await stranger("12025550907", "Scritto da uno sconosciuto", "sconosciuto-due.pdf");
    const gil = await contact("Gil Twice", "+1 202 555 0907");
    await assign(gil, piero.id);
    const first = await meeting(gil, "2058-02-10T10:00");
    await run("2058-02-09T09:00:00Z");
    const one = await reminder(first);
    expect(await answer("12025550907", "Confermo la visita")).toBe(204);
    const second = await meeting(gil, "2058-02-20T10:00");
    await run("2058-02-19T09:00:00Z");
    expect(to("12025550907")).toHaveLength(2);
    const two = await reminder(second);
    expect(two.t.id).toBe(one.t.id);
    expect(await stamp(one.t.id)).toMatchObject({ web_contact: gil, web_since: one.m.created_at });
    await assign(gil, owner.id);
    const exported = (await personRights(business, COMPANY, owner, gil, "export")) as unknown as {
      review: boolean;
      data: { messages: { body: string }[] };
    };
    expect(exported.review).toBe(true);
    expect(exported.data.messages.map((x) => x.body).sort()).toEqual(
      [one.m.body, "Confermo la visita", two.m.body].sort(),
    );
  });

  it("keeps a reply out of the reminder's conversation when two contacts share the number", async () => {
    const dee = await contact("Dee First", "+1 202 555 0904");
    await assign(dee, piero.id);
    const visit = await meeting(dee, "2058-01-13T10:00");
    await run("2058-01-12T09:00:00Z");
    const { t } = await reminder(visit);
    await contact("Dee Second", "+1 202 555 0904");
    expect(await inbound("sales", "12025550904", "Chi sono?")).toBe(204);
    expect(
      (
        await admin.query(
          "select thread_id from weft.conversation_messages where body='Chi sono?' and channel_id=$1",
          [t.channel_id],
        )
      ).rows.map((x) => x.thread_id),
    ).not.toContain(t.id);
  });

  it("shows a reply nobody holds only to managers who operate the line, else to the owner", async () => {
    const eve = await contact("Eve Handed", "+1 202 555 0905");
    await assign(eve, owner.id);
    expect(await inbound("sales", "12025550905", "Ciao")).toBe(204);
    const [linked] = await open("12025550905");
    await assign(eve, piero.id);
    const visit = await meeting(eve, "2058-01-14T10:00");
    await run("2058-01-13T09:00:00Z");
    expect((await reminder(visit)).t.id).toBe(linked.id);
    try {
      // Giulia manages the site but does not operate the line.
      await operators([owner.id]);
      expect(await readConversationThread(business, COMPANY, giulia, linked.id)).toBeNull();
      expect(await readConversationThread(business, COMPANY, owner, linked.id)).not.toBeNull();
      // Nobody operates it: the owner still sees the reply.
      await operators([luca.id]);
      expect(await readConversationThread(business, COMPANY, owner, linked.id)).not.toBeNull();
      expect(await readConversationThread(business, COMPANY, giulia, linked.id)).toBeNull();
    } finally {
      await line("sales", milano, 60);
    }
  });

  it("goes on when the worker fails on one reminder outside the send", async () => {
    const kip = await contact("Kip Down", "+1 202 555 0760");
    const lea = await contact("Lea Up", "+1 202 555 0761");
    const visits = [await meeting(kip, "2056-01-26T10:00"), await meeting(lea, "2056-01-26T10:00")];
    // The first check before a send fails unexpectedly, outside the send itself:
    // the worker's own guard must stop that reminder alone.
    let broken = 1;
    const faulty = new Proxy(jobs, {
      get(target, key) {
        if (key === "connect")
          return async () => {
            const client = await target.connect();
            const query = client.query;
            const release = client.release;
            client.query = ((text: unknown, values?: unknown[]) =>
              typeof text === "string" &&
              text.includes("web_reminder_send") &&
              values?.[0] === "preview" &&
              broken-- > 0
                ? Promise.reject(Error("unexpected"))
                : Reflect.apply(query, client, [text, values])) as typeof client.query;
            client.release = ((error?: Error | boolean) => {
              client.query = query;
              client.release = release;
              return release.call(client, error);
            }) as typeof client.release;
            return client;
          };
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await runConversationSequences(faulty, COMPANY, "2056-01-25T12:05:00Z", transport, {
      pauseMs: 0,
    });
    expect(sent).toHaveLength(1);
    const states = await Promise.all(visits.map((v) => status(v)));
    expect(states.map((x) => x?.state).sort()).toEqual(["not_sent", "sent"]);
    expect(states.find((x) => x?.state === "not_sent")).toMatchObject({ reason: "error" });
  });
});
