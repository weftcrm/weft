// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { loadShippedMigrations, migrate } from "../../src/admin.ts";
import {
  ActionDeniedError,
  addContactActivity,
  BUSINESS_ROLE,
  changeContactPhone,
  changeContactTask,
  createContact,
  createOwner,
  createPerson,
  createSite,
  editContactStatus,
  HistoryInputError,
  issueInstallCode,
  JOBS_ROLE,
  MIGRATOR_ROLE,
  markContactCustomer,
  mergeContacts,
  moveContactStatus,
  type PersonActor,
  RUNTIME_ROLE,
  readContact,
  readContactActivities,
  readContactRelations,
  readContactStatus,
  readContactStatuses,
  readRecordHistory,
  readRoles,
  runOnce,
  searchAuditActor,
  setContactRelation,
  setContactStatus,
  setPersonRoles,
  setPersonSites,
  undoHistory,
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
  await migrate(migrator, migrations.slice(0, 19));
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
    phone: "+39 02 0000 0101",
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

const history = (viewer: PersonActor, contact: string, after?: string) =>
  readRecordHistory(business, company, viewer, "contact", contact, after);

async function fact(contact: string, action: string, viewer = owner, kind = "contact" as const) {
  const view = await readRecordHistory(business, company, viewer, kind, contact);
  const event = view?.rows.find((item) => item.action === action);
  if (!event) throw new Error(`fixture has no ${action} fact`);
  return event;
}

const undoContact = (viewer: PersonActor, contact: string, id: string) =>
  undoHistory(business, company, viewer, "contact", contact, id);

it("undoes Giulia's phone change, rejects stale input and masks the record across sites", async () => {
  const original = "+39 02 0000 0101";
  const wrong = "+39 02 0000 0102";
  const other = "+39 02 0000 0103";
  const channel = (await readContact(business, company, giulia, anna))?.channels[0];
  if (!channel) throw new Error("missing phone fixture");
  const change = (phone: string) =>
    changeContactPhone(business, company, giulia, anna, channel.id, phone);
  const number = async () => (await readContact(business, company, giulia, anna))?.channels;
  await change(wrong);
  const first = await fact(anna, "core.contact.phone_changed", giulia);
  expect(first).toEqual({
    id: first.id,
    action: "core.contact.phone_changed",
    version: 1,
    actorName: "Giulia",
    outcome: "succeeded",
    occurredAt: first.occurredAt,
    canUndo: true,
  });
  expect(await history(luca, anna)).toBeNull();
  expect(await history(luca, randomUUID())).toBeNull();
  for (const target of [anna, randomUUID(), paolo]) {
    await expect(undoContact(luca, target, first.id)).rejects.toMatchObject({ reason: "database" });
  }
  expect(await number()).toEqual([{ ...channel, value: wrong }]);
  await change(other);
  await expect(undoContact(giulia, anna, first.id)).rejects.toBeInstanceOf(ActionDeniedError);
  expect(await number()).toEqual([{ ...channel, value: other }]);
  await change(wrong);
  await undoContact(giulia, anna, first.id);
  expect(await number()).toEqual([{ ...channel, value: original }]);
  const inverse = await fact(anna, "core.contact.phone_changed");
  await undoContact(giulia, anna, inverse.id);
  expect(await number()).toEqual([{ ...channel, value: wrong }]);

  const share = await admin.query<{ id: string }>(
    "insert into weft.record_shares (company_id,resource,record_id,user_id) values ($1,'contact',$2,$3) returning id",
    [company, anna, luca.id],
  );
  expect((await history(luca, anna))?.rows.map(({ action }) => action)).toEqual(
    (await history(giulia, anna))?.rows.map(({ action }) => action),
  );
  await admin.query("delete from weft.record_shares where id = $1", [share.rows[0]?.id]);
  expect(await history(luca, anna)).toBeNull();
});

it("uses the declared inverse for contact status and becoming a customer", async () => {
  const statuses = await readContactStatuses(business, company, owner);
  const start = (await readContactStatus(business, company, giulia, anna))?.statusId;
  const second = statuses.find(({ id, type }) => id !== start && type === "open");
  if (!start || !second) throw new Error("missing status fixture");
  expect(await setContactStatus(business, company, giulia, anna, second.id)).toBe(true);
  const changed = await fact(anna, "core.contact.status_changed");
  await undoContact(giulia, anna, changed.id);
  expect((await readContactStatus(business, company, giulia, anna))?.statusId).toBe(start);
  const customer = await markContactCustomer(business, company, giulia, anna);
  expect(customer).not.toBeNull();
  await undoContact(giulia, anna, (await fact(anna, "core.contact.became_customer")).id);
  expect((await readContactStatus(business, company, giulia, anna))?.statusId).toBe(start);
});

it("restores status labels and ordering and refuses a status hidden from a salesperson", async () => {
  const statuses = await readContactStatuses(business, company, owner);
  const status = statuses.find((s) => s.parentId === null && s.position === 1);
  if (!status) throw new Error("missing status");
  const get = () => readRecordHistory(business, company, owner, "contact_status", status.id);
  const undo = (id: string) =>
    undoHistory(business, company, owner, "contact_status", status.id, id);
  const initial = statuses.map(({ id, position }) => ({ id, position }));
  await editContactStatus(business, company, owner, status.id, {
    label: "Da sentire",
    colour: status.colour,
  });
  const changed = (await get())?.rows[0];
  if (!changed) throw new Error("missing status edit fact");
  expect(
    await readRecordHistory(business, company, giulia, "contact_status", status.id),
  ).toBeNull();
  await undo(changed.id);
  expect(
    (await readContactStatuses(business, company, owner)).find(({ id }) => id === status.id)?.label,
  ).toBe(status.label);
  expect(await moveContactStatus(business, company, owner, status.id, "down")).toBe(true);
  const moved = (await get())?.rows[0];
  if (!moved) throw new Error("missing status move fact");
  await undo(moved.id);
  expect(
    (await readContactStatuses(business, company, owner)).map(({ id, position }) => ({
      id,
      position,
    })),
  ).toEqual(initial);
});

it("uses relation history from both endpoints and refuses an endpoint the viewer cannot read", async () => {
  await setContactRelation(business, company, owner, anna, {
    relatedId: paolo,
    expectedRevision: null,
    type: "family",
    direction: null,
  });
  const event = await fact(paolo, "core.contact.relation_changed");
  expect((await fact(anna, "core.contact.relation_changed")).id).toBe(event.id);
  expect((await history(giulia, anna))?.rows.some(({ id }) => id === event.id)).toBe(false);
  expect((await history(luca, paolo))?.rows.some(({ id }) => id === event.id)).toBe(false);
  await expect(undoContact(luca, paolo, event.id)).rejects.toMatchObject({ reason: "database" });
  await undoContact(owner, paolo, event.id);
  expect((await readContactRelations(business, company, owner, anna))?.relations).toEqual([]);
  const inverse = await fact(paolo, "core.contact.relation_changed");
  await undoContact(owner, paolo, inverse.id);
  expect(
    (await readContactRelations(business, company, owner, anna))?.relations.map(({ id, type }) => ({
      id,
      type,
    })),
  ).toEqual([{ id: paolo, type: "family" }]);
  await undoContact(owner, anna, event.id);
});

it("runs merge, unmerge and task inverses through record history", async () => {
  const absorbed = await createContact(business, company, owner, {
    kind: "person",
    name: "Anna Compiti",
    siteId: milano,
  });
  await addContactActivity(business, company, owner, absorbed, {
    kind: "task",
    assignee: owner.id,
    title: "Preparare",
    localTime: "2030-05-08T10:00",
  });
  const rows = () =>
    readContactActivities(business, company, owner, absorbed).then((view) => view?.rows);
  const task = (await rows())?.[0];
  if (!task?.revision) throw new Error("missing task");
  const completed = await changeContactTask(business, company, owner, absorbed, {
    operation: "complete",
    task: task.id,
    revision: task.revision,
  });
  await undoContact(owner, absorbed, completed);
  const reverted = (await fact(absorbed, "core.contact.task_changed")).id;
  expect(await rows()).toEqual([{ ...task, revision: reverted }]);
  await undoContact(owner, absorbed, reverted);
  expect((await rows())?.[0]?.completed).toBe(true);
  await undoContact(owner, absorbed, completed);
  expect((await rows())?.[0]?.completed).toBe(false);

  await mergeContacts(business, company, owner, paolo, absorbed);
  const merged = await fact(paolo, "core.contact.merged");
  expect(await history(owner, absorbed)).toBeNull();
  await undoContact(owner, paolo, merged.id);
  expect((await rows())?.map(({ id, title }) => ({ id, title }))).toEqual([
    { id: task.id, title: task.title },
  ]);
  const unmerged = await fact(paolo, "core.contact.unmerged");
  await undoContact(owner, paolo, unmerged.id);
  expect(await history(owner, absorbed)).toBeNull();
  await undoContact(owner, paolo, (await fact(paolo, "core.contact.merged")).id);
  expect((await rows())?.[0]?.id).toBe(task.id);
});

it("audits an owner actor search with a written reason and returns fact metadata only", async () => {
  const search = (viewer: PersonActor, reason: string) =>
    searchAuditActor(business, company, viewer, giulia.id, reason);
  await expect(search(luca, "Verifica")).rejects.toBeInstanceOf(ActionDeniedError);
  await expect(search(owner, " \t\n ")).rejects.toEqual(new HistoryInputError("reason"));
  const facts = await search(owner, "  Verifica\u0007 della scheda  ");
  expect(facts.rows.some(({ action }) => action === "core.contact.created")).toBe(true);
  expect(Object.keys(facts.rows[0] ?? {}).sort()).toEqual([
    "action",
    "id",
    "kind",
    "occurredAt",
    "outcome",
    "target",
    "version",
  ]);
  const recorded = await admin.query(
    `select f.actor_name, c.body from weft.audit_facts f join weft.audit_content c on c.fact_id = f.id
      where f.action_id = 'core.audit.actor_searched'`,
  );
  expect(recorded.rows).toEqual([
    { actor_name: owner.id, body: { previous: [giulia.id, "Verifica della scheda"] } },
  ]);
});

it("runs daily retention in bounded passes and keeps the full twelve months", async () => {
  const active = randomUUID();
  await admin.query(
    `insert into weft.audit_facts
      (company_id, id, action_id, action_version, actor_kind, actor_name, via, target_kind, target_id, outcome, occurred_at)
      values ($1,$2,'core.contact.created',1,'user',$3,'web','contact',$4,'succeeded',statement_timestamp() - interval '12 months' + interval '1 day')`,
    [company, active, giulia.id, anna],
  );
  await admin.query(
    `with expired as (
      insert into weft.audit_facts
      (company_id,id,action_id,action_version,actor_kind,actor_name,via,target_kind,target_id,outcome,occurred_at)
      select $1,gen_random_uuid(),'core.contact.created',1,'user',$2,'web','contact',$3,'succeeded','2000-01-01Z'
      from generate_series(1,101) returning id
    )
    insert into weft.audit_content(company_id,fact_id,body,created_at,expires_at)
    select $1,id,'{}','2000-01-01Z','2000-12-30Z' from expired`,
    [company, giulia.id, anna],
  );
  const count = async () =>
    (
      await admin.query(
        `select (select count(*)::int from weft.audit_facts where occurred_at = '2000-01-01Z') as expired,
            (select count(*)::int from weft.audit_content where created_at = '2000-01-01Z') as bodies,
            exists (select from weft.audit_facts where id = $1) as active`,
        [active],
      )
    ).rows;
  const jobs = new pg.Pool({ connectionString: database.urlFor(JOBS_ROLE) });
  try {
    expect(await count()).toEqual([{ expired: 101, bodies: 101, active: true }]);
    await runOnce(jobs, company, { stopAfterClaim: true });
    expect(await count()).toEqual([{ expired: 1, bodies: 1, active: true }]);
    await runOnce(jobs, company);
    expect(await count()).toEqual([{ expired: 0, bodies: 0, active: true }]);
    await runOnce(jobs, company);
    expect(await count()).toEqual([{ expired: 0, bodies: 0, active: true }]);
  } finally {
    await jobs.end();
  }
});

it("pages record facts by timestamp and id and treats a foreign cursor like a missing one", async () => {
  const local = await createContact(business, company, giulia, {
    kind: "person",
    name: "Anna Cronologia",
    siteId: milano,
  });
  const foreign = (await fact(paolo, "core.contact.created")).id;
  const inserted = await admin.query<{ id: string }>(
    `insert into weft.audit_facts
      (company_id,id,action_id,action_version,actor_kind,actor_name,via,target_kind,target_id,outcome,occurred_at)
      select $1,gen_random_uuid(),'core.contact.note_added',1,'user',$2,'web','contact',$3,'succeeded',statement_timestamp()
        from generate_series(1,55) returning id`,
    [company, giulia.id, local],
  );
  const ids = inserted.rows
    .map(({ id }) => id)
    .sort()
    .reverse();
  const first = await history(giulia, local);
  expect(first?.rows.map(({ id }) => id)).toEqual(ids.slice(0, 50));
  expect(first?.next).toBe(ids[49]);
  expect(await history(giulia, local, foreign)).toEqual(first);
  expect(await history(giulia, local, randomUUID())).toEqual(first);
  const next = await history(giulia, local, first?.next ?? undefined);
  expect(next?.rows.slice(0, 5).map(({ id }) => id)).toEqual(ids.slice(50));
  expect(next?.rows.at(-1)?.action).toBe("core.contact.created");
  expect(next?.next).toBeNull();
});

it("refuses an inverse when the session is revoked while the action waits for the team lock", async () => {
  const contact = await createContact(business, company, giulia, {
    kind: "person",
    name: "Anna Verifica",
    siteId: milano,
    phone: "+39 02 0000 0101",
  });
  const channel = (await readContact(business, company, giulia, contact))?.channels[0];
  if (!channel) throw new Error("missing phone fixture");
  await changeContactPhone(business, company, giulia, contact, channel.id, "+39 02 0000 0102");
  const source = await fact(contact, "core.contact.phone_changed");
  const session = await actor(giulia.id);
  const blocker = await database.connect("admin");
  let pending: Promise<unknown> | undefined;
  try {
    await blocker.query("begin");
    await blocker.query("select weft.lock_team($1)", [company]);
    pending = undoContact(session, contact, source.id).catch((error: unknown) => error);
    await expect
      .poll(async () => {
        const current = await admin.query<{ waiting: boolean }>(
          `select exists (select from pg_stat_activity where datname = current_database()
          and query = 'select weft.prepare_history_undo($1, $2, $3, $4) as input'
          and wait_event = 'advisory') as waiting`,
        );
        return current.rows[0]?.waiting;
      })
      .toBe(true);
    await admin.query("delete from weft_auth.sessions where token = $1", [session.session]);
  } finally {
    await blocker.query("rollback");
    await blocker.end();
    await pending;
  }
  expect(await pending).toBeInstanceOf(ActionDeniedError);
  expect(await pending).toMatchObject({ reason: "database" });
  expect((await readContact(business, company, giulia, contact))?.channels).toEqual([
    { ...channel, value: "+39 02 0000 0102" },
  ]);
});
