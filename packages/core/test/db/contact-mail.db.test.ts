// SPDX-License-Identifier: AGPL-3.0-only
// The email of a new contact from Meta and of a request from the website. The notices come from
// the real roads (the webhook of Meta, the key of a site), and the emails leave through the worker.
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  BUSINESS_ROLE,
  bookSiteVisit,
  changePlugin,
  changeSiteKey,
  createOwner,
  createPerson,
  createSite,
  deliverOneEffect,
  handOverContact,
  installOfficialPlugin,
  issueInstallCode,
  JOBS_ROLE,
  mailAdapter,
  markNotificationRead,
  NOTIFICATION_LIMITS,
  openNotification,
  RUNTIME_ROLE,
  readNotification,
  readNotificationPreferences,
  readNotifications,
  readRoles,
  readSiteHours,
  readSiteKeys,
  receiveSiteContact,
  reportMailService,
  resetLinkKey,
  type SiteKeyChange,
  setNotificationPreferences,
  setPersonRoles,
  setPersonSites,
  setSiteHours,
  webTick,
  withCompany,
} from "../../src/index.ts";
import { metaAction, metaTick, metaWebhook } from "../../src/meta.ts";
import {
  createTestDatabase,
  openFullSession,
  type TestDatabase,
  type WebActor,
} from "../../src/testing.ts";
import { MAIL_MUTANTS } from "./contact-mail.mutants.ts";
import { applyMutant } from "./record-permission.mutants.ts";

const APP = "https://weft.example.test";
const company = randomUUID();
const passwordHash = async () => "hash-of-a-fixture-password";
const links = resetLinkKey(randomBytes(32).toString("base64url"));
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
let key: string;

const actor = async (id: string): Promise<WebActor> => ({
  kind: "user",
  id,
  credential: { kind: "web" as const, session: await openFullSession(database, id) },
});
const change = async (what: SiteKeyChange) =>
  changeSiteKey(
    business,
    company,
    owner,
    milano,
    (await readSiteKeys(business, company, owner)).find((view) => view.id === milano)?.key?.id ??
      null,
    what,
  );
const choose = (person: WebActor, email: boolean, locale: "en" | "it" = "en") =>
  setNotificationPreferences(business, company, person, {
    kind: "new_contact",
    inApp: true,
    email,
    locale,
  });

let phones = 0;
/** A request of the website, with a phone number that nobody else has. */
async function ask(name = "Lia Verdi") {
  const phone = `+39 333 ${String(++phones).padStart(7, "0")}`;
  const answer = await receiveSiteContact(
    business,
    company,
    new Request("https://example.test/api/site/contact", {
      method: "POST",
      headers: { authorization: `Bearer ${key}` },
      body: JSON.stringify({ id: randomUUID(), name, phone, message: "Vorrei un preventivo." }),
    }),
  );
  expect(answer?.status).toBeLessThan(300);
  for (let turn = 0; turn < 50 && (await webTick(jobs, company)); turn++);
}
/** A contact that Meta sends for the form of the site. */
async function lead(id: string, agent: WebActor | null) {
  const ctx = { business, companyId: company, actor: owner };
  const page = agent === null ? "21" : "11";
  const body = JSON.stringify({
    object: "page",
    entry: [
      {
        id: page,
        changes: [{ field: "leadgen", value: { page_id: page, form_id: "12", leadgen_id: id } }],
      },
    ],
  });
  await metaAction(ctx, "save", {
    page,
    form: "12",
    account: "13",
    site: milano,
    agent: agent?.id ?? "",
    label: "Example",
    token: "fixture",
    mapping: JSON.stringify({ full_name: "name", telephone: "phone" }),
  });
  const signature = createHmac("sha256", "sample").update(body).digest("hex");
  const answer = await metaWebhook(
    business,
    company,
    new Request("https://example.test/api/connectors/meta", {
      method: "POST",
      body,
      headers: { "x-hub-signature-256": `sha256=${signature}` },
    }),
  );
  expect(answer.status).toBe(200);
  const double: typeof fetch = async (input) =>
    new URL(String(input)).pathname.endsWith("/leads")
      ? Response.json({ data: [] })
      : Response.json({
          id,
          form_id: "12",
          created_time: "2026-01-01",
          field_data: [
            { name: "full_name", values: [`Ada Esempio ${id}`] },
            { name: "telephone", values: [`+39 320 ${id.padStart(7, "0")}`] },
          ],
        });
  for (let turn = 0; turn < 10 && (await metaTick(jobs, company, double)); turn++);
}

const notices = async (person: WebActor) =>
  (await readNotifications(business, company, person)).rows.map((row) => row.kind).sort();
/** Every email in the queue: who receives it, its state and all that the queue holds. */
const queue = async () =>
  (
    await admin.query<{
      person: string;
      kind: string;
      state: string;
      payload: object;
      key: string;
    }>(
      `select n.recipient as person, n.kind, e.state, e.payload, e.effect_key as key
         from weft.external_effects e
         join weft.notification_emails m on m.company_id = e.company_id and m.id = e.id
         join weft.notifications n on n.company_id = m.company_id and n.id = m.notification
        order by e.created_at, e.id`,
    )
  ).rows;
const waiting = async (person: WebActor) =>
  (await queue()).filter((mail) => mail.person === person.id && mail.state === "pending").length;
/** Sends what the queue holds, as the worker does, with a driver that records. */
async function deliver() {
  const sent: { to: string; subject: string; text: string }[] = [];
  const driver = {
    async send(mail: { to: string; subject: string; text: string }) {
      sent.push({ to: mail.to, subject: mail.subject, text: mail.text });
      return `message-${sent.length}`;
    },
  } as never;
  const allowList = ["marta", "gina", "anna", "bruno"].map((name) => `${name}@example.test`);
  const adapter = mailAdapter({ allowList }, driver, links, { appUrl: APP });
  const states: string[] = [];
  for (let turn = 0; turn < 20 && (await waitingAny()); turn++) {
    states.push(String(await deliverOneEffect(jobs, company, "contact-mail-test", adapter)));
  }
  return { states, sent };
}
const waitingAny = async () => (await queue()).some((mail) => mail.state === "pending");
const linkOf = (text = "") => text.match(/\/notifications\/([0-9a-f-]{36})/)?.[1];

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
  vi.stubEnv("WEFT_VAULT_KEY", "ca".repeat(32));
  await installOfficialPlugin(business, company, owner, "com.weft.meta");
  await changePlugin(business, company, owner, "enable", "com.weft.meta");
  await metaAction({ business, companyId: company, actor: owner }, "app", {
    secret: "sample",
    verify: "challenge",
  });
  await admin.query("select set_config('weft.company_id', $1, false)", [company]);
  key = (await change({ op: "new", grace: 0 })) ?? "";
  await applyMutant(admin, MAIL_MUTANTS, process.env.WEFT_RECORD_MUTANT);
}, 120_000);

beforeEach(async () => {
  await admin.query("select set_config('weft.company_id', $1, false)", [company]);
  for (const table of [
    "notification_emails",
    "notifications",
    "notification_mail_sent",
    "notification_preferences",
    "mail_service",
    "web_bookings",
    "web_requests",
  ]) {
    await admin.query(`delete from weft.${table}`);
  }
  await admin.query(
    "delete from weft.external_effects where effect_key like 'mail.notification.%'",
  );
  await change({ op: "agent", agent: anna.id });
}, 60_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await Promise.all([runtime?.end(), business?.end(), jobs?.end(), admin?.end()]);
  await database?.drop();
});

it("sends no email until a person asks for it, and then only to that person", {
  timeout: 90_000,
}, async () => {
  await ask();
  expect(await notices(anna)).toEqual(["web_request"]);
  expect(await queue(), "off at first").toEqual([]);

  // Bruno wants the emails too, but the notice in the bell is not Bruno's.
  await choose(anna, true, "it");
  await choose(bruno, true);
  await ask("Rosa Neri");
  const [mail, ...others] = await queue();
  expect(others).toEqual([]);
  expect(mail).toMatchObject({
    person: anna.id,
    kind: "web_request",
    payload: { kind: "mail", template: "notification", event: "web_request" },
  });
  expect(Object.keys(mail?.payload ?? {})).toHaveLength(3);
  expect(mail?.key).toMatch(/^mail\.notification\.[0-9a-f-]{36}$/);

  const { states, sent } = await deliver();
  expect(states).toEqual(["sent"]);
  expect(sent.map((one) => [one.to, one.subject])).toEqual([
    ["anna@example.test", "C'è una nuova richiesta dal sito · Weft"],
  ]);
  const notice = linkOf(sent[0]?.text);
  expect(await readNotification(business, company, anna, notice)).toMatchObject({ id: notice });
  // The verified notification UUID can itself contain the phone prefix.
  const content = JSON.stringify(sent).replace(`${APP}/notifications/${notice}`, "");
  for (const detail of ["Rosa", "Neri", "333", "preventivo", "Milano", "Bottega"])
    expect(content, detail).not.toContain(detail);
  expect(await openNotification(business, company, anna, notice)).toMatch(/^[0-9a-f-]{36}$/);
});

it("sends nothing when the person or the notice changed before the email left", {
  timeout: 90_000,
}, async () => {
  await choose(anna, true);
  await ask("Primo Bassi");
  await choose(anna, false);
  expect((await deliver()).sent, "turned off").toEqual([]);

  await choose(anna, true);
  await ask("Secondo Bassi");
  const contact = (
    await admin.query<{ id: string }>("select id from weft.contacts where name = 'Secondo Bassi'")
  ).rows[0]?.id;
  await handOverContact(business, company, owner, contact ?? "", {
    from: anna.id,
    to: bruno.id,
    reason: "given",
    family: [],
  });
  expect((await deliver()).sent, "given to somebody else").toEqual([]);
});

it("writes to the people responsible when nobody follows the contact", {
  timeout: 90_000,
}, async () => {
  await change({ op: "agent", agent: null });
  await choose(owner, true);
  await ask("Piero Coda");
  expect(await notices(manager)).toEqual(["web_queue"]);
  const { sent } = await deliver();
  expect(sent.map((one) => [one.to, one.subject])).toEqual([
    ["marta@example.test", "There is a new request from the website · Weft"],
  ]);
});

it("keeps the limit of every hour, together with the emails of the tasks", {
  timeout: 90_000,
}, async () => {
  await choose(anna, true);
  // One place is left: the others went to emails of tasks.
  await admin.query(
    `insert into weft.notification_mail_sent (company_id, id, recipient)
       select $1, gen_random_uuid(), $2 from generate_series(2, $3::int)`,
    [company, anna.id, NOTIFICATION_LIMITS.emailsPerHour],
  );
  await ask();
  await ask();
  expect(await notices(anna)).toEqual(["web_request", "web_request"]);
  expect(await waiting(anna), "the last place").toBe(1);
  await admin.query(
    "update weft.notification_mail_sent set sent_at = now() - interval '61 minutes'",
  );
  await ask();
  expect(await waiting(anna), "an hour later").toBe(2);
});

it("writes about a contact from Meta, and one email of the queue at a time", {
  timeout: 90_000,
}, async () => {
  await choose(anna, true);
  await choose(owner, true);
  await lead("101", anna);
  expect(await notices(anna)).toEqual(["meta_request"]);
  const first = await deliver();
  expect(first.sent.map((one) => [one.to, one.subject])).toEqual([
    ["anna@example.test", "There is a new contact from Meta · Weft"],
  ]);
  const firstNotice = linkOf(first.sent[0]?.text);
  expect(await readNotification(business, company, anna, firstNotice)).toMatchObject({
    id: firstNotice,
  });
  const content = JSON.stringify(first.sent).replace(`${APP}/notifications/${firstNotice}`, "");
  expect(content).not.toMatch(/Ada|Esempio|320|Example/);

  // Nobody follows these: one notice for the queue, and one email until it leaves.
  await lead("102", null);
  await lead("103", null);
  expect(await notices(owner), "one notice").toEqual(["meta_queue"]);
  const { rowCount } = await admin.query(
    `select 1 from weft.external_effects
      where effect_key like 'mail.notification.%' and state = 'pending'`,
  );
  expect(rowCount, "one email until it leaves").toBe(1);
  const second = await deliver();
  expect(second.sent.map((one) => one.to)).toEqual(["marta@example.test"]);
  const notice = linkOf(second.sent[0]?.text);
  await markNotificationRead(business, company, owner, notice);

  // The next one brings the notice back as new, and the link of the first email still opens it.
  await lead("104", null);
  expect(await notices(owner), "the next contact").toEqual(["meta_queue"]);
  expect(await readNotification(business, company, owner, notice), "new again").toMatchObject({
    id: notice,
    read: false,
  });
  expect((await deliver()).sent.map((one) => linkOf(one.text))).toEqual([notice]);
});

/** The visits of the site, received by these people. */
async function receive(...people: WebActor[]) {
  const view = (await readSiteHours(business, company, owner)).find((one) => one.id === milano);
  await setSiteHours(business, company, owner, milano, view?.mark ?? "", {
    minutes: 60,
    gap: 0,
    notice: 0,
    daysAhead: 60,
    receivers: people.map((person) => person.id),
    hours: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
      weekday,
      day: null,
      opens: "08:00",
      closes: "20:00",
    })),
  });
}
/** Books a free hour. Without `worker` nothing gives it its contact yet. */
async function book(worker = true) {
  const { rows } = await admin.query<{ start: string }>(
    `select to_char(starts at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as start
       from weft.site_free_visits($1, current_date + 3, 1, now()) limit 1`,
    [milano],
  );
  const answer = await bookSiteVisit(
    business,
    company,
    new Request("https://example.test/api/site/book", {
      method: "POST",
      headers: { authorization: `Bearer ${key}` },
      body: JSON.stringify({
        id: randomUUID(),
        name: "Vera Sola",
        phone: `+39 335 ${String(++phones).padStart(7, "0")}`,
        start: rows[0]?.start,
        place: "shop",
      }),
    }),
  );
  expect(answer?.status).toBe(200);
  if (worker) await work();
}
const work = async () => {
  for (let turn = 0; turn < 50 && (await webTick(jobs, company)); turn++);
};
/** Books an hour that passes before the worker runs, so it cannot have its appointment. */
async function bookLate() {
  const now = (moment: string) =>
    admin.query(
      `create or replace function weft.web_now() returns timestamptz language sql volatile
         set search_path = '' as $$ select ${moment} $$`,
    );
  await book(false);
  await now("clock_timestamp() + interval '5 days'");
  try {
    await work();
  } finally {
    await now("clock_timestamp()");
  }
}
const chooseTasks = (person: WebActor, inApp: boolean, email: boolean) =>
  setNotificationPreferences(business, company, person, {
    kind: "task_assigned",
    inApp,
    email,
    locale: "en",
  });
const places = async (person: WebActor) =>
  (await admin.query("select from weft.notification_mail_sent where recipient = $1", [person.id]))
    .rowCount;
const mails = async () => (await deliver()).sent.map((one) => [one.to, one.subject]);
const BOOKED = "There is a new booking from the website · Weft";
const GIVEN = "A task or an appointment was given to you · Weft";

it("sends one email for a visit, when its person asked for either email", {
  timeout: 90_000,
}, async () => {
  await receive(anna);
  await book();
  expect(await queue(), "off at first").toEqual([]);
  expect(await notices(anna)).toEqual(["task_assigned"]);

  // The person who follows the contact and the people responsible do not receive the visit.
  await choose(anna, true, "it");
  await choose(owner, true);
  await choose(manager, true);
  await book();
  const { sent } = await deliver();
  expect(
    sent.map((one) => [one.to, one.subject]),
    "only the new contacts",
  ).toEqual([["anna@example.test", "C'è una nuova prenotazione dal sito · Weft"]]);
  expect(sent[0]?.text).toContain("i nuovi contatti da Meta e dal sito");
  // The random id in the link can have the digits of the number by chance.
  const words = JSON.stringify(sent).replace(/[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}/g, "id");
  expect(words).not.toMatch(/Vera|Sola|335|Milano/);
  expect(await notices(anna), "the bell as before").toEqual(["task_assigned", "task_assigned"]);
  expect(
    await openNotification(business, company, anna, linkOf(sent[0]?.text)),
    "the link",
  ).toMatch(/^[0-9a-f-]{36}$/);

  await choose(anna, false);
  await chooseTasks(anna, true, true);
  await book();
  expect(await mails(), "only the tasks").toEqual([["anna@example.test", GIVEN]]);
  await choose(anna, true);
  await book();
  expect(await mails(), "both").toEqual([["anna@example.test", GIVEN]]);
  expect(await places(anna), "one place for each email").toBe(3);
});

it("sends the email of a visit when one place of the hour is left", {
  timeout: 90_000,
}, async () => {
  await receive(anna);
  await choose(anna, true);
  await chooseTasks(anna, true, true);
  await admin.query(
    `insert into weft.notification_mail_sent (company_id, id, recipient)
       select $1, gen_random_uuid(), $2 from generate_series(2, $3::int)`,
    [company, anna.id, NOTIFICATION_LIMITS.emailsPerHour],
  );
  await book();
  expect(await mails(), "the last place").toEqual([["anna@example.test", GIVEN]]);
  await book();
  expect(await mails(), "no place").toEqual([]);
  expect(await notices(anna)).toEqual(["task_assigned", "task_assigned"]);
});

it("writes about a visit also with the tasks out of the bell, and changes nothing there", {
  timeout: 90_000,
}, async () => {
  await receive(anna);
  await chooseTasks(anna, false, false);
  await book();
  expect(await notices(anna), "without an email").toEqual(["web_request"]);
  await choose(anna, true);
  await book();
  expect(await notices(anna), "with an email").toEqual(["web_request", "web_request"]);
  expect(await mails()).toEqual([["anna@example.test", BOOKED]]);
  // The visit goes to somebody who does not follow the contacts of the website.
  await receive(bruno);
  await choose(bruno, true);
  await book();
  expect(await mails(), "who receives the visit").toEqual([["bruno@example.test", BOOKED]]);
});

it("checks the choices of a visit again before its email leaves", { timeout: 90_000 }, async () => {
  await receive(anna);
  await choose(anna, true);
  await book();
  await chooseTasks(anna, true, true);
  await choose(anna, false);
  expect(await mails(), "the other choice").toEqual([["anna@example.test", BOOKED]]);
  await book();
  await chooseTasks(anna, true, false);
  expect(await mails(), "neither").toEqual([]);
});

it("writes once to the people responsible about a booking without an appointment", {
  timeout: 90_000,
}, async () => {
  await receive(anna);
  await choose(anna, true);
  await choose(manager, true);
  await bookLate();
  expect(await notices(manager)).toEqual(["web_booking"]);
  expect(await notices(anna)).toEqual(["web_request"]);
  expect(await mails(), "a booking").toEqual([["gina@example.test", BOOKED]]);

  // The owner follows the contact and is responsible too.
  await change({ op: "agent", agent: owner.id });
  await choose(manager, false);
  await choose(owner, true);
  await receive(owner);
  await bookLate();
  expect(await notices(owner)).toEqual(["web_booking", "web_booking", "web_request"]);
  expect(await mails(), "who follows the contact").toEqual([["marta@example.test", BOOKED]]);
  expect(await places(owner), "one place").toBe(1);

  // Nobody follows the contact.
  await change({ op: "agent", agent: null });
  await receive(anna);
  await choose(manager, true);
  await bookLate();
  expect((await mails()).sort(), "nobody follows").toEqual([
    ["gina@example.test", BOOKED],
    ["marta@example.test", BOOKED],
  ]);
});

it("has one email when the worker stops in the middle or runs twice", {
  timeout: 90_000,
}, async () => {
  await receive(anna);
  await choose(anna, true);
  await chooseTasks(anna, true, true);
  await book(false);
  // The process stops before its transaction ends: nothing of it stays.
  const stopped = await jobs.connect();
  await stopped.query("begin");
  await stopped.query("select set_config('weft.company_id', $1, true)", [company]);
  expect((await stopped.query("select weft.web_job() as ran")).rows).toEqual([{ ran: true }]);
  await stopped.query("rollback");
  stopped.release();
  expect([await queue(), await notices(anna), await places(anna)], "stopped").toEqual([[], [], 0]);

  // A passing fault between the contact and the appointment: the request waits as a whole.
  await admin.query(`create function public.busy() returns trigger language plpgsql as $$
    begin raise exception 'busy' using errcode = '40001'; end $$`);
  await admin.query(
    "create trigger busy before insert on weft.activities for each row execute function public.busy()",
  );
  try {
    await work();
  } finally {
    await admin.query("drop function public.busy() cascade");
  }
  expect([await queue(), await notices(anna), await places(anna)], "waits").toEqual([[], [], 0]);
  await admin.query("update weft.web_requests set due = now()");
  await work();
  await work();
  const again = () =>
    admin.query(
      "select weft.web_appoint(b.request) from weft.web_bookings b where b.company_id = $1",
      [company],
    );
  await again();
  expect(await places(anna)).toBe(1);
  expect(await mails(), "one email").toEqual([["anna@example.test", GIVEN]]);
  await again();
  expect(await mails(), "none after it").toEqual([]);

  // The same for a booking without an appointment.
  await choose(manager, true);
  await bookLate();
  await again();
  expect(await mails(), "one for a stuck booking").toEqual([["gina@example.test", BOOKED]]);
});

it("knows whether Weft can send email, as long as the worker says it", async () => {
  const mail = async () => (await readNotificationPreferences(business, company, anna)).mail;
  expect(await mail(), "nobody said it").toBeNull();
  await reportMailService(jobs, company, false);
  expect(await mail(), "started without a mail service").toBe(false);
  await reportMailService(jobs, company, true);
  expect(await mail(), "started again with one").toBe(true);
  await admin.query("update weft.mail_service set seen = now() - interval '16 minutes'");
  expect(await mail(), "silent for too long").toBeNull();
  // Only the worker says it, and a database that is not there breaks nothing.
  await reportMailService(business, company, false);
  expect(await mail()).toBeNull();
});
