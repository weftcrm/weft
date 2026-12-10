// SPDX-License-Identifier: AGPL-3.0-only
// Contacts against a real database (slice S14): the tables under forced
// row-level security and out of reach of every role of the app, the list and
// the page of a contact as each ready role sees them on the fixture (scope
// site and own, fields masked where the data leaves the database), filters
// that apply only to what the person sees, where a new contact may be placed,
// notes, and the facts each change leaves.
//
// Every read and every change for a person runs as weft_business and proves
// that person's session first. Sessions are opened by the admin
// (openFullSession), since signing in is not under test here. Only fictional
// people and businesses of "Bottega Esempio" appear, and email addresses use
// example.test.
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ActionDeniedError,
  ActionFailedError,
  addContactNote,
  BUSINESS_ROLE,
  CONTACT_CREATED_REF,
  CONTACT_FIELDS,
  CONTACT_NOTE_ADDED_REF,
  CONTACT_SOURCES,
  type ContactRow,
  createContact,
  createOwner,
  createPerson,
  createSite,
  issueInstallCode,
  JOBS_ROLE,
  MIGRATOR_ROLE,
  type NewContact,
  type PersonActor,
  RUNTIME_ROLE,
  readContact,
  readContactSites,
  readContacts,
  readRoles,
  setPersonRoles,
  setPersonSites,
  withCompany,
} from "../../src/index.ts";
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
const people: Record<
  "marco" | "giulia" | "luca" | "sara" | "bruno" | "carla" | "dario" | "nessuno",
  PersonActor
> = {} as never;
const contacts: Record<"anna" | "paolo" | "falegnameria" | "mobili", string> = {
  anna: "",
  paolo: "",
  falegnameria: "",
  mobili: "",
};

function errorCode(error: unknown): string | undefined {
  return (error as { code?: string }).code;
}

/** Person `id` with a full session of their own. */
async function signedIn(id: string): Promise<PersonActor> {
  return { kind: "user", id, session: await openFullSession(database, id) };
}

/** Hashing is not under test: a fixed stand-in hash. */
const fixtureHash = async () => "hash-of-a-fixture-password";

/** A new person created by Marco, with these ready roles and sites, signed in. */
async function newPerson(
  name: string,
  email: string,
  readyRoles: string[],
  siteIds: string[],
): Promise<PersonActor> {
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

/** Runs `sql` as the migrator, in a transaction of `company` (fixtures only). */
async function asMigrator<Row extends pg.QueryResultRow>(
  sql: string,
  values: unknown[] = [],
  company = COMPANY,
) {
  return withCompany(migrator, company, (client) => client.query<Row>(sql, values));
}

/** Runs `work` as the business role, in a transaction of the company that proved `who`. */
async function provedAs<T>(
  who: PersonActor,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  return withCompany(business, COMPANY, async (client) => {
    await client.query("select weft.prove_session($1)", [who.session]);
    return work(client);
  });
}

interface Fact {
  outcome: string;
  actor_kind: string;
  actor_name: string;
  body: unknown;
}

/** The facts of `action` on `target`, read by the admin. */
async function factsOf(action: string, target: string): Promise<Fact[]> {
  const result = await admin.query<Fact>(
    `select f.outcome, f.actor_kind, f.actor_name, c.body
       from weft.audit_facts f left join weft.audit_content c on c.fact_id = f.id
      where f.action_id || '@' || f.action_version = $1 and f.target_id = $2
      order by f.occurred_at`,
    [action, target],
  );
  return result.rows;
}

/** How many facts name `who` as their actor, read by the admin. */
async function factCount(who: PersonActor): Promise<number> {
  const result = await admin.query<{ n: number }>(
    "select count(*)::integer as n from weft.audit_facts where actor_name = $1",
    [who.id],
  );
  return result.rows[0]?.n ?? -1;
}

/** The names of the contacts, read by the admin. */
async function contactNames(): Promise<string[]> {
  const result = await admin.query<{ name: string }>(
    "select name from weft.contacts order by name",
  );
  return result.rows.map((row) => row.name);
}

/** The names `viewer` sees in the list, in its order. */
async function namesFor(viewer: PersonActor, filters = {}): Promise<(string | null)[]> {
  return (await readContacts(business, COMPANY, viewer, filters)).map((row) => row.name);
}

/** What a failure of an admitted call carries from the database. */
function causeCode(error: unknown): string | undefined {
  return errorCode((error as { cause?: unknown }).cause);
}

const anna: Omit<NewContact, "siteId"> = {
  kind: "person",
  name: "Anna",
  source: "website",
  address: "Via Esempio 1, Milano",
  email: "anna@example.test",
  phone: "+39 02 0000 0001",
};

beforeAll(async () => {
  database = await createTestDatabase();
  runtime = new pg.Pool({ connectionString: database.urlFor(RUNTIME_ROLE), max: 2 });
  business = new pg.Pool({ connectionString: database.urlFor(BUSINESS_ROLE), max: 4 });
  jobs = new pg.Pool({ connectionString: database.urlFor(JOBS_ROLE), max: 1 });
  migrator = new pg.Pool({ connectionString: database.urlFor(MIGRATOR_ROLE), max: 2 });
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
  people.bruno = await newPerson("Bruno", "bruno@example.test", ["warehouse"], [sites.torino]);
  people.carla = await newPerson("Carla", "carla@example.test", ["read_only"], [sites.milano]);
  people.dario = await newPerson("Dario", "dario@example.test", ["sales"], []);
  people.nessuno = await newPerson("Senza ruolo", "nessuno@example.test", [], []);

  // The other contacts of the fixture: Paolo Bianchi, Luca's at Torino; two
  // businesses of Marco's, one at each site. Anna arrives in the demo below.
  contacts.paolo = await createContact(business, COMPANY, people.luca, {
    kind: "person",
    name: "Paolo Bianchi",
    source: "walk_in",
    address: "Via Esempio 2, Torino",
    email: "paolo@example.test",
    phone: "+39 011 0000 0002",
    siteId: sites.torino,
  });
  contacts.falegnameria = await createContact(business, COMPANY, people.marco, {
    kind: "company",
    name: "Falegnameria Esempio",
    source: "referral",
    phone: "011 0000 0003",
    siteId: sites.torino,
  });
  contacts.mobili = await createContact(business, COMPANY, people.marco, {
    kind: "company",
    name: "Mobili Esempio",
    source: "event",
    email: "info@example.test",
    siteId: sites.milano,
  });
});

afterAll(async () => {
  await admin?.end();
  await runtime?.end();
  await business?.end();
  await jobs?.end();
  await migrator?.end();
  await database?.drop();
});

describe("contacts demo", () => {
  it("Giulia adds Anna at Milano; Luca cannot see her, in the list or on her own page", async () => {
    contacts.anna = await createContact(business, COMPANY, people.giulia, {
      ...anna,
      siteId: sites.milano,
    });

    const seen = await readContacts(business, COMPANY, people.giulia);
    expect(seen).toEqual([
      {
        id: contacts.anna,
        kind: "person",
        name: "Anna",
        source: "website",
        siteId: sites.milano,
        siteName: "Milano",
        assigneeId: people.giulia.id,
        assigneeName: "Giulia",
        email: "anna@example.test",
        phone: "+39 02 0000 0001",
        createdAt: expect.any(Date),
        hidden: [],
      } satisfies ContactRow,
    ]);
    expect(await namesFor(people.luca)).toEqual(["Paolo Bianchi"]);
    expect(await readContact(business, COMPANY, people.luca, contacts.anna)).toBeNull();
    expect(await namesFor(people.luca, { search: "anna" })).toEqual([]);
    expect(await namesFor(people.marco)).toContain("Anna");
  });
});

describe("contacts tables", () => {
  it("keep contacts, channels and notes under forced row-level security: another company, or none, sees no row", async () => {
    const other = randomUUID();
    for (const table of ["contacts", "contact_channels", "notes"]) {
      const asOther = await asMigrator<{ n: number }>(
        `select count(*)::integer as n from weft.${table}`,
        [],
        other,
      );
      expect(asOther.rows[0]?.n, table).toBe(0);
      const without = await migrator.query<{ n: number }>(
        `select count(*)::integer as n from weft.${table}`,
      );
      expect(without.rows[0]?.n, table).toBe(0);
    }
    const mine = await asMigrator<{ n: number }>(
      "select count(*)::integer as n from weft.contacts",
    );
    expect(mine.rows[0]?.n).toBe(4);
  });

  it("are out of reach of the runtime, jobs and business roles: no read, no write, no internal function", async () => {
    const refused = [
      "select * from weft.contacts",
      "select * from weft.contact_channels",
      "select * from weft.notes",
      `insert into weft.contacts (company_id, id, kind, name, site_id, assignee, created_by)
       values ('${COMPANY}', '${randomUUID()}', 'person', 'Anna', '${sites.milano}',
               '${people.luca.id}', '${people.luca.id}')`,
      `update weft.contacts set assignee = '${people.luca.id}'`,
      "delete from weft.contacts",
      `insert into weft.notes (company_id, contact_id, body, author)
       values ('${COMPANY}', '${contacts.anna}', 'Nota', '${people.luca.id}')`,
      `update weft.contact_channels set value = 'luca@example.test'`,
      `select weft.new_record_scope('contact', '${people.luca.id}')`,
      `select weft.record_scope('contact', '${contacts.anna}')`,
      "select weft.contact_hidden('{}')",
      `select weft.site_name_for('${people.luca.id}', '${sites.milano}')`,
      `select weft.person_name_for('${people.luca.id}', '${people.giulia.id}')`,
    ];
    for (const [name, pool] of [
      [RUNTIME_ROLE, runtime],
      [JOBS_ROLE, jobs],
      [BUSINESS_ROLE, business],
    ] as const) {
      for (const sql of refused) {
        const error = await withCompany(pool, COMPANY, (client) => client.query(sql)).catch(
          (caught: unknown) => caught,
        );
        expect(errorCode(error), `${name}: ${sql}`).toBe("42501");
      }
    }
    expect(await contactNames()).toEqual([
      "Anna",
      "Falegnameria Esempio",
      "Mobili Esempio",
      "Paolo Bianchi",
    ]);
  });

  it("hold the sources of the interface and the fields of the grants, in their order", async () => {
    const sources = await admin.query<{ source: string }>(
      "select source from weft_meta.contact_sources order by position",
    );
    expect(sources.rows.map((row) => row.source)).toEqual([...CONTACT_SOURCES]);
    const fields = await admin.query<{ field: string }>(
      "select field from weft_meta.resource_fields where resource = 'contact' order by field",
    );
    expect(fields.rows.map((row) => row.field)).toEqual([...CONTACT_FIELDS]);
    const ready = await admin.query<{ key: string; operation: string; fields: string[] }>(
      `select role_key as key, operation, array(select unnest(fields) order by 1) as fields
         from weft_meta.ready_role_grants where resource = 'contact' order by role_key, operation`,
    );
    const all = ["address", "email", "name", "notes", "phone", "source"];
    expect(ready.rows).toEqual([
      {
        key: "owner",
        operation: "create",
        fields: ["address", "email", "name", "phone", "source"],
      },
      { key: "owner", operation: "delete", fields: all },
      { key: "owner", operation: "read", fields: all },
      { key: "owner", operation: "update", fields: all },
      { key: "read_only", operation: "read", fields: all },
      {
        key: "sales",
        operation: "create",
        fields: ["address", "email", "name", "phone", "source"],
      },
      { key: "sales", operation: "read", fields: all },
      { key: "sales", operation: "update", fields: all },
      {
        key: "site_manager",
        operation: "create",
        fields: ["address", "email", "name", "phone", "source"],
      },
      { key: "site_manager", operation: "read", fields: all },
      { key: "site_manager", operation: "update", fields: all },
      { key: "warehouse", operation: "read", fields: ["address", "name"] },
    ]);
  });
});

describe("contact list", () => {
  it("counts per role on the fixture: everything for the owner, the site for site roles, their own for sales, nothing without a site or a role", async () => {
    const counts: Record<string, number> = {};
    for (const [name, who] of Object.entries(people)) {
      counts[name] = (await readContacts(business, COMPANY, who)).length;
    }
    expect(counts).toEqual({
      marco: 4,
      giulia: 1,
      luca: 1,
      sara: 2,
      bruno: 2,
      carla: 2,
      dario: 0,
      nessuno: 0,
    });
    expect(await namesFor(people.marco)).toEqual([
      "Anna",
      "Falegnameria Esempio",
      "Mobili Esempio",
      "Paolo Bianchi",
    ]);
    expect(await namesFor(people.sara)).toEqual(["Anna", "Mobili Esempio"]);
    expect(await namesFor(people.carla)).toEqual(["Anna", "Mobili Esempio"]);
    expect(await namesFor(people.bruno)).toEqual(["Falegnameria Esempio", "Paolo Bianchi"]);
  });

  it("masks for the warehouse every field but the name and the address, where the data leaves the database", async () => {
    const rows = await readContacts(business, COMPANY, people.bruno);
    expect(
      rows.map(({ name, source, email, phone, siteName, assigneeName, hidden }) => ({
        name,
        source,
        email,
        phone,
        siteName,
        assigneeName,
        hidden,
      })),
    ).toEqual([
      {
        name: "Falegnameria Esempio",
        source: null,
        email: null,
        phone: null,
        siteName: "Torino",
        assigneeName: "Marco",
        hidden: ["email", "notes", "phone", "source"],
      },
      {
        name: "Paolo Bianchi",
        source: null,
        email: null,
        phone: null,
        siteName: "Torino",
        assigneeName: "Luca",
        hidden: ["email", "notes", "phone", "source"],
      },
    ]);
    const paolo = await readContact(business, COMPANY, people.bruno, contacts.paolo);
    expect(paolo).toMatchObject({
      name: "Paolo Bianchi",
      address: "Via Esempio 2, Torino",
      source: null,
      channels: [],
      notes: [],
      canNote: false,
      hidden: ["email", "notes", "phone", "source"],
    });
  });

  it("filters only on what the person sees: a hidden email, phone or source finds nothing", async () => {
    expect(await namesFor(people.marco, { search: "example.test" })).toEqual([
      "Anna",
      "Mobili Esempio",
      "Paolo Bianchi",
    ]);
    expect(await namesFor(people.bruno, { search: "example.test" })).toEqual([]);
    expect(await namesFor(people.marco, { search: "011 0000-0002" })).toEqual(["Paolo Bianchi"]);
    expect(await namesFor(people.bruno, { search: "0000 0002" })).toEqual([]);
    expect(await namesFor(people.marco, { source: "walk_in" })).toEqual(["Paolo Bianchi"]);
    expect(await namesFor(people.bruno, { source: "walk_in" })).toEqual([]);
    expect(await namesFor(people.bruno, { search: "PAOLO" })).toEqual(["Paolo Bianchi"]);
  });

  it("filters by name, kind, site and assignee, and stops at the limit", async () => {
    expect(await namesFor(people.marco, { search: " bianchi " })).toEqual(["Paolo Bianchi"]);
    expect(await namesFor(people.marco, { kind: "company" })).toEqual([
      "Falegnameria Esempio",
      "Mobili Esempio",
    ]);
    expect(await namesFor(people.marco, { siteId: sites.torino })).toEqual([
      "Falegnameria Esempio",
      "Paolo Bianchi",
    ]);
    expect(await namesFor(people.marco, { assigneeId: people.giulia.id })).toEqual(["Anna"]);
    expect(
      await namesFor(people.marco, { kind: "company", siteId: sites.milano, source: "event" }),
    ).toEqual(["Mobili Esempio"]);
    expect(await namesFor(people.marco, { limit: 2 })).toEqual(["Anna", "Falegnameria Esempio"]);
    await expect(readContacts(business, COMPANY, people.marco, { limit: 501 })).rejects.toThrow(
      RangeError,
    );
    const tooLong = await provedAs(people.marco, (client) =>
      client.query("select * from weft.contacts_for($1, null, null, null, null, 10)", [
        "x".repeat(201),
      ]),
    ).catch((caught: unknown) => caught);
    expect(errorCode(tooLong)).toBe("22023");
    const noLimit = await provedAs(people.marco, (client) =>
      client.query("select * from weft.contacts_for(null, null, null, null, null, 0)"),
    ).catch((caught: unknown) => caught);
    expect(errorCode(noLimit)).toBe("22023");
  });
});

describe("contact page", () => {
  it("shows a contact with its channels, who it is assigned to and who created it, and the same nothing for one out of reach and one that does not exist", async () => {
    const page = await readContact(business, COMPANY, people.marco, contacts.anna);
    expect(page).toMatchObject({
      id: contacts.anna,
      kind: "person",
      name: "Anna",
      source: "website",
      address: "Via Esempio 1, Milano",
      siteName: "Milano",
      assigneeName: "Giulia",
      createdByName: "Giulia",
      hidden: [],
      canNote: true,
    });
    expect(page?.channels.map(({ kind, value }) => ({ kind, value }))).toEqual([
      { kind: "email", value: "anna@example.test" },
      { kind: "phone", value: "+39 02 0000 0001" },
    ]);
    expect(await readContact(business, COMPANY, people.dario, contacts.anna)).toBeNull();
    expect(await readContact(business, COMPANY, people.marco, randomUUID())).toBeNull();
    expect(await readContact(business, COMPANY, people.marco, "Anna")).toBeNull();
  });
});

describe("a new contact", () => {
  it("is placed at one of the person's sites, any site for the owner, and only at a site that exists", async () => {
    const names = (list: { name: string }[]) => list.map((site) => site.name);
    expect(names(await readContactSites(business, COMPANY, people.marco))).toEqual([
      "Milano",
      "Torino",
    ]);
    expect(names(await readContactSites(business, COMPANY, people.giulia))).toEqual(["Milano"]);
    expect(names(await readContactSites(business, COMPANY, people.sara))).toEqual(["Milano"]);
    for (const who of [people.bruno, people.carla, people.dario, people.nessuno]) {
      expect(await readContactSites(business, COMPANY, who)).toEqual([]);
    }

    const elsewhere = await createContact(business, COMPANY, people.giulia, {
      kind: "person",
      name: "Altrove",
      siteId: sites.torino,
    }).catch((caught: unknown) => caught);
    expect(elsewhere).toBeInstanceOf(ActionFailedError);
    expect((elsewhere as ActionFailedError).recorded).toBe("failed");
    expect(causeCode(elsewhere)).toBe("42501");

    const nowhere = await createContact(business, COMPANY, people.marco, {
      kind: "person",
      name: "Nessun posto",
      siteId: randomUUID(),
    }).catch((caught: unknown) => caught);
    expect(nowhere).toBeInstanceOf(ActionFailedError);
    expect(causeCode(nowhere)).toBe("P0002");
    expect(await contactNames()).toEqual([
      "Anna",
      "Falegnameria Esempio",
      "Mobili Esempio",
      "Paolo Bianchi",
    ]);
  });

  it("is denied before anything runs, with no fact, to a person who may not create contacts or has no site", async () => {
    for (const who of [people.carla, people.bruno, people.dario, people.nessuno]) {
      const before = await factCount(who);
      const denied = await createContact(business, COMPANY, who, {
        kind: "person",
        name: "Negato",
        siteId: sites.milano,
      }).catch((caught: unknown) => caught);
      expect(denied).toBeInstanceOf(ActionDeniedError);
      expect((denied as ActionDeniedError).reason).toBe("database");
      expect(await factCount(who)).toBe(before);
    }
    expect(await contactNames()).not.toContain("Negato");
  });

  it("needs one single bundle that creates every field written", async () => {
    const onlyNames = await withCompany(migrator, COMPANY, async (client) => {
      const role = await client.query<{ id: string }>(
        "insert into weft.roles (company_id, name) values ($1, 'Solo nomi') returning id",
        [COMPANY],
      );
      const id = role.rows[0]?.id as string;
      for (const operation of ["read", "create"]) {
        await client.query(
          `insert into weft.role_grants (company_id, role_id, resource, operation, fields, scope)
           values ($1, $2, 'contact', $3, '{name}', 'site')`,
          [COMPANY, id, operation],
        );
      }
      return id;
    });
    const elisaId = await createPerson(
      business,
      COMPANY,
      people.marco,
      { name: "Elisa", email: "elisa@example.test" },
      fixtureHash,
    );
    await setPersonRoles(business, COMPANY, people.marco, elisaId, [onlyNames]);
    await setPersonSites(business, COMPANY, people.marco, elisaId, [sites.milano]);
    const elisa = await signedIn(elisaId);

    const withEmail = await createContact(business, COMPANY, elisa, {
      kind: "company",
      name: "Con indirizzo",
      email: "negozio@example.test",
      siteId: sites.milano,
    }).catch((caught: unknown) => caught);
    expect(withEmail).toBeInstanceOf(ActionFailedError);
    expect(causeCode(withEmail)).toBe("42501");

    const plain = await createContact(business, COMPANY, elisa, {
      kind: "company",
      name: "Solo nome",
      siteId: sites.milano,
    });
    const seen = await readContacts(business, COMPANY, elisa, { search: "solo" });
    expect(seen.map(({ id, name, hidden }) => ({ id, name, hidden }))).toEqual([
      { id: plain, name: "Solo nome", hidden: ["address", "email", "notes", "phone", "source"] },
    ]);
    expect(await factsOf(CONTACT_CREATED_REF, plain)).toEqual([
      { outcome: "succeeded", actor_kind: "user", actor_name: elisaId, body: null },
    ]);
    await admin.query("delete from weft.contacts where id = $1", [plain]);
  });

  it("is a fact of the person who created it, which keeps no body, and changes nothing outside its admitted call", async () => {
    expect(await factsOf(CONTACT_CREATED_REF, contacts.anna)).toEqual([
      { outcome: "succeeded", actor_kind: "user", actor_name: people.giulia.id, body: null },
    ]);
    const direct = await provedAs(people.giulia, (client) =>
      client.query(
        "select weft.contact_create($1, $2, 'person', 'Diretto', null, null, $3, null, null)",
        [randomUUID(), randomUUID(), sites.milano],
      ),
    ).catch((caught: unknown) => caught);
    expect(errorCode(direct)).toBe("42501");
    expect(await contactNames()).not.toContain("Diretto");
  });
});

describe("notes", () => {
  it("are added by a person whose bundle updates the notes of that contact, and read newest first by who reads them", async () => {
    await addContactNote(
      business,
      COMPANY,
      people.giulia,
      contacts.anna,
      "Vuole la sedia in faggio.",
    );
    await addContactNote(business, COMPANY, people.sara, contacts.anna, "Passa sabato in negozio.");

    const page = await readContact(business, COMPANY, people.carla, contacts.anna);
    expect(page?.canNote).toBe(false);
    expect(page?.notes.map(({ body, authorName }) => ({ body, authorName }))).toEqual([
      { body: "Passa sabato in negozio.", authorName: "Sara" },
      { body: "Vuole la sedia in faggio.", authorName: "Giulia" },
    ]);
    expect(
      (await factsOf(CONTACT_NOTE_ADDED_REF, contacts.anna)).map((fact) => fact.actor_name),
    ).toEqual([people.giulia.id, people.sara.id]);
  });

  it("are denied before anything runs, with no fact, to who may not update that contact's notes", async () => {
    for (const who of [people.luca, people.carla, people.bruno, people.nessuno]) {
      const before = await factCount(who);
      const denied = await addContactNote(
        business,
        COMPANY,
        who,
        contacts.anna,
        "Nota negata.",
      ).catch((caught: unknown) => caught);
      expect(denied).toBeInstanceOf(ActionDeniedError);
      expect(await factCount(who)).toBe(before);
    }
    const missing = await addContactNote(
      business,
      COMPANY,
      people.marco,
      randomUUID(),
      "Nessuno.",
    ).catch((caught: unknown) => caught);
    expect(missing).toBeInstanceOf(ActionFailedError);
    expect(causeCode(missing)).toBe("P0002");
    const notes = await admin.query<{ n: number }>("select count(*)::integer as n from weft.notes");
    expect(notes.rows[0]?.n).toBe(2);
  });
});

describe("contacts at the disk cap", () => {
  it("refuse a new contact and a new note once the cap is reached, before anything runs, while every read goes on", async () => {
    await admin.query(
      "select weft.record_disk_measurement($1, 0, 0, 0, 0, $2, $3)",
      [6_000_000_000, 20_000_000_000, 4_000_000_000],
    );
    const before = await factCount(people.giulia);
    const contact = await createContact(business, COMPANY, people.giulia, {
      kind: "person",
      name: "Troppo tardi",
      siteId: sites.milano,
    }).catch((caught: unknown) => caught);
    expect(contact).toBeInstanceOf(ActionDeniedError);
    expect((contact as ActionDeniedError).reason).toBe("disk");
    const note = await addContactNote(
      business,
      COMPANY,
      people.giulia,
      contacts.anna,
      "Troppo tardi.",
    ).catch((caught: unknown) => caught);
    expect(note).toBeInstanceOf(ActionDeniedError);
    expect((note as ActionDeniedError).reason).toBe("disk");
    expect(await factCount(people.giulia)).toBe(before);
    expect(await namesFor(people.giulia)).toEqual(["Anna"]);
  });
});
