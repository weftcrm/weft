// SPDX-License-Identifier: AGPL-3.0-only

// Notifications on PostgreSQL (slice S24). Marco assigns Luca a task on Paolo
// (Torino): Luca sees it in the bell, and gets one email through the outbox
// only when he turned email on. Giulia assigns Luca a task on Anna (Milano),
// whom Luca cannot read: nothing is made. Each person reads and changes only
// their own notifications and choices. A queued email is sent only when, just
// before it leaves, the notification still holds and Luca still wants it.
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadShippedMigrations, migrate } from "../../src/admin.ts";
import { asViewer } from "../../src/contacts.ts";
import {
  ADDRESS_GRANTS,
  APPOINTMENT_GRANTS,
  BULK_STATUS_GRANT,
  CATALOG_GRANTS,
  CONFIRMATION_GRANTS,
  CONTACT_REPORT_GRANTS,
  CONTACT_VALUE_GRANTS,
  CONVERSATION_QUEUE_GRANTS,
  CREDENTIAL_GRANTS,
  DEAL_GRANTS,
  DETAILS_GRANTS,
  DIRECTORY_GRANT,
  HANDOVER_GRANTS,
  HISTORY_GRANT,
  IMPORT_CREDENTIAL_RUNTIME_GRANTS,
  IMPORT_GRANTS,
  OAUTH_BACKCHANNEL,
  PLUGIN_CARD_GRANTS,
  PLUGIN_GRANTS,
  PUSH_JOBS_GRANTS,
  QUOTE_GRANTS,
  QUOTE_JOBS_GRANTS,
  QUOTE_UPLOAD_GRANTS,
  RECORD_DRAFT_GRANT,
  RECORD_FORM_GRANTS,
  ROOM_GRANTS,
  SITE_BOOKING_GRANTS,
  SITE_HOURS_GRANTS,
  SITE_KEY_GRANTS,
  WHATSAPP_GRANTS,
} from "../../src/grants.ts";
import {
  addContactActivity,
  BUSINESS_ROLE,
  changeContactTask,
  createContact,
  createOwner,
  createPerson,
  createSite,
  deliverOneEffect,
  type EffectOptions,
  INTENDED_GRANTS,
  issueInstallCode,
  JOBS_ROLE,
  MIGRATOR_ROLE,
  mailAdapter,
  markAllNotificationsRead,
  markNotificationRead,
  mergeContacts,
  NOTIFICATION_LIMITS,
  NotificationInputError,
  notificationsAvailable,
  openNotification,
  RUNTIME_ROLE,
  readNotification,
  readNotificationPreferences,
  readNotifications,
  readRecordHistory,
  readRoles,
  readUnreadNotificationCount,
  resetLinkKey,
  runOnce,
  runtimeConnectionProblems,
  sessionGrants,
  setNotificationPreferences,
  setPersonRoles,
  setPersonSites,
  sweepNotifications,
  undoHistory,
  unmergeContacts,
  withCompany,
} from "../../src/index.ts";
import type { WebActor } from "../../src/testing.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";

const company = randomUUID();
const passwordHash = async () => "hash-of-a-fixture-password";
let database: TestDatabase;
let runtime: pg.Pool;
let business: pg.Pool;
let jobs: pg.Pool;
let admin: pg.Client;
let owner: WebActor;
let giulia: WebActor;
let luca: WebActor;
let milano: string;
let torino: string;
let anna: string;
let paolo: string;

/** The grants S24 adds; an S23 process does not know them. */
const S24_GRANTS: Record<string, readonly string[]> = {
  [BUSINESS_ROLE]: [
    "function weft.notifications_for(p_after uuid): EXECUTE",
    "function weft.notification_unread_count(): EXECUTE",
    "function weft.notification_entry(p_id uuid): EXECUTE",
    "function weft.notification_open(p_id uuid): EXECUTE",
    "function weft.notification_mark_read(p_id uuid): EXECUTE",
    "function weft.notifications_mark_all_read(): EXECUTE",
    "function weft.notification_preferences_for(): EXECUTE",
    "function weft.notification_preferences_set(p_kind text, p_in_app boolean, p_email boolean, p_locale text): EXECUTE",
  ],
  [JOBS_ROLE]: [
    "function weft.sweep_notifications(): EXECUTE",
    "function weft.notification_mail_target(p_effect uuid, p_owner text, p_claim_token uuid): EXECUTE",
  ],
  [RUNTIME_ROLE]: [],
};

/** The grants of later slices (S24b, 0030), which neither S23 nor S24 holds. */
const LATER_GRANTS: readonly string[] = [
  "function weft.appearance_for(): EXECUTE",
  "function weft.person_appearance_set(p_mode text, p_single_key boolean): EXECUTE",
  "function weft.company_theme_set(p_call uuid, p_expected_revision uuid, p_accent text, p_label text, p_font text, p_size text, p_radius integer): EXECUTE",
];

async function actor(id: string): Promise<WebActor> {
  return {
    kind: "user",
    id,
    credential: { kind: "web" as const, session: await openFullSession(database, id) },
  };
}

async function triggers(): Promise<string[]> {
  const result = await admin.query<{ name: string }>(
    `select t.tgname as name from pg_catalog.pg_trigger t
      where t.tgrelid = 'weft.activities'::regclass and not t.tgisinternal
        and t.tgname like '%notif%' order by t.tgname`,
  );
  return result.rows.map((row) => row.name);
}

beforeAll(async () => {
  database = await createTestDatabase({ migrate: false });
  const migrator = await database.connect(MIGRATOR_ROLE);
  const migrations = await loadShippedMigrations();
  await migrate(migrator, migrations.slice(0, 26));
  runtime = new pg.Pool({ connectionString: database.urlFor(RUNTIME_ROLE) });
  business = new pg.Pool({ connectionString: database.urlFor(BUSINESS_ROLE) });
  jobs = new pg.Pool({ connectionString: database.urlFor(JOBS_ROLE) });
  admin = await database.connect("admin");
  await withCompany(runtime, company, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [company]),
  );
  const code = await issueInstallCode(runtime, company);
  owner = await actor(
    await createOwner(
      runtime,
      company,
      { code, name: "Marco", email: "marco@example.test" },
      passwordHash,
    ),
  );
  milano = await createSite(business, company, owner, "Milano");
  torino = await createSite(business, company, owner, "Torino");
  const sales = (await readRoles(business, company, owner)).find(
    (role) => role.readyKey === "sales",
  );
  if (sales === undefined) throw new Error("the sales role is missing");
  async function salesperson(name: string, siteId: string): Promise<WebActor> {
    const id = await createPerson(
      business,
      company,
      owner,
      { name, email: `${name.toLowerCase()}@example.test` },
      passwordHash,
    );
    await setPersonRoles(business, company, owner, id, [sales?.id ?? ""]);
    await setPersonSites(business, company, owner, id, [siteId]);
    return actor(id);
  }
  giulia = await salesperson("Giulia", milano);
  luca = await salesperson("Luca", torino);
  anna = await createContact(business, company, giulia, {
    kind: "person",
    name: "Anna Bianchi",
    siteId: milano,
  });
  paolo = await createContact(business, company, luca, {
    kind: "person",
    name: "Paolo Bianchi",
    siteId: torino,
  });
});

afterAll(async () => {
  await admin?.end();
  await jobs?.end();
  await business?.end();
  await runtime?.end();
  await database?.drop();
});

const DAY = "2030-05-08";
const NEW_CONTACT_OFF = { kind: "new_contact", inApp: true, email: false };

async function assign(by: WebActor, contact: string, to: WebActor, title: string) {
  await addContactActivity(business, company, by, contact, {
    kind: "task",
    title,
    localTime: `${DAY}T10:00`,
    assignee: to.id,
  });
  const task = await admin.query<{ id: string }>(
    "select id from weft.activities where title = $1",
    [title],
  );
  const id = task.rows[0]?.id;
  if (id === undefined) throw new Error(`the task ${title} was not made`);
  return id;
}

async function stored(person: WebActor) {
  const result = await admin.query<{
    id: string;
    subject_id: string;
    actor: string | null;
    in_bell: boolean;
    emailed: boolean;
    read: boolean;
  }>(
    `select id, subject_id, actor, in_bell, emailed, read_at is not null as read
       from weft.notifications where recipient = $1 order by created_at, id`,
    [person.id],
  );
  return result.rows;
}

/** The emails queued for the person's notifications, oldest first. */
async function emails(person: WebActor) {
  const result = await admin.query<{
    id: string;
    effect_key: string;
    payload: Record<string, unknown>;
    notification: string;
    state: string;
  }>(
    `select e.id, e.effect_key, e.payload, m.notification, e.state
       from weft.external_effects e
       join weft.notification_emails m on m.company_id = e.company_id and m.id = e.id
       join weft.notifications n on n.company_id = m.company_id and n.id = m.notification
      where n.recipient = $1
      order by e.created_at, e.id`,
    [person.id],
  );
  return result.rows;
}

/** Every notification email effect, whether or not its notification is still there. */
async function effects() {
  const result = await admin.query<{ id: string; state: string }>(
    `select id, state from weft.external_effects
      where effect_key like 'mail.notification.%' order by created_at, id`,
  );
  return result.rows;
}

const APP = "https://weft.example.test";
const links = resetLinkKey(randomBytes(32).toString("base64url"));

interface DeliverOptions extends EffectOptions {
  /** The pool of the worker: the jobs pool by default. */
  pool?: pg.Pool;
  /** Runs inside the driver's send, before it is recorded. */
  send?: (signal: AbortSignal | undefined) => Promise<void>;
}

/**
 * Delivers the next pending effect as the worker does, through the jobs pool
 * and the database's answer, with a driver that records instead of sending.
 */
async function deliverNext(
  allowList: readonly string[] = ["luca@example.test"],
  options: DeliverOptions = {},
) {
  const { pool = jobs, send, ...hooks } = options;
  const sent: { to: string; text: string }[] = [];
  const driver = {
    async send(mail: { to: string; text: string }, sending: { signal?: AbortSignal } = {}) {
      await send?.(sending.signal);
      sent.push({ to: mail.to, text: mail.text });
      return `message-${sent.length}`;
    },
  } as never;
  const adapter = mailAdapter({ allowList: [...allowList] }, driver, links, { appUrl: APP });
  const state = await deliverOneEffect(pool, company, "notifications-test", adapter, hooks);
  return { state, sent };
}

/** Resolves to "waiting" when `promise` has not settled within `ms`. */
const within = (promise: Promise<unknown>, ms = 300) =>
  Promise.race([
    promise.then(
      () => "settled",
      () => "settled",
    ),
    new Promise((resolve) => setTimeout(() => resolve("waiting"), ms)),
  ]);

/** A pause the test ends: `reached` once it began, `resume()` to end it. */
function pause() {
  let resume: () => void = () => undefined;
  let arrive: () => void = () => undefined;
  const ended = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const reached = new Promise<void>((resolve) => {
    arrive = resolve;
  });
  return {
    reached,
    resume: () => resume(),
    hold: async () => {
      arrive();
      await ended;
    },
  };
}

const choose = (person: WebActor, inApp: boolean, email: boolean, locale: "en" | "it" = "en") =>
  setNotificationPreferences(business, company, person, {
    kind: "task_assigned",
    inApp,
    email,
    locale,
  });

async function reset(person: WebActor) {
  await admin.query("delete from weft.notifications where recipient = $1", [person.id]);
  await admin.query("delete from weft.notification_mail_sent where recipient = $1", [person.id]);
  await admin.query("delete from weft.notification_preferences where person = $1", [person.id]);
  await admin.query("delete from weft.notification_emails");
  await admin.query(
    "delete from weft.external_effects where effect_key like 'mail.notification.%'",
  );
}

describe("rollout", () => {
  it("keeps an S23 process working after 0027 and turns the event on with 0028", async () => {
    const migrator = await database.connect(MIGRATOR_ROLE);
    const migrations = await loadShippedMigrations();
    await migrate(migrator, migrations.slice(0, 27));
    // A fresh connection of every role holds exactly what S23 listed.
    for (const role of [RUNTIME_ROLE, BUSINESS_ROLE, JOBS_ROLE] as const) {
      const client = await database.connect(role);
      const held = (await sessionGrants(client)).map((grant) => grant.grant).sort();
      const added = [
        ...(S24_GRANTS[role] ?? []),
        ...LATER_GRANTS,
        BULK_STATUS_GRANT,
        ...CONTACT_REPORT_GRANTS,
        DIRECTORY_GRANT,
        ...ROOM_GRANTS,
        ...APPOINTMENT_GRANTS,
        ...SITE_HOURS_GRANTS,
        ...SITE_KEY_GRANTS,
        ...SITE_BOOKING_GRANTS,
        ...CATALOG_GRANTS,
        ...DEAL_GRANTS,
        ...QUOTE_GRANTS,
        ...CONFIRMATION_GRANTS,
        ...CREDENTIAL_GRANTS,
        ...QUOTE_JOBS_GRANTS,
        ...OAUTH_BACKCHANNEL,
        ...PUSH_JOBS_GRANTS,
        ...QUOTE_UPLOAD_GRANTS,
        ...IMPORT_CREDENTIAL_RUNTIME_GRANTS,
        ...IMPORT_GRANTS,
        ...HANDOVER_GRANTS,
        ...CONVERSATION_QUEUE_GRANTS,
        ...DETAILS_GRANTS,
        ...PLUGIN_CARD_GRANTS,
        ...ADDRESS_GRANTS,
        ...WHATSAPP_GRANTS,
        ...CONTACT_VALUE_GRANTS,
        RECORD_DRAFT_GRANT,
        ...RECORD_FORM_GRANTS,
      ];
      expect(held, role).toEqual(
        [...(INTENDED_GRANTS[role] ?? [])]
          .filter(
            (grant) =>
              grant !== HISTORY_GRANT &&
              !added.includes(grant) &&
              !PLUGIN_GRANTS[role]?.includes(grant),
          )
          .sort(),
      );
      expect(await runtimeConnectionProblems(client, role), role).toEqual([]);
      await client.end();
    }
    expect(await triggers()).toEqual([]);
    expect(await notificationsAvailable(business, company)).toBe(false);
    expect(await sweepNotifications(jobs, company)).toBe(0);
    await assign(owner, paolo, luca, "Prima del rilascio");
    expect(await stored(luca)).toEqual([]);

    await migrate(migrator, migrations);
    await migrator.end();
    // Historical inserts stay silent. Later interactive reassignments still notify.
    expect(await triggers()).toEqual([
      "activities_forget_notifications",
      "activities_notify",
      "activities_reassign_notify",
    ]);
    expect(await notificationsAvailable(business, company)).toBe(true);
    for (const role of [RUNTIME_ROLE, BUSINESS_ROLE, JOBS_ROLE] as const) {
      const client = await database.connect(role);
      expect(await runtimeConnectionProblems(client, role), role).toEqual([]);
      await client.end();
    }
  });

  it("keeps the limits and the defaults in one place, as the code mirrors them", async () => {
    const limits = await admin.query("select weft.notification_limits() as limits");
    expect(limits.rows[0]?.limits).toEqual(NOTIFICATION_LIMITS);
    const defaults = await admin.query("select * from weft.notification_defaults()");
    expect(defaults.rows).toEqual([
      { kind: "task_assigned", in_app: true, email: false },
      { kind: "new_contact", in_app: true, email: false },
    ]);
    expect(await readNotificationPreferences(business, company, luca)).toEqual({
      kinds: [NEW_CONTACT_OFF, { kind: "task_assigned", inApp: true, email: false }],
      locale: null,
      mail: null,
    });
  });
});

describe("an assignment", () => {
  it("notifies the assignee in the bell, and queues no email while email is off", async () => {
    await reset(luca);
    const task = await assign(owner, paolo, luca, "Preparare il preventivo");
    const rows = await stored(luca);
    expect(rows).toEqual([
      {
        id: rows[0]?.id,
        subject_id: task,
        actor: owner.id,
        in_bell: true,
        emailed: false,
        read: false,
      },
    ]);
    const page = await readNotifications(business, company, luca);
    expect(page).toEqual({
      rows: [
        {
          id: rows[0]?.id,
          kind: "task_assigned",
          createdAt: page.rows[0]?.createdAt,
          read: false,
          actorName: "Marco",
          activity: "task",
        },
      ],
      next: null,
      unread: 1,
      timeZone: "Europe/Rome",
    });
    expect(page.rows[0]?.createdAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    expect(await readUnreadNotificationCount(business, company, luca)).toBe(1);
    expect(await emails(luca)).toEqual([]);
    // The person who made the change is not notified of it.
    expect(await stored(owner)).toEqual([]);
  });

  it("queues exactly one email through the outbox when email is on, with no record value", async () => {
    await reset(luca);
    await choose(luca, true, true, "it");
    expect(await readNotificationPreferences(business, company, luca)).toEqual({
      kinds: [NEW_CONTACT_OFF, { kind: "task_assigned", inApp: true, email: true }],
      locale: "it",
      mail: null,
    });
    await assign(owner, paolo, luca, "Telefonare al fornitore");
    const [row] = await stored(luca);
    expect(row).toMatchObject({ in_bell: true, emailed: true });
    const queued = await emails(luca);
    expect(queued).toEqual([
      {
        id: queued[0]?.id,
        effect_key: queued[0]?.effect_key,
        payload: { kind: "mail", template: "notification", event: "task_assigned" },
        notification: row?.id,
        state: "pending",
      },
    ]);
    // The payload holds no address, no id and no record value; the key no id.
    const outbox = await admin.query(
      "select effect_key, payload from weft.external_effects where id = $1",
      [queued[0]?.id],
    );
    const text = JSON.stringify(outbox.rows);
    for (const value of [
      "luca@example.test",
      row?.id ?? "",
      "Telefonare",
      "Paolo",
      "Bianchi",
      "Marco",
      paolo,
    ]) {
      expect(text).not.toContain(value);
    }
    // The worker writes it from the database's answer, in Luca's language.
    const { state, sent } = await deliverNext();
    expect(state).toBe("sent");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.to).toBe("luca@example.test");
    expect(sent[0]?.text).toContain(`${APP}/notifications/${row?.id}`);
    expect(sent[0]?.text).toContain("Notifiche");
    await choose(luca, true, false);
  });

  it("sends only the email when the bell is off, and nothing when both are off", async () => {
    await reset(luca);
    await choose(luca, false, true);
    const task = await assign(owner, paolo, luca, "Solo per email");
    const [row] = await stored(luca);
    expect(row).toMatchObject({ subject_id: task, in_bell: false, emailed: true });
    expect(await readNotifications(business, company, luca)).toMatchObject({
      rows: [],
      unread: 0,
    });
    expect((await emails(luca)).map((email) => email.notification)).toEqual([row?.id]);
    // The link of the email shows it without marking it read; opening marks it.
    expect(await readNotification(business, company, luca, row?.id)).toMatchObject({
      id: row?.id,
      read: false,
    });
    expect((await stored(luca))[0]?.read).toBe(false);
    expect(await openNotification(business, company, luca, row?.id)).toBe(paolo);
    expect((await stored(luca))[0]?.read).toBe(true);

    await reset(luca);
    await choose(luca, false, false);
    await assign(owner, paolo, luca, "Nessun avviso");
    expect(await stored(luca)).toEqual([]);
    expect(await emails(luca)).toEqual([]);
    await choose(luca, true, false);
  });

  it("notifies no one of their own assignment", async () => {
    await reset(luca);
    await assign(luca, paolo, luca, "Promemoria personale");
    expect(await stored(luca)).toEqual([]);
  });

  it("notifies a reassignment, and its undo from the history takes it back", async () => {
    await reset(luca);
    await reset(owner);
    const task = await assign(owner, paolo, owner, "Da riassegnare");
    expect(await stored(owner)).toEqual([]);
    await changeContactTask(business, company, owner, paolo, {
      operation: "reassign",
      task,
      revision: task,
      assignee: luca.id,
    });
    expect((await stored(luca)).map((row) => row.subject_id)).toEqual([task]);
    expect(await readUnreadNotificationCount(business, company, luca)).toBe(1);
    const [notice] = await stored(luca);
    // Marco takes the task back by undoing the reassignment from the history.
    const history = await readRecordHistory(business, company, owner, "contact", paolo);
    const fact = history?.rows.find((row) => row.action === "core.contact.task_changed");
    if (fact === undefined) throw new Error("the reassignment is not in the history");
    await undoHistory(business, company, owner, "contact", paolo, fact.id);
    const now = await admin.query<{ assignee: string }>(
      "select assignee from weft.activities where id = $1",
      [task],
    );
    expect(now.rows).toEqual([{ assignee: owner.id }]);
    // Luca's notice no longer holds: gone from the bell, the count and the link.
    expect(await stored(luca)).toEqual([]);
    expect(await readUnreadNotificationCount(business, company, luca)).toBe(0);
    expect((await readNotifications(business, company, luca)).rows).toEqual([]);
    expect(await readNotification(business, company, luca, notice?.id)).toBeNull();
    expect(await openNotification(business, company, luca, notice?.id)).toBeNull();
    // Marco undid it himself: nobody is notified of that.
    expect(await stored(owner)).toEqual([]);
    expect(await readUnreadNotificationCount(business, company, owner)).toBe(0);
  });

  it("shows a notice only while its task is still assigned to the person", async () => {
    await reset(luca);
    const task = await assign(owner, paolo, luca, "Assegnato e poi no");
    const [notice] = await stored(luca);
    // A write that leaves no trigger behind (the migrator, a repair by hand).
    await admin.query("alter table weft.activities disable trigger activities_notify");
    try {
      await admin.query("update weft.activities set assignee = $2 where id = $1", [task, owner.id]);
    } finally {
      await admin.query("alter table weft.activities enable trigger activities_notify");
    }
    expect((await stored(luca)).map((row) => row.id)).toEqual([notice?.id]);
    expect((await readNotifications(business, company, luca)).rows).toEqual([]);
    expect(await readUnreadNotificationCount(business, company, luca)).toBe(0);
    expect(await readNotification(business, company, luca, notice?.id)).toBeNull();
  });

  it("notifies no one who is deactivated or cannot read the task when it is written", async () => {
    await reset(luca);
    await reset(giulia);
    // Giulia (Milano) can assign a task on Anna (Milano) to Luca (Torino),
    // who cannot read Anna: no notification is made, not even a hidden one.
    await assign(giulia, anna, luca, "Riepilogo per Anna");
    expect(await stored(luca)).toEqual([]);
    expect(await readUnreadNotificationCount(business, company, luca)).toBe(0);

    const task = await assign(owner, anna, giulia, "Visita ad Anna");
    expect((await stored(giulia)).length).toBe(1);
    await admin.query("update weft_auth.users set deactivated_at = now() where id = $1", [
      giulia.id,
    ]);
    try {
      await admin.query("begin");
      await admin.query("select set_config('weft.company_id', $1, true)", [company]);
      const made = await admin.query(
        "select weft.notify_task_assigned(a, $2) as id from weft.activities a where a.id = $1",
        [task, owner.id],
      );
      await admin.query("commit");
      expect(made.rows).toEqual([{ id: null }]);
    } finally {
      await admin.query("update weft_auth.users set deactivated_at = null where id = $1", [
        giulia.id,
      ]);
    }
    expect((await stored(giulia)).length).toBe(1);
  });
});

describe("the bell", () => {
  it("shows nothing of a record the person no longer reads, and does not count it", async () => {
    await reset(luca);
    await choose(luca, true, true);
    await assign(owner, paolo, luca, "Controllare il contratto");
    const [row] = await stored(luca);
    const { state, sent } = await deliverNext();
    expect(state).toBe("sent");
    expect(sent[0]?.text).toContain(`${APP}/notifications/${row?.id}`);
    expect(sent[0]?.text).not.toContain("Controllare il contratto");
    await setPersonSites(business, company, owner, luca.id, [milano]);
    try {
      // No row, no time, no id: the same page as with no notification at all.
      const page = await readNotifications(business, company, luca);
      expect(page).toEqual({ rows: [], next: null, unread: 0, timeZone: "Europe/Rome" });
      expect(JSON.stringify(page)).not.toContain(row?.id ?? "");
      expect(await readUnreadNotificationCount(business, company, luca)).toBe(0);
      // Hidden and missing answer the same, and change nothing.
      for (const id of [row?.id, randomUUID(), "not-an-id"]) {
        expect(await readNotification(business, company, luca, id)).toBeNull();
        expect(await openNotification(business, company, luca, id)).toBeNull();
        await markNotificationRead(business, company, luca, id);
      }
      expect(await markAllNotificationsRead(business, company, luca)).toBe(0);
      // As a cursor it starts nothing, like an unknown id.
      expect((await readNotifications(business, company, luca, row?.id)).rows).toEqual([]);
      expect((await stored(luca)).map((stored) => stored.read)).toEqual([false]);
    } finally {
      await setPersonSites(business, company, owner, luca.id, [torino]);
    }
    // Back in Torino, Luca finds it as it was: unread.
    expect(await readUnreadNotificationCount(business, company, luca)).toBe(1);
    expect((await readNotifications(business, company, luca)).rows).toMatchObject([
      { id: row?.id, read: false, kind: "task_assigned" },
    ]);
  });

  it("cuts a page only among the entries the person reads now", async () => {
    await reset(luca);
    const visible = await assign(owner, paolo, luca, "Visibile");
    const [shown] = await stored(luca);
    // Newer notices of a task on Anna (Milano), assigned to Luca, whom he cannot read.
    const hidden = randomUUID();
    await admin.query("alter table weft.activities disable trigger activities_notify");
    try {
      await admin.query(
        `insert into weft.activities (company_id, id, contact_id, origin_id, kind, title, assignee,
                                      created_by, scheduled_at, scheduled_local, time_zone)
         select company_id, $2, $3, $3, kind, 'Nascosto', $4, created_by, scheduled_at,
                scheduled_local, time_zone
           from weft.activities where id = $1`,
        [visible, hidden, anna, luca.id],
      );
    } finally {
      await admin.query("alter table weft.activities enable trigger activities_notify");
    }
    await admin.query(
      `insert into weft.notifications (company_id, id, recipient, kind, subject_id, actor, created_at, in_bell, emailed)
       select $1, gen_random_uuid(), $2, 'task_assigned', $3, $4, now() + make_interval(mins => g), true, false
         from generate_series(1, $5::int) g`,
      [company, luca.id, hidden, owner.id, NOTIFICATION_LIMITS.page + 1],
    );
    const page = await readNotifications(business, company, luca);
    expect(page.rows.map((entry) => entry.id)).toEqual([shown?.id]);
    expect(page.next).toBeNull();
    expect(page.unread).toBe(1);
    await admin.query("delete from weft.activities where id = $1", [hidden]);
  });

  it("removes the notifications of a removed task, and notifies again when it is restored", async () => {
    await reset(luca);
    const task = await assign(owner, paolo, luca, "Da cancellare");
    expect((await stored(luca)).length).toBe(1);
    const deleted = await changeContactTask(business, company, owner, paolo, {
      operation: "delete",
      task,
      revision: task,
    });
    expect(await stored(luca)).toEqual([]);
    await changeContactTask(business, company, owner, paolo, {
      operation: "undo",
      revision: deleted,
    });
    expect((await stored(luca)).map((row) => row.subject_id)).toEqual([task]);
  });

  it("marks one or all read, only the person's own", async () => {
    await reset(luca);
    await reset(giulia);
    await assign(owner, paolo, luca, "Primo");
    await assign(owner, paolo, luca, "Secondo");
    await assign(owner, anna, giulia, "Per Giulia");
    const [first, second] = await stored(luca);
    const [hers] = await stored(giulia);
    await markNotificationRead(business, company, luca, first?.id);
    expect((await stored(luca)).map((row) => row.read)).toEqual([true, false]);
    expect(await readUnreadNotificationCount(business, company, luca)).toBe(1);

    // Giulia cannot read, open or mark Luca's, and Luca cannot touch hers.
    expect((await readNotifications(business, company, giulia)).rows.map((r) => r.id)).toEqual([
      hers?.id,
    ]);
    expect(await openNotification(business, company, giulia, second?.id)).toBeNull();
    await markNotificationRead(business, company, giulia, second?.id);
    expect(await markAllNotificationsRead(business, company, giulia)).toBe(1);
    expect((await stored(luca)).map((row) => row.read)).toEqual([true, false]);
    expect((await readNotifications(business, company, luca, hers?.id)).rows).toEqual([]);
    expect(await openNotification(business, company, luca, hers?.id)).toBeNull();
    expect(await openNotification(business, company, owner, second?.id)).toBeNull();
    expect((await stored(luca)).map((row) => row.read)).toEqual([true, false]);

    expect(await markAllNotificationsRead(business, company, luca)).toBe(1);
    expect((await stored(luca)).map((row) => row.read)).toEqual([true, true]);
    expect(await markAllNotificationsRead(business, company, luca)).toBe(0);
  });

  it("pages the bell newest first, a page of the limit at a time", async () => {
    await reset(luca);
    const task = await assign(owner, paolo, luca, "Pagina");
    await admin.query(
      `insert into weft.notifications (company_id, id, recipient, kind, subject_id, actor, created_at, in_bell, emailed)
       select $1, gen_random_uuid(), $2, 'task_assigned', $3, $4, now() - make_interval(mins => g), true, false
         from generate_series(1, $5::int) g`,
      [company, luca.id, task, owner.id, NOTIFICATION_LIMITS.page],
    );
    const first = await readNotifications(business, company, luca);
    expect(first.rows.length).toBe(NOTIFICATION_LIMITS.page);
    expect(first.unread).toBe(NOTIFICATION_LIMITS.page + 1);
    expect(first.next).toBe(first.rows.at(-1)?.id);
    const second = await readNotifications(business, company, luca, first.next);
    expect(second.rows.length).toBe(1);
    expect(second.next).toBeNull();
    const times = [...first.rows, ...second.rows].map((row) => row.createdAt);
    expect(times).toEqual([...times].sort().reverse());
    // An id that is not one of the person's starts at the end, not elsewhere.
    expect((await readNotifications(business, company, luca, randomUUID())).rows).toEqual([]);
  });
});

describe("delivery", () => {
  /** Luca has email on, and one email is queued for a task on Paolo. */
  async function queued(title: string) {
    await reset(luca);
    await choose(luca, true, true, "it");
    const task = await assign(owner, paolo, luca, title);
    const [row] = await stored(luca);
    expect(await emails(luca)).toHaveLength(1);
    return { task, notification: row?.id ?? "" };
  }

  afterAll(async () => {
    await choose(luca, true, false);
  });

  it("sends nothing once the person no longer reads the task", async () => {
    await queued("Revoca prima dell'invio");
    await setPersonSites(business, company, owner, luca.id, [milano]);
    try {
      expect(await deliverNext()).toEqual({ state: "failed", sent: [] });
    } finally {
      await setPersonSites(business, company, owner, luca.id, [torino]);
    }
    expect(await emails(luca)).toMatchObject([{ state: "failed" }]);
    // Never sent again, even with access back.
    expect(await deliverNext()).toEqual({ state: "none", sent: [] });
  });

  it("sends nothing to a person deactivated after it was queued", async () => {
    await queued("Disattivato prima dell'invio");
    await admin.query("update weft_auth.users set deactivated_at = now() where id = $1", [luca.id]);
    try {
      expect(await deliverNext()).toEqual({ state: "failed", sent: [] });
    } finally {
      await admin.query("update weft_auth.users set deactivated_at = null where id = $1", [
        luca.id,
      ]);
    }
  });

  it("sends nothing once the task is deleted or given to someone else", async () => {
    const { task } = await queued("Cancellato prima dell'invio");
    await changeContactTask(business, company, owner, paolo, {
      operation: "delete",
      task,
      revision: task,
    });
    expect(await stored(luca)).toEqual([]);
    expect(await deliverNext()).toEqual({ state: "failed", sent: [] });

    const other = await queued("Riassegnato prima dell'invio");
    await changeContactTask(business, company, owner, paolo, {
      operation: "reassign",
      task: other.task,
      revision: other.task,
      assignee: owner.id,
    });
    expect(await deliverNext()).toEqual({ state: "failed", sent: [] });
  });

  it("sends nothing once the person turned email off, the bell staying", async () => {
    const { notification } = await queued("Email spenta prima dell'invio");
    await choose(luca, true, false);
    expect(await deliverNext()).toEqual({ state: "failed", sent: [] });
    expect((await stored(luca)).map((row) => row.id)).toEqual([notification]);
  });

  it("sends nothing for an email effect queued without its notification", async () => {
    await reset(luca);
    await choose(luca, true, true);
    const forge = (payload: Record<string, unknown>) =>
      withCompany(runtime, company, (client) =>
        client.query("select weft.append_effect($1, $2::jsonb)", [
          `mail.notification.${randomUUID()}`,
          JSON.stringify(payload),
        ]),
      );
    // The generic producer of S04 can queue any payload: the worker refuses
    // one that the database did not link to a notification.
    await forge({ kind: "mail", template: "notification", event: "task_assigned" });
    expect(await deliverNext()).toEqual({ state: "failed", sent: [] });
    const notification = randomUUID();
    await forge({
      kind: "mail",
      template: "notification",
      event: "task_assigned",
      to: "luca@example.test",
      locale: "it",
      notification,
    });
    expect(await deliverNext()).toEqual({ state: "failed", sent: [] });
    // Nor is a real notification's link moved onto another effect.
    await assign(owner, paolo, luca, "Collegamento");
    const [mine] = await emails(luca);
    await admin.query(
      "update weft.external_effects set payload = payload || '{\"x\":1}'::jsonb where id = $1",
      [mine?.id],
    );
    expect(await deliverNext()).toEqual({ state: "failed", sent: [] });
    // Only the jobs role may ask.
    const asked = await withCompany(business, company, (client) =>
      client.query("select * from weft.notification_mail_target($1, $2, $3)", [
        mine?.id,
        "notifications-test",
        randomUUID(),
      ]),
    ).catch((caught: unknown) => caught);
    expect(asked).toMatchObject({ code: "42501" });
  });

  it("sends a queued email to the exact address only when the allow-list holds it", async () => {
    await queued("Fuori dalla lista");
    expect(await deliverNext(["giulia@example.test"])).toEqual({ state: "failed", sent: [] });
  });
});

describe("serialisation", () => {
  it("makes an opt-out saved during an assignment wait for it, and then wins", async () => {
    await reset(luca);
    await choose(luca, true, true);
    const task = await assign(owner, paolo, luca, "Durante la scelta");
    await reset(luca);
    await choose(luca, true, true);
    // Marco's assignment has read "email on" and holds Luca's lock, not yet committed.
    const marco = await database.connect("admin");
    try {
      await marco.query("begin");
      await marco.query("select set_config('weft.company_id', $1, true)", [company]);
      const made = await marco.query<{ id: string | null }>(
        "select weft.notify_task_assigned(a, $2) as id from weft.activities a where a.id = $1",
        [task, owner.id],
      );
      expect(made.rows[0]?.id).not.toBeNull();
      // Luca turns email off: his save waits for the assignment.
      const saving = choose(luca, true, false);
      expect(await within(saving)).toBe("waiting");
      await marco.query("commit");
      await saving;
    } finally {
      await marco.end();
    }
    expect(await emails(luca)).toHaveLength(1);
    // The save was confirmed before the email left: nothing is sent.
    expect(await deliverNext()).toEqual({ state: "failed", sent: [] });
  });

  it("makes an assignment written during a save wait for it, and read the saved choice", async () => {
    await reset(luca);
    await choose(luca, true, true);
    // Luca's save of "email off" holds his lock, not yet committed.
    const save = await database.connect("admin");
    let assigning: Promise<string> | undefined;
    try {
      await save.query("begin");
      await save.query("select weft.notification_person_lock($1, $2)", [company, luca.id]);
      await save.query("update weft.notification_preferences set email = false where person = $1", [
        luca.id,
      ]);
      assigning = assign(owner, paolo, luca, "Durante il salvataggio");
      expect(await within(assigning)).toBe("waiting");
      await save.query("commit");
      await assigning;
    } finally {
      await save.end();
    }
    expect(await stored(luca)).toMatchObject([{ in_bell: true, emailed: false }]);
    expect(await emails(luca)).toEqual([]);
  });
  it("saves nothing for a session closed while the save waited for the lock", async () => {
    await reset(luca);
    await choose(luca, true, true);
    const again = await actor(luca.id);
    const holder = await database.connect("admin");
    try {
      await holder.query("begin");
      await holder.query("select weft.notification_person_lock($1, $2)", [company, luca.id]);
      const saving = choose(again, true, false).then(
        () => "saved",
        (error: unknown) => error,
      );
      expect(await within(saving)).toBe("waiting");
      // Luca signs that session out while the save waits.
      await admin.query("update weft_auth.sessions set expires_at = now() where token = $1", [
        again.credential.session,
      ]);
      await holder.query("commit");
      expect(await saving).toMatchObject({ code: "42501" });
    } finally {
      await holder.end();
    }
    expect(await readNotificationPreferences(business, company, luca)).toMatchObject({
      kinds: [NEW_CONTACT_OFF, { email: true }],
    });
    await choose(luca, true, false);
  });
});

describe("the check before an email", () => {
  /** Luca has email on, and one email is queued for a task on Paolo. */
  async function queued(title: string) {
    await reset(luca);
    await choose(luca, true, true, "it");
    await assign(owner, paolo, luca, title);
    const [email] = await emails(luca);
    if (email === undefined) throw new Error("no email was queued");
    return email.id;
  }

  afterAll(async () => {
    await choose(luca, true, false);
  });

  it("makes an opt-out saved between the check and the hand-over to the driver wait for that hand-over", async () => {
    await queued("Durante l'invio");
    const paused = pause();
    const order: string[] = [];
    // The worker has checked, and pauses before it starts the driver.
    const delivering = deliverNext(undefined, {
      afterPrepare: paused.hold,
      send: async () => {
        order.push("send");
      },
    });
    await paused.reached;
    const saving = choose(luca, true, false).then(() => {
      order.push("saved");
    });
    try {
      expect(await within(saving)).toBe("waiting");
    } finally {
      paused.resume();
    }
    const { state, sent } = await delivering;
    await saving;
    // The email was allowed before the save: it went, and the save answered after it.
    expect(state).toBe("sent");
    expect(sent).toHaveLength(1);
    expect(order).toEqual(["send", "saved"]);
  });

  it("makes a change of access asked between the check and the hand-over to the driver wait for that hand-over", async () => {
    await queued("Revoca durante l'invio");
    const paused = pause();
    const order: string[] = [];
    const delivering = deliverNext(undefined, {
      afterPrepare: paused.hold,
      send: async () => {
        order.push("send");
      },
    });
    await paused.reached;
    const moving = setPersonSites(business, company, owner, luca.id, [milano]).then(() => {
      order.push("moved");
    });
    try {
      expect(await within(moving)).toBe("waiting");
      paused.resume();
      expect((await delivering).state).toBe("sent");
      await moving;
      expect(order).toEqual(["send", "moved"]);
    } finally {
      paused.resume();
      await delivering.catch(() => undefined);
      await moving.catch(() => undefined);
      await setPersonSites(business, company, owner, luca.id, [torino]);
    }
  });

  it("holds no lock during the SMTP exchange: two emails for Luca go at once while a task is written and a choice saved", async () => {
    await queued("Primo invio");
    await assign(owner, paolo, luca, "Secondo invio");
    expect(await emails(luca)).toHaveLength(2);
    // Two relays that answer only when the test lets them, as two workers.
    const first = pause();
    const second = pause();
    const one = deliverNext(undefined, { send: first.hold });
    await first.reached;
    const two = deliverNext(undefined, { send: second.hold });
    try {
      // The second email reached its relay while the first one is still being sent.
      expect(await within(second.reached, 3_000)).toBe("settled");
      // A task written for Luca and a save of his choices answer meanwhile, at once.
      const began = performance.now();
      const writing = Promise.all([
        assign(owner, paolo, luca, "Scritto durante gli invii"),
        choose(luca, true, true, "it"),
      ]);
      expect(await within(writing, 2_000)).toBe("settled");
      await writing;
      expect(performance.now() - began).toBeLessThan(2_000);
    } finally {
      first.resume();
      second.resume();
    }
    const delivered = await Promise.all([one, two]);
    expect(delivered.map((result) => result.state)).toEqual(["sent", "sent"]);
    expect(delivered.flatMap((result) => result.sent.map((mail) => mail.to))).toEqual([
      "luca@example.test",
      "luca@example.test",
    ]);
  });

  it("waits 2 seconds at most for the person's lock before an email, then sends nothing", async () => {
    await queued("Lucchetto occupato");
    const holder = await database.connect("admin");
    try {
      await holder.query("begin");
      await holder.query("select weft.notification_person_lock($1, $2)", [company, luca.id]);
      const began = performance.now();
      const delivering = deliverNext();
      expect(await within(delivering, 6_000)).toBe("settled");
      const waited = performance.now() - began;
      expect(await delivering).toEqual({ state: "failed", sent: [] });
      expect(waited).toBeGreaterThanOrEqual(1_900);
      expect(waited).toBeLessThan(4_000);
    } finally {
      await holder.query("rollback");
      await holder.end();
    }
    // Failed, never sent again.
    expect(await deliverNext()).toEqual({ state: "none", sent: [] });
  });

  it("keeps a notification from retention from the check until the email is handed to the driver", async () => {
    await queued("Scade durante il controllo");
    await admin.query(
      "update weft.notifications set created_at = now() - interval '91 days' where recipient = $1",
      [luca.id],
    );
    const paused = pause();
    const delivering = deliverNext(undefined, { afterPrepare: paused.hold });
    try {
      await paused.reached;
      // Checked and about to be handed over: retention skips it.
      await sweepNotifications(jobs, company);
      expect(await stored(luca)).toHaveLength(1);
    } finally {
      paused.resume();
    }
    const { state, sent } = await delivering;
    expect(state).toBe("sent");
    expect(sent).toHaveLength(1);
    // Handed over: now it goes.
    await sweepNotifications(jobs, company);
    expect(await stored(luca)).toEqual([]);
  });

  /** Claims the next effect for `who`, as the delivery's first step does. */
  async function claim(who: string) {
    return withCompany(jobs, company, async (client) => {
      const result = await client.query<{ id: string; claim_token: string }>(
        "select id, claim_token from weft.claim_effect($1, 30)",
        [who],
      );
      return result.rows[0];
    });
  }

  const target = (id: string, who: string, token: string) =>
    withCompany(jobs, company, async (client) => {
      const result = await client.query(
        "select address, locale, notification from weft.notification_mail_target($1, $2, $3)",
        [id, who, token],
      );
      return result.rows;
    });

  it("answers only the claim that holds the effect now, as the fencing of S04", async () => {
    const id = await queued("Solo con la lease");
    const claimed = await claim("worker-a");
    expect(claimed?.id).toBe(id);
    const token = claimed?.claim_token ?? "";
    expect(await target(id, "worker-a", token)).toEqual([
      { address: "luca@example.test", locale: "it", notification: (await stored(luca))[0]?.id },
    ]);
    // Another owner, or another token: nothing.
    expect(await target(id, "worker-b", token)).toEqual([]);
    expect(await target(id, "worker-a", randomUUID())).toEqual([]);
    // The lease has expired: nothing, though the row is still sending.
    await admin.query(
      "update weft.external_effects set lease_expires_at = now() - interval '1 second' where id = $1",
      [id],
    );
    expect(await target(id, "worker-a", token)).toEqual([]);
  });

  it("answers nothing to a claim lost while it waited for the person's lock", async () => {
    const id = await queued("Lease persa in attesa");
    const claimed = await claim("worker-a");
    const token = claimed?.claim_token ?? "";
    const holder = await database.connect("admin");
    try {
      await holder.query("begin");
      await holder.query("select weft.notification_person_lock($1, $2)", [company, luca.id]);
      const asking = target(id, "worker-a", token);
      expect(await within(asking)).toBe("waiting");
      // A sweep took the claim meanwhile, and another worker claimed it again.
      await admin.query(
        "update weft.external_effects set claim_token = gen_random_uuid(), lease_owner = 'worker-b' where id = $1",
        [id],
      );
      await holder.query("commit");
      expect(await asking).toEqual([]);
    } finally {
      await holder.end();
    }
  });

  it("answers nothing to a claim whose lease ended while it waited for the notification's row", async () => {
    const id = await queued("Lease scaduta sulla riga");
    const claimed = await claim("worker-a");
    const token = claimed?.claim_token ?? "";
    const [notice] = await stored(luca);
    const retention = await database.connect("admin");
    try {
      // Retention holds the notification's row, as its sweep does, and will roll back.
      await retention.query("begin");
      await retention.query("select 1 from weft.notifications where id = $1 for update", [
        notice?.id,
      ]);
      const asking = target(id, "worker-a", token);
      expect(await within(asking)).toBe("waiting");
      // The lease ends while the check waits; the row itself does not change.
      await admin.query(
        "update weft.external_effects set lease_expires_at = now() - interval '1 second' where id = $1",
        [id],
      );
      await retention.query("rollback");
      expect(await asking).toEqual([]);
    } finally {
      await retention.end();
    }
  });

  it("asks on the delivery's own connection: a pool of one connection sends", async () => {
    await queued("Un solo collegamento");
    const one = new pg.Pool({
      connectionString: database.urlFor(JOBS_ROLE),
      max: 1,
      connectionTimeoutMillis: 1_000,
    });
    try {
      const { state, sent } = await deliverNext(undefined, { pool: one });
      expect(state).toBe("sent");
      expect(sent.map((mail) => mail.to)).toEqual(["luca@example.test"]);
    } finally {
      await one.end();
    }
  });
});

describe("open, merge and undo", () => {
  it("answers no contact the person cannot read when a merge commits while Open waits", async () => {
    await reset(luca);
    const task = await assign(owner, paolo, luca, "Durante la fusione");
    const [notice] = await stored(luca);
    const merge = await database.connect("admin");
    try {
      await merge.query("begin");
      // As a merge into Anna (Milano) does: the task moves to her, uncommitted.
      await merge.query("select 1 from weft.notifications where id = $1 for update", [notice?.id]);
      await merge.query("update weft.activities set contact_id = $2 where id = $1", [task, anna]);
      const opening = openNotification(business, company, luca, notice?.id);
      expect(await within(opening)).toBe("waiting");
      await merge.query("commit");
      // Neither Anna's id nor a read mark: the task is no longer Luca's to read.
      expect(await opening).toBeNull();
    } finally {
      await merge.end();
    }
    expect((await stored(luca))[0]?.read).toBe(false);
    await admin.query("update weft.activities set contact_id = $2 where id = $1", [task, paolo]);
    expect(await openNotification(business, company, luca, notice?.id)).toBe(paolo);
  });

  it("refuses an Open whose session closed while it waited for the task", async () => {
    await reset(luca);
    const task = await assign(owner, paolo, luca, "Sessione chiusa in attesa");
    const [notice] = await stored(luca);
    const again = await actor(luca.id);
    const writer = await database.connect("admin");
    try {
      await writer.query("begin");
      // A write holds the task's row, as a reassignment does.
      await writer.query("select 1 from weft.activities where id = $1 for update", [task]);
      const opening = openNotification(business, company, again, notice?.id).then(
        (contact) => contact,
        (error: unknown) => error,
      );
      expect(await within(opening)).toBe("waiting");
      // Luca signs that session out while Open waits.
      await admin.query("update weft_auth.sessions set expires_at = now() where token = $1", [
        again.credential.session,
      ]);
      await writer.query("commit");
      expect(await opening).toMatchObject({ code: "42501" });
    } finally {
      await writer.end();
    }
    expect((await stored(luca))[0]?.read).toBe(false);
  });

  it("answers at once, as for a missing id, an Open of a notice the person no longer reads, while its task is locked", async () => {
    await reset(luca);
    const task = await assign(owner, paolo, luca, "Già invisibile");
    const [notice] = await stored(luca);
    await setPersonSites(business, company, owner, luca.id, [milano]);
    const writer = await database.connect("admin");
    try {
      await writer.query("begin");
      await writer.query("select 1 from weft.activities where id = $1 for update", [task]);
      for (const id of [randomUUID(), notice?.id]) {
        const opening = openNotification(business, company, luca, id);
        expect(await within(opening)).toBe("settled");
        expect(await opening).toBeNull();
      }
    } finally {
      await writer.query("rollback");
      await writer.end();
      await setPersonSites(business, company, owner, luca.id, [torino]);
    }
    expect((await stored(luca))[0]?.read).toBe(false);
  });

  it("hides a notice while its contact is merged into one the person cannot read, and shows it again on the undo", async () => {
    await reset(luca);
    await choose(luca, true, true);
    const second = await createContact(business, company, luca, {
      kind: "person",
      name: "Paolo Secondo",
      siteId: torino,
    });
    await assign(owner, second, luca, "Prima della fusione");
    const [notice] = await stored(luca);
    // Marco merges it into Anna (Milano): Luca reads the source, not the target.
    await mergeContacts(business, company, owner, anna, second);
    try {
      expect(await readUnreadNotificationCount(business, company, luca)).toBe(0);
      expect((await readNotifications(business, company, luca)).rows).toEqual([]);
      expect(await readNotification(business, company, luca, notice?.id)).toBeNull();
      expect(await openNotification(business, company, luca, notice?.id)).toBeNull();
      expect(await deliverNext()).toEqual({ state: "failed", sent: [] });
    } finally {
      await unmergeContacts(business, company, owner, anna, second);
    }
    // Undone: the notice is back as it was, unread, and opens on the source.
    expect(await readUnreadNotificationCount(business, company, luca)).toBe(1);
    expect(await openNotification(business, company, luca, notice?.id)).toBe(second);
    expect((await stored(luca)).map((row) => row.read)).toEqual([true]);
    await choose(luca, true, false);
  });

  it("notifies only whoever holds the task through an undo and its undo, neither the actor", async () => {
    await reset(luca);
    await reset(giulia);
    await choose(luca, true, true);
    await choose(giulia, true, true);
    // Giulia manages Torino too, for this test: she reads Paolo, as Luca does.
    const roles = await readRoles(business, company, owner);
    const role = (key: string) => roles.find((found) => found.readyKey === key)?.id ?? "";
    await setPersonRoles(business, company, owner, giulia.id, [
      role("sales"),
      role("site_manager"),
    ]);
    await setPersonSites(business, company, owner, giulia.id, [milano, torino]);
    try {
      const task = await assign(owner, paolo, luca, "Avanti e indietro");
      const [first] = await stored(luca);
      await markNotificationRead(business, company, luca, first?.id);
      await changeContactTask(business, company, owner, paolo, {
        operation: "reassign",
        task,
        revision: task,
        assignee: giulia.id,
      });
      expect(await stored(luca)).toEqual([]);
      expect(await stored(giulia)).toMatchObject([{ subject_id: task, read: false }]);
      expect((await effects()).length).toBe(2);

      const undoLatest = async () => {
        const history = await readRecordHistory(business, company, owner, "contact", paolo);
        const fact = history?.rows.find((row) => row.action === "core.contact.task_changed");
        if (fact === undefined) throw new Error("the change is not in the history");
        await undoHistory(business, company, owner, "contact", paolo, fact.id);
      };
      // Marco undoes the reassignment: Luca holds it again, with a new unread notice.
      await undoLatest();
      expect(await stored(giulia)).toEqual([]);
      expect(await stored(luca)).toMatchObject([
        { subject_id: task, actor: owner.id, read: false },
      ]);
      expect(await readUnreadNotificationCount(business, company, luca)).toBe(1);
      expect(await readUnreadNotificationCount(business, company, giulia)).toBe(0);
      expect((await emails(luca)).length).toBe(1);
      // And undoes the undo: Giulia holds it again; Luca's notice goes.
      await undoLatest();
      expect(await stored(luca)).toEqual([]);
      expect(await stored(giulia)).toMatchObject([
        { subject_id: task, actor: owner.id, read: false },
      ]);
      expect(await readUnreadNotificationCount(business, company, luca)).toBe(0);
      expect(await readUnreadNotificationCount(business, company, giulia)).toBe(1);
      expect((await emails(giulia)).length).toBe(1);
      // Four emails were queued, one per holder each time; Marco has none.
      expect((await effects()).length).toBe(4);
      expect(await stored(owner)).toEqual([]);
    } finally {
      await setPersonSites(business, company, owner, giulia.id, [milano]);
      await setPersonRoles(business, company, owner, giulia.id, [role("sales")]);
      await reset(giulia);
      await choose(luca, true, false);
    }
  });
});

describe("a form sent twice", () => {
  it("makes two tasks and two emails, however alike the two tasks are", async () => {
    await reset(luca);
    await choose(luca, true, true);
    // The same form, sent again after its answer was lost.
    for (let index = 0; index < 2; index += 1) {
      await addContactActivity(business, company, owner, paolo, {
        kind: "task",
        title: "Inviato due volte",
        localTime: `${DAY}T11:00`,
        assignee: luca.id,
      });
    }
    // Two tasks, two notices, two emails: no likeness of the data drops one.
    // A stable key of the request is S18's (wiki/decisions.md).
    expect((await stored(luca)).map((row) => row.emailed)).toEqual([true, true]);
    expect(await emails(luca)).toHaveLength(2);
    expect((await deliverNext()).state).toBe("sent");
    expect((await deliverNext()).state).toBe("sent");
    await choose(luca, true, false);
  });
});

describe("limits", () => {
  it("queues at most the hourly emails per person, and removing a task frees none", async () => {
    await reset(luca);
    await choose(luca, true, true);
    const tasks: string[] = [];
    for (let index = 1; index <= NOTIFICATION_LIMITS.emailsPerHour; index += 1) {
      tasks.push(await assign(owner, paolo, luca, `Email ${index}`));
    }
    expect((await effects()).length).toBe(NOTIFICATION_LIMITS.emailsPerHour);
    // One past the limit: in the bell, no email.
    await assign(owner, paolo, luca, "Oltre il limite");
    expect((await effects()).length).toBe(NOTIFICATION_LIMITS.emailsPerHour);
    const rows = await stored(luca);
    expect(rows.length).toBe(NOTIFICATION_LIMITS.emailsPerHour + 1);
    expect(rows.at(-1)).toMatchObject({ in_bell: true, emailed: false });

    await changeContactTask(business, company, owner, paolo, {
      operation: "delete",
      task: tasks[0] ?? "",
      revision: tasks[0] ?? "",
    });
    await assign(owner, paolo, luca, "Dopo la cancellazione");
    expect((await effects()).length).toBe(NOTIFICATION_LIMITS.emailsPerHour);

    // An hour later there is room again.
    await admin.query(
      "update weft.notification_mail_sent set sent_at = sent_at - interval '61 minutes' where recipient = $1",
      [luca.id],
    );
    await assign(owner, paolo, luca, "Un'ora dopo");
    expect((await effects()).length).toBe(NOTIFICATION_LIMITS.emailsPerHour + 1);
    await choose(luca, true, false);
  });

  it("keeps at most the stored limit per person, the oldest going first", async () => {
    await reset(luca);
    const task = await assign(owner, paolo, luca, "Archivio");
    await admin.query(
      `insert into weft.notifications (company_id, id, recipient, kind, subject_id, actor, created_at, in_bell, emailed)
       select $1, gen_random_uuid(), $2, 'task_assigned', $3, $4, now() - make_interval(hours => g), true, false
         from generate_series(1, $5::int) g`,
      [company, luca.id, task, owner.id, NOTIFICATION_LIMITS.stored - 2],
    );
    await assign(owner, paolo, luca, "Al limite");
    expect((await stored(luca)).length).toBe(NOTIFICATION_LIMITS.stored);
    const oldest = (await stored(luca))[0]?.id;
    await assign(owner, paolo, luca, "Oltre");
    const rows = await stored(luca);
    expect(rows.length).toBe(NOTIFICATION_LIMITS.stored);
    expect(rows.map((row) => row.id)).not.toContain(oldest);
    expect(await readUnreadNotificationCount(business, company, luca)).toBe(
      NOTIFICATION_LIMITS.stored,
    );
  });
});

describe("retention", () => {
  it("removes old and read notifications in bounded batches through the jobs pass", async () => {
    await reset(luca);
    const task = await assign(owner, paolo, luca, "Recente");
    const insert = (count: number, created: string, read: string | null) =>
      admin.query(
        `insert into weft.notifications (company_id, id, recipient, kind, subject_id, actor, created_at, read_at, in_bell, emailed)
         select $1, gen_random_uuid(), $2, 'task_assigned', $3, $4, now() - $5::interval,
                case when $6::interval is null then null else now() - $6::interval end, true, false
           from generate_series(1, $7::int)`,
        [company, luca.id, task, owner.id, created, read, count],
      );
    await insert(NOTIFICATION_LIMITS.sweepBatch + 20, "91 days", null);
    await insert(5, "40 days", "31 days");
    await insert(3, "40 days", "29 days");
    expect((await stored(luca)).length).toBe(1 + NOTIFICATION_LIMITS.sweepBatch + 20 + 5 + 3);

    // One row another transaction holds is skipped, and the rest go.
    const holder = await database.connect("admin");
    await holder.query("begin");
    await holder.query(
      `select id from weft.notifications where recipient = $1 and created_at < now() - interval '90 days'
        order by created_at limit 1 for update`,
      [luca.id],
    );
    expect(await sweepNotifications(jobs, company)).toBe(NOTIFICATION_LIMITS.sweepBatch);
    await runOnce(jobs, company);
    await holder.query("rollback");
    await holder.end();
    expect((await stored(luca)).length).toBe(1 + 1 + 3);
    expect(await sweepNotifications(jobs, company)).toBe(1);
    expect((await stored(luca)).length).toBe(1 + 3);
    expect(await sweepNotifications(jobs, company)).toBe(0);
  });

  it("runs from the retain command with no mail setting, and never sends what it unlinked", async () => {
    await reset(luca);
    await choose(luca, true, true);
    await assign(owner, paolo, luca, "Vecchio con email");
    const [old] = await emails(luca);
    await admin.query(
      "update weft.notifications set created_at = now() - interval '91 days' where recipient = $1",
      [luca.id],
    );
    const root = await mkdtemp(join(tmpdir(), "weft-retain-"));
    try {
      // The environment of a server with mail off: no SMTP, no base URL, no secret.
      await promisify(execFile)(process.execPath, ["src/cli.ts", "retain", "--once"], {
        cwd: fileURLToPath(new URL("../..", import.meta.url)),
        env: {
          PATH: process.env.PATH ?? "",
          WEFT_JOBS_DATABASE_URL: database.urlFor(JOBS_ROLE),
          WEFT_COMPANY_ID: company,
          WEFT_FILE_ROOT: root,
        },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
    expect(await stored(luca)).toEqual([]);
    // The link went with it; the effect stays, and nothing is ever sent for it.
    const links = await admin.query("select 1 from weft.notification_emails where id = $1", [
      old?.id,
    ]);
    expect(links.rows).toEqual([]);
    expect(await effects()).toEqual([{ id: old?.id, state: "pending" }]);
    expect(await deliverNext()).toEqual({ state: "failed", sent: [] });
    expect(await deliverNext()).toEqual({ state: "none", sent: [] });
    await choose(luca, true, false);
  });

  it("removes the hourly email counts older than an hour", async () => {
    await admin.query(
      `insert into weft.notification_mail_sent (company_id, id, recipient, sent_at)
       select $1, gen_random_uuid(), $2, now() - interval '2 hours' from generate_series(1, 3)`,
      [company, giulia.id],
    );
    await sweepNotifications(jobs, company);
    const left = await admin.query(
      "select count(*)::int as n from weft.notification_mail_sent where recipient = $1",
      [giulia.id],
    );
    expect(left.rows).toEqual([{ n: 0 }]);
  });
});

describe("preferences and access", () => {
  it("lets a person change only their own choices, an owner included", async () => {
    await reset(luca);
    await reset(owner);
    await choose(owner, false, true, "it");
    expect(await readNotificationPreferences(business, company, luca)).toEqual({
      kinds: [NEW_CONTACT_OFF, { kind: "task_assigned", inApp: true, email: false }],
      locale: null,
      mail: null,
    });
    const rows = await admin.query(
      "select person, in_app, email, locale from weft.notification_preferences order by person",
    );
    expect(rows.rows).toEqual([{ person: owner.id, in_app: false, email: true, locale: "it" }]);
  });

  it("refuses an unknown choice at the code and at the database", async () => {
    await expect(
      setNotificationPreferences(business, company, luca, {
        kind: "task_assigned",
        inApp: true,
        email: true,
        locale: "fr" as "en",
      }),
    ).rejects.toBeInstanceOf(NotificationInputError);
    for (const values of [
      ["other", true, true, "en"],
      ["task_assigned", null, true, "en"],
      ["task_assigned", true, true, "de"],
    ]) {
      const error = await asViewer(business, company, luca, (client) =>
        client.query("select weft.notification_preferences_set($1, $2, $3, $4)", values),
      ).catch((caught: unknown) => caught);
      expect(error).toMatchObject({ code: "22023" });
    }
  });

  it("gives the roles no table and no function beyond their own", async () => {
    for (const [role, pool] of [
      [BUSINESS_ROLE, business],
      [JOBS_ROLE, jobs],
      [RUNTIME_ROLE, runtime],
    ] as const) {
      for (const table of [
        "weft.notifications",
        "weft.notification_preferences",
        "weft.notification_mail_sent",
        "weft.notification_emails",
      ]) {
        const error = await withCompany(pool, company, (client) =>
          client.query(`select 1 from ${table} limit 1`),
        ).catch((caught: unknown) => caught);
        expect(error, `${role} ${table}`).toMatchObject({ code: "42501" });
      }
      const error = await withCompany(pool, company, (client) =>
        client.query("select weft.notify_task_assigned(null::weft.activities, null)"),
      ).catch((caught: unknown) => caught);
      expect(error, role).toMatchObject({ code: "42501" });
    }
    const swept = await withCompany(business, company, (client) =>
      client.query("select weft.sweep_notifications()"),
    ).catch((caught: unknown) => caught);
    expect(swept).toMatchObject({ code: "42501" });
    for (const pool of [business, runtime]) {
      const target = await withCompany(pool, company, (client) =>
        client.query("select * from weft.notification_mail_target($1, $2, $3)", [
          randomUUID(),
          "notifications-test",
          randomUUID(),
        ]),
      ).catch((caught: unknown) => caught);
      expect(target).toMatchObject({ code: "42501" });
    }
    // Every function of the person needs the person's proved session.
    const unproved = await withCompany(business, company, (client) =>
      client.query("select weft.notification_unread_count()"),
    ).catch((caught: unknown) => caught);
    expect(unproved).toBeInstanceOf(Error);
  });
});
