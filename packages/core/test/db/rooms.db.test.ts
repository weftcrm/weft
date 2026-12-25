// SPDX-License-Identifier: AGPL-3.0-only
// The reads of 0150 for Home, Agenda and the contact list, as each person may use them.
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type ActivityInput,
  AFTER_SALES,
  addContactActivity,
  addContactNote,
  BUSINESS_ROLE,
  changeAfterSales,
  changeContactTask,
  configureAgenda,
  createContact,
  createOwner,
  createPerson,
  createSite,
  installOfficialPlugin,
  issueInstallCode,
  mergeContacts,
  personRights,
  RUNTIME_ROLE,
  readAgenda,
  readAgendaDays,
  readContactDirectory,
  readOverdueTasks,
  readRecentContacts,
  readRoles,
  setPersonRoles,
  setPersonSites,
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
let today: string;

const actor = async (id: string): Promise<WebActor> => ({
  kind: "user",
  id,
  credential: { kind: "web" as const, session: await openFullSession(database, id) },
});

/** The day `offset` days from the agenda's today. */
function day(offset: number): string {
  const date = new Date(`${today}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

const contact = (who: WebActor, name: string, siteId = milano) =>
  createContact(business, company, who, { kind: "person", name, siteId });

const plan = (who: WebActor, target: string, input: Omit<ActivityInput, "assignee">) =>
  addContactActivity(business, company, who, target, {
    ...input,
    assignee: input.kind === "task" ? who.id : null,
  });

const late = (who: WebActor) => readOverdueTasks(business, company, who);
const due = (who: WebActor, only: boolean) =>
  readContactDirectory(business, company, who, {}, false, undefined, only);
const recent = async (who: WebActor, limit = 6) =>
  (await readRecentContacts(business, company, who, limit)).map((row) => row.name);
const assign = (target: string, person: string) =>
  admin.query("update weft.contacts set assignee = $2 where id = $1", [target, person]);

beforeAll(async () => {
  database = await createTestDatabase();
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
  if (!sales) throw new Error("the sales role is missing");
  const salesperson = async (name: string, site: string) => {
    const id = await createPerson(
      business,
      company,
      owner,
      { name, email: `${name.toLowerCase()}@example.test` },
      passwordHash,
    );
    await setPersonRoles(business, company, owner, id, [sales.id]);
    await setPersonSites(business, company, owner, id, [site]);
    return actor(id);
  };
  giulia = await salesperson("Giulia", milano);
  luca = await salesperson("Luca", torino);
  today = (await readAgenda(business, company, giulia)).day;
});

afterAll(async () => {
  await admin?.end();
  await business?.end();
  await runtime?.end();
  await database?.drop();
});

it("lists the open tasks of earlier days for the person who must do them, until they may no longer see the contact", async () => {
  const anna = await contact(giulia, "Anna");
  const bruno = await contact(giulia, "Bruno");
  const task = (title: string, offset: number) =>
    ({ kind: "task", title, localTime: `${day(offset)}T10:00` }) as const;
  await plan(giulia, anna, task("Yesterday", -1));
  await plan(giulia, bruno, task("Last week", -7));
  await plan(giulia, anna, task("Today", 0));
  await plan(giulia, anna, { ...task("Old call", -1), kind: "call" });
  const list = await late(giulia);
  expect(
    list.rows.map(({ title, contactName, editable }) => [title, contactName, editable]),
  ).toEqual([
    ["Last week", "Bruno", true],
    ["Yesterday", "Anna", true],
  ]);
  expect(list.more).toBe(false);
  // The owner sees both contacts, but the tasks are not theirs to do.
  expect((await late(owner)).rows).toEqual([]);

  const first = list.rows[0];
  if (!first) throw new Error("the late task is missing");
  const change = await changeContactTask(business, company, giulia, bruno, {
    operation: "complete",
    task: first.id,
    revision: first.revision ?? "",
  });
  expect((await late(giulia)).rows.map(({ title }) => title)).toEqual(["Yesterday"]);
  await changeContactTask(business, company, giulia, bruno, {
    operation: "undo",
    revision: change,
  });
  expect((await late(giulia)).rows).toHaveLength(2);

  // The contact passes to a colleague. The task still names Giulia, who sees it no more.
  await assign(bruno, owner.id);
  expect((await late(giulia)).rows.map(({ title }) => title)).toEqual(["Yesterday"]);
  await assign(bruno, giulia.id);
});

it("says when more than fifty tasks are late", async () => {
  const many = await contact(luca, "Molti compiti", torino);
  await admin.query(
    `insert into weft.activities(company_id,id,contact_id,origin_id,kind,title,assignee,created_by,scheduled_local,scheduled_at,time_zone)
     select $1,gen_random_uuid(),$2,$2,'task','Task '||i,$3,$3,$4::date+make_interval(mins=>i),
       ($4::date+make_interval(mins=>i)) at time zone 'Europe/Rome','Europe/Rome' from generate_series(1,51) i`,
    [company, many, luca.id, day(-2)],
  );
  const list = await late(luca);
  expect(list.rows).toHaveLength(50);
  expect(list.more).toBe(true);
  expect(list.rows[0]?.title).toBe("Task 1");
});

it("names the days with an activity or a visit of the reader, and no other day", async () => {
  const carla = await contact(giulia, "Carla");
  await plan(giulia, carla, { kind: "meeting", title: "Visit", localTime: "2031-03-03T11:00" });
  await plan(giulia, carla, { kind: "call", title: "Call", localTime: "2031-03-03T15:00" });
  await plan(owner, carla, { kind: "call", title: "Of the owner", localTime: "2031-03-04T15:00" });
  const days = (who: WebActor, visits: boolean) =>
    readAgendaDays(business, company, who, "2031-02-24", "2031-04-06", visits);
  expect(await days(giulia, false)).toEqual(["2031-03-03"]);
  expect(await days(owner, false)).toEqual(["2031-03-04"]);
  expect(await days(luca, true)).toEqual([]);

  await installOfficialPlugin(business, company, owner, AFTER_SALES);
  const step = (input: Record<string, unknown>) =>
    changeAfterSales(business, company, giulia, input);
  const id = await step({ op: "create", contact: carla, kind: "ticket", detail: "Door" });
  await step({ id, op: "assign", version: 1, assignee: giulia.id });
  await step({ id, op: "schedule", version: 2, local: "2031-03-06T09:30" });
  expect(await days(giulia, true)).toEqual(["2031-03-03", "2031-03-06"]);
  expect(await days(giulia, false)).toEqual(["2031-03-03"]);
  expect(await days(owner, true)).toEqual(["2031-03-04"]);
  // The visit follows its contact through a merge, and goes away with an order out of reach.
  const joined = await contact(giulia, "Carla Rossi");
  await mergeContacts(business, company, owner, joined, carla);
  expect(await days(giulia, true)).toEqual(["2031-03-03", "2031-03-06"]);
  await admin.query("update weft.after_sales set order_id = $2 where id = $1", [id, randomUUID()]);
  expect(await days(giulia, true)).toEqual(["2031-03-03"]);
  await admin.query("update weft.after_sales set order_id = null where id = $1", [id]);
  await assign(joined, owner.id);
  expect(await days(giulia, true)).toEqual([]);

  await expect(
    readAgendaDays(business, company, giulia, "2031-01-01", "2031-02-12", false),
  ).rejects.toMatchObject({ code: "22007" });
});

it("puts a visit near midnight on the day of its site, at both ends of the range", async () => {
  const lontano = await createSite(business, company, owner, "Lontano");
  // Nine hours behind the zone of the company, which Milano follows.
  await admin.query("update weft.sites set time_zone = 'America/Los_Angeles' where id = $1", [
    lontano,
  ]);
  await setPersonSites(business, company, owner, giulia.id, [milano, lontano]);
  const visit = async (site: string, local: string) => {
    const target = await contact(giulia, `Visita ${local}`, site);
    const step = (input: Record<string, unknown>) =>
      changeAfterSales(business, company, giulia, input);
    const id = await step({ op: "create", contact: target, kind: "ticket", detail: "Door" });
    await step({ id, op: "assign", version: 1, assignee: giulia.id });
    await step({ id, op: "schedule", version: 2, local });
  };
  for (const local of ["2031-05-04T23:45", "2031-05-05T00:15", "2031-05-07T23:45"]) {
    await visit(milano, local);
    await visit(lontano, local);
  }
  await visit(milano, "2031-05-08T00:15");
  await visit(lontano, "2031-05-08T00:15");
  const days = (from: string, to: string) =>
    readAgendaDays(business, company, giulia, from, to, true);
  expect(await days("2031-05-05", "2031-05-07")).toEqual(["2031-05-05", "2031-05-07"]);
  expect(await days("2031-05-06", "2031-05-06")).toEqual([]);
  expect(await days("2031-05-04", "2031-05-08")).toEqual([
    "2031-05-04",
    "2031-05-05",
    "2031-05-07",
    "2031-05-08",
  ]);

  // With the visits of the far site only, no visit of the other one can fill a day in its place.
  await setPersonSites(business, company, owner, giulia.id, [lontano]);
  expect(await days("2031-05-05", "2031-05-07")).toEqual(["2031-05-05", "2031-05-07"]);
  expect(await days("2031-05-08", "2031-05-09")).toEqual(["2031-05-08"]);
  await setPersonSites(business, company, owner, giulia.id, [milano]);
});

it("counts and filters the contacts to call back by their open work, not by their status", async () => {
  await admin.query("delete from weft.activities");
  const names = [
    "Compito oggi",
    "Compito domani",
    "Chiamata oggi",
    "Chiamata ieri",
    "Chiamata fatta",
  ];
  const ids = new Map<string, string>();
  for (const name of names) ids.set(name, await contact(giulia, name));
  const at = (offset: number) => `${day(offset)}T09:00`;
  const on = (name: string) => ids.get(name) ?? "";
  await configureAgenda(business, company, owner, {
    revision: null,
    code: "answered",
    en: "Answered",
    it: "Ha risposto",
    active: true,
  });
  await plan(giulia, on("Compito oggi"), { kind: "task", title: "a", localTime: at(0) });
  await plan(giulia, on("Compito domani"), { kind: "task", title: "b", localTime: at(1) });
  await plan(giulia, on("Chiamata oggi"), { kind: "call", title: "c", localTime: at(0) });
  await plan(giulia, on("Chiamata ieri"), { kind: "call", title: "d", localTime: at(-1) });
  await plan(giulia, on("Chiamata fatta"), {
    kind: "call",
    title: "e",
    localTime: at(0),
    outcome: "answered",
  });
  const expected = ["Chiamata oggi", "Compito oggi"];
  const filtered = await due(giulia, true);
  expect(filtered.rows.map(({ name }) => name)).toEqual(expected);
  expect(filtered.total).toBe(2);
  const counted = await due(giulia, false);
  expect(counted.counts.due).toBe(2);
  // Without the question the answer is the one of the earlier function, field by field.
  const { due: _, ...counts } = counted.counts;
  expect(await readContactDirectory(business, company, giulia, {}, false)).toEqual({
    ...counted,
    counts,
  });
  // Another person at the site of the contact, and one who cannot see it.
  expect((await due(owner, true)).rows.map(({ name }) => name)).toEqual(expected);
  expect((await due(luca, true)).total).toBe(0);
  expect((await due(luca, false)).counts.due).toBe(0);
});

it("hides in all three reads the work that comes from, or is about, a contact out of reach", async () => {
  await admin.query("delete from weft.activities");
  const hidden = await contact(owner, "Fuori portata", torino);
  const names = ["Libero", "Origine", "Soggetto", "Riservato", "Finito", "Misto"];
  const ids = new Map<string, string>();
  for (const name of names) ids.set(name, await contact(giulia, name));
  // One task for each contact, each on its own day. "Misto" has a hidden task and a free one.
  const add = async (name: string, offset: number, origin = ids.get(name)) => {
    const row = await admin.query<{ id: string }>(
      `insert into weft.activities(company_id,id,contact_id,origin_id,kind,title,assignee,created_by,scheduled_local,scheduled_at,time_zone)
       select $1,gen_random_uuid(),$2,$3,'task',$4,$5,$5,t,t at time zone 'Europe/Rome','Europe/Rome'
         from (select $6::date + time '09:00' as t) x returning id`,
      [company, ids.get(name), origin, name, giulia.id, day(offset)],
    );
    return row.rows[0]?.id;
  };
  const about = (activity: string | undefined, restricted: boolean, ended: boolean) =>
    admin.query(
      `insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted,ended_at)
       values($1,'activity',$2,$3,'user','Persona',$4,case when $5 then now() end)`,
      [company, activity, hidden, restricted, ended],
    );
  await add("Libero", -9);
  await add("Origine", -8, hidden);
  await about(await add("Soggetto", -7), false, false);
  await about(await add("Riservato", -6), true, false);
  await about(await add("Finito", -5), false, true);
  await add("Misto", -4, hidden);
  await add("Misto", -4);

  const seen = ["Libero", "Finito", "Misto"];
  expect((await late(giulia)).rows.map(({ title }) => title)).toEqual(seen);
  expect(await readAgendaDays(business, company, giulia, day(-20), day(20), true)).toEqual([
    day(-9),
    day(-5),
    day(-4),
  ]);
  expect((await due(giulia, true)).rows.map(({ name }) => name)).toEqual([...seen].sort());
  expect((await due(giulia, false)).counts.due).toBe(3);
  // The owner has both sites, so only the restricted entry stays out of the count.
  await setPersonSites(business, company, owner, owner.id, [milano, torino]);
  expect((await due(owner, true)).rows.map(({ name }) => name)).toEqual(
    names.filter((name) => name !== "Riservato").sort(),
  );
});

it("orders the contacts by the last work of the reader and gives back none that passed to a colleague", async () => {
  const worked = await contact(giulia, "Lavorato");
  const passed = await contact(giulia, "Passato");
  const absorbed = await contact(giulia, "Assorbito");
  const survivor = await contact(giulia, "Rimasto");
  const note = (who: WebActor, target: string) =>
    addContactNote(business, company, who, target, "A note");
  await note(giulia, passed);
  await note(giulia, worked);
  expect((await recent(giulia)).slice(0, 2)).toEqual(["Lavorato", "Passato"]);

  // Work on a contact that was merged away counts for the one that stays.
  await note(giulia, absorbed);
  await mergeContacts(business, company, owner, survivor, absorbed);
  expect((await recent(giulia)).slice(0, 3)).toEqual(["Rimasto", "Lavorato", "Passato"]);

  // The work of somebody else gives no place in the list of the reader.
  await note(owner, passed);
  expect((await recent(giulia))[0]).toBe("Rimasto");
  expect((await recent(owner))[0]).toBe("Passato");

  await assign(passed, owner.id);
  expect(await recent(giulia, 50)).not.toContain("Passato");
  expect(await recent(luca, 50)).toEqual(["Molti compiti"]);

  // The rows have the masks of the list.
  const listed = (await readContactDirectory(business, company, giulia, { limit: 500 }, false))
    .rows;
  const rows = await readRecentContacts(business, company, giulia, 50);
  const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
  expect([...rows].sort(byId)).toEqual([...listed].sort(byId));
});

it("gives the reads of the rooms to the business role only, each with a fixed search path", async () => {
  const names = ["agenda_overdue", "agenda_days", "contact_directory_due", "contacts_recent"];
  const found = await admin.query<{ name: string; config: string; grantees: string[] }>(
    `select p.proname as name, array_to_string(p.proconfig, ',') as config,
       array(select case when a.grantee = 0 then 'public' else a.grantee::regrole::text end
         from aclexplode(p.proacl) a where a.grantee <> p.proowner) as grantees
       from pg_proc p where p.pronamespace = 'weft'::regnamespace and p.proname = any($1)`,
    [names],
  );
  // 0155 gives the first two a second form, for one shop.
  expect(found.rows.map(({ name }) => name).sort()).toEqual(
    [...names, "agenda_overdue", "agenda_days"].sort(),
  );
  for (const row of found.rows) {
    expect(row.config, row.name).toContain('search_path=""');
    expect(row.grantees, row.name).toEqual([BUSINESS_ROLE]);
  }
  // Without a proved session none of them answers.
  await expect(
    withCompany(business, company, (client) => client.query("select weft.agenda_overdue()")),
  ).rejects.toMatchObject({ code: "42501" });
});

it("never shows an erased person again, not even to who erased them", async () => {
  const gone = await contact(owner, "Erased Person");
  const stays = await contact(owner, "Staying Person");
  await plan(owner, gone, { kind: "task", title: "Call back", localTime: `${day(-1)}T10:00` });
  const all = async () => {
    const lists = [await due(owner, false), await due(owner, true)];
    const plain = await readContactDirectory(business, company, owner, {}, false);
    const names = (await readRecentContacts(business, company, owner, 50)).map(({ id }) => id);
    return {
      ids: [...lists, plain].map((list) => list.rows.some(({ id }) => id === gone)),
      counts: plain.counts.all,
      recent: names.includes(gone),
      tasks: (await late(owner)).rows.length,
    };
  };
  const before = await all();
  expect(before).toMatchObject({ ids: [true, true, true], recent: true });
  expect(await personRights(business, company, owner, gone, "erase")).toEqual({ review: false });
  const after = await all();
  expect(after).toEqual({
    ids: [false, false, false],
    counts: before.counts - 1,
    recent: false,
    tasks: before.tasks - 1,
  });
  expect((await recent(owner, 50)).includes("—")).toBe(false);
  expect((await due(owner, false)).rows.some(({ id }) => id === stays)).toBe(true);
});
