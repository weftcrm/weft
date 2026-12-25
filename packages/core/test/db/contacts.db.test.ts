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
  CONTACT_LIST_SIZE,
  CONTACT_NOTE_ADDED_REF,
  CONTACT_SOURCES,
  ContactInputError,
  type ContactRow,
  contactIdFromSeed,
  contactInput,
  createContact,
  createOwner,
  createPerson,
  createSite,
  deactivatePerson,
  issueInstallCode,
  JOBS_ROLE,
  MIGRATOR_ROLE,
  type NewContact,
  normalizeContactEmail,
  noteBody,
  performAction,
  RUNTIME_ROLE,
  readContact,
  readContactDirectory,
  readContactPage,
  readContactSites,
  readContacts,
  readRoles,
  setPersonRoles,
  setPersonSites,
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
const people: Record<
  "marco" | "giulia" | "luca" | "sara" | "bruno" | "carla" | "dario" | "nessuno",
  WebActor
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
async function signedIn(id: string): Promise<WebActor> {
  return {
    kind: "user",
    id,
    credential: { kind: "web" as const, session: await openFullSession(database, id) },
  };
}

/** Hashing is not under test: a fixed stand-in hash. */
const fixtureHash = async () => "hash-of-a-fixture-password";

/** A new person created by Marco, with these ready roles and sites, signed in. */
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

/** Runs `sql` as the migrator, in a transaction of `company` (fixtures only). */
async function asMigrator<Row extends pg.QueryResultRow>(
  sql: string,
  values: unknown[] = [],
  company = COMPANY,
) {
  return withCompany(migrator, company, (client) => client.query<Row>(sql, values));
}

/** Runs `work` as the business role, in a transaction of the company that proved `who`. */
async function provedAs<T>(who: WebActor, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  return withCompany(business, COMPANY, async (client) => {
    await client.query("select weft.prove_session($1)", [who.credential.session]);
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
async function factCount(who: WebActor): Promise<number> {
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
async function namesFor(viewer: WebActor, filters = {}): Promise<(string | null)[]> {
  return (await readContacts(business, COMPANY, viewer, filters)).map((row) => row.name);
}

/** What a failure of an admitted call carries from the database. */
function causeCode(error: unknown): string | undefined {
  return errorCode((error as { cause?: unknown }).cause);
}

/**
 * `who` runs core.contact.created@1 for `contact` straight through the action
 * registry, past the checks createContact() makes before the call, on
 * `target` (by default the id the seed gives): what the database alone
 * decides.
 */
function createThroughRegistry(
  who: WebActor,
  contact: NewContact,
  target?: string,
  seed: string = randomUUID(),
): Promise<unknown> {
  return performAction(business, {
    companyId: COMPANY,
    actor: who,
    via: "web",
    action: CONTACT_CREATED_REF,
    target: { kind: "contact", id: target ?? contactIdFromSeed(seed) },
    input: { ...contactInput(contact), seed },
  });
}

/** The problem createContact() names before the call, or undefined. */
function problemOf(caught: unknown): string | undefined {
  return caught instanceof ContactInputError ? caught.problem : undefined;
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
        statusId: expect.any(String),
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
      `select weft.contact_id_from_seed('${randomUUID()}')`,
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
    expect(fields.rows.map((row) => row.field)).toEqual(
      [
        ...CONTACT_FIELDS,
        "activities",
        "assignee",
        "custom_fields",
        "files",
        "private_custom_fields",
        "relations",
      ].sort(),
    );
    const ready = await admin.query<{ key: string; operation: string; fields: string[] }>(
      `select role_key as key, operation, array(select unnest(fields) order by 1) as fields
         from weft_meta.ready_role_grants where resource = 'contact' order by role_key, operation`,
    );
    // The status arrives with S15 (migration 0016) on the bundles that read
    // and update the notes.
    const all = ["address", "email", "name", "notes", "phone", "source", "status"];
    const reads = [...all, "activities", "custom_fields", "files"].sort();
    const updates = [...reads, "assignee", "relations"].sort();
    expect(ready.rows).toEqual([
      {
        key: "owner",
        operation: "create",
        fields: ["address", "email", "name", "phone", "source"],
      },
      { key: "owner", operation: "delete", fields: all },
      { key: "owner", operation: "read", fields: [...reads, "private_custom_fields"].sort() },
      { key: "owner", operation: "update", fields: [...updates, "private_custom_fields"].sort() },
      { key: "read_only", operation: "read", fields: reads },
      {
        key: "sales",
        operation: "create",
        fields: ["address", "email", "name", "phone", "source"],
      },
      { key: "sales", operation: "read", fields: reads },
      { key: "sales", operation: "update", fields: updates },
      {
        key: "site_manager",
        operation: "create",
        fields: ["address", "email", "name", "phone", "source"],
      },
      { key: "site_manager", operation: "read", fields: reads },
      { key: "site_manager", operation: "update", fields: updates },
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

  it("uses the same masks for directory rows, totals, search and neighbours in both orders", async () => {
    for (const who of Object.values(people)) {
      const expected = await readContacts(business, COMPANY, who);
      const page = await readContactDirectory(business, COMPANY, who, {}, false);
      expect(page.rows).toEqual(expected);
      expect(page.total).toBe(expected.length);
      expect(page.counts).toEqual({
        all: expected.length,
        mine: expected.filter((row) => row.assigneeId === who.id).length,
        callback: 0,
        customers: 0,
      });
      const descending = await readContactDirectory(business, COMPANY, who, {}, true);
      expect(descending.rows).toEqual([...expected].reverse());
    }
    const scoped = await readContactDirectory(
      business,
      COMPANY,
      people.bruno,
      { search: "@example.test" },
      false,
    );
    expect(scoped.total).toBe(0);
    expect(scoped.rows).toEqual([]);
    const outside = await readContactDirectory(
      business,
      COMPANY,
      people.luca,
      {},
      false,
      contacts.anna,
    );
    expect(outside).toEqual(
      await readContactDirectory(business, COMPANY, people.luca, {}, false, randomUUID()),
    );
    expect(outside.position).toBeNull();
    expect(outside.before).toBeNull();
    expect(outside.after).toBeNull();
    const middle = await readContactDirectory(
      business,
      COMPANY,
      people.marco,
      { limit: 1 },
      true,
      contacts.mobili,
    );
    expect(middle.position).toBe(2);
    expect(middle.before).toBe(contacts.paolo);
    expect(middle.after).toBe(contacts.falegnameria);
    expect(middle.rows).toEqual([]);
    const third = await readContactDirectory(
      business,
      COMPANY,
      people.marco,
      { limit: 1, after: contacts.mobili },
      true,
    );
    expect(third.rows.map((row) => row.id)).toEqual([contacts.falegnameria]);
    expect(third.previous).toBe(contacts.paolo);
    expect(third.next).toBe(contacts.falegnameria);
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
        hidden: ["email", "notes", "phone", "source", "status"],
      },
      {
        name: "Paolo Bianchi",
        source: null,
        email: null,
        phone: null,
        siteName: "Torino",
        assigneeName: "Luca",
        hidden: ["email", "notes", "phone", "source", "status"],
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
      hidden: ["email", "notes", "phone", "source", "status"],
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
      client.query(
        "select * from weft.contacts_for($1, null, null, null, null, null, null, null, 10)",
        ["x".repeat(201)],
      ),
    ).catch((caught: unknown) => caught);
    expect(errorCode(tooLong)).toBe("22023");
    const noLimit = await provedAs(people.marco, (client) =>
      client.query(
        "select * from weft.contacts_for(null, null, null, null, null, null, null, null, 0)",
      ),
    ).catch((caught: unknown) => caught);
    expect(errorCode(noLimit)).toBe("22023");
  });

  it("leaves out of a search the characters a text cannot hold", async () => {
    expect(await namesFor(people.marco, { search: "An\u0000na" })).toEqual(["Anna"]);
    expect(await namesFor(people.marco, { search: "\u0000\u0007" })).toEqual([
      "Anna",
      "Falegnameria Esempio",
      "Mobili Esempio",
      "Paolo Bianchi",
    ]);
  });

  it("goes on page after page from the last contact of the page before, and says there is more only when there is", async () => {
    await admin.query(
      `insert into weft.contacts (company_id, id, kind, name, site_id, assignee, created_by)
       select $1, gen_random_uuid(), 'company', 'Omonimo', $2, $3, $3
         from generate_series(1, $4::integer)`,
      [COMPANY, sites.milano, people.marco.id, CONTACT_LIST_SIZE + 1],
    );
    try {
      const omonimo = { search: "omonimo" };
      const first = await readContactPage(business, COMPANY, people.marco, omonimo);
      expect(first.rows).toHaveLength(CONTACT_LIST_SIZE);
      expect(first.next).toBe(first.rows.at(-1)?.id);
      const second = await readContactPage(business, COMPANY, people.marco, {
        ...omonimo,
        after: first.next as string,
      });
      expect(second.rows).toHaveLength(1);
      expect(second.next).toBeNull();
      expect(new Set([...first.rows, ...second.rows].map((row) => row.id)).size).toBe(
        CONTACT_LIST_SIZE + 1,
      );

      // Exactly one page of them: nothing more to show.
      await admin.query("delete from weft.contacts where id = $1", [second.rows[0]?.id]);
      const exact = await readContactPage(business, COMPANY, people.marco, omonimo);
      expect(exact.rows).toHaveLength(CONTACT_LIST_SIZE);
      expect(exact.next).toBeNull();

      // Smaller pages go through the whole list in its order, no contact twice, none left out.
      const all = await readContacts(business, COMPANY, people.marco, { limit: 500 });
      const paged: string[] = [];
      let after: string | null = null;
      do {
        const page: Awaited<ReturnType<typeof readContactPage>> = await readContactPage(
          business,
          COMPANY,
          people.marco,
          { limit: 37, ...(after === null ? {} : { after }) },
        );
        paged.push(...page.rows.map((row) => row.id));
        after = page.next;
      } while (after !== null);
      expect(paged).toEqual(all.map((row) => row.id));

      // A contact the person does not see, or none, is no place to go on from: the list starts again.
      for (const after of [contacts.paolo, randomUUID()]) {
        expect(
          (await readContactPage(business, COMPANY, people.giulia, { after })).rows.map(
            (row) => row.name,
          ),
        ).toEqual(["Anna"]);
      }
    } finally {
      await admin.query("delete from weft.contacts where name = 'Omonimo'");
    }
  }, 30_000);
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

    // createContact() names the site before the call, with no fact...
    const before = await factCount(people.giulia);
    const altrove = { kind: "person", name: "Altrove", siteId: sites.torino } as const;
    const elsewhere = await createContact(business, COMPANY, people.giulia, altrove).catch(
      (caught: unknown) => caught,
    );
    expect(problemOf(elsewhere)).toBe("site");
    const nessunPosto = { kind: "person", name: "Nessun posto", siteId: randomUUID() } as const;
    const nowhere = await createContact(business, COMPANY, people.marco, nessunPosto).catch(
      (caught: unknown) => caught,
    );
    expect(problemOf(nowhere)).toBe("site");
    expect(await factCount(people.giulia)).toBe(before);

    // ...and the database refuses the same call that goes past those checks.
    const forced = await createThroughRegistry(people.giulia, altrove).catch(
      (caught: unknown) => caught,
    );
    expect(forced).toBeInstanceOf(ActionFailedError);
    expect((forced as ActionFailedError).recorded).toBe("failed");
    expect(causeCode(forced)).toBe("42501");
    const missing = await createThroughRegistry(people.marco, nessunPosto).catch(
      (caught: unknown) => caught,
    );
    expect(missing).toBeInstanceOf(ActionFailedError);
    expect(causeCode(missing)).toBe("P0002");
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

    const conIndirizzo = {
      kind: "company",
      name: "Con indirizzo",
      email: "negozio@example.test",
      siteId: sites.milano,
    } as const;
    const withEmail = await createContact(business, COMPANY, elisa, conIndirizzo).catch(
      (caught: unknown) => caught,
    );
    expect(problemOf(withEmail)).toBe("fields");
    const forced = await createThroughRegistry(elisa, conIndirizzo).catch(
      (caught: unknown) => caught,
    );
    expect(forced).toBeInstanceOf(ActionFailedError);
    expect(causeCode(forced)).toBe("42501");

    const plain = await createContact(business, COMPANY, elisa, {
      kind: "company",
      name: "Solo nome",
      siteId: sites.milano,
    });
    const seen = await readContacts(business, COMPANY, elisa, { search: "solo" });
    expect(seen.map(({ id, name, hidden }) => ({ id, name, hidden }))).toEqual([
      {
        id: plain,
        name: "Solo nome",
        hidden: ["address", "email", "notes", "phone", "source", "status"],
      },
    ]);
    expect(await factsOf(CONTACT_CREATED_REF, plain)).toEqual([
      { outcome: "succeeded", actor_kind: "user", actor_name: elisaId, body: null },
    ]);
    await admin.query("delete from weft.contacts where id = $1", [plain]);
  });

  it("names, before anything runs and with no fact, the fields no single bundle of the person creates together", async () => {
    const twoForms = await withCompany(migrator, COMPANY, async (client) => {
      const role = await client.query<{ id: string }>(
        "insert into weft.roles (company_id, name) values ($1, 'Due moduli') returning id",
        [COMPANY],
      );
      const id = role.rows[0]?.id as string;
      for (const [operation, fields] of [
        ["read", "{name,email,phone}"],
        ["create", "{name,email}"],
        ["create", "{name,phone}"],
      ]) {
        await client.query(
          `insert into weft.role_grants (company_id, role_id, resource, operation, fields, scope)
           values ($1, $2, 'contact', $3, $4, 'site')`,
          [COMPANY, id, operation, fields],
        );
      }
      return id;
    });
    const ivoId = await createPerson(
      business,
      COMPANY,
      people.marco,
      { name: "Ivo", email: "ivo@example.test" },
      fixtureHash,
    );
    await setPersonRoles(business, COMPANY, people.marco, ivoId, [twoForms]);
    await setPersonSites(business, COMPANY, people.marco, ivoId, [sites.milano]);
    const ivo = await signedIn(ivoId);

    const both = {
      kind: "person",
      name: "Entrambi",
      email: "entrambi@example.test",
      phone: "02 0000 0004",
      siteId: sites.milano,
    } as const;
    const before = await factCount(ivo);
    const refused = await createContact(business, COMPANY, ivo, both).catch(
      (caught: unknown) => caught,
    );
    expect(problemOf(refused)).toBe("fields");
    expect(await factCount(ivo)).toBe(before);
    const forced = await createThroughRegistry(ivo, both).catch((caught: unknown) => caught);
    expect(forced).toBeInstanceOf(ActionFailedError);
    expect(causeCode(forced)).toBe("42501");

    const one = await createContact(business, COMPANY, ivo, { ...both, phone: "" });
    expect((await readContact(business, COMPANY, ivo, one))?.channels.map((c) => c.kind)).toEqual([
      "email",
    ]);
    expect((await contactNames()).filter((name) => name === "Entrambi")).toHaveLength(1);
    await admin.query("delete from weft.contacts where id = $1", [one]);
  });

  it("is admitted on the scope it will have, whatever its id names, and takes only the id the database derives from its seed: an id of another contact is refused as any other", async () => {
    const admission = (id: string) =>
      provedAs(people.luca, (client) =>
        client.query("select weft.admit_person_action('core.contact.created', 1, 'contact', $1)", [
          id,
        ]),
      ).then(
        () => "admitted",
        (caught: unknown) => errorCode(caught) ?? "failed",
      );
    expect(await admission(randomUUID())).toBe("admitted");
    expect(await admission(contacts.anna)).toBe("admitted");

    const sonda = { kind: "person", name: "Sonda", siteId: sites.torino } as const;
    const outcome = (id: string) =>
      createThroughRegistry(people.luca, sonda, id).then(
        () => "created",
        (caught: unknown) => `${(caught as Error).name} ${causeCode(caught)}`,
      );
    expect(await outcome(randomUUID())).toBe("ActionFailedError 42501");
    expect(await outcome(contacts.anna)).toBe("ActionFailedError 42501");
    expect(await contactNames()).not.toContain("Sonda");
    expect(await readContact(business, COMPANY, people.giulia, contacts.anna)).toMatchObject({
      name: "Anna",
      assigneeId: people.giulia.id,
    });

    const seed = randomUUID();
    const derived = await admin.query<{ id: string }>(
      "select weft.contact_id_from_seed($1)::text as id",
      [seed],
    );
    expect(derived.rows[0]?.id).toBe(contactIdFromSeed(seed));
  });

  it("is a fact of the person who created it, which keeps no body, and changes nothing outside its admitted call", async () => {
    // A call that aimed at her id and was refused (above) is a failed fact of its own.
    const facts = await factsOf(CONTACT_CREATED_REF, contacts.anna);
    expect(facts.filter((fact) => fact.outcome === "succeeded")).toEqual([
      { outcome: "succeeded", actor_kind: "user", actor_name: people.giulia.id, body: null },
    ]);
    const seed = randomUUID();
    const direct = await provedAs(people.giulia, (client) =>
      client.query(
        "select weft.contact_create($1, $2, $3, 'person', 'Diretto', null, null, $4, null, null)",
        [randomUUID(), contactIdFromSeed(seed), seed, sites.milano],
      ),
    ).catch((caught: unknown) => caught);
    expect(errorCode(direct)).toBe("42501");
    expect(await contactNames()).not.toContain("Diretto");
  });

  it("is denied as any other call to a session that ends before the database is asked, not failed with the database's error: no contact, no fact", async () => {
    const dora = await newPerson("Dora", "dora@example.test", ["sales"], [sites.milano]);
    // The web has checked her session; the owner deactivates her before createContact() asks the database.
    await deactivatePerson(business, COMPANY, people.marco, dora.id);
    const ended = await createContact(business, COMPANY, dora, {
      kind: "person",
      name: "Dopo la fine",
      siteId: sites.milano,
    }).catch((caught: unknown) => caught);
    expect(ended).toBeInstanceOf(ActionDeniedError);
    expect((ended as ActionDeniedError).reason).toBe("database");
    expect(errorCode(ended)).toBeUndefined();
    expect(await contactNames()).not.toContain("Dopo la fine");
    expect(await factCount(dora)).toBe(0);
  });
});

describe("contact email addresses", () => {
  it("keep an address at an internationalized domain in its ASCII form, and the database refuses a Unicode domain or a label DNS cannot hold", async () => {
    const id = await createContact(business, COMPANY, people.giulia, {
      kind: "company",
      name: "Caffè Esempio",
      siteId: sites.milano,
      email: "Info@Caffè.example",
    });
    try {
      const shown = await readContact(business, COMPANY, people.giulia, id);
      expect(shown?.channels.map((channel) => channel.value)).toEqual([
        "info@xn--caff-8oa.example",
      ]);
      const insert = (value: string) =>
        admin
          .query(
            `insert into weft.contact_channels (company_id, contact_id, kind, value)
             values ($1, $2, 'email', $3)`,
            [COMPANY, id, value],
          )
          .then(
            () => "kept",
            (caught: unknown) => errorCode(caught),
          );
      expect(await insert("info@caffè.example")).toBe("23514");
      expect(await insert(`info@${"a".repeat(64)}.example`)).toBe("23514");
      expect(await insert(`info@${"a".repeat(63)}.example`)).toBe("kept");
      expect(await insert("info@posta.xn--caff-8oa.example")).toBe("kept");
      // The check is of shape only: it does not decode an A-label. Core, the
      // one path that writes an address, refuses one that does not decode.
      expect(normalizeContactEmail("info@xn--zz.example")).toBeNull();
      expect(await insert("info@xn--zz.example")).toBe("kept");
    } finally {
      await admin.query("delete from weft.contacts where id = $1", [id]);
    }
  });

  it("are found by the address as it was written, in either form, by who may read them and by nobody else", async () => {
    const id = await createContact(business, COMPANY, people.marco, {
      kind: "company",
      name: "Caffè Torinese",
      siteId: sites.torino,
      email: "Info@Caffè.example",
    });
    try {
      for (const search of [
        "info@caffè.example",
        " INFO@CAFFÈ.EXAMPLE ",
        "info@xn--caff-8oa.example",
        "xn--caff",
      ]) {
        expect(await namesFor(people.marco, { search }), search).toEqual(["Caffè Torinese"]);
      }
      // Bruno (warehouse, Torino) reads the name of the contact, not its address.
      expect(await namesFor(people.bruno, { search: "caffè torinese" })).toEqual([
        "Caffè Torinese",
      ]);
      expect(await namesFor(people.bruno, { search: "info@caffè.example" })).toEqual([]);
      expect(await namesFor(people.bruno, { search: "info@xn--caff-8oa.example" })).toEqual([]);
    } finally {
      await admin.query("delete from weft.contacts where id = $1", [id]);
    }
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

  it("are denied before anything runs, with no fact, to who may not update that contact's notes, and to everyone on a contact that does not exist", async () => {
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
    // A contact that does not exist is refused as one out of reach, even to
    // the owner, who reaches every contact: before anything runs, no fact.
    const marcoBefore = await factCount(people.marco);
    const missing = await addContactNote(
      business,
      COMPANY,
      people.marco,
      randomUUID(),
      "Nessuno.",
    ).catch((caught: unknown) => caught);
    expect(missing).toBeInstanceOf(ActionDeniedError);
    expect(await factCount(people.marco)).toBe(marcoBefore);
    const notes = await admin.query<{ n: number }>("select count(*)::integer as n from weft.notes");
    expect(notes.rows[0]?.n).toBe(2);
  });

  it("are refused by the database exactly when the form refuses them: blank characters only, or a character the database does not keep", async () => {
    const samples = [
      "\t\n",
      " \r\n\t ",
      " 　",
      "﻿",
      "a\u0001b",
      "a\u000bb",
      "a\u007fb",
      "a\u0085b",
      " Richiamare. ",
      "Riga\n\tRiga",
      "\u{1f600}".repeat(10_000),
    ];
    const verdicts: { sample: string; form: boolean; database: boolean }[] = [];
    await admin.query("begin");
    try {
      for (const body of samples) {
        let form = true;
        try {
          noteBody(body);
        } catch {
          form = false;
        }
        await admin.query("savepoint sample");
        const database = await admin
          .query(
            "insert into weft.notes (company_id, contact_id, body, author) values ($1, $2, $3, $4)",
            [COMPANY, contacts.anna, body, people.giulia.id],
          )
          .then(
            () => true,
            (caught: unknown) => {
              if (errorCode(caught) !== "23514") throw caught;
              return false;
            },
          );
        await admin.query("rollback to savepoint sample");
        verdicts.push({ sample: JSON.stringify(body).slice(0, 24), form, database });
      }
    } finally {
      await admin.query("rollback");
    }
    for (const { sample, form, database } of verdicts) expect(database, sample).toBe(form);
    expect(verdicts.filter((verdict) => verdict.form)).toHaveLength(3);
  });
});

describe("contacts after a change of sites", () => {
  it("follow the sites of a salesperson: moved to another site, or to none, she no longer reads or notes the contacts assigned to her at the old one, which other bundles still reach", async () => {
    const olga = await newPerson("Olga", "olga@example.test", ["sales"], [sites.milano]);
    const cliente = await createContact(business, COMPANY, olga, {
      kind: "person",
      name: "Cliente di Olga",
      email: "cliente@example.test",
      siteId: sites.milano,
    });
    await addContactNote(business, COMPANY, olga, cliente, "Prima visita.");
    expect(await namesFor(olga)).toEqual(["Cliente di Olga"]);

    for (const moved of [[sites.torino], []]) {
      await setPersonSites(business, COMPANY, people.marco, olga.id, moved);
      const where = moved.length === 0 ? "no site" : "Torino";
      expect(await namesFor(olga), where).toEqual([]);
      expect(await readContact(business, COMPANY, olga, cliente), where).toBeNull();
      const direct = await provedAs(olga, async (client) => ({
        channels: (await client.query("select * from weft.contact_channels_for($1)", [cliente]))
          .rowCount,
        notes: (await client.query("select * from weft.contact_notes_for($1)", [cliente])).rowCount,
      }));
      expect(direct, where).toEqual({ channels: 0, notes: 0 });
      const before = await factCount(olga);
      const denied = await addContactNote(
        business,
        COMPANY,
        olga,
        cliente,
        "Dopo il trasferimento.",
      ).catch((caught: unknown) => caught);
      expect(denied, where).toBeInstanceOf(ActionDeniedError);
      expect(await factCount(olga), where).toBe(before);
    }
    // Who reaches the contact by its site, or everywhere, still does.
    expect(await namesFor(people.sara, { search: "olga" })).toEqual(["Cliente di Olga"]);
    expect(await namesFor(people.marco, { search: "olga" })).toEqual(["Cliente di Olga"]);
    // Back at Milano, the contact is hers again.
    await setPersonSites(business, COMPANY, people.marco, olga.id, [sites.milano]);
    expect(await namesFor(olga)).toEqual(["Cliente di Olga"]);
    await admin.query("delete from weft.contacts where id = $1", [cliente]);
  });
});

describe("contacts at the disk cap", () => {
  it("refuse a new contact and a new note once the cap is reached, before anything runs, while every read goes on", async () => {
    await admin.query(
      "select weft.record_disk_measurement(0, 0, $1, 0, 0, $2, $3)",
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
