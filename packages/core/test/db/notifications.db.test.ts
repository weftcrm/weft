// SPDX-License-Identifier: AGPL-3.0-only
// Notifications on PostgreSQL (slice S24). Marco assigns Luca a task on Paolo
// (Torino): Luca sees it in the bell, and gets one email through the outbox
// only when he turned email on. Giulia assigns Luca a task on Anna (Milano),
// whom Luca cannot read: nothing is made. Each person reads and changes only
// their own notifications and choices.
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadShippedMigrations, migrate } from "../../src/admin.ts";
import { asViewer } from "../../src/contacts.ts";
import {
  addContactActivity,
  BUSINESS_ROLE,
  changeContactTask,
  createContact,
  createOwner,
  createPerson,
  createSite,
  INTENDED_GRANTS,
  issueInstallCode,
  JOBS_ROLE,
  MIGRATOR_ROLE,
  markAllNotificationsRead,
  markNotificationRead,
  NOTIFICATION_LIMITS,
  NotificationInputError,
  notificationsAvailable,
  openNotification,
  type PersonActor,
  RUNTIME_ROLE,
  readNotificationPreferences,
  readNotifications,
  readRoles,
  readUnreadNotificationCount,
  runOnce,
  runtimeConnectionProblems,
  sessionGrants,
  setNotificationPreferences,
  setPersonRoles,
  setPersonSites,
  sweepNotifications,
  withCompany,
} from "../../src/index.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";

const company = randomUUID();
const passwordHash = async () => "hash-of-a-fixture-password";
let database: TestDatabase;
let runtime: pg.Pool;
let business: pg.Pool;
let jobs: pg.Pool;
let admin: pg.Client;
let owner: PersonActor;
let giulia: PersonActor;
let luca: PersonActor;
let milano: string;
let torino: string;
let anna: string;
let paolo: string;

/** The grants S24 adds; an S23 process does not know them. */
const S24_GRANTS: Record<string, readonly string[]> = {
  [BUSINESS_ROLE]: [
    "function weft.notifications_for(p_after uuid): EXECUTE",
    "function weft.notification_unread_count(): EXECUTE",
    "function weft.notification_open(p_id uuid): EXECUTE",
    "function weft.notification_mark_read(p_id uuid): EXECUTE",
    "function weft.notifications_mark_all_read(): EXECUTE",
    "function weft.notification_preferences_for(): EXECUTE",
    "function weft.notification_preferences_set(p_kind text, p_in_app boolean, p_email boolean, p_locale text): EXECUTE",
  ],
  [JOBS_ROLE]: ["function weft.sweep_notifications(): EXECUTE"],
  [RUNTIME_ROLE]: [],
};

async function actor(id: string): Promise<PersonActor> {
  return { kind: "user", id, session: await openFullSession(database, id) };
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
  async function salesperson(name: string, siteId: string): Promise<PersonActor> {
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

async function assign(by: PersonActor, contact: string, to: PersonActor, title: string) {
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

async function stored(person: PersonActor) {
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

async function emails(person: PersonActor) {
  const result = await admin.query<{ effect_key: string; payload: Record<string, unknown> }>(
    `select e.effect_key, e.payload from weft.external_effects e
      join weft_auth.users u on u.email = e.payload ->> 'to'
      where e.effect_key like 'mail.notification.%' and u.id = $1
      order by e.created_at, e.id`,
    [person.id],
  );
  return result.rows;
}

const choose = (person: PersonActor, inApp: boolean, email: boolean, locale: "en" | "it" = "en") =>
  setNotificationPreferences(business, company, person, {
    kind: "task_assigned",
    inApp,
    email,
    locale,
  });

async function reset(person: PersonActor) {
  await admin.query("delete from weft.notifications where recipient = $1", [person.id]);
  await admin.query("delete from weft.notification_mail_sent where recipient = $1", [person.id]);
  await admin.query("delete from weft.notification_preferences where person = $1", [person.id]);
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
      const added = S24_GRANTS[role] ?? [];
      expect(held, role).toEqual(
        [...(INTENDED_GRANTS[role] ?? [])].filter((grant) => !added.includes(grant)).sort(),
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
    expect(await triggers()).toEqual(["activities_forget_notifications", "activities_notify"]);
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
    expect(defaults.rows).toEqual([{ kind: "task_assigned", in_app: true, email: false }]);
    expect(await readNotificationPreferences(business, company, luca)).toEqual({
      kinds: [{ kind: "task_assigned", inApp: true, email: false }],
      locale: null,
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
          available: true,
          title: "Preparare il preventivo",
          contactId: paolo,
          contactName: "Paolo Bianchi",
          actorName: "Marco",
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
      kinds: [{ kind: "task_assigned", inApp: true, email: true }],
      locale: "it",
    });
    await assign(owner, paolo, luca, "Telefonare al fornitore");
    const [row] = await stored(luca);
    expect(row).toMatchObject({ in_bell: true, emailed: true });
    const queued = await emails(luca);
    expect(queued).toEqual([
      {
        effect_key: `mail.notification.${row?.id}`,
        payload: {
          kind: "mail",
          template: "notification",
          event: "task_assigned",
          to: "luca@example.test",
          locale: "it",
          notification: row?.id,
        },
      },
    ]);
    const text = JSON.stringify(queued);
    for (const value of ["Telefonare", "Paolo", "Bianchi", "Marco", paolo]) {
      expect(text).not.toContain(value);
    }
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
    expect((await emails(luca)).map((email) => email.payload.locale)).toEqual(["en"]);
    // The link of the email opens it, and marks it read.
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

  it("notifies a reassignment, and not the person who undoes it", async () => {
    await reset(luca);
    await reset(owner);
    const task = await assign(owner, paolo, owner, "Da riassegnare");
    expect(await stored(owner)).toEqual([]);
    const reassigned = await changeContactTask(business, company, owner, paolo, {
      operation: "reassign",
      task,
      revision: task,
      assignee: luca.id,
    });
    expect((await stored(luca)).map((row) => row.subject_id)).toEqual([task]);
    await changeContactTask(business, company, owner, paolo, {
      operation: "undo",
      revision: reassigned,
    });
    expect(await stored(owner)).toEqual([]);
    expect((await stored(luca)).length).toBe(1);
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
    await assign(owner, paolo, luca, "Controllare il contratto");
    const [row] = await stored(luca);
    await setPersonSites(business, company, owner, luca.id, [milano]);
    try {
      const page = await readNotifications(business, company, luca);
      expect(page.rows).toEqual([
        {
          id: row?.id,
          kind: "task_assigned",
          createdAt: page.rows[0]?.createdAt,
          read: false,
          available: false,
        },
      ]);
      expect(JSON.stringify(page)).not.toContain("Controllare");
      expect(page.unread).toBe(0);
      expect(await readUnreadNotificationCount(business, company, luca)).toBe(0);
      // Hidden and missing answer the same.
      expect(await openNotification(business, company, luca, row?.id)).toBeNull();
      expect(await openNotification(business, company, luca, randomUUID())).toBeNull();
      expect(await openNotification(business, company, luca, "not-an-id")).toBeNull();
    } finally {
      await setPersonSites(business, company, owner, luca.id, [torino]);
    }
    expect(await readUnreadNotificationCount(business, company, luca)).toBe(0);
    expect((await readNotifications(business, company, luca)).rows[0]).toMatchObject({
      available: true,
      read: true,
    });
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

describe("limits", () => {
  it("queues at most the hourly emails per person, and removing a task frees none", async () => {
    await reset(luca);
    await choose(luca, true, true);
    const tasks: string[] = [];
    for (let index = 1; index <= NOTIFICATION_LIMITS.emailsPerHour; index += 1) {
      tasks.push(await assign(owner, paolo, luca, `Email ${index}`));
    }
    expect((await emails(luca)).length).toBe(NOTIFICATION_LIMITS.emailsPerHour);
    // One past the limit: in the bell, no email.
    await assign(owner, paolo, luca, "Oltre il limite");
    expect((await emails(luca)).length).toBe(NOTIFICATION_LIMITS.emailsPerHour);
    const rows = await stored(luca);
    expect(rows.length).toBe(NOTIFICATION_LIMITS.emailsPerHour + 1);
    expect(rows.at(-1)).toMatchObject({ in_bell: true, emailed: false });

    await changeContactTask(business, company, owner, paolo, {
      operation: "delete",
      task: tasks[0] ?? "",
      revision: tasks[0] ?? "",
    });
    await assign(owner, paolo, luca, "Dopo la cancellazione");
    expect((await emails(luca)).length).toBe(NOTIFICATION_LIMITS.emailsPerHour);

    // An hour later there is room again.
    await admin.query(
      "update weft.notification_mail_sent set sent_at = sent_at - interval '61 minutes' where recipient = $1",
      [luca.id],
    );
    await assign(owner, paolo, luca, "Un'ora dopo");
    expect((await emails(luca)).length).toBe(NOTIFICATION_LIMITS.emailsPerHour + 1);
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
      kinds: [{ kind: "task_assigned", inApp: true, email: false }],
      locale: null,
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
    // Every function of the person needs the person's proved session.
    const unproved = await withCompany(business, company, (client) =>
      client.query("select weft.notification_unread_count()"),
    ).catch((caught: unknown) => caught);
    expect(unproved).toBeInstanceOf(Error);
  });
});
