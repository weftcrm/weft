// SPDX-License-Identifier: AGPL-3.0-only

// Sites, roles and grants against a real database (slice S10): the five ready
// roles, scope all, site and own resolved by the database, field masking per
// bundle where the data leaves it, the two-role composition of design §1.4,
// and the team actions, which go through the action registry and leave facts.
//
// Every read and every change for a person runs as weft_business and proves
// that person's session first: the database answers for the person of the
// session, never for an id the caller names. Sessions are opened by the admin
// (openFullSession), since signing in is not under test here.
//
// Contacts arrive with S14. To show how a business table is read through the
// grants, the tests build a fixture table of contacts in a schema of their own,
// with a read function that masks each row the way S14 will, for the proven
// person, and read it as the business role. Only fictional people of "Bottega
// Esempio" appear.
import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { migrate } from "../../src/admin.ts";
import {
  ActionDeniedError,
  ActionFailedError,
  acceptanceChecklist,
  acceptanceState,
  authorize,
  BUSINESS_ROLE,
  createOwner,
  createPerson,
  createSite,
  EmailTakenError,
  issueInstallCode,
  JOBS_ROLE,
  MIGRATOR_ROLE,
  PERSON_CREATED_REF,
  PERSON_ROLES_SET_REF,
  PERSON_SITES_SET_REF,
  READY_ROLES,
  RUNTIME_ROLE,
  readBundles,
  readRoles,
  readSites,
  readTeam,
  SITE_CREATED_REF,
  setPersonRoles,
  setPersonSites,
  withCompany,
} from "../../src/index.ts";
import { loadShippedMigrations } from "../../src/migration-files.ts";
import type { WebActor } from "../../src/testing.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";

let database: TestDatabase;
// Plain pools: the fixture schema below grants the business role one function,
// which the checked pool of the app (createPool) would refuse.
let runtime: pg.Pool;
let business: pg.Pool;
let jobs: pg.Pool;
let migrator: pg.Pool;
let admin: pg.Client;

const COMPANY = randomUUID();
let marco: WebActor;
let giulia: WebActor;
let luca: WebActor;
const sites: Record<"milano" | "torino", string> = { milano: "", torino: "" };
const roles: Record<string, string> = {};
const contacts: Record<"anna" | "paolo", string> = { anna: "", paolo: "" };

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

/** A new person created by Marco, signed in. */
async function newPerson(name: string, email: string): Promise<WebActor> {
  return signedIn(await createPerson(business, COMPANY, marco, { name, email }, fixtureHash));
}

/** Runs `sql` as the migrator, in a transaction of the company (fixtures only). */
async function asMigrator<Row extends pg.QueryResultRow>(sql: string, values: unknown[] = []) {
  return withCompany(migrator, COMPANY, (client) => client.query<Row>(sql, values));
}

/** Runs `work` as the business role, in a transaction of `company` that proved `who`. */
async function provedAs<T>(
  who: WebActor,
  work: (client: pg.PoolClient) => Promise<T>,
  company = COMPANY,
): Promise<T> {
  return withCompany(business, company, async (client) => {
    await client.query("select weft.prove_session($1)", [who.credential.session]);
    return work(client);
  });
}

/** The process name the tests give the lease of an attempt they open themselves. */
const TEST_OWNER = "grants-test";

/**
 * Opens and commits the attempt of `who`'s call of `action`@1 on `target`, as
 * the registry does before the effect; returns the call's id.
 */
async function openedCall(
  who: WebActor,
  action: string,
  kind: string,
  target: string,
): Promise<string> {
  const call = randomUUID();
  await provedAs(who, (client) =>
    client.query("select weft.open_person_attempt($1, 'web', $2, 1, $3, $4, $5, 60)", [
      call,
      action,
      kind,
      target,
      TEST_OWNER,
    ]),
  );
  return call;
}

/** The facts of the call `call`, read by the admin. */
async function factsOfCall(call: string): Promise<string[]> {
  const result = await admin.query<{ outcome: string }>(
    "select outcome from weft.audit_facts where id = $1",
    [call],
  );
  return result.rows.map((row) => row.outcome);
}

/** A role of the company's own, with these bundles: a fixture, no slice action makes one yet. */
async function ownRole(
  name: string,
  bundles: { resource: string; operation: string; fields: string[]; scope: string }[],
): Promise<string> {
  return withCompany(migrator, COMPANY, async (client) => {
    const role = await client.query<{ id: string }>(
      "insert into weft.roles (company_id, name) values ($1, $2) returning id",
      [COMPANY, name],
    );
    const id = role.rows[0]?.id as string;
    for (const bundle of bundles) {
      await client.query(
        `insert into weft.role_grants (company_id, role_id, resource, operation, fields, scope)
         values ($1, $2, $3, $4, $5, $6)`,
        [COMPANY, id, bundle.resource, bundle.operation, bundle.fields, bundle.scope],
      );
    }
    return id;
  });
}

interface FixtureContact {
  id: string;
  name: string | null;
  phone: string | null;
  address: string | null;
}

/** The fixture contacts as `viewer` reads them, through the business role. */
async function contactsFor(viewer: WebActor): Promise<FixtureContact[]> {
  return provedAs(viewer, async (client) => {
    const result = await client.query<FixtureContact>(
      "select id, name, phone, address from weft_fixture.contacts_for()",
    );
    return result.rows;
  });
}

/** Whether one bundle of `viewer` covers reading `fields` of a fixture contact. */
async function covers(viewer: WebActor, contact: string, fields: string[]): Promise<boolean> {
  const result = await asMigrator<{ covered: boolean }>(
    `select weft.grant_covers($1, 'contact', 'read', $2, c.id, array[c.site_id], c.assignee) as covered
       from weft_fixture.contacts c where c.id = $3`,
    [viewer.id, fields, contact],
  );
  return result.rows[0]?.covered === true;
}

interface Fact {
  outcome: string;
  actor_kind: string;
  actor_name: string;
  action: string;
  target_id: string;
  body: unknown;
}

/** The facts of `action` on `target`, read by the admin. */
async function factsOf(action: string, target: string): Promise<Fact[]> {
  const result = await admin.query<Fact>(
    `select f.outcome, f.actor_kind, f.actor_name, f.action_id || '@' || f.action_version as action,
            f.target_id, c.body
       from weft.audit_facts f left join weft.audit_content c on c.fact_id = f.id
      where f.action_id || '@' || f.action_version = $1 and f.target_id = $2
      order by f.occurred_at`,
    [action, target],
  );
  return result.rows;
}

/** The roles (ready key, or name) `who` holds, read by the admin. */
async function heldRoles(who: string): Promise<string[]> {
  const result = await admin.query<{ key: string }>(
    `select coalesce(r.ready_key, r.name) as key from weft.user_roles ur
       join weft.roles r on r.id = ur.role_id where ur.user_id = $1 order by 1`,
    [who],
  );
  return result.rows.map((row) => row.key);
}

/** The sites `who` works at, read by the admin. */
async function heldSites(who: string): Promise<string[]> {
  const result = await admin.query<{ site_id: string }>(
    "select site_id from weft.user_sites where user_id = $1 order by site_id",
    [who],
  );
  return result.rows.map((row) => row.site_id);
}

/** Takes the lock of the team of a company, as weft.lock_team() does. */
const TEAM_LOCK = "select pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))";

/** Waits until at least `count` sessions wait for an advisory lock. */
async function waitForLockWaiters(count: number): Promise<void> {
  for (let tries = 0; tries < 400; tries++) {
    const waiting = await admin.query<{ n: number }>(
      `select count(*)::integer as n from pg_catalog.pg_locks
        where locktype = 'advisory' and not granted
          and database = (select oid from pg_catalog.pg_database where datname = current_database())`,
    );
    if ((waiting.rows[0]?.n ?? 0) >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`fewer than ${count} calls waited for the lock of the team`);
}

beforeAll(async () => {
  database = await createTestDatabase();
  runtime = new pg.Pool({ connectionString: database.urlFor(RUNTIME_ROLE), max: 4 });
  business = new pg.Pool({ connectionString: database.urlFor(BUSINESS_ROLE), max: 6 });
  jobs = new pg.Pool({ connectionString: database.urlFor(JOBS_ROLE), max: 1 });
  migrator = new pg.Pool({ connectionString: database.urlFor(MIGRATOR_ROLE), max: 2 });
  admin = await database.connect("admin");

  await withCompany(runtime, COMPANY, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [COMPANY]),
  );
  const code = await issueInstallCode(runtime, COMPANY);
  marco = await signedIn(
    await createOwner(
      runtime,
      COMPANY,
      { code, name: "Marco", email: "marco@bottega-esempio.example" },
      fixtureHash,
    ),
  );
  sites.milano = await createSite(business, COMPANY, marco, "Milano");
  sites.torino = await createSite(business, COMPANY, marco, "Torino");
  for (const role of await readRoles(business, COMPANY, marco)) {
    if (role.readyKey !== null) roles[role.readyKey] = role.id;
  }
  giulia = await newPerson("Giulia", "giulia@bottega-esempio.example");
  luca = await newPerson("Luca", "luca@bottega-esempio.example");
  await setPersonRoles(business, COMPANY, marco, giulia.id, [roles.sales as string]);
  await setPersonSites(business, COMPANY, marco, giulia.id, [sites.milano]);
  await setPersonRoles(business, COMPANY, marco, luca.id, [roles.sales as string]);
  await setPersonSites(business, COMPANY, marco, luca.id, [sites.torino]);

  // The fixture contacts: Anna at Milano, assigned to Giulia; Paolo Bianchi at
  // Torino, created by Giulia and handed to Luca.
  await admin.query("create schema weft_fixture authorization weft_migrator");
  const owner = await migrator.connect();
  try {
    await owner.query(`
      create table weft_fixture.contacts (
        company_id uuid not null references weft.companies (id),
        id uuid not null primary key,
        site_id uuid not null,
        assignee uuid not null,
        created_by uuid not null,
        name text not null,
        phone text not null,
        address text not null
      );
      alter table weft_fixture.contacts enable row level security;
      alter table weft_fixture.contacts force row level security;
      create policy contacts_tenant on weft_fixture.contacts
        using (company_id = weft.current_company_id())
        with check (company_id = weft.current_company_id());
      create function weft_fixture.contacts_for()
        returns table (id uuid, name text, phone text, address text)
        language sql stable security definer set search_path = ''
        as $$
          select c.id,
                 case when 'name' = any (v.fields) then c.name end,
                 case when 'phone' = any (v.fields) then c.phone end,
                 case when 'address' = any (v.fields) then c.address end
            from (select weft.require_person() as viewer) p
            cross join weft_fixture.contacts c
            cross join lateral (
              select weft.visible_fields(p.viewer, 'contact', c.id, array[c.site_id], c.assignee) as fields
            ) v
           where pg_catalog.cardinality(v.fields) > 0
           order by c.created_by, c.id
        $$;
      revoke all on function weft_fixture.contacts_for() from public;
      grant usage on schema weft_fixture to weft_business;
      grant execute on function weft_fixture.contacts_for() to weft_business;
    `);
  } finally {
    owner.release();
  }
  contacts.anna = randomUUID();
  contacts.paolo = randomUUID();
  await asMigrator(
    `insert into weft_fixture.contacts (company_id, id, site_id, assignee, created_by, name, phone, address)
     values ($1, $2, $3, $4, $4, 'Anna Bianchi', 'phone-of-anna', 'address-of-anna'),
            ($1, $5, $6, $7, $4, 'Paolo Bianchi', 'phone-of-paolo', 'address-of-paolo')`,
    [COMPANY, contacts.anna, sites.milano, giulia.id, contacts.paolo, sites.torino, luca.id],
  );
});

afterAll(async () => {
  await runtime?.end();
  await business?.end();
  await jobs?.end();
  await migrator?.end();
  await database?.drop();
});

describe("grants tables", () => {
  it("keep roles, bundles, people's roles and sites, shares, proofs and team effects under forced row-level security: another company, or none, sees no row", async () => {
    const other = randomUUID();
    for (const table of [
      "roles",
      "role_grants",
      "user_roles",
      "user_sites",
      "record_shares",
      "session_proofs",
      "team_effects",
    ]) {
      const asOther = await withCompany(migrator, other, (client) =>
        client.query<{ n: number }>(`select count(*)::integer as n from weft.${table}`),
      );
      expect(asOther.rows[0]?.n, table).toBe(0);
      const without = await migrator.query<{ n: number }>(
        `select count(*)::integer as n from weft.${table}`,
      );
      expect(without.rows[0]?.n, table).toBe(0);
    }
    const mine = await asMigrator<{ n: number }>("select count(*)::integer as n from weft.roles");
    expect(mine.rows[0]?.n).toBe(5);
    // A proof belongs to its transaction: what is left is of transactions that ended.
    const proofs = await admin.query<{ n: number }>(
      `select count(*)::integer as n from weft.session_proofs
        where pg_xact_status(xact) = 'in progress'`,
    );
    expect(proofs.rows[0]?.n).toBe(0);
  });

  it("are out of reach of the runtime and business roles: no read, no write, no internal function", async () => {
    const refused = [
      "select * from weft.roles",
      "select * from weft.role_grants",
      "select * from weft.user_roles",
      "select * from weft.user_sites",
      "select * from weft.record_shares",
      "select * from weft.session_proofs",
      "select * from weft.team_effects",
      `insert into weft.roles (company_id, name) values ('${COMPANY}', 'Tutto')`,
      "update weft.roles set name = 'Tutto'",
      "delete from weft.roles",
      `insert into weft.user_roles (company_id, user_id, role_id)
       values ('${COMPANY}', '${giulia.id}', '${roles.owner}')`,
      `update weft.user_roles set role_id = '${roles.owner}'`,
      "delete from weft.user_roles",
      `insert into weft.user_sites (company_id, user_id, site_id)
       values ('${COMPANY}', '${giulia.id}', '${sites.torino}')`,
      `update weft.user_sites set site_id = '${sites.torino}'`,
      "delete from weft.user_sites",
      `insert into weft.record_shares (company_id, resource, record_id, user_id)
       values ('${COMPANY}', 'contact', '${contacts.paolo}', '${giulia.id}')`,
      `insert into weft.team_effects (company_id, id) values ('${COMPANY}', '${randomUUID()}')`,
      `insert into weft.session_proofs (company_id, xact, person)
       values ('${COMPANY}', pg_catalog.pg_current_xact_id(), '${marco.id}')`,
      `select weft.person_bundles('${marco.id}')`,
      "select weft.proven_person()",
      "select weft.visible_fields(null, 'contact', null, null, null)",
      "select weft.grant_covers(null, 'contact', 'read', '{name}', null, null, null)",
      `select weft.team_effect('${randomUUID()}', 'core.site.created', 'site', '${randomUUID()}')`,
      `select weft.lock_team('${COMPANY}')`,
    ];
    for (const [name, pool] of [
      [RUNTIME_ROLE, runtime],
      [BUSINESS_ROLE, business],
    ] as const) {
      for (const sql of refused) {
        const error = await withCompany(pool, COMPANY, (client) => client.query(sql)).catch(
          (caught: unknown) => caught,
        );
        expect(errorCode(error), `${name}: ${sql}`).toBe("42501");
      }
    }
  });
});

describe("the data of the business role", () => {
  it("is out of reach of the runtime and jobs roles on sites too: no direct read or write of weft.sites", async () => {
    const site = randomUUID();
    for (const sql of [
      "select * from weft.sites",
      `insert into weft.sites (company_id, id, name) values ('${COMPANY}', '${site}', 'Napoli')`,
      `update weft.sites set name = 'Napoli' where id = '${sites.milano}'`,
    ]) {
      const error = await withCompany(runtime, COMPANY, (client) => client.query(sql)).catch(
        (caught: unknown) => caught,
      );
      expect(errorCode(error), sql).toBe("42501");
    }
    const read = await withCompany(jobs, COMPANY, (client) =>
      client.query("select * from weft.sites"),
    ).catch((caught: unknown) => caught);
    expect(errorCode(read)).toBe("42501");
    const names = await admin.query<{ name: string }>(
      "select name from weft.sites where company_id = $1 order by name",
      [COMPANY],
    );
    expect(names.rows.map((row) => row.name)).not.toContain("Napoli");
  });

  it("acts for no system component and manages no attempt but the proven person's own", async () => {
    const target = randomUUID();
    // The functions of the system (0004, 0006) are not the business role's.
    for (const sql of [
      `select weft.admit_action('system', 'installer', 'core.install_code.issued', 1, 'company', '${COMPANY}')`,
      `select weft.open_action_attempt('${randomUUID()}', 'system', 'installer', 'cli',
                                       'core.install_code.issued', 1, 'company', '${COMPANY}', 'x', 60)`,
      `select weft.record_action('${randomUUID()}', 'succeeded', 'system', 'installer', 'cli',
                                 'core.system.installed', 1, 'company', '${COMPANY}', null)`,
      `select weft.touch_action_attempt('${randomUUID()}', 60)`,
      `select weft.close_action_attempt('${randomUUID()}')`,
      `select weft.reconcile_action_attempt('${randomUUID()}')`,
    ]) {
      const error = await provedAs(marco, (client) => client.query(sql)).catch(
        (caught: unknown) => caught,
      );
      expect(errorCode(error), sql).toBe("42501");
    }
    // Marco's pending call: Luca can neither hold, end nor fail it.
    const call = await openedCall(marco, "core.site.created", "site", target);
    for (const sql of [
      "select weft.touch_person_attempt($1, 60)",
      "select weft.finish_person_call($1, null)",
    ]) {
      const error = await provedAs(luca, (client) => client.query(sql, [call])).catch(
        (caught: unknown) => caught,
      );
      expect(errorCode(error), sql).toBe("42501");
    }
    // Only the process that holds the lease fails the call before it expires.
    const stranger = await withCompany(business, COMPANY, (client) =>
      client.query("select weft.fail_person_call($1, 'another-process')", [call]),
    ).catch((caught: unknown) => caught);
    expect(errorCode(stranger)).toBe("42501");
    expect(await factsOfCall(call)).toEqual([]);
    const ended = await withCompany(business, COMPANY, (client) =>
      client.query<{ outcome: string }>("select weft.fail_person_call($1, $2) as outcome", [
        call,
        TEST_OWNER,
      ]),
    );
    expect(ended.rows[0]?.outcome).toBe("failed");
    expect(await factsOfCall(call)).toEqual(["failed"]);
    // The worker still ends a person's call whose lease ran out.
    const lost = await openedCall(marco, "core.site.created", "site", randomUUID());
    await admin.query(
      "update weft.action_attempts set lease_expires_at = now() - interval '1 second' where id = $1",
      [lost],
    );
    await withCompany(jobs, COMPANY, (client) =>
      client.query("select weft.reconcile_expired_attempts()"),
    );
    expect(await factsOfCall(lost)).toEqual(["failed"]);
  });

  it("leaves a person's attempt to the person's functions: the runtime role cannot hold, end or reconcile it", async () => {
    const call = await openedCall(marco, "core.site.created", "site", randomUUID());
    for (const sql of [
      "select weft.touch_action_attempt($1, 60)",
      "select weft.close_action_attempt($1)",
      "select weft.reconcile_action_attempt($1)",
    ]) {
      const error = await withCompany(runtime, COMPANY, (client) =>
        client.query(sql, [call]),
      ).catch((caught: unknown) => caught);
      expect(errorCode(error), sql).toBe("42501");
    }
    const pending = await admin.query<{ pending: boolean }>(
      "select state = 'pending' as pending from weft.action_attempts where id = $1",
      [call],
    );
    expect(pending.rows[0]?.pending, "still pending").toBe(true);
    expect(await factsOfCall(call)).toEqual([]);
    // A call of the system is still the runtime role's to hold and reconcile.
    const system = randomUUID();
    await withCompany(runtime, COMPANY, (client) =>
      client.query(
        `select weft.open_action_attempt($1, 'system', 'installer', 'cli', 'core.install_code.issued',
                                         1, 'company', $2, $3, 60)`,
        [system, COMPANY, TEST_OWNER],
      ),
    );
    const held = await withCompany(runtime, COMPANY, (client) =>
      client.query("select weft.touch_action_attempt($1, 60)", [system]),
    ).catch((caught: unknown) => caught);
    expect(errorCode(held), "touched").toBeUndefined();
    const reconciled = await withCompany(runtime, COMPANY, (client) =>
      client.query<{ outcome: string }>("select weft.reconcile_action_attempt($1) as outcome", [
        system,
      ]),
    );
    expect(reconciled.rows[0]?.outcome).toBe("failed");
    expect(await factsOfCall(system)).toEqual(["failed"]);
    // The person's call is ended by its own process, as before.
    await withCompany(business, COMPANY, (client) =>
      client.query("select weft.fail_person_call($1, $2)", [call, TEST_OWNER]),
    );
    expect(await factsOfCall(call)).toEqual(["failed"]);
  });

  it("tells the outcome of a closed call only to the process that opened it", async () => {
    const outcome = (call: string, process: string) =>
      withCompany(business, COMPANY, (client) =>
        client.query<{ outcome: string }>("select weft.fail_person_call($1, $2) as outcome", [
          call,
          process,
        ]),
      ).then(
        (result) => result.rows[0]?.outcome ?? "none",
        (caught: unknown) => errorCode(caught) ?? "thrown",
      );
    // Ended by its own process: another process learns nothing of it afterwards.
    const ended = await openedCall(marco, "core.site.created", "site", randomUUID());
    expect(await outcome(ended, TEST_OWNER)).toBe("failed");
    expect(await outcome(ended, "another-process")).toBe("42501");
    expect(await outcome(ended, TEST_OWNER), "asked again").toBe("failed");
    // Reconciled by the worker after its lease ran out and the session closed:
    // the process that opened it still recovers the outcome, nobody else does.
    const lost = await openedCall(marco, "core.site.created", "site", randomUUID());
    await admin.query(
      "update weft.action_attempts set lease_expires_at = now() - interval '1 second' where id = $1",
      [lost],
    );
    await withCompany(jobs, COMPANY, (client) =>
      client.query("select weft.reconcile_expired_attempts()"),
    );
    expect(await factsOfCall(lost)).toEqual(["failed"]);
    expect(await outcome(lost, "another-process")).toBe("42501");
    expect(await outcome(lost, TEST_OWNER)).toBe("failed");
  });

  it("refuses in one same way every caller of fail_person_call but the process that opened the call", async () => {
    const answer = (call: string, process: string) =>
      withCompany(business, COMPANY, (client) =>
        client.query<{ outcome: string }>("select weft.fail_person_call($1, $2) as outcome", [
          call,
          process,
        ]),
      ).then(
        (result) => `answered ${result.rows[0]?.outcome}`,
        (caught: unknown) => `${errorCode(caught)} ${(caught as Error).message}`,
      );
    const pending = await openedCall(marco, "core.site.created", "site", randomUUID());
    const closed = await openedCall(marco, "core.site.created", "site", randomUUID());
    expect(await answer(closed, TEST_OWNER)).toBe("answered failed");
    const system = randomUUID();
    await withCompany(runtime, COMPANY, (client) =>
      client.query(
        `select weft.open_action_attempt($1, 'system', 'installer', 'cli', 'core.install_code.issued',
                                         1, 'company', $2, $3, 60)`,
        [system, COMPANY, TEST_OWNER],
      ),
    );
    const refusals = [
      await answer(randomUUID(), TEST_OWNER),
      await answer(system, TEST_OWNER),
      await answer(pending, "another-process"),
      await answer(closed, "another-process"),
    ];
    expect(new Set(refusals).size, "one answer for all").toBe(1);
    expect(refusals[0]?.startsWith("42501 "), "a refusal").toBe(true);
    expect(await factsOfCall(pending)).toEqual([]);
    expect(await factsOfCall(system)).toEqual([]);
    // The process that opened each call still ends it, or learns how it ended.
    expect(await answer(pending, TEST_OWNER)).toBe("answered failed");
    expect(await answer(closed, TEST_OWNER)).toBe("answered failed");
    await withCompany(runtime, COMPANY, (client) =>
      client.query("select weft.reconcile_action_attempt($1)", [system]),
    );
  });

  it("checks the actor of an attempt on the row the runtime role then renews: a person's attempt committed meanwhile is not renewed", async () => {
    // A pause between the check of the actor and the renewal, for this test
    // alone: the runtime's transaction waits there on a lock the test holds.
    const original = await admin.query<{ def: string }>(
      "select pg_catalog.pg_get_functiondef('weft.require_lease_seconds(integer)'::regprocedure) as def",
    );
    const PAUSE = 424242;
    await admin.query(`
      create or replace function weft.require_lease_seconds(p_lease_seconds integer) returns void
        language plpgsql volatile security definer set search_path = ''
        as $$
        begin
          if pg_catalog.current_setting('weft.test_pause', true) = 'on' then
            perform pg_catalog.pg_advisory_xact_lock_shared(${PAUSE});
          end if;
          if p_lease_seconds is null or p_lease_seconds < 0 or p_lease_seconds > 3600 then
            raise exception 'the lease must be from 0 to 3600 seconds' using errcode = '22023';
          end if;
        end
        $$`);
    const call = randomUUID();
    await admin.query("select pg_catalog.pg_advisory_lock($1)", [PAUSE]);
    let held = true;
    try {
      let settled = false;
      const renewal = withCompany(runtime, COMPANY, async (client) => {
        await client.query("select pg_catalog.set_config('weft.test_pause', 'on', true)");
        return client.query<{ touched: boolean }>(
          "select weft.touch_action_attempt($1, 3600) as touched",
          [call],
        );
      }).then(
        (result) => `touched ${result.rows[0]?.touched}`,
        (caught: unknown) => errorCode(caught) ?? "thrown",
      );
      void renewal.finally(() => {
        settled = true;
      });
      for (let tries = 0; tries < 100 && !settled; tries++) {
        const waiting = await admin.query<{ waiting: boolean }>(
          `select exists (select from pg_catalog.pg_locks
                           where locktype = 'advisory' and objid = $1 and not granted) as waiting`,
          [PAUSE],
        );
        if (waiting.rows[0]?.waiting) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      // While the runtime's call waits, a person's attempt with that id commits.
      await provedAs(marco, (client) =>
        client.query("select weft.open_person_attempt($1, 'web', $2, 1, $3, $4, $5, 60)", [
          call,
          "core.site.created",
          "site",
          randomUUID(),
          TEST_OWNER,
        ]),
      );
      await admin.query("select pg_catalog.pg_advisory_unlock($1)", [PAUSE]);
      held = false;
      expect(await renewal).toBe("42501");
      const lease = await admin.query<{ short: boolean }>(
        `select lease_expires_at < pg_catalog.now() + interval '5 minutes' as short
           from weft.action_attempts where id = $1`,
        [call],
      );
      expect(lease.rows[0]?.short, "the person's lease is not renewed").toBe(true);
    } finally {
      if (held) await admin.query("select pg_catalog.pg_advisory_unlock($1)", [PAUSE]);
      await admin.query(original.rows[0]?.def as string);
    }
    await withCompany(business, COMPANY, (client) =>
      client.query("select weft.fail_person_call($1, $2)", [call, TEST_OWNER]),
    );
  });

  it("leaves the database only through the functions that mask it: no raw read of people, sessions, sites or the log", async () => {
    for (const sql of [
      "select * from weft_auth.users",
      "select * from weft_auth.sessions",
      "select * from weft_auth.accounts",
      "select * from weft_auth.two_factors",
      "select * from weft.sites",
      "select * from weft.companies",
      "select * from weft.audit_facts",
      "select * from weft.audit_content",
      "select * from weft.action_attempts",
      "select * from weft.install_codes",
      "select * from weft_meta.actions",
    ]) {
      const error = await provedAs(marco, (client) => client.query(sql)).catch(
        (caught: unknown) => caught,
      );
      expect(errorCode(error), sql).toBe("42501");
    }
  });

  it("is out of reach of the runtime role, which signs people in: it cannot prove a session or read through the masking functions", async () => {
    // The runtime role still reads the sessions, as sign-in needs.
    const sessions = await withCompany(runtime, COMPANY, (client) =>
      client.query<{ n: number }>(
        "select count(*)::integer as n from weft_auth.sessions where user_id = $1",
        [marco.id],
      ),
    );
    expect(sessions.rows[0]?.n).toBeGreaterThan(0);
    for (const sql of [
      "select weft.prove_session('x')",
      "select * from weft.my_bundles()",
      "select * from weft.team_members()",
      "select * from weft.sites_for()",
      "select * from weft.roles_for()",
      `select weft.team_set_roles('${randomUUID()}', '${giulia.id}', '{}')`,
      `select weft.team_set_sites('${randomUUID()}', '${giulia.id}', '{}')`,
      `select weft.team_create_site('${randomUUID()}', '${randomUUID()}', 'Napoli')`,
    ]) {
      const error = await withCompany(runtime, COMPANY, (client) => client.query(sql)).catch(
        (caught: unknown) => caught,
      );
      expect(errorCode(error), sql).toBe("42501");
    }
  });
});

describe("ready roles", () => {
  it("are the five generic roles of the design for every company, and no other", async () => {
    expect([...READY_ROLES]).toEqual(["owner", "site_manager", "sales", "warehouse", "read_only"]);
    const ready = await admin.query<{ role_key: string }>(
      "select role_key from weft_meta.ready_roles order by position",
    );
    expect(ready.rows.map((row) => row.role_key)).toEqual([...READY_ROLES]);
    const company = await asMigrator<{ ready_key: string | null; name: string | null }>(
      "select ready_key, name from weft.roles where ready_key is not null order by created_at, ready_key",
    );
    expect(company.rows.map((row) => row.ready_key).sort()).toEqual([...READY_ROLES].sort());
    expect(company.rows.every((row) => row.name === null)).toBe(true);
    // The defaults hold no role for one customer's migration: the catalog refuses one.
    const extra = await withCompany(migrator, COMPANY, (client) =>
      client.query(
        "insert into weft_meta.ready_roles (role_key, position) values ('migration', 9)",
      ),
    ).catch((caught: unknown) => caught);
    expect(errorCode(extra)).toBe("23514");
    // Every bundle names fields of its resource.
    const bad = await withCompany(migrator, COMPANY, (client) =>
      client.query(
        `insert into weft.role_grants (company_id, role_id, resource, operation, fields, scope)
         values ($1, $2, 'contact', 'read', '{salary}', 'all')`,
        [COMPANY, roles.sales],
      ),
    ).catch((caught: unknown) => caught);
    expect(errorCode(bad)).toBe("23514");
  });

  it("give the first owner the owner role, also an owner created before the roles existed", async () => {
    const owners = await asMigrator<{ user_id: string }>(
      "select ur.user_id from weft.user_roles ur join weft.roles r on r.id = ur.role_id where r.ready_key = 'owner'",
    );
    expect(owners.rows.map((row) => row.user_id)).toEqual([marco.id]);

    const before = await createTestDatabase({ migrate: false });
    try {
      const shipped = await loadShippedMigrations();
      const at = shipped.findIndex((migration) => migration.name.endsWith("_grants"));
      const owner = await before.connect(MIGRATOR_ROLE);
      await migrate(owner, shipped.slice(0, at));
      const pool = new pg.Pool({ connectionString: before.urlFor(RUNTIME_ROLE), max: 2 });
      try {
        const company = randomUUID();
        await withCompany(pool, company, (client) =>
          client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [
            company,
          ]),
        );
        const code = await issueInstallCode(pool, company);
        const first = await createOwnerBefore(pool, company, code);
        await migrate(owner, shipped);
        const migrated = await before.connect("admin");
        const held = await migrated.query<{ ready_key: string; n: number }>(
          `select r.ready_key, count(ur.user_id)::integer as n
             from weft.roles r left join weft.user_roles ur on ur.role_id = r.id and ur.user_id = $1
            where r.company_id = $2
            group by r.ready_key order by r.ready_key`,
          [first, company],
        );
        expect(held.rows).toEqual([
          { ready_key: "owner", n: 1 },
          { ready_key: "read_only", n: 0 },
          { ready_key: "sales", n: 0 },
          { ready_key: "site_manager", n: 0 },
          { ready_key: "warehouse", n: 0 },
        ]);
      } finally {
        await pool.end();
      }
    } finally {
      await before.drop();
    }
  }, 180_000);

  it("give the owner role only through the installer's call: spending the code directly is refused", async () => {
    // One company per database: this one needs its own.
    const fresh = await createTestDatabase();
    const pool = new pg.Pool({ connectionString: fresh.urlFor(RUNTIME_ROLE), max: 2 });
    try {
      const company = randomUUID();
      await withCompany(pool, company, (client) =>
        client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [
          company,
        ]),
      );
      const code = await issueInstallCode(pool, company);
      const error = await createOwnerBefore(pool, company, code).catch((caught: unknown) => caught);
      expect(errorCode(error)).toBe("42501");
      const observer = await fresh.connect("admin");
      const owners = await observer.query<{ n: number }>(
        `select count(*)::integer as n from weft.user_roles ur
           join weft.roles r on r.id = ur.role_id where r.ready_key = 'owner'`,
      );
      expect(owners.rows[0]?.n).toBe(0);
    } finally {
      await pool.end();
      await fresh.drop();
    }
  });
});

/**
 * The first owner created with the statements of the owner slice alone, outside
 * the installer's call: on a database migrated only up to the migration before
 * the grants it is how that slice made the owner, and after it the database
 * refuses it (the owner action of today gives the role through its call).
 */
async function createOwnerBefore(pool: pg.Pool, company: string, code: string): Promise<string> {
  const id = randomUUID();
  const hash = createHash("sha256").update(code.replaceAll("-", ""), "utf8").digest();
  await withCompany(pool, company, async (client) => {
    await client.query("insert into weft_auth.users (id, name, email) values ($1, 'Marco', $2)", [
      id,
      `marco-${id}@bottega-esempio.example`,
    ]);
    const used = await client.query(
      "update weft.install_codes set used_at = now(), owner_user_id = $2 where code_hash = $1",
      [hash, id],
    );
    expect(used.rowCount).toBe(1);
  });
  return id;
}

describe("the person of the session", () => {
  it("is who reads: another person's id with a session of one's own reads nothing, and no read takes a viewer", async () => {
    // The read functions take no viewer: the person is the session's.
    const named = await provedAs(giulia, (client) =>
      client.query(`select * from weft.team_members('${marco.id}')`),
    ).catch((caught: unknown) => caught);
    expect(errorCode(named)).toBe("42883");
    // Giulia's session with Marco's id reads nothing as Marco.
    const asMarco: WebActor = {
      kind: "user",
      id: marco.id,
      credential: { kind: "web" as const, session: giulia.credential.session },
    };
    await expect(readTeam(business, COMPANY, asMarco)).rejects.toThrow();
    // Giulia (sales) reads the team as herself: names only, never what Marco sees.
    const seen = new Map((await readTeam(business, COMPANY, giulia)).map((m) => [m.id, m]));
    expect(seen.get(luca.id)).toMatchObject({ email: null, roleIds: null, siteIds: null });
    const owner = new Map((await readTeam(business, COMPANY, marco)).map((m) => [m.id, m]));
    expect(owner.get(luca.id)?.email).toBe("luca@bottega-esempio.example");
  });

  it("is who acts: a session of one's own cannot run, admit or record a call as another person of the company", async () => {
    const asMarco: WebActor = {
      kind: "user",
      id: marco.id,
      credential: { kind: "web" as const, session: giulia.credential.session },
    };
    const denied = await createSite(business, COMPANY, asMarco, "Napoli").catch(
      (caught: unknown) => caught,
    );
    expect(denied).toBeInstanceOf(ActionDeniedError);
    expect((denied as ActionDeniedError).reason).toBe("database");
    const target = randomUUID();
    const call = randomUUID();
    for (const sql of [
      `select weft.admit_action('user', '${marco.id}', 'core.site.created', 1, 'site', '${target}')`,
      `select weft.open_action_attempt('${call}', 'user', '${marco.id}', 'web', 'core.site.created', 1,
                                       'site', '${target}', 'test', 60)`,
      `select weft.record_action('${call}', 'succeeded', 'user', '${marco.id}', 'web',
                                 'core.site.created', 1, 'site', '${target}', null)`,
      `select weft.record_action('${call}', 'failed', 'user', '${marco.id}', 'web',
                                 'core.site.created', 1, 'site', '${target}', null)`,
    ]) {
      const error = await provedAs(giulia, (client) => client.query(sql)).catch(
        (caught: unknown) => caught,
      );
      expect(errorCode(error), sql).toBe("42501");
    }
    const facts = await admin.query<{ n: number }>(
      "select count(*)::integer as n from weft.audit_facts where target_id = $1",
      [target],
    );
    expect(facts.rows[0]?.n).toBe(0);
  });

  it("must be proved: without a proof, no read and no admission; one transaction proves one person", async () => {
    for (const sql of [
      "select * from weft.team_members()",
      "select * from weft.my_bundles()",
      "select * from weft.sites_for()",
      "select * from weft.roles_for()",
      `select weft.admit_action('user', '${marco.id}', 'core.site.created', 1, 'site', '${randomUUID()}')`,
    ]) {
      const error = await withCompany(business, COMPANY, (client) => client.query(sql)).catch(
        (caught: unknown) => caught,
      );
      expect(errorCode(error), sql).toBe("42501");
    }
    const twice = await provedAs(marco, (client) =>
      client.query("select weft.prove_session($1)", [giulia.credential.session]),
    ).catch((caught: unknown) => caught);
    expect(errorCode(twice)).toBe("42501");
  });

  it("stays one per transaction whatever the caller does with deferred checks", async () => {
    const second = await provedAs(marco, async (client) => {
      // Every deferred check of the transaction runs now, as SET CONSTRAINTS allows any caller.
      await client.query("set constraints all immediate");
      return client.query("select weft.prove_session($1)", [giulia.credential.session]);
    }).catch((caught: unknown) => caught);
    expect(errorCode(second)).toBe("42501");
    const proven = await provedAs(marco, async (client) => {
      await client.query("set constraints all immediate");
      return client.query<{ person: string }>("select weft.prove_session($1) as person", [
        marco.credential.session,
      ]);
    });
    expect(proven.rows[0]?.person).toBe(marco.id);
  });

  it("must be a full session now: unknown, expired, not past the second factor or of older credentials, it proves no one", async () => {
    const sandro = await newPerson("Sandro", "sandro@bottega-esempio.example");
    const refuse = async (token: string, why: string) => {
      const error = await withCompany(business, COMPANY, (client) =>
        client.query("select weft.prove_session($1)", [token]),
      ).catch((caught: unknown) => caught);
      expect(errorCode(error), why).toBe("42501");
    };
    await refuse("not-a-session", "unknown");
    await refuse("", "empty");
    const restricted = `restricted-${randomUUID()}`;
    await admin.query(
      `insert into weft_auth.sessions (user_id, token, expires_at, credential_version)
       select id, $2, now() + interval '1 hour', credential_version from weft_auth.users where id = $1`,
      [sandro.id, restricted],
    );
    await refuse(restricted, "not past the second factor");
    await admin.query(
      "update weft_auth.sessions set expires_at = now() - interval '1 second' where token = $1",
      [sandro.credential.session],
    );
    await refuse(sandro.credential.session, "expired");
    const fresh = await signedIn(sandro.id);
    await admin.query(
      "update weft_auth.users set credential_version = credential_version + 1 where id = $1",
      [sandro.id],
    );
    await refuse(fresh.credential.session, "older credentials");
  });

  it("belongs to the company of the transaction: none, or one that does not exist, refuses, and a proof does not follow the transaction elsewhere", async () => {
    // No company: refused before the session is looked at.
    const client = await business.connect();
    try {
      const error = await client
        .query("select weft.prove_session($1)", [marco.credential.session])
        .catch((caught: unknown) => caught);
      expect(errorCode(error)).toBe("42501");
    } finally {
      client.release();
    }
    // A company that does not exist.
    const missing = await provedAs(marco, async () => undefined, randomUUID()).catch(
      (caught: unknown) => caught,
    );
    expect(errorCode(missing)).toBe("42501");
    // A proof does not follow the transaction into another company.
    const other = randomUUID();
    const switched = await provedAs(marco, async (c) => {
      await c.query("select pg_catalog.set_config('weft.company_id', $1, true)", [other]);
      return c.query("select * from weft.team_members()");
    }).catch((caught: unknown) => caught);
    expect(errorCode(switched)).toBe("42501");
    const asOther = await provedAs(marco, async (c) => {
      await c.query("select pg_catalog.set_config('weft.company_id', $1, true)", [other]);
      return c.query("select weft.admit_action('user', $1, 'core.site.created', 1, 'site', $2)", [
        marco.id,
        randomUUID(),
      ]);
    }).catch((caught: unknown) => caught);
    expect(errorCode(asOther)).toBe("42501");
  });
});

describe("scope", () => {
  it("own means assigned: the creator of a contact handed to someone else no longer sees it, unless it is shared", async () => {
    // Giulia created both and is a salesperson (scope own): she reads Anna, who is hers.
    expect((await contactsFor(giulia)).map((row) => row.id)).toEqual([contacts.anna]);
    expect((await contactsFor(luca)).map((row) => row.id)).toEqual([contacts.paolo]);

    await asMigrator(
      `insert into weft.record_shares (company_id, resource, record_id, user_id, shared_by)
       values ($1, 'contact', $2, $3, $4)`,
      [COMPANY, contacts.paolo, giulia.id, luca.id],
    );
    try {
      expect((await contactsFor(giulia)).map((row) => row.id).sort()).toEqual(
        [contacts.anna, contacts.paolo].sort(),
      );
    } finally {
      await asMigrator("delete from weft.record_shares where user_id = $1", [giulia.id]);
    }
    expect((await contactsFor(giulia)).map((row) => row.id)).toEqual([contacts.anna]);
  });

  it("site scope reaches the rows of a person's sites only: the warehouse of Milano reads Anna, not Paolo", async () => {
    const keeper = await newPerson("Magazzino Milano", "magazzino@bottega-esempio.example");
    await setPersonRoles(business, COMPANY, marco, keeper.id, [roles.warehouse as string]);
    expect(await contactsFor(keeper)).toEqual([]);
    await setPersonSites(business, COMPANY, marco, keeper.id, [sites.milano]);
    // The warehouse role names the name and the address, not the phone.
    expect(await contactsFor(keeper)).toEqual([
      { id: contacts.anna, name: "Anna Bianchi", phone: null, address: "address-of-anna" },
    ]);
    await setPersonSites(business, COMPANY, marco, keeper.id, [sites.milano, sites.torino]);
    expect((await contactsFor(keeper)).length).toBe(2);
  });

  it("site scope shows a site manager the people of their site in full, and only the name of the others", async () => {
    const manager = await newPerson("Responsabile Torino", "torino@bottega-esempio.example");
    await setPersonRoles(business, COMPANY, marco, manager.id, [roles.site_manager as string]);
    await setPersonSites(business, COMPANY, marco, manager.id, [sites.torino]);
    const team = await readTeam(business, COMPANY, manager);
    const byId = new Map(team.map((member) => [member.id, member]));
    expect(byId.get(luca.id)).toMatchObject({
      name: "Luca",
      email: "luca@bottega-esempio.example",
      roleIds: [roles.sales],
      siteIds: [sites.torino],
      // The lock of an account is the owner's to read (0012), not a site
      // manager's; so is whether a person is active or has a second factor (S11).
      hidden: ["active", "lock", "second_factor"],
    });
    expect(byId.get(giulia.id)).toMatchObject({
      name: "Giulia",
      email: null,
      roleIds: null,
      siteIds: null,
      hidden: ["active", "email", "lock", "roles", "second_factor", "sites"],
    });
    expect(byId.get(marco.id)?.email).toBe("marco@bottega-esempio.example");
    const previous = await heldSites(marco.id);
    try {
      await setPersonSites(business, COMPANY, marco, marco.id, [sites.milano]);
      const updated = await readTeam(business, COMPANY, manager);
      expect(updated.find((member) => member.id === marco.id)?.email).toBeNull();
    } finally {
      await setPersonSites(business, COMPANY, marco, marco.id, previous);
    }
  });
});

describe("two roles", () => {
  it("compose bundle by bundle: the address of every contact, the phone of her own only (design §1.4, D19)", async () => {
    const phoneOfOwn = await ownRole("Telefono dei propri", [
      { resource: "contact", operation: "read", fields: ["phone"], scope: "own" },
    ]);
    const addressOfAll = await ownRole("Indirizzo di tutti", [
      { resource: "contact", operation: "read", fields: ["address"], scope: "all" },
    ]);
    const paola = await newPerson("Paola", "paola@bottega-esempio.example");
    await setPersonRoles(business, COMPANY, marco, paola.id, [phoneOfOwn, addressOfAll]);
    // A contact is its assignee's own while they work at its site (0015): Anna's is Milano.
    await setPersonSites(business, COMPANY, marco, paola.id, [sites.milano]);
    await asMigrator("update weft_fixture.contacts set assignee = $1 where id = $2", [
      paola.id,
      contacts.anna,
    ]);
    try {
      const seen = new Map((await contactsFor(paola)).map((row) => [row.id, row]));
      // Her own contact: the address and the phone.
      expect(seen.get(contacts.anna)).toEqual({
        id: contacts.anna,
        name: null,
        phone: "phone-of-anna",
        address: "address-of-anna",
      });
      // Someone else's: the address only, never the phone, although one role
      // has "phone" and the other "all".
      expect(seen.get(contacts.paolo)).toEqual({
        id: contacts.paolo,
        name: null,
        phone: null,
        address: "address-of-paolo",
      });
      // A request for both fields at once needs one bundle that holds both.
      expect(await covers(paola, contacts.anna, ["address"])).toBe(true);
      expect(await covers(paola, contacts.anna, ["phone"])).toBe(true);
      expect(await covers(paola, contacts.paolo, ["phone"])).toBe(false);
      expect(await covers(paola, contacts.paolo, ["address", "phone"])).toBe(false);
      expect(await covers(paola, contacts.anna, ["address", "phone"])).toBe(false);
    } finally {
      await asMigrator("update weft_fixture.contacts set assignee = $1 where id = $2", [
        giulia.id,
        contacts.anna,
      ]);
    }
  });
});

describe("a person without a grant", () => {
  it("sees nothing and can do nothing, and a denied call leaves no fact", async () => {
    const nobody = await newPerson("Senza ruolo", "nessuno@bottega-esempio.example");
    expect(await readBundles(business, COMPANY, nobody)).toEqual([]);
    expect(await readTeam(business, COMPANY, nobody)).toEqual([]);
    expect(await readSites(business, COMPANY, nobody)).toEqual([]);
    expect(await readRoles(business, COMPANY, nobody)).toEqual([]);
    expect(await contactsFor(nobody)).toEqual([]);

    const denied = await createSite(business, COMPANY, nobody, "Napoli").catch(
      (caught: unknown) => caught,
    );
    expect(denied).toBeInstanceOf(ActionDeniedError);
    expect((denied as ActionDeniedError).reason).toBe("database");
    const names = await asMigrator<{ name: string }>("select name from weft.sites order by name");
    expect(names.rows.map((row) => row.name)).toEqual(["Milano", "Torino"]);
    const facts = await admin.query<{ n: number }>(
      "select count(*)::integer as n from weft.audit_facts where actor_name = $1",
      [nobody.id],
    );
    expect(facts.rows[0]?.n).toBe(0);
  });
});

describe("authorize", () => {
  it("allows a person only when the database admits the call with their session, now", async () => {
    const target = { kind: "user", id: randomUUID() } as const;
    const ask = (actor: WebActor, pool?: pg.Pool) =>
      authorize({ companyId: COMPANY, actor }, PERSON_CREATED_REF, target, pool);
    // Without a database to ask, a person is never allowed.
    expect(await ask(marco)).toEqual({ allowed: false, reason: "database" });
    expect(await ask(marco, business)).toMatchObject({ allowed: true });
    // A well-formed id without a bundle, or with someone else's session.
    expect(await ask(giulia, business)).toEqual({ allowed: false, reason: "database" });
    const asMarco: WebActor = {
      kind: "user",
      id: marco.id,
      credential: { kind: "web" as const, session: giulia.credential.session },
    };
    expect(await ask(asMarco, business)).toEqual({ allowed: false, reason: "database" });
  });
});

describe("team actions", () => {
  it("change roles and sites only through the action registry, each change a fact of the person with the set it replaced", async () => {
    const facts = await factsOf(PERSON_ROLES_SET_REF, giulia.id);
    expect(facts).toEqual([
      {
        outcome: "succeeded",
        actor_kind: "user",
        actor_name: marco.id,
        action: PERSON_ROLES_SET_REF,
        target_id: giulia.id,
        body: { previous: [] },
      },
    ]);
    await setPersonSites(business, COMPANY, marco, giulia.id, [sites.milano, sites.torino]);
    await setPersonSites(business, COMPANY, marco, giulia.id, [sites.milano]);
    const changes = await factsOf(PERSON_SITES_SET_REF, giulia.id);
    expect(changes.map((fact) => fact.body)).toEqual([
      { previous: [] },
      { previous: [sites.milano] },
      { previous: [sites.milano, sites.torino].sort() },
    ]);
    const created = await admin.query<{ actor_name: string }>(
      "select actor_name from weft.audit_facts where action_id = 'core.site.created' and outcome = 'succeeded' order by occurred_at",
    );
    expect(created.rows.map((row) => row.actor_name)).toEqual([marco.id, marco.id]);
  });

  it("assigns each new site to its creator and lets the owner give it up", async () => {
    const before = await heldSites(marco.id);
    const added = await createSite(business, COMPANY, marco, "New branch");
    expect(await heldSites(marco.id)).toEqual([...before, added].sort());
    expect(await heldSites(giulia.id)).not.toContain(added);
    await setPersonSites(business, COMPANY, marco, marco.id, before);
    expect(await heldSites(marco.id)).toEqual(before);
  });

  it("are denied to a salesperson before anything runs, with no fact", async () => {
    let hashed = 0;
    const countedHash = async () => {
      hashed += 1;
      return fixtureHash();
    };
    const attempts = [
      () => createSite(business, COMPANY, giulia, "Napoli"),
      () =>
        createPerson(
          business,
          COMPANY,
          giulia,
          { name: "X", email: "x@bottega-esempio.example" },
          countedHash,
        ),
      // An address in use gets the same answer: a denied call tells nothing about addresses.
      () =>
        createPerson(
          business,
          COMPANY,
          giulia,
          { name: "X", email: "marco@bottega-esempio.example" },
          countedHash,
        ),
      () => setPersonRoles(business, COMPANY, giulia, giulia.id, [roles.owner as string]),
      () => setPersonSites(business, COMPANY, giulia, luca.id, [sites.milano]),
    ];
    for (const attempt of attempts) {
      const error = await attempt().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ActionDeniedError);
      expect((error as ActionDeniedError).reason).toBe("database");
    }
    const facts = await admin.query<{ n: number }>(
      "select count(*)::integer as n from weft.audit_facts where actor_name = $1",
      [giulia.id],
    );
    expect(facts.rows[0]?.n).toBe(0);
    expect((await factsOf(SITE_CREATED_REF, giulia.id)).length).toBe(0);
    expect(hashed, "passwords hashed for a denied call").toBe(0);
  });

  it("tell an admitted person that an address is in use only inside the call, which ends failed and keeps nothing", async () => {
    const count = "select count(*)::integer as n from weft_auth.users";
    const before = await admin.query<{ n: number }>(count);
    const error = await createPerson(
      business,
      COMPANY,
      marco,
      { name: "Doppio", email: "giulia@bottega-esempio.example" },
      fixtureHash,
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(EmailTakenError);
    const after = await admin.query<{ n: number }>(count);
    expect(after.rows[0]?.n).toBe(before.rows[0]?.n);
    const failed = await admin.query<{ n: number }>(
      `select count(*)::integer as n from weft.audit_facts
        where action_id = 'core.person.created' and outcome = 'failed' and actor_name = $1`,
      [marco.id],
    );
    expect(failed.rows[0]?.n).toBe(1);
  });

  it("deny a person who loses the grant between the check and the call, before the address is looked at", async () => {
    const hiring = await ownRole("Assunzioni", [
      { resource: "user", operation: "create", fields: ["name", "email"], scope: "all" },
    ]);
    const elena = await newPerson("Elena", "elena@bottega-esempio.example");
    await setPersonRoles(business, COMPANY, marco, elena.id, [hiring]);
    let hashed = 0;
    // The grant is taken away while the password is hashed: after authorize()
    // allowed the call, before the call is carried out.
    const revokingHash = async () => {
      hashed += 1;
      await admin.query("delete from weft.user_roles where user_id = $1", [elena.id]);
      return fixtureHash();
    };
    const count = "select count(*)::integer as n from weft_auth.users";
    const before = await admin.query<{ n: number }>(count);
    const error = await createPerson(
      business,
      COMPANY,
      elena,
      { name: "Doppio", email: "marco@bottega-esempio.example" },
      revokingHash,
    ).catch((caught: unknown) => caught);
    expect(hashed).toBe(1);
    // Denied, not "address in use": the answer is the same whatever the address.
    expect(error).toBeInstanceOf(ActionDeniedError);
    expect(error).not.toBeInstanceOf(EmailTakenError);
    const after = await admin.query<{ n: number }>(count);
    expect(after.rows[0]?.n).toBe(before.rows[0]?.n);
    const facts = await admin.query<{ n: number }>(
      "select count(*)::integer as n from weft.audit_facts where actor_name = $1",
      [elena.id],
    );
    expect(facts.rows[0]?.n).toBe(0);
  });

  it("change the team only inside an admitted call that commits with its fact: a direct call, or one without its fact, changes nothing", async () => {
    // No attempt: refused.
    const direct = await provedAs(marco, (client) =>
      client.query("select weft.team_set_sites($1, $2, $3::uuid[])", [
        randomUUID(),
        luca.id,
        [sites.milano],
      ]),
    ).catch((caught: unknown) => caught);
    expect(errorCode(direct)).toBe("42501");
    // Its own admitted attempt, but no fact, or a fact with another set: the commit is refused.
    for (const body of [null, { previous: [sites.milano] }]) {
      const call = await openedCall(marco, "core.person.sites_set", "user", luca.id);
      const forged = await provedAs(marco, async (client) => {
        await client.query("select weft.team_set_sites($1, $2, $3::uuid[])", [
          call,
          luca.id,
          [sites.milano],
        ]);
        if (body !== null) {
          await client.query("select weft.finish_person_call($1, $2::jsonb)", [
            call,
            JSON.stringify(body),
          ]);
        }
      }).catch((caught: unknown) => caught);
      expect(errorCode(forged), JSON.stringify(body)).toBe("42501");
      expect(await factsOfCall(call)).toEqual([]);
    }
    expect(await heldSites(luca.id)).toEqual([sites.torino]);
  });

  it("keep at least one owner: the last owner cannot give up the role, and nothing changes", async () => {
    const error = await setPersonRoles(business, COMPANY, marco, marco.id, [
      roles.sales as string,
    ]).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ActionFailedError);
    expect((error as ActionFailedError).recorded).toBe("failed");
    expect(await heldRoles(marco.id)).toEqual(["owner"]);
  });

  it("record a person's call only through the functions of the person, as succeeded only with its own admitted attempt", async () => {
    const target = randomUUID();
    const call = await openedCall(marco, "core.site.created", "site", target);
    // The writer of the system records no person's call, whatever the role.
    for (const pool of [business, runtime]) {
      for (const outcome of ["succeeded", "failed"]) {
        const error = await withCompany(pool, COMPANY, async (client) => {
          if (pool === business)
            await client.query("select weft.prove_session($1)", [marco.credential.session]);
          return client.query(
            `select weft.record_action($1, $2, 'user', $3, 'web', 'core.site.created', 1, 'site', $4, null)`,
            [call, outcome, marco.id, target],
          );
        }).catch((caught: unknown) => caught);
        expect(errorCode(error), outcome).toBe("42501");
      }
    }
    // Giulia, who may not create sites, is not admitted.
    const admitted = await provedAs(giulia, (client) =>
      client.query("select weft.admit_person_action('core.site.created', 1, 'site', $1)", [
        randomUUID(),
      ]),
    ).catch((caught: unknown) => caught);
    expect(errorCode(admitted)).toBe("42501");
    expect(await factsOfCall(call)).toEqual([]);
  });
});

describe("a change of the team and its fact", () => {
  it("commit together or not at all: a success without its change is refused", async () => {
    const target = randomUUID();
    const call = await openedCall(marco, "core.site.created", "site", target);
    const finished = await provedAs(marco, (client) =>
      client.query("select weft.finish_person_call($1, null)", [call]),
    ).catch((caught: unknown) => caught);
    expect(errorCode(finished)).toBe("42501");
    expect(await factsOfCall(call)).toEqual([]);
    const site = await admin.query("select 1 from weft.sites where id = $1", [target]);
    expect(site.rowCount).toBe(0);
  });

  it("never join a change to a success that committed before it", async () => {
    const target = randomUUID();
    const call = await openedCall(marco, "core.site.created", "site", target);
    // However it got there, a fact of the call that committed before the change.
    await admin.query(
      `insert into weft.audit_facts
         (company_id, id, outcome, actor_kind, actor_name, via, action_id, action_version,
          target_kind, target_id)
       values ($1, $2, 'succeeded', 'user', $3, 'web', 'core.site.created', 1, 'site', $4)`,
      [COMPANY, call, marco.id, target],
    );
    const joined = await provedAs(marco, (client) =>
      client.query("select weft.team_create_site($1, $2, 'Napoli')", [call, target]),
    ).catch((caught: unknown) => caught);
    expect(errorCode(joined)).toBe("42501");
    const site = await admin.query("select 1 from weft.sites where id = $1", [target]);
    expect(site.rowCount).toBe(0);
  });

  it("keep the set a change replaced only in the body of its fact, which expires", async () => {
    await setPersonSites(business, COMPANY, marco, luca.id, [sites.milano, sites.torino]);
    await setPersonSites(business, COMPANY, marco, luca.id, [sites.torino]);
    const kept = await admin.query<{ kept: number; open: number }>(
      `select (count(*) filter (where previous is not null))::integer as kept,
              (count(*) filter (where not recorded))::integer as open
         from weft.team_effects`,
    );
    expect(kept.rows[0]).toEqual({ kept: 0, open: 0 });
    const bodies = await factsOf(PERSON_SITES_SET_REF, luca.id);
    expect(bodies.at(-1)?.body).toEqual({ previous: [sites.milano, sites.torino].sort() });
  });
});

describe("team actions at the same time", () => {
  it("check the grant again under the lock of the team: a call that waited while the grant was taken away ends failed and changes nothing", async () => {
    const placing = await ownRole("Assegna sedi", [
      { resource: "user", operation: "update", fields: ["sites"], scope: "all" },
    ]);
    const franca = await newPerson("Franca", "franca@bottega-esempio.example");
    await setPersonRoles(business, COMPANY, marco, franca.id, [placing]);
    const sitesBefore = await heldSites(luca.id);
    const factsBefore = (await factsOf(PERSON_SITES_SET_REF, luca.id)).length;
    const holder = await database.connect("admin");
    await holder.query("begin");
    await holder.query(TEAM_LOCK, [`weft.team:${COMPANY}`]);
    await holder.query("delete from weft.user_roles where user_id = $1", [franca.id]);
    const call = setPersonSites(business, COMPANY, franca, luca.id, [sites.milano]).catch(
      (caught: unknown) => caught,
    );
    await waitForLockWaiters(1);
    await holder.query("commit");
    const error = await call;
    expect(error).toBeInstanceOf(ActionFailedError);
    expect((error as ActionFailedError).recorded).toBe("failed");
    expect(await heldSites(luca.id)).toEqual(sitesBefore);
    const made = (await factsOf(PERSON_SITES_SET_REF, luca.id)).slice(factsBefore);
    expect(made.map((fact) => [fact.outcome, fact.actor_name])).toEqual([["failed", franca.id]]);
  });

  it("check the session again under the lock of the team: a call whose session was closed, or ran out, while it waited ends failed and changes nothing", async () => {
    const placing = await ownRole("Assegna sedi ora", [
      { resource: "user", operation: "update", fields: ["sites"], scope: "all" },
    ]);
    const ivo = await newPerson("Ivo", "ivo@bottega-esempio.example");
    await setPersonRoles(business, COMPANY, marco, ivo.id, [placing]);
    for (const [why, end] of [
      ["signed out", "delete from weft_auth.sessions where token = $1"],
      [
        "ran out",
        "update weft_auth.sessions set expires_at = now() - interval '1 second' where token = $1",
      ],
    ] as const) {
      const session = await signedIn(ivo.id);
      const sitesBefore = await heldSites(luca.id);
      const factsBefore = (await factsOf(PERSON_SITES_SET_REF, luca.id)).length;
      const holder = await database.connect("admin");
      await holder.query("begin");
      await holder.query(TEAM_LOCK, [`weft.team:${COMPANY}`]);
      const call = setPersonSites(business, COMPANY, session, luca.id, [sites.milano]).catch(
        (caught: unknown) => caught,
      );
      await waitForLockWaiters(1);
      await admin.query(end, [session.credential.session]);
      await holder.query("commit");
      const error = await call;
      expect(error, why).toBeInstanceOf(ActionFailedError);
      expect((error as ActionFailedError).recorded, why).toBe("failed");
      expect(await heldSites(luca.id), why).toEqual(sitesBefore);
      const made = (await factsOf(PERSON_SITES_SET_REF, luca.id)).slice(factsBefore);
      expect(
        made.map((fact) => fact.outcome),
        why,
      ).toEqual(["failed"]);
    }
  });

  it("replace sites one after the other: each fact keeps the set the other left", async () => {
    const start = await heldSites(luca.id);
    const first = [sites.milano];
    const second = [sites.milano, sites.torino].sort();
    const factsBefore = (await factsOf(PERSON_SITES_SET_REF, luca.id)).length;
    const holder = await database.connect("admin");
    await holder.query("begin");
    await holder.query(TEAM_LOCK, [`weft.team:${COMPANY}`]);
    const calls = [
      setPersonSites(business, COMPANY, marco, luca.id, first),
      setPersonSites(business, COMPANY, marco, luca.id, second),
    ];
    await waitForLockWaiters(2);
    await holder.query("commit");
    await Promise.all(calls);
    const made = (await factsOf(PERSON_SITES_SET_REF, luca.id)).slice(factsBefore);
    expect(made.map((fact) => fact.outcome)).toEqual(["succeeded", "succeeded"]);
    expect(made[0]?.body).toEqual({ previous: start });
    const final = await heldSites(luca.id);
    const replaced = (made[1]?.body as { previous: string[] } | undefined)?.previous;
    // The second change replaced the set the first one wrote, and its own set is what remains.
    expect([replaced, final].sort()).toEqual([first, second].sort());
    expect(replaced).not.toEqual(final);
  });

  it("keep an owner when two owners take the role from each other at once", async () => {
    const sara = await newPerson("Sara", "sara@bottega-esempio.example");
    await setPersonRoles(business, COMPANY, marco, sara.id, [roles.owner as string]);
    const holder = await database.connect("admin");
    try {
      await holder.query("begin");
      await holder.query(TEAM_LOCK, [`weft.team:${COMPANY}`]);
      const calls = [
        setPersonRoles(business, COMPANY, marco, sara.id, [roles.sales as string]),
        setPersonRoles(business, COMPANY, sara, marco.id, [roles.sales as string]),
      ].map((call) => call.then(() => "succeeded" as const).catch((caught: unknown) => caught));
      await waitForLockWaiters(2);
      await holder.query("commit");
      const outcomes = await Promise.all(calls);
      expect(outcomes.filter((outcome) => outcome === "succeeded")).toHaveLength(1);
      const failed = outcomes.find((outcome) => outcome !== "succeeded");
      expect(failed).toBeInstanceOf(ActionFailedError);
      const owners = [...(await heldRoles(marco.id)), ...(await heldRoles(sara.id))].filter(
        (key) => key === "owner",
      );
      expect(owners).toHaveLength(1);
    } finally {
      // Marco stays an owner for any test after this one.
      await admin.query(
        `insert into weft.user_roles (company_id, user_id, role_id) values ($1, $2, $3)
         on conflict do nothing`,
        [COMPANY, marco.id, roles.owner],
      );
    }
  });
});

it("keeps the acceptance checklist owner-only and audits changed steps once", async () => {
  expect(await acceptanceChecklist(business, COMPANY, marco)).toBe("00000000");
  expect(await acceptanceChecklist(business, COMPANY, giulia)).toBeNull();
  expect(await acceptanceChecklist(business, COMPANY, giulia, "11111111")).toBeNull();
  for (const steps of ["10000000", "10000000", "11111111", "11111110"]) {
    expect(await acceptanceChecklist(business, COMPANY, marco, steps)).toBe(steps);
  }
  expect(await acceptanceChecklist(business, COMPANY, marco)).toBe("11111110");
  const facts = await admin.query(
    "select actor_name,target_id,outcome from weft.audit_facts where company_id=$1 and action_id='core.acceptance.changed'",
    [COMPANY],
  );
  expect(facts.rows).toEqual(
    Array(3).fill({ actor_name: marco.id, target_id: COMPANY, outcome: "succeeded" }),
  );
});

it.each([true, false])(
  "retains the original approval with a known source commit: %s",
  async (known) => {
    const legacy = await createTestDatabase({ migrate: false });
    try {
      const owner = await legacy.connect(MIGRATOR_ROLE);
      const shipped = await loadShippedMigrations();
      await migrate(owner, shipped, 51);
      const runtime = legacy.pool(RUNTIME_ROLE);
      const business = legacy.pool(BUSINESS_ROLE);
      await withCompany(runtime, COMPANY, (client) =>
        client.query("insert into weft.companies (id, name) values ($1, 'Example')", [COMPANY]),
      );
      const code = await issueInstallCode(runtime, COMPANY);
      const id = await createOwner(
        runtime,
        COMPANY,
        { code, name: "Owner", email: "owner@example.test" },
        fixtureHash,
      );
      const session = await openFullSession(legacy, id);
      await withCompany(business, COMPANY, async (client) => {
        await client.query("select weft.prove_session($1)", [session]);
        await client.query("select weft.acceptance_checklist('11111111')");
      });
      const admin = await legacy.connect("admin");
      const { rows } = await admin.query(
        "select occurred_at from weft.audit_facts where action_id='core.acceptance.changed'",
      );
      const commit = "a".repeat(40);
      vi.stubEnv("WEFT_VERSION", known ? commit : undefined);
      if (!known) vi.stubEnv("PATH", ""); // Git unavailable even with a checkout.
      await migrate(owner, shipped);
      const person = { kind: "user", id, credential: { kind: "web", session } } as const;
      const state = await acceptanceState(business, COMPANY, person);
      expect(state).toMatchObject({
        steps: known ? "11111111" : "00000000",
        approval: { version: known ? commit : "unknown", actor: id },
      });
      expect(new Date(state?.approval?.at ?? "")).toEqual(rows[0].occurred_at);
      vi.stubEnv("WEFT_VERSION", "b".repeat(40));
      expect(await acceptanceState(business, COMPANY, person, "11111111", commit)).toBeNull();
      expect(await acceptanceChecklist(business, COMPANY, person)).toBe("00000000");
    } finally {
      vi.unstubAllEnvs();
      await legacy.drop();
    }
  },
);
