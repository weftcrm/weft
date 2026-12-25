// SPDX-License-Identifier: AGPL-3.0-only
// A call or an appointment that is moved, cancelled or closed with an outcome, and the undo of
// each change (0154), and one that passes to a colleague (0155), against a simulated WhatsApp gateway and a simulated Google Calendar.
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { calendarTick } from "../../src/calendar.ts";
import {
  ActivityInputError,
  type AppointmentChange,
  addContactActivity,
  appointmentChangeInput,
  BUSINESS_ROLE,
  CONVERSATIONS_ID,
  calendarAction,
  calendarComplete,
  calendarConsent,
  calendarView,
  changeContactAppointment,
  changeConversationEnrollment,
  configureAgenda,
  createContact,
  createOwner,
  createPerson,
  createSite,
  deactivatePerson,
  ensureDefaultConversationChannels,
  installOfficialPlugin,
  issueInstallCode,
  JOBS_ROLE,
  mergeContacts,
  personRights,
  planWebReminders,
  RUNTIME_ROLE,
  readAgenda,
  readAgendaOptions,
  readAppointments,
  readContactActivities,
  readNotifications,
  readRecordHistory,
  readRoles,
  runConversationSequences,
  saveConversationSequence,
  setPersonRoles,
  setPersonSites,
  undoHistory,
  unmergeContacts,
  withCompany,
} from "../../src/index.ts";
import { runOnce } from "../../src/jobs.ts";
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
  webReminderStatus,
} from "../../src/web-lines.ts";
import { APPOINTMENT_MUTANTS } from "./appointment.mutants.ts";
import { applyMutant } from "./record-permission.mutants.ts";

const COMPANY = randomUUID();
let database: TestDatabase;
let business: pg.Pool;
let jobs: pg.Pool;
let admin: pg.Client;
let milano = "";
let torino = "";
let owner: WebActor;
let giulia: WebActor;
let luca: WebActor;
let reader: WebActor;
let seller: WebActor;

let sent: { chatId: string; text: string }[] = [];
let lost = false;
const transport = async (url: string, init: RequestInit) => {
  if (init.method === "GET")
    return Response.json({ id: "sales", phone: "12025550100", status: "ready" });
  sent.push(JSON.parse(String(init.body)));
  if (lost) throw Error("lost");
  return Response.json({ messageId: `m${randomUUID()}`, url }, { status: 201 });
};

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
const sql = async (text: string, values: unknown[] = []) =>
  (await inCompany((c) => c.query(text, values))).rows;

let line = 100;
const newContact = (name = "Anna Conti", site = milano) =>
  createContact(business, COMPANY, owner, {
    kind: "person",
    name,
    siteId: site,
    source: "walk_in",
    phone: `+1 202 555 0${++line}`,
  });
const rows = async (contact: string, actor = owner) =>
  (await readContactActivities(business, COMPANY, actor, contact))?.rows ?? [];
async function row(contact: string, id: string) {
  const found = (await rows(contact)).find((r) => r.id === id);
  if (!found) throw Error("missing activity");
  return found;
}
async function visit(
  contact: string,
  localTime = "2054-05-20T10:00",
  kind: "meeting" | "call" | "task" = "meeting",
  // Who a call or an appointment belongs to is who writes it; a task names its person.
  actor = owner,
) {
  const before = new Set((await rows(contact)).map((r) => r.id));
  await addContactActivity(business, COMPANY, actor, contact, {
    kind,
    title: "Visit",
    localTime,
    assignee: kind === "task" ? actor.id : null,
  });
  const found = (await rows(contact)).find((r) => !before.has(r.id));
  if (!found) throw Error("missing activity");
  return found.id;
}
const revision = async (id: string) =>
  (
    await sql("select weft.appointment_revision(a) as r from weft.activities a where id=$1", [id])
  )[0].r as string;
const change = (contact: string, input: AppointmentChange, actor = giulia) =>
  changeContactAppointment(business, COMPANY, actor, contact, input);
const move = async (contact: string, id: string, localTime: string, actor = giulia) =>
  change(
    contact,
    { operation: "move", appointment: id, revision: await revision(id), localTime },
    actor,
  );
const cancel = async (contact: string, id: string, actor = giulia) =>
  change(contact, { operation: "cancel", appointment: id, revision: await revision(id) }, actor);
const close = async (contact: string, id: string, outcome = "done", actor = giulia) =>
  change(
    contact,
    { operation: "close", appointment: id, revision: await revision(id), outcome },
    actor,
  );
const undo = (contact: string, fact: string, actor = giulia) =>
  change(contact, { operation: "undo", revision: fact }, actor);
/** How a change ended: "done", the problem of the input, or the refusal. */
const ended = (work: Promise<unknown>) =>
  work.then(
    () => "done",
    (error) => (error instanceof ActivityInputError ? error.problem : (error.reason ?? `${error}`)),
  );
const whole = async (id: string, actor = giulia) =>
  (await readAppointments(business, COMPANY, actor, [id]))[id];
/** What the page may do, without who can follow the appointment. */
const state = async (id: string, actor = giulia) => {
  const found = await whole(id, actor);
  if (!found) return undefined;
  const { people: _people, left: _left, follower: _follower, ...rest } = found;
  return rest;
};

const reminder = async (id: string) =>
  (
    await sql(
      "select e.*,m.delivery_status from weft.conversation_sequence_enrollments e left join weft.conversation_messages m on m.id=e.web_message where e.activity_id=$1 and e.channel_kind<>'simulated'",
      [id],
    )
  )[0];
const queue = (at: string) => sql("select weft.conversation_sequences_run_internal($1)", [at]);
const run = async (at: string) => {
  // Earlier sends count toward the limit of the line.
  await sql(
    "update weft.conversation_messages set web_attempt=web_attempt-interval '2 minutes' where web_attempt is not null",
  );
  return runConversationSequences(jobs, COMPANY, at, transport, { pauseMs: 0 });
};
const times = () => sent.map(({ text }) => /\d\d\/\d\d\/\d{4} \d\d:\d\d/.exec(text)?.[0]);

beforeAll(async () => {
  vi.stubEnv("WEFT_VAULT_KEY", randomBytes(32).toString("hex"));
  vi.stubEnv("WEFT_OPENWA_ORIGIN", "https://bridge.example");
  vi.stubEnv("WEFT_CALENDAR_CLIENT_ID", "fixture");
  vi.stubEnv("WEFT_CALENDAR_CLIENT_SECRET", "fixture");
  vi.stubEnv("WEFT_BASE_URL", "https://example.test");
  database = await createTestDatabase();
  const runtime = database.pool(RUNTIME_ROLE);
  business = database.pool(BUSINESS_ROLE);
  jobs = database.pool(JOBS_ROLE);
  admin = await database.connect("admin");
  await withCompany(runtime, COMPANY, (client) =>
    client.query(
      "insert into weft.companies(id,name,time_zone) values($1,'Example','Europe/Rome')",
      [COMPANY],
    ),
  );
  const session = async (id: string): Promise<WebActor> => ({
    kind: "user",
    id,
    credential: { kind: "web", session: await openFullSession(database, id) },
  });
  const code = await issueInstallCode(runtime, COMPANY);
  owner = await session(
    await createOwner(
      runtime,
      COMPANY,
      { code, name: "Marco Rossi", email: "marco@example.test" },
      async () => "scrypt:test-only-hash",
    ),
  );
  milano = await createSite(business, COMPANY, owner, "Milano");
  torino = await createSite(business, COMPANY, owner, "Torino");
  const roles = await readRoles(business, COMPANY, owner);
  const person = async (name: string, role: string, site: string) => {
    const id = await createPerson(
      business,
      COMPANY,
      owner,
      { name, email: `${name.toLowerCase()}@example.test` },
      async () => `scrypt:${name}`,
    );
    await setPersonRoles(business, COMPANY, owner, id, [
      roles.find((r) => r.readyKey === role)?.id ?? "",
    ]);
    await setPersonSites(business, COMPANY, owner, id, [site]);
    return session(id);
  };
  giulia = await person("Giulia", "site_manager", milano);
  luca = await person("Luca", "site_manager", torino);
  reader = await person("Clara", "read_only", milano);
  seller = await person("Piero", "sales", milano);
  for (const plugin of [CONVERSATIONS_ID, "com.weft.whatsapp-web", "com.weft.google-calendar"])
    await installOfficialPlugin(business, COMPANY, owner, plugin);
  await ensureDefaultConversationChannels(business, COMPANY, owner);
  const scope = { business, companyId: COMPANY, actor: owner };
  await saveWebLine(
    scope,
    {
      session: "sales",
      phone: "12025550100",
      label: "sales",
      site: milano,
      operators: [owner.id, giulia.id],
      purpose: "marketing",
      delegated: false,
      ack: true,
      risk: true,
      minute: 5,
      daily: 1000,
    },
    { apiKey: randomUUID(), secret: randomUUID() },
  );
  await saveWebReminderSite(scope, {
    site: milano,
    offset: 1440,
    from: "09:00",
    until: "19:00",
    locale: "it",
  });
  await saveWebReminderLine(scope, "sales", true);
  await planWebReminders(jobs, COMPANY);
  for (const [outcome, active] of [
    ["done", true],
    ["missed", true],
    ["old", false],
  ] as const)
    await configureAgenda(business, COMPANY, owner, {
      revision: null,
      code: outcome,
      it: `${outcome} it`,
      en: `${outcome} en`,
      active,
    });
  await applyMutant(admin, APPOINTMENT_MUTANTS, process.env.WEFT_RECORD_MUTANT);
}, 120_000);

beforeEach(() => {
  sent = [];
  lost = false;
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await database?.drop();
});

describe("the row", () => {
  it("moves the same row, in the zone of the shop", async () => {
    const anna = await newContact();
    const id = await visit(anna);
    const before = await row(anna, id);
    const fact = await move(anna, id, "2054-01-22T15:30");
    expect(await rows(anna)).toEqual([
      {
        ...before,
        localTime: "2054-01-22T15:30",
        startsAt: "2054-01-22T14:30:00Z",
        revision: expect.any(String),
      },
    ]);
    expect((await readAgenda(business, COMPANY, owner, "2054-05-20")).rows).toEqual([]);
    await undo(anna, fact);
    expect(await rows(anna)).toEqual([{ ...before, revision: expect.any(String) }]);
    // The hour that the change of clock skips, and the one that comes twice.
    expect(await ended(move(anna, id, "2054-03-29T02:30")), "skipped hour").toBe("time");
    expect(await row(anna, id)).toMatchObject({ localTime: "2054-05-20T10:00" });
    await move(anna, id, "2054-10-25T02:30");
    expect(await row(anna, id)).toMatchObject({ startsAt: "2054-10-25T00:30:00Z" });
  });

  it("closes with an active outcome of the settings and leaves what is still to do", async () => {
    const anna = await newContact();
    const id = await visit(anna, "2055-05-20T10:00", "call");
    expect(await ended(close(anna, id, "nothing")), "unknown outcome").toBe("outcome");
    expect(await ended(close(anna, id, "old")), "switched off outcome").toBe("outcome");
    const fact = await close(anna, id);
    // A closed call stays in its day with the outcome; the revision is for open ones.
    const day = await readAgenda(business, COMPANY, owner, "2055-05-20");
    expect(day.rows).toMatchObject([{ id, outcome: { code: "done", it: "done it" } }]);
    expect(day.rows[0]?.revision).toBeUndefined();
    expect(day.outcomes?.map(({ code }) => code)).toEqual(["done", "missed"]);
    expect(await state(id)).toEqual({ undo: fact });
    expect(await ended(close(anna, id, "missed")), "closed twice").toBe("stale");
    expect(await ended(move(anna, id, "2055-05-21T10:00")), "moved after its end").toBe("stale");
    await undo(anna, fact);
    expect((await row(anna, id)).outcome).toBeUndefined();
  });

  it("cancels, leaves the Agenda, stays with the contact and comes back", async () => {
    const anna = await newContact();
    const id = await visit(anna, "2055-06-20T10:00");
    const fact = await cancel(anna, id);
    expect((await readAgenda(business, COMPANY, owner, "2055-06-20")).rows).toEqual([]);
    expect(await row(anna, id)).toMatchObject({ cancelled: true, title: "Visit" });
    expect(await ended(close(anna, id)), "closed after its end").toBe("stale");
    expect(await state(id)).toEqual({ undo: fact });
    await undo(anna, fact);
    expect((await readAgenda(business, COMPANY, owner, "2055-06-20")).rows).toHaveLength(1);
  });

  it("lets one of two people win, and a retry changes nothing twice", async () => {
    const anna = await newContact();
    const id = await visit(anna);
    const seen = await revision(id);
    const to = (localTime: string, actor: WebActor) =>
      ended(change(anna, { operation: "move", appointment: id, revision: seen, localTime }, actor));
    expect(
      (await Promise.all([to("2054-05-21T10:00", giulia), to("2054-05-22T10:00", owner)])).sort(),
      "two at once",
    ).toEqual(["done", "stale"]);
    const count = "select count(*)::integer as n from weft.task_changes where task_id=$1";
    expect((await sql(count, [id]))[0].n).toBe(1);
    const again = await revision(id);
    const input = { operation: "cancel", appointment: id, revision: again } as const;
    const fact = await change(anna, input);
    expect(await ended(change(anna, input))).toBe("stale");
    await undo(anna, fact);
    // The row is as before, but the page that asked is not the page of now.
    expect(await ended(change(anna, input)), "same content, later change").toBe("stale");
    expect(await ended(undo(anna, fact)), "undone twice").toBe("stale");
  });

  it("asks again after a change that did not come from this page", async () => {
    const anna = await newContact();
    const id = await visit(anna);
    for (const [label, set] of [
      [
        "Google",
        "scheduled_at=scheduled_at+interval '1 hour',scheduled_local=scheduled_local+interval '1 hour'",
      ],
      ["title", "title='Other'"],
      ["person", `assignee='${luca.id}'`],
    ] as const) {
      const seen = await revision(id);
      await sql(`update weft.activities set ${set} where id=$1`, [id]);
      expect(
        await ended(change(anna, { operation: "cancel", appointment: id, revision: seen })),
        `changed by ${label}`,
      ).toBe("stale");
    }
    const fact = await move(anna, id, "2054-05-25T10:00");
    await sql("update weft.activities set title='Third' where id=$1", [id]);
    expect(await ended(undo(anna, fact)), "undo over a later change").toBe("stale");
  });
});

describe("who", () => {
  it("asks for the right to work on the activities of the contact", async () => {
    const anna = await newContact();
    const id = await visit(anna);
    for (const actor of [reader, luca]) {
      expect(await ended(cancel(anna, id, actor)), "no right").toBe("database");
      expect(await state(id, actor), "no controls").toBeUndefined();
    }
    expect(await state(id)).toEqual({});
    const other = await newContact("Bruno Neri");
    expect(await ended(cancel(other, id)), "another contact").toBe("database");
    expect(await row(anna, id)).not.toHaveProperty("cancelled");
  });

  it("leaves a task to its own operations", async () => {
    const anna = await newContact();
    const task = await visit(anna, "2054-05-20T10:00", "task", giulia);
    expect(await ended(cancel(anna, task)), "a task").toBe("database");
    expect(await state(task)).toBeUndefined();
  });

  it("asks for the right on each person that the appointment is about", async () => {
    const [anna, bruno] = [await newContact(), await newContact("Bruno Neri")];
    const id = await visit(anna);
    await sql("update weft.contacts set assignee=$2 where id=$1", [anna, seller.id]);
    expect(await state(id, seller)).toEqual({});
    await sql(
      "insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted) values($1,'activity',$2,$3,'manual','plain',false)",
      [COMPANY, id, bruno],
    );
    // This person reads every contact of the shop and works on their own.
    const [grant] = await sql(
      `insert into weft.role_grants(company_id,role_id,resource,operation,fields,scope)
       select $1,role_id,'contact','read','{name,activities}','site' from weft.user_roles where user_id=$2 returning id`,
      [COMPANY, seller.id],
    );
    try {
      expect((await rows(anna, seller)).map((r) => r.id)).toEqual([id]);
      expect(await state(id, seller), "another person").toBeUndefined();
    } finally {
      await sql("delete from weft.role_grants where id=$1", [grant.id]);
    }
  });

  it("keeps a restricted appointment with the people who may read it", async () => {
    const anna = await newContact();
    const id = await visit(anna);
    const fact = await move(anna, id, "2054-05-21T10:00");
    await sql("update weft.contacts set assignee=$2 where id=$1", [anna, reader.id]);
    await sql(
      "delete from weft.record_subjects where company_id=$1 and kind='activity' and record_id=$2",
      [COMPANY, id],
    );
    await sql(
      "insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted) values($1,'activity',$2,$3,'manual','health',true)",
      [COMPANY, id, anna],
    );
    expect(await state(id), "restricted controls").toBeUndefined();
    const offered = async () =>
      (await readRecordHistory(business, COMPANY, giulia, "contact", anna))?.rows.find(
        (r) => r.id === fact,
      )?.canUndo;
    expect((await offered()) ?? false, "restricted undo").toBe(false);
    expect(await ended(cancel(anna, id)), "restricted").toBe("database");
  });
});

describe("the reminder to the customer", () => {
  const DUE = "2054-05-19T08:00:00Z";

  it("takes back a message in the queue and sends only the new time", async () => {
    const anna = await newContact();
    const id = await visit(anna);
    await queue(DUE);
    const old = (await reminder(id)).web_message;
    expect((await reminder(id)).delivery_status).toBe("queued");
    await move(anna, id, "2054-05-22T10:00");
    expect(await sendWebReminder(jobs, COMPANY, old, transport)).toBeNull();
    await run(DUE);
    expect(sent, "old time").toEqual([]);
    await run("2054-05-21T08:00:00Z");
    await run("2054-05-21T08:10:00Z");
    expect(times()).toEqual(["22/05/2054 10:00"]);
    expect(await state(id), "nothing wrong left").toEqual({});
  });

  it("sends one message when the time comes back before it leaves", async () => {
    const anna = await newContact();
    const id = await visit(anna);
    await queue(DUE);
    await undo(anna, await move(anna, id, "2054-05-22T10:00"));
    await run(DUE);
    await run("2054-05-21T08:00:00Z");
    expect(times(), "one message").toEqual(["20/05/2054 10:00"]);
  });

  it("says that a message already with the provider cannot come back", async () => {
    const anna = await newContact();
    const id = await visit(anna);
    lost = true;
    await run(DUE);
    lost = false;
    expect((await reminder(id)).delivery_status).toBe("uncertain");
    const fact = await move(anna, id, "2054-05-22T10:00");
    expect(await state(id), "handed over").toEqual({ reminded: true });
    await run("2054-05-21T08:00:00Z");
    expect(times(), "new reminder").toEqual(["20/05/2054 10:00", "22/05/2054 10:00"]);
    expect(await state(id), "the new time arrived").toEqual({});
    // Back to the first time: the last thing the customer heard is wrong again.
    await undo(anna, fact);
    expect(await state(id)).toEqual({ reminded: true });
    await run("2054-05-19T08:20:00Z");
    expect(times().slice(2), "first time again").toEqual(["20/05/2054 10:00"]);
    expect(await state(id)).toEqual({});
  });

  it("says nothing about an old time that has passed", async () => {
    const anna = await newContact();
    const id = await visit(anna);
    await run(DUE);
    await move(anna, id, "2054-05-22T10:00");
    await sql(
      `update weft.conversation_messages set web_appointment=web_appointment||'{"at":"2020-01-01T00:00:00Z"}'
        where id in(select m.id from weft.conversation_messages m join weft.conversation_sequence_enrollments e
          on e.id=m.web_enrollment where e.activity_id=$1)`,
      [id],
    );
    expect(await state(id), "old time passed").toEqual({});
  });

  it("does not repeat a time that the customer already has", async () => {
    const anna = await newContact();
    const id = await visit(anna);
    await run(DUE);
    const fact = await move(anna, id, "2054-05-22T10:00");
    expect(await state(id)).toEqual({ reminded: true });
    await undo(anna, fact);
    await run("2054-05-19T08:10:00Z");
    expect(times(), "no repetition").toEqual(["20/05/2054 10:00"]);
    expect(await state(id)).toEqual({});
    expect(
      await webReminderStatus({ business, companyId: COMPANY, actor: owner }, "activity", id),
      "already told",
    ).toMatchObject({ state: "sent" });
  });

  it("stops with a cancellation or an outcome and is planned again by the undo", async () => {
    for (const end of [cancel, close]) {
      const anna = await newContact();
      const id = await visit(anna);
      await queue(DUE);
      const old = (await reminder(id)).web_message;
      const fact = await end(anna, id);
      expect(
        (await sql("select delivery_status from weft.conversation_messages where id=$1", [old]))[0]
          .delivery_status,
        "queue emptied",
      ).toBe("failed");
      await run(DUE);
      expect(sent, "nothing after the end").toEqual([]);
      await undo(anna, fact);
      expect((await reminder(id)).state, "planned again").toBe("active");
      await run(DUE);
      expect(times()).toEqual(["20/05/2054 10:00"]);
      sent = [];
      await cancel(anna, id);
      expect(await state(id), "told, then cancelled").toMatchObject({ reminded: true });
    }
  });

  it("plans nothing for an appointment that is over", async () => {
    const anna = await newContact();
    const id = await visit(anna);
    const fact = await move(anna, id, "2020-05-20T10:00");
    expect(await reminder(id), "moved to the past").toMatchObject({
      state: "stopped_activity",
      stop_reason: "appointment_passed",
    });
    await undo(anna, fact);
    expect((await reminder(id)).state, "back from the past").toBe("active");
    // The hour passes, then the outcome is given and taken back.
    await sql(
      "update weft.activities set scheduled_at='2020-05-20T08:00:00Z',scheduled_local='2020-05-20T10:00' where id=$1",
      [id],
    );
    await undo(anna, await close(anna, id));
    expect((await reminder(id)).state).toBe("stopped_activity");
    // The page of Google Calendar brings a cancelled one back without a change of this kind.
    for (const cancelled of [true, false])
      await sql("update weft.activities set calendar_cancelled=$2 where id=$1", [id, cancelled]);
    expect((await reminder(id)).state, "opened in the past").toBe("stopped_activity");
  });
});

describe("the messages of a sequence", () => {
  const sequence = (
    slug: string,
    triggerKind: "before_appointment" | "after_activity",
    active = true,
  ) =>
    saveConversationSequence(business, COMPANY, owner, {
      slug,
      name: slug,
      triggerKind,
      channelKind: "simulated",
      lineKey: "desk",
      steps: [{ delayMinutes: triggerKind === "after_activity" ? 60 : -60, body: "Text" }],
      active,
    });
  const enrolled = async (id: string, trigger: string) =>
    sql(
      "select * from weft.conversation_sequence_enrollments where activity_id=$1 and trigger_kind=$2 and channel_kind='simulated'",
      [id, trigger],
    );
  const pause = async (e: { id: string; revision: string }) =>
    changeConversationEnrollment(business, COMPANY, owner, {
      enrollmentId: e.id,
      expectedRevision: e.revision,
      op: "pause",
    });

  it("stops what an outcome started when it is undone, and goes on when it returns", async () => {
    await sequence("follow_up", "after_activity");
    try {
      const anna = await newContact();
      const id = await visit(anna, "2020-05-20T10:00");
      const fact = await close(anna, id);
      expect(await enrolled(id, "after_activity")).toMatchObject([{ state: "active" }]);
      const events = "select from weft.activity_completion_events where activity_id=$1";
      expect(await sql(events, [id])).toHaveLength(1);
      await undo(anna, fact);
      expect(await enrolled(id, "after_activity"), "stopped by the undo").toMatchObject([
        { state: "stopped_activity", stop_reason: "activity_reopened", next_due_at: null },
      ]);
      expect(await sql(events, [id]), "no completion").toEqual([]);
      await close(anna, id, "missed");
      const returned = await enrolled(id, "after_activity");
      expect(returned).toHaveLength(1);
      expect(returned[0], "goes on").toMatchObject({ state: "active", stop_reason: null });
      expect(await sql(events, [id])).toHaveLength(1);
      // Another visit started the same messages meanwhile: one series for a person at a time.
      const second = await visit(anna, "2020-05-21T10:00");
      await undo(anna, (await state(id))?.undo ?? "");
      await close(anna, second);
      expect(await ended(close(anna, id)), "one series").toBe("done");
      expect((await enrolled(id, "after_activity"))[0].state).toBe("stopped_activity");
      await undo(anna, (await state(second))?.undo ?? "");
      await undo(anna, (await state(id))?.undo ?? "");
      await close(anna, id);
      const [again] = await enrolled(id, "after_activity");
      // A person paused it: the undo and the new outcome leave it paused.
      await pause(again);
      const later = (await state(id))?.undo ?? "";
      await undo(anna, later);
      await close(anna, id);
      expect((await enrolled(id, "after_activity"))[0].state, "still paused").toBe("paused");
    } finally {
      await sequence("follow_up", "after_activity", false);
    }
  });

  it("brings a paused reminder back as paused", async () => {
    await sequence("before", "before_appointment");
    try {
      const past = (contact: string, id: string) => move(contact, id, "2020-05-20T10:00");
      for (const end of [cancel, close, past]) {
        const anna = await newContact();
        const id = await visit(anna);
        await pause((await enrolled(id, "before_appointment"))[0]);
        await undo(anna, await end(anna, id));
        expect((await enrolled(id, "before_appointment"))[0].state, "paused before").toBe("paused");
      }
    } finally {
      await sequence("before", "before_appointment", false);
    }
  });
});

type Remote = {
  id: string;
  etag: string;
  start: { dateTime: string };
  end: { dateTime: string };
};
/** The limits of `calendar.ts`: a page of events or one event, and every other answer of Google. */
const PAGE_BYTES = 8 * 1024 * 1024;
const REPLY_BYTES = 64 * 1024;
const soon = (days: number, hour = "10:00") =>
  `${new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10)}T${hour}`;

/** A simulated Google with one calendar for each consent code. */
function google() {
  const calendars = new Map<string, Map<string, Remote>>();
  const calendar = (code: string) => {
    const found = calendars.get(code) ?? new Map<string, Remote>();
    calendars.set(code, found);
    return found;
  };
  let tag = 1;
  const send: typeof fetch = async (url, init) => {
    const path = new URL(String(url));
    if (path.hostname === "oauth2.googleapis.com") {
      const body = new URLSearchParams(String(init?.body));
      const code = body.get("code") ?? body.get("refresh_token") ?? "";
      return Response.json({
        access_token: code,
        refresh_token: code,
        scope: "https://www.googleapis.com/auth/calendar.events.owned",
      });
    }
    const who = (new Headers(init?.headers).get("authorization") ?? "").replace("Bearer ", "");
    if (path.hostname === "openidconnect.googleapis.com") return Response.json({ sub: who });
    const remote = calendar(who);
    const key = path.pathname.split("/").at(-1) ?? "";
    if (init?.method === "POST" || init?.method === "PATCH") {
      const body = JSON.parse(String(init.body));
      const id = init.method === "POST" ? body.id : key;
      if (init.method === "POST" && remote.has(id)) return new Response(null, { status: 409 });
      remote.set(id, { ...remote.get(id), ...body, id, etag: `${++tag}` });
      return Response.json(remote.get(id));
    }
    if (init?.method === "DELETE") {
      remote.delete(key);
      return new Response(null, { status: 204 });
    }
    if (path.search) return Response.json({ items: [...remote.values()], nextSyncToken: "n" });
    const found = remote.get(key);
    return found ? Response.json(found) : new Response(null, { status: 404 });
  };
  /** An event of this calendar that Weft did not make. */
  const born = (code: string, id: string) =>
    calendar(code).set(id, {
      id,
      etag: "1",
      start: { dateTime: `${soon(20)}:00.000Z` },
      end: { dateTime: `${soon(20, "11:00")}:00.000Z` },
    });
  const connect = async (actor: WebActor, code: string) => {
    const ctx = { business, companyId: COMPANY, actor };
    const { ticket, url } = await calendarConsent(ctx);
    const state = new URL(url).searchParams.get("state") ?? "";
    await calendarComplete(ctx, ticket, state, code, send);
  };
  return { calendar, send, born, connect };
}

describe("Google Calendar", () => {
  it("follows a future event of Weft and lets go of one born in Google", async () => {
    const ctx = { business, companyId: COMPANY, actor: giulia };
    const { calendar, send, born: bornIn, connect } = google();
    const remote = calendar("giulia");
    bornIn("giulia", "born");
    const sync = () => calendarTick(jobs, COMPANY, send);
    const anna = await newContact("Calendar example");
    await sql("update weft.contacts set assignee=$2 where id=$1", [anna, giulia.id]);
    const id = await visit(anna, soon(10), "meeting", giulia);
    await connect(giulia, "giulia");
    expect(await sync()).toBe(true);
    const own = () => [...remote.values()].filter((e) => e.id !== "born");
    const start = (event?: Remote) => event && Date.parse(event.start.dateTime);
    const instant = async (activity: string) => Date.parse((await row(anna, activity)).startsAt);
    expect(own().map(start)).toEqual([await instant(id)]);
    expect(await state(id), "born in Weft").toEqual({});
    // Each change wakes the calendar: nobody waits for the next quarter of an hour.
    await move(anna, id, soon(12));
    expect(await sync(), "woken by a move").toBe(true);
    expect(own().map(start)).toEqual([await instant(id)]);
    const fact = await cancel(anna, id);
    expect(await sync()).toBe(true);
    expect(own(), "removed").toEqual([]);
    await undo(anna, fact);
    expect(await sync()).toBe(true);
    expect(own().map(start), "put back").toEqual([await instant(id)]);
    await close(anna, id);
    await sync();
    expect(own()).toEqual([]);

    const version = async () => (await calendarView(ctx))?.version;
    await calendarAction(ctx, "link", { event: "born", contact: anna, version: await version() });
    const born = (await rows(anna)).find((r) => r.id !== id)?.id ?? "";
    await sync();
    expect(await state(born), "born in Google").toEqual({ google: true });
    await move(anna, born, soon(21));
    await sync();
    expect(start(remote.get("born")), "new time in Google").toBe(await instant(born));
    const gone = await cancel(anna, born);
    await sync();
    expect(remote.has("born"), "stays in Google").toBe(true);
    await undo(anna, gone);
    await sync();
    expect([...remote.keys()], "not twice").toEqual(["born"]);
    await move(anna, born, soon(22));
    await sync();
    expect(start(remote.get("born")), "followed again").toBe(await instant(born));

    // The calendar page brought it back as an event of Weft: that one is followed, and alone.
    await cancel(anna, born);
    await sync();
    await calendarAction(ctx, "undo", { event: "born", version: await version() });
    await sync();
    await undo(anna, await move(anna, born, soon(23)));
    const followed = Object.values((await calendarView(ctx))?.links ?? {}).filter(
      (link) => link.item === born && link.state !== "retired",
    );
    expect(followed, "one event").toHaveLength(1);
  });

  it("leaves the calendar of the first person and enters the one of the colleague", async () => {
    const { calendar, send, born, connect } = google();
    const [first, second] = [calendar("first"), calendar("second")];
    born("first", "theirs");
    await sql("delete from weft.calendar_accounts");
    await connect(giulia, "first");
    await connect(owner, "second");
    const sync = async () => {
      let turns = 0;
      while (turns++ < 6 && (await calendarTick(jobs, COMPANY, send)));
    };
    const own = (events: Map<string, Remote>) =>
      [...events.values()]
        .filter((event) => event.id !== "theirs")
        .map((event) => event.start.dateTime.slice(0, 10));
    const anna = await newContact("Calendar example");
    await sql("update weft.contacts set assignee=$2 where id=$1", [anna, giulia.id]);
    const id = await visit(anna, soon(10), "meeting", giulia);
    await sync();
    const before = own(second);
    expect(own(first)).toContain(soon(10).slice(0, 10));
    const give = async (activity: string, to: WebActor, days: number) =>
      change(
        anna,
        {
          operation: "move",
          appointment: activity,
          revision: await revision(activity),
          localTime: soon(days),
          assignee: to.id,
        },
        owner,
      );
    const fact = await give(id, owner, 11);
    await sync();
    expect(own(first), "left the first").not.toContain(soon(10).slice(0, 10));
    expect(own(first), "not twice").not.toContain(soon(11).slice(0, 10));
    expect(own(second), "entered the second").toEqual([...before, soon(11).slice(0, 10)]);
    await undo(anna, fact, owner);
    await sync();
    expect(own(second), "left the second").toEqual(before);
    expect(own(first), "back in the first").toContain(soon(10).slice(0, 10));

    // Born in Google: the event stays where it was born and the colleague gets one of their own.
    const ctx = { business, companyId: COMPANY, actor: giulia };
    const { version } = (await calendarView(ctx)) ?? {};
    await calendarAction(ctx, "link", { event: "theirs", contact: anna, version });
    const linked = (await rows(anna)).find((r) => r.id !== id)?.id ?? "";
    await sync();
    expect(await state(linked), "only born in Google").toEqual({ google: true });
    const handed = await give(linked, owner, 21);
    expect(await state(linked), "said after").toEqual({ kept: true });
    await sync();
    expect(await state(linked), "said later too").toEqual({ kept: true });
    expect(first.get("theirs")?.start.dateTime.slice(0, 10), "stays").toBe(soon(20).slice(0, 10));
    expect(own(second)).toContain(soon(21).slice(0, 10));
    await undo(anna, handed, owner);
    await sync();
    expect(own(second), "gone from the second").toEqual(before);
    expect(own(first), "one event").not.toContain(soon(20).slice(0, 10));
    expect(await state(linked)).toEqual({ google: true });
    await sql("delete from weft.calendar_accounts");
  });

  it("takes an answer that is too long for no answer, and keeps appointments and busy hours", async () => {
    const { calendar, send, born, connect } = google();
    const remote = calendar("long");
    born("long", "busy");
    await sql("delete from weft.calendar_accounts");
    const anna = await newContact("Calendar example");
    await sql("update weft.contacts set assignee=$2 where id=$1", [anna, giulia.id]);
    const id = await visit(anna, soon(10), "meeting", giulia);
    await connect(giulia, "long");
    expect(await calendarTick(jobs, COMPANY, send)).toBe(true);
    const own = [...remote.keys()].find((key) => key !== "busy") ?? "";
    const saved = async () => ({
      account: (
        await sql(
          "select links,private_events,checkpoint,window_day,revoked,sealed from weft.calendar_accounts",
        )
      )[0],
      appointment: (
        await sql(
          "select scheduled_at,scheduled_local,calendar_cancelled from weft.activities where id=$1",
          [id],
        )
      )[0],
      remote: structuredClone([...remote]),
    });
    const before = await saved();
    expect(Object.keys(before.account.private_events), "one busy hour").toEqual(["busy"]);
    expect(Object.keys(before.account.links)).toContain(own);

    // A real server and a real `fetch`: what counts is how much is read, after the compression.
    let answer: (response: ServerResponse) => void = (response) => response.end();
    const server = createServer((_, response) => answer(response)).listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    type Where = (url: URL, method: string) => boolean;
    const instead =
      (where: Where): typeof fetch =>
      (url, init) =>
        where(new URL(String(url)), init?.method ?? "GET")
          ? fetch(address, { signal: init?.signal ?? null })
          : send(url, init);
    /** Valid JSON of exactly this many bytes, small on the way. */
    const padded = (body: unknown, bytes: number, status: number) => (response: ServerResponse) => {
      const text = JSON.stringify(body);
      // Only a refusal that was read as one can ask for a wait of 22 hours.
      response.writeHead(status, { "content-encoding": "gzip", "retry-after": "80000" });
      response.end(gzipSync(text + " ".repeat(bytes - Buffer.byteLength(text))));
    };
    let stopped: Promise<unknown> = Promise.resolve();
    const endless = (status: number) => (response: ServerResponse) => {
      const part = Buffer.alloc(65_536, 32);
      const more = () => {
        while (!response.destroyed && response.write(part));
      };
      stopped = once(response, "close");
      response.writeHead(status).on("drain", more);
      more();
    };
    const tick = async (transport: typeof fetch, full = false) => {
      await sql("update weft.calendar_accounts set due=now()");
      if (full) await sql("update weft.calendar_accounts set window_day=null");
      expect(await calendarTick(jobs, COMPANY, transport)).toBe(true);
      if (full)
        await sql("update weft.calendar_accounts set window_day=$1 where window_day is null", [
          before.account.window_day,
        ]);
      return (
        await sql(
          "select error_since is not null as failed,due between now()+interval '14 minutes' and now()+interval '7 hours' as later from weft.calendar_accounts",
        )
      )[0];
    };
    const list: Where = (url) => url.searchParams.has("fields");
    const second: Where = (url) => url.searchParams.has("pageToken");
    const token: Where = (url) => url.hostname === "oauth2.googleapis.com";
    // Read as far as the limit and taken as whole, this page would leave no busy hour at all.
    const empty = { items: [], nextSyncToken: "cut" };
    const deleted = { items: [{ id: own, etag: "9", status: "cancelled" }], nextSyncToken: "cut" };
    const reason = { error: { errors: [{ reason: "rateLimitExceeded" }] } };
    const first: typeof fetch = async (url, init) =>
      list(new URL(String(url)), "GET") && !second(new URL(String(url)), "GET")
        ? Response.json({ ...deleted, nextSyncToken: undefined, nextPageToken: "two" })
        : instead(second)(url, init);
    try {
      for (const [name, transport, reply, full] of [
        ["an empty page", instead(list), padded(empty, PAGE_BYTES + 1, 200), true],
        ["a page that deletes", instead(list), padded(deleted, PAGE_BYTES + 1, 200), false],
        ["a page without an end", instead(list), endless(200), true],
        ["the second page", first, padded(empty, PAGE_BYTES + 1, 200), true],
        ["a refusal without an end", instead(list), endless(403), false],
        ["a long refusal", instead(list), padded(reason, REPLY_BYTES + 1, 403), false],
        ["a token without an end", instead(token), endless(200), false],
        [
          "a long invalid grant",
          instead(token),
          padded({ error: "invalid_grant" }, REPLY_BYTES + 1, 400),
          false,
        ],
      ] as const) {
        answer = reply;
        expect(await tick(transport, full), name).toEqual({ failed: true, later: true });
        const read = performance.now();
        await stopped;
        expect(performance.now() - read, `${name}: closed at once`).toBeLessThan(4000);
        expect(await saved(), name).toEqual(before);
      }

      answer = padded(reason, REPLY_BYTES, 403);
      expect(await tick(instead(list)), "a refusal").toEqual({ failed: true, later: false });

      // The next answer of an honest length is taken, up to the last byte of the limit.
      const titles = Array.from({ length: 250 }, (_, n) => ({
        ...remote.get("busy"),
        id: `${n}`.padStart(1024, "0"),
        recurringEventId: "s".repeat(1024),
        // Each of these takes twelve bytes when it is escaped.
        summary: "😀".repeat(1024),
      }));
      const page = { items: titles, nextSyncToken: "honest" };
      const escaped = JSON.stringify(page).replace(
        /[^\x20-\x7e]/g,
        (unit) => `\\u${unit.charCodeAt(0).toString(16)}`,
      );
      expect(Buffer.byteLength(escaped), "the largest page").toBeLessThan(PAGE_BYTES / 2);
      answer = padded(page, PAGE_BYTES, 200);
      expect(await tick(instead(list), true)).toEqual({ failed: false, later: true });
      const { account } = await saved();
      expect(account.checkpoint).toBe("honest");
      expect(Object.keys(account.private_events)).toHaveLength(250);

      // One event that is too long is an event that did not answer: its appointment stays.
      const event: Where = (url, method) => url.pathname.endsWith(`/${own}`) && method === "GET";
      answer = padded({ id: own, etag: "9", status: "cancelled" }, PAGE_BYTES + 1, 200);
      const none: typeof fetch = async (url, init) =>
        list(new URL(String(url)), "GET")
          ? Response.json({ nextSyncToken: "later" })
          : instead(event)(url, init);
      expect(await tick(none)).toMatchObject({ failed: true });
      const after = await saved();
      expect(after.account.links[own]).toEqual(account.links[own]);
      expect(after.appointment).toEqual(before.appointment);

      // Nobody is connected by an answer about the person that is too long.
      await sql("delete from weft.calendar_accounts");
      const ctx = { business, companyId: COMPANY, actor: giulia };
      const { ticket, url } = await calendarConsent(ctx);
      const state = new URL(url).searchParams.get("state") ?? "";
      const person: Where = (at) => at.hostname === "openidconnect.googleapis.com";
      const complete = () => calendarComplete(ctx, ticket, state, "long", instead(person));
      answer = padded({ sub: "long" }, REPLY_BYTES + 1, 200);
      await expect(complete()).rejects.toThrow("The answer is too long");
      expect(await sql("select from weft.calendar_accounts")).toHaveLength(0);
      answer = padded({ sub: "long" }, REPLY_BYTES, 200);
      expect(await complete()).toBe(true);
    } finally {
      server.closeAllConnections();
      server.close();
      await sql("delete from weft.calendar_accounts");
    }
  });
});

describe("a colleague", () => {
  const add = (
    contact: string,
    assignee: string,
    actor = owner,
    kind: "call" | "meeting" = "call",
  ) =>
    addContactActivity(business, COMPANY, actor, contact, {
      kind,
      title: "Visit",
      localTime: "2054-05-20T10:00",
      assignee,
    });
  const give = async (
    contact: string,
    id: string,
    assignee: string,
    actor = giulia,
    localTime = "2054-05-20T10:00",
  ) =>
    change(
      contact,
      { operation: "move", appointment: id, revision: await revision(id), localTime, assignee },
      actor,
    );
  const names = (found?: { people?: readonly { name?: string | null }[] | null } | null) =>
    found?.people?.map(({ name }) => name);
  const choice = async (contact: string, actor = giulia) =>
    (await readContactActivities(business, COMPANY, actor, contact))?.colleagues;
  /** Marco sees every shop. During `work` they do not belong to Milano. */
  const outside = async (work: () => Promise<unknown>) => {
    const key = [owner.id, milano];
    await sql("delete from weft.user_sites where user_id=$1 and site_id=$2", key);
    try {
      await work();
    } finally {
      await sql("insert into weft.user_sites(company_id,user_id,site_id) values($1,$2,$3)", [
        COMPANY,
        ...key,
      ]);
    }
  };
  const bell = async (actor: WebActor) =>
    (await readNotifications(business, COMPANY, actor)).rows.map((entry) =>
      entry.kind === "task_assigned" ? entry.activity : null,
    );

  it("follows a new one when they can see the contact, and nobody else does", async () => {
    const anna = await newContact();
    // Piero sees only their own contacts, and this one is of Marco.
    expect(names(await choice(anna)), "in the list").toEqual(["Giulia", "Clara", "Marco Rossi"]);
    expect((await choice(anna))?.left, "somebody is left out").toBe(true);
    expect(await ended(add(anna, reader.id))).toBe("done");
    expect(await rows(anna)).toMatchObject([{ kind: "call", assigneeName: "Clara" }]);
    expect(await ended(add(anna, seller.id)), "does not see the contact").toBe("assignee");
    expect(await ended(add(anna, luca.id)), "another shop").toBe("assignee");
    expect(await ended(add(anna, randomUUID())), "nobody").toBe("assignee");
    expect(await rows(anna)).toHaveLength(1);
    await sql("update weft.contacts set assignee=$2 where id=$1", [anna, seller.id]);
    expect(await choice(anna), "everybody").toEqual({
      people: [giulia, reader, owner, seller].map(({ id }) => ({ id, name: expect.any(String) })),
      left: false,
    });
    expect(await choice(anna, reader), "no right to write").toBeNull();
    // Who writes is always there, also from outside the shop. Who does not work there is not.
    await outside(async () => {
      expect(names(await choice(anna, owner))).toEqual(["Marco Rossi", "Clara", "Giulia", "Piero"]);
      expect(names(await choice(anna)), "not of the shop").toEqual(["Giulia", "Clara", "Piero"]);
      expect((await choice(anna))?.left).toBe(false);
      expect(await ended(add(anna, owner.id, giulia)), "not of the shop").toBe("assignee");
    });
  });

  it("leaves out who has left the company, without a word to who does not know the people", async () => {
    const anna = await newContact();
    const gone = await createPerson(
      business,
      COMPANY,
      owner,
      { name: "Zoe", email: "zoe@example.test" },
      async () => "scrypt:zoe",
    );
    await sql("insert into weft.user_sites(company_id,user_id,site_id) values($1,$2,$3)", [
      COMPANY,
      gone,
      milano,
    ]);
    await sql(
      "insert into weft.user_roles(company_id,user_id,role_id) select company_id,$1,role_id from weft.user_roles where user_id=$2",
      [gone, giulia.id],
    );
    const id = await visit(anna);
    expect(await ended(give(anna, id, gone))).toBe("done");
    await deactivatePerson(business, COMPANY, owner, gone);
    expect(names(await choice(anna)), "left the company").not.toContain("Zoe");
    expect(await ended(give(anna, id, gone, owner)), "stays with them").toBe("done");
    await give(anna, id, giulia.id, owner);
    expect(await ended(give(anna, id, gone, owner)), "left the company").toBe("assignee");
    const known = await sql(
      `select id,fields from weft.role_grants where resource='user' and operation='read' and role_id in(select role_id from weft.user_roles where user_id=$1)`,
      [giulia.id],
    );
    await sql("update weft.role_grants set scope='own' where id=any($1)", [
      known.map((grant) => grant.id),
    ]);
    try {
      const alone = { people: [{ id: giulia.id, name: "Giulia" }], left: false };
      expect(await choice(anna), "does not know the people").toEqual(alone);
      expect(await whole(id), "does not know the people").toEqual({
        people: alone.people,
        follower: giulia.id,
      });
      expect(await ended(add(anna, reader.id, giulia)), "a person they do not know").toBe(
        "assignee",
      );
    } finally {
      await sql("update weft.role_grants set scope='site' where id=any($1)", [
        known.map((grant) => grant.id),
      ]);
    }
  });

  it("receives one that exists, and the undo gives it back", async () => {
    const anna = await newContact();
    const id = await visit(anna);
    expect(await whole(id, owner)).toMatchObject({ follower: owner.id, left: true });
    await outside(async () =>
      expect((await whole(id))?.follower, "not of the shop").toBeUndefined(),
    );
    expect(names(await whole(id))).toEqual(["Giulia", "Clara", "Marco Rossi"]);
    expect(await ended(give(anna, id, seller.id)), "does not see the contact").toBe("assignee");
    const fact = await give(anna, id, reader.id, giulia, "2057-05-21T10:00");
    expect(await row(anna, id)).toMatchObject({
      assigneeName: "Clara",
      localTime: "2057-05-21T10:00",
    });
    expect((await readAgenda(business, COMPANY, owner, "2057-05-21")).rows).toEqual([]);
    expect((await readAgenda(business, COMPANY, reader, "2057-05-21")).rows).toHaveLength(1);
    // The hour alone leaves it with who follows it.
    await undo(anna, await move(anna, id, "2057-05-22T10:00"));
    const history = (await readRecordHistory(business, COMPANY, giulia, "contact", anna))?.rows;
    expect(history?.find((r) => r.id === fact)).toMatchObject({ canUndo: true });
    await undoHistory(business, COMPANY, giulia, "contact", anna, fact);
    expect(await row(anna, id)).toMatchObject({
      assigneeName: "Marco Rossi",
      localTime: "2054-05-20T10:00",
    });
    for (const operation of ["cancel", "close"] as const)
      expect(() =>
        appointmentChangeInput({
          operation,
          appointment: id,
          revision: randomUUID(),
          assignee: reader.id,
          ...(operation === "close" ? { outcome: "done" } : {}),
        }),
      ).toThrow(ActivityInputError);
  });

  it("goes to one of two colleagues, and does not come back to who may not follow it", async () => {
    const anna = await newContact();
    const id = await visit(anna, "2054-05-20T10:00", "meeting", giulia);
    const seen = await revision(id);
    const to = (assignee: string, actor: WebActor) =>
      ended(
        change(
          anna,
          {
            operation: "move",
            appointment: id,
            revision: seen,
            localTime: "2054-05-20T10:00",
            assignee,
          },
          actor,
        ),
      );
    expect((await Promise.all([to(reader.id, giulia), to(owner.id, owner)])).sort()).toEqual([
      "done",
      "stale",
    ]);
    if ((await row(anna, id)).assigneeName !== "Clara") await give(anna, id, reader.id);
    const fact = await give(anna, id, giulia.id);
    await sql("update weft_auth.users set deactivated_at=now() where id=$1", [reader.id]);
    try {
      expect(await ended(undo(anna, fact)), "back to who left").toBe("assignee");
    } finally {
      await sql("update weft_auth.users set deactivated_at=null where id=$1", [reader.id]);
    }
    expect(await ended(undo(anna, fact))).toBe("done");
  });

  it("does not receive what they may not read of this contact", async () => {
    const [stays, goes] = [await newContact("Anna Uno"), await newContact("Anna Due", torino)];
    const id = await visit(goes);
    await mergeContacts(business, COMPANY, owner, stays, goes);
    // Now everybody in the shop reads the contact, and still nobody but Marco reads this visit.
    await sql("update weft.contacts set assignee=$2 where id=$1", [stays, seller.id]);
    expect(await whole(id, owner), "came from another shop").toEqual({
      people: [{ id: owner.id, name: "Marco Rossi" }],
      left: true,
      follower: owner.id,
    });
    expect(await ended(give(stays, id, giulia.id, owner)), "came from another shop").toBe(
      "assignee",
    );
    const anna = await newContact();
    const health = await visit(anna);
    await sql(
      "insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted) values($1,'activity',$2,$3,'manual','health',true)",
      [COMPANY, health, anna],
    );
    expect(await whole(health, owner), "restricted").toEqual({
      people: [{ id: owner.id, name: "Marco Rossi" }],
      left: true,
      follower: owner.id,
    });
    expect(await ended(give(anna, health, giulia.id, owner)), "restricted").toBe("assignee");
  });

  it("changes nothing for the customer", async () => {
    const anna = await newContact();
    // A year before the others, so that no other reminder is due.
    const at = "2053-05-20T10:00";
    const id = await visit(anna, at);
    await queue("2053-05-19T08:00:00Z");
    const old = (await reminder(id)).web_message;
    await give(anna, id, reader.id, giulia, at);
    expect(await reminder(id), "same message").toMatchObject({
      web_message: old,
      delivery_status: "queued",
    });
    await run("2053-05-19T08:00:00Z");
    await run("2053-05-19T08:10:00Z");
    expect(times(), "one message").toHaveLength(1);
    await undo(anna, await give(anna, id, giulia.id, giulia, at));
    await run("2053-05-19T08:20:00Z");
    expect(times(), "still one").toHaveLength(1);
    expect(await state(id)).toEqual({});
  });

  it("hears about it once, as about a task", async () => {
    const start = (await bell(giulia)).length;
    const news = async () => (await bell(giulia)).slice(0, (await bell(giulia)).length - start);
    const anna = await newContact();
    await add(anna, giulia.id, owner, "call");
    expect(await news(), "a call").toEqual(["call"]);
    await add(anna, giulia.id, giulia, "meeting");
    expect(await news(), "their own").toEqual(["call"]);
    const id = await visit(anna);
    await give(anna, id, giulia.id, owner);
    expect(await news(), "an appointment").toEqual(["meeting", "call"]);
    await move(anna, id, "2054-05-22T10:00", owner);
    expect(await news(), "only the hour").toEqual(["meeting", "call"]);
    await undo(anna, await give(anna, id, reader.id, owner, "2054-05-22T10:00"), owner);
    expect(await news(), "back to them").toEqual(["meeting", "call"]);
    await cancel(anna, id, owner);
    expect(await news(), "over").toEqual(["call"]);
  });

  it("keeps the appointment in the shop when they lose the right", async () => {
    const anna = await newContact();
    await sql("update weft.contacts set assignee=$2 where id=$1", [anna, seller.id]);
    const id = await visit(anna);
    await give(anna, id, seller.id);
    await sql("update weft.contacts set assignee=$2 where id=$1", [anna, owner.id]);
    expect(await row(anna, id)).toMatchObject({ assigneeName: "Piero" });
    expect((await readAgenda(business, COMPANY, seller, "2054-05-20")).rows).toEqual([]);
    const shop = await readAgenda(business, COMPANY, giulia, "2054-05-20", null, milano);
    expect(shop.rows.find((r) => r.id === id)).toMatchObject({ assigneeName: "Piero" });
    expect((await whole(id))?.follower, "not in the list").toBeUndefined();
    expect(await ended(move(anna, id, "2054-05-23T10:00")), "the hour still changes").toBe("done");
  });
});

describe("the rest of the program", () => {
  it("shows the change in the history and undoes it from there", async () => {
    const anna = await newContact();
    const id = await visit(anna);
    const fact = await move(anna, id, "2054-05-22T10:00");
    const history = async (actor: WebActor) =>
      (await readRecordHistory(business, COMPANY, actor, "contact", anna))?.rows.find(
        (r) => r.id === fact,
      );
    expect(await history(giulia), "in the history").toMatchObject({
      action: "core.contact.appointment_changed",
      canUndo: true,
    });
    expect((await history(reader))?.canUndo ?? false, "reader").toBe(false);
    await undoHistory(business, COMPANY, giulia, "contact", anna, fact);
    expect(await row(anna, id)).toMatchObject({ localTime: "2054-05-20T10:00" });
    expect((await history(giulia))?.canUndo, "undone once").toBe(false);
  });

  it("follows a merge and its undo", async () => {
    const [stays, goes] = [await newContact("Anna Uno"), await newContact("Anna Due")];
    const id = await visit(goes);
    const fact = await cancel(goes, id);
    await mergeContacts(business, COMPANY, owner, stays, goes);
    expect(await row(stays, id)).toMatchObject({ cancelled: true });
    // As for a task, the change comes back with its contact when the merge is undone.
    expect(await state(id, owner)).toEqual({});
    await unmergeContacts(business, COMPANY, owner, stays, goes);
    expect(await state(id)).toEqual({ undo: fact });
    await undo(goes, fact);
    const seen = await revision(id);
    await mergeContacts(business, COMPANY, owner, stays, goes);
    expect(
      await ended(change(stays, { operation: "cancel", appointment: id, revision: seen }, owner)),
      "page of before the merge",
    ).toBe("stale");
    // A merge comes back only while its rows are as it left them, so the later change goes first.
    const later = await move(stays, id, "2054-05-23T10:00", owner);
    await expect(unmergeContacts(business, COMPANY, owner, stays, goes)).rejects.toThrow("merge");
    await undo(stays, later, owner);
    await unmergeContacts(business, COMPANY, owner, stays, goes);
    expect(await row(goes, id)).toMatchObject({ localTime: "2054-05-20T10:00" });
    expect(await rows(stays)).toEqual([]);
  });

  it("keeps the appointment of another shop from who does not read it after a merge", async () => {
    const [stays, goes] = [await newContact("Anna Uno"), await newContact("Anna Due", torino)];
    const id = await visit(goes);
    await mergeContacts(business, COMPANY, owner, stays, goes);
    expect((await rows(stays, giulia)).map((r) => r.id)).toEqual([]);
    expect(await state(id), "other shop, controls").toBeUndefined();
    expect(await ended(cancel(stays, id)), "other shop").toBe("database");
    const fact = await cancel(stays, id, owner);
    const seen = async (actor: WebActor) =>
      (await readRecordHistory(business, COMPANY, actor, "contact", stays))?.rows.map((r) => r.id);
    expect(await seen(owner)).toContain(fact);
    expect(await seen(giulia), "other shop, history").not.toContain(fact);
  });

  it("gives the changes to the person and forgets them with the person", async () => {
    const anna = await newContact();
    const id = await visit(anna);
    await move(anna, id, "2054-05-22T10:00");
    const undone = await cancel(anna, id);
    await undo(anna, undone);
    await close(anna, id);
    const exported = (await personRights(business, COMPANY, owner, anna, "export")) as unknown as {
      data: { activities: object[]; taskChanges: object[] };
    };
    expect(exported.data.activities, "outcome in the export").toMatchObject([
      { outcome: { it: "done it", en: "done en" } },
    ]);
    expect(exported.data.taskChanges, "changes in the export").toHaveLength(4);
    expect(exported.data.taskChanges, "cancellation in the export").toContainEqual(
      expect.objectContaining({ calendarCancelled: true }),
    );
    await personRights(business, COMPANY, owner, anna, "erase");
    expect(
      await sql("select from weft.task_changes where task_id=$1 and before_row is not null", [id]),
      "forgotten",
    ).toEqual([]);
  });

  it("keeps a change for 365 days and then offers no undo", async () => {
    const anna = await newContact();
    const id = await visit(anna);
    const fact = await cancel(anna, id);
    const [kept] = await sql(
      "select expires_at-now() between interval '364 days' and interval '366 days' as year from weft.task_changes where id=$1",
      [fact],
    );
    expect(kept.year, "a year").toBe(true);
    await sql("alter table weft.task_changes disable trigger user");
    await sql("update weft.task_changes set expires_at=now()-interval '1 day' where id=$1", [fact]);
    await sql("alter table weft.task_changes enable trigger user");
    expect(await state(id), "no undo offered").toEqual({});
    expect(await ended(undo(anna, fact)), "too late").toBe("database");
    await runOnce(jobs, COMPANY, { stopAfterClaim: true });
    expect(
      await sql("select before_row from weft.task_changes where id=$1", [fact]),
      "swept",
    ).toEqual([{ before_row: null }]);
  });

  it("shows the page of before on a database without the change", async () => {
    const anna = await newContact();
    const id = await visit(anna, "2056-05-20T10:00");
    const name = "weft.appointment_changes_for(uuid[])";
    await admin.query(`alter function ${name} rename to appointment_changes_later`);
    try {
      const day = await readAgenda(business, COMPANY, owner, "2056-05-20");
      expect(Object.keys(day).sort()).toEqual(["day", "next", "rows"]);
      expect(day.rows).toHaveLength(1);
      expect(await readAppointments(business, COMPANY, owner, [id])).toEqual({});
    } finally {
      await admin.query(
        "alter function weft.appointment_changes_later(uuid[]) rename to appointment_changes_for",
      );
    }
    expect(await readAgendaOptions(business, COMPANY, owner)).not.toEqual([]);
  });
});
