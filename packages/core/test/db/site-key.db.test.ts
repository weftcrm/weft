// SPDX-License-Identifier: AGPL-3.0-only
// The key of the website of a site and the requests that it sends. The requests pass through
// the function of the route, and the worker is one turn of its loop.
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  ActionDeniedError,
  BUSINESS_ROLE,
  changeContactDetails,
  changeSiteKey,
  createContact,
  createOwner,
  createPerson,
  createSite,
  deactivatePerson,
  handOverContact,
  issueInstallCode,
  JOBS_ROLE,
  mergeContacts,
  openNotification,
  personRights,
  RUNTIME_ROLE,
  readContact,
  readNotifications,
  readRoles,
  readSiteKeys,
  readSiteRequests,
  receiveSiteContact,
  type SiteKeyChange,
  SiteKeyStaleError,
  setPersonRoles,
  setPersonSites,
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
import { KEY_MUTANTS } from "./site-key.mutants.ts";

const company = randomUUID();
const passwordHash = async () => "hash-of-a-fixture-password";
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
const viewOf = async (site = milano, who = owner) =>
  (await readSiteKeys(business, company, who)).find((view) => view.id === site);
const change = async (what: SiteKeyChange, site = milano, who = owner) =>
  changeSiteKey(business, company, who, site, (await viewOf(site))?.key?.id ?? null, what);
const makeKey = async (grace = 0, site = milano) =>
  (await change({ op: "new", grace }, site)) ?? "";

let phones = 0;
/** A request with a phone number that nobody else has. */
const ask = (part: object = {}) => ({
  id: randomUUID(),
  name: "Lia Verdi",
  phone: `+39 333 ${String(++phones).padStart(7, "0")}`,
  message: "Vorrei provare un letto.",
  ...part,
});
const send = (body: object, by = key) =>
  receiveSiteContact(
    business,
    company,
    new Request("https://example.test/api/site/contact", {
      method: "POST",
      headers: { authorization: `Bearer ${by}` },
      body: JSON.stringify(body),
    }),
  );
const status = async (body: object, by = key) => (await send(body, by))?.status ?? null;
/**
 * What a key that does not open gets: nothing, even for a body that is wrong, so nobody else
 * makes the server read one. The second value is the database asked with the request.
 */
const shut = async (by: string) => [
  await status({ wrong: true }, by),
  await withCompany(business, company, async (client) => {
    const { rows } = await client.query<{ answer: string | null }>(
      "select weft.web_receive(sha256($1::text::bytea), $2, $3, '{}') as answer",
      [by, randomUUID(), Buffer.alloc(32)],
    );
    return rows[0]?.answer;
  }),
];
/** All that a website can see of an answer. */
const seen = async (body: object) => {
  const answer = await send(body);
  return [answer?.status, [...(answer?.headers ?? [])], await answer?.text()];
};
const work = async () => {
  for (let turn = 0; turn < 50 && (await webTick(jobs, company)); turn++);
};
const contacts = async (where = "true") =>
  (
    await admin.query<{ id: string; name: string; source: string | null; assignee: string }>(
      `select id, name, source, assignee from weft.contacts c where ${where} order by created_at, id`,
    )
  ).rows;
const count = async (table: string, where = "true", values: unknown[] = []) =>
  (await admin.query(`select 1 from weft.${table} where ${where}`, values)).rowCount;
const bell = async (who: WebActor) =>
  (await readNotifications(business, company, who)).rows.filter((row) =>
    row.kind.startsWith("web_"),
  );
const kinds = async (who: WebActor) => (await bell(who)).map((row) => row.kind).sort();
const known = (name: string, phone: string | null, email: string | null = null, who = anna) =>
  createContact(business, company, who, {
    kind: "person",
    name,
    siteId: milano,
    ...(phone ? { phone } : {}),
    ...(email ? { email } : {}),
  });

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
  await applyMutant(admin, KEY_MUTANTS, process.env.WEFT_RECORD_MUTANT);
}, 120_000);

beforeEach(async () => {
  await admin.query("select set_config('weft.company_id', $1, false)", [company]);
  await admin.query("delete from weft.notifications");
  await admin.query("delete from weft.web_requests");
  await admin.query("delete from weft.web_keys");
  key = await makeKey();
  await change({ op: "agent", agent: anna.id });
}, 60_000);

afterAll(async () => {
  await Promise.all([runtime?.end(), business?.end(), jobs?.end()]);
  await database?.drop();
}, 60_000);

it("opens for the key of a site only, and never for one replaced or switched off", {
  timeout: 90_000,
}, async () => {
  expect(await status(ask()), "right key").toBe(202);
  for (const wrong of ["", "weft_site_", `weft_site_${"A".repeat(43)}`, `${key}x`])
    expect(await shut(wrong), `wrong key ${wrong.length}`).toEqual([null, null]);
  const second = await makeKey();
  expect(await shut(key), "replaced key").toEqual([null, null]);
  const third = await makeKey(1);
  expect(await status(ask(), second), "key in its last hour").toBe(202);
  expect((await viewOf())?.key?.usedAt, "use of the old key").toBeNull();
  expect(await status(ask(), third), "new key").toBe(202);
  expect((await viewOf())?.key?.usedAt, "use of the new key").not.toBeNull();
  await admin.query("update weft.web_keys set old_until = clock_timestamp()");
  expect(await shut(second), "key after its last hour").toEqual([null, null]);
  await change({ op: "off" });
  expect(await shut(third), "key switched off").toEqual([null, null]);
  const fourth = await makeKey(24);
  expect(await shut(third), "key that was off gets no last hours").toEqual([null, null]);
  const fifth = await makeKey(24);
  await change({ op: "off" });
  await change({ op: "on" });
  expect(await status(ask(), fifth), "key switched on again").toBe(202);
  expect(await shut(fourth), "old key after a stop").toEqual([null, null]);
  const grace = await makeKey(5).then(
    () => "made",
    () => "refused",
  );
  expect(grace, "other hours").toBe("refused");
});

it("does not take a request while its key is being replaced", { timeout: 60_000 }, async () => {
  const other = await database.connect("admin");
  await other.query("begin");
  await other.query("update weft.web_keys set digest = sha256('x')");
  const waiting = withCompany(business, company, (client) =>
    client.query("select weft.web_receive(sha256($1::text::bytea), $2, $3, '{}') as answer", [
      key,
      randomUUID(),
      Buffer.alloc(32),
    ]),
  );
  await new Promise((done) => setTimeout(done, 300));
  await other.query("commit");
  expect((await waiting).rows[0].answer, "key replaced in the meantime").toBeNull();
});

it("answers like a missing page when the company has no key", { timeout: 60_000 }, async () => {
  await admin.query("delete from weft.web_keys");
  expect(await status(ask())).toBeNull();
  expect((await viewOf())?.key).toBeNull();
});

it("keeps the key nowhere", { timeout: 60_000 }, async () => {
  await status(ask());
  const { rows } = await admin.query<{ text: string }>(
    `select to_jsonb(k)::text as text from weft.web_keys k
     union all select to_jsonb(a)::text from weft.audit_content a
     union all select to_jsonb(f)::text from weft.audit_facts f
     union all select to_jsonb(e)::text from weft.team_effects e`,
  );
  const stored = rows.map((row) => row.text).join("\n");
  expect(stored).toContain("core.site.key_set");
  expect(stored).not.toContain(key.slice(10));
  const { rows: hash } = await admin.query(
    "select encode(digest, 'hex') as hex from weft.web_keys",
  );
  expect(JSON.stringify(await readSiteKeys(business, company, owner)), "hash").not.toContain(
    hash[0].hex,
  );
});

it("lets only a person who may change a site see and change its key", {
  timeout: 60_000,
}, async () => {
  expect(await readSiteKeys(business, company, anna), "sales reads").toEqual([]);
  const seenKey = (await viewOf())?.key?.id ?? null;
  await expect(
    changeSiteKey(business, company, anna, milano, seenKey, { op: "off" }),
  ).rejects.toBeInstanceOf(ActionDeniedError);
  expect(await status(ask())).toBe(202);
});

it("lets one of two changes win, and refuses a person who does not receive contacts there", {
  timeout: 60_000,
}, async () => {
  const seenKey = (await viewOf())?.key?.id ?? null;
  await makeKey();
  const late = await changeSiteKey(business, company, owner, milano, seenKey, {
    op: "new",
    grace: 0,
  }).catch((error: unknown) => error);
  expect(late instanceof SiteKeyStaleError, "late change").toBe(true);
  const other = await createPerson(
    business,
    company,
    owner,
    { name: "Carlo", email: `${randomUUID()}@example.test` },
    passwordHash,
  );
  const chosen = await change({ op: "agent", agent: other }).catch((error: unknown) => error);
  expect(chosen instanceof SiteKeyStaleError, "person without the site").toBe(true);
});

it("gives the same answer to the same request, and refuses another one with its number", {
  timeout: 90_000,
}, async () => {
  const body = ask({ email: "lia.uno@example.test" });
  const first = await seen(body);
  await work();
  const { id, ...rest } = body;
  expect(await seen({ ...rest, id: id.toUpperCase() }), "repeat").toEqual(first);
  await work();
  expect(
    (await contacts("name = 'Lia Verdi' and c.id in (select contact from weft.web_requests)"))
      .length,
  ).toBe(1);
  expect(await status({ ...body, message: "Altro" }), "different content").toBe(409);
  expect(await count("web_requests")).toBe(1);
  // The number of a request belongs to one site.
  const there = await makeKey(0, torino);
  expect(await status({ ...body, message: "Altro" }, there), "other site").toBe(202);
});

it("keeps one of two equal requests that arrive together", { timeout: 60_000 }, async () => {
  const body = ask();
  const answers = await Promise.all(Array.from({ length: 6 }, () => status(body)));
  expect(answers, "together").toEqual([202, 202, 202, 202, 202, 202]);
  expect(await count("web_requests")).toBe(1);
  const mixed = ask();
  const two = await Promise.all([status(mixed), status({ ...mixed, message: "Altro" })]);
  expect(two.sort(), "together and different").toEqual([202, 409]);
});

it("makes a new contact with the source of the website, for the person chosen", {
  timeout: 60_000,
}, async () => {
  const body = ask({ name: "  Nora   Neri ", email: "Nora@Example.test" });
  await status(body);
  await work();
  const [nora] = await contacts("name = 'Nora Neri'");
  expect(nora, "new contact").toMatchObject({ source: "website", assignee: anna.id });
  const { rows } = await admin.query(
    "select kind, value from weft.contact_channels where contact_id = $1 order by kind",
    [nora?.id],
  );
  expect(rows).toEqual([
    { kind: "email", value: "nora@example.test" },
    { kind: "phone", value: body.phone },
  ]);
  expect(await kinds(anna)).toEqual(["web_request"]);
  expect(await kinds(owner)).toEqual([]);
  const opened = await openNotification(business, company, anna, (await bell(anna))[0]?.id ?? "");
  expect(opened, "notice opens the contact").toBe(nora?.id);
  const requests = await readSiteRequests(business, company, anna, nora?.id ?? "");
  expect(requests).toMatchObject([{ details: { name: "Nora Neri", message: body.message } }]);
  expect(await readSiteRequests(business, company, bruno, nora?.id ?? ""), "colleague").toEqual([]);
});

it("adds the request to the one contact it matches and changes nothing on it", {
  timeout: 90_000,
}, async () => {
  const row = async (id: string) =>
    (
      await admin.query(
        `select c.xmin::text as written, to_jsonb(c) as contact, (select jsonb_agg(to_jsonb(h) order by h.id)
           from weft.contact_channels h where h.contact_id = c.id) as channels
         from weft.contacts c where c.id = $1`,
        [id],
      )
    ).rows[0];
  const id = await known("Rita Rossi", "+39 340 1110001", "rita@example.test", bruno);
  const before = await row(id);
  await status(ask({ name: "Rita R.", phone: "+39-340-111-0001", email: "altra@example.test" }));
  await status(ask({ name: "Rita", phone: undefined, email: "RITA@example.test" }));
  const total = (await contacts()).length;
  await work();
  expect((await contacts()).length, "no new contact").toBe(total);
  expect(await row(id), "contact unchanged").toEqual(before);
  expect(await count("web_requests", "contact = $1", [id])).toBe(2);
  expect(await kinds(bruno), "its own person hears of it").toEqual(["web_request", "web_request"]);
  expect(await kinds(anna)).toEqual([]);
  // The same number at another site is another contact.
  const there = await makeKey(0, torino);
  await status(ask({ phone: "+39 340 1110001" }), there);
  await work();
  expect((await contacts()).length, "other site").toBe(total + 1);
});

it("does not take a number or an address that a contact had before for that contact", {
  timeout: 90_000,
}, async () => {
  const old = { phone: "+39 340 7770001", email: "ada.prima@example.test" };
  const ada = await known("Ada Prima", old.phone, old.email, owner);
  const refusals = async () =>
    (
      await admin.query(
        `select weft.wa_opposed($1, 'p:393407770001') as number,
           weft.wa_opposed_before($2, 'p:393407770002') as follows,
           weft.mail_opposed_before($2) as address,
           (select count(*)::int from weft.wa_oppositions) + (select count(*)::int from weft.mail_oppositions) as kept`,
        [company, ada],
      )
    ).rows[0];
  await admin.query(
    `with a as (insert into weft.wa_oppositions (company_id, identity_key, stopped, changed)
       values ($1, weft.wa_key($1, 'p:393407770001'), true, 11))
     insert into weft.mail_oppositions (company_id, address) values ($1, weft.mail_suppression_key($1, $2))`,
    [company, old.email],
  );
  const now = await readContact(business, company, owner, ada);
  const next = { phone: "+39 340 7770002", email: "ada.dopo@example.test" };
  await changeContactDetails(
    business,
    company,
    owner,
    ada,
    (["phone", "email"] as const).map((field) => {
      const channel = now?.channels.find((item) => item.kind === field);
      return { field, id: channel?.id ?? "", from: channel?.value ?? "", to: next[field] };
    }),
  );
  const refused = { number: true, follows: true, address: true, kept: 2 };
  expect(await refusals(), "after the correction").toEqual(refused);

  await status(ask({ name: "Altra Persona", phone: old.phone }));
  await status(ask({ name: "Terza Persona", phone: undefined, email: old.email }));
  await work();
  expect(await count("web_requests", "contact = $1", [ada]), "number of before").toBe(0);
  expect((await contacts("name in ('Altra Persona', 'Terza Persona')")).length).toBe(2);
  expect(await refusals(), "refusals stay").toEqual(refused);

  await status(ask({ name: "Ada", phone: next.phone, email: next.email }));
  await work();
  expect(await count("web_requests", "contact = $1", [ada]), "number of now").toBe(1);
});

it("puts a request that matches two contacts in review", { timeout: 60_000 }, async () => {
  const one = await known("Ugo Uno", "+39 340 2220001");
  const two = await known("Ugo Due", null, "ugo@example.test");
  await status(ask({ name: "Ugo", phone: "+39 340 2220001", email: "ugo@example.test" }));
  await work();
  expect(await count("web_requests", "contact in ($1, $2)", [one, two]), "neither").toBe(0);
  expect(await count("web_requests", "review and contact is not null"), "review").toBe(1);
  expect(await kinds(owner)).toEqual(["web_review"]);
  expect(await kinds(anna)).toEqual(["web_request"]);
  expect(await count("notifications", "kind = 'web_review'"), "only owners").toBe(1);
  // A notice left from when a person was an owner or a manager.
  await admin.query(
    `insert into weft.notifications (company_id, id, recipient, kind, subject_id, in_bell, emailed)
     select company_id, gen_random_uuid(), $1::uuid, kind, subject_id, true, false
       from weft.notifications where kind = 'web_review'
     union all select $2::uuid, gen_random_uuid(), $3::uuid, 'web_limit', $4::uuid, true, false`,
    [manager.id, company, bruno.id, milano],
  );
  expect(await kinds(manager), "review is for owners").toEqual([]);
  expect(await kinds(bruno), "limit is for managers").toEqual([]);
});

it("warns the people responsible when nobody follows the contact, until somebody does", {
  timeout: 90_000,
}, async () => {
  await change({ op: "agent", agent: null });
  await status(ask({ name: "Piero Coda" }));
  await work();
  const [piero] = await contacts("name = 'Piero Coda'");
  expect(piero?.assignee).toBe(owner.id);
  expect(await kinds(owner)).toEqual(["web_queue"]);
  expect(await kinds(manager)).toEqual(["web_queue"]);
  expect(await kinds(anna)).toEqual([]);
  await handOverContact(business, company, owner, piero?.id ?? "", {
    from: owner.id,
    to: bruno.id,
    reason: "given",
    family: [],
  });
  expect(await kinds(manager), "given to somebody").toEqual([]);

  // The notice of a request is for who follows the contact now.
  await change({ op: "agent", agent: owner.id });
  await status(ask({ name: "Tino Coda" }));
  await work();
  expect(await kinds(owner)).toEqual(["web_request"]);
  const [tino] = await contacts("name = 'Tino Coda'");
  await handOverContact(business, company, owner, tino?.id ?? "", {
    from: owner.id,
    to: bruno.id,
    reason: "given",
    family: [],
  });
  expect(await kinds(owner), "handed over").toEqual([]);

  // A person who left does not receive anything.
  const gone = await createPerson(
    business,
    company,
    owner,
    { name: "Dario", email: "dario@example.test" },
    passwordHash,
  );
  const sales = (await readRoles(business, company, owner)).find((r) => r.readyKey === "sales");
  await setPersonRoles(business, company, owner, gone, [sales?.id ?? ""]);
  await setPersonSites(business, company, owner, gone, [milano]);
  await change({ op: "agent", agent: gone });
  await deactivatePerson(business, company, owner, gone);
  await status(ask({ name: "Sara Coda" }));
  await work();
  expect((await contacts("name = 'Sara Coda'"))[0]?.assignee, "person who left").toBe(owner.id);
});

it("never says whether a contact is known", { timeout: 90_000 }, async () => {
  await known("Vera Nota", "+39 340 3330001", "vera@example.test");
  await known("Vera Doppia", "+39 340 3330001");
  const people = [
    { phone: "+39 340 3330001", email: "vera@example.test" },
    { phone: "+39 340 3330009", email: "nessuno@example.test" },
  ];
  const story = async (person: object) => {
    const answers = [];
    const first = ask(person);
    answers.push(await seen(first), await seen(first), await seen({ ...first, message: "Altro" }));
    await work();
    answers.push(await seen(first));
    for (let more = 0; more < 5; more++) answers.push(await seen(ask(person)));
    return answers;
  };
  const [vera, nobody] = [await story(people[0] ?? {}), await story(people[1] ?? {})];
  expect(vera, "known and unknown").toEqual(nobody);
  expect(vera.map(([code]) => code)).toEqual([202, 202, 409, 202, 202, 202, 202, 202, 429]);
});

it("limits a phone, an email, a minute and a day, and counts what it refuses", {
  timeout: 120_000,
}, async () => {
  const past = (minutes: number) =>
    admin.query("update weft.web_requests set arrived = arrived - make_interval(mins => $1)", [
      minutes,
    ]);
  for (let n = 0; n < 5; n++) await status(ask({ phone: "+39 340 4440001" }));
  expect(await status(ask({ phone: "+39 (340) 4440001" })), "phone").toBe(429);
  for (let n = 0; n < 5; n++) await status(ask({ email: "x@example.test" }));
  expect(await status(ask({ email: "x@example.test" })), "email").toBe(429);
  const first = ask();
  await status(first);
  for (let n = 0; n < 9; n++) await status(ask());
  const minute = await send(ask());
  expect(minute?.status, "minute").toBe(429);
  expect(minute?.headers.get("retry-after")).toBe("60");
  expect(await status(first), "a repeat is not limited").toBe(202);
  await past(2);
  expect(await status(ask()), "a minute later").toBe(202);
  await admin.query(
    `insert into weft.web_requests (company_id, site_id, number, content, arrived)
     select $1, $2, sha256(n::text::bytea), sha256('x'), clock_timestamp() - interval '1 hour'
       from generate_series(1, 279) n`,
    [company, milano],
  );
  // A new key does not start the count again.
  key = await makeKey();
  const day = await send(ask());
  expect(day?.status, "day").toBe(429);
  expect(day?.headers.get("retry-after")).toBe("3600");
  expect((await viewOf())?.key?.refused, "refused").toBe(4);
  expect(await kinds(owner), "one notice a day").toEqual(["web_limit"]);
  expect(await kinds(manager)).toEqual(["web_limit"]);
  const there = await makeKey(0, torino);
  expect(await status(ask(), there), "other site").toBe(202);
  await admin.query("update weft.web_keys set refused = 1000 where site_id = $1", [milano]);
  await status(ask());
  expect((await viewOf())?.key?.refused, "refused limit").toBe(1000);
  await past(25 * 60);
  await admin.query("update weft.web_keys set refused_at = refused_at - interval '25 hours'");
  expect(await status(ask()), "a day later").toBe(202);
  expect((await viewOf())?.today, "today").toBe(1);
  expect((await viewOf())?.key?.refused, "refused yesterday").toBe(0);
});

it("does not push other notices out of the bell, nor write for each repeat", {
  timeout: 90_000,
}, async () => {
  await admin.query(
    `insert into weft.notifications (company_id, id, recipient, kind, subject_id, in_bell, emailed, created_at)
     select $1, gen_random_uuid(), $2, 'contact_received', gen_random_uuid(), true, false, now() - interval '1 day'
       from generate_series(1, 150)`,
    [company, anna.id],
  );
  await admin.query(
    `insert into weft.web_requests (company_id, site_id, number, content, details, arrived)
     select $1, $2, sha256(n::text::bytea), sha256('x'),
         jsonb_build_object('name', 'Folla ' || n, 'email', 'folla' || n || '@example.test'), clock_timestamp()
       from generate_series(1, 60) n`,
    [company, milano],
  );
  while (await webTick(jobs, company));
  expect(await count("notifications", "kind = 'web_request'"), "own limit").toBe(50);
  expect(await count("notifications", "kind = 'contact_received'")).toBe(150);
  expect((await contacts("name like 'Folla %'")).length, "every contact is there").toBe(60);
  await admin.query("delete from weft.web_requests");
  const body = ask();
  await status(body);
  const version = async () =>
    (await admin.query("select ctid::text, used_at from weft.web_keys")).rows;
  const before = await version();
  for (let n = 0; n < 5; n++) await status(body);
  expect(await version(), "no write").toEqual(before);
});

it("keeps a consent only when it was given, and lifts no opposition", {
  timeout: 60_000,
}, async () => {
  const id = await known("Ada Stop", "+39 340 5550001", "ada@example.test");
  await admin.query(
    "insert into weft.sms_oppositions (company_id, phone_key) values ($1, sha256('ada'))",
    [company],
  );
  await admin.query(
    "insert into weft.wa_oppositions (company_id, identity_key, stopped) values ($1, sha256('ada'), true)",
    [company],
  );
  const oppositions = async () =>
    (
      await admin.query(
        `select to_jsonb(s) as row from weft.sms_oppositions s union all select to_jsonb(w) from weft.wa_oppositions w
         union all select to_jsonb(m) from weft.mail_oppositions m union all select to_jsonb(r) from weft.consent_receipts r`,
      )
    ).rows;
  const before = await oppositions();
  const marketing = {
    text: "Sì alle offerte",
    version: "2031-01",
    at: "2031-03-03T10:00:00+01:00",
  };
  await status(ask({ phone: "+39 340 5550001", marketing }));
  await status(ask({ phone: "+39 340 5550001" }));
  await work();
  const requests = await readSiteRequests(business, company, anna, id);
  expect(requests.map((request) => request.details.marketing)).toEqual([
    undefined,
    { ...marketing, at: "2031-03-03T09:00:00.000Z" },
  ]);
  expect(await oppositions()).toEqual(before);
});

it("does not bring an erased person back", { timeout: 90_000 }, async () => {
  await change({ op: "agent", agent: owner.id });
  const body = ask({ name: "Olga Via", email: "olga@example.test" });
  await status(body);
  await work();
  const [olga] = await contacts("name = 'Olga Via'");
  const waiting = ask({ name: "Olga", phone: undefined, email: "olga@example.test" });
  await status(waiting);
  expect(await personRights(business, company, owner, olga?.id ?? "", "erase")).toMatchObject({
    review: false,
  });
  const total = (await contacts()).length;
  expect(await status(body), "late repeat").toBe(202);
  expect(await status(waiting)).toBe(202);
  await work();
  expect((await contacts()).length, "nobody comes back").toBe(total);
  const { rows } = await admin.query(
    "select details, contact, queued, review from weft.web_requests",
  );
  expect(rows, "only the hashes stay").toEqual(
    Array(2).fill({ details: null, contact: null, queued: false, review: false }),
  );
  expect(await count("notifications", "kind like 'web_%'"), "notices").toBe(0);
});

it("gives the requests in the export, also after a merge", { timeout: 90_000 }, async () => {
  await change({ op: "agent", agent: owner.id });
  const body = ask({ name: "Iris Uno", answers: [{ label: "Città", text: "Milano" }] });
  await status(body);
  await work();
  const [iris] = await contacts("name = 'Iris Uno'");
  const survivor = await known("Iris Due", null, null, owner);
  await mergeContacts(business, company, owner, survivor, iris?.id ?? "");
  expect(await readSiteRequests(business, company, owner, survivor)).toHaveLength(1);
  // The number of the merged contact leads to the one that stayed.
  await status(ask({ name: "Iris", phone: body.phone }));
  await status(ask({ name: "Un'altra persona" }));
  await work();
  expect(await readSiteRequests(business, company, owner, survivor), "merged").toHaveLength(2);
  const file = await personRights(business, company, owner, survivor, "export");
  expect(file, "export").toMatchObject({
    data: {
      webRequests: [
        { site: "Milano", request: { answers: [{ text: "Milano" }] } },
        { site: "Milano", request: { name: "Iris" } },
      ],
    },
  });
});

it("keeps the requests in order while the worker is stopped, and says since when", {
  timeout: 90_000,
}, async () => {
  for (const name of ["Primo", "Secondo", "Terzo"]) await status(ask({ name }));
  expect((await viewOf())?.waiting, "just arrived").toBeNull();
  await admin.query("update weft.web_requests set arrived = arrived - interval '10 minutes'");
  const { rows } = await admin.query("select min(arrived) as since from weft.web_requests");
  expect(new Date((await viewOf())?.waiting ?? 0), "since").toEqual(rows[0].since);
  // A request that cannot have its contact does not stop the ones after it.
  await admin.query(
    "update weft.web_requests set details = details || '{\"phone\":\"non un numero\"}' where details->>'name' = 'Primo'",
  );
  const worked = await work().then(
    () => true,
    () => false,
  );
  expect(worked, "one that fails").toBe(true);
  const made = (await contacts("name in ('Primo', 'Secondo', 'Terzo')")).map((one) => one.name);
  expect(made, "order").toEqual(["Secondo", "Terzo"]);
  expect((await viewOf())?.waiting, "still waits").not.toBeNull();
  await admin.query(
    'update weft.web_requests set due = clock_timestamp(), details = details || \'{"phone":"+39 340 6660001"}\' where contact is null',
  );
  await work();
  expect((await viewOf())?.waiting, "done").toBeNull();
});
