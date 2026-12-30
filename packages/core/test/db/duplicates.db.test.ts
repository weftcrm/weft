// SPDX-License-Identifier: AGPL-3.0-only

// Company-wide duplicates against a real database (slice S16): the keys of a
// name, an email address and a phone number, the same in core and in the
// database; the duplicate check, which tells a person of a contact they cannot
// see only that it exists, its site and its assignee, never its id or a field,
// for whole values only and within a budget; the possible duplicates on the
// page of a contact; and the merge of two contacts, with a grant that covers
// both, audited, and undone exactly by its inverse.
//
// Every read and every change for a person runs as weft_business and proves
// that person's session first. Sessions are opened by the admin
// (openFullSession), since signing in is not under test here. Only fictional
// people and businesses of "Bottega Esempio" appear, and email addresses use
// example.test.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadShippedMigrations, migrate } from "../../src/admin.ts";
import {
  ActionDeniedError,
  ActionFailedError,
  addContactNote,
  BUSINESS_ROLE,
  CONTACT_MERGED_REF,
  CONTACT_UNMERGED_REF,
  ContactInputError,
  changeContactDetails,
  checkContactDuplicates,
  createContact,
  createOwner,
  createPerson,
  createSite,
  DUPLICATE_CHECK_BUDGET,
  deactivatePerson,
  duplicateNameKey,
  duplicatePhoneKey,
  issueInstallCode,
  JOBS_ROLE,
  MIGRATOR_ROLE,
  mergeContacts,
  normalizeContactEmail,
  performAction,
  personRights,
  RUNTIME_ROLE,
  readContact,
  readContactDuplicates,
  readContactMerges,
  readContactStatus,
  readContactStatuses,
  readContactSurvivor,
  readContacts,
  readRoles,
  runOnce,
  setContactStatus,
  setPersonRoles,
  setPersonSites,
  unmergeContacts,
  withCompany,
} from "../../src/index.ts";
import type { WebActor } from "../../src/testing.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";

let database: TestDatabase;
let runtime: pg.Pool;
let business: pg.Pool;
let jobs: pg.Pool;
let migrator: pg.Pool;
let admin: pg.Client;

const COMPANY = randomUUID();
const sites: Record<"milano" | "torino", string> = { milano: "", torino: "" };
const roles: Record<string, string> = {};
/** The people of the fixture, each with a full session of their own. */
const people: Record<"marco" | "giulia" | "luca" | "sara" | "bruno" | "carla", WebActor> =
  {} as never;
/** Giulia's Anna at Milano, Luca's Anna at Torino, and Giulia's Studio Rossi. */
const contacts: Record<"anna" | "lucaAnna" | "rossi", string> = {
  anna: "",
  lucaAnna: "",
  rossi: "",
};
const ANNA_EMAIL = "anna@example.test";
const ANNA_PHONE = "+39 02 0000 0000";
const LUCA_PHONE = "+39 011 000 0000";

function errorCode(error: unknown): string | undefined {
  return (error as { code?: string }).code;
}

/** What a failure of an admitted call carries from the database. */
function causeCode(error: unknown): string | undefined {
  return errorCode((error as { cause?: unknown }).cause);
}

async function signedIn(id: string): Promise<WebActor> {
  return {
    kind: "user",
    id,
    credential: { kind: "web" as const, session: await openFullSession(database, id) },
  };
}

const fixtureHash = async () => "hash-of-a-fixture-password";

async function newPerson(
  name: string,
  email: string,
  readyRoles: string[],
  siteIds: string[],
): Promise<WebActor> {
  const id = await createPerson(business, COMPANY, people.marco, { name, email }, fixtureHash);
  if (readyRoles.length > 0) {
    await setPersonRoles(
      business,
      COMPANY,
      people.marco,
      id,
      readyRoles.map((key) => roles[key] as string),
    );
  }
  if (siteIds.length > 0) await setPersonSites(business, COMPANY, people.marco, id, siteIds);
  return signedIn(id);
}

/** A person at Milano whose one role holds `bundles`. */
async function personWithRole(
  name: string,
  bundles: { resource: string; operation: string; fields: string[]; scope: string }[],
): Promise<WebActor> {
  const role = await withCompany(migrator, COMPANY, async (client) => {
    const made = await client.query<{ id: string }>(
      "insert into weft.roles (company_id, name) values ($1, $2) returning id",
      [COMPANY, `Ruolo di ${name}`],
    );
    const id = made.rows[0]?.id as string;
    for (const bundle of bundles) {
      await client.query(
        `insert into weft.role_grants (company_id, role_id, resource, operation, fields, scope)
         values ($1, $2, $3, $4, $5, $6)`,
        [COMPANY, id, bundle.resource, bundle.operation, bundle.fields, bundle.scope],
      );
    }
    return id;
  });
  const id = await createPerson(
    business,
    COMPANY,
    people.marco,
    { name, email: `${name.toLowerCase()}@example.test` },
    fixtureHash,
  );
  await setPersonRoles(business, COMPANY, people.marco, id, [role]);
  await setPersonSites(business, COMPANY, people.marco, id, [sites.milano]);
  return signedIn(id);
}

const ALL_FIELDS = ["activities", "address", "email", "name", "notes", "phone", "source", "status"];

/** Runs `sql` as the migrator, in a transaction of the fixture company. */
async function asMigrator<Row extends pg.QueryResultRow>(sql: string, values: unknown[] = []) {
  return withCompany(migrator, COMPANY, (client) => client.query<Row>(sql, values));
}

/** The rows of weft.contact_duplicate_check() as `who` gets them, unchanged. */
async function rawCheck(
  who: WebActor,
  name: string | null,
  email: string | null,
  phone: string | null,
): Promise<Record<string, unknown>[]> {
  return withCompany(business, COMPANY, async (client) => {
    await client.query("select weft.prove_session($1)", [who.credential.session]);
    const found = await client.query("select * from weft.contact_duplicate_check($1, $2, $3)", [
      name,
      email,
      phone,
    ]);
    return found.rows;
  });
}

/** Gives `who` a whole budget of checks again. */
async function freshBudget(who: WebActor): Promise<void> {
  await admin.query("delete from weft.duplicate_checks where person = $1", [who.id]);
}

interface Fact {
  outcome: string;
  actor_name: string;
  body: unknown;
}

async function factsOf(action: string, target: string): Promise<Fact[]> {
  const result = await admin.query<Fact>(
    `select f.outcome, f.actor_name, c.body
       from weft.audit_facts f left join weft.audit_content c on c.fact_id = f.id
      where f.action_id || '@' || f.action_version = $1 and f.target_id = $2
      order by f.occurred_at`,
    [action, target],
  );
  return result.rows;
}

async function factCount(who: WebActor): Promise<number> {
  const result = await admin.query<{ n: number }>(
    "select count(*)::integer as n from weft.audit_facts where actor_name = $1",
    [who.id],
  );
  return result.rows[0]?.n ?? -1;
}

/** What contact `contact` holds, by id, read by the admin. */
async function holdings(contact: string) {
  const ids = async (sql: string) =>
    (await admin.query<{ id: string }>(sql, [contact])).rows.map((row) => row.id).sort();
  return {
    channels: await ids("select id from weft.contact_channels where contact_id = $1"),
    notes: await ids("select id from weft.notes where contact_id = $1"),
    history: await ids("select id from weft.contact_status_changes where contact_id = $1"),
    shares: await ids(
      "select user_id as id from weft.record_shares where resource = 'contact' and record_id = $1",
    ),
  };
}

/** The keys of contact `contact`, read by the admin. */
async function keysOf(contact: string): Promise<string[]> {
  const result = await admin.query<{ key: string }>(
    "select kind || ':' || key as key from weft.duplicate_keys where contact_id = $1 order by 1",
    [contact],
  );
  return result.rows.map((row) => row.key);
}

async function mergedInto(contact: string): Promise<string | null> {
  const result = await admin.query<{ merged_into: string | null }>(
    "select merged_into from weft.contacts where id = $1",
    [contact],
  );
  return result.rows[0]?.merged_into ?? null;
}

/** A small generator of the same random values on every run. */
function randomFrom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

beforeAll(async () => {
  database = await createTestDatabase();
  runtime = database.pool(RUNTIME_ROLE, 2);
  business = database.pool(BUSINESS_ROLE, 4);
  jobs = database.pool(JOBS_ROLE, 1);
  migrator = database.pool(MIGRATOR_ROLE, 2);
  admin = await database.connect("admin");

  await withCompany(runtime, COMPANY, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [COMPANY]),
  );
  const code = await issueInstallCode(runtime, COMPANY);
  people.marco = await signedIn(
    await createOwner(
      runtime,
      COMPANY,
      { code, name: "Marco", email: "marco@example.test" },
      fixtureHash,
    ),
  );
  sites.milano = await createSite(business, COMPANY, people.marco, "Milano");
  sites.torino = await createSite(business, COMPANY, people.marco, "Torino");
  for (const role of await readRoles(business, COMPANY, people.marco)) {
    if (role.readyKey !== null) roles[role.readyKey] = role.id;
  }
  people.giulia = await newPerson("Giulia", "giulia@example.test", ["sales"], [sites.milano]);
  people.luca = await newPerson("Luca", "luca@example.test", ["sales"], [sites.torino]);
  people.sara = await newPerson("Sara", "sara@example.test", ["site_manager"], [sites.milano]);
  people.bruno = await newPerson("Bruno", "bruno@example.test", ["warehouse"], [sites.milano]);
  people.carla = await newPerson("Carla", "carla@example.test", ["read_only"], [sites.milano]);
  contacts.anna = await createContact(business, COMPANY, people.giulia, {
    kind: "person",
    name: "Anna",
    email: ANNA_EMAIL,
    phone: ANNA_PHONE,
    siteId: sites.milano,
  });
});

afterAll(async () => {
  await database?.drop();
});

describe("duplicate demo", () => {
  it("Luca, about to add Anna at Torino, learns only that she is at Milano with Giulia: never her id or a field", async () => {
    const elsewhere = { siteName: "Milano", assigneeName: "Giulia" };
    for (const probe of [
      { name: "Anna" },
      { email: "ANNA@example.test" },
      { phone: "0039 02 0000 0000" },
      { name: "anna", email: ANNA_EMAIL, phone: ANNA_PHONE },
    ]) {
      expect(await checkContactDuplicates(business, COMPANY, people.luca, probe)).toEqual({
        state: "checked",
        seen: [],
        elsewhere,
      });
    }
    // The database itself answers no id and no name, only the two labels.
    expect(await rawCheck(people.luca, "Anna", ANNA_EMAIL, ANNA_PHONE)).toEqual([
      {
        seen: false,
        contact_id: null,
        name: null,
        site_label: "Milano",
        assignee_display_name: "Giulia",
        limited: false,
      },
    ]);
    // Giulia sees Anna, so her own check names her, with her id.
    expect(
      await checkContactDuplicates(business, COMPANY, people.giulia, { email: ANNA_EMAIL }),
    ).toEqual({
      state: "checked",
      seen: [{ id: contacts.anna, name: "Anna", siteName: "Milano", assigneeName: "Giulia" }],
      elsewhere: null,
    });
  });

  it("compares whole values only: a fragment, a wildcard or a pattern finds nothing", async () => {
    await freshBudget(people.luca);
    for (const probe of [
      { name: "Ann" },
      { name: "Ann%" },
      { name: "%nna" },
      { name: "_nna" },
      { name: "A_na" },
      { name: "An*" },
      { name: "Anna Bianchi" },
      { email: "%@example.test" },
      { email: "nna@example.test" },
      { email: "anna@example.tes" },
      { email: "anna@%.test" },
      { phone: "02 0000 0000" },
      { phone: "0000 0000" },
      { phone: "+39 02 0000 000" },
    ]) {
      expect(
        await checkContactDuplicates(business, COMPANY, people.luca, probe),
        JSON.stringify(probe),
      ).toEqual({
        state: "checked",
        seen: [],
        elsewhere: null,
      });
    }
    for (const [name, email, phone] of [
      ["%", "%@%", "%"],
      ["a%", "anna@example.%", "39%"],
      [".*", ".*@.*", "[0-9]+"],
    ] as const) {
      expect(await rawCheck(people.luca, name, email, phone)).toEqual([]);
    }
  });

  it("never stops the creation: Luca adds his Anna anyway, and each page says only what its reader may learn", async () => {
    contacts.lucaAnna = await createContact(business, COMPANY, people.luca, {
      kind: "person",
      name: "Anna",
      email: ANNA_EMAIL,
      phone: LUCA_PHONE,
      siteId: sites.torino,
    });
    expect(await readContactDuplicates(business, COMPANY, people.luca, contacts.lucaAnna)).toEqual({
      seen: [],
      elsewhere: { siteName: "Milano", assigneeName: "Giulia" },
      limited: false,
    });
    expect(await readContactDuplicates(business, COMPANY, people.giulia, contacts.anna)).toEqual({
      seen: [],
      elsewhere: { siteName: "Torino", assigneeName: "Luca" },
      limited: false,
    });
    expect(await readContactDuplicates(business, COMPANY, people.marco, contacts.anna)).toEqual({
      seen: [
        {
          id: contacts.lucaAnna,
          name: "Anna",
          siteName: "Torino",
          assigneeName: "Luca",
          canMerge: true,
        },
      ],
      elsewhere: null,
      limited: false,
    });
    // A contact out of reach has no duplicates to read.
    expect(
      await readContactDuplicates(business, COMPANY, people.giulia, contacts.lucaAnna),
    ).toEqual({ seen: [], elsewhere: null, limited: false });
  });
});

describe("the keys", () => {
  it("are the same in core and in the database, on chosen values and on random text", async () => {
    const names = [
      "Anna Bianchi",
      "Bianchi, Anna",
      "  anna\tBIANCHI ",
      "Caff\u00e8 Esempio",
      "CAFFE' ESEMPIO",
      "\u01c5emal",
      "\uff21\uff2e\uff2e\uff21",
      "\u0130stanbul",
      "\u0131\u017f",
      "\u00dcnal-\u00d6z",
      "\u039f\u0394\u03a5\u03a3\u03a3\u0395\u03a5\u03a3",
      "Stra\u00dfe",
      "O\u2019Brien",
      "\ufb01ore \u216b",
      "Anna\u00a0Bianchi\u3000Srl",
      "\ufeffAnna",
      "Anna\u1680Bianchi",
      "Anna\tBianchi",
      "e\u0301cole",
      "\u4e2d\u6587 \u540d\u5b57",
      "\u0416\u0401\u043b\u0442\u044b\u0439",
      "Anna \u{1f600} Bianchi",
      "...",
      "",
      "123 456",
      "x\u00d7y\u00f7z",
    ];
    const pool = [
      ..."abcXYZ019 .,;-_'/()&@%*+\u00e0\u00e8\u00e9\u00ec\u00f2\u00f9\u00c0\u00c8\u00df\u0130\u0131\u017f",
      ..."\u01c5\u01c8\u03a3\u03c3\u03c2\uff21\uff41\ufb01\u00a0\u2019\u2013\u3000\u3001\ufeff\u1680\u0301",
      ..."\u0308\u4e2d\u216b\u0416\u0451\u00d7\u00f7\u00bf\u00a1\u02bc\u1e9e\u2160",
    ];
    const next = randomFrom(16);
    for (let i = 0; i < 400; i++) {
      let text = "";
      const length = 1 + Math.floor(next() * 14);
      for (let j = 0; j < length; j++) text += pool[Math.floor(next() * pool.length)];
      names.push(text);
    }
    const nameKeys = await admin.query<{ key: string | null }>(
      `select weft.duplicate_name_key(v.value) as key
         from unnest($1::text[]) with ordinality as v (value, n) order by v.n`,
      [names],
    );
    names.forEach((name, at) => {
      expect(nameKeys.rows[at]?.key, JSON.stringify(name)).toBe(duplicateNameKey(name));
    });

    const phones = [
      ANNA_PHONE,
      "0039 02 0000 0000",
      "(02) 1234",
      "00 12345",
      "+1 555 0100",
      "\u0661\u0662\u0663\u0664\u0665\u0666\u0667",
      "\uff10\uff12 1234 5678",
    ];
    const digits = [..."0123456789 +-()./0"];
    for (let i = 0; i < 200; i++) {
      let text = "";
      const length = 1 + Math.floor(next() * 16);
      for (let j = 0; j < length; j++) text += digits[Math.floor(next() * digits.length)];
      phones.push(text);
    }
    const phoneKeys = await admin.query<{ key: string | null }>(
      `select weft.duplicate_phone_key(v.value) as key
         from unnest($1::text[]) with ordinality as v (value, n) order by v.n`,
      [phones],
    );
    phones.forEach((phone, at) => {
      expect(phoneKeys.rows[at]?.key, JSON.stringify(phone)).toBe(duplicatePhoneKey(phone));
    });

    // An email address is compared in the form core writes and the channels
    // keep; the database takes that form whole, and nothing else.
    const emails = [
      ANNA_EMAIL,
      "Info@Caff\u00e8.example",
      " anna@example.test ",
      "a.b+c@example.test",
    ];
    for (const written of emails) {
      const normal = normalizeContactEmail(written);
      const found = await admin.query<{ key: string | null }>(
        "select weft.duplicate_email_key($1) as key",
        [normal],
      );
      expect(found.rows[0]?.key, written).toBe(normal);
    }
    for (const notOne of ["Anna@example.test", "anna@", "anna@example..test", "%"]) {
      const found = await admin.query<{ key: string | null }>(
        "select weft.duplicate_email_key($1) as key",
        [notOne],
      );
      expect(found.rows[0]?.key, notOne).toBeNull();
    }
  });

  it("follow the contacts: a channel added or removed, or a new name, changes them", async () => {
    expect(await keysOf(contacts.anna)).toEqual([
      `email:${ANNA_EMAIL}`,
      "name:anna",
      "phone:390200000000",
    ]);
    const added = await asMigrator<{ id: string }>(
      `insert into weft.contact_channels (company_id, contact_id, kind, value)
       values ($1, $2, 'phone', '+39 02 1111 2222') returning id`,
      [COMPANY, contacts.anna],
    );
    expect(await keysOf(contacts.anna)).toContain("phone:390211112222");
    await asMigrator("delete from weft.contact_channels where id = $1", [added.rows[0]?.id]);
    expect(await keysOf(contacts.anna)).not.toContain("phone:390211112222");
    await asMigrator("update weft.contacts set name = 'Anna Maria' where id = $1", [contacts.anna]);
    expect(await keysOf(contacts.anna)).toContain("name:anna maria");
    await asMigrator("update weft.contacts set name = 'Anna' where id = $1", [contacts.anna]);
    expect(await keysOf(contacts.anna)).toContain("name:anna");
  });

  it("are made for the contacts that exist when migration 0017 runs, with the narrow grant on their ready roles", async () => {
    const older = await createTestDatabase({ migrate: false });
    try {
      const shipped = await loadShippedMigrations();
      const at = shipped.findIndex((migration) => migration.name === "0017_duplicates");
      expect(at).toBeGreaterThan(0);
      const runner = await older.connect(MIGRATOR_ROLE);
      await migrate(runner, shipped.slice(0, at));
      const company = randomUUID();
      const site = randomUUID();
      const person = randomUUID();
      const contact = randomUUID();
      const owner = await older.connect("admin");
      await owner.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [
        company,
      ]);
      await owner.query("insert into weft.sites (company_id, id, name) values ($1, $2, 'Milano')", [
        company,
        site,
      ]);
      await owner.query(
        "insert into weft_auth.users (id, name, email) values ($1, 'Giulia', 'giulia@example.test')",
        [person],
      );
      await owner.query(
        `insert into weft.contacts (company_id, id, kind, name, site_id, assignee, created_by)
         values ($1, $2, 'person', 'Anna Bianchi', $3, $4, $4)`,
        [company, contact, site, person],
      );
      await owner.query(
        `insert into weft.contact_channels (company_id, contact_id, kind, value)
         values ($1, $2, 'email', 'anna@example.test')`,
        [company, contact],
      );
      await migrate(runner, shipped);
      const keys = await owner.query<{ key: string }>(
        "select kind || ':' || key as key from weft.duplicate_keys where contact_id = $1 order by 1",
        [contact],
      );
      expect(keys.rows.map((row) => row.key)).toEqual([
        "email:anna@example.test",
        "name:anna bianchi",
      ]);
      const grants = await owner.query<{ key: string; fields: string[]; scope: string }>(
        `select r.ready_key as key, g.fields, g.scope
           from weft.role_grants g join weft.roles r on r.id = g.role_id
          where g.company_id = $1 and g.resource = 'contact_duplicate' and g.operation = 'read'
          order by r.ready_key`,
        [company],
      );
      expect(grants.rows).toEqual([
        { key: "owner", fields: ["exists", "site", "assignee"], scope: "all" },
        { key: "sales", fields: ["exists", "site", "assignee"], scope: "all" },
        { key: "site_manager", fields: ["exists", "site", "assignee"], scope: "all" },
      ]);
      await runner.end();
      await owner.end();
    } finally {
      await older.drop();
    }
  }, 180_000);
});

describe("the narrow grant", () => {
  it("tells nothing of a contact out of reading without a bundle of contact_duplicate, and only what its bundle names", async () => {
    // Bruno (warehouse) reads the name of the contacts at Milano, no email,
    // and holds no bundle of contact_duplicate.
    expect(
      await checkContactDuplicates(business, COMPANY, people.bruno, { email: ANNA_EMAIL }),
    ).toEqual({ state: "checked", seen: [], elsewhere: null });
    expect(await checkContactDuplicates(business, COMPANY, people.bruno, { name: "Anna" })).toEqual(
      {
        state: "checked",
        seen: [{ id: contacts.anna, name: "Anna", siteName: "Milano", assigneeName: "Giulia" }],
        elsewhere: null,
      },
    );
    // Elena may learn only that a contact exists: no site, no assignee.
    const elena = await personWithRole("Elena", [
      { resource: "contact_duplicate", operation: "read", fields: ["exists"], scope: "all" },
    ]);
    expect(await checkContactDuplicates(business, COMPANY, elena, { email: ANNA_EMAIL })).toEqual({
      state: "checked",
      seen: [],
      elsewhere: { siteName: null, assigneeName: null },
    });
    // A bundle scoped to a site lets no one learn of the whole company.
    const ivo = await personWithRole("Ivo", [
      {
        resource: "contact_duplicate",
        operation: "read",
        fields: ["exists", "site", "assignee"],
        scope: "site",
      },
    ]);
    expect(await checkContactDuplicates(business, COMPANY, ivo, { email: ANNA_EMAIL })).toEqual({
      state: "checked",
      seen: [],
      elsewhere: null,
    });
  });

  it("counts a contact matched only on a field hidden from the reader as one they do not see", async () => {
    // Ugo reads only the name of every contact, and may learn that a contact
    // exists: a match on Anna's email says only that, never that it is hers.
    const ugo = await personWithRole("Ugo", [
      { resource: "contact", operation: "read", fields: ["name"], scope: "all" },
      { resource: "contact_duplicate", operation: "read", fields: ["exists"], scope: "all" },
    ]);
    expect(await checkContactDuplicates(business, COMPANY, ugo, { email: ANNA_EMAIL })).toEqual({
      state: "checked",
      seen: [],
      elsewhere: { siteName: null, assigneeName: null },
    });
    expect(await checkContactDuplicates(business, COMPANY, ugo, { name: "Anna" })).toMatchObject({
      state: "checked",
      seen: [{ id: contacts.anna }, { id: contacts.lucaAnna }],
      elsewhere: null,
    });
  });

  it("on the page of a contact compares only the fields its reader reads there", async () => {
    contacts.rossi = await createContact(business, COMPANY, people.giulia, {
      kind: "company",
      name: "Studio Rossi",
      email: ANNA_EMAIL,
      siteId: sites.milano,
    });
    // Bruno reads Anna's name only: Studio Rossi, which shares her email and
    // which he sees, is not hers to him.
    expect(await readContactDuplicates(business, COMPANY, people.bruno, contacts.anna)).toEqual({
      seen: [],
      elsewhere: null,
      limited: false,
    });
    // Sara, site manager at Milano, reads and updates both Milano contacts,
    // and learns of Luca's Anna only that it is at Torino with Luca.
    expect(await readContactDuplicates(business, COMPANY, people.sara, contacts.anna)).toEqual({
      seen: [
        {
          id: contacts.rossi,
          name: "Studio Rossi",
          siteName: "Milano",
          assigneeName: "Giulia",
          canMerge: true,
        },
      ],
      elsewhere: { siteName: "Torino", assigneeName: "Luca" },
      limited: false,
    });
  });
});

describe("the budget of duplicate checks", () => {
  it("refuses a check past the budget as limited, keeps when and never what, and opens as the oldest leaves the window", async () => {
    const dora = await newPerson("Dora", "dora@example.test", ["sales"], [sites.milano]);
    for (let i = 0; i < DUPLICATE_CHECK_BUDGET.checks; i++) {
      const answer = await checkContactDuplicates(business, COMPANY, dora, { name: `Prova ${i}` });
      expect(answer.state).toBe("checked");
    }
    expect(await checkContactDuplicates(business, COMPANY, dora, { name: "Anna" })).toEqual({
      state: "limited",
    });
    // A probe with nothing to compare still answers, and costs nothing.
    expect(await checkContactDuplicates(business, COMPANY, dora, { name: "..." })).toEqual({
      state: "checked",
      seen: [],
      elsewhere: null,
    });
    const kept = await admin.query<{ n: number }>(
      "select count(*)::integer as n from weft.duplicate_checks where person = $1",
      [dora.id],
    );
    expect(kept.rows[0]?.n).toBe(DUPLICATE_CHECK_BUDGET.checks);
    const columns = await admin.query<{ column_name: string }>(
      `select column_name from information_schema.columns
        where table_schema = 'weft' and table_name = 'duplicate_checks' order by ordinal_position`,
    );
    expect(columns.rows.map((row) => row.column_name)).toEqual([
      "company_id",
      "id",
      "person",
      "checked_at",
      "contact_id",
      "keys_digest",
      "conversation_revision",
    ]);
    await admin.query(
      `update weft.duplicate_checks set checked_at = now() - make_interval(mins => $2)
        where id = (select id from weft.duplicate_checks where person = $1
                     order by checked_at limit 1)`,
      [dora.id, DUPLICATE_CHECK_BUDGET.minutes + 1],
    );
    expect(
      (await checkContactDuplicates(business, COMPANY, dora, { email: ANNA_EMAIL })).state,
    ).toBe("checked");
    expect((await checkContactDuplicates(business, COMPANY, dora, { name: "Anna" })).state).toBe(
      "limited",
    );
  });

  it("evicts every person's checks once out of the window: on anyone's check, and on the jobs pass with none", async () => {
    const ina = await newPerson("Ina", "ina@example.test", ["sales"], [sites.milano]);
    const otto = await newPerson("Otto", "otto@example.test", ["sales"], [sites.milano]);
    const rowsOf = async (who: WebActor) =>
      (
        await admin.query<{ n: number }>(
          "select count(*)::integer as n from weft.duplicate_checks where person = $1",
          [who.id],
        )
      ).rows[0]?.n ?? -1;
    const age = (who: WebActor) =>
      admin.query(
        "update weft.duplicate_checks set checked_at = now() - make_interval(mins => $2) where person = $1",
        [who.id, DUPLICATE_CHECK_BUDGET.minutes + 1],
      );
    await freshBudget(ina);
    await freshBudget(otto);
    await checkContactDuplicates(business, COMPANY, ina, { name: "Prova Ina" });
    await age(ina);
    // Otto's check clears Ina's rows that left the window; his own stays.
    await checkContactDuplicates(business, COMPANY, otto, { name: "Prova Otto" });
    expect(await rowsOf(ina)).toBe(0);
    expect(await rowsOf(otto)).toBe(1);
    // With no check at all, the jobs pass of the company clears them too.
    await age(otto);
    expect(await rowsOf(otto)).toBe(1);
    await runOnce(jobs, COMPANY);
    expect(await rowsOf(otto)).toBe(0);
  });

  it("keeps the sweep of a check that answers limited, a bounded batch at a time, on an index of the company and the time", async () => {
    const pina = await newPerson("Pina", "pina@example.test", ["sales"], [sites.milano]);
    const ugo = await newPerson("Ugolino", "ugolino@example.test", ["sales"], [sites.milano]);
    await admin.query("delete from weft.duplicate_checks where company_id = $1", [COMPANY]);
    // Pina has spent her budget; Ugolino left 150 checks out of the window.
    await admin.query(
      `insert into weft.duplicate_checks (company_id, person)
       select $1, $2 from generate_series(1, $3)`,
      [COMPANY, pina.id, DUPLICATE_CHECK_BUDGET.checks],
    );
    await admin.query(
      `insert into weft.duplicate_checks (company_id, person, checked_at)
       select $1, $2, now() - make_interval(mins => $3) from generate_series(1, 150)`,
      [COMPANY, ugo.id, DUPLICATE_CHECK_BUDGET.minutes + 1],
    );
    const left = async () =>
      (
        await admin.query<{ n: number }>(
          "select count(*)::integer as n from weft.duplicate_checks where person = $1",
          [ugo.id],
        )
      ).rows[0]?.n ?? -1;
    // Each limited answer commits one batch of the sweep, and no more.
    expect(await checkContactDuplicates(business, COMPANY, pina, { name: "Anna" })).toEqual({
      state: "limited",
    });
    expect(await left()).toBe(50);
    expect(await rawCheck(pina, "Anna", null, null)).toEqual([
      {
        seen: false,
        contact_id: null,
        name: null,
        site_label: null,
        assignee_display_name: null,
        limited: true,
      },
    ]);
    expect(await left()).toBe(0);
    const pinaRows = await admin.query<{ n: number }>(
      "select count(*)::integer as n from weft.duplicate_checks where person = $1",
      [pina.id],
    );
    expect(pinaRows.rows[0]?.n).toBe(DUPLICATE_CHECK_BUDGET.checks);
    // The expiry scan of a company reads an index that starts with it and the time.
    const indexes = await admin.query<{ def: string }>(
      "select indexdef as def from pg_indexes where schemaname = 'weft' and tablename = 'duplicate_checks'",
    );
    expect(indexes.rows.map((row) => row.def).join("\n")).toContain("(company_id, checked_at)");
  });

  it("answers denied, never a raw error, to a session that ended", async () => {
    const enzo = await newPerson("Enzo", "enzo@example.test", ["owner"], [sites.milano]);
    const before = await factCount(enzo);
    await deactivatePerson(business, COMPANY, people.marco, enzo.id);
    expect(await checkContactDuplicates(business, COMPANY, enzo, { name: "Anna" })).toEqual({
      state: "denied",
    });
    for (const attempt of [
      () => mergeContacts(business, COMPANY, enzo, contacts.anna, contacts.rossi),
      () => unmergeContacts(business, COMPANY, enzo, contacts.anna, contacts.rossi),
    ]) {
      const ended = await attempt().catch((caught: unknown) => caught);
      expect(ended).toBeInstanceOf(ActionDeniedError);
      expect((ended as ActionDeniedError).reason).toBe("database");
      expect(errorCode(ended)).toBeUndefined();
    }
    expect(await factCount(enzo)).toBe(before);
    expect(await mergedInto(contacts.rossi)).toBeNull();
  });
});

describe("a merge of two contacts", () => {
  let before: {
    survivor: Awaited<ReturnType<typeof holdings>>;
    absorbed: Awaited<ReturnType<typeof holdings>>;
  };
  let laterNote = "";

  it("Marco merges Luca's Anna into Giulia's: channels, notes and history move, shares stay with Luca's, Luca's reads as missing, and the fact keeps it", async () => {
    const statuses = await readContactStatuses(business, COMPANY, people.marco);
    const inContact = statuses.find((status) => status.readyKey === "in_contact")?.id as string;
    await addContactNote(business, COMPANY, people.luca, contacts.lucaAnna, "Chiamata da Torino");
    await addContactNote(business, COMPANY, people.giulia, contacts.anna, "Prima visita");
    await setContactStatus(business, COMPANY, people.luca, contacts.lucaAnna, inContact);
    await asMigrator(
      `insert into weft.record_shares (company_id, resource, record_id, user_id, shared_by)
       values ($1, 'contact', $2, $3, $4)`,
      [COMPANY, contacts.lucaAnna, people.carla.id, people.luca.id],
    );
    const survivorStatus = (await readContactStatus(business, COMPANY, people.marco, contacts.anna))
      ?.statusId;
    before = {
      survivor: await holdings(contacts.anna),
      absorbed: await holdings(contacts.lucaAnna),
    };

    await mergeContacts(business, COMPANY, people.marco, contacts.anna, contacts.lucaAnna);

    expect(await mergedInto(contacts.lucaAnna)).toBe(contacts.anna);
    const after = await holdings(contacts.anna);
    const left = await holdings(contacts.lucaAnna);
    // The email address both had stays with the absorbed contact; the phone
    // number only Luca's Anna had moves.
    expect(left.channels).toHaveLength(1);
    expect(after.channels).toEqual(
      [
        ...before.survivor.channels,
        ...before.absorbed.channels.filter((id) => !left.channels.includes(id)),
      ].sort(),
    );
    expect(after.notes).toEqual([...before.survivor.notes, ...before.absorbed.notes].sort());
    expect(after.history).toEqual([...before.survivor.history, ...before.absorbed.history].sort());
    // A share gives access to the one contact it names: it stays with Luca's
    // Anna, and the one that stays is shared with no one more.
    expect(after.shares).toEqual(before.survivor.shares);
    expect(left).toEqual({
      channels: left.channels,
      notes: [],
      history: [],
      shares: [people.carla.id],
    });

    const page = await readContact(business, COMPANY, people.marco, contacts.anna);
    expect(page?.channels.map((channel) => channel.value).sort()).toEqual(
      [ANNA_EMAIL, ANNA_PHONE, LUCA_PHONE].sort(),
    );
    expect(page?.notes.map((note) => note.body).sort()).toEqual([
      "Chiamata da Torino",
      "Prima visita",
    ]);
    const status = await readContactStatus(business, COMPANY, people.marco, contacts.anna);
    expect(status?.statusId).toBe(survivorStatus);
    // The changes that came with Luca's Anna say so; Giulia's Anna's own do not.
    expect(status?.history.map((change) => [change.id, change.merged]).sort()).toEqual(
      [
        ...before.survivor.history.map((id) => [id, false]),
        ...before.absorbed.history.map((id) => [id, true]),
      ].sort(),
    );
    expect(before.absorbed.history).toHaveLength(1);
    for (const who of [people.marco, people.luca]) {
      expect(await readContact(business, COMPANY, who, contacts.lucaAnna)).toBeNull();
      expect((await readContacts(business, COMPANY, who)).map((row) => row.id)).not.toContain(
        contacts.lucaAnna,
      );
    }
    expect(await keysOf(contacts.lucaAnna)).toEqual([]);

    expect(await factsOf(CONTACT_MERGED_REF, contacts.anna)).toEqual([
      {
        outcome: "succeeded",
        actor_name: people.marco.id,
        body: { previous: [contacts.lucaAnna] },
      },
    ]);
    expect(await readContactMerges(business, COMPANY, people.marco, contacts.anna)).toEqual([
      {
        absorbedId: contacts.lucaAnna,
        absorbedName: "Anna",
        mergedByName: "Marco",
        mergedAt: expect.any(Date),
        canUndo: true,
      },
    ]);
    // Luca no longer has an Anna: his check names Giulia's only by its labels.
    await freshBudget(people.luca);
    expect(
      await checkContactDuplicates(business, COMPANY, people.luca, { email: ANNA_EMAIL }),
    ).toEqual({
      state: "checked",
      seen: [],
      elsewhere: { siteName: "Milano", assigneeName: "Giulia" },
    });

    laterNote = "Dopo l'unione";
    await addContactNote(business, COMPANY, people.marco, contacts.anna, laterNote);
  });

  it("is undone exactly: what moved goes back, as it was, and what came later stays", async () => {
    await unmergeContacts(business, COMPANY, people.marco, contacts.anna, contacts.lucaAnna);
    expect(await mergedInto(contacts.lucaAnna)).toBeNull();
    expect(await holdings(contacts.lucaAnna)).toEqual(before.absorbed);
    const survivor = await holdings(contacts.anna);
    expect({ ...survivor, notes: [] }).toEqual({ ...before.survivor, notes: [] });
    expect(survivor.notes).toHaveLength(before.survivor.notes.length + 1);
    const page = await readContact(business, COMPANY, people.marco, contacts.anna);
    expect(page?.notes.map((note) => note.body).sort()).toEqual([laterNote, "Prima visita"]);
    expect(
      (await readContact(business, COMPANY, people.luca, contacts.lucaAnna))?.notes,
    ).toHaveLength(1);
    expect(
      (await readContactStatus(business, COMPANY, people.luca, contacts.lucaAnna))?.history.map(
        (change) => change.merged,
      ),
    ).toEqual([false]);
    expect(await keysOf(contacts.lucaAnna)).toEqual([
      `email:${ANNA_EMAIL}`,
      "name:anna",
      "phone:390110000000",
    ]);
    expect(await factsOf(CONTACT_UNMERGED_REF, contacts.anna)).toEqual([
      {
        outcome: "succeeded",
        actor_name: people.marco.id,
        body: { previous: [contacts.lucaAnna] },
      },
    ]);
    expect(await readContactMerges(business, COMPANY, people.marco, contacts.anna)).toEqual([]);
    // Undone once, there is nothing left to undo.
    const again = await unmergeContacts(
      business,
      COMPANY,
      people.marco,
      contacts.anna,
      contacts.lucaAnna,
    ).catch((caught: unknown) => caught);
    expect((again as ContactInputError).problem).toBe("merge");
  });

  it("is refused alike, before the call and inside it, when a contact is out of the person's reading or writing", async () => {
    // Sales reach their own contacts only, the site manager the contacts of
    // Milano, read only and warehouse change none; a contact out of reach and
    // one that does not exist read the same.
    const ugo = await personWithRole("Ugo2", [
      { resource: "contact", operation: "update", fields: ALL_FIELDS, scope: "all" },
      { resource: "contact", operation: "read", fields: ALL_FIELDS, scope: "own" },
    ]);
    const split = await personWithRole("Ilaria", [
      { resource: "contact", operation: "read", fields: ALL_FIELDS, scope: "all" },
      {
        resource: "contact",
        operation: "update",
        fields: ["email", "name", "phone"],
        scope: "all",
      },
      {
        resource: "contact",
        operation: "update",
        fields: ["address", "notes", "source", "status"],
        scope: "all",
      },
    ]);
    const attempts: [WebActor, string, string][] = [
      [people.giulia, contacts.anna, contacts.lucaAnna],
      [people.giulia, contacts.anna, randomUUID()],
      [people.luca, contacts.lucaAnna, contacts.anna],
      [people.sara, contacts.anna, contacts.lucaAnna],
      [people.carla, contacts.anna, contacts.rossi],
      [people.bruno, contacts.anna, contacts.rossi],
      [ugo, contacts.anna, contacts.rossi],
      [split, contacts.anna, contacts.rossi],
    ];
    for (const [who, survivor, absorbed] of attempts) {
      const factsBefore = await factCount(who);
      const refused = await mergeContacts(business, COMPANY, who, survivor, absorbed).catch(
        (caught: unknown) => caught,
      );
      expect(refused).toBeInstanceOf(ContactInputError);
      expect((refused as ContactInputError).problem).toBe("merge");
      expect(await factCount(who)).toBe(factsBefore);
    }
    // Straight through the registry: the admission of the contact that stays,
    // or the database inside the call, refuses it, and nothing moves.
    const forced = await performAction(business, {
      companyId: COMPANY,
      actor: people.giulia,
      via: "web",
      action: CONTACT_MERGED_REF,
      target: { kind: "contact", id: contacts.anna },
      input: { absorbedId: contacts.lucaAnna },
    }).catch((caught: unknown) => caught);
    expect(forced).toBeInstanceOf(ActionFailedError);
    expect(causeCode(forced)).toBe("42501");
    const admitted = await performAction(business, {
      companyId: COMPANY,
      actor: people.giulia,
      via: "web",
      action: CONTACT_MERGED_REF,
      target: { kind: "contact", id: contacts.lucaAnna },
      input: { absorbedId: contacts.anna },
    }).catch((caught: unknown) => caught);
    expect(admitted).toBeInstanceOf(ActionDeniedError);
    for (const contact of [contacts.anna, contacts.lucaAnna, contacts.rossi]) {
      expect(await mergedInto(contact)).toBeNull();
    }
  });

  it("lets the ready roles merge what one bundle of theirs changes: Sara two contacts of Milano, Giulia two of her own", async () => {
    // Studio Rossi and Anna are both at Milano and both assigned to Giulia:
    // Sara's site bundle and Giulia's own bundle each update every field of both.
    for (const who of [people.sara, people.giulia]) {
      const before = await factCount(who);
      await mergeContacts(business, COMPANY, who, contacts.anna, contacts.rossi);
      expect(await mergedInto(contacts.rossi)).toBe(contacts.anna);
      await unmergeContacts(business, COMPANY, who, contacts.anna, contacts.rossi);
      expect(await mergedInto(contacts.rossi)).toBeNull();
      expect(await factCount(who)).toBe(before + 2);
    }
  });

  it("goes latest first, and a merged contact reads as missing to every read and change", async () => {
    const make = (name: string) =>
      createContact(business, COMPANY, people.marco, {
        kind: "company",
        name,
        siteId: sites.milano,
      });
    const stays = await make("Bottega Esempio Srl");
    const first = await make("Bottega Uno");
    const second = await make("Bottega Due");
    await mergeContacts(business, COMPANY, people.marco, stays, first);
    await mergeContacts(business, COMPANY, people.marco, stays, second);
    expect(
      (await readContactMerges(business, COMPANY, people.marco, stays)).map((merge) => [
        merge.absorbedName,
        merge.canUndo,
      ]),
    ).toEqual([
      ["Bottega Due", true],
      [null, false],
    ]);
    const early = await unmergeContacts(business, COMPANY, people.marco, stays, first).catch(
      (caught: unknown) => caught,
    );
    expect((early as ContactInputError).problem).toBe("merge");

    const statuses = await readContactStatuses(business, COMPANY, people.marco);
    const lost = statuses.find((status) => status.readyKey === "lost")?.id as string;
    for (const attempt of [
      () => setContactStatus(business, COMPANY, people.marco, first, lost),
      () => addContactNote(business, COMPANY, people.marco, first, "Nota"),
    ]) {
      const denied = await attempt().catch((caught: unknown) => caught);
      expect(denied).toBeInstanceOf(ActionDeniedError);
    }
    const into = await mergeContacts(business, COMPANY, people.marco, contacts.rossi, first).catch(
      (caught: unknown) => caught,
    );
    expect((into as ContactInputError).problem).toBe("merge");
    expect(await readContactDuplicates(business, COMPANY, people.marco, first)).toEqual({
      seen: [],
      elsewhere: null,
      limited: false,
    });
    expect(await readContactStatus(business, COMPANY, people.marco, first)).toBeNull();

    await unmergeContacts(business, COMPANY, people.marco, stays, second);
    await unmergeContacts(business, COMPANY, people.marco, stays, first);
    expect(await readContactMerges(business, COMPANY, people.marco, stays)).toEqual([]);
    expect((await readContact(business, COMPANY, people.marco, first))?.name).toBe("Bottega Uno");
  });
});

describe("the budget on the page of a contact", () => {
  /** How many checks of `who` the budget holds now. */
  async function spent(who: WebActor): Promise<number> {
    const found = await admin.query<{ n: number }>(
      "select count(*)::integer as n from weft.duplicate_checks where person = $1",
      [who.id],
    );
    return found.rows[0]?.n ?? -1;
  }

  it("spends a unit of the person's budget when the page may name a contact they do not see, once per contact and its values; past it the page reads without that line", async () => {
    const fede = await newPerson("Fede", "fede@example.test", ["sales"], [sites.torino]);
    const hint = { siteName: "Milano", assigneeName: "Giulia" };
    // Fede adds a contact with values of her choice, and opens its page.
    const mine = await createContact(business, COMPANY, fede, {
      kind: "person",
      name: "Anna",
      email: ANNA_EMAIL,
      siteId: sites.torino,
    });
    expect(await readContactDuplicates(business, COMPANY, fede, mine)).toEqual({
      seen: [],
      elsewhere: hint,
      limited: false,
    });
    expect(await spent(fede)).toBe(1);
    // The same page with the same values again: nothing more.
    await readContactDuplicates(business, COMPANY, fede, mine);
    expect(await spent(fede)).toBe(1);
    // New values on the contact: a new unit.
    await asMigrator(
      `insert into weft.contact_channels (company_id, contact_id, kind, value)
       values ($1, $2, 'phone', '+39 011 222 3333')`,
      [COMPANY, mine],
    );
    expect(await readContactDuplicates(business, COMPANY, fede, mine)).toMatchObject({
      elsewhere: hint,
    });
    expect(await spent(fede)).toBe(2);
    // The form's checks spend the same budget.
    for (let i = 2; i < DUPLICATE_CHECK_BUDGET.checks; i++) {
      const answer = await checkContactDuplicates(business, COMPANY, fede, { name: `Prova ${i}` });
      expect(answer.state).toBe("checked");
    }
    // Past it, a new contact with chosen values tells nothing of the others,
    // and still reads.
    const probe = await createContact(business, COMPANY, fede, {
      kind: "person",
      name: "Anna",
      phone: ANNA_PHONE,
      siteId: sites.torino,
    });
    expect(await readContactDuplicates(business, COMPANY, fede, probe)).toEqual({
      seen: [expect.objectContaining({ id: mine, name: "Anna" })],
      elsewhere: null,
      limited: true,
    });
    expect(await spent(fede)).toBe(DUPLICATE_CHECK_BUDGET.checks);
    const read = await readContact(business, COMPANY, fede, probe);
    expect(read?.name).toBe("Anna");
    expect(read?.channels.map((channel) => channel.value)).toEqual([ANNA_PHONE]);
    // A page she read with these values already says what it said.
    expect(await readContactDuplicates(business, COMPANY, fede, mine)).toEqual({
      seen: [expect.objectContaining({ id: probe })],
      elsewhere: hint,
      limited: false,
    });
    // Once the window opens again, the new page names the other Anna.
    await freshBudget(fede);
    expect(await readContactDuplicates(business, COMPANY, fede, probe)).toMatchObject({
      elsewhere: hint,
      limited: false,
    });
  });

  it("keeps the line already paid for when only the writing of a value changes, also past the budget", async () => {
    const nora = await newPerson("Nora", "nora@example.test", ["sales"], [sites.torino]);
    const paid = {
      seen: [],
      elsewhere: { siteName: "Milano", assigneeName: "Giulia" },
      limited: false,
    };
    await createContact(business, COMPANY, people.giulia, {
      kind: "person",
      name: "Ornella Milanese",
      phone: "+39 02 5550 0101",
      siteId: sites.milano,
    });
    const mine = await createContact(business, COMPANY, nora, {
      kind: "person",
      name: "Ornella Torinese",
      phone: "+39 02 5550 0101",
      siteId: sites.torino,
    });
    const page = () => readContactDuplicates(business, COMPANY, nora, mine);
    const save = async (field: "name" | "phone", to: string) => {
      const contact = await readContact(business, COMPANY, nora, mine);
      const channel = contact?.channels.find(({ kind }) => kind === field);
      const from = field === "name" ? contact?.name : channel?.value;
      await changeContactDetails(business, COMPANY, nora, mine, [
        { field, ...(channel && { id: channel.id }), from: from ?? null, to },
      ]);
    };
    expect(await page()).toEqual(paid);
    for (let i = 1; i < DUPLICATE_CHECK_BUDGET.checks; i++)
      await checkContactDuplicates(business, COMPANY, nora, { name: `Prova ${i}` });
    expect(await checkContactDuplicates(business, COMPANY, nora, { name: "Anna" })).toEqual({
      state: "limited",
    });
    // The same number with one more space is the same key, although the save writes the channel again.
    await save("phone", "+39 02 5550 01 01");
    expect((await readContact(business, COMPANY, nora, mine))?.channels[0]?.value).toBe(
      "+39 02 5550 01 01",
    );
    expect(await page()).toEqual(paid);
    // Another name is another question, which waits; the name of before was already answered.
    await save("name", "Ornella Rossa");
    expect(await page()).toEqual({ seen: [], elsewhere: null, limited: true });
    await save("name", "Ornella Torinese");
    expect(await page()).toEqual(paid);
    expect(await spent(nora)).toBe(DUPLICATE_CHECK_BUDGET.checks);
  });

  it("keeps nothing worked out from the values of a person once they are erased, also with a page open or a merge undone, and gives no check back", {
    timeout: 60_000,
  }, async () => {
    const tea = await reader("Tea", ALL_FIELDS);
    const { marco } = people;
    // Only an owner of the site erases the contacts there.
    await setPersonSites(business, COMPANY, marco, marco.id, [sites.milano]);
    let made = 0;
    const person = async () => {
      made++;
      const id = await createContact(business, COMPANY, marco, {
        kind: "person",
        name: `Persona Prova ${made}`,
        phone: `+39 011 555 02${String(made).padStart(2, "0")}`,
        siteId: sites.milano,
      });
      await admin.query("update weft.contacts set assignee = $2 where id = $1", [id, marco.id]);
      return id;
    };
    const page = (id: string) => readContactDuplicates(business, COMPANY, tea, id);
    const erase = (id: string, contacts = 1) =>
      personRights(business, COMPANY, marco, id, "erase", contacts);
    /** The contacts that the checks of Tea still name, each with its digest. */
    const named = async () =>
      (
        await admin.query<{ contact_id: string }>(
          `select contact_id from weft.duplicate_checks
            where person = $1 and (contact_id is not null or keys_digest is not null)
            order by checked_at`,
          [tea.id],
        )
      ).rows.map((row) => row.contact_id);
    const waiting = async (what: string) =>
      ((
        await admin.query(
          `select from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock' and query like $1`,
          [`%${what}%`],
        )
      ).rowCount ?? 0) > 0;
    /**
     * Opens the page of `id` and stops it where it has read the values and not kept them yet, by
     * holding the lock of Tea's budget. Then `change` runs, until it ends or waits for the page.
     */
    const during = async <T>(id: string, change: () => Promise<T>, name: string) => {
      const holder = await database.connect("admin");
      let read: ReturnType<typeof page> | undefined;
      let changed: Promise<T> | undefined;
      try {
        await holder.query("begin");
        await holder.query(
          "select pg_advisory_xact_lock(hashtextextended('weft.duplicate_check:' || $1, 0))",
          [tea.id],
        );
        read = page(id);
        await expect.poll(() => waiting("contact_duplicates_for"), { timeout: 15_000 }).toBe(true);
        let ended = false;
        changed = change().finally(() => {
          ended = true;
        });
        await expect
          .poll(async () => ended || (await waiting(name)), { timeout: 15_000 })
          .toBe(true);
      } finally {
        await holder.end();
        await Promise.allSettled([read, changed]);
      }
      return { read: await read, changed: await changed };
    };

    // A plain erasure: the check stays and counts, the contact and the digest go, only of that person.
    const [first, other] = [await person(), await person()];
    await page(first);
    await page(other);
    expect(await named()).toEqual([first, other]);
    expect(await erase(first)).toEqual({ review: false });
    expect(await named()).toEqual([other]);
    expect(await spent(tea)).toBe(2);

    // No way around the limit: with every check spent, erasing opens none.
    await spendUpTo(tea, 1);
    const last = await person();
    expect((await page(last)).limited).toBe(false);
    expect(await erase(last)).toEqual({ review: false });
    expect(await named()).toEqual([]);
    expect(await spent(tea)).toBe(DUPLICATE_CHECK_BUDGET.checks);
    expect(await checkContactDuplicates(business, COMPANY, tea, { name: "Anna" })).toEqual({
      state: "limited",
    });

    // A page that has read the values and not kept them yet: the erasure waits for it.
    await freshBudget(tea);
    const open = await person();
    const crossed = await during(open, () => erase(open), "person_request");
    expect(crossed.read.limited).toBe(false);
    expect(crossed.changed).toEqual({ review: false });
    expect(await named()).toEqual([]);
    expect(await spent(tea)).toBe(1);

    // The other way round: a page opened while the erasure has not committed yet.
    await freshBudget(tea);
    const late = await person();
    const eraser = await database.connect(BUSINESS_ROLE);
    let waits: ReturnType<typeof page> | undefined;
    try {
      await eraser.query("begin");
      await eraser.query("select set_config('weft.company_id', $1, true)", [COMPANY]);
      await eraser.query("select weft.prove_session($1)", [marco.credential.session]);
      await eraser.query("select weft.person_request($1, 'erase')", [late]);
      waits = page(late);
      await expect.poll(() => waiting("contact_duplicates_for"), { timeout: 15_000 }).toBe(true);
      await eraser.query("commit");
    } finally {
      await eraser.end();
      await Promise.allSettled([waits]);
    }
    expect(await waits).toEqual({ seen: [], elsewhere: null, limited: false });
    expect(await named()).toEqual([]);
    expect(await spent(tea)).toBe(0);

    // Merged contacts go together, whichever page was read before or after the merge.
    const [stays, goes] = [await person(), await person()];
    await page(stays);
    await page(goes);
    await mergeContacts(business, COMPANY, marco, stays, goes);
    await page(stays);
    expect(await named()).toEqual([stays, goes, stays]);
    expect(await erase(stays, 2)).toEqual({ review: false });
    expect(await named()).toEqual([]);
    expect(await spent(tea)).toBe(3);

    // While two contacts are merged, the page of the first compares the values of both. After the
    // undo its check would outlive the erasure of the second, so the undo clears it.
    await freshBudget(tea);
    const [one, two] = [await person(), await person()];
    await mergeContacts(business, COMPANY, marco, one, two);
    await page(one);
    // Another digest, so that the page makes a new check instead of finding this one.
    await admin.query(
      "update weft.duplicate_checks set keys_digest = repeat('0', 64) where person = $1",
      [tea.id],
    );
    await during(one, () => unmergeContacts(business, COMPANY, marco, one, two), "contact_unmerge");
    expect(await named()).toEqual([]);
    expect(await spent(tea)).toBe(2);
    expect(await erase(two)).toEqual({ review: false });
    await page(one);
    expect(await named()).toEqual([one]);
    expect(await spent(tea)).toBe(3);
  });

  it("keeps no digest of what a merge moved once the merged contacts are erased, and undoes nothing then", {
    timeout: 60_000,
  }, async () => {
    const { marco } = people;
    await setPersonSites(business, COMPANY, marco, marco.id, [sites.milano]);
    let made = 0;
    const person = async (values: { phone?: string } = {}) => {
      made++;
      const id = await createContact(business, COMPANY, marco, {
        kind: "person",
        name: `Persona Unita ${made}`,
        siteId: sites.milano,
        ...values,
      });
      await admin.query("update weft.contacts set assignee = $2 where id = $1", [id, marco.id]);
      return id;
    };
    const erase = (id: string, contacts: number) =>
      personRights(business, COMPANY, marco, id, "erase", contacts);
    /** The kinds of the rows moved to or from `id` that still have a digest. */
    const digests = async (id: string) =>
      (
        await admin.query<{ kind: string }>(
          `select v.kind from weft.contact_merge_moves v join weft.contact_merges m on m.id = v.merge_id
            where $1 in (m.survivor_id, m.absorbed_id) and v.digest is not null order by v.kind`,
          [id],
        )
      ).rows.map((row) => row.kind);
    const undoDigests = async (id: string) =>
      (
        await admin.query(
          `select from weft.audit_content b join weft.contact_merges m on m.undo_call = b.fact_id
            where $1 in (m.survivor_id, m.absorbed_id) and b.undo_digest is not null`,
          [id],
        )
      ).rowCount;
    const state = async (ids: string[]) =>
      (
        await admin.query(
          `select c.name, c.merged_into, c.erased_at is not null as erased,
                  (select count(*)::int from weft.contact_channels ch where ch.contact_id = c.id) as channels
             from weft.contacts c where c.id = any($1) order by array_position($1, c.id)`,
          [ids],
        )
      ).rows;

    // Three contacts in a chain: the number moves twice, so two merges keep a digest of it.
    const [top, middle, bottom] = [
      await person(),
      await person(),
      await person({ phone: "+39 011 555 0400" }),
    ];
    // Two others, whose merge stays as it is.
    const [apart, joined] = [await person(), await person({ phone: "+39 011 555 0401" })];
    await addContactNote(business, COMPANY, marco, bottom, "Chiama la mattina");
    await mergeContacts(business, COMPANY, marco, middle, bottom);
    await mergeContacts(business, COMPANY, marco, top, middle);
    await mergeContacts(business, COMPANY, marco, apart, joined);
    expect(await digests(bottom)).toEqual(expect.arrayContaining(["channel", "note"]));
    expect(await digests(top)).toEqual(expect.arrayContaining(["channel", "note"]));
    const others = await digests(joined);
    expect(others).toContain("channel");
    expect(await erase(top, 3)).toEqual({ review: false });
    expect(await digests(top)).toEqual([]);
    expect(await digests(bottom)).toEqual([]);
    expect(await digests(joined)).toEqual(others);

    // The undo is refused as for a contact that does not exist, and nothing comes back.
    const erased = await state([top, middle, bottom]);
    expect(erased).toEqual([
      { name: "—", merged_into: null, erased: true, channels: 0 },
      { name: "—", merged_into: top, erased: true, channels: 0 },
      { name: "—", merged_into: middle, erased: true, channels: 0 },
    ]);
    for (const [survivor, absorbed] of [
      [top, middle],
      [middle, bottom],
    ] as const) {
      const undo = unmergeContacts(business, COMPANY, marco, survivor, absorbed);
      await expect(undo).rejects.toMatchObject({ name: "ContactInputError", problem: "merge" });
    }
    expect(await state([top, middle, bottom])).toEqual(erased);

    // A merge that moved nothing has no digest to miss: it is refused too.
    const [empty, nothing] = [await person(), await person()];
    await mergeContacts(business, COMPANY, marco, empty, nothing);
    await admin.query(
      "delete from weft.contact_merge_moves v using weft.contact_merges m where m.id = v.merge_id and m.survivor_id = $1",
      [empty],
    );
    expect(await erase(empty, 2)).toEqual({ review: false });
    const undo = await unmergeContacts(business, COMPANY, marco, empty, nothing).catch((e) => e);
    expect(undo).toBeInstanceOf(ActionFailedError);
    expect(causeCode(undo)).toBe("42501");

    // After an undo only one of the two is erased. The fact of the undo, on the other one, kept a
    // digest of both.
    const [stays, leaves] = [await person(), await person({ phone: "+39 011 555 0402" })];
    await mergeContacts(business, COMPANY, marco, stays, leaves);
    await unmergeContacts(business, COMPANY, marco, stays, leaves);
    expect(await digests(leaves)).toEqual([]);
    expect(await undoDigests(leaves)).toBe(1);
    expect(await erase(leaves, 1)).toEqual({ review: false });
    expect(await undoDigests(leaves)).toBe(0);
    await expect(mergeContacts(business, COMPANY, marco, stays, leaves)).rejects.toThrow();

    // The other merge can still be undone.
    await unmergeContacts(business, COMPANY, marco, apart, joined);
    expect(await state([joined])).toMatchObject([{ merged_into: null, channels: 1 }]);
  });

  it("spends nothing for a person who may learn nothing of a contact they do not see, or who sees every contact", async () => {
    await freshBudget(people.bruno);
    await freshBudget(people.marco);
    expect(await readContactDuplicates(business, COMPANY, people.bruno, contacts.anna)).toEqual({
      seen: [],
      elsewhere: null,
      limited: false,
    });
    expect(
      (await readContactDuplicates(business, COMPANY, people.marco, contacts.anna)).seen.length,
    ).toBeGreaterThan(0);
    expect(await spent(people.bruno)).toBe(0);
    expect(await spent(people.marco)).toBe(0);
  });

  it("is one for every session of a person: two sessions spend it and run out together", async () => {
    const gina = await newPerson("Gina", "gina@example.test", ["sales"], [sites.torino]);
    const other = await signedIn(gina.id);
    expect(other.credential.session).not.toBe(gina.credential.session);
    for (let i = 0; i < DUPLICATE_CHECK_BUDGET.checks; i++) {
      const who = i % 2 === 0 ? gina : other;
      const answer = await checkContactDuplicates(business, COMPANY, who, { name: `Prova ${i}` });
      expect(answer.state).toBe("checked");
    }
    const mine = await createContact(business, COMPANY, other, {
      kind: "person",
      name: "Anna",
      siteId: sites.torino,
    });
    for (const who of [gina, other]) {
      expect(await checkContactDuplicates(business, COMPANY, who, { name: "Anna" })).toEqual({
        state: "limited",
      });
      expect(await readContactDuplicates(business, COMPANY, who, mine)).toEqual({
        seen: [],
        elsewhere: null,
        limited: true,
      });
    }
    expect(await spent(gina)).toBe(DUPLICATE_CHECK_BUDGET.checks);
  });

  /** Spends the budget of `who` up to `left` checks from its end. */
  async function spendUpTo(who: WebActor, left: number): Promise<void> {
    await freshBudget(who);
    await admin.query(
      `insert into weft.duplicate_checks (company_id, person)
       select $1, $2 from generate_series(1, $3)`,
      [COMPANY, who.id, DUPLICATE_CHECK_BUDGET.checks - left],
    );
  }

  /** A person at Milano who reads `fields` of the contacts there, and may learn where any other is. */
  async function reader(name: string, fields: string[]): Promise<WebActor> {
    return personWithRole(name, [
      { resource: "contact", operation: "read", fields, scope: "site" },
      {
        resource: "contact_duplicate",
        operation: "read",
        fields: ["exists", "site", "assignee"],
        scope: "all",
      },
    ]);
  }

  const torino = (name: string, email: string) =>
    createContact(business, COMPANY, people.luca, {
      kind: "company",
      name,
      email,
      siteId: sites.torino,
    });
  const milano = (name: string, email?: string) =>
    createContact(business, COMPANY, people.giulia, {
      kind: "company",
      name,
      siteId: sites.milano,
      ...(email === undefined ? {} : { email }),
    });

  it("spends nothing again when only a field hidden from the reader changes: the page never turns limited on it", async () => {
    // Olga reads the names of the contacts at Milano, never their email.
    const olga = await reader("Olga", ["name"]);
    const page = await milano("Legatoria Esempio", "legatoria@example.test");
    await torino("Legatoria Esempio", "altra.legatoria@example.test");
    const hint = { siteName: "Torino", assigneeName: "Luca" };
    await spendUpTo(olga, 1);
    expect(await readContactDuplicates(business, COMPANY, olga, page)).toEqual({
      seen: [],
      elsewhere: hint,
      limited: false,
    });
    expect(await spent(olga)).toBe(DUPLICATE_CHECK_BUDGET.checks);
    // Giulia writes another email on the contact: the name Olga compares is
    // the same, so the page says what it said, and costs nothing.
    await asMigrator("update weft.contact_channels set value = $2 where contact_id = $1", [
      page,
      "legatoria.nuova@example.test",
    ]);
    expect(await readContactDuplicates(business, COMPANY, olga, page)).toEqual({
      seen: [],
      elsewhere: hint,
      limited: false,
    });
    expect(await spent(olga)).toBe(DUPLICATE_CHECK_BUDGET.checks);
  });

  it("spends a unit when the reader comes to read a field of the contact that holds a key: no free answer on it", async () => {
    const rita = await reader("Rita", ["name"]);
    const page = await milano("Tipografia Esempio", "tipografia@example.test");
    // Another company of that email, at Torino, out of Rita's reading.
    await torino("Stamperia Esempio", "tipografia@example.test");
    await spendUpTo(rita, 1);
    expect(await readContactDuplicates(business, COMPANY, rita, page)).toEqual({
      seen: [],
      elsewhere: null,
      limited: false,
    });
    // Rita comes to read the email of the contacts at Milano: the page now
    // compares a key she has not paid for, and her budget is spent.
    await asMigrator(
      `update weft.role_grants set fields = array['name', 'email']
        where resource = 'contact' and role_id = (select role_id from weft.user_roles where user_id = $1)`,
      [rita.id],
    );
    const again = await signedIn(rita.id);
    expect(await readContactDuplicates(business, COMPANY, again, page)).toEqual({
      seen: [],
      elsewhere: null,
      limited: true,
    });
    expect(await spent(rita)).toBe(DUPLICATE_CHECK_BUDGET.checks);
    // With a unit left, the page names where the other one is.
    await spendUpTo(rita, 1);
    expect(await readContactDuplicates(business, COMPANY, again, page)).toEqual({
      seen: [],
      elsewhere: { siteName: "Torino", assigneeName: "Luca" },
      limited: false,
    });
  });

  it("charges the keys it compares: a key written before a paid read and committed after it costs a new unit", async () => {
    const pia = await reader("Pia", ["name", "email"]);
    const page = await milano("Vetreria Esempio");
    await torino("Cristalleria Esempio", "vetreria@example.test");
    await spendUpTo(pia, 1);
    // Another connection adds the email to the contact and has not committed
    // yet when Pia reads the page: her unit pays for the keys without it.
    const writer = await database.connect("admin");
    try {
      await writer.query("begin");
      await writer.query(
        `insert into weft.contact_channels (company_id, contact_id, kind, value)
         values ($1, $2, 'email', 'vetreria@example.test')`,
        [COMPANY, page],
      );
      expect(await readContactDuplicates(business, COMPANY, pia, page)).toEqual({
        seen: [],
        elsewhere: null,
        limited: false,
      });
      await writer.query("commit");
    } finally {
      await writer.end();
    }
    expect(await spent(pia)).toBe(DUPLICATE_CHECK_BUDGET.checks);
    // The email is a key she has not paid for: no answer on it now.
    expect(await readContactDuplicates(business, COMPANY, pia, page)).toEqual({
      seen: [],
      elsewhere: null,
      limited: true,
    });
  });
});

describe("a name as the form writes it", () => {
  it("is compared the same on the check, on creation and on the page: a tab or another space between words is one space", async () => {
    await freshBudget(people.giulia);
    const first = await createContact(business, COMPANY, people.giulia, {
      kind: "company",
      name: "Gamma\tDelta",
      siteId: sites.milano,
    });
    expect((await readContact(business, COMPANY, people.giulia, first))?.name).toBe("Gamma Delta");
    for (const name of ["Gamma\tDelta", "Gamma\u1680Delta", " Gamma\u2003 Delta ", "gamma delta"]) {
      expect(
        await checkContactDuplicates(business, COMPANY, people.giulia, { name }),
        JSON.stringify(name),
      ).toMatchObject({ state: "checked", seen: [{ id: first, name: "Gamma Delta" }] });
      // The database alone keys the value as typed the same way.
      expect(
        (await rawCheck(people.giulia, name, null, null)).map((row) => row.contact_id),
        JSON.stringify(name),
      ).toEqual([first]);
    }
    const second = await createContact(business, COMPANY, people.giulia, {
      kind: "company",
      name: "Gamma\u1680Delta",
      siteId: sites.milano,
    });
    expect((await readContact(business, COMPANY, people.giulia, second))?.name).toBe("Gamma Delta");
    for (const [page, other] of [
      [first, second],
      [second, first],
    ] as const) {
      expect(await readContactDuplicates(business, COMPANY, people.giulia, page)).toMatchObject({
        seen: [{ id: other, name: "Gamma Delta" }],
        elsewhere: null,
      });
    }
    // A name the form refuses is not compared.
    expect(
      await checkContactDuplicates(business, COMPANY, people.giulia, { name: "Gamma\u0085Delta" }),
    ).toEqual({ state: "checked", seen: [], elsewhere: null });
  });
});

describe("what a merge moves and who learns of it", () => {
  const make = (name: string, extra: { phone?: string; site?: string } = {}) =>
    createContact(business, COMPANY, people.marco, {
      kind: "company",
      name,
      siteId: extra.site ?? sites.milano,
      ...(extra.phone === undefined ? {} : { phone: extra.phone }),
    });

  /** Refused straight through the registry, inside the call. */
  async function refusedInside(
    who: WebActor,
    action: string,
    survivor: string,
    absorbed: string,
  ): Promise<void> {
    const forced = await performAction(business, {
      companyId: COMPANY,
      actor: who,
      via: "web",
      action,
      target: { kind: "contact", id: survivor },
      input: { absorbedId: absorbed },
    }).catch((caught: unknown) => caught);
    expect(forced).toBeInstanceOf(ActionFailedError);
    expect(causeCode(forced)).toBe("42501");
  }

  it("never widens access: a person shared the absorbed contact gains nothing of the one that stays, and has it back on undo", async () => {
    const stays = await make("Officina Esempio");
    const absorbed = await make("Officina Esempio Due");
    await asMigrator(
      `insert into weft.record_shares (company_id, resource, record_id, user_id, shared_by)
       values ($1, 'contact', $2, $3, $4)`,
      [COMPANY, absorbed, people.luca.id, people.marco.id],
    );
    expect((await readContact(business, COMPANY, people.luca, absorbed))?.name).toBe(
      "Officina Esempio Due",
    );
    expect(await readContact(business, COMPANY, people.luca, stays)).toBeNull();

    // Sara, site manager at Milano, merges the two.
    await mergeContacts(business, COMPANY, people.sara, stays, absorbed);
    expect(await readContact(business, COMPANY, people.luca, stays)).toBeNull();
    expect(await readContact(business, COMPANY, people.luca, absorbed)).toBeNull();
    expect((await readContacts(business, COMPANY, people.luca)).map((row) => row.id)).not.toContain(
      stays,
    );
    expect((await holdings(stays)).shares).toEqual([]);
    expect((await holdings(absorbed)).shares).toEqual([people.luca.id]);

    await unmergeContacts(business, COMPANY, people.sara, stays, absorbed);
    expect((await readContact(business, COMPANY, people.luca, absorbed))?.name).toBe(
      "Officina Esempio Due",
    );
    expect(await readContact(business, COMPANY, people.luca, stays)).toBeNull();
  });

  it("leads to the contact that is left only who can read both", async () => {
    const [first, second, last] = [await make("Uno"), await make("Due"), await make("Tre")];
    const where = (who: WebActor, contact = first) =>
      readContactSurvivor(business, COMPANY, who, contact);
    expect(await where(people.marco)).toBeNull();
    await mergeContacts(business, COMPANY, people.marco, second, first);
    await mergeContacts(business, COMPANY, people.marco, last, second);
    expect(await where(people.marco)).toBe(last);
    expect(await where(people.sara)).toBe(last);
    expect(await where(people.marco, last)).toBeNull();
    // Carla reads both and changes none. Luca reads neither, then only one of them.
    expect(await where(people.carla)).toBe(last);
    expect(await where(people.luca)).toBeNull();
    const share = (contact: string) =>
      asMigrator(
        `insert into weft.record_shares (company_id, resource, record_id, user_id, shared_by)
         values ($1, 'contact', $2, $3, $4)`,
        [COMPANY, contact, people.luca.id, people.marco.id],
      );
    await share(first);
    expect(await where(people.luca)).toBeNull();
    expect(await where(people.luca, second)).toBeNull();
    await share(last);
    expect(await where(people.luca)).toBe(last);
    expect(await where(people.luca, second)).toBeNull();
    await admin.query("update weft.contacts set erased_at=now() where id=$1", [last]);
    expect(await where(people.marco)).toBeNull();
  });

  it("names the absorbed contact, and gives its id, only to a person who may undo the merge", async () => {
    const stays = await make("Ferramenta Esempio");
    const absorbed = await make("Ferramenta Esempio Due");
    await mergeContacts(business, COMPANY, people.marco, stays, absorbed);
    expect(await readContactMerges(business, COMPANY, people.marco, stays)).toEqual([
      {
        absorbedId: absorbed,
        absorbedName: "Ferramenta Esempio Due",
        mergedByName: "Marco",
        mergedAt: expect.any(Date),
        canUndo: true,
      },
    ]);
    // Carla reads both contacts of Milano and changes none: she learns that a
    // contact was merged into this one, by whom and when, not which.
    expect(await readContactMerges(business, COMPANY, people.carla, stays)).toEqual([
      {
        absorbedId: null,
        absorbedName: null,
        mergedByName: "Marco",
        mergedAt: expect.any(Date),
        canUndo: false,
      },
    ]);
    const raw = await withCompany(business, COMPANY, async (client) => {
      await client.query("select weft.prove_session($1)", [people.carla.credential.session]);
      return (await client.query("select * from weft.contact_merges_for($1)", [stays])).rows;
    });
    expect(raw).toHaveLength(1);
    expect(JSON.stringify(raw).includes(absorbed)).toBe(false);
    expect(JSON.stringify(raw).includes("Due")).toBe(false);
    await unmergeContacts(business, COMPANY, people.marco, stays, absorbed);
  });

  it("refuses an undo once a row it would give back was changed or went, and keeps the merge whole", async () => {
    const stays = await make("Cartoleria Esempio");
    const absorbed = await make("Cartoleria Esempio Due", { phone: "+39 02 3333 4444" });
    await addContactNote(business, COMPANY, people.marco, absorbed, "Nota da spostare");
    await mergeContacts(business, COMPANY, people.marco, stays, absorbed);
    const moved = await admin.query<{ kind: string; row_id: string }>(
      `select v.kind, v.row_id from weft.contact_merge_moves v
         join weft.contact_merges m on m.id = v.merge_id
        where m.absorbed_id = $1 and m.undone_at is null`,
      [absorbed],
    );
    const channel = moved.rows.find((row) => row.kind === "channel")?.row_id as string;
    const note = moved.rows.find((row) => row.kind === "note")?.row_id as string;
    expect(channel).toBeDefined();
    expect(note).toBeDefined();
    const kept = await holdings(stays);

    const refused = async (what: string) => {
      const early = await unmergeContacts(business, COMPANY, people.marco, stays, absorbed).catch(
        (caught: unknown) => caught,
      );
      expect((early as ContactInputError).problem, what).toBe("merge");
      await refusedInside(people.marco, CONTACT_UNMERGED_REF, stays, absorbed);
      expect(await mergedInto(absorbed), what).toBe(stays);
      expect(
        (await readContactMerges(business, COMPANY, people.marco, stays))[0]?.canUndo,
        what,
      ).toBe(false);
    };
    /** Takes row `id` of `table` away while `work` runs, then puts it back as it was. */
    const without = async (table: string, id: string, work: () => Promise<void>) => {
      const row = await asMigrator<{ row: unknown }>(
        `select to_jsonb(t) as row from weft.${table} t where t.id = $1`,
        [id],
      );
      await asMigrator(`delete from weft.${table} where id = $1`, [id]);
      await work();
      await asMigrator(
        `insert into weft.${table} select * from jsonb_populate_record(null::weft.${table}, $1)`,
        [row.rows[0]?.row],
      );
    };

    // A moved phone number written differently since.
    await asMigrator("update weft.contact_channels set value = '+39 02 3333 5555' where id = $1", [
      channel,
    ]);
    await refused("a channel changed");
    await asMigrator("update weft.contact_channels set value = '+39 02 3333 4444' where id = $1", [
      channel,
    ]);
    // A moved phone number or note removed since.
    await without("contact_channels", channel, () => refused("a channel removed"));
    await without("notes", note, () => refused("a note removed"));
    // A moved note on another contact since.
    await asMigrator("update weft.notes set contact_id = $2 where id = $1", [note, contacts.rossi]);
    await refused("a note moved away");
    await asMigrator("update weft.notes set contact_id = $2 where id = $1", [note, stays]);
    expect(await holdings(stays)).toEqual(kept);

    // All back as the merge left it: the undo gives everything back.
    await unmergeContacts(business, COMPANY, people.marco, stays, absorbed);
    expect(await mergedInto(absorbed)).toBeNull();
    expect((await holdings(absorbed)).notes).toEqual([note]);
    expect((await holdings(absorbed)).channels).toEqual([channel]);
  });

  /** The rows merge of `absorbed` that is not undone moved, by kind. */
  async function movedBy(absorbed: string): Promise<Record<string, string>> {
    const moved = await admin.query<{ kind: string; row_id: string }>(
      `select v.kind, v.row_id from weft.contact_merge_moves v
         join weft.contact_merges m on m.id = v.merge_id
        where m.absorbed_id = $1 and m.undone_at is null`,
      [absorbed],
    );
    return Object.fromEntries(moved.rows.map((row) => [row.kind, row.row_id]));
  }

  it("refuses an undo once a moved note or change of status was edited in place, and undoes once each is as the merge left it", async () => {
    const statuses = await readContactStatuses(business, COMPANY, people.marco);
    const inContact = statuses.find((status) => status.readyKey === "in_contact")?.id as string;
    const lost = statuses.find((status) => status.readyKey === "lost")?.id as string;
    const stays = await make("Sartoria Esempio");
    const absorbed = await make("Sartoria Esempio Due");
    await addContactNote(business, COMPANY, people.marco, absorbed, "Nota come era");
    await setContactStatus(business, COMPANY, people.marco, absorbed, inContact);
    await mergeContacts(business, COMPANY, people.marco, stays, absorbed);
    const moved = await movedBy(absorbed);
    expect(moved.note).toBeDefined();
    expect(moved.status_change).toBeDefined();

    const refused = async (what: string) => {
      const early = await unmergeContacts(business, COMPANY, people.marco, stays, absorbed).catch(
        (caught: unknown) => caught,
      );
      expect((early as ContactInputError).problem, what).toBe("merge");
      await refusedInside(people.marco, CONTACT_UNMERGED_REF, stays, absorbed);
      expect(await mergedInto(absorbed), what).toBe(stays);
    };
    await asMigrator("update weft.notes set body = 'Nota corretta' where id = $1", [moved.note]);
    await refused("a note edited");
    await asMigrator("update weft.notes set body = 'Nota come era' where id = $1", [moved.note]);
    await asMigrator("update weft.contact_status_changes set to_status = $2 where id = $1", [
      moved.status_change,
      lost,
    ]);
    await refused("a change of status edited");
    await asMigrator("update weft.contact_status_changes set to_status = $2 where id = $1", [
      moved.status_change,
      inContact,
    ]);

    await unmergeContacts(business, COMPANY, people.marco, stays, absorbed);
    expect(await mergedInto(absorbed)).toBeNull();
    expect((await holdings(absorbed)).notes).toEqual([moved.note]);
  });

  it("waits for a write under way on a moved row, and refuses the undo when that write changed it", async () => {
    const stays = await make("Liuteria Esempio");
    const absorbed = await make("Liuteria Esempio Due");
    await addContactNote(business, COMPANY, people.marco, absorbed, "Nota della liuteria");
    await mergeContacts(business, COMPANY, people.marco, stays, absorbed);
    const moved = await movedBy(absorbed);

    const writer = await database.connect("admin");
    try {
      await writer.query("begin");
      await writer.query("update weft.notes set body = 'Nota riscritta' where id = $1", [
        moved.note,
      ]);
      // The undo starts while the edit is not committed, and waits for it.
      const undo = unmergeContacts(business, COMPANY, people.marco, stays, absorbed).then(
        () => "undone",
        (caught: unknown) => caught,
      );
      for (let tries = 0; ; tries++) {
        const waiting = await admin.query<{ n: number }>(
          `select count(*)::integer as n from pg_stat_activity
            where wait_event_type = 'Lock' and datname = current_database()`,
        );
        if ((waiting.rows[0]?.n ?? 0) > 0) break;
        if (tries > 120) throw new Error("the undo never waited for the write");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await writer.query("commit");
      const outcome = await undo;
      expect(outcome).toBeInstanceOf(ActionFailedError);
      expect(causeCode(outcome)).toBe("42501");
    } finally {
      await writer.end();
    }
    expect(await mergedInto(absorbed)).toBe(stays);
    expect((await holdings(stays)).notes).toEqual([moved.note]);
  });

  it("keeps no copy of a moved email or phone number: a digest only while the merge may be undone, and nothing once undone", async () => {
    const statuses = await readContactStatuses(business, COMPANY, people.marco);
    const inContact = statuses.find((status) => status.readyKey === "in_contact")?.id as string;
    const stays = await make("Merceria Esempio");
    const absorbed = await createContact(business, COMPANY, people.marco, {
      kind: "company",
      name: "Merceria Esempio Due",
      email: "merceria@example.test",
      phone: "+39 02 7777 0001",
      siteId: sites.milano,
    });
    await addContactNote(business, COMPANY, people.marco, absorbed, "Nota della merceria");
    await setContactStatus(business, COMPANY, people.marco, absorbed, inContact);
    await mergeContacts(business, COMPANY, people.marco, stays, absorbed);
    const merge = await admin.query<{ id: string }>(
      "select id from weft.contact_merges where absorbed_id = $1 and undone_at is null",
      [absorbed],
    );
    const id = merge.rows[0]?.id as string;
    const rows = async () =>
      (
        await admin.query<{ row: Record<string, unknown> }>(
          `select to_jsonb(v) - array['company_id', 'id', 'merge_id', 'kind', 'row_id', 'merged_from'] as row
             from weft.contact_merge_moves v where v.merge_id = $1`,
          [id],
        )
      ).rows.map((found) => found.row);
    // Two channels, a note and a change of status: each row holds a SHA-256
    // in hex and nothing else, and the table has no column for a value.
    const digest = { digest: expect.stringMatching(/^[0-9a-f]{64}$/) };
    expect(await rows()).toEqual([digest, digest, digest, digest]);
    const columns = await admin.query<{ column_name: string }>(
      `select column_name from information_schema.columns
        where table_schema = 'weft' and table_name = 'contact_merge_moves'`,
    );
    expect(columns.rows.map((row) => row.column_name)).not.toContain("value");

    await unmergeContacts(business, COMPANY, people.marco, stays, absorbed);
    expect(await rows()).toEqual([
      { digest: null },
      { digest: null },
      { digest: null },
      { digest: null },
    ]);
  });

  it("keeps the history read of 0016 as it was: six columns, newest first, on a contact with history merged in", async () => {
    const statuses = await readContactStatuses(business, COMPANY, people.marco);
    const inContact = statuses.find((status) => status.readyKey === "in_contact")?.id as string;
    const stays = await make("Pasticceria Esempio");
    const absorbed = await make("Pasticceria Esempio Due");
    // The contact that stays changed first, the absorbed one later.
    await setContactStatus(business, COMPANY, people.marco, stays, inContact);
    await setContactStatus(business, COMPANY, people.marco, absorbed, inContact);
    await mergeContacts(business, COMPANY, people.marco, stays, absorbed);
    const order = await admin.query<{ id: string }>(
      "select id from weft.contact_status_changes where contact_id = $1 order by seq desc",
      [stays],
    );
    const newestFirst = order.rows.map((row) => row.id);
    expect(newestFirst).toHaveLength(2);

    const shape = await admin.query<{ result: string }>(
      "select pg_get_function_result('weft.contact_status_changes_for(uuid)'::regprocedure) as result",
    );
    expect(shape.rows[0]?.result).toBe(
      "TABLE(id uuid, from_status uuid, to_status uuid, changed_by uuid, changed_by_name text, changed_at timestamp with time zone)",
    );
    // The query of the S15 app, as it runs on a database migrated to 0017.
    const old = await withCompany(business, COMPANY, async (client) => {
      await client.query("select weft.prove_session($1)", [people.marco.credential.session]);
      return client.query<{ change_id: string }>(
        `select s.status_id, s.can_set, h.id as change_id, h.from_status, h.to_status,
                h.changed_by, h.changed_by_name, h.changed_at
           from weft.contact_status_for($1) s
           left join lateral weft.contact_status_changes_for($1) with ordinality
             as h (id, from_status, to_status, changed_by, changed_by_name, changed_at, n) on true
          order by h.n`,
        [stays],
      );
    });
    expect(old.rows.map((row) => row.change_id)).toEqual(newestFirst);
    // The S16 read says which change came with the merge.
    const now = await readContactStatus(business, COMPANY, people.marco, stays);
    expect(now?.history.map((change) => [change.id, change.merged])).toEqual([
      [newestFirst[0], true],
      [newestFirst[1], false],
    ]);
  });

  it("lets one of two overlapping merges through, never both", async () => {
    const one = await make("Libreria Uno");
    const two = await make("Libreria Due");
    const source = await make("Libreria Esempio");
    const settled = await Promise.allSettled([
      mergeContacts(business, COMPANY, people.marco, one, source),
      mergeContacts(business, COMPANY, people.marco, two, source),
    ]);
    expect(settled.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const into = await mergedInto(source);
    expect([one, two]).toContain(into);
    const lost = settled.find((result) => result.status === "rejected") as PromiseRejectedResult;
    expect(
      lost.reason instanceof ContactInputError ||
        (lost.reason instanceof ActionFailedError && causeCode(lost.reason) === "42501"),
    ).toBe(true);
    const active = await admin.query<{ n: number }>(
      "select count(*)::integer as n from weft.contact_merges where absorbed_id = $1 and undone_at is null",
      [source],
    );
    expect(active.rows[0]?.n).toBe(1);
    await unmergeContacts(business, COMPANY, people.marco, into as string, source);

    // Two contacts, each merged into the other at once: one merge only.
    const a = await make("Libreria A");
    const b = await make("Libreria B");
    const crossed = await Promise.allSettled([
      mergeContacts(business, COMPANY, people.marco, a, b),
      mergeContacts(business, COMPANY, people.marco, b, a),
    ]);
    expect(crossed.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const merged = [await mergedInto(a), await mergedInto(b)];
    expect(merged.filter((value) => value !== null)).toHaveLength(1);
    if (merged[0] !== null) await unmergeContacts(business, COMPANY, people.marco, b, a);
    else await unmergeContacts(business, COMPANY, people.marco, a, b);
  });

  it("refuses a contact merged into itself straight through the registry", async () => {
    const succeeded = async () =>
      (await factsOf(CONTACT_MERGED_REF, contacts.anna)).filter(
        (fact) => fact.outcome === "succeeded",
      ).length;
    const before = await succeeded();
    await refusedInside(people.marco, CONTACT_MERGED_REF, contacts.anna, contacts.anna);
    expect(await mergedInto(contacts.anna)).toBeNull();
    expect(await succeeded()).toBe(before);
  });

  it("undoes two merges in a row, latest first, back to what each contact held", async () => {
    const statuses = await readContactStatuses(business, COMPANY, people.marco);
    const inContact = statuses.find((status) => status.readyKey === "in_contact")?.id as string;
    const a = await make("Panificio A", { phone: "+39 02 4444 0001" });
    const b = await make("Panificio B", { phone: "+39 02 4444 0002" });
    const c = await make("Panificio C");
    await addContactNote(business, COMPANY, people.marco, a, "Nota di A");
    await addContactNote(business, COMPANY, people.marco, b, "Nota di B");
    await setContactStatus(business, COMPANY, people.marco, a, inContact);
    const original = { a: await holdings(a), b: await holdings(b), c: await holdings(c) };

    await mergeContacts(business, COMPANY, people.marco, b, a);
    await mergeContacts(business, COMPANY, people.marco, c, b);
    const all = await holdings(c);
    expect(all.notes).toEqual([...original.a.notes, ...original.b.notes].sort());
    expect(all.channels).toEqual([...original.a.channels, ...original.b.channels].sort());
    expect(
      (await readContactStatus(business, COMPANY, people.marco, c))?.history.map(
        (change) => change.merged,
      ),
    ).toEqual([true]);
    // The merge into B is not the latest into a contact of its own.
    const early = await unmergeContacts(business, COMPANY, people.marco, b, a).catch(
      (caught: unknown) => caught,
    );
    expect((early as ContactInputError).problem).toBe("merge");

    await unmergeContacts(business, COMPANY, people.marco, c, b);
    expect(await holdings(c)).toEqual(original.c);
    expect(
      (await readContactStatus(business, COMPANY, people.marco, b))?.history.map(
        (change) => change.merged,
      ),
    ).toEqual([true]);
    await unmergeContacts(business, COMPANY, people.marco, b, a);
    expect(await holdings(a)).toEqual(original.a);
    expect(await holdings(b)).toEqual(original.b);
    expect(
      (await readContactStatus(business, COMPANY, people.marco, a))?.history.map(
        (change) => change.merged,
      ),
    ).toEqual([false]);
  });

  it("refuses a person whose two bundles each update every field of one of the two contacts only", async () => {
    const nadia = await personWithRole("Nadia", [
      { resource: "contact", operation: "read", fields: ALL_FIELDS, scope: "all" },
      { resource: "contact", operation: "update", fields: ALL_FIELDS, scope: "site" },
      { resource: "contact", operation: "update", fields: ALL_FIELDS, scope: "own" },
    ]);
    // Her site bundle covers Anna, at Milano; her own bundle covers a contact
    // at Torino shared with her, which her site bundle does not.
    const hers = await make("Vivaio Esempio", { site: sites.torino });
    await asMigrator(
      `insert into weft.record_shares (company_id, resource, record_id, user_id, shared_by)
       values ($1, 'contact', $2, $3, $4)`,
      [COMPANY, hers, nadia.id, people.marco.id],
    );
    expect((await readContact(business, COMPANY, nadia, hers))?.name).toBe("Vivaio Esempio");
    for (const [survivor, absorbed] of [
      [contacts.anna, hers],
      [hers, contacts.anna],
    ] as const) {
      const refused = await mergeContacts(business, COMPANY, nadia, survivor, absorbed).catch(
        (caught: unknown) => caught,
      );
      expect((refused as ContactInputError).problem).toBe("merge");
      await refusedInside(nadia, CONTACT_MERGED_REF, survivor, absorbed);
    }
    expect(await mergedInto(hers)).toBeNull();
    expect(await mergedInto(contacts.anna)).toBeNull();
  });

  it("refuses at once an undo by a person who lost the absorbed contact while a moved note is held, as it refuses a merge that does not exist", async () => {
    const stays = await make("Corniceria Esempio");
    const absorbed = await make("Corniceria Esempio Due");
    const never = await make("Corniceria Esempio Tre");
    await addContactNote(business, COMPANY, people.marco, absorbed, "Nota della corniceria");
    await mergeContacts(business, COMPANY, people.sara, stays, absorbed);
    const moved = await movedBy(absorbed);
    // The absorbed contact moves to Torino, out of Sara's reach.
    await asMigrator("update weft.contacts set site_id = $2 where id = $1", [
      absorbed,
      sites.torino,
    ]);
    const undo = (absorbedId: string) =>
      performAction(business, {
        companyId: COMPANY,
        actor: people.sara,
        via: "web",
        action: CONTACT_UNMERGED_REF,
        target: { kind: "contact", id: stays },
        input: { absorbedId },
      }).then(
        () => "undone",
        (caught: unknown) => caught,
      );
    const within = (work: Promise<unknown>) =>
      Promise.race([
        work,
        new Promise((resolve) => setTimeout(() => resolve("still waiting"), 2000)),
      ]);

    const writer = await database.connect("admin");
    const calls: Promise<unknown>[] = [];
    try {
      await writer.query("begin");
      await writer.query("select id from weft.notes where id = $1 for update", [moved.note]);
      for (const absorbedId of [absorbed, never]) {
        const call = undo(absorbedId);
        calls.push(call);
        const outcome = await within(call);
        expect(outcome, absorbedId).toBeInstanceOf(ActionFailedError);
        expect(causeCode(outcome), absorbedId).toBe("42501");
      }
    } finally {
      await writer.query("rollback");
      await writer.end();
      await Promise.all(calls);
    }
    expect(await mergedInto(absorbed)).toBe(stays);
    expect((await holdings(stays)).notes).toEqual([moved.note]);
  }, 15000);

  it("keeps a merge whole when the person who made it no longer reads the absorbed contact and undoes it straight through the registry", async () => {
    const stays = await make("Enoteca Esempio");
    const absorbed = await make("Enoteca Esempio Due", { phone: "+39 02 5555 0001" });
    await mergeContacts(business, COMPANY, people.sara, stays, absorbed);
    const kept = { stays: await holdings(stays), absorbed: await holdings(absorbed) };
    // The absorbed contact moves to Torino, out of Sara's reach.
    await asMigrator("update weft.contacts set site_id = $2 where id = $1", [
      absorbed,
      sites.torino,
    ]);
    const early = await unmergeContacts(business, COMPANY, people.sara, stays, absorbed).catch(
      (caught: unknown) => caught,
    );
    expect((early as ContactInputError).problem).toBe("merge");
    await refusedInside(people.sara, CONTACT_UNMERGED_REF, stays, absorbed);
    expect(await mergedInto(absorbed)).toBe(stays);
    expect({ stays: await holdings(stays), absorbed: await holdings(absorbed) }).toEqual(kept);
    // Marco, who reads both, still may.
    await unmergeContacts(business, COMPANY, people.marco, stays, absorbed);
    expect(await mergedInto(absorbed)).toBeNull();
  });
});

describe("duplicate tables", () => {
  const TABLES = ["duplicate_keys", "duplicate_checks", "contact_merges", "contact_merge_moves"];

  it("keep keys, checks and merges under forced row-level security: another company, or none, sees no row", async () => {
    for (const table of TABLES) {
      const flags = await admin.query<{ enabled: boolean; forced: boolean }>(
        `select relrowsecurity as enabled, relforcerowsecurity as forced
           from pg_class where oid = $1::regclass`,
        [`weft.${table}`],
      );
      expect(flags.rows[0], table).toEqual({ enabled: true, forced: true });
      const own = await asMigrator<{ n: number }>(
        `select count(*)::integer as n from weft.${table}`,
      );
      const other = await withCompany(migrator, randomUUID(), (client) =>
        client.query<{ n: number }>(`select count(*)::integer as n from weft.${table}`),
      );
      expect(other.rows[0]?.n, table).toBe(0);
      if (table !== "duplicate_checks") expect(own.rows[0]?.n, table).toBeGreaterThan(0);
    }
  });

  it("are out of reach of the runtime, jobs and business roles: no read, no write, no internal function", async () => {
    for (const pool of [runtime, jobs, business]) {
      for (const sql of [
        ...TABLES.map((table) => `select * from weft.${table}`),
        "delete from weft.duplicate_checks",
        "select weft.duplicate_name_key('Anna')",
        "select weft.refresh_duplicate_keys(null, null)",
        "select weft.contact_merge_allowed(null, null, null)",
        "select weft.contact_undoable_merge(null, null, null)",
        "select weft.contact_all_fields()",
        "select weft.spend_duplicate_check(null, null, null, null)",
        "select weft.duplicate_keys_digest(null, null)",
        "select weft.merge_move_digest(null, null)",
        "select weft.grant_covers_both(null, null, null, null, null, null, null, null, null, null)",
      ]) {
        const refused = await withCompany(pool, COMPANY, (client) => client.query(sql)).catch(
          (caught: unknown) => caught,
        );
        expect(errorCode(refused), sql).toBe("42501");
      }
    }
  });
});
