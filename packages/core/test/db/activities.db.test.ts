// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { loadShippedMigrations, migrate } from "../../src/admin.ts";
import {
  ActionDeniedError,
  ActivityInputError,
  addContactActivity,
  BUSINESS_ROLE,
  createContact,
  createOwner,
  createPerson,
  createSite,
  issueInstallCode,
  JOBS_ROLE,
  MIGRATOR_ROLE,
  mergeContacts,
  type PersonActor,
  RUNTIME_ROLE,
  readAgenda,
  readContactActivities,
  readContactRelations,
  readRoles,
  setPersonRoles,
  setPersonSites,
  unmergeContacts,
  withCompany,
} from "../../src/index.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";

const company = randomUUID();
const passwordHash = async () => "hash-of-a-fixture-password";
let database: TestDatabase;
let runtime: pg.Pool;
let business: pg.Pool;
let admin: pg.Client;
let owner: PersonActor;
let giulia: PersonActor;
let luca: PersonActor;
let milano: string;
let torino: string;
let anna: string;
let paolo: string;
let salesRole: string;

async function actor(id: string): Promise<PersonActor> {
  return { kind: "user", id, session: await openFullSession(database, id) };
}

beforeAll(async () => {
  database = await createTestDatabase({ migrate: false });
  const migrator = await database.connect(MIGRATOR_ROLE);
  const migrations = await loadShippedMigrations();
  await migrate(migrator, migrations.slice(0, 18));
  runtime = new pg.Pool({ connectionString: database.urlFor(RUNTIME_ROLE) });
  business = new pg.Pool({ connectionString: database.urlFor(BUSINESS_ROLE) });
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
  salesRole = sales.id;
  async function salesperson(name: string, siteId: string): Promise<PersonActor> {
    const id = await createPerson(
      business,
      company,
      owner,
      { name, email: `${name.toLowerCase()}@example.test` },
      passwordHash,
    );
    await setPersonRoles(business, company, owner, id, [salesRole]);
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
  await migrate(migrator, migrations);
});

afterAll(async () => {
  await admin?.end();
  await business?.end();
  await runtime?.end();
  await database?.drop();
});

const DAY = "2030-05-08";
const LOCAL = `${DAY}T10:00`;
const call = { kind: "call", title: "Richiamare Anna", localTime: LOCAL, assignee: null } as const;

const activities = (viewer: PersonActor, contact: string) =>
  readContactActivities(business, company, viewer, contact);
const agenda = (viewer: PersonActor, day = DAY) => readAgenda(business, company, viewer, day);

it("hides activities and assigned tasks from a reader at the other site", async () => {
  await addContactActivity(business, company, giulia, anna, call);
  await addContactActivity(business, company, giulia, anna, {
    kind: "task",
    title: "Preparare il riepilogo",
    localTime: `${DAY}T11:00`,
    assignee: luca.id,
  });
  const result = await activities(giulia, anna);
  const rows = result?.rows ?? [];
  const task = {
    id: rows[0]?.id,
    contactId: anna,
    contactName: "Anna Bianchi",
    kind: "task",
    title: "Preparare il riepilogo",
    assigneeName: "Luca",
    localTime: `${DAY}T11:00`,
    startsAt: `${DAY}T09:00:00Z`,
    timeZone: "Europe/Rome",
  };
  const expectedCall = {
    id: rows[1]?.id,
    contactId: anna,
    contactName: "Anna Bianchi",
    kind: "call",
    title: "Richiamare Anna",
    assigneeName: "Giulia",
    localTime: LOCAL,
    startsAt: `${DAY}T08:00:00Z`,
    timeZone: "Europe/Rome",
  };
  expect(rows).toEqual([task, expectedCall]);
  expect(await activities(luca, anna)).toBeNull();
  expect(await agenda(giulia)).toEqual({ day: DAY, rows: [expectedCall], next: null });
  expect(await agenda(luca)).toEqual({ day: DAY, rows: [], next: null });
  expect(await agenda(owner)).toEqual({ day: DAY, rows: [], next: null });

  const share = await admin.query<{ id: string }>(
    "insert into weft.record_shares (company_id, resource, record_id, user_id) values ($1, 'contact', $2, $3) returning id",
    [company, anna, luca.id],
  );
  expect((await activities(luca, anna))?.rows).toEqual([task, expectedCall]);
  expect(await agenda(luca)).toEqual({ day: DAY, rows: [task], next: null });
  await admin.query("delete from weft.record_shares where id = $1", [share.rows[0]?.id]);
  expect(await agenda(luca)).toEqual({ day: DAY, rows: [], next: null });

  await setPersonSites(business, company, owner, giulia.id, [torino]);
  try {
    expect(await activities(giulia, anna)).toBeNull();
    expect(await agenda(giulia)).toEqual({ day: DAY, rows: [], next: null });
  } finally {
    await setPersonSites(business, company, owner, giulia.id, [milano]);
  }
});

it("refuses a hidden or missing contact and a missing assignee through the action registry", async () => {
  for (const contact of [anna, randomUUID()]) {
    const error = await addContactActivity(business, company, luca, contact, call).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ActionDeniedError);
    expect(error).toMatchObject({ reason: "database" });
  }
  await expect(
    addContactActivity(business, company, giulia, anna, {
      ...call,
      kind: "task",
      assignee: randomUUID(),
    }),
  ).rejects.toMatchObject({ reason: "database" });
  const revoked = await actor(giulia.id);
  await admin.query("delete from weft_auth.sessions where token = $1", [revoked.session]);
  await expect(addContactActivity(business, company, revoked, anna, call)).rejects.toBeInstanceOf(
    ActionDeniedError,
  );
  await expect(agenda(revoked)).rejects.toMatchObject({ code: "42501" });
});

it("rejects a DST gap and resolves a repeated local time to its first instant", async () => {
  const fall = "2030-10-27";
  await expect(
    addContactActivity(business, company, giulia, anna, {
      ...call,
      localTime: "2030-03-31T02:30",
    }),
  ).rejects.toEqual(new ActivityInputError("time"));
  expect(await agenda(giulia, "2030-03-31")).toEqual({ day: "2030-03-31", rows: [], next: null });
  await addContactActivity(business, company, giulia, anna, {
    ...call,
    title: "Prima occorrenza",
    localTime: `${fall}T02:30`,
  });
  const view = await agenda(giulia, fall);
  expect(view).toEqual({
    day: fall,
    next: null,
    rows: [
      {
        id: view.rows[0]?.id,
        contactId: anna,
        contactName: "Anna Bianchi",
        title: "Prima occorrenza",
        kind: "call",
        assigneeName: "Giulia",
        localTime: `${fall}T02:30`,
        startsAt: `${fall}T00:30:00Z`,
        timeZone: "Europe/Rome",
      },
    ],
  });
  await expect(
    admin.query("update weft.sites set time_zone = 'invalid' where id = $1", [torino]),
  ).rejects.toMatchObject({ code: "23514" });
  await admin.query("update weft.sites set time_zone = 'America/New_York' where id = $1", [torino]);
  try {
    await addContactActivity(business, company, luca, paolo, {
      ...call,
      title: "Incontro",
      kind: "meeting",
      localTime: `${DAY}T23:30`,
    });
    const torinoAgenda = await agenda(luca);
    expect(torinoAgenda.rows).toEqual([
      {
        id: torinoAgenda.rows[0]?.id,
        contactId: paolo,
        contactName: "Paolo Bianchi",
        title: "Incontro",
        kind: "meeting",
        assigneeName: "Luca",
        localTime: `${DAY}T23:30`,
        startsAt: "2030-05-09T03:30:00Z",
        timeZone: "America/New_York",
      },
    ]);
    expect(await agenda(luca, "2030-05-09")).toEqual({ day: "2030-05-09", rows: [], next: null });
  } finally {
    await admin.query("update weft.sites set time_zone = null where id = $1", [torino]);
  }
});

it("moves activities and tasks on merge and restores exactly the moved rows on undo", async () => {
  const absorbedId = await createContact(business, company, giulia, {
    kind: "person",
    name: "Anna Esempio",
    siteId: milano,
  });
  const survivorId = await createContact(business, company, luca, {
    kind: "person",
    name: "Paolo Esempio",
    siteId: torino,
  });
  const day = "2031-02-04";
  await addContactActivity(business, company, giulia, absorbedId, {
    ...call,
    localTime: `${day}T08:30`,
  });
  await addContactActivity(business, company, giulia, absorbedId, {
    ...call,
    kind: "task",
    title: "Preparare il riepilogo",
    assignee: luca.id,
    localTime: `${day}T10:00`,
  });
  await addContactActivity(business, company, luca, survivorId, {
    ...call,
    kind: "meeting",
    title: "Incontro con Paolo",
    localTime: `${day}T11:00`,
  });
  const original = (await activities(owner, absorbedId))?.rows ?? [];
  const survivor = (await activities(owner, survivorId))?.rows ?? [];
  expect(original.map(({ kind }) => kind)).toEqual(["task", "call"]);
  expect(survivor.map(({ kind }) => kind)).toEqual(["meeting"]);
  await mergeContacts(business, company, owner, survivorId, absorbedId);
  expect(await activities(giulia, absorbedId)).toBeNull();
  expect((await activities(luca, survivorId))?.rows).toEqual(survivor);
  expect((await agenda(luca, day)).rows).toEqual(survivor);
  expect((await activities(owner, survivorId))?.rows).toEqual([
    ...survivor,
    ...original.map((row) => ({ ...row, contactId: survivorId, contactName: "Paolo Esempio" })),
  ]);
  await addContactActivity(business, company, owner, survivorId, {
    ...call,
    title: "Dopo l’unione",
    localTime: `${day}T15:00`,
  });
  const after = (await activities(owner, survivorId))?.rows[0];
  expect(after?.title).toBe("Dopo l’unione");
  await unmergeContacts(business, company, owner, survivorId, absorbedId);
  expect((await activities(owner, absorbedId))?.rows).toEqual(original);
  expect((await activities(owner, survivorId))?.rows).toEqual([after, ...survivor]);
  const actions = await admin.query<{ action_id: string; outcome: string; body: unknown }>(
    `select f.action_id, f.outcome, c.body from weft.audit_facts f
       left join weft.audit_content c on c.fact_id = f.id
      where f.target_id = $1 and f.action_id = 'core.contact.activity_added' order by f.occurred_at`,
    [absorbedId],
  );
  expect(actions.rows).toEqual(
    original.map(() => ({
      action_id: "core.contact.activity_added",
      outcome: "succeeded",
      body: null,
    })),
  );
});

it("denies an activity when the session is revoked while its write waits", async () => {
  const session = await actor(giulia.id);
  const blocker = await database.connect("admin");
  const original = (await activities(owner, anna))?.rows;
  let write: Promise<unknown> | undefined;
  try {
    await blocker.query("begin");
    await blocker.query("select weft.lock_team($1)", [company]);
    write = addContactActivity(business, company, session, anna, call).catch(
      (error: unknown) => error,
    );
    await expect
      .poll(async () => {
        const result = await admin.query<{ waiting: boolean }>(
          `select exists (
           select from pg_stat_activity where datname = current_database() and wait_event = 'advisory'
             and query = 'select weft.contact_add_activity($1, $2, $3, $4, $5, $6)'
         ) as waiting`,
        );
        return result.rows[0]?.waiting;
      })
      .toBe(true);
    await admin.query("delete from weft_auth.sessions where token = $1", [session.session]);
  } finally {
    await blocker.query("rollback");
    await blocker.end();
    await write;
  }
  expect(await write).toBeInstanceOf(ActionDeniedError);
  expect(await write).toMatchObject({ reason: "database" });
  expect((await activities(owner, anna))?.rows).toEqual(original);
});

it("uses the agenda index keys to page a single day without revealing a hidden cursor", async () => {
  const day = "2032-05-02";
  const inserted = await admin.query<{ id: string; title: string }>(
    `insert into weft.activities
      (company_id, id, contact_id, origin_id, kind, title, assignee, created_by,
       scheduled_at, scheduled_local, time_zone)
     select $1, gen_random_uuid(), $2, $2, 'task', 'Compito ' || i, $3, $3,
       ('2032-05-02 09:00 Europe/Rome'::timestamptz + i * interval '1 minute'),
       ('2032-05-02 09:00'::timestamp + i * interval '1 minute'), 'Europe/Rome'
     from generate_series(1, 52) i returning id, title`,
    [company, anna, giulia.id],
  );
  const first = await agenda(giulia, day);
  expect(first.rows.map(({ id, title }) => ({ id, title }))).toEqual(inserted.rows.slice(0, 50));
  expect(first.next).toBe(inserted.rows[49]?.id);
  const second = await readAgenda(business, company, giulia, day, first.next);
  expect(second.rows.map(({ id, title }) => ({ id, title }))).toEqual(inserted.rows.slice(50));
  expect(second.next).toBeNull();
  expect(await readAgenda(business, company, luca, day, first.next)).toEqual({
    day,
    rows: [],
    next: null,
  });
  const contactFirst = await activities(giulia, anna);
  expect(contactFirst?.rows.map(({ id }) => id)).toEqual(
    inserted.rows
      .slice(2)
      .reverse()
      .map(({ id }) => id),
  );
  expect(contactFirst?.next).toBe(inserted.rows[2]?.id);
  const contactSecond = await readContactActivities(
    business,
    company,
    giulia,
    anna,
    contactFirst?.next,
  );
  expect(contactSecond?.rows.slice(0, 2).map(({ id }) => id)).toEqual(
    inserted.rows
      .slice(0, 2)
      .reverse()
      .map(({ id }) => id),
  );
});

it("skips exact relation grant checks for 20000 hidden prefix matches", async () => {
  await admin.query(
    `insert into weft.contacts (company_id, id, kind, name, site_id, assignee, created_by)
      select $1, gen_random_uuid(), 'person', 'Pando ' || i, $2, $3, $3
        from generate_series(1, 20000) i`,
    [company, milano, giulia.id],
  );
  const found = await createContact(business, company, luca, {
    kind: "person",
    name: "Pando Visibile",
    siteId: torino,
  });
  await admin.query("analyze weft.contacts");
  const baseline = await readContactRelations(business, company, luca, paolo, "Pando");
  expect(baseline?.candidates.map(({ id }) => id)).toEqual([found]);
  const adminPool = new pg.Pool({ connectionString: database.adminUrl });
  try {
    await withCompany(adminPool, company, async (client) => {
      await client.query("set local track_functions = 'all'");
      await client.query("set local role weft_business");
      await client.query("select weft.prove_session($1)", [luca.session]);
      const result = await client.query<{ view: unknown }>(
        "select weft.contact_relations_for($1, 'Pando', null) as view",
        [paolo],
      );
      expect(result.rows[0]?.view).toEqual(baseline);
      await client.query("reset role");
      const counts = await client.query<{ name: string; calls: number }>(
        `select funcname as name, calls::integer from pg_stat_xact_user_functions
       where schemaname = 'weft'
       and funcname in ('contact_relation_fields', 'contact_relation_allowed') order by funcname`,
      );
      expect(counts.rows).toEqual([
        { name: "contact_relation_allowed", calls: 1 },
        { name: "contact_relation_fields", calls: 4 },
      ]);
    });
  } finally {
    await adminPool.end();
  }
}, 30_000);

it("forces tenant RLS and gives only the business role the activity entry points", async () => {
  const flags = await admin.query(
    "select relrowsecurity, relforcerowsecurity from pg_class where oid = 'weft.activities'::regclass",
  );
  expect(flags.rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
  for (const role of [RUNTIME_ROLE, JOBS_ROLE, BUSINESS_ROLE] as const) {
    const connection = await database.connect(role);
    await expect(connection.query("select * from weft.activities")).rejects.toMatchObject({
      code: "42501",
    });
    if (role !== BUSINESS_ROLE) {
      await expect(connection.query("select weft.agenda_for(null, null)")).rejects.toMatchObject({
        code: "42501",
      });
    }
  }
});
