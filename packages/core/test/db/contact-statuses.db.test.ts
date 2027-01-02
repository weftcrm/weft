// SPDX-License-Identifier: AGPL-3.0-only

// Contact status against a real database (slice S15): the statuses of a
// company with their fixed type, sub-statuses, positions and colours; the
// status of each contact and its history with the actor; who reads and who
// changes it, role by role on the fixture, by the scope and site rules of
// every change of a contact; the core action that makes a contact a customer
// (D7), which goes by the type and never by the label; and the owner's changes
// of the statuses.
//
// Every read and every change for a person runs as weft_business and proves
// that person's session first. Sessions are opened by the admin
// (openFullSession), since signing in is not under test here. Only fictional
// people and businesses of "Bottega Esempio" appear, and email addresses use
// example.test.
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadShippedMigrations, migrate } from "../../src/admin.ts";
import {
  ActionDeniedError,
  ActionFailedError,
  addContactNote,
  BUSINESS_ROLE,
  CONTACT_BECAME_CUSTOMER_REF,
  CONTACT_STATUS_CHANGED_REF,
  CONTACT_STATUS_COLOURS,
  CONTACT_STATUS_CREATED_REF,
  CONTACT_STATUS_EDITED_REF,
  CONTACT_STATUS_LIMITS,
  CONTACT_STATUS_MOVED_REF,
  CONTACT_STATUS_TYPES,
  type ContactStatus,
  ContactStatusInputError,
  contactStatusIdFromSeed,
  createContact,
  createContactStatus,
  createCustomRole,
  createOwner,
  createPerson,
  createSite,
  deactivatePerson,
  editContactStatus,
  issueInstallCode,
  JOBS_ROLE,
  MIGRATOR_ROLE,
  managesContactStatuses,
  markContactCustomer,
  moveContactStatus,
  performAction,
  previewContactReport,
  READY_CONTACT_STATUSES,
  RUNTIME_ROLE,
  readContactDirectory,
  readContactPage,
  readContactReport,
  readContactStatus,
  readContactStatuses,
  readContacts,
  readRoles,
  setContactStatus,
  setPersonRoles,
  setPersonSites,
  statusCreation,
  statusLabel,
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
const contacts: Record<"anna" | "paolo", string> = { anna: "", paolo: "" };
/** The ready statuses of the fixture company, by key. */
const ready: Record<(typeof READY_CONTACT_STATUSES)[number], string> = {
  new: "",
  in_contact: "",
  customer: "",
  lost: "",
};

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

/** Runs `sql` as the migrator, in a transaction of the fixture company. */
async function asMigrator<Row extends pg.QueryResultRow>(sql: string, values: unknown[] = []) {
  return withCompany(migrator, COMPANY, (client) => client.query<Row>(sql, values));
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

/** The status of `contact`, read by the admin. */
async function statusOf(contact: string): Promise<string> {
  const result = await admin.query<{ status_id: string }>(
    "select status_id from weft.contacts where id = $1",
    [contact],
  );
  return result.rows[0]?.status_id as string;
}

/** The history of `contact`, oldest first, read by the admin. */
async function historyOf(
  contact: string,
): Promise<{ from: string; to: string; by: string; call: string }[]> {
  const result = await admin.query<{ from: string; to: string; by: string; call: string }>(
    `select from_status as "from", to_status as "to", changed_by as "by", call_id as "call"
       from weft.contact_status_changes where contact_id = $1 order by changed_at, id`,
    [contact],
  );
  return result.rows;
}

/** The statuses of the company as Marco reads them. */
function statuses(): Promise<ContactStatus[]> {
  return readContactStatuses(business, COMPANY, people.marco);
}

/** `who` sets the status of `contact` straight through the registry: what the database alone decides. */
function setThroughRegistry(who: WebActor, contact: string, status: string): Promise<unknown> {
  return performAction(business, {
    companyId: COMPANY,
    actor: who,
    via: "web",
    action: CONTACT_STATUS_CHANGED_REF,
    target: { kind: "contact", id: contact },
    input: { statusId: status },
  });
}

/** Marco creates a status straight through the registry with `input`, on the id its seed gives. */
function createThroughRegistry(input: Record<string, unknown>, target?: string): Promise<unknown> {
  const seed = randomUUID();
  return performAction(business, {
    companyId: COMPANY,
    actor: people.marco,
    via: "web",
    action: CONTACT_STATUS_CREATED_REF,
    target: { kind: "contact_status", id: target ?? contactStatusIdFromSeed(seed) },
    input: { seed, type: null, parentId: null, label: "Forzato", colour: "red", ...input },
  });
}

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
  people.bruno = await newPerson("Bruno", "bruno@example.test", ["warehouse"], [sites.milano]);
  people.carla = await newPerson("Carla", "carla@example.test", ["read_only"], [sites.milano]);
  for (const status of await statuses()) {
    if (status.readyKey !== null) ready[status.readyKey] = status.id;
  }
  contacts.paolo = await createContact(business, COMPANY, people.luca, {
    kind: "person",
    name: "Paolo Bianchi",
    siteId: sites.torino,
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

it("checks the company of both contacts and shares independently of row security", async () => {
  const other = randomUUID();
  const foreign = randomUUID();
  await admin.query("begin");
  try {
    await admin.query("drop index weft.companies_one_company");
    await admin.query("insert into weft.companies(id,name) values ($1,'Other')", [other]);
    await admin.query("insert into weft.sites(company_id,name) values ($1,'Other')", [other]);
    await admin.query(
      `insert into weft.contacts(company_id,id,kind,name,site_id,assignee,created_by,status_id)
       select $1,$3,'person','Other',s.id,$2,$2,t.id
         from weft.sites s join weft.contact_statuses t using(company_id)
        where s.company_id=$1 and t.ready_key='new'`,
      [other, people.giulia.id, foreign],
    );
    // Each share points at a record ID that exists only in the opposite company.
    await admin.query(
      `insert into weft.record_shares(company_id,resource,record_id,user_id)
       values ($1,'contact',$2,$3),($4,'contact',$5,$3)`,
      [other, contacts.paolo, people.giulia.id, COMPANY, foreign],
    );
    // Let the function see both companies only in this rolled-back transaction.
    await admin.query("alter table weft.contacts no force row level security");
    await admin.query("alter table weft.record_shares no force row level security");
    await admin.query("set local role weft_business");
    await admin.query("select set_config('weft.company_id',$1,true)", [COMPANY]);
    await admin.query("select weft.prove_session($1)", [people.giulia.credential.session]);
    expect((await admin.query("select * from weft.contact_status_counts()")).rows).toEqual([]);
    expect((await admin.query("select * from weft.contact_counts('site',null,null)")).rows).toEqual(
      [],
    );
  } finally {
    await admin.query("rollback");
  }
});

it("matches every readable directory status across sites, shares, merges and erasure", async () => {
  const dual = await newPerson(
    "Ada",
    "ada@example.test",
    ["site_manager", "sales"],
    [sites.milano],
  );
  const none = await newPerson("Eva", "eva@example.test", [], [sites.milano]);
  const unshared = await newPerson("Leo", "leo@example.test", ["sales"], [sites.milano]);
  roles.editor = await createCustomRole(business, COMPANY, people.marco, {
    name: "Status editor",
    required: false,
    bundles: [{ resource: "contact", operation: "update", fields: ["status"], scope: "all" }],
  });
  const editor = await newPerson("Ivo", "ivo@example.test", ["editor"], [sites.milano]);
  const singleSiteOwner = await newPerson("Emi", "emi@example.test", ["owner"], [sites.milano]);
  const mixed = await newPerson(
    "Nino",
    "nino@example.test",
    ["warehouse", "sales"],
    [sites.milano],
  );
  const viewers = {
    singleSiteOwner,
    mixed,
    editor,
    unshared,
    owner: people.marco,
    site_manager: people.sara,
    sales: people.giulia,
    warehouse: people.bruno,
    read_only: people.carla,
    dual,
    none,
  };
  const report = { source: "contacts", groupBy: "status", measure: "count" };
  const local = randomUUID();
  const away = randomUUID();
  const merged = randomUUID();
  const erased = randomUUID();
  const ids = [local, away, merged, erased];
  try {
    // A field with the same name on another resource must not grant contact access.
    await admin.query(
      "insert into weft_meta.resource_fields(resource,field) values ('site','status')",
    );
    await admin.query(
      `insert into weft.role_grants(company_id,role_id,resource,operation,fields,scope)
       values ($1,$2,'site','read','{status}','all')`,
      [COMPANY, roles.editor],
    );
    await admin.query(
      `insert into weft.contacts(company_id,id,kind,name,site_id,assignee,created_by,status_id,merged_into,erased_at)
       select $1,id,'person','Example',case when id=$3 then $4::uuid else $5::uuid end,
              $6,$6,$7,case when id=$8 then $9::uuid end,case when id=$10 then now() end
         from unnest($2::uuid[]) id`,
      [
        COMPANY,
        ids,
        away,
        sites.torino,
        sites.milano,
        people.giulia.id,
        ready.lost,
        merged,
        contacts.paolo,
        erased,
      ],
    );
    // Paolo is shared outside Milano, but only an own grant can use the share.
    // The local share overlaps a site grant. A site share with the away ID is unrelated.
    await admin.query(
      `insert into weft.record_shares(company_id,resource,record_id,user_id)
       values ($1,'contact',$2,$3),($1,'contact',$2,$4),($1,'contact',$5,$4),
              ($1,'contact',$2,$6),($1,'site',$7,$3),($1,'contact',$2,$8)`,
      [COMPANY, contacts.paolo, people.giulia.id, dual.id, local, people.sara.id, away, mixed.id],
    );
    for (const [role, viewer] of Object.entries(viewers)) {
      const directory = await readContactDirectory(business, COMPANY, viewer, {}, false);
      expect(directory.next).toBeNull();
      const canRead = !["editor", "none"].includes(role);
      const canReadStatus = canRead && role !== "warehouse";
      const r1 = await asViewerQuery(
        viewer,
        "select * from weft.contact_status_counts() order by status_id",
        [],
      );
      if (canReadStatus) {
        expect(await readContactReport(business, COMPANY, viewer, report), role).toEqual(
          r1.map(({ status_id, contacts }) => ({ statusId: status_id, count: Number(contacts) })),
        );
      }
      for (const groupBy of ["site", "status"]) {
        for (const filter of [
          undefined,
          { site: sites.milano },
          { site: sites.torino },
          { status: ready.lost },
          { site: sites.milano, status: ready.lost },
          { site: randomUUID() },
        ]) {
          const definition = { ...report, groupBy, ...(filter ? { filter } : {}) };
          const usesStatus = groupBy === "status" || filter?.status !== undefined;
          if (!canRead || (usesStatus && !canReadStatus)) {
            for (const read of [previewContactReport, readContactReport]) {
              await expect(read(business, COMPANY, viewer, definition), role).rejects.toThrow(
                new TypeError("Invalid contact report"),
              );
            }
            continue;
          }
          const visible = directory.rows.filter(
            (row) =>
              (!usesStatus || row.statusId !== null) &&
              (!filter?.site || row.siteId === filter.site) &&
              (!filter?.status || row.statusId === filter.status),
          );
          const expected = new Map<string, number>();
          for (const row of visible) {
            const id = groupBy === "site" ? row.siteId : row.statusId;
            if (id) expected.set(id, (expected.get(id) ?? 0) + 1);
          }
          const groups = [...expected]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([id, count]) => ({ [groupBy === "site" ? "siteId" : "statusId"]: id, count }));
          const result = await previewContactReport(business, COMPANY, viewer, definition);
          expect(result, role).toEqual({ groups, total: visible.length });
          expect(result.total, role).toBe(result.groups.reduce((n, g) => n + g.count, 0));
          if (usesStatus && !filter?.site) {
            expect(result.total, role).toBe(
              r1.reduce(
                (n, row) =>
                  n +
                  (!filter?.status || row.status_id === filter.status ? Number(row.contacts) : 0),
                0,
              ),
            );
          }
        }
      }
      if (role === "mixed") {
        expect(directory.rows).toHaveLength(2);
        expect(directory.rows.filter((row) => row.statusId)).toHaveLength(1);
      }
      if (role === "sales" || role === "dual") {
        expect(directory.rows.map((row) => row.id).sort()).toEqual([local, contacts.paolo].sort());
      }
    }
    await setPersonRoles(business, COMPANY, people.marco, mixed.id, [roles.warehouse as string]);
    await expect(previewContactReport(business, COMPANY, mixed, report)).rejects.toThrow(
      "Invalid contact report",
    );
  } finally {
    await admin.query("delete from weft.role_grants where role_id=$1 and resource='site'", [
      roles.editor,
    ]);
    await admin.query(
      "delete from weft_meta.resource_fields where resource='site' and field='status'",
    );
    await admin.query("delete from weft.record_shares where record_id=any($1::uuid[])", [
      [local, contacts.paolo, away],
    ]);
    await admin.query("delete from weft.contacts where id=any($1::uuid[])", [ids]);
  }
});

it("applies the group limit only after visibility and filters, without partial totals", async () => {
  const definition = { source: "contacts", groupBy: "site", measure: "count" };
  const ids = Array.from({ length: 501 }, () => randomUUID());
  try {
    await admin.query(
      `insert into weft.sites(company_id,id,name)
       select $1,id,'Example ' || id from unnest($2::uuid[]) id`,
      [COMPANY, ids],
    );
    await admin.query(
      `insert into weft.contacts(company_id,id,kind,name,site_id,assignee,created_by,status_id)
       select $1,gen_random_uuid(),'person','Example',id,$3,$3,case when id=$4 then $5::uuid else $6::uuid end
       from unnest($2::uuid[]) id`,
      [COMPANY, ids, people.marco.id, ids[0], ready.new, ready.lost],
    );
    for (const read of [readContactReport, previewContactReport]) {
      await expect(read(business, COMPANY, people.marco, definition)).rejects.toThrow(
        new RangeError("Too many groups. Narrow the filter."),
      );
    }
    const exact = await previewContactReport(business, COMPANY, people.marco, {
      ...definition,
      filter: { status: ready.lost },
    });
    expect(exact.groups).toHaveLength(500);
    expect(exact.total).toBe(500);
    for (const who of [people.sara, people.giulia, people.bruno]) {
      for (const site of [ids[0], randomUUID()]) {
        expect(
          await previewContactReport(business, COMPANY, who, { ...definition, filter: { site } }),
        ).toEqual({ groups: [], total: 0 });
      }
      expect(await previewContactReport(business, COMPANY, who, definition)).toEqual({
        groups: [],
        total: 0,
      });
    }
  } finally {
    await admin.query("delete from weft.contacts where site_id=any($1::uuid[])", [ids]);
    await admin.query("delete from weft.sites where id=any($1::uuid[])", [ids]);
  }
});

describe("contact status demo", () => {
  it("Giulia adds Anna, who starts as New, and moves her to In contact; the history keeps who did it; Luca can neither see nor change it", async () => {
    contacts.anna = await createContact(business, COMPANY, people.giulia, {
      kind: "person",
      name: "Anna",
      email: "anna@example.test",
      siteId: sites.milano,
    });
    const start = await readContactStatus(business, COMPANY, people.giulia, contacts.anna);
    expect(start).toEqual({ statusId: ready.new, canSet: true, history: [] });

    const changed = await setContactStatus(
      business,
      COMPANY,
      people.giulia,
      contacts.anna,
      ready.in_contact,
    );
    expect(changed).toBe(true);
    const after = await readContactStatus(business, COMPANY, people.giulia, contacts.anna);
    expect(after).toMatchObject({
      statusId: ready.in_contact,
      canSet: true,
      history: [
        {
          fromStatusId: ready.new,
          toStatusId: ready.in_contact,
          changedById: people.giulia.id,
          changedByName: "Giulia",
          changedAt: expect.any(Date),
        },
      ],
    });
    const facts = await factsOf(CONTACT_STATUS_CHANGED_REF, contacts.anna);
    expect(facts).toEqual([{ outcome: "succeeded", actor_name: people.giulia.id, body: null }]);
    const history = await historyOf(contacts.anna);
    expect(history).toHaveLength(1);
    const callIds = await admin.query<{ id: string }>(
      `select id from weft.audit_facts
        where action_id = 'core.contact.status_changed' and target_id = $1`,
      [contacts.anna],
    );
    expect(history[0]?.call).toBe(callIds.rows[0]?.id);

    // Luca, sales at Torino: nothing to read, and his change is refused as
    // the change of a contact that does not exist is, with no fact.
    expect(await readContactStatus(business, COMPANY, people.luca, contacts.anna)).toBeNull();
    const before = await factCount(people.luca);
    for (const target of [contacts.anna, randomUUID()]) {
      const denied = await setContactStatus(
        business,
        COMPANY,
        people.luca,
        target,
        ready.lost,
      ).catch((caught: unknown) => caught);
      expect(denied).toBeInstanceOf(ActionDeniedError);
      expect((denied as ActionDeniedError).reason).toBe("database");
    }
    expect(await factCount(people.luca)).toBe(before);
    expect(await statusOf(contacts.anna)).toBe(ready.in_contact);
  });

  it("records nothing when the contact has that status already", async () => {
    const before = await historyOf(contacts.anna);
    expect(
      await setContactStatus(business, COMPANY, people.giulia, contacts.anna, ready.in_contact),
    ).toBe(false);
    expect(await historyOf(contacts.anna)).toEqual(before);
  });
});

describe("contact status tables", () => {
  it("keep the statuses and the history under forced row-level security: another company, or none, sees no row", async () => {
    for (const table of ["contact_statuses", "contact_status_changes"]) {
      const flags = await admin.query<{ enabled: boolean; forced: boolean }>(
        `select relrowsecurity as enabled, relforcerowsecurity as forced
           from pg_class where oid = $1::regclass`,
        [`weft.${table}`],
      );
      expect(flags.rows[0], table).toEqual({ enabled: true, forced: true });
      const other = await withCompany(migrator, randomUUID(), (client) =>
        client.query(`select * from weft.${table}`),
      );
      expect(other.rowCount, table).toBe(0);
      const mine = await asMigrator(`select * from weft.${table}`);
      expect(mine.rowCount, table).toBeGreaterThan(0);
    }
  });

  it("are out of reach of the runtime, jobs and business roles: no read, no write, no internal function", async () => {
    for (const pool of [runtime, jobs, business]) {
      for (const sql of [
        "select * from weft.contact_statuses",
        "select * from weft.contact_status_changes",
        "update weft.contact_statuses set label = 'x'",
        "select weft.first_open_contact_status(gen_random_uuid())",
        "select weft.seed_contact_statuses(gen_random_uuid())",
        "select weft.contact_status_move_to(null, null, null, null, null)",
      ]) {
        const refused = await withCompany(pool, COMPANY, (client) => client.query(sql)).catch(
          (caught: unknown) => caught,
        );
        expect(errorCode(refused), sql).toBe("42501");
      }
    }
  });

  it("hold the types, the colours and the ready statuses of the interface, in their order", async () => {
    const types = await admin.query<{ type: string }>(
      "select type from weft_meta.contact_status_types order by position",
    );
    expect(types.rows.map((row) => row.type)).toEqual([...CONTACT_STATUS_TYPES]);
    const colours = await admin.query<{ colour: string }>(
      "select colour from weft_meta.contact_status_colours order by position",
    );
    expect(colours.rows.map((row) => row.colour)).toEqual([...CONTACT_STATUS_COLOURS]);
    const readyRows = await admin.query<{ key: string; type: string }>(
      "select status_key as key, type from weft_meta.ready_contact_statuses order by position",
    );
    expect(readyRows.rows).toEqual([
      { key: "new", type: "open" },
      { key: "in_contact", type: "open" },
      { key: "customer", type: "customer" },
      { key: "lost", type: "lost" },
    ]);
    expect(readyRows.rows.map((row) => row.key)).toEqual([...READY_CONTACT_STATUSES]);
  });

  it("give a new company the ready statuses, and its new contacts the first open one", async () => {
    // The fixture company was added after the migrations ran (one company per database).
    const keys = await asMigrator<{ ready_key: string; type: string; position: number }>(
      `select ready_key, type, position from weft.contact_statuses
        where parent_id is null and ready_key is not null order by position`,
    );
    expect(keys.rows).toEqual([
      { ready_key: "new", type: "open", position: 1 },
      { ready_key: "in_contact", type: "open", position: 2 },
      { ready_key: "customer", type: "customer", position: 3 },
      { ready_key: "lost", type: "lost", position: 4 },
    ]);
    expect(await statusOf(contacts.paolo)).toBe(ready.new);
  });

  it("keep the type, the parent and the key of a status, whoever writes the row", async () => {
    for (const change of ["type = 'lost'", "parent_id = gen_random_uuid()", "ready_key = 'lost'"]) {
      const refused = await asMigrator(`update weft.contact_statuses set ${change} where id = $1`, [
        ready.customer,
      ]).catch((caught: unknown) => caught);
      expect(errorCode(refused), change).toBe("23514");
    }
    // A sub-status has the type of its parent, which is of the first level.
    const wrongType = await asMigrator(
      `insert into weft.contact_statuses (company_id, id, parent_id, type, label, colour, position)
       values ($1, gen_random_uuid(), $2, 'open', 'Sbagliato', 'red', 1)`,
      [COMPANY, ready.lost],
    ).catch((caught: unknown) => caught);
    expect(errorCode(wrongType)).toBe("23503");
  });
});

describe("contacts created before the statuses", () => {
  // Shared-runner CI duration reached 4462 ms, including database creation.
  it("start at the first open status of their company once migration 0016 runs, and their roles gain the field", async () => {
    const older = await createTestDatabase({ migrate: false });
    try {
      const shipped = await loadShippedMigrations();
      const at = shipped.findIndex((migration) => migration.name === "0016_contact_statuses");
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
         values ($1, $2, 'person', 'Anna', $3, $4, $4)`,
        [company, contact, site, person],
      );
      await migrate(runner, shipped);
      const found = await owner.query<{ ready_key: string; type: string }>(
        `select s.ready_key, s.type from weft.contacts c
           join weft.contact_statuses s on s.id = c.status_id where c.id = $1`,
        [contact],
      );
      expect(found.rows).toEqual([{ ready_key: "new", type: "open" }]);
      const grants = await owner.query<{ key: string; has: boolean }>(
        `select r.ready_key as key, 'status' = any (g.fields) as has
           from weft.role_grants g join weft.roles r on r.id = g.role_id
          where g.company_id = $1 and g.resource = 'contact' and g.operation = 'update'
          order by r.ready_key`,
        [company],
      );
      expect(grants.rows).toEqual([
        { key: "owner", has: true },
        { key: "sales", has: true },
        { key: "site_manager", has: true },
      ]);
      const manage = await owner.query<{ key: string; operation: string }>(
        `select r.ready_key as key, g.operation
           from weft.role_grants g join weft.roles r on r.id = g.role_id
          where g.company_id = $1 and g.resource = 'contact_status'
          order by r.ready_key, g.operation`,
        [company],
      );
      expect(manage.rows).toEqual([
        { key: "owner", operation: "create" },
        { key: "owner", operation: "read" },
        { key: "owner", operation: "update" },
      ]);
    } finally {
      await older.drop();
    }
  }, 15_000);
});

describe("who reads and changes the status", () => {
  it("is decided per role on the fixture: the owner, the site manager and the salesperson change it; read only reads it; the warehouse does not see it", async () => {
    const seen: Record<string, unknown> = {};
    for (const [name, who] of Object.entries(people)) {
      const view = await readContactStatus(business, COMPANY, who, contacts.anna);
      seen[name] = view === null ? null : { canSet: view.canSet };
    }
    expect(seen).toEqual({
      marco: { canSet: true },
      giulia: { canSet: true },
      luca: null,
      sara: { canSet: true },
      bruno: null,
      carla: { canSet: false },
    });
    // The warehouse sees Anna in the list without her status, and no filter
    // by status finds her for them.
    const bruno = await readContacts(business, COMPANY, people.bruno, { search: "anna" });
    expect(bruno.map((row) => ({ name: row.name, status: row.statusId }))).toEqual([
      { name: "Anna", status: null },
    ]);
    expect(bruno[0]?.hidden).toContain("status");
    expect(
      await readContacts(business, COMPANY, people.bruno, { statusId: ready.in_contact }),
    ).toEqual([]);

    // Carla reads it and may not change it: refused before anything runs, no fact.
    const before = await factCount(people.carla);
    const denied = await setContactStatus(
      business,
      COMPANY,
      people.carla,
      contacts.anna,
      ready.lost,
    ).catch((caught: unknown) => caught);
    expect(denied).toBeInstanceOf(ActionDeniedError);
    expect(await factCount(people.carla)).toBe(before);

    // Sara, site manager at Milano, changes it; the history names her.
    await setContactStatus(business, COMPANY, people.sara, contacts.anna, ready.new);
    await setContactStatus(business, COMPANY, people.sara, contacts.anna, ready.in_contact);
    const history = await historyOf(contacts.anna);
    expect(history.slice(-2).map((row) => row.by)).toEqual([people.sara.id, people.sara.id]);
  });

  it("counts only visible statuses across all contact pages", async () => {
    const report = { source: "contacts", groupBy: "status", measure: "count" };
    const counts = (viewer: WebActor) => readContactReport(business, COMPANY, viewer, report);
    const third = await createContact(business, COMPANY, people.marco, {
      kind: "person",
      name: "Rosa",
      siteId: sites.milano,
    });
    try {
      const page = await readContactPage(business, COMPANY, people.marco, { limit: 1 });
      expect(page.rows).toHaveLength(1);
      expect(page.next).not.toBeNull();
      const own = [{ statusId: ready.in_contact, count: 1 }];
      expect(await counts(people.marco)).toEqual(
        [...own, { statusId: ready.new, count: 2 }].sort((a, b) =>
          a.statusId.localeCompare(b.statusId),
        ),
      );
      expect(await counts(people.giulia)).toEqual(own);
      await expect(counts(people.bruno)).rejects.toThrow("Invalid contact report");
      await setContactStatus(business, COMPANY, people.marco, third, ready.lost);
      expect(await counts(people.giulia)).toEqual(own);
      await expect(counts(people.bruno)).rejects.toThrow("Invalid contact report");
      await expect(
        readContactReport(business, COMPANY, people.giulia, {
          ...report,
          filter: { unknown: ready.lost },
        }),
      ).rejects.toThrow("Invalid contact report");
    } finally {
      await admin.query("delete from weft.contacts where id = $1", [third]);
    }
  });

  it("follows the sites of a salesperson: moved to another site, she no longer changes the status of the contacts assigned to her at the old one", async () => {
    const olga = await newPerson("Olga", "olga@example.test", ["sales"], [sites.milano]);
    const cliente = await createContact(business, COMPANY, olga, {
      kind: "person",
      name: "Cliente di Olga",
      siteId: sites.milano,
    });
    expect(await setContactStatus(business, COMPANY, olga, cliente, ready.in_contact)).toBe(true);
    for (const moved of [[sites.torino], []]) {
      await setPersonSites(business, COMPANY, people.marco, olga.id, moved);
      const where = moved.length === 0 ? "no site" : "Torino";
      expect(await readContactStatus(business, COMPANY, olga, cliente), where).toBeNull();
      const before = await factCount(olga);
      for (const attempt of [
        () => setContactStatus(business, COMPANY, olga, cliente, ready.lost),
        () => markContactCustomer(business, COMPANY, olga, cliente),
      ]) {
        const denied = await attempt().catch((caught: unknown) => caught);
        expect(denied, where).toBeInstanceOf(ActionDeniedError);
      }
      expect(await factCount(olga), where).toBe(before);
    }
    expect(await statusOf(cliente)).toBe(ready.in_contact);
    // Who reaches the contact by its site still changes it.
    expect(await setContactStatus(business, COMPANY, people.sara, cliente, ready.lost)).toBe(true);
    await admin.query("delete from weft.contacts where id = $1", [cliente]);
  });

  it("refuses a status that is not one of the company's before the call, and the database refuses it too", async () => {
    const before = await factCount(people.giulia);
    const unknown = await setContactStatus(
      business,
      COMPANY,
      people.giulia,
      contacts.anna,
      randomUUID(),
    ).catch((caught: unknown) => caught);
    expect(unknown).toBeInstanceOf(ContactStatusInputError);
    expect((unknown as ContactStatusInputError).problem).toBe("status");
    expect(await factCount(people.giulia)).toBe(before);
    const forced = await setThroughRegistry(people.giulia, contacts.anna, randomUUID()).catch(
      (caught: unknown) => caught,
    );
    expect(forced).toBeInstanceOf(ActionFailedError);
    expect(causeCode(forced)).toBe("P0002");
    expect(await statusOf(contacts.anna)).toBe(ready.in_contact);
  });

  it("is denied as any other call to a session that ends before the database is asked: no change, no fact, no raw error", async () => {
    const dora = await newPerson("Dora", "dora@example.test", ["sales"], [sites.milano]);
    const hers = await createContact(business, COMPANY, dora, {
      kind: "person",
      name: "Cliente di Dora",
      siteId: sites.milano,
    });
    const before = await factCount(dora);
    await deactivatePerson(business, COMPANY, people.marco, dora.id);
    for (const attempt of [
      () => setContactStatus(business, COMPANY, dora, hers, ready.lost),
      () => markContactCustomer(business, COMPANY, dora, hers),
    ]) {
      const ended = await attempt().catch((caught: unknown) => caught);
      expect(ended).toBeInstanceOf(ActionDeniedError);
      expect((ended as ActionDeniedError).reason).toBe("database");
      expect(errorCode(ended)).toBeUndefined();
    }
    expect(await factCount(dora)).toBe(before);
    expect(await statusOf(hers)).toBe(ready.new);
    await admin.query("delete from weft.contacts where id = $1", [hers]);
  });
});

describe("a contact becomes a customer", () => {
  it("moves to the first status of type customer, by type and never by label, once: a second call changes nothing", async () => {
    // Marco renames the ready "customer" status: the type stays.
    await editContactStatus(business, COMPANY, people.marco, ready.customer, {
      label: "Cliente fedele",
      colour: "green",
    });
    const renamed = (await statuses()).find((status) => status.id === ready.customer);
    expect(renamed).toMatchObject({
      type: "customer",
      label: "Cliente fedele",
      readyKey: "customer",
    });

    const moved = await markContactCustomer(business, COMPANY, people.giulia, contacts.anna);
    expect(moved).toBe(ready.customer);
    expect(await statusOf(contacts.anna)).toBe(ready.customer);
    const history = await historyOf(contacts.anna);
    expect(history.at(-1)).toMatchObject({
      from: ready.in_contact,
      to: ready.customer,
      by: people.giulia.id,
    });
    expect(await factsOf(CONTACT_BECAME_CUSTOMER_REF, contacts.anna)).toEqual([
      { outcome: "succeeded", actor_name: people.giulia.id, body: null },
    ]);

    const again = await markContactCustomer(business, COMPANY, people.giulia, contacts.anna);
    expect(again).toBeNull();
    expect(await historyOf(contacts.anna)).toEqual(history);
    expect(await factsOf(CONTACT_BECAME_CUSTOMER_REF, contacts.anna)).toHaveLength(2);
  });

  it("leaves a contact at a sub-status of type customer where it is", async () => {
    const abituale = await createContactStatus(business, COMPANY, people.marco, {
      parentId: ready.customer,
      label: "Abituale",
      colour: "teal",
    });
    await setContactStatus(business, COMPANY, people.giulia, contacts.anna, abituale);
    expect(await markContactCustomer(business, COMPANY, people.giulia, contacts.anna)).toBeNull();
    expect(await statusOf(contacts.anna)).toBe(abituale);
    // A filter by the customer status takes its sub-statuses.
    const found = await readContacts(business, COMPANY, people.giulia, {
      statusId: ready.customer,
    });
    expect(found.map((row) => row.name)).toEqual(["Anna"]);
    expect(await readContacts(business, COMPANY, people.giulia, { statusId: ready.new })).toEqual(
      [],
    );
    await setContactStatus(business, COMPANY, people.giulia, contacts.anna, ready.customer);
  });

  it("is denied, with no fact, to who may not change the status of that contact", async () => {
    for (const who of [people.luca, people.carla, people.bruno]) {
      const before = await factCount(who);
      const denied = await markContactCustomer(business, COMPANY, who, contacts.anna).catch(
        (caught: unknown) => caught,
      );
      expect(denied).toBeInstanceOf(ActionDeniedError);
      expect(await factCount(who)).toBe(before);
    }
  });
});

describe("the statuses of the company", () => {
  it("are read by every person with a full session, first level by position with each one's sub-statuses after it", async () => {
    const list = await readContactStatuses(business, COMPANY, people.bruno);
    expect(list.map((status) => status.readyKey ?? status.label)).toEqual([
      "new",
      "in_contact",
      "customer",
      "Abituale",
      "lost",
    ]);
    expect(list.find((status) => status.label === "Abituale")).toMatchObject({
      parentId: ready.customer,
      type: "customer",
      position: 1,
    });
  });

  it("are managed by the owner only: the others are denied before anything runs, with no fact", async () => {
    expect(await managesContactStatuses(business, COMPANY, people.marco)).toBe(true);
    for (const who of [people.sara, people.giulia, people.carla]) {
      expect(await managesContactStatuses(business, COMPANY, who)).toBe(false);
      const before = await factCount(who);
      for (const attempt of [
        () =>
          createContactStatus(business, COMPANY, who, { type: "lost", label: "X", colour: "red" }),
        () => editContactStatus(business, COMPANY, who, ready.lost, { label: "X", colour: "red" }),
        () => moveContactStatus(business, COMPANY, who, ready.lost, "up"),
      ]) {
        const denied = await attempt().catch((caught: unknown) => caught);
        expect(denied).toBeInstanceOf(ActionDeniedError);
      }
      expect(await factCount(who)).toBe(before);
    }
  });

  it("gain a sub-status of the type of its parent, which is a status of the first level", async () => {
    const troppoCaro = await createContactStatus(business, COMPANY, people.marco, {
      parentId: ready.lost,
      label: "  Troppo\tcaro ",
      colour: "red",
    });
    const added = (await statuses()).find((status) => status.id === troppoCaro);
    expect(added).toMatchObject({ type: "lost", label: "Troppo caro", parentId: ready.lost });
    expect(await factsOf(CONTACT_STATUS_CREATED_REF, troppoCaro)).toEqual([
      { outcome: "succeeded", actor_name: people.marco.id, body: null },
    ]);
    // A sub-status of a sub-status, or of a status that is not the company's: no call.
    for (const parentId of [troppoCaro, randomUUID()]) {
      const refused = await createContactStatus(business, COMPANY, people.marco, {
        parentId,
        label: "Più giù",
        colour: "red",
      }).catch((caught: unknown) => caught);
      expect((refused as ContactStatusInputError).problem).toBe("parent");
    }
    // The database refuses the same through the registry, and a type that is not its parent's.
    for (const [input, code] of [
      [{ parentId: troppoCaro }, "P0002"],
      [{ parentId: ready.lost, type: "open" }, "22023"],
      [{ type: "won" }, "22023"],
    ] as const) {
      const forced = await createThroughRegistry(input).catch((caught: unknown) => caught);
      expect(forced).toBeInstanceOf(ActionFailedError);
      expect(causeCode(forced)).toBe(code);
    }
  });

  it("take only the id the database derives from the seed: an id of another status is refused as any other", async () => {
    for (const target of [ready.lost, randomUUID()]) {
      const forced = await createThroughRegistry({ type: "open", label: "Mirato" }, target).catch(
        (caught: unknown) => caught,
      );
      expect(forced).toBeInstanceOf(ActionFailedError);
      expect(causeCode(forced)).toBe("42501");
    }
    expect((await statuses()).some((status) => status.label === "Mirato")).toBe(false);
  });

  it("are renamed and recoloured without their type changing; the fact keeps what it replaced; a ready one gets its name back", async () => {
    await editContactStatus(business, COMPANY, people.marco, ready.in_contact, {
      label: "Contattato",
      colour: "amber",
    });
    let found = (await statuses()).find((status) => status.id === ready.in_contact);
    expect(found).toMatchObject({ type: "open", label: "Contattato", colour: "amber" });
    await editContactStatus(business, COMPANY, people.marco, ready.in_contact, {
      label: "",
      colour: "teal",
    });
    found = (await statuses()).find((status) => status.id === ready.in_contact);
    expect(found).toMatchObject({
      type: "open",
      label: null,
      colour: "teal",
      readyKey: "in_contact",
    });
    expect(
      (await factsOf(CONTACT_STATUS_EDITED_REF, ready.in_contact)).map((fact) => fact.body),
    ).toEqual([{ previous: ["", "teal"] }, { previous: ["Contattato", "amber"] }]);
    // A status the company added keeps a label of its own.
    const added = (await statuses()).find((status) => status.label === "Troppo caro");
    const blank = await editContactStatus(business, COMPANY, people.marco, added?.id as string, {
      label: " \u0007 ",
      colour: "red",
    }).catch((caught: unknown) => caught);
    expect((blank as ContactStatusInputError).problem).toBe("label");
    const forced = await performAction(business, {
      companyId: COMPANY,
      actor: people.marco,
      via: "web",
      action: CONTACT_STATUS_EDITED_REF,
      target: { kind: "contact_status", id: added?.id as string },
      input: { label: null, colour: "red" },
    }).catch((caught: unknown) => caught);
    expect(causeCode(forced)).toBe("23514");
  });

  it("count a label in characters the same way in core and in the database, and keep no control character: it becomes a space in both", async () => {
    const longest = "🪑".repeat(CONTACT_STATUS_LIMITS.label);
    const id = await createContactStatus(business, COMPANY, people.marco, {
      type: "open",
      label: longest,
      colour: "violet",
    });
    expect((await statuses()).find((status) => status.id === id)?.label).toBe(longest);
    expect(() =>
      statusCreation({ type: "open", label: `${longest}x`, colour: "violet" }, []),
    ).toThrow(ContactStatusInputError);
    const forced = await createThroughRegistry({ type: "open", label: `${longest}x` }).catch(
      (caught: unknown) => caught,
    );
    expect(causeCode(forced)).toBe("23514");
    // A control character becomes a space, in the database as in the form.
    const seed = randomUUID();
    await performAction(business, {
      companyId: COMPANY,
      actor: people.marco,
      via: "web",
      action: CONTACT_STATUS_CREATED_REF,
      target: { kind: "contact_status", id: contactStatusIdFromSeed(seed) },
      input: { seed, type: "open", parentId: null, label: "Con\u0007campanello", colour: "red" },
    });
    const bell = (await statuses()).find((status) => status.id === contactStatusIdFromSeed(seed));
    expect(bell?.label).toBe("Con campanello");
    expect(bell?.label).toBe(statusLabel("Con\u0007campanello"));
  });

  it("move up and down among their siblings only", async () => {
    const order = async () =>
      (await statuses())
        .filter((status) => status.parentId === null)
        .map((status) => status.readyKey ?? status.label);
    const before = await order();
    expect(before.slice(0, 4)).toEqual(["new", "in_contact", "customer", "lost"]);
    expect(await moveContactStatus(business, COMPANY, people.marco, ready.in_contact, "up")).toBe(
      true,
    );
    expect((await order()).slice(0, 2)).toEqual(["in_contact", "new"]);
    expect(await moveContactStatus(business, COMPANY, people.marco, ready.in_contact, "up")).toBe(
      false,
    );
    // The first open status is the one new contacts start at.
    const fresh = await createContact(business, COMPANY, people.giulia, {
      kind: "person",
      name: "Nuova",
      siteId: sites.milano,
    });
    expect(await statusOf(fresh)).toBe(ready.in_contact);
    await moveContactStatus(business, COMPANY, people.marco, ready.in_contact, "down");
    expect(await order()).toEqual(before);
    expect(await factsOf(CONTACT_STATUS_MOVED_REF, ready.in_contact)).toHaveLength(3);
    const wrong = await moveContactStatus(
      business,
      COMPANY,
      people.marco,
      ready.new,
      "sideways" as "up",
    ).catch((caught: unknown) => caught);
    expect((wrong as ContactStatusInputError).problem).toBe("direction");
    await admin.query("delete from weft.contacts where id = $1", [fresh]);
  });
});

/** Runs `sql` as `who`, with their session proved, in a transaction of the fixture company. */
async function asViewerQuery(who: WebActor, sql: string, values: unknown[]) {
  return withCompany(business, COMPANY, async (client) => {
    await client.query("select weft.prove_session($1)", [who.credential.session]);
    return (await client.query<Record<string, unknown>>(sql, values)).rows;
  });
}

/** A role of the fixture company with `bundles`, made as an admin would, given to a new person at Milano. */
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

/**
 * A pool that hands out connections of `business` whose statements run as
 * usual, except that `pause` runs once, on another connection, right before
 * (`when: "before"`) or right after (`when: "after"`) the first statement
 * whose text holds `marker`: a second connection acting at a chosen point of
 * the first one's transaction.
 */
function pausingPool(marker: string, when: "before" | "after", pause: () => Promise<unknown>) {
  let paused = false;
  const fire = async (text: unknown) => {
    if (paused || typeof text !== "string" || !text.includes(marker)) return;
    paused = true;
    await pause();
  };
  return {
    async connect() {
      const client = await business.connect();
      return new Proxy(client, {
        get(target, property, receiver) {
          if (property === "query") {
            return async (text: unknown, ...rest: unknown[]) => {
              if (when === "before") await fire(text);
              const result = await (target.query as (...args: unknown[]) => Promise<unknown>)(
                text,
                ...rest,
              );
              if (when === "after") await fire(text);
              return result;
            };
          }
          const value = Reflect.get(target, property, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
  } as unknown as pg.Pool;
}

describe("the status of a contact out of reading", () => {
  it("is not changed by a bundle that updates it without reading it: a contact out of reading and one that does not exist are refused alike, with no fact", async () => {
    await setContactStatus(business, COMPANY, people.marco, contacts.anna, ready.in_contact);
    // Elena's role updates the status of every contact and reads only her own.
    const elena = await personWithRole("Elena", [
      { resource: "contact", operation: "update", fields: ["status"], scope: "all" },
      { resource: "contact", operation: "read", fields: ["name", "status"], scope: "own" },
    ]);
    // Ugo's role updates the status of every contact and reads none.
    const ugo = await personWithRole("Ugo", [
      { resource: "contact", operation: "update", fields: ["status"], scope: "all" },
    ]);
    for (const who of [elena, ugo]) {
      expect(await readContactStatus(business, COMPANY, who, contacts.anna)).toBeNull();
      const before = await factCount(who);
      for (const target of [contacts.anna, randomUUID()]) {
        for (const attempt of [
          () => setContactStatus(business, COMPANY, who, target, ready.lost),
          () => setThroughRegistry(who, target, ready.in_contact),
          () => markContactCustomer(business, COMPANY, who, target),
        ]) {
          const denied = await attempt().catch((caught: unknown) => caught);
          expect(denied).toBeInstanceOf(ActionDeniedError);
          expect((denied as ActionDeniedError).reason).toBe("database");
        }
      }
      expect(await factCount(who)).toBe(before);
    }
    expect(await statusOf(contacts.anna)).toBe(ready.in_contact);
  });
});

describe("notes beside the rule of reading what is written", () => {
  it("stay append-only: a bundle that reads the contact and adds notes, without reading the old ones, adds one; a contact out of reading and one that does not exist are refused alike", async () => {
    // Iva, at Milano, reads the names of the contacts of her site and adds
    // notes to them; she reads no note.
    const iva = await personWithRole("Iva", [
      { resource: "contact", operation: "read", fields: ["name"], scope: "site" },
      { resource: "contact", operation: "update", fields: ["notes"], scope: "site" },
    ]);
    const notesOf = async (contact: string) => {
      const found = await admin.query<{ n: number }>(
        "select count(*)::integer as n from weft.notes where contact_id = $1",
        [contact],
      );
      return found.rows[0]?.n ?? -1;
    };
    const before = await notesOf(contacts.anna);
    await addContactNote(business, COMPANY, iva, contacts.anna, "Richiamare lunedì.");
    expect(await notesOf(contacts.anna)).toBe(before + 1);
    // Paolo, at Torino, is out of her reading; the other id names no contact.
    const facts = await factCount(iva);
    for (const target of [contacts.paolo, randomUUID()]) {
      const denied = await addContactNote(business, COMPANY, iva, target, "Negata.").catch(
        (caught: unknown) => caught,
      );
      expect(denied).toBeInstanceOf(ActionDeniedError);
      expect((denied as ActionDeniedError).reason).toBe("database");
    }
    expect(await factCount(iva)).toBe(facts);
    expect(await notesOf(contacts.paolo)).toBe(0);
    // Her status is still out of reach: a change of status needs its read.
    const status = await setContactStatus(business, COMPANY, iva, contacts.anna, ready.lost).catch(
      (caught: unknown) => caught,
    );
    expect(status).toBeInstanceOf(ActionDeniedError);
  });
});

describe("a contact change registered without saying how it reads", () => {
  it("needs a read of every field it writes, by default; only an append-only action is exempt, and still needs the contact seen", async () => {
    // A later action that sets the source of a contact, registered with no
    // flag at all: by default it reads what it writes.
    await admin.query(
      `insert into weft_meta.actions
         (action_id, action_version, target_kind, allow_system, keep_days, grant_resource,
          grant_operation, grant_fields, changes_team)
       values ('test.contact.source_set', 1, 'contact', '{}', null, 'contact', 'update',
               '{source}', true)`,
    );
    const admits = (who: WebActor, action: string, contact: string) =>
      asViewerQuery(who, "select weft.admit_person_action($1, 1, 'contact', $2)", [
        action,
        contact,
      ]).then(
        () => "admitted",
        (caught: unknown) => errorCode(caught),
      );
    try {
      // Olivia reads the names of her site's contacts and updates their source.
      const olivia = await personWithRole("Olivia", [
        { resource: "contact", operation: "read", fields: ["name"], scope: "site" },
        { resource: "contact", operation: "update", fields: ["source"], scope: "site" },
      ]);
      // Pia reads their source too.
      const pia = await personWithRole("Pia", [
        { resource: "contact", operation: "read", fields: ["name", "source"], scope: "site" },
        { resource: "contact", operation: "update", fields: ["source"], scope: "site" },
      ]);
      expect(await admits(olivia, "test.contact.source_set", contacts.anna)).toBe("42501");
      expect(await admits(pia, "test.contact.source_set", contacts.anna)).toBe("admitted");
      expect(await admits(pia, "test.contact.source_set", randomUUID())).toBe("42501");
    } finally {
      await admin.query(
        "delete from weft_meta.actions where action_id = 'test.contact.source_set'",
      );
    }
    // Adding a note is append-only: Rita adds notes to every contact, but sees
    // only those of her site, so she adds one only to a contact she sees.
    const rita = await personWithRole("Rita", [
      { resource: "contact", operation: "read", fields: ["name"], scope: "site" },
      { resource: "contact", operation: "update", fields: ["notes"], scope: "all" },
    ]);
    expect(await admits(rita, "core.contact.note_added", contacts.anna)).toBe("admitted");
    expect(await admits(rita, "core.contact.note_added", contacts.paolo)).toBe("42501");
    expect(await admits(rita, "core.contact.note_added", randomUUID())).toBe("42501");
  });
});

describe("the status of a contact shared with a person", () => {
  it("is read and changed through the share, both ways, only while the share exists", async () => {
    await setContactStatus(business, COMPANY, people.marco, contacts.anna, ready.new);
    // Luca, sales at Torino, does not reach Anna, at Milano and Giulia's.
    expect(await readContactStatus(business, COMPANY, people.luca, contacts.anna)).toBeNull();
    await asMigrator(
      `insert into weft.record_shares (company_id, resource, record_id, user_id, shared_by)
       values ($1, 'contact', $2, $3, $4)`,
      [COMPANY, contacts.anna, people.luca.id, people.marco.id],
    );
    let shared = true;
    try {
      const view = await readContactStatus(business, COMPANY, people.luca, contacts.anna);
      expect(view).toMatchObject({ statusId: ready.new, canSet: true });
      expect(view?.history.length).toBeGreaterThan(0);
      const listed = await readContacts(business, COMPANY, people.luca, { statusId: ready.new });
      expect(listed.map((row) => row.name)).toContain("Anna");
      expect(
        await setContactStatus(business, COMPANY, people.luca, contacts.anna, ready.in_contact),
      ).toBe(true);
      expect(await markContactCustomer(business, COMPANY, people.luca, contacts.anna)).toBe(
        ready.customer,
      );
      expect((await historyOf(contacts.anna)).slice(-2).map((row) => row.by)).toEqual([
        people.luca.id,
        people.luca.id,
      ]);

      await asMigrator("delete from weft.record_shares where user_id = $1", [people.luca.id]);
      shared = false;
      expect(await readContactStatus(business, COMPANY, people.luca, contacts.anna)).toBeNull();
      const unlisted = await readContacts(business, COMPANY, people.luca, {
        statusId: ready.customer,
      });
      expect(unlisted.map((row) => row.name)).not.toContain("Anna");
      const before = await factCount(people.luca);
      for (const attempt of [
        () => setContactStatus(business, COMPANY, people.luca, contacts.anna, ready.lost),
        () => markContactCustomer(business, COMPANY, people.luca, contacts.anna),
      ]) {
        const denied = await attempt().catch((caught: unknown) => caught);
        expect(denied).toBeInstanceOf(ActionDeniedError);
      }
      expect(await factCount(people.luca)).toBe(before);
      expect(await statusOf(contacts.anna)).toBe(ready.customer);
    } finally {
      if (shared) {
        await asMigrator("delete from weft.record_shares where user_id = $1", [people.luca.id]);
      }
    }
  });
});

describe("concurrent changes of a status", () => {
  it("keep the history in the order the changes were made, even when the later change began its transaction first", async () => {
    await setContactStatus(business, COMPANY, people.marco, contacts.anna, ready.new);
    // Giulia's call begins its transaction; before it reaches the lock of the
    // team, Sara moves Anna to In contact and commits; then Giulia's call moves
    // her on to Lost.
    const giulia = pausingPool("touch_person_attempt", "before", () =>
      setContactStatus(business, COMPANY, people.sara, contacts.anna, ready.in_contact),
    );
    await performAction(giulia, {
      companyId: COMPANY,
      actor: people.giulia,
      via: "web",
      action: CONTACT_STATUS_CHANGED_REF,
      target: { kind: "contact", id: contacts.anna },
      input: { statusId: ready.lost },
    });
    expect(await statusOf(contacts.anna)).toBe(ready.lost);
    const view = await readContactStatus(business, COMPANY, people.giulia, contacts.anna);
    expect(view?.statusId).toBe(ready.lost);
    const [last, previous] = view?.history ?? [];
    expect(last).toMatchObject({
      fromStatusId: ready.in_contact,
      toStatusId: ready.lost,
      changedById: people.giulia.id,
    });
    expect(previous).toMatchObject({
      fromStatusId: ready.new,
      toStatusId: ready.in_contact,
      changedById: people.sara.id,
    });
    expect(Number(last?.changedAt)).toBeGreaterThanOrEqual(Number(previous?.changedAt));
  });

  it("are read with the status and its history of one same moment", async () => {
    await setContactStatus(business, COMPANY, people.marco, contacts.anna, ready.new);
    // Right after Giulia's read finds Anna's status, Sara moves her and commits.
    const reader = pausingPool("weft.contact_status_for(", "after", () =>
      setContactStatus(business, COMPANY, people.sara, contacts.anna, ready.in_contact),
    );
    const view = await readContactStatus(reader, COMPANY, people.giulia, contacts.anna);
    expect(await statusOf(contacts.anna)).toBe(ready.in_contact);
    expect(view?.statusId).toBe(ready.new);
    expect(view?.history[0]?.toStatusId).toBe(ready.new);
  });
});

describe("the order of the statuses, by a scoped bundle", () => {
  it("is not changed by a bundle that reaches only the status it moves: the sibling it would swap with is out of its reach", async () => {
    const fabio = await personWithRole("Fabio", [
      { resource: "contact_status", operation: "update", fields: ["position"], scope: "own" },
    ]);
    await asMigrator(
      `insert into weft.record_shares (company_id, resource, record_id, user_id, shared_by)
       values ($1, 'contact_status', $2, $3, $4)`,
      [COMPANY, ready.lost, fabio.id, people.marco.id],
    );
    const before = await statuses();
    const refused = await moveContactStatus(business, COMPANY, fabio, ready.lost, "up").catch(
      (caught: unknown) => caught,
    );
    expect(refused).toBeInstanceOf(ActionFailedError);
    expect(causeCode(refused)).toBe("42501");
    expect(await statuses()).toEqual(before);
    await asMigrator("delete from weft.record_shares where user_id = $1", [fabio.id]);
  });
});

describe("a move of a status", () => {
  it("keeps in its fact what it swapped, for its inverse; a move that changed nothing keeps nothing", async () => {
    const moves = async () =>
      (await factsOf(CONTACT_STATUS_MOVED_REF, ready.customer)).map((fact) => fact.body);
    const before = await moves();
    const siblings = (await statuses()).filter((status) => status.parentId === null);
    const at = siblings.findIndex((status) => status.id === ready.customer);
    const above = siblings[at - 1] as ContactStatus;
    const customer = siblings[at] as ContactStatus;
    expect(await moveContactStatus(business, COMPANY, people.marco, ready.customer, "up")).toBe(
      true,
    );
    expect(await moveContactStatus(business, COMPANY, people.marco, ready.customer, "down")).toBe(
      true,
    );
    const first = siblings[0] as ContactStatus;
    expect(await moveContactStatus(business, COMPANY, people.marco, first.id, "up")).toBe(false);
    expect((await moves()).slice(before.length)).toEqual([
      {
        previous: ["up", above.id, String(customer.position), String(above.position)],
      },
      {
        previous: ["down", above.id, String(above.position), String(customer.position)],
      },
    ]);
    expect((await factsOf(CONTACT_STATUS_MOVED_REF, first.id)).at(-1)).toEqual({
      outcome: "succeeded",
      actor_name: people.marco.id,
      body: null,
    });
  });
});

describe("a label written straight through the registry", () => {
  it("is kept as the form keeps it: blanks and control characters made one space, trimmed, and only blanks giving a ready status its name back", async () => {
    const raw = "  Da \u0007  richiamare\t ";
    const seed = randomUUID();
    const id = contactStatusIdFromSeed(seed);
    await performAction(business, {
      companyId: COMPANY,
      actor: people.marco,
      via: "web",
      action: CONTACT_STATUS_CREATED_REF,
      target: { kind: "contact_status", id },
      input: { seed, type: "open", parentId: null, label: raw, colour: "blue" },
    });
    const kept = (await statuses()).find((status) => status.id === id);
    expect(kept?.label).toBe(statusLabel(raw));
    expect(kept?.label).toBe("Da richiamare");

    const edit = (label: string | null) =>
      performAction(business, {
        companyId: COMPANY,
        actor: people.marco,
        via: "web",
        action: CONTACT_STATUS_EDITED_REF,
        target: { kind: "contact_status", id: ready.lost },
        // `grey` left the palette with 0030 (S24b); `gray` is its key now.
        input: { label, colour: "gray" },
      });
    await edit("  Perso   davvero ");
    expect((await statuses()).find((status) => status.id === ready.lost)?.label).toBe(
      statusLabel("  Perso   davvero "),
    );
    await edit(" \t　 ");
    expect((await statuses()).find((status) => status.id === ready.lost)?.label).toBeNull();
    // The form gives the same answers.
    await editContactStatus(business, COMPANY, people.marco, ready.lost, {
      label: "  Perso   davvero ",
      colour: "gray",
    });
    expect((await statuses()).find((status) => status.id === ready.lost)?.label).toBe(
      "Perso davvero",
    );
    await editContactStatus(business, COMPANY, people.marco, ready.lost, {
      label: " \t　 ",
      colour: "gray",
    });
    expect((await statuses()).find((status) => status.id === ready.lost)?.label).toBeNull();
  });
});

describe("a label with a character the database cannot hold", () => {
  it("is kept as the form keeps it through the registry too: an embedded NUL becomes a space", async () => {
    const raw = "Senza\u0000nulla";
    const seed = randomUUID();
    const id = contactStatusIdFromSeed(seed);
    await performAction(business, {
      companyId: COMPANY,
      actor: people.marco,
      via: "web",
      action: CONTACT_STATUS_CREATED_REF,
      target: { kind: "contact_status", id },
      input: { seed, type: "lost", parentId: null, label: raw, colour: "red" },
    });
    expect((await statuses()).find((status) => status.id === id)?.label).toBe(statusLabel(raw));
    await performAction(business, {
      companyId: COMPANY,
      actor: people.marco,
      via: "web",
      action: CONTACT_STATUS_EDITED_REF,
      target: { kind: "contact_status", id },
      input: { label: "Ancora\u0000senza", colour: "red" },
    });
    expect((await statuses()).find((status) => status.id === id)?.label).toBe("Ancora senza");
  });
});

describe("the list of contacts of S14 during an upgrade", () => {
  it("still answers the eight arguments the app of S14 sends, until that app is replaced", async () => {
    const found = await asViewerQuery(
      people.giulia,
      `select id, kind, name, source, site_id, site_name, assignee, assignee_name, email, phone,
              created_at, hidden
         from weft.contacts_for($1, $2, $3, $4, $5, $6, $7, $8)`,
      ["anna", null, null, null, null, null, null, 10],
    );
    expect(found.map((row) => row.name)).toEqual(["Anna"]);
    expect(Object.keys(found[0] ?? {})).not.toContain("status_id");
  });
});

it("counts a large sales assignment without resolving grants per contact", async () => {
  const colleague = await newPerson("Mia", "mia@example.test", ["sales"], [sites.milano]);
  await admin.query("begin");
  try {
    // Bulk-load only this transaction's fixture. Restore triggers before proving the session.
    await admin.query("set local session_replication_role=replica");
    await admin.query(
      `insert into weft.contacts(company_id,id,kind,name,site_id,assignee,created_by,status_id)
       select $1,gen_random_uuid(),'person','Example',$2,$3,$3,$4 from generate_series(1,200000)`,
      [COMPANY, sites.milano, people.giulia.id, ready.new],
    );
    await admin.query("set local session_replication_role=origin; analyze weft.contacts");
    // Neither another assignment at the same site nor an inaccessible
    // site should make a guess about a filter scan that population.
    for (const viewer of [colleague, people.luca]) {
      await admin.query("savepoint viewer; set local role weft_business");
      await admin.query("select set_config('weft.company_id',$1,true)", [COMPANY]);
      await admin.query("select weft.prove_session($1)", [viewer.credential.session]);
      const visited = async () =>
        Number(
          (
            await admin.query(
              "select seq_tup_read + idx_tup_fetch as n from pg_stat_xact_all_tables where relid='weft.contacts'::regclass",
            )
          ).rows[0].n,
        );
      for (const site of [sites.milano, randomUUID()]) {
        const before = await visited();
        const result = await admin.query("select * from weft.contact_counts('status',$1,$2)", [
          site,
          ready.new,
        ]);
        expect(result.rows).toEqual([]);
        expect((await visited()) - before).toBeLessThan(100);
      }
      await admin.query("rollback to viewer");
    }
    await admin.query("set local role weft_business");
    await admin.query("select set_config('weft.company_id',$1,true)", [COMPANY]);
    await admin.query("select weft.prove_session($1)", [people.giulia.credential.session]);
    // Allow headroom on shared CI runners over the local one-second target.
    await admin.query("set local statement_timeout='5s'");
    const { rows } = await admin.query(
      "select contacts from weft.contact_status_counts() where status_id=$1",
      [ready.new],
    );
    expect(Number(rows[0]?.contacts)).toBeGreaterThanOrEqual(200000);
    for (const [group, site, status] of [
      ["site", null, ready.new],
      ["status", sites.milano, null],
    ]) {
      const result = await admin.query("select * from weft.contact_counts($1,$2,$3)", [
        group,
        site,
        status,
      ]);
      expect(result.rows.some((row) => Number(row.contacts) >= 200000)).toBe(true);
    }
  } finally {
    await admin.query("rollback");
  }
}, 60000);
