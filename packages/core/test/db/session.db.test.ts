// SPDX-License-Identifier: AGPL-3.0-only
// The runtime connection check against databases damaged on purpose. Each test
// has its own fresh database: grants, and defaults for a role in one database,
// belong to that database, so they never reach other test files. A default for a
// role in every database is set only on a throwaway role.
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { loadShippedMigrations, migrate } from "../../src/admin.ts";
import {
  ASSISTANT_ROLE,
  BUSINESS_ROLE,
  COMPANY_SETTING,
  createPool,
  INTENDED_GRANTS,
  JOBS_ROLE,
  MIGRATOR_ROLE,
  type PoolOptions,
  RUNTIME_ROLE,
  readDatabaseStatus,
  runtimeConnectionProblems,
  sessionGrants,
  UnsafeConnectionError,
} from "../../src/index.ts";
import { createTestDatabase, type TestDatabase } from "../../src/testing.ts";

const databases: TestDatabase[] = [];
const extraRoles: string[] = [];

async function freshDatabase(): Promise<TestDatabase> {
  const database = await createTestDatabase();
  databases.push(database);
  return database;
}

afterEach(async () => {
  await Promise.all(databases.splice(0).map((database) => database.drop()));
});

afterAll(async () => {
  if (extraRoles.length === 0) return;
  const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await admin.connect();
  try {
    for (const role of extraRoles) {
      await admin.query(`drop role if exists ${admin.escapeIdentifier(role)}`);
    }
  } finally {
    await admin.end();
  }
});

/** The problems the runtime check finds for `role`, on a new connection to `url`. */
async function problemsAt(url: string, role: string): Promise<string[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await runtimeConnectionProblems(client, role);
  } finally {
    await client.end();
  }
}

/** Every schema with a function of Weft, for one statement. */
async function schemas(admin: pg.ClientBase): Promise<string> {
  const { rows } = await admin.query<{ list: string }>(
    `select string_agg(quote_ident(nspname), ', ') as list from pg_namespace
      where nspname like 'weft%'`,
  );
  return rows[0]?.list ?? "";
}

/** What a checked pool does with a new connection to `url`: the refusal, or nothing. */
async function poolRefusal(url: string, options: PoolOptions = {}): Promise<unknown> {
  const pool = createPool(url, options);
  try {
    await pool.query("select 1");
    return undefined;
  } catch (error) {
    return error;
  } finally {
    await pool.end();
  }
}

describe("runtime connection check", () => {
  it("finds exactly the privileges the migrations grant, for every runtime role", async () => {
    const database = await freshDatabase();
    for (const role of [RUNTIME_ROLE, JOBS_ROLE, BUSINESS_ROLE, ASSISTANT_ROLE] as const) {
      const client = await database.connect(role);
      const held = await sessionGrants(client);
      expect(
        held.filter((grant) => grant.public || grant.grantable),
        role,
      ).toEqual([]);
      expect(held.map((grant) => grant.grant).sort(), role).toEqual(
        [...(INTENDED_GRANTS[role] ?? [])].sort(),
      );
      expect(await runtimeConnectionProblems(client, role), role).toEqual([]);
    }
  });

  it("refuses privileges no migration grants, held by the role or through PUBLIC", async () => {
    const database = await freshDatabase();
    const admin = await database.connect("admin");
    // TRUNCATE is not governed by row-level security: it empties every company's rows.
    await admin.query(`grant truncate on weft.sites to ${RUNTIME_ROLE}`);
    await admin.query(`grant update (company_id) on weft.sites to ${RUNTIME_ROLE}`);
    await admin.query(`grant update (name) on weft.companies to ${RUNTIME_ROLE} with grant option`);
    await admin.query("grant select on weft.companies to public");
    // A function keeps the default ACL, which lets PUBLIC execute it.
    await admin.query("create function public.helper() returns int language sql as 'select 1'");
    await admin.query(
      `alter default privileges for role weft_migrator in schema weft grant select on tables to ${RUNTIME_ROLE}`,
    );

    const found = await problemsAt(database.urlFor(RUNTIME_ROLE), RUNTIME_ROLE);

    expect(found.sort()).toEqual(
      [
        "the role holds table weft.sites: TRUNCATE, which no migration grants",
        "the role holds column weft.sites.company_id: UPDATE, which no migration grants",
        "the role holds column weft.companies.name: UPDATE with grant option",
        "PUBLIC holds table weft.companies: SELECT, which no migration grants",
        "PUBLIC holds function public.helper(): EXECUTE, which no migration grants",
        "the role holds default privileges on new tables in schema weft created by weft_migrator: SELECT, which no migration grants",
      ].sort(),
    );
    expect(await poolRefusal(database.urlFor(RUNTIME_ROLE))).toBeInstanceOf(UnsafeConnectionError);

    // Once the excess grants are gone, the runtime role passes again.
    await admin.query(`revoke truncate, update (company_id) on weft.sites from ${RUNTIME_ROLE}`);
    await admin.query(
      `revoke grant option for update (name) on weft.companies from ${RUNTIME_ROLE}`,
    );
    await admin.query("revoke select on weft.companies from public");
    await admin.query("revoke execute on function public.helper() from public");
    await admin.query(
      `alter default privileges for role weft_migrator in schema weft revoke select on tables from ${RUNTIME_ROLE}`,
    );
    expect(await problemsAt(database.urlFor(RUNTIME_ROLE), RUNTIME_ROLE)).toEqual([]);
  });

  it("refuses a role that misses any function of its list, and names each one", async () => {
    const database = await freshDatabase();
    const admin = await database.connect("admin");
    for (const role of [RUNTIME_ROLE, JOBS_ROLE, BUSINESS_ROLE, ASSISTANT_ROLE] as const) {
      const listed = (INTENDED_GRANTS[role] ?? [])
        .filter((grant) => grant.startsWith("function "))
        .map((grant) => grant.replace(": EXECUTE", ""));
      expect(listed.length, role).toBeGreaterThan(5);
      // Every function of the list goes at once: none may be left out of the answer.
      await admin.query(
        `revoke execute on all functions in schema ${await schemas(admin)} from ${role}`,
      );
      const url = database.urlFor(role);
      const why =
        "a grant was revoked or its migration is not applied: the role has no EXECUTE on ";
      expect((await problemsAt(url, role)).sort(), role).toEqual(
        listed.map((name) => why + name).sort(),
      );
      expect(await poolRefusal(url, { role }), role).toMatchObject({
        name: "UnsafeConnectionError",
        behind: false,
      });
      // The step of the installer that runs early is the only one that may go on.
      expect(await poolRefusal(url, { role, behind: true }), role).toBeUndefined();
    }
  }, 30_000);

  it("says that the migrations are missing when a new app meets an old database", async () => {
    const database = await createTestDatabase({ migrate: false });
    databases.push(database);
    const migrator = await database.connect(MIGRATOR_ROLE);
    const migrations = await loadShippedMigrations();
    await migrate(migrator, migrations.slice(0, 129));
    const url = database.urlFor(BUSINESS_ROLE);
    const refused = (await poolRefusal(url, { role: BUSINESS_ROLE })) as UnsafeConnectionError;
    expect(refused).toMatchObject({ name: "UnsafeConnectionError", behind: true });
    const missing =
      "the migrations of this version are not all applied: the database has no function ";
    expect(refused.problems.map((problem) => problem.split("(")[0]).sort()).toEqual(
      ["price_link", "price_withdraw", "quote_line_add_checked", "quote_line_offer"].map(
        (name) => `${missing}weft.${name}`,
      ),
    );
    expect(refused.message).toContain(refused.problems[0]);
    // Migration 0130 gives nothing to this role, so the status page still counts the migrations.
    const runtime = createPool(database.urlFor(RUNTIME_ROLE));
    try {
      expect(await readDatabaseStatus(runtime)).toMatchObject({
        migrations: { applied: 129, total: migrations.length, upToDate: false },
      });
    } finally {
      await runtime.end();
    }
    // The same address works once the update is finished.
    await migrate(migrator, migrations);
    expect(await poolRefusal(url, { role: BUSINESS_ROLE })).toBeUndefined();
  }, 30_000);

  // Shared-runner CI duration reached 4410 ms, including database creation.
  it("refuses a session that starts with a company context, wherever it is set", async () => {
    const database = await freshDatabase();
    const admin = await database.connect("admin");
    const name = admin.escapeIdentifier(database.name);
    const company = randomUUID();
    await admin.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [
      company,
    ]);
    const startsWithContext = `the session starts with a company context (${COMPANY_SETTING} is set)`;

    // A default of the runtime role in this database.
    await admin.query(
      `alter role ${RUNTIME_ROLE} in database ${name} set ${COMPANY_SETTING} = '${company}'`,
    );
    expect(await problemsAt(database.urlFor(RUNTIME_ROLE), RUNTIME_ROLE)).toEqual([
      `a default of the role in this database sets ${COMPANY_SETTING}`,
      startsWithContext,
    ]);
    // Why it matters: outside withCompany() the preset company's rows are visible.
    const exposed = await database.connect(RUNTIME_ROLE);
    const visible = await exposed.query<{ n: number }>(
      "select count(*)::int as n from weft.companies",
    );
    expect(visible.rows[0]?.n).toBe(1);
    expect(await poolRefusal(database.urlFor(RUNTIME_ROLE))).toBeInstanceOf(UnsafeConnectionError);
    await admin.query(`alter role ${RUNTIME_ROLE} in database ${name} reset ${COMPANY_SETTING}`);

    // A default of the database, for every role.
    await admin.query(`alter database ${name} set ${COMPANY_SETTING} = '${company}'`);
    expect(await problemsAt(database.urlFor(RUNTIME_ROLE), RUNTIME_ROLE)).toEqual([
      `a default of the database sets ${COMPANY_SETTING}`,
      startsWithContext,
    ]);
    await admin.query(`alter database ${name} reset ${COMPANY_SETTING}`);

    // The connection options.
    const withOptions = new URL(database.urlFor(RUNTIME_ROLE));
    withOptions.searchParams.set("options", `-c ${COMPANY_SETTING}=${company}`);
    expect(await problemsAt(withOptions.toString(), RUNTIME_ROLE)).toEqual([
      `the session starts with a company context (${COMPANY_SETTING} is set by the connection options)`,
    ]);
    expect(await poolRefusal(withOptions.toString())).toBeInstanceOf(UnsafeConnectionError);

    // A default of a role in every database, on a throwaway role.
    const preset = `weft_c${randomBytes(4).toString("hex")}`;
    extraRoles.push(preset);
    const presetName = admin.escapeIdentifier(preset);
    await admin.query(`create role ${presetName} login nosuperuser noinherit`);
    await admin.query(`grant connect on database ${name} to ${presetName}`);
    await admin.query(`alter role ${presetName} set ${COMPANY_SETTING} = '${company}'`);
    const presetUrl = new URL(database.adminUrl);
    presetUrl.username = preset;
    presetUrl.password = "";
    expect(await problemsAt(presetUrl.toString(), preset)).toEqual([
      `a default of the role sets ${COMPANY_SETTING}`,
      startsWithContext,
    ]);

    // Without the defaults, the runtime role starts with no context and passes.
    const clean = await database.connect(RUNTIME_ROLE);
    const setting = await clean.query<{ value: string | null }>(
      "select pg_catalog.current_setting($1, true) as value",
      [COMPANY_SETTING],
    );
    expect(setting.rows[0]?.value ?? "").toBe("");
    expect(await runtimeConnectionProblems(clean, RUNTIME_ROLE)).toEqual([]);
  }, 15_000);
});
