// SPDX-License-Identifier: AGPL-3.0-only

// Address suggestions against a real database (migration 0164): who may ask, how often, what the
// owner accepts, and what stays afterwards. The provider is always the double of this file, and
// every address, person and key is invented.
import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  ADDRESS_CONNECTOR,
  ADDRESS_ID,
  BUSINESS_ROLE,
  changeConnector,
  changePlugin,
  completeAddress,
  createContact,
  createOwner,
  createPerson,
  createSite,
  installOfficialPlugin,
  issueInstallCode,
  RUNTIME_ROLE,
  readAddressView,
  readRoles,
  setPersonRoles,
  setPersonSites,
  suggestAddresses,
  switchAddresses,
  withCompany,
} from "../../src/index.ts";
import {
  createTestDatabase,
  openFullSession,
  type TestDatabase,
  type WebActor,
} from "../../src/testing.ts";
import { ADDRESS_MUTANTS } from "./address.mutants.ts";
import { applyMutant } from "./record-permission.mutants.ts";

let database: TestDatabase;
let business: pg.Pool;
let admin: pg.Client;
const COMPANY = randomUUID();
const KEY = "invented-key-of-the-suite";
const LINE = "Via delle Prove 1, Esempio";
const WHOLE = "Via delle Prove 1, 00000 Esempio EX, Italia";
let milano = "";
/** A contact of Milano, where Giulia sells and Carla only reads, and one of Torino. */
let anna = "";
let bruno = "";
/** Paolo owns. */
const who = {} as Record<"paolo" | "giulia" | "carla", WebActor>;
const hash = async () => "hash-of-a-fixture-password";
const signedIn = async (id: string): Promise<WebActor> => ({
  kind: "user",
  id,
  credential: { kind: "web", session: await openFullSession(database, id) },
});
const sql = async <Row extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await admin.query<Row>(text, values)).rows;
const scope = (actor: WebActor) => ({ business, companyId: COMPANY, actor });

/** What the double of the provider got, and what it answers next. */
const sent: { url: string; body: string; key: string | null }[] = [];
let status = 200;
const provider = vi.fn(async (url: string | URL | Request, options?: RequestInit) => {
  sent.push({
    url: String(url),
    body: String(options?.body ?? ""),
    key: new Headers(options?.headers).get("X-Goog-Api-Key"),
  });
  if (status !== 200) return new Response("{}", { status });
  return String(url).endsWith(":autocomplete")
    ? Response.json({
        suggestions: [{ placePrediction: { placeId: "place-1", text: { text: LINE } } }],
      })
    : Response.json({ formattedAddress: WHOLE });
});

const draft = (contactId: string | null = anna, session: string = randomUUID()) => ({
  contactId,
  session,
  language: "it",
});
const suggest = (actor = who.giulia, address = draft(), text = "via delle prove") =>
  suggestAddresses(scope(actor), address, text);
const choose = (address: ReturnType<typeof draft>, actor = who.giulia) =>
  completeAddress(scope(actor), address, "place-1");
const refused = (action: Promise<unknown>) =>
  action.then(
    () => "done",
    (error: { code?: string }) => error.code,
  );
const view = (actor = who.paolo) => readAddressView(scope(actor));
/** The owner saves a key: the id under which the vault keeps it. */
async function saveKey(token: string | null = KEY) {
  const before = (await view())?.owner;
  if (!before) throw new Error("the plugin is not on");
  const saved = await changeConnector(scope(who.paolo), {
    installation: before.installation,
    connector: ADDRESS_CONNECTOR.id,
    reference: before.reference,
    origin: ADDRESS_CONNECTOR.origin,
    token,
  });
  expect(saved).toBe(true);
  return (await view())?.owner?.reference ?? null;
}
/** Earlier requests of a person, as if they had been made `ago`. */
const earlier = (count: number, ago: string, person = who.giulia, session: string = randomUUID()) =>
  sql(
    `insert into weft.address_calls(company_id,person,session,choice,called_at)
     select $1,$2,$3,false,clock_timestamp()-$4::interval from generate_series(1,$5)`,
    [COMPANY, person.id, session, ago, count],
  );
const month = (calls: number) =>
  sql(
    `insert into weft.address_months(company_id,month,calls) values($1,weft.address_month(),$2)
     on conflict(company_id,month) do update set calls=excluded.calls`,
    [COMPANY, calls],
  );
const used = async () => (await view())?.owner?.used;

beforeAll(async () => {
  vi.stubEnv("WEFT_VAULT_KEY", randomBytes(32).toString("hex"));
  vi.stubGlobal("fetch", provider);
  database = await createTestDatabase();
  const runtime = database.pool(RUNTIME_ROLE, 2);
  business = database.pool(BUSINESS_ROLE, 6);
  admin = await database.connect("admin");
  await withCompany(runtime, COMPANY, (client) =>
    client.query("insert into weft.companies(id,name) values($1,'Bottega Esempio')", [COMPANY]),
  );
  const code = await issueInstallCode(runtime, COMPANY);
  const paolo = { code, name: "Paolo", email: "paolo@example.test" };
  who.paolo = await signedIn(await createOwner(runtime, COMPANY, paolo, hash));
  milano = await createSite(business, COMPANY, who.paolo, "Milano");
  const torino = await createSite(business, COMPANY, who.paolo, "Torino");
  await setPersonSites(business, COMPANY, who.paolo, who.paolo.id, [milano, torino]);
  const roles = await readRoles(business, COMPANY, who.paolo);
  for (const [name, key] of [
    ["giulia", "sales"],
    ["carla", "read_only"],
  ] as const) {
    const person = { name, email: `${name}@example.test` };
    const id = await createPerson(business, COMPANY, who.paolo, person, hash);
    const role = roles.find((one) => one.readyKey === key)?.id as string;
    await setPersonRoles(business, COMPANY, who.paolo, id, [role]);
    await setPersonSites(business, COMPANY, who.paolo, id, [milano]);
    who[name] = await signedIn(id);
  }
  const contact = { kind: "person", name: "Anna" } as const;
  anna = await createContact(business, COMPANY, who.giulia, { ...contact, siteId: milano });
  bruno = await createContact(business, COMPANY, who.paolo, {
    ...contact,
    name: "Bruno",
    siteId: torino,
  });
  await sql("select set_config('weft.company_id',$1,false)", [COMPANY]);
  await applyMutant(admin, ADDRESS_MUTANTS, process.env.WEFT_RECORD_MUTANT);
}, 120_000);

afterAll(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await database?.drop();
});

/** Each test starts with the plugin on, a key, the yes of the owner and no request. */
beforeEach(async () => {
  if ((await view()) === null) {
    await installOfficialPlugin(business, COMPANY, who.paolo, ADDRESS_ID);
    await changePlugin(business, COMPANY, who.paolo, "enable", ADDRESS_ID).catch(() => {});
  }
  const reference = (await view())?.owner?.reference ?? (await saveKey());
  await sql("delete from weft.address_settings");
  await sql("delete from weft.address_calls");
  await sql("delete from weft.address_months");
  expect(await switchAddresses(scope(who.paolo), reference)).toBe(true);
  sent.length = 0;
  status = 200;
});

it("asks only after the owner accepts, for the key and the text that they accepted", async () => {
  expect(await suggest(), "asks when on").toEqual({
    value: [{ id: "place-1", text: LINE }],
    stop: false,
  });
  expect(sent[0]?.key).toBe(KEY);
  sent.length = 0;

  await sql("update weft.address_settings set notice='google-address-v0'");
  expect(await suggest(), "another notice").toEqual({ value: null, stop: true });
  expect(await view(who.giulia), "the form asks nothing").toEqual({ on: false, owner: null });

  await switchAddresses(scope(who.paolo), (await view())?.owner?.reference as string);
  await saveKey("another-invented-key");
  expect(await suggest(), "another key").toEqual({ value: null, stop: true });
  expect(await view(who.giulia)).toEqual({ on: false, owner: null });

  expect(await switchAddresses(scope(who.paolo), randomUUID()), "only the key in use").toBe(false);
  const reference = (await view())?.owner?.reference as string;
  expect(await switchAddresses(scope(who.paolo), reference)).toBe(true);
  expect((await suggest()).value).toHaveLength(1);
  sent.length = 0;

  expect(await switchAddresses(scope(who.paolo), null)).toBe(true);
  expect(await switchAddresses(scope(who.paolo), null), "off only once").toBe(false);
  expect(await suggest(), "switched off").toEqual({ value: null, stop: true });
  expect(await sql("select from weft.address_calls"), "no request stays").toHaveLength(0);
  expect(await used(), "the month goes on counting").toBe(2);

  await saveKey(null);
  expect((await view())?.owner).toMatchObject({ reference: null });
  expect(await suggest(), "no key").toEqual({ value: null, stop: true });
  expect(sent).toEqual([]);
});

it("lets only the owner switch it, and only the owner read how it goes", async () => {
  const reference = (await view())?.owner?.reference as string;
  const why = await switchAddresses(scope(who.giulia), reference).catch((error) => error.message);
  expect(why, "a seller").toBe("owner required");
  expect(await refused(switchAddresses(scope(who.giulia), null))).toBe("42501");
  expect(await view(who.giulia), "what a seller reads").toEqual({ on: true, owner: null });
  expect(await view()).toMatchObject({
    on: true,
    owner: { reference, by: "Paolo", used: 0, limit: 9000, problem: null },
  });
  const facts = await sql<{ fact: string; person: string }>(
    `select to_jsonb(f)::text||coalesce(to_jsonb(c)::text,'') fact,f.actor_name person
     from weft.audit_facts f left join weft.audit_content c on c.fact_id=f.id
     where f.action_id='core.plugin.connector_changed' and f.occurred_at>=now()-interval '1 hour'`,
  );
  expect(facts.length, "each switch is in the audit log").toBeGreaterThan(1);
  for (const { fact, person } of facts) {
    expect(person).toBe(who.paolo.id);
    expect(fact).not.toContain(KEY);
  }
});

it("answers only a person who may write that address", async () => {
  expect(await refused(suggest(who.giulia, draft(bruno))), "a contact of another shop").toBe(
    "42501",
  );
  expect(await refused(suggest(who.carla)), "a reader").toBe("42501");
  expect(await refused(suggest(who.giulia, draft(randomUUID()))), "no such contact").toBe("42501");
  expect(await refused(suggest(who.carla, draft(null))), "a new contact, for a reader").toBe(
    "42501",
  );
  // A role that adds contacts without their address.
  const create = (fields: string) =>
    sql(
      `update weft.role_grants set fields=${fields} where resource='contact' and operation='create'
       and role_id=(select role_id from weft.user_roles where user_id=$1)`,
      [who.giulia.id],
    );
  await create("array_remove(fields,'address')");
  expect(await refused(suggest(who.giulia, draft(null))), "without the address").toBe("42501");
  await create("fields||'{address}'");
  expect((await suggest(who.giulia, draft(null))).value, "a new contact").toHaveLength(1);
  expect((await suggest(who.paolo, draft(bruno))).value).toHaveLength(1);
  expect(sent, "nothing else left").toHaveLength(2);
});

it("does nothing while the plugin is off", async () => {
  await changePlugin(business, COMPANY, who.paolo, "disable", ADDRESS_ID);
  try {
    expect(await view(), "no section").toBeNull();
    expect(await suggest(), "disabled").toEqual({ value: null, stop: true });
    expect(sent).toEqual([]);
  } finally {
    await changePlugin(business, COMPANY, who.paolo, "enable", ADDRESS_ID);
  }
});

it("needs the key of the vault only for a request that may leave", async () => {
  const saved = process.env.WEFT_VAULT_KEY;
  vi.stubEnv("WEFT_VAULT_KEY", "");
  try {
    expect(await refused(suggest(who.carla)), "no right").toBe("42501");
    expect(await used(), "nothing counted").toBe(0);
    await switchAddresses(scope(who.paolo), null);
    expect(await suggest(), "no yes").toEqual({ value: null, stop: true });
    await changePlugin(business, COMPANY, who.paolo, "disable", ADDRESS_ID);
    expect(await suggest(), "the plugin is off").toEqual({ value: null, stop: true });
    await changePlugin(business, COMPANY, who.paolo, "enable", ADDRESS_ID);
    await switchAddresses(scope(who.paolo), (await view())?.owner?.reference ?? null);
    await expect(suggest(), "on").rejects.toThrow("WEFT_VAULT_KEY");
    expect(sent).toEqual([]);
  } finally {
    vi.stubEnv("WEFT_VAULT_KEY", saved);
  }
});

it("sends the text and nothing about the contact, and keeps none of it", async () => {
  const address = draft();
  await suggest(who.giulia, address, "  via   delle prove ");
  expect(await choose(address)).toEqual({ value: WHOLE, stop: false });
  expect(JSON.parse(sent[0]?.body ?? "")).toMatchObject({
    input: "via delle prove",
    sessionToken: address.session,
    languageCode: "it",
  });
  expect(sent[1]?.url).toContain(`/v1/places/place-1?`);
  const outside = JSON.stringify(sent);
  for (const secret of [anna, COMPANY, who.giulia.id, "Anna", "Bottega", "example.test"])
    expect(outside).not.toContain(secret);

  const rows = await sql<{ row: string }>(
    `select to_jsonb(s)::text row from weft.address_settings s
     union all select to_jsonb(c)::text from weft.address_calls c
     union all select to_jsonb(m)::text from weft.address_months m`,
  );
  expect(rows).toHaveLength(4);
  for (const { row } of rows) expect(row).not.toMatch(/prove|place-1|invented/i);

  // Nothing leaves for an empty text, or for one longer than an address may be.
  expect((await suggest(who.giulia, draft(), "   ")).value).toBeNull();
  expect((await suggest(who.giulia, draft(), "x".repeat(501))).value).toBeNull();
  expect((await completeAddress(scope(who.giulia), address, "../x")).value).toBeNull();
  expect(sent).toHaveLength(2);
});

it("counts each request, and stops for the address, the minute, the day and the month", async () => {
  const address = draft();
  expect(await choose(address), "a choice needs a search").toEqual({ value: null, stop: false });
  await suggest(who.giulia, address);
  await earlier(10, "2 minutes", who.giulia, address.session);
  expect((await suggest(who.giulia, address)).value).toHaveLength(1);
  expect(await suggest(who.giulia, address), "twelve for one address").toEqual({
    value: null,
    stop: false,
  });
  expect((await choose(address)).value).toBe(WHOLE);
  expect((await choose(address)).value, "one choice").toBeNull();
  const chosen = draft();
  await suggest(who.giulia, chosen);
  await choose(chosen);
  expect((await suggest(who.giulia, chosen)).value, "the choice ends it").toBeNull();
  expect(await used(), "searches and choices together").toBe(5);
  await sql("delete from weft.address_calls");

  await earlier(30, "10 seconds");
  expect(await suggest(), "thirty a minute").toEqual({ value: null, stop: false });
  expect((await suggest(who.paolo)).value, "another person goes on").toHaveLength(1);
  await sql("delete from weft.address_calls");

  await earlier(299, "2 hours");
  expect((await suggest()).value).toHaveLength(1);
  expect(await suggest(), "three hundred a day").toEqual({ value: null, stop: true });
  await sql("update weft.address_calls set called_at=called_at-interval '1 day'");
  expect((await suggest()).value, "the next day").toHaveLength(1);
  expect(await sql("select from weft.address_calls"), "a day of requests").toHaveLength(1);

  await month(8999);
  expect((await suggest()).value).toHaveLength(1);
  sent.length = 0;
  expect(await suggest(who.paolo), "nine thousand a month").toEqual({ value: null, stop: true });
  expect(sent).toEqual([]);
  await sql("update weft.address_months set month=month-interval '1 month'");
  expect((await suggest()).value, "the next month").toHaveLength(1);
  expect(await used()).toBe(1);
  expect(await sql("select from weft.address_months"), "one month stays").toHaveLength(1);
});

it("lets no two requests at once pass the last one of the month", async () => {
  await month(8995);
  const answers = await Promise.all(
    Array.from({ length: 12 }, (_, n) => suggest(n % 2 ? who.giulia : who.paolo)),
  );
  expect(
    answers.filter((one) => one.value !== null),
    "five were left",
  ).toHaveLength(5);
  expect(await used()).toBe(9000);
});

it("tells the owner of a refused key and a finished quota, and forgets it when it works", async () => {
  status = 403;
  expect(await suggest(), "refused").toEqual({ value: null, stop: true });
  expect((await view())?.owner, "the owner reads it").toMatchObject({ problem: "refused" });
  status = 429;
  expect(await suggest()).toEqual({ value: null, stop: true });
  expect((await view())?.owner).toMatchObject({ problem: "quota" });
  status = 503;
  expect(await suggest(), "away").toEqual({ value: null, stop: false });
  expect((await view())?.owner).toMatchObject({ problem: "quota" });
  status = 200;
  expect((await suggest()).value).toHaveLength(1);
  expect((await view())?.owner, "it works again").toMatchObject({
    problem: null,
    problemAt: null,
  });
});
