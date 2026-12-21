// SPDX-License-Identifier: AGPL-3.0-only

import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { loadShippedMigrations, migrate } from "../../src/admin.ts";
import { applyTimeline } from "../../src/import/agenda.ts";
import {
  ACTIVE_CUSTOMERS,
  ActionDeniedError,
  ActivityInputError,
  addContactActivity,
  BUSINESS_ROLE,
  changeContactTask,
  changePlugin,
  closeImportSession,
  configureAgenda,
  createContact,
  createOwner,
  createPerson,
  createSite,
  importAgenda,
  importStatusChange,
  installOfficialPlugin,
  issueInstallCode,
  JOBS_ROLE,
  MIGRATOR_ROLE,
  mergeContacts,
  openImportSession,
  RUNTIME_ROLE,
  readAgenda,
  readAgendaOptions,
  readCallsToday,
  readContactActivities,
  readContactMerges,
  readContactRelations,
  readContactStatus,
  readContactStatuses,
  readRecordHistory,
  readRoles,
  runOnce,
  setContactStatus,
  setPersonRoles,
  setPersonSites,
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
let admin: pg.Client;
let owner: WebActor;
let giulia: WebActor;
let luca: WebActor;
let milano: string;
let torino: string;
let anna: string;
let paolo: string;
let salesRole: string;

async function actor(id: string): Promise<WebActor> {
  return {
    kind: "user",
    id,
    credential: { kind: "web" as const, session: await openFullSession(database, id) },
  };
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
  async function salesperson(name: string, siteId: string): Promise<WebActor> {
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
  await migrate(migrator, migrations.slice(0, 24));
  expect((await readContactActivities(business, company, giulia, anna))?.rows).toEqual([]);
  expect((await readContactStatus(business, company, giulia, anna))?.history).toEqual([]);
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

const activities = (viewer: WebActor, contact: string) =>
  readContactActivities(business, company, viewer, contact);
const agenda = (viewer: WebActor, day = DAY) => readAgenda(business, company, viewer, day);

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
    revision: rows[0]?.id,
    completed: false,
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
  await admin.query("delete from weft_auth.sessions where token = $1", [
    revoked.credential.session,
  ]);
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
    await admin.query("delete from weft_auth.sessions where token = $1", [
      session.credential.session,
    ]);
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
      await client.query("select weft.prove_session($1)", [luca.credential.session]);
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

async function newPerson(name: string, roles: string[], sites: string[] = []) {
  const id = await createPerson(
    business,
    company,
    owner,
    { name, email: `${randomUUID()}@example.test` },
    passwordHash,
  );
  await setPersonRoles(business, company, owner, id, roles);
  if (sites.length) await setPersonSites(business, company, owner, id, sites);
  return actor(id);
}

async function newRole(name: string, grants: readonly [string, string, string[], string][]) {
  const role = randomUUID();
  await admin.query("insert into weft.roles (company_id, id, name) values ($1, $2, $3)", [
    company,
    role,
    name,
  ]);
  for (const [resource, operation, fields, scope] of grants) {
    await admin.query(
      "insert into weft.role_grants (company_id, role_id, resource, operation, fields, scope) values ($1,$2,$3,$4,$5,$6)",
      [company, role, resource, operation, fields, scope],
    );
  }
  return role;
}

it("bounds exact grant checks for 20000 hidden agenda and contact rows", async () => {
  const day = "2034-02-02";
  const survivor = await createContact(business, company, luca, {
    kind: "person",
    name: "Paolo Attività",
    siteId: torino,
  });
  await addContactActivity(business, company, luca, survivor, {
    ...call,
    title: "Richiamo di Paolo",
    localTime: "2034-02-01T10:00",
  });
  const expected = await activities(luca, survivor);
  expect(expected?.rows.map(({ title }) => title)).toEqual(["Richiamo di Paolo"]);
  const ago = performance.now();
  await admin.query(
    `insert into weft.activities
       (company_id, id, contact_id, origin_id, kind, title, assignee, created_by,
        scheduled_at, scheduled_local, time_zone)
     select $1, gen_random_uuid(), case when grouped then $2::uuid else $3::uuid end, $2,
       'task', 'Compito', case when grouped then $4::uuid else $5::uuid end, $5, '2034-02-02 09:00+00', '2034-02-02 10:00', 'Europe/Rome'
       from generate_series(1, 20000), unnest(array[true, false]) grouped`,
    [company, anna, survivor, luca.id, giulia.id],
  );
  await admin.query("analyze weft.activities");
  const pool = new pg.Pool({ connectionString: database.adminUrl });
  try {
    await withCompany(pool, company, async (client) => {
      await client.query("set local track_functions = 'all'");
      await client.query("set local role weft_business");
      await client.query("select weft.prove_session($1)", [luca.credential.session]);
      const start = performance.now();
      const scheduled = await client.query<{ view: { rows: unknown[] } }>(
        "select weft.agenda_for($1, null) as view",
        [day],
      );
      const agendaMs = performance.now() - start;
      const detailStart = performance.now();
      const detail = await client.query<{ view: { rows: { title: string }[] } }>(
        "select weft.contact_activities_for($1, null, null) as view",
        [survivor],
      );
      const detailMs = performance.now() - detailStart;
      expect(scheduled.rows[0]?.view).toEqual({ day, rows: [], next: null });
      expect(detail.rows[0]?.view).toEqual(expected);
      await client.query("reset role");
      const counts = await client.query<{ name: string; calls: number }>(
        `select funcname as name, calls::integer from pg_stat_xact_user_functions
          where schemaname = 'weft' and funcname in ('activity_origin_visible', 'visible_fields')
          order by funcname`,
      );
      console.info("activity prefilter probe", {
        agendaMs,
        detailMs,
        counts: counts.rows,
        fixtureMs: start - ago,
      });
      expect(counts.rows).toEqual([{ name: "visible_fields", calls: 3 }]);
    });
  } finally {
    await pool.end();
    await admin.query(
      "delete from weft.activities where scheduled_local = timestamp '2034-02-02 10:00'",
    );
  }
}, 30_000);

it("requires activity grants for a merge or undo that moves activities", async () => {
  const legacy = ["address", "email", "name", "notes", "phone", "source", "status"];
  const role = await newRole("Fusioni", [
    ["contact", "read", legacy, "all"],
    ["contact", "update", legacy, "all"],
  ]);
  const merger = await newPerson("Sara", [role]);
  const other = await createContact(business, company, owner, {
    kind: "person",
    name: "Anna Esempio",
    siteId: milano,
  });
  const third = await createContact(business, company, owner, {
    kind: "person",
    name: "Paolo Esempio",
    siteId: milano,
  });
  const refuse = () =>
    expect(mergeContacts(business, company, merger, third, other)).rejects.toMatchObject({
      problem: "merge",
    });
  const refuseUndo = () =>
    expect(unmergeContacts(business, company, merger, third, other)).rejects.toMatchObject({
      problem: "merge",
    });

  expect(await activities(merger, other)).toBeNull();
  await refuse();
  await mergeContacts(business, company, owner, third, other);
  await refuseUndo();
  await unmergeContacts(business, company, owner, third, other);

  await addContactActivity(business, company, owner, other, { ...call, title: "Richiamo" });
  expect(await activities(merger, other)).toBeNull();
  await refuse();
  await mergeContacts(business, company, owner, third, other);
  await refuseUndo();
  await unmergeContacts(business, company, owner, third, other);
  expect((await activities(owner, other))?.rows.map(({ title }) => title)).toEqual(["Richiamo"]);
});

it("orders a civil day by instant and resolves Today using the viewer's site clock", async () => {
  await admin.query("update weft.sites set time_zone = 'America/New_York' where id = $1", [torino]);
  try {
    for (const [contact, title, time] of [
      [paolo, "Torino primo", "09:00"],
      [anna, "Milano", "10:00"],
      [paolo, "Torino ultimo", "23:30"],
    ] as const) {
      await addContactActivity(business, company, owner, contact, {
        ...call,
        title,
        localTime: `2030-05-10T${time}`,
      });
    }
    expect(
      (await agenda(owner, "2030-05-10")).rows.map(({ title, startsAt }) => [title, startsAt]),
    ).toEqual([
      ["Milano", "2030-05-10T08:00:00Z"],
      ["Torino primo", "2030-05-10T13:00:00Z"],
      ["Torino ultimo", "2030-05-11T03:30:00Z"],
    ]);
    await admin.query("begin");
    await admin.query("select set_config('weft.company_id', $1, true)", [company]);
    const result = await admin.query(
      `select to_char(weft.agenda_today($1, $2, '2030-05-11 00:00Z'), 'YYYY-MM-DD') as site,
              to_char(weft.agenda_today($1, $3, '2030-05-11 00:00Z'), 'YYYY-MM-DD') as company`,
      [company, luca.id, owner.id],
    );
    expect(result.rows).toEqual([{ site: "2030-05-10", company: "2030-05-11" }]);
  } finally {
    await admin.query("rollback");
    await admin.query("update weft.sites set time_zone = null where id = $1", [torino]);
  }
});

it("offers only nameable active assignees, self first, and withholds tools from readers", async () => {
  const grants = await newRole("Compiti della sede", [
    ["contact", "read", ["activities", "name"], "all"],
    ["contact", "update", ["activities"], "all"],
    ["user", "read", ["name"], "site"],
  ]);
  const editor = await newPerson("Sara", [grants], [milano]);
  const inactive = await newPerson("Scelta inattiva", [], [milano]);
  const hidden = await newPerson("Scelta nascosta", [], [torino]);
  await admin.query("update weft_auth.users set deactivated_at = now() where id = $1", [
    inactive.id,
  ]);
  const names = await admin.query<{ id: string; name: string }>(
    `insert into weft_auth.users (id, name, email)
     select gen_random_uuid(), 'Scelta ' || to_char(i, 'FM00'), 'scelta-' || i || '@example.test'
       from generate_series(1, 51) i returning id, name`,
  );
  await admin.query(
    "insert into weft.user_sites (company_id,user_id,site_id) select $1, unnest($2::uuid[]), $3",
    [company, names.rows.map(({ id }) => id), milano],
  );
  for (const assignee of [inactive.id, hidden.id, randomUUID()]) {
    await expect(
      addContactActivity(business, company, editor, anna, { ...call, kind: "task", assignee }),
    ).rejects.toMatchObject({ reason: "database" });
  }
  const offer = (prefix: string) =>
    readContactActivities(business, company, editor, anna, null, prefix);
  const self = [{ id: editor.id, name: "Sara" }];
  expect((await offer("S"))?.assignees).toEqual(self);
  expect((await offer("Sc"))?.assignees).toEqual([...self, ...names.rows.slice(0, 49)]);
  expect((await offer("Scelta in"))?.assignees).toEqual(self);
  expect((await offer("Scelta na"))?.assignees).toEqual(self);
  const readyRole = (await readRoles(business, company, owner)).find(
    ({ readyKey }) => readyKey === "read_only",
  );
  if (readyRole === undefined) throw new Error("read_only is missing");
  const reader = await newPerson("Carla", [readyRole.id], [milano]);
  const readonly = await readContactActivities(business, company, reader, anna, null, "Sc");
  expect({
    canAdd: readonly?.canAdd,
    assignees: readonly?.assignees,
    editableTasks: readonly?.editableTasks,
  }).toEqual({ canAdd: false, assignees: [], editableTasks: [] });
});

it("audits revision-checked task completion, editing, reassignment, deletion and exact undo", async () => {
  const contact = await createContact(business, company, giulia, {
    kind: "person",
    name: "Anna Compiti",
    siteId: milano,
  });
  const day = "2036-06-02";
  await addContactActivity(business, company, giulia, contact, {
    kind: "task",
    assignee: giulia.id,
    title: "Preparare",
    localTime: `${day}T08:00`,
  });
  const original = (await activities(giulia, contact))?.rows[0];
  if (!original) throw new Error("task was not created");
  const task = original.id;
  const change = (input: Parameters<typeof changeContactTask>[4]) =>
    changeContactTask(business, company, giulia, contact, input);
  const visible = async () => (await activities(giulia, contact))?.rows[0];
  const undo = (revision: string) => change({ operation: "undo", revision });
  const complete = await change({ operation: "complete", task, revision: task });
  expect(await visible()).toMatchObject({ completed: true, revision: complete });
  const reopened = await undo(complete);
  expect(await visible()).toEqual({ ...original, revision: reopened });
  await expect(undo(complete)).rejects.toMatchObject({ reason: "database" });

  const edit = await change({
    operation: "edit",
    task,
    revision: reopened,
    title: "  Ric\thiama ",
    localTime: `${day}T09:00`,
  });
  expect(await visible()).toMatchObject({
    title: "Richiama",
    localTime: `${day}T09:00`,
    startsAt: `${day}T07:00:00Z`,
  });
  const restored = await undo(edit);
  expect(await visible()).toEqual({ ...original, revision: restored });

  const reassigned = await change({
    operation: "reassign",
    task,
    revision: restored,
    assignee: luca.id,
  });
  expect(await visible()).toEqual({ ...original, revision: reassigned, assigneeName: "Luca" });
  expect(await agenda(luca, day)).toEqual({ day, rows: [], next: null });
  const assignedBack = await undo(reassigned);

  const deleted = await change({ operation: "delete", task, revision: assignedBack });
  expect(await visible()).toBeUndefined();
  expect(await agenda(giulia, day)).toEqual({ day, rows: [], next: null });
  const undeleted = await undo(deleted);
  expect(await visible()).toEqual({ ...original, revision: undeleted });
  for (const target of [contact, randomUUID()]) {
    await expect(
      changeContactTask(business, company, luca, target, {
        operation: "delete",
        task,
        revision: undeleted,
      }),
    ).rejects.toMatchObject({ reason: "database" });
  }
  const facts = await admin.query<{ id: string; body: unknown }>(
    `select f.id, c.body from weft.audit_facts f left join weft.audit_content c on c.fact_id = f.id
      where f.action_id = 'core.contact.task_changed' and f.target_id = $1 and f.outcome = 'succeeded'
      order by f.occurred_at`,
    [contact],
  );
  expect(facts.rows).toEqual(
    [complete, reopened, edit, restored, reassigned, assignedBack, deleted, undeleted].map(
      (revision, index) => ({
        id: revision,
        body: {
          previous: [
            revision,
            ["complete", "undo", "edit", "undo", "reassign", "undo", "delete", "undo"][index],
          ],
        },
      }),
    ),
  );
});

it("guards moved task writes and lets merge undo resume when the task contents match", async () => {
  const absorbed = await createContact(business, company, giulia, {
    kind: "person",
    name: "Anna Origine",
    siteId: milano,
  });
  const survivor = await createContact(business, company, luca, {
    kind: "person",
    name: "Paolo Destinazione",
    siteId: torino,
  });
  await addContactActivity(business, company, giulia, absorbed, {
    ...call,
    kind: "task",
    title: "Portare campioni",
    assignee: luca.id,
  });
  const original = (await activities(owner, absorbed))?.rows[0];
  if (!original?.revision) throw new Error("missing moved task fixture");
  await mergeContacts(business, company, owner, survivor, absorbed);
  const moved = { ...original, contactId: survivor, contactName: "Paolo Destinazione" };
  expect((await activities(owner, survivor))?.rows).toEqual([moved]);
  expect((await activities(luca, survivor))?.editableTasks).toEqual([]);
  const complete = {
    operation: "complete",
    task: original.id,
    revision: original.revision,
  } as const;
  await expect(
    changeContactTask(business, company, luca, survivor, complete),
  ).rejects.toMatchObject({ reason: "database" });
  expect((await activities(owner, survivor))?.rows).toEqual([moved]);

  const changed = await changeContactTask(business, company, owner, survivor, complete);
  expect((await activities(owner, survivor))?.rows).toEqual([
    { ...moved, completed: true, revision: changed },
  ]);
  await expect(unmergeContacts(business, company, owner, survivor, absorbed)).rejects.toMatchObject(
    { problem: "merge" },
  );
  const restored = await changeContactTask(business, company, owner, survivor, {
    operation: "undo",
    revision: changed,
  });
  expect((await activities(owner, survivor))?.rows).toEqual([{ ...moved, revision: restored }]);
  expect(
    (await readContactMerges(business, company, owner, survivor)).map(({ canUndo }) => canUndo),
  ).toEqual([true]);
  await expect(
    changeContactTask(business, company, owner, survivor, complete),
  ).rejects.toMatchObject({ reason: "database" });

  const deleted = await changeContactTask(business, company, owner, survivor, {
    operation: "delete",
    task: original.id,
    revision: restored,
  });
  await expect(unmergeContacts(business, company, owner, survivor, absorbed)).rejects.toMatchObject(
    { problem: "merge" },
  );
  const undeleted = await changeContactTask(business, company, owner, survivor, {
    operation: "undo",
    revision: deleted,
  });
  expect((await activities(owner, survivor))?.rows).toEqual([{ ...moved, revision: undeleted }]);
  const origin = await admin.query("select origin_id from weft.activities where id = $1", [
    original.id,
  ]);
  expect(origin.rows).toEqual([{ origin_id: absorbed }]);
  await unmergeContacts(business, company, owner, survivor, absorbed);
  expect((await activities(owner, absorbed))?.rows).toEqual([{ ...original, revision: undeleted }]);
  expect((await activities(owner, survivor))?.rows).toEqual([]);
});

it("refuses stale task writes, other activity kinds, invalid assignees and DST gaps", async () => {
  const role = await newRole("Compiti della sede", [
    ["contact", "read", ["activities", "name"], "all"],
    ["contact", "update", ["activities"], "all"],
    ["user", "read", ["name"], "site"],
  ]);
  const editor = await newPerson("Sara", [role], [milano]);
  const colleague = await newPerson("Dario", [], [milano]);
  const hidden = await newPerson("Lea", [], [torino]);
  const contact = await createContact(business, company, owner, {
    kind: "person",
    name: "Anna Verifica",
    siteId: milano,
  });
  const change = (input: Parameters<typeof changeContactTask>[4]) =>
    changeContactTask(business, company, editor, contact, input);
  const denied = async (input: Parameters<typeof changeContactTask>[4]) => {
    const error = await change(input).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ActionDeniedError);
    expect(error).toMatchObject({ reason: "database" });
  };

  await addContactActivity(business, company, editor, contact, {
    ...call,
    kind: "task",
    title: "Attività da verificare",
    assignee: colleague.id,
  });
  await addContactActivity(business, company, editor, contact, { ...call, kind: "call" });
  await addContactActivity(business, company, editor, contact, { ...call, kind: "meeting" });
  const starting = (await activities(editor, contact))?.rows ?? [];
  const task = starting.find(({ kind }) => kind === "task");
  if (!task?.revision || starting.length !== 3) throw new Error("missing activity fixtures");
  const target = { task: task.id, revision: task.revision };
  const changed = await change({ ...target, operation: "reassign", assignee: editor.id });
  for (const attempt of [
    { ...target, operation: "complete" },
    { ...target, operation: "edit", title: "Altro titolo", localTime: LOCAL },
    { ...target, operation: "reassign", assignee: editor.id },
    { ...target, operation: "delete" },
  ] as const) {
    await denied(attempt);
  }
  for (const row of starting.filter(({ kind }) => kind !== "task")) {
    await denied({ operation: "complete", task: row.id, revision: row.id });
  }
  await admin.query("update weft_auth.users set deactivated_at = now() where id = $1", [
    colleague.id,
  ]);
  for (const assignee of [colleague.id, hidden.id]) {
    await denied({ ...target, operation: "reassign", assignee, revision: changed });
  }
  await denied({ operation: "undo", revision: changed });
  await expect(
    change({
      ...target,
      operation: "edit",
      revision: changed,
      title: task.title,
      localTime: "2037-03-29T02:30",
    }),
  ).rejects.toEqual(new ActivityInputError("time"));
  expect((await activities(editor, contact))?.rows).toEqual(
    starting.map((row) =>
      row.id === task.id ? { ...row, revision: changed, assigneeName: "Sara" } : row,
    ),
  );
});

it("clears expired task snapshots in bounded jobs passes even when work is refused", async () => {
  const contact = await createContact(business, company, owner, {
    kind: "person",
    name: "Anna Archivio",
    siteId: milano,
  });
  await addContactActivity(business, company, owner, contact, {
    ...call,
    kind: "task",
    assignee: owner.id,
    title: "Preparare il riepilogo",
  });
  const row = (await activities(owner, contact))?.rows[0];
  if (!row?.revision) throw new Error("missing task fixture");
  const live = await changeContactTask(business, company, owner, contact, {
    task: row.id,
    revision: row.revision,
    operation: "delete",
  });
  // Seed the same snapshot with expired audit bodies and distinct revisions.
  // The unexpired original remains a real, reversible deletion.
  await admin.query(
    `with expired as (
       insert into weft.audit_facts
         (company_id, id, occurred_at, outcome, actor_kind, actor_name, via, action_id,
          action_version, target_kind, target_id)
       select f.company_id, gen_random_uuid(), statement_timestamp() - interval '30 days', f.outcome,
              f.actor_kind, f.actor_name, f.via, f.action_id, f.action_version, f.target_kind, f.target_id
         from weft.audit_facts f cross join generate_series(1, 101) where f.id = $1
       returning company_id, id
     ), contents as (
       insert into weft.audit_content (company_id, fact_id, body, created_at, expires_at)
       select company_id, id, '{}'::jsonb, statement_timestamp() - interval '30 days', statement_timestamp() - interval '1 day'
         from expired
       returning fact_id, expires_at
     )
     insert into weft.task_changes overriding system value
     select (jsonb_populate_record(h, jsonb_build_object(
       'id', c.fact_id, 'seq', -row_number() over (order by c.fact_id), 'expires_at', c.expires_at
     ))).*
       from weft.task_changes h cross join contents c where h.id = $1`,
    [live],
  );
  const remaining = () =>
    admin.query(
      `select count(*) filter (where id <> $1 and before_row is not null)::integer as expired,
            count(*) filter (where id <> $1)::integer as markers,
            bool_or(id = $1 and before_row is not null) as live
       from weft.task_changes where task_id = $2`,
      [live, row.id],
    );
  const refusedJob = await admin.query<{ id: string }>(
    "insert into weft.jobs (company_id, kind, payload, state) values ($1, 'test.refusal', '{}', 'queued') returning id",
    [company],
  );
  const jobs = new pg.Pool({ connectionString: database.urlFor(JOBS_ROLE) });
  try {
    expect((await remaining()).rows).toEqual([{ expired: 101, markers: 101, live: true }]);
    await expect(
      runOnce(jobs, company, {
        afterClaim: async (job) => {
          expect(job.id).toBe(refusedJob.rows[0]?.id);
          throw new Error("fixture work refused");
        },
      }),
    ).rejects.toThrow("fixture work refused");
    expect((await remaining()).rows).toEqual([{ expired: 1, markers: 101, live: true }]);
    await runOnce(jobs, company, { stopAfterClaim: true });
    expect((await remaining()).rows).toEqual([{ expired: 0, markers: 101, live: true }]);
    const aligned = await admin.query(
      `select (to_jsonb(h)->>'expires_at')::timestamptz = ac.expires_at as aligned
         from weft.task_changes h join weft.audit_content ac on ac.fact_id = h.id where h.id = $1`,
      [live],
    );
    expect(aligned.rows).toEqual([{ aligned: true }]);
    const undo = await changeContactTask(business, company, owner, contact, {
      operation: "undo",
      revision: live,
    });
    expect((await activities(owner, contact))?.rows).toEqual([{ ...row, revision: undo }]);
    const removedAgain = await changeContactTask(business, company, owner, contact, {
      operation: "undo",
      revision: undo,
    });
    expect((await activities(owner, contact))?.rows).toEqual([]);
    const reopened = await changeContactTask(business, company, owner, contact, {
      operation: "undo",
      revision: removedAgain,
    });
    expect((await activities(owner, contact))?.rows).toEqual([{ ...row, revision: reopened }]);

    // A snapshot can be scrubbed while an undo request is starting. An
    // absent snapshot must never be treated as an inverse that deletes a row.
    const completed = await changeContactTask(business, company, owner, contact, {
      operation: "complete",
      task: row.id,
      revision: reopened,
    });
    await admin.query("update weft.task_changes set before_row = null where id = $1", [completed]);
    await expect(
      changeContactTask(business, company, owner, contact, {
        operation: "undo",
        revision: completed,
      }),
    ).rejects.toMatchObject({ reason: "database" });
    expect((await activities(owner, contact))?.rows).toEqual([
      { ...row, completed: true, revision: completed },
    ]);
  } finally {
    await jobs.end();
  }
});

it("keeps historical deadlines and outcomes scoped without replaying notifications", async () => {
  const contactId = await createContact(business, company, giulia, {
    kind: "person",
    name: "Archive",
    siteId: milano,
  });
  const [first, second, third] = await readContactStatuses(business, company, owner);
  if (!first || !second || !third) throw new Error("Missing statuses");
  const config = { revision: null, statusId: second.id, days: 2 };
  await expect(configureAgenda(business, company, giulia, config)).rejects.toThrow();
  await configureAgenda(business, company, owner, config);
  await expect(configureAgenda(business, company, owner, config)).rejects.toThrow();
  await setContactStatus(business, company, giulia, contactId, second.id);
  const due = "2030-01-02T03:04:00Z";
  await setContactStatus(business, company, giulia, contactId, third.id, due);
  const view = await readContactStatus(business, company, giulia, contactId);
  expect(view?.history[0]?.deadline).toEqual(new Date(due));
  const prior = view?.history[1];
  expect(Number(prior?.deadline) - Number(prior?.changedAt)).toBe(172800000);
  const history = await readRecordHistory(business, company, giulia, "contact", contactId);
  const fact = history?.rows.find((r) => r.action === "core.contact.status_changed");
  if (!fact) throw new Error("Missing status history");
  const current = (await readAgendaOptions(business, company, owner)).find(
    (x) => x.statusId === second.id,
  );
  if (!current) throw new Error("Missing status default");
  await configureAgenda(business, company, owner, {
    ...config,
    days: 10,
    revision: current.revision,
  });
  await undoHistory(business, company, giulia, "contact", contactId, fact.id);
  expect(
    (await readContactStatus(business, company, giulia, contactId))?.history[0]?.deadline,
  ).toEqual(prior?.deadline);
  const session = await openImportSession(business, company, owner, {
    source: "sample",
    adapterKind: "timeline",
    batchKey: "batch",
  });
  const base = {
    sourceTable: "archive",
    contactId,
    authorId: giulia.id,
    createdAt: "2019-10-10T10:00:00Z",
  };
  const status = {
    ...base,
    sourceKey: "change",
    kind: "status_change" as const,
    fromStatus: first.id,
    toStatus: second.id,
    deadline: due,
  };
  const apply = () => importStatusChange(business, company, owner, session, status);
  const receipt = await apply();
  expect(await apply()).toEqual({ ...receipt, outcome: "skipped" });
  expect(
    (await readContactStatus(business, company, giulia, contactId))?.history.at(-1),
  ).toMatchObject({ imported: true, deadline: new Date(due) });
  const row = {
    ...base,
    sourceKey: "task",
    kind: "activity" as const,
    activityKind: "task" as const,
    title: "Archive",
    assignee: giulia.id,
    completed: true,
    startsAt: "2019-10-27T01:30:00Z",
    deadlineDate: "2019-10-31",
    timeZone: "Europe/Rome",
    outcome: "reached",
    policy: { subjects: [contactId] },
  };
  const write = (title = row.title) =>
    importAgenda(business, company, owner, session, { ...row, title });
  const saved = await write();
  if (saved.outcome !== "applied") throw new Error("Expected insert");
  expect(await write()).toEqual({ ...saved, outcome: "skipped" });
  expect(await write("Different")).toEqual({ outcome: "conflict" });
  expect(
    (await admin.query("select from weft.notifications where subject_id=$1", [saved.targetId]))
      .rowCount,
  ).toBe(0);
  expect((await activities(giulia, contactId))?.rows[0]).toMatchObject({
    completed: true,
    imported: true,
    originalAuthorName: "Giulia",
    localTime: "2019-10-27T02:30",
    deadlineDate: "2019-10-31",
    outcome: { code: "reached" },
  });
  expect((await activities(owner, contactId))?.rows).toEqual([]);
  expect(await activities(luca, contactId)).toBeNull();
  const { startsAt: _instant, timeZone: _zone, ...shared } = row;
  // Exercise the SQL boundary independently of the SDK calendar check.
  for (const endsOn of ["2019-03-30", "2019-02-29", "private"]) {
    await expect(
      applyTimeline(business, company, owner, session, {
        ...shared,
        sourceKey: "invalid-range",
        startsOn: "2019-03-31",
        endsOn,
      }),
    ).rejects.toThrow(/^invalid timeline import$/);
  }
  expect(
    (await admin.query("select from weft.import_records where source_key='invalid-range'"))
      .rowCount,
  ).toBe(0);
  for (const [zone, utc, endsOn] of [
    ["Europe/Rome", "2019-03-30T23:00:00Z", "2019-04-02"],
    ["America/New_York", "2019-03-31T04:00:00Z", undefined],
  ] as const) {
    await admin.query("update weft.companies set time_zone=$1 where id=$2", [zone, company]);
    try {
      const day = {
        ...shared,
        sourceKey: endsOn ? "range" : "single",
        startsOn: "2019-03-31",
        ...(endsOn ? { endsOn } : {}),
      };
      const applyDay = (deadlineDate = day.deadlineDate) =>
        importAgenda(business, company, owner, session, { ...day, deadlineDate });
      const result = await applyDay();
      if (result.outcome !== "applied") throw new Error("Expected insert");
      expect(await applyDay()).toEqual({ ...result, outcome: "skipped" });
      expect(await applyDay("2019-04-03")).toEqual({ outcome: "conflict" });
      expect(
        (await activities(giulia, contactId))?.rows.find((x) => x.id === result.targetId),
      ).toMatchObject({
        startsAt: utc,
        timeZone: zone,
        startsOn: day.startsOn,
        endsOn: endsOn ?? day.startsOn,
        deadlineDate: day.deadlineDate,
      });
      expect(
        (await admin.query("select from weft.notifications where subject_id=$1", [result.targetId]))
          .rowCount,
      ).toBe(0);
    } finally {
      await admin.query("update weft.companies set time_zone='Europe/Rome' where id=$1", [company]);
    }
  }
  const option = (await readAgendaOptions(business, company, owner)).find(
    (x) => x.code === "reached",
  );
  if (!option) throw new Error("Missing outcome");
  const input = { ...call, outcome: "reached" };
  await expect(addContactActivity(business, company, giulia, contactId, input)).rejects.toThrow();
  await configureAgenda(business, company, owner, {
    revision: option.revision,
    code: "reached",
    en: "Reached",
    it: "Risposto",
    active: true,
  });
  await addContactActivity(business, company, giulia, contactId, input);
  expect((await activities(giulia, contactId))?.rows[0]?.outcome?.it).toBe("Risposto");
  await closeImportSession(business, company, owner, session, "completed");
  await expect(write()).rejects.toThrow();
  await setPersonSites(business, company, owner, giulia.id, [torino]);
  expect(await activities(giulia, contactId)).toBeNull();
  expect(await readContactStatus(business, company, giulia, contactId)).toBeNull();
});

async function enableCalls() {
  const result = await installOfficialPlugin(business, company, owner, ACTIVE_CUSTOMERS);
  if (result.answer !== "installed")
    await changePlugin(business, company, owner, "enable", ACTIVE_CUSTOMERS);
}

it("uses the viewer's agenda day for a call near midnight at a different site", async () => {
  await enableCalls();
  const east = await createSite(business, company, owner, "East");
  const west = await createSite(business, company, owner, "West");
  await admin.query(
    "update weft.sites set time_zone=case when id=$1 then 'Pacific/Kiritimati' else 'Pacific/Honolulu' end where id in ($1,$2)",
    [east, west],
  );
  const role = await newRole("Call readers", [["contact", "read", ["name", "activities"], "all"]]);
  const eastReader = await newPerson("East reader", [role], [east]);
  const westReader = await newPerson("West reader", [role], [west]);
  const id = await createContact(business, company, owner, {
    kind: "person",
    name: "Date line",
    siteId: east,
  });
  const { day } = await readAgenda(business, company, westReader);
  await addContactActivity(business, company, owner, id, {
    ...call,
    localTime: `${day}T23:59`,
  });
  const reason = async (viewer: WebActor) =>
    (await readCallsToday(business, company, viewer)).rows.find((row) => row.id === id)?.reason;
  expect(await reason(eastReader)).toBe("overdue");
  expect(await reason(westReader)).toBe("today");
});

it("pages visible callbacks without duplicating ties or leaking the next site", async () => {
  await enableCalls();
  const site = await createSite(business, company, owner, "Pages");
  const role = await newRole("Page readers", [
    ["contact", "read", ["name", "activities", "status"], "site"],
  ]);
  const viewer = await newPerson("Reader", [role], [site]);
  const { rows } = await admin.query<{ id: string }>(
    `insert into weft.contacts(company_id,id,kind,name,site_id,assignee,created_by,status_id)
    select $1,gen_random_uuid(),'person','Example',$2,$3,$3,s.id from generate_series(1,205),weft.contact_statuses s
    where s.company_id=$1 and s.ready_key='in_contact' returning id`,
    [company, site, owner.id],
  );
  await admin.query(
    `insert into weft.contacts(company_id,id,kind,name,site_id,assignee,created_by,status_id)
    select $1,gen_random_uuid(),'person','Other',$2,$3,$3,s.id from weft.contact_statuses s
    where s.company_id=$1 and s.ready_key='in_contact'`,
    [company, torino, owner.id],
  );
  const first = await readCallsToday(business, company, viewer);
  const second = await readCallsToday(business, company, viewer, 2);
  expect(first.rows).toHaveLength(200);
  expect(first.hasNext).toBe(true);
  expect(second.hasNext).toBe(false);
  expect([...first.rows, ...second.rows].map((r) => r.id)).toEqual(rows.map((r) => r.id).sort());
});

it("recomputes one callback per contact and checks sites and disable on every read", {
  timeout: 30000,
}, async () => {
  const { refreshCalls } = await import("../../src/active-customers.ts");
  await setPersonSites(business, company, owner, owner.id, [milano, torino]);
  await setPersonSites(business, company, owner, giulia.id, [milano]);
  const id = await createContact(business, company, giulia, {
    kind: "person",
    name: "Example",
    siteId: milano,
  });
  const read = async (viewer: WebActor) =>
    (await readCallsToday(business, company, viewer)).rows.filter((row) => row.id === id);
  await enableCalls();
  const callback = (await readContactStatuses(business, company, owner)).find(
    (s) => s.readyKey === "in_contact",
  );
  if (!callback) throw new Error("Missing callback status");
  await setContactStatus(business, company, giulia, id, callback.id);
  expect(await read(giulia)).toMatchObject([{ reason: "callback" }]);
  const plan = (localTime: string) =>
    addContactActivity(business, company, giulia, id, { ...call, localTime });
  const hidden = (localTime: string) =>
    addContactActivity(business, company, owner, id, {
      ...call,
      localTime,
      policy: { subjects: [id, paolo], origin: "activity", label: "operational" },
    });
  await hidden("2098-01-01T10:00");
  expect(await read(giulia)).toMatchObject([{ reason: "callback" }]);
  expect(await read(owner)).toEqual([]);
  await hidden("2019-01-01T10:00");
  expect(await read(giulia)).toMatchObject([{ reason: "callback" }]);
  expect(await read(owner)).toMatchObject([
    { reason: "overdue", scheduled: "2019-01-01T09:00:00.000000" },
  ]);
  await plan("2099-01-10T10:00");
  expect(await read(giulia)).toEqual([]);
  await plan("2020-02-01T10:00");
  await plan("2020-01-01T10:00");
  await hidden("2020-01-15T10:00");
  const jobs = new pg.Pool({ connectionString: database.urlFor(JOBS_ROLE) });
  try {
    await admin.query("begin");
    try {
      await admin.query("select set_config('weft.company_id', $1, true)", [company]);
      const tick = async (time: string) =>
        (await admin.query("select weft.refresh_calls_at($1) as ran", [`2021-01-01 ${time}`]))
          .rows[0].ran;
      expect(await tick("05:19")).toBe(false);
      expect(await tick("05:20")).toBe(true);
      expect(await tick("05:20")).toBe(false);
      await admin.query("commit");
    } catch (error) {
      await admin.query("rollback");
      throw error;
    }
    await refreshCalls(jobs, company);
    const list = await read(giulia);
    expect(list).toEqual([
      { id, name: "Example", reason: "overdue", scheduled: "2020-01-01T09:00:00.000000" },
    ]);
    expect(await refreshCalls(jobs, company)).toBe(false);
    expect(await read(giulia)).toEqual(list);
    expect(await read(luca)).toEqual([]);
    await setPersonSites(business, company, owner, giulia.id, [torino]);
    expect(await read(giulia)).toEqual([]);
    await setPersonSites(business, company, owner, giulia.id, [milano]);
    await configureAgenda(business, company, owner, {
      revision: null,
      code: "connected",
      en: "Connected",
      it: "Risposto",
      active: true,
    });
    await addContactActivity(business, company, owner, id, {
      ...call,
      localTime: "2020-03-01T10:00",
      outcome: "connected",
      policy: { subjects: [id, paolo], origin: "activity", label: "operational" },
    });
    // The second subject is at the other site. The outcome still closes prior calls.
    expect(
      (await activities(giulia, id))?.rows.some((row) => row.outcome?.code === "connected"),
    ).toBe(false);
    expect(await read(giulia)).toEqual([]);
    await plan("2020-04-01T10:00");
    expect(await read(giulia)).toMatchObject([{ reason: "overdue" }]);
    await changePlugin(business, company, owner, "disable", ACTIVE_CUSTOMERS);
    expect(await read(owner)).toEqual([]);
  } finally {
    await jobs.end();
  }
});
