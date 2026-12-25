// SPDX-License-Identifier: AGPL-3.0-only
// The free hours that a website reads and the booking of one. The moment is fixed: Monday
// 3 March 2031, 09:00 in Italy. The requests pass through the functions of the routes, and the
// worker is one turn of its loop.
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  ActionDeniedError,
  addContactActivity,
  BUSINESS_ROLE,
  bookSiteVisit,
  changeContactAppointment,
  changeSiteKey,
  createContact,
  createOwner,
  createPerson,
  createSite,
  issueInstallCode,
  JOBS_ROLE,
  openNotification,
  personRights,
  RUNTIME_ROLE,
  readContactActivities,
  readNotifications,
  readRoles,
  readSiteHours,
  readSiteKeys,
  readSiteRequests,
  readSiteSlots,
  receiveSiteContact,
  SiteBookingError,
  type SiteHours,
  type SiteKeyChange,
  setPersonRoles,
  setPersonSites,
  setSiteHours,
  settleSiteBooking,
  webTick,
  withCompany,
} from "../../src/index.ts";
import {
  createTestDatabase,
  openFullSession,
  type TestDatabase,
  type WebActor,
} from "../../src/testing.ts";
import { applyMutant } from "./record-permission.mutants.ts";
import { BOOKING_MUTANTS } from "./site-booking.mutants.ts";

const company = randomUUID();
const passwordHash = async () => "hash-of-a-fixture-password";
const NOW = "2031-03-03T08:00:00Z";
let database: TestDatabase;
let runtime: pg.Pool;
let business: pg.Pool;
let jobs: pg.Pool;
let admin: pg.Client;
let owner: WebActor;
let manager: WebActor;
let anna: WebActor;
let bruno: WebActor;
let milano: string;
let torino: string;
let key: string;

const actor = async (id: string): Promise<WebActor> => ({
  kind: "user",
  id,
  credential: { kind: "web" as const, session: await openFullSession(database, id) },
});
const at = (moment: string) =>
  admin.query(
    `create or replace function weft.web_now() returns timestamptz language sql volatile
       set search_path = '' as $$ select '${moment}'::timestamptz $$`,
  );
const viewOf = async (site = milano) =>
  (await readSiteKeys(business, company, owner)).find((view) => view.id === site);
const change = async (what: SiteKeyChange, site = milano) =>
  changeSiteKey(business, company, owner, site, (await viewOf(site))?.key?.id ?? null, what);
const week = (weekdays: number[], opens: string, closes: string) =>
  weekdays.map((weekday) => ({ weekday, day: null, opens, closes }));
const save = async (part: Partial<SiteHours> = {}, site = milano) => {
  const mark = (await readSiteHours(business, company, owner)).find((view) => view.id === site);
  await setSiteHours(business, company, owner, site, mark?.mark ?? "", {
    minutes: 60,
    gap: 0,
    notice: 0,
    daysAhead: 60,
    receivers: [anna.id],
    hours: week([1, 2, 3, 4, 5, 6], "09:00", "12:00"),
    ...part,
  });
};

let phones = 0;
const phone = () => `+39 334 ${String(++phones).padStart(7, "0")}`;
const TEN = "2031-03-04T10:00:00+01:00";
/** A booking with a phone number that nobody else has. */
const ask = (part: object = {}) => ({
  id: randomUUID(),
  name: "Lia Verdi",
  phone: phone(),
  start: TEN,
  place: "shop",
  ...part,
});
const post = (body: unknown, by: string) =>
  new Request("https://example.test/api/site/book", {
    method: "POST",
    headers: { authorization: `Bearer ${by}` },
    body: JSON.stringify(body),
  });
const send = (body: unknown, by = key) => bookSiteVisit(business, company, post(body, by));
/** The status and the word of an answer: "200" for a booking. */
const book = async (body: unknown, by = key) => {
  const answer = await send(body, by);
  if (!answer) return "closed";
  const { error } = (await answer.json()) as { error?: string };
  return error ? `${answer.status} ${error}` : String(answer.status);
};
/** All that a website can see of an answer, without the number of the booking. */
const seen = async (body: object) => {
  const answer = await send(body);
  const text = (await answer?.text()) ?? "";
  return [answer?.status, [...(answer?.headers ?? [])], text.replace(/"booking":"[^"]+"/, "")];
};
interface Slots {
  shop: string;
  zone: string;
  minutes: number | null;
  places: string[];
  hours: string[];
}
const ask4 = (query: string, by = key) =>
  readSiteSlots(
    business,
    company,
    new Request(`https://example.test/api/site/slots?${query}`, {
      headers: { authorization: `Bearer ${by}` },
    }),
  );
const slots = async (query: string, by = key) => (await (await ask4(query, by))?.json()) as Slots;
const hours = async (from = "2031-03-04") => (await slots(`from=${from}&days=1`)).hours;
const work = async () => {
  for (let turn = 0; turn < 50 && (await webTick(jobs, company)); turn++);
};
const read = async <T extends pg.QueryResultRow>(sql: string, values: unknown[] = []) =>
  (await admin.query<T>(sql, values)).rows;
const states = async () =>
  (
    await read<{ state: string; reason: string | null }>(
      "select state, reason from weft.web_bookings order by made, starts, id",
    )
  ).map(({ state, reason }) => (reason ? `${state} ${reason}` : state));
const meetings = () =>
  read<{
    id: string;
    contact_id: string;
    assignee: string;
    local: string;
    video: boolean;
    title: string;
  }>(
    `select id, contact_id, assignee, to_char(scheduled_local, 'MM-DD HH24:MI') as local, video, title
       from weft.activities where kind = 'meeting' order by scheduled_at, id`,
  );
const bell = async (who: WebActor) => (await readNotifications(business, company, who)).rows;
const kinds = async (who: WebActor) => (await bell(who)).map((row) => row.kind).sort();
const known = (name: string, who = anna, number: string = phone()) =>
  createContact(business, company, who, { kind: "person", name, siteId: milano, phone: number });
const meet = (who: WebActor, contact: string, localTime: string, kind: "meeting" | "call") =>
  addContactActivity(business, company, who, contact, {
    kind,
    title: "Prova del letto",
    localTime,
    assignee: null,
  });
const rowOf = async (contact: string, who = owner) =>
  (await readContactActivities(business, company, who, contact))?.rows[0];
const problem = (work: Promise<unknown>) =>
  work.then(
    () => "done",
    (error: unknown) =>
      error instanceof SiteBookingError
        ? error.problem
        : error instanceof ActionDeniedError
          ? "denied"
          : String(error),
  );

beforeAll(async () => {
  database = await createTestDatabase();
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
  await setPersonSites(business, company, owner, owner.id, [milano, torino]);
  // Every date here is fixed: the bookings ask this function for the moment.
  await at(NOW);
  await applyMutant(admin, BOOKING_MUTANTS, process.env.WEFT_RECORD_MUTANT);
}, 120_000);

beforeEach(async () => {
  await at(NOW);
  await admin.query("select set_config('weft.company_id', $1, false)", [company]);
  await admin.query("delete from weft.notifications");
  await admin.query("delete from weft.web_bookings");
  await admin.query("delete from weft.web_requests");
  await admin.query("delete from weft.web_keys");
  await admin.query("delete from weft.calendar_accounts");
  await admin.query("delete from weft.task_changes");
  await admin.query("delete from weft.activities where kind <> 'task'");
  await setPersonSites(business, company, owner, anna.id, [milano]);
  await save();
  key = (await change({ op: "new", grace: 0 })) ?? "";
  await change({ op: "agent", agent: anna.id });
}, 60_000);

afterAll(async () => {
  await Promise.all([runtime?.end(), business?.end(), jobs?.end()]);
  await database?.drop();
}, 60_000);

it("shows the free hours with their distance from UTC, and what the site offers", {
  timeout: 60_000,
}, async () => {
  expect(await slots("from=2031-03-04&days=1")).toEqual({
    shop: "Milano",
    zone: "Europe/Rome",
    minutes: 60,
    places: ["shop"],
    hours: ["2031-03-04T09:00:00+01:00", TEN, "2031-03-04T11:00:00+01:00"],
  });
  await save({ video: true });
  expect((await slots("")).places, "with video").toEqual(["shop", "video"]);
  expect((await slots("")).hours[0], "from today").toBe("2031-03-03T09:00:00+01:00");
  const nothing = { shop: "Milano", zone: "Europe/Rome", minutes: null, places: [], hours: [] };
  expect(await slots("from=2031-03-09&days=1"), "closed day").toEqual(nothing);
  await save({ receivers: [] });
  expect(await slots("from=2031-03-04&days=1"), "nobody receives").toEqual(nothing);
  for (const wrong of ["from=2031-02-30", "from=x", "days=0", "days=32", "days=1&days=2", "to=1"])
    expect((await ask4(wrong))?.status, wrong).toBe(400);
});

it("opens for the key of a site only, and never for one replaced or switched off", {
  timeout: 90_000,
}, async () => {
  /** The second values are the database, asked past the first door. */
  const shut = async (by: string) => [
    await book({ wrong: true }, by),
    await ask4("days=99", by),
    ...(await withCompany(business, company, async (client) => {
      const { rows } = await client.query(
        `select weft.web_slots(sha256($1::text::bytea), null, 7) as slots,
                weft.web_book(sha256($1::text::bytea), $2, $3, '{}', $4, false) as book`,
        [by, randomUUID(), Buffer.alloc(32), TEN],
      );
      return [rows[0]?.slots, rows[0]?.book];
    })),
  ];
  const closed = ["closed", null, null, null];
  for (const wrong of ["", "weft_site_", `weft_site_${"A".repeat(43)}`, `${key}x`])
    expect(await shut(wrong), `wrong key ${wrong.length}`).toEqual(closed);
  const next = (await change({ op: "new", grace: 1 })) ?? "";
  expect((await slots("", key)).hours.length, "old key in its last hour").toBeGreaterThan(0);
  expect(await book(ask(), key), "old key books").toBe("200");
  await admin.query("update weft.web_keys set old_until = clock_timestamp()");
  expect(await shut(key), "old key after its last hour").toEqual(closed);
  await change({ op: "off" });
  expect(await shut(next), "key switched off").toEqual(closed);
});

it("gives an hour to one visitor for each person who is free", { timeout: 90_000 }, async () => {
  const together = async (visitors: number, start: string) =>
    (await Promise.all(Array.from({ length: visitors }, () => book(ask({ start }))))).sort();
  expect(await together(2, TEN), "two for one person").toEqual(["200", "409 taken"]);
  expect(await together(6, "2031-03-05T10:00:00+01:00"), "six for one person").toEqual([
    "200",
    ...Array(5).fill("409 taken"),
  ]);
  await save({ receivers: [anna.id, bruno.id] });
  await admin.query("update weft.web_requests set arrived = arrived - interval '1 hour'");
  expect(await together(6, "2031-03-06T10:00:00+01:00"), "six for two people").toEqual([
    "200",
    "200",
    ...Array(4).fill("409 taken"),
  ]);
  const people = await read(
    "select count(distinct person)::int as people from weft.web_bookings where local::date = '2031-03-06'",
  );
  expect(people, "one each").toEqual([{ people: 2 }]);
  expect(await hours("2031-03-06")).toHaveLength(2);
  await work();
  expect((await states()).join(), "all with an appointment").toBe("booked,booked,booked,booked");
});

it("is certain at once, and becomes a contact with an appointment", {
  timeout: 90_000,
}, async () => {
  const body = ask({ name: "Nora Neri", email: "nora@example.test" });
  const answer = await send(body);
  const said = (await answer?.json()) as Record<string, unknown>;
  expect([answer?.status, said]).toEqual([
    200,
    {
      booking: expect.stringMatching(/^[0-9a-f-]{36}$/),
      start: TEN,
      zone: "Europe/Rome",
      minutes: 60,
      shop: "Milano",
      place: "shop",
    },
  ]);
  expect(await hours(), "held before the worker").not.toContain(TEN);
  await work();
  const [visit, ...others] = await meetings();
  expect(others).toEqual([]);
  expect(visit).toMatchObject({ assignee: anna.id, local: "03-04 10:00", video: false });
  const [contact] = await read("select name, source, assignee from weft.contacts where id = $1", [
    visit?.contact_id,
  ]);
  expect(contact).toEqual({ name: "Nora Neri", source: "website", assignee: anna.id });
  expect(await hours(), "taken by the appointment").not.toContain(TEN);
  expect(await rowOf(visit?.contact_id ?? "", anna)).toMatchObject({ website: true, video: false });
  // One notice, as for an appointment that a colleague gives, but nobody is named.
  expect(await kinds(anna), "one notice").toEqual(["task_assigned"]);
  expect((await bell(anna))[0]).toMatchObject({ website: true, activity: "meeting" });
  expect(await openNotification(business, company, anna, (await bell(anna))[0]?.id ?? "")).toBe(
    visit?.contact_id,
  );
  expect(await readSiteRequests(business, company, anna, visit?.contact_id ?? "")).toMatchObject([
    { booking: { id: said.booking, state: "booked", video: false, minutes: 60 } },
  ]);
  expect((await viewOf())?.bookings).toEqual({ today: 1, refused: 0, stuck: 0 });
});

it("answers a repeat as the first time, whatever happened to the visit", {
  timeout: 90_000,
}, async () => {
  const body = ask();
  const text = async (by: object) => (await send(by))?.text();
  const together = await Promise.all(Array.from({ length: 4 }, () => text(body)));
  const first = together[0];
  expect(JSON.parse(first ?? "{}")).toHaveProperty("booking");
  expect(new Set(together).size, "together").toBe(1);
  await work();
  expect(await text(body), "after the worker").toBe(first);
  const [visit] = await meetings();
  const row = await rowOf(visit?.contact_id ?? "");
  await changeContactAppointment(business, company, owner, visit?.contact_id ?? "", {
    operation: "cancel",
    appointment: visit?.id ?? "",
    revision: row?.revision ?? "",
  });
  expect(await hours(), "given back by the shop").toContain(TEN);
  expect(await text(body), "after a cancellation").toBe(first);
  await save({ receivers: [] });
  expect(await text(body), "after the end of the bookings").toBe(first);
  expect(await book({ ...body, name: "Altra" }), "other content").toBe("409 different");
  expect((await states()).length).toBe(1);
  // The number of a request of the contact form is not the one of a booking.
  const { start: _, place: __, ...form } = ask();
  await receiveSiteContact(business, company, post(form, key));
  expect(await book({ ...form, start: TEN, place: "shop" }), "number of a form").toBe(
    "409 different",
  );
});

it("books only an hour that is in the list", { timeout: 90_000 }, async () => {
  await save({ notice: 120, daysAhead: 2 });
  const tries = async (start: string) => book(ask({ start }));
  expect(await tries("2031-03-03T10:59:00+01:00"), "off the list").toBe("409 taken");
  expect(await tries("2031-03-03T10:00:00+01:00"), "inside the notice").toBe("409 taken");
  expect(await tries("2031-03-03T11:00:00+01:00"), "edge of the notice").toBe("200");
  expect(await tries("2031-03-06T09:00:00+01:00"), "after the last day").toBe("409 taken");
  expect(await tries("2031-03-05T11:00:00+01:00"), "last day").toBe("200");
  expect(await tries("2031-03-01T10:00:00+01:00"), "past").toBe("409 taken");
  expect(await tries("2061-03-01T10:00:00+01:00"), "far").toBe("409 taken");
  await save({
    hours: [
      ...week([1, 2, 3, 4, 5, 6], "09:00", "12:00"),
      { weekday: null, day: "2031-03-04", opens: null, closes: null },
    ],
  });
  expect(await tries(TEN), "special closed day").toBe("409 taken");
  expect(await tries("2031-03-09T10:00:00+01:00"), "closed weekday").toBe("409 taken");
  expect(await tries("2031-03-05T08:00:00Z"), "another way to write it").toBe("200");
  for (const start of ["2031-03-05T10:00", "2031-02-30T10:00:00+01:00", 5, null, undefined])
    expect(await book(ask({ start })), `start ${start}`).toBe("400 invalid");
  for (const place of ["home", undefined])
    expect(await book(ask({ place })), `place ${place}`).toBe("400 invalid");
});

it("keeps both changes of the clock apart", { timeout: 90_000 }, async () => {
  const sunday = { hours: week([7], "01:00", "05:00") };
  await at("2031-03-28T08:00:00Z");
  await save(sunday);
  expect(await hours("2031-03-30"), "spring").toEqual([
    "2031-03-30T01:00:00+01:00",
    "2031-03-30T03:00:00+02:00",
    "2031-03-30T04:00:00+02:00",
  ]);
  // The hour that does not exist is the same moment as the one after it.
  const spring = await send(ask({ start: "2031-03-30T02:00:00+01:00" }));
  expect(await spring?.json()).toMatchObject({ start: "2031-03-30T03:00:00+02:00" });
  await at("2031-10-24T08:00:00Z");
  await admin.query("delete from weft.web_bookings");
  expect(await hours("2031-10-26"), "autumn").toEqual([
    "2031-10-26T01:00:00+02:00",
    "2031-10-26T02:00:00+02:00",
    "2031-10-26T03:00:00+01:00",
    "2031-10-26T04:00:00+01:00",
  ]);
  expect(await book(ask({ start: "2031-10-26T02:00:00+01:00" })), "second two o'clock").toBe(
    "409 taken",
  );
  const autumn = await send(ask({ start: "2031-10-26T02:00:00+02:00" }));
  expect(await autumn?.json()).toMatchObject({ start: "2031-10-26T02:00:00+02:00" });
  await work();
  const [visit] = await read(
    "select scheduled_at from weft.activities where kind = 'meeting' and scheduled_local::date = '2031-10-26'",
  );
  expect(visit, "same moment").toEqual({ scheduled_at: new Date("2031-10-26T00:00:00Z") });
});

it("keeps what Google says, and offers nobody whose calendar was never read", {
  timeout: 60_000,
}, async () => {
  const google = (read: boolean) =>
    admin.query(
      `insert into weft.calendar_accounts
         (company_id, person, identity_hash, sealed, private_events, links, window_day)
       values ($1, $2::uuid, $2::uuid::text, 'x', $3, '{}', $4)`,
      [
        company,
        anna.id,
        { e: { start: Date.parse(TEN), end: Date.parse(TEN) + 3_600_000 } },
        read ? "2031-03-03" : null,
      ],
    );
  await google(true);
  expect(await book(ask()), "busy in Google").toBe("409 taken");
  expect(await book(ask({ start: "2031-03-04T11:00:00+01:00" })), "free in Google").toBe("200");
  await admin.query("delete from weft.calendar_accounts");
  await google(false);
  expect(await book(ask({ start: "2031-03-05T11:00:00+01:00" })), "never read").toBe("409 taken");
});

it("keeps the place of a booking whose person is gone before the worker runs", {
  timeout: 90_000,
}, async () => {
  const gone = {
    "left the site": () => setPersonSites(business, company, owner, anna.id, []),
    "receives no more": () => save({ receivers: [bruno.id] }),
    "calendar not read yet": () =>
      admin.query(
        `insert into weft.calendar_accounts
           (company_id, person, identity_hash, sealed, private_events, links, window_day)
         values ($1, $2::uuid, $2::uuid::text, 'x', '{}', '{}', null)`,
        [company, anna.id],
      ),
  };
  const days = ["2031-03-04", "2031-03-05", "2031-03-06"];
  for (const [index, [why, leave]] of Object.entries(gone).entries()) {
    const start = `${days[index]}T10:00:00+01:00`;
    await save({ receivers: [anna.id, bruno.id] });
    expect(await book(ask({ start }))).toBe("200");
    await leave();
    expect(await hours(days[index]), `held, ${why}`).toEqual([
      `${days[index]}T09:00:00+01:00`,
      `${days[index]}T11:00:00+01:00`,
    ]);
    expect(await book(ask({ start })), `a second visitor, ${why}`).toBe("409 taken");
    await setPersonSites(business, company, owner, anna.id, [milano]);
    await admin.query("delete from weft.calendar_accounts");
  }
});

it("gives the visit to the person who follows the contact when the other one is gone", {
  timeout: 60_000,
}, async () => {
  await save({ receivers: [anna.id, bruno.id] });
  const number = phone();
  const contact = await known("Cliente di Bruno", bruno, number);
  await book(ask({ phone: number }));
  await setPersonSites(business, company, owner, anna.id, []);
  await work();
  expect(await states(), "its own place").toEqual(["booked"]);
  expect(await meetings()).toMatchObject([{ contact_id: contact, assignee: bruno.id }]);
});

it("sees an appointment that a colleague makes between the list and the booking", {
  timeout: 60_000,
}, async () => {
  const contact = await known("Cliente del negozio");
  expect(await hours()).toContain(TEN);
  await meet(anna, contact, "2031-03-04T10:00", "meeting");
  expect(await book(ask()), "made before").toBe("409 taken");
  // One that is being saved while the visitor books.
  const other = await database.connect("admin");
  await other.query("begin");
  await other.query("select set_config('weft.company_id', $1, true)", [company]);
  await other.query("select weft.lock_team($1)", [company]);
  const late = book(ask({ start: "2031-03-05T10:00:00+01:00" }));
  await new Promise((done) => setTimeout(done, 400));
  await other.query(
    `insert into weft.activities (company_id, id, contact_id, origin_id, kind, title, assignee,
       created_by, scheduled_at, scheduled_local, time_zone)
     values ($1, gen_random_uuid(), $2, $2, 'meeting', 'Prova', $3, $3,
       '2031-03-05T09:00:00Z', '2031-03-05 10:00', 'Europe/Rome')`,
    [company, contact, anna.id],
  );
  await other.query("commit");
  expect(await late, "saved in the meantime").toBe("409 taken");
});

it("never says whether a person is known", { timeout: 90_000 }, async () => {
  const number = phone();
  await known("Persona nota", bruno, number);
  await save({ receivers: [anna.id, bruno.id] });
  const start = "2031-03-05T10:00:00+01:00";
  const answers = [await seen(ask({ phone: number, start })), await seen(ask({ start }))];
  expect(answers[0], "booking").toEqual(answers[1]);
  expect(await seen(ask({ phone: number, start })), "taken").toEqual(await seen(ask({ start })));
  const third = async (body: { phone: string }) => {
    for (const hour of ["09", "11"])
      await book({ ...body, id: randomUUID(), start: `2031-03-06T${hour}:00:00+01:00` });
    return seen({ ...body, id: randomUUID(), start: "2031-03-07T09:00:00+01:00" });
  };
  await admin.query("delete from weft.web_bookings");
  expect(await third(ask({ phone: number })), "limit").toEqual(await third(ask()));
});

it("holds at most two visits to come for a phone number or an address at a site", {
  timeout: 90_000,
}, async () => {
  const number = phone();
  const day = (n: number, part: object = {}) =>
    ask({ phone: number, start: `2031-03-0${n}T10:00:00+01:00`, ...part });
  expect(await book(day(4))).toBe("200");
  await work();
  expect(await book(day(5, { phone: number.replaceAll(" ", ""), email: "ada@example.test" }))).toBe(
    "200",
  );
  const refused = await send(day(6));
  expect([refused?.status, await refused?.json()], "third").toEqual([429, { error: "bookings" }]);
  expect(Number(refused?.headers.get("retry-after"))).toBeGreaterThan(0);
  expect(await book(ask({ email: "ada@example.test", start: "2031-03-06T10:00:00+01:00" }))).toBe(
    "200",
  );
  expect(
    await book(ask({ email: "ADA@example.test", start: "2031-03-07T10:00:00+01:00" })),
    "third of the address",
  ).toBe("429 bookings");
  // An appointment that the shop cancelled does not count any more.
  const [visit] = await meetings();
  const row = await rowOf(visit?.contact_id ?? "");
  await changeContactAppointment(business, company, owner, visit?.contact_id ?? "", {
    operation: "cancel",
    appointment: visit?.id ?? "",
    revision: row?.revision ?? "",
  });
  expect(await book(day(7)), "after a cancellation").toBe("200");
  await at("2031-03-08T18:00:00Z");
  expect(
    await book(ask({ phone: number, start: "2031-03-10T10:00:00+01:00" })),
    "visits that are over",
  ).toBe("200");
});

it("stops the bookings of a site at the limit of the day, and says it to the owner", {
  timeout: 60_000,
}, async () => {
  await book(ask());
  await admin.query(
    `insert into weft.web_requests (company_id, site_id, number, content)
       select $1, $2, sha256(n::text::bytea), sha256('x') from generate_series(1, 28) n`,
    [company, milano],
  );
  await admin.query(
    `insert into weft.web_bookings (company_id, request, site_id, made, starts, local, zone, minutes, video, state)
       select w.company_id, w.id, w.site_id, weft.web_now(), weft.web_now(), '2031-03-03', 'Europe/Rome', 60, false, 'freed'
         from weft.web_requests w where w.details is null`,
  );
  await admin.query("update weft.web_requests set arrived = arrived - interval '1 hour'");
  expect(await book(ask({ start: "2031-03-05T10:00:00+01:00" })), "thirtieth").toBe("200");
  const refused = await send(ask({ start: "2031-03-06T10:00:00+01:00" }));
  expect([refused?.status, refused?.headers.get("retry-after")], "over").toEqual([429, "3600"]);
  await book(ask({ start: "2031-03-06T10:00:00+01:00" }));
  expect((await viewOf())?.bookings, "said to the owner").toMatchObject({ today: 30, refused: 2 });
  expect(await kinds(manager), "one notice").toEqual(["web_limit"]);
  await at("2031-03-04T08:00:01Z");
  expect(await book(ask({ start: "2031-03-06T10:00:00+01:00" })), "a day later").toBe("200");
});

it("limits the questions in a minute, for the list and the bookings together", {
  timeout: 60_000,
}, async () => {
  await slots("");
  await admin.query("update weft.web_keys set asked = 119");
  expect((await ask4(""))?.status).toBe(200);
  const refused = await ask4("");
  expect([refused?.status, refused?.headers.get("retry-after")], "list").toEqual([429, "60"]);
  expect(await book(ask()), "booking").toBe("429 limit");
  await admin.query("update weft.web_keys set asked_at = asked_at - interval '61 seconds'");
  expect(await book(ask()), "a minute later").toBe("200");
});

it("books by video only where the site offers it, and the shop can change it", {
  timeout: 90_000,
}, async () => {
  const refused = await send(ask({ place: "video" }));
  expect([refused?.status, await refused?.json()], "not offered").toEqual([
    400,
    { error: "invalid", fields: ["place"] },
  ]);
  await save({ video: true });
  const booked = await send(ask({ place: "video" }));
  expect(await booked?.json()).toMatchObject({ place: "video" });
  await work();
  const [visit] = await meetings();
  const contact = visit?.contact_id ?? "";
  expect(visit, "appointment").toMatchObject({ video: true });
  const alter = async (operation: "video" | "shop" | "cancel") =>
    changeContactAppointment(business, company, owner, contact, {
      operation,
      appointment: visit?.id ?? "",
      revision: (await rowOf(contact))?.revision ?? "",
    });
  const undo = (revision: string) =>
    changeContactAppointment(business, company, owner, contact, { operation: "undo", revision });
  const before = (await rowOf(contact))?.revision;
  const shop = await alter("shop");
  expect(await rowOf(contact), "in the shop").toMatchObject({ video: false });
  expect((await rowOf(contact))?.revision, "a new revision").not.toBe(before);
  await undo(shop);
  expect(await rowOf(contact), "undone").toMatchObject({ video: true });
  await alter("shop");
  // A change that was made when the appointments had no such field can still be undone.
  const old = await alter("cancel");
  await admin.query("update weft.task_changes set before_row = before_row - 'video'");
  expect(await problem(undo(old)), "older change").toBe("done");
  expect(await rowOf(contact), "older change undone").toMatchObject({ video: false });
  await meet(owner, contact, "2031-03-07T10:00", "call");
  const call = (await readContactActivities(business, company, owner, contact))?.rows.find(
    (row) => row.kind === "call",
  );
  const wrong = changeContactAppointment(business, company, owner, contact, {
    operation: "video",
    appointment: call?.id ?? "",
    revision: call?.revision ?? "",
  });
  expect(await problem(wrong), "a call").toBe("denied");
});

it("says in the reminder when the appointment is by video", { timeout: 60_000 }, async () => {
  const [text] = await read(
    `select weft.web_reminder_text($1, $2, 'it', false, true) as video,
            weft.web_reminder_text($1, $2, 'it', false, false) as shop,
            weft.web_reminder_text($1, $2, 'en', false, true) as english`,
    [milano, TEN],
  );
  expect(text?.video, "video").toContain("appuntamento in video con");
  expect(text?.shop, "shop").not.toContain("video");
  expect(text?.english, "english").toContain("video appointment");
});

it("gives a known contact to the person who follows it, when they are free", {
  timeout: 90_000,
}, async () => {
  await save({ receivers: [anna.id, bruno.id] });
  const number = phone();
  const contact = await known("Cliente di Bruno", bruno, number);
  await book(ask({ phone: number }));
  await work();
  expect(await meetings(), "the one who follows").toMatchObject([
    { contact_id: contact, assignee: bruno.id },
  ]);
  expect(await book(ask()), "the other is free again").toBe("200");
  await work();
  expect((await meetings()).map((row) => row.assignee).sort()).toEqual([anna.id, bruno.id].sort());
});

it("gives the visit to the one of the website, then to who has less to do that day", {
  timeout: 90_000,
}, async () => {
  await save({ receivers: [anna.id, bruno.id] });
  const chosen = async (day: string, hour = "10") => {
    const start = `${day}T${hour}:00:00+01:00`;
    expect(await book(ask({ start }))).toBe("200");
    const rows = await read<{ person: string }>(
      "select person from weft.web_bookings where starts = $1",
      [start],
    );
    return rows[0]?.person;
  };
  const first = await chosen("2031-03-04");
  await change({ op: "agent", agent: bruno.id });
  expect([first, await chosen("2031-03-05")], "the one of the website").toEqual([
    anna.id,
    bruno.id,
  ]);
  await change({ op: "agent", agent: null });
  await meet(anna, await known("Cliente di Anna"), "2031-03-06T11:00", "meeting");
  await meet(bruno, await known("Cliente di Bruno", bruno), "2031-03-07T11:00", "meeting");
  expect(
    [await chosen("2031-03-06"), await chosen("2031-03-07")],
    "fewer appointments that day",
  ).toEqual([bruno.id, anna.id]);
  const day = [await chosen("2031-03-10", "09"), await chosen("2031-03-10")];
  expect(day.sort(), "a held hour counts").toEqual([anna.id, bruno.id].sort());
});

it("never loses a booking that cannot have its appointment", { timeout: 90_000 }, async () => {
  await save({ receivers: [anna.id, bruno.id] });
  await book(ask({ name: "Vera Sola" }));
  await setPersonSites(business, company, owner, anna.id, []);
  await work();
  expect(await states(), "left").toEqual(["stuck person"]);
  expect(await meetings()).toEqual([]);
  expect(await hours(), "still held").not.toContain(TEN);
  expect(await kinds(manager), "notice").toContain("web_booking");
  const notice = (await bell(manager)).find((row) => row.kind === "web_booking");
  expect(notice).toMatchObject({ at: expect.stringContaining("2031-03-04"), zone: "Europe/Rome" });
  const contact =
    (await openNotification(business, company, manager, notice?.id ?? "")) ?? "nothing";
  const [request] = await readSiteRequests(business, company, owner, contact);
  const booking = request?.booking?.id ?? "";
  expect(request?.booking).toMatchObject({ state: "stuck", reason: "person" });
  expect((await viewOf())?.bookings?.stuck).toBe(1);
  const settle = (who: WebActor, person: string | null) =>
    problem(settleSiteBooking(business, company, who, contact, booking, person));
  expect(await settle(anna, null), "somebody else").toBe("denied");
  expect(await settle(owner, anna.id), "a person who left").toBe("person");
  expect(await settle(owner, randomUUID()), "an unknown person").toBe("person");
  expect(await settle(owner, owner.id), "given").toBe("done");
  expect(await meetings()).toMatchObject([{ contact_id: contact, assignee: owner.id }]);
  expect(await settle(owner, null), "decided already").toBe("stale");
  expect(
    await read("select 1 from weft.notifications where kind = 'web_booking'"),
    "no notice any more",
  ).toEqual([]);
});

it("gives the hour back when a person decides so", { timeout: 60_000 }, async () => {
  await book(ask({ name: "Ugo Chiuso" }));
  await save({
    hours: [
      ...week([1, 2, 3, 4, 5, 6], "09:00", "12:00"),
      { weekday: null, day: "2031-03-04", opens: null, closes: null },
    ],
  });
  await work();
  expect(await states(), "closed that day").toEqual(["stuck closed"]);
  await save();
  expect(await hours(), "held").not.toContain(TEN);
  const [row] = await read<{ id: string; contact: string }>(
    "select b.id, w.contact from weft.web_bookings b join weft.web_requests w on w.id = b.request",
  );
  await settleSiteBooking(business, company, owner, row?.contact ?? "", row?.id ?? "", null);
  expect(await hours(), "free").toContain(TEN);
  expect(await meetings()).toEqual([]);
});

it("says why a booking has no appointment", { timeout: 90_000 }, async () => {
  await book(ask());
  await at("2031-03-04T09:00:00Z");
  await work();
  expect(await states(), "past").toEqual(["stuck past"]);
  await at(NOW);
  // Anna does not read the contacts of a colleague, and the colleague receives no visits.
  const number = phone();
  await known("Cliente di altri", bruno, number);
  await book(ask({ phone: number, start: "2031-03-05T10:00:00+01:00" }));
  await work();
  expect(await states(), "access").toEqual(["stuck past", "stuck access"]);
  expect(await meetings()).toEqual([]);
});

it("makes the contact and the appointment together, and tries again after a passing fault", {
  timeout: 90_000,
}, async () => {
  const fault = (code: string) =>
    admin.query(
      `create or replace function weft.test_fault() returns trigger language plpgsql as
         $$ begin raise exception 'fault' using errcode = '${code}'; end $$`,
    );
  await fault("40001");
  await admin.query(
    "create trigger test_fault before insert on weft.activities for each row execute function weft.test_fault()",
  );
  try {
    await book(ask({ name: "Ivo Attesa" }));
    await work();
    expect(await states(), "waits").toEqual(["held"]);
    expect(await read("select 1 from weft.contacts where name = 'Ivo Attesa'"), "half").toEqual([]);
    expect(await hours(), "held").not.toContain(TEN);
    await fault("23514");
    await admin.query("update weft.web_requests set due = clock_timestamp()");
    await work();
    expect(await states(), "a fault that stays").toEqual(["stuck failed"]);
    expect(await kinds(manager)).toContain("web_booking");
  } finally {
    await admin.query("drop trigger test_fault on weft.activities");
  }
});

it("holds the hours while the worker is stopped", { timeout: 60_000 }, async () => {
  for (const hour of ["09", "10", "11"])
    expect(await book(ask({ start: `2031-03-04T${hour}:00:00+01:00` }))).toBe("200");
  expect(await hours()).toEqual([]);
  expect(await book(ask()), "nobody takes them").toBe("409 taken");
  expect(await meetings()).toEqual([]);
  await work();
  expect(
    (await meetings()).map((row) => row.local),
    "the visits after it starts",
  ).toEqual(["03-04 09:00", "03-04 10:00", "03-04 11:00"]);
});

it("gives back the hour of a person who is erased, and brings nobody back", {
  timeout: 90_000,
}, async () => {
  await change({ op: "agent", agent: owner.id });
  await save({ receivers: [owner.id] });
  const number = phone();
  await book(ask({ name: "Olga Via", phone: number, start: "2031-03-05T10:00:00+01:00" }));
  await work();
  const [visit] = await meetings();
  const contact = visit?.contact_id ?? "";
  const file = await personRights(business, company, owner, contact, "export");
  expect(file, "export").toMatchObject({
    data: {
      webRequests: [
        { booking: { start: "2031-03-05T10:00:00+01:00", minutes: 60, state: "booked" } },
      ],
    },
  });
  const waiting = ask({ name: "Olga", phone: number });
  const first = await (await send(waiting))?.text();
  expect(await hours()).not.toContain(TEN);
  await personRights(business, company, owner, contact, "erase");
  expect(await hours(), "free again").toContain(TEN);
  expect(
    await read("select state, person, activity from weft.web_bookings"),
    "only the hour stays",
  ).toEqual(Array(2).fill({ state: "freed", person: null, activity: null }));
  expect(await (await send(waiting))?.text(), "late repeat").toBe(first);
  await work();
  expect(await read("select 1 from weft.contacts where name like 'Olga%'"), "nobody").toEqual([]);
  expect(await hours()).toContain(TEN);
});
