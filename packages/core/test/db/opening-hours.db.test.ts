// SPDX-License-Identifier: AGPL-3.0-only
// The opening hours of a site, and the hours that are free. The moment of the question is
// given to the reading, so every date here is fixed: Monday 3 March 2031, 09:00 in Italy.
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  ActionDeniedError,
  ActionFailedError,
  addContactActivity,
  BUSINESS_ROLE,
  createContact,
  createOwner,
  createPerson,
  createSite,
  deactivatePerson,
  issueInstallCode,
  performAction,
  RUNTIME_ROLE,
  readRoles,
  readSiteHours,
  SITE_HOURS_SET_REF,
  type SiteHours,
  SiteHoursStaleError,
  setPersonRoles,
  setPersonSites,
  setSiteHours,
  withCompany,
} from "../../src/index.ts";
import {
  createTestDatabase,
  openFullSession,
  type TestDatabase,
  type WebActor,
} from "../../src/testing.ts";

import { HOURS_MUTANTS } from "./opening-hours.mutants.ts";
import { applyMutant } from "./record-permission.mutants.ts";

const company = randomUUID();
const passwordHash = async () => "hash-of-a-fixture-password";
const NOW = "2031-03-03T08:00:00Z";
let database: TestDatabase;
let runtime: pg.Pool;
let business: pg.Pool;
let admin: pg.Client;
let owner: WebActor;
let manager: WebActor;
let anna: WebActor;
let bruno: WebActor;
let milano: string;
let torino: string;
let customer: string;

const actor = async (id: string): Promise<WebActor> => ({
  kind: "user",
  id,
  credential: { kind: "web" as const, session: await openFullSession(database, id) },
});
const week = (weekdays: number[], opens: string, closes: string) =>
  weekdays.map((weekday) => ({ weekday, day: null, opens, closes }));
const date = (day: string, opens: string | null = null, closes: string | null = null) => ({
  weekday: null,
  day,
  opens,
  closes,
});
const base = (): SiteHours => ({
  minutes: 60,
  gap: 0,
  notice: 0,
  daysAhead: 60,
  receivers: [anna.id],
  hours: week([1, 2, 3, 4, 5, 6], "09:00", "12:00"),
});
const markOf = async (site: string) =>
  (await readSiteHours(business, company, owner)).find((view) => view.id === site)?.mark ?? "";
const save = async (change: Partial<SiteHours> = {}, site = milano) =>
  setSiteHours(business, company, owner, site, await markOf(site), { ...base(), ...change });

/** The error of `work`, or null when it goes well. */
const end = (work: Promise<unknown>): Promise<Error | null> =>
  work.then(
    () => null,
    (error: Error) => error,
  );

/** The free hours, as the database gives them to the code of the server. */
async function rows(from: string, days = 1, now = NOW, site = milano) {
  await admin.query("select set_config('weft.company_id', $1, false)", [company]);
  return (
    await admin.query<{ starts: Date; local: string }>(
      "select * from weft.site_free_hours($1, $2, $3, $4)",
      [site, from, days, now],
    )
  ).rows;
}
const free = async (from: string, days = 1, now = NOW, site = milano) =>
  (await rows(from, days, now, site)).map((row) =>
    days === 1 ? row.local.slice(11) : row.local.slice(5),
  );

async function meet(
  who: WebActor,
  local: string,
  kind: "meeting" | "call" = "meeting",
): Promise<string> {
  await addContactActivity(business, company, who, customer, {
    kind,
    title: "Prova del letto",
    localTime: local,
    assignee: null,
  });
  const { rows: found } = await admin.query<{ id: string }>(
    "select id from weft.activities where assignee = $1 and scheduled_local = $2",
    [who.id, local],
  );
  return found[0]?.id ?? "";
}
/** The Google Calendar of a person, as calendar.ts leaves it. */
const google = (who: WebActor, events: object, more: { links?: object; read?: boolean } = {}) =>
  admin.query(
    `insert into weft.calendar_accounts
       (company_id, person, identity_hash, sealed, private_events, links, window_day)
     values ($1, $2::uuid, $2::uuid::text, 'x', $3, $4, $5)`,
    [company, who.id, events, more.links ?? {}, more.read === false ? null : "2031-03-03"],
  );
const at = (instant: string) => Date.parse(instant);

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
      { code, name: "Marta", email: "marta@example.test" },
      passwordHash,
    ),
  );
  milano = await createSite(business, company, owner, "Milano");
  torino = await createSite(business, company, owner, "Torino");
  const roles = await readRoles(business, company, owner);
  const person = async (name: string, role: string) => {
    const id = await createPerson(
      business,
      company,
      owner,
      { name, email: `${name.toLowerCase()}@example.test` },
      passwordHash,
    );
    await setPersonRoles(business, company, owner, id, [
      roles.find((item) => item.readyKey === role)?.id ?? "",
    ]);
    await setPersonSites(business, company, owner, id, [milano]);
    return actor(id);
  };
  manager = await person("Gina", "site_manager");
  anna = await person("Anna", "sales");
  bruno = await person("Bruno", "sales");
  await setPersonSites(business, company, owner, owner.id, [milano]);
  customer = await createContact(business, company, owner, {
    kind: "person",
    name: "Carla Segreta",
    siteId: milano,
  });
  await admin.query("update weft.role_grants set scope = 'all' where resource = 'contact'");
  await applyMutant(admin, HOURS_MUTANTS, process.env.WEFT_RECORD_MUTANT);
}, 120_000);

beforeEach(async () => {
  await admin.query("delete from weft.activities");
  await admin.query("delete from weft.after_sales");
  await admin.query("delete from weft.calendar_accounts");
  await admin.query("delete from weft.calendar_history");
  await admin.query("delete from weft.site_hours");
  await admin.query("delete from weft.site_booking");
});

afterAll(async () => {
  await Promise.all([runtime?.end(), business?.end()]);
  await database?.drop();
});

it("offers the hours of the week, and none on a day closed or on a special day without hours", async () => {
  await save({
    hours: [
      ...week([1], "09:00", "12:00"),
      ...week([1], "15:00", "17:00"),
      ...week([2], "09:00", "11:00"),
      date("2031-03-11"),
      date("2031-03-16", "10:00", "12:00"),
    ],
  });
  expect(await free("2031-03-10")).toEqual(["09:00", "10:00", "11:00", "15:00", "16:00"]);
  expect(await free("2031-03-04")).toEqual(["09:00", "10:00"]);
  expect(await free("2031-03-11"), "day closed").toEqual([]);
  expect(await free("2031-03-12")).toEqual([]);
  // A Sunday, open for one day.
  expect(await free("2031-03-16")).toEqual(["10:00", "11:00"]);
});

it("counts the length of a visit and the pause after it, and never passes the closing hour", async () => {
  await save({ minutes: 45, gap: 15, hours: week([1], "09:00", "11:50") });
  expect(await free("2031-03-10"), "pause").toEqual(["09:00", "10:00", "11:00"]);
  await save({ minutes: 60, gap: 15, hours: week([1], "09:00", "11:50") });
  expect(await free("2031-03-10"), "pause").toEqual(["09:00", "10:15"]);
});

it("keeps the notice, the days ahead and the limit of days", async () => {
  await save({ notice: 60, daysAhead: 7 });
  expect(await free("2031-03-03"), "notice").toEqual(["10:00", "11:00"]);
  await save({ notice: 61, daysAhead: 7 });
  expect(await free("2031-03-03"), "notice").toEqual(["11:00"]);
  expect(await free("2031-03-10")).toEqual(["09:00", "10:00", "11:00"]);
  expect(await free("2031-03-11"), "days ahead").toEqual([]);
  // The days before today are never offered.
  expect((await free("2031-02-20", 31))[0], "past").toBe("03-03T11:00");
  expect((await end(free("2031-03-03", 32)))?.message, "limit of days").toBe("invalid period");
  expect((await end(free("2031-03-03", 0)))?.message).toBe("invalid period");
});

it("takes away an appointment of who receives, and gives its hour back when it is cancelled", async () => {
  await save();
  const visit = await meet(anna, "2031-03-10T10:00");
  await meet(bruno, "2031-03-10T09:00");
  expect(await free("2031-03-10"), "taken").toEqual(["09:00", "11:00"]);
  await admin.query("update weft.activities set calendar_cancelled = true where id = $1", [visit]);
  expect(await free("2031-03-10"), "given back").toEqual(["09:00", "10:00", "11:00"]);
});

it("frees the hour of an appointment that has its outcome already", async () => {
  await save();
  const visit = await meet(anna, "2031-03-10T10:00");
  await admin.query("update weft.activities set outcome_code = 'done' where id = $1", [visit]);
  expect(await free("2031-03-10"), "outcome").toEqual(["09:00", "10:00", "11:00"]);
});

it("gives a meeting the length of a visit, and a call the length in the Google settings", async () => {
  await save({ minutes: 30 });
  await meet(anna, "2031-03-10T09:30");
  await meet(anna, "2031-03-10T10:30", "call");
  expect(await free("2031-03-10"), "length of a visit").toEqual([
    "09:00",
    "10:00",
    "11:00",
    "11:30",
  ]);
  await admin.query(
    `insert into weft.calendar_history (company_id, person, operation, settings)
     values ($1, $2, 'settings', '{"minutes":{"call":45,"meeting":60,"ticket":60,"delivery":60}}')`,
    [company, owner.id],
  );
  expect(await free("2031-03-10"), "length of a call").toEqual(["09:00", "10:00", "11:30"]);
});

it("keeps an appointment outside the hours, which takes only the part it covers", async () => {
  await save();
  const early = await meet(anna, "2031-03-10T08:30");
  await meet(anna, "2031-03-10T20:00");
  expect(await free("2031-03-10")).toEqual(["10:00", "11:00"]);
  await save({ hours: week([1], "14:00", "16:00") });
  expect(await free("2031-03-10")).toEqual(["14:00", "15:00"]);
  const { rows: kept } = await admin.query(
    "select calendar_cancelled from weft.activities where id = $1",
    [early],
  );
  expect(kept).toEqual([{ calendar_cancelled: false }]);
});

it("takes away an after-sales appointment while it is scheduled", async () => {
  await save();
  await admin.query(
    `insert into weft.after_sales
       (company_id, contact_id, site_id, kind, detail, state, assignee, appointment, history)
     values ($1, $2, $3, 'ticket', 'Rete rumorosa', 'scheduled', $4, '2031-03-10T10:00Z', '[]')`,
    [company, customer, milano, anna.id],
  );
  expect(await free("2031-03-10"), "scheduled").toEqual(["09:00", "10:00"]);
  await admin.query("update weft.after_sales set state = 'resolved'");
  expect(await free("2031-03-10"), "resolved").toEqual(["09:00", "10:00", "11:00"]);
});

it("takes away the events of Google, whole days included, but not the ones marked free", async () => {
  await save();
  await google(anna, {
    a: {
      summary: "Dentista",
      etag: "1",
      start: at("2031-03-10T08:30Z"),
      end: at("2031-03-10T09:30Z"),
    },
    b: { summary: "Compleanno", etag: "1", date: "2031-03-11", until: "2031-03-12", free: true },
    c: { summary: "Ferie", etag: "1", date: "2031-03-12", until: "2031-03-15" },
    d: { summary: "Fiera", etag: "1", date: "2031-03-17" },
  });
  expect(await free("2031-03-10"), "event").toEqual(["11:00"]);
  expect(await free("2031-03-11"), "marked free").toEqual(["09:00", "10:00", "11:00"]);
  expect(await free("2031-03-12", 3), "several days").toEqual([]);
  expect(await free("2031-03-15")).toEqual(["09:00", "10:00", "11:00"]);
  expect(await free("2031-03-17")).toEqual([]);
  expect(await free("2031-03-18")).toEqual(["09:00", "10:00", "11:00"]);
});

it("uses the length that an appointment has in Google, until its link ends", async () => {
  await save();
  const visit = await meet(anna, "2031-03-10T09:00");
  const link = {
    item: visit,
    etag: "1",
    start: at("2031-03-10T08:00Z"),
    end: at("2031-03-10T10:00Z"),
  };
  await google(anna, {}, { links: { a: { ...link, actual: true } } });
  expect(await free("2031-03-10"), "length in Google").toEqual(["11:00"]);
  await admin.query(
    `update weft.calendar_accounts set links = jsonb_set(links, '{a,actual}', 'false')`,
  );
  expect(await free("2031-03-10"), "length of Weft").toEqual(["10:00", "11:00"]);
  await admin.query("update weft.calendar_accounts set links = $1", [
    { a: { ...link, actual: true, state: "retired" } },
  ]);
  expect(await free("2031-03-10"), "link ended").toEqual(["10:00", "11:00"]);
});

it("does not offer a person whose connected calendar was never read", async () => {
  await save();
  await google(anna, {}, { read: false });
  expect(await free("2031-03-10"), "never read").toEqual([]);
  expect((await readSiteHours(business, company, owner))[0]?.late, "says never read").toBe(true);
  await admin.query("update weft.calendar_accounts set window_day = '2031-03-03'");
  expect(await free("2031-03-10")).toEqual(["09:00", "10:00", "11:00"]);
  expect((await readSiteHours(business, company, owner))[0]?.late, "says read").toBe(false);
  await admin.query("update weft.calendar_accounts set error_since = now()");
  expect((await readSiteHours(business, company, owner))[0]?.late, "says failed").toBe(true);
});

it("offers an hour while one of the people who receive is free for the whole visit", async () => {
  await save({ receivers: [anna.id, bruno.id] });
  await meet(anna, "2031-03-10T09:00");
  await meet(anna, "2031-03-10T10:00");
  await meet(bruno, "2031-03-10T10:30");
  // At ten each of them is busy for a part of the hour.
  expect(await free("2031-03-10"), "whole visit").toEqual(["09:00", "11:00"]);
});

it("stops counting a person who leaves the site or is deactivated", async () => {
  const leaver = await createPerson(
    business,
    company,
    owner,
    { name: "Dario", email: "dario@example.test" },
    passwordHash,
  );
  await setPersonSites(business, company, owner, leaver, [milano, torino]);
  await save({ receivers: [leaver] });
  expect(await free("2031-03-10")).toHaveLength(3);
  await setPersonSites(business, company, owner, leaver, [torino]);
  expect(await free("2031-03-10"), "left").toEqual([]);
  expect((await readSiteHours(business, company, owner))[0]?.problem, "says nobody").toBe("people");
  await setPersonSites(business, company, owner, leaver, [milano]);
  expect(await free("2031-03-10")).toHaveLength(3);
  await deactivatePerson(business, company, owner, leaver);
  expect(await free("2031-03-10"), "deactivated").toEqual([]);
});

it("does not offer an hour that the clock skips, and offers once an hour that comes twice", async () => {
  await save({ minutes: 30, hours: week([7], "01:00", "04:00") });
  // 30 March 2031: 02:00 becomes 03:00.
  expect(await free("2031-03-30"), "skipped").toEqual(["01:00", "01:30", "03:00", "03:30"]);
  // 26 October 2031: 03:00 becomes 02:00 again.
  const autumn = await rows("2031-10-26", 1, "2031-10-20T08:00:00Z");
  expect(
    autumn.map((row) => `${row.local.slice(11)} ${row.starts.toISOString().slice(11, 16)}`),
    "twice",
  ).toEqual([
    "01:00 23:00",
    "01:30 23:30",
    "02:00 00:00",
    "02:30 00:30",
    "03:00 02:00",
    "03:30 02:30",
  ]);
  // A visit of an hour that starts at 01:30 ends at 03:30, after the site has closed.
  await save({ minutes: 60, hours: week([7], "01:30", "03:00") });
  expect(await free("2031-03-30"), "after closing").toEqual([]);
});

it("reads the hours in the zone of the site", async () => {
  await save();
  await admin.query("update weft.sites set time_zone = 'Europe/London' where id = $1", [milano]);
  try {
    const london = await rows("2031-03-10");
    expect(london[0], "zone").toEqual({
      starts: new Date("2031-03-10T09:00Z"),
      local: "2031-03-10T09:00",
    });
    await google(anna, { a: { summary: "", etag: "1", date: "2031-03-11", until: "2031-03-12" } });
    expect(await free("2031-03-11")).toEqual([]);
    expect(await free("2031-03-12")).toEqual(["09:00", "10:00", "11:00"]);
  } finally {
    await admin.query("update weft.sites set time_zone = null where id = $1", [milano]);
  }
});

it("answers with hours only, the same for a site without hours and for one that does not exist", async () => {
  await save();
  await meet(anna, "2031-03-10T10:00");
  await google(anna, { a: { summary: "Visita medica", etag: "1", date: "2031-03-11" } });
  expect(await rows("2031-03-10", 2), "hours only").toEqual([
    { starts: new Date("2031-03-10T08:00Z"), local: "2031-03-10T09:00" },
    { starts: new Date("2031-03-10T10:00Z"), local: "2031-03-10T11:00" },
  ]);
  expect(await rows("2031-03-10", 1, NOW, torino)).toEqual([]);
  expect(await rows("2031-03-10", 1, NOW, randomUUID())).toEqual([]);
  const { rows: columns } = await admin.query(
    "select proargnames[5:] as names from pg_proc where proname = 'site_free_hours'",
  );
  expect(columns).toEqual([{ names: ["starts", "local"] }]);
});

it("keeps the reading out of reach of every role of the app", async () => {
  for (const pool of [business, runtime])
    await expect(
      withCompany(pool, company, (client) =>
        client.query("select * from weft.site_free_hours($1, '2031-03-10', 1, now())", [milano]),
      ),
    ).rejects.toMatchObject({ code: "42501" });
});

it("tells who configures the site why nothing is free", async () => {
  const view = async () =>
    (await readSiteHours(business, company, owner)).find((item) => item.id === milano);
  expect(await view()).toMatchObject({ saved: null, problem: "hours", next: null, late: false });
  await save({ hours: [] });
  expect(await view()).toMatchObject({ problem: "hours", next: null });
  await save({ receivers: [] });
  expect(await view()).toMatchObject({ problem: "people", next: null });
  // The only day open comes after the first 31 days.
  const later = new Date(Date.now() + 45 * 86_400_000).toISOString().slice(0, 10);
  await save({ hours: [date(later, "09:00", "12:00")] });
  const open = await view();
  expect(open, "later").toMatchObject({
    problem: null,
    zone: "Europe/Rome",
    next: `${later}T09:00`,
  });
  expect(open?.people.map((person) => person.name)).toEqual(
    expect.arrayContaining(["Anna", "Bruno", "Marta"]),
  );
});

it("lets only a person who may change a site read and set its hours", async () => {
  for (const who of [manager, anna]) {
    expect(await readSiteHours(business, company, who), "hidden settings").toEqual([]);
    await expect(
      setSiteHours(business, company, who, milano, await markOf(milano), base()),
    ).rejects.toBeInstanceOf(ActionDeniedError);
  }
  expect((await admin.query("select 1 from weft.site_booking")).rowCount).toBe(0);
});

it("lets one of two changes win, and tells the other that the data changed", async () => {
  await save();
  const seen = await markOf(milano);
  const change = (opens: string) =>
    setSiteHours(business, company, owner, milano, seen, {
      ...base(),
      hours: week([1], opens, "13:00"),
    });
  const results = await Promise.allSettled([change("08:00"), change("10:00")]);
  const lost = results.filter((item) => item.status === "rejected");
  expect(lost, "one lost").toHaveLength(1);
  expect(lost[0]?.reason).toBeInstanceOf(SiteHoursStaleError);
  const { rows: hours } = await admin.query("select opens from weft.site_hours");
  expect(hours).toEqual([{ opens: results[0]?.status === "fulfilled" ? "08:00:00" : "10:00:00" }]);
});

it("refuses a person who no longer works at the site as a change of the data", async () => {
  expect(await end(save({ receivers: [anna.id] }, torino)), "not here").toBeInstanceOf(
    SiteHoursStaleError,
  );
  expect((await admin.query("select 1 from weft.site_booking")).rowCount).toBe(0);
});

it("writes who changed the hours, with the ones before and after", async () => {
  await save();
  await save({ minutes: 90 });
  const { rows: facts } = await admin.query<{ actor_name: string; body: { previous: string[] } }>(
    `select f.actor_name, c.body from weft.audit_facts f join weft.audit_content c on c.fact_id = f.id
      where f.action_id = 'core.site.hours_set' and f.outcome = 'succeeded'
      order by f.occurred_at desc limit 1`,
  );
  expect(facts[0]?.actor_name).toBe(owner.id);
  expect(
    facts[0]?.body.previous.map((text) => JSON.parse(text).minutes),
    "before and after",
  ).toEqual([60, 90]);
});

it("refuses in the database hours that overlap, end before they start or are out of bounds", async () => {
  await save();
  const saved = await markOf(milano);
  const bad: [string, object][] = [
    ["overlap", { hours: [...week([1], "09:00", "12:00"), ...week([1], "11:00", "13:00")] }],
    ["closed and open", { hours: [date("2031-03-11"), date("2031-03-11", "09:00", "10:00")] }],
    ["closed twice", { hours: [date("2031-03-11"), date("2031-03-11")] }],
    ["backwards", { hours: week([1], "12:00", "09:00") }],
    ["weekday", { hours: week([8], "09:00", "12:00") }],
    ["two days", { hours: [{ weekday: 1, day: "2031-03-11", opens: "09:00", closes: "12:00" }] }],
    ["no times", { hours: [{ weekday: 1, day: null, opens: null, closes: null }] }],
    ["minutes", { minutes: 4 }],
    ["gap", { gap: 241 }],
    ["notice", { notice: -1 }],
    ["days ahead", { daysAhead: 61 }],
  ];
  for (const [name, change] of bad)
    expect(
      await end(
        performAction(business, {
          companyId: company,
          actor: owner,
          via: "web",
          action: SITE_HOURS_SET_REF,
          target: { kind: "site", id: milano },
          input: { mark: saved, data: { ...base(), ...change } },
        }),
      ),
      name,
    ).toBeInstanceOf(ActionFailedError);
  expect(await markOf(milano)).toBe(saved);
});

it("reads 31 days with 500 appointments in little time", async () => {
  await save({
    minutes: 30,
    receivers: [anna.id, bruno.id],
    hours: week([1, 2, 3, 4, 5, 6], "08:00", "20:00"),
  });
  await admin.query(
    `insert into weft.activities (company_id, id, contact_id, origin_id, kind, title, assignee,
       created_by, scheduled_at, scheduled_local, time_zone)
     select $1, gen_random_uuid(), $2, $2, 'meeting', 'Prova', case when n % 2 = 0 then $3::uuid else $4::uuid end,
       $3::uuid, t at time zone 'Europe/Rome', t, 'Europe/Rome'
       from generate_series(0, 499) n
       cross join lateral (select timestamp '2031-03-04 08:00' + make_interval(days => n % 27, mins => 30 * (n % 23))) x(t)`,
    [company, customer, anna.id, bruno.id],
  );
  await google(
    anna,
    Object.fromEntries(
      Array.from({ length: 200 }, (_, n) => [
        `e${n}`,
        {
          summary: "",
          etag: "1",
          start: at("2031-03-04T17:00Z") + n * 3_600_000 * 3,
          end: at("2031-03-04T17:30Z") + n * 3_600_000 * 3,
        },
      ]),
    ),
  );
  await rows("2031-03-03", 31);
  const start = performance.now();
  const answer = await rows("2031-03-03", 31);
  const spent = performance.now() - start;
  console.info(`31 days, 500 appointments: ${Math.round(spent)} ms, ${answer.length} hours`);
  expect(answer.length).toBeGreaterThan(50);
  expect(spent).toBeLessThan(1_000);
});
