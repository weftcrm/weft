// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import saluti from "@weft/plugin-saluti/manifest.json" with { type: "json" };
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { asViewer } from "../../src/contacts.ts";
import {
  BUSINESS_ROLE,
  changePlugin,
  createOwner,
  createPerson,
  installPlugin,
  issueInstallCode,
  JOBS_ROLE,
  listPlugins,
  MIGRATOR_ROLE,
  type PersonActor,
  pluginDeclarations,
  RUNTIME_ROLE,
  readRoles,
  setPersonRoles,
  sweepPlugins,
  withCompany,
} from "../../src/index.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";

const company = randomUUID();
const other = randomUUID();
const id = saluti.id;
const json = JSON.stringify(saluti);
const tomorrow = () => new Date("2030-10-12T12:00:00Z");
const deadline = () => new Date("2030-11-11T12:00:00Z");
const nextDay30 = () => new Date("2030-12-11T12:00:00Z");
const secondPast = () => new Date("2030-12-11T12:00:01Z");
const hash = async () => "hash-of-the-fixture-password";
let db: TestDatabase;
let runtime: pg.Pool;
let business: pg.Pool;
let jobs: pg.Pool;
let admin: pg.Client;
let owner: PersonActor;
let otherOwner: PersonActor;
let sales: PersonActor;

async function actor(personId: string): Promise<PersonActor> {
  return { kind: "user", id: personId, session: await openFullSession(db, personId) };
}

async function newCompany(companyId: string, name: string) {
  await withCompany(runtime, companyId, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, $2)", [companyId, name]),
  );
  const code = await issueInstallCode(runtime, companyId);
  return actor(
    await createOwner(
      runtime,
      companyId,
      {
        code,
        name,
        email: `${name.toLowerCase()}@example.test`,
      },
      hash,
    ),
  );
}

beforeAll(async () => {
  db = await createTestDatabase();
  runtime = new pg.Pool({ connectionString: db.urlFor(RUNTIME_ROLE) });
  business = new pg.Pool({ connectionString: db.urlFor(BUSINESS_ROLE) });
  jobs = new pg.Pool({ connectionString: db.urlFor(JOBS_ROLE) });
  admin = await db.connect("admin");
  owner = await newCompany(company, "Marco");
  // Production allows one company. Exercise RLS with a real second tenant.
  await admin.query("drop index weft.companies_one_company");
  otherOwner = await newCompany(other, "Paolo");
  const personId = await createPerson(
    business,
    company,
    owner,
    { name: "Giulia", email: "giulia@example.test" },
    hash,
  );
  const role = (await readRoles(business, company, owner)).find((r) => r.readyKey === "sales");
  if (role === undefined) throw new Error("Missing ready Sales role");
  await setPersonRoles(business, company, owner, personId, [role.id]);
  sales = await actor(personId);
});

afterAll(async () => {
  await Promise.all([runtime?.end(), business?.end(), jobs?.end()]);
  await db?.drop();
});

function perform(operation: "disable" | "uninstall", plugin = id, clock = tomorrow) {
  return changePlugin(business, company, owner, operation, plugin, clock);
}

async function keepGreeting(plugin: string) {
  return asViewer(business, company, owner, async (client) => {
    const result = await client.query(
      "select weft.plugin_data_put($1, 'saluti.greeting', 'hello', 'Ciao', '{\"language\":\"it\"}') as answer",
      [plugin],
    );
    return result.rows[0]?.answer;
  });
}

async function search(plugin: string) {
  return asViewer(business, company, owner, async (client) => {
    const result = await client.query("select * from weft.plugin_search($1, 'ci')", [plugin]);
    return result.rows;
  });
}

async function queued(plugin: string) {
  return withCompany(jobs, company, async (client) => {
    const result = await client.query(
      "select weft.plugin_job_queue($1, 'daily_greeting') as answer",
      [plugin],
    );
    return result.rows[0]?.answer;
  });
}

const surfaces = ["ui", "actions", "jobs", "search", "events"] as const;
const greeting = [{ resource: "saluti.greeting", record_key: "hello", label: "Ciao" }];

it("admits only a checked manifest and disables every declared path and the job just queued", async () => {
  const refused = await installPlugin(
    runtime,
    company,
    owner,
    json.replace("Europe/Rome", "Factory"),
    tomorrow,
  );
  expect(refused).toMatchObject({
    answer: "manifest",
    refusal: { issues: [{ code: "value", path: "manifest.jobs[0].timezone" }] },
  });
  expect(await listPlugins(business, company, owner, tomorrow)).toEqual([]);
  expect(
    (await admin.query("select id from weft.audit_facts where target_kind = 'plugin'")).rowCount,
  ).toBe(0);
  const installs = await Promise.all([
    installPlugin(runtime, company, owner, json, tomorrow),
    installPlugin(runtime, company, owner, json, tomorrow),
  ]);
  expect(installs.map((result) => result.answer).sort()).toEqual(["installed", "unchanged"]);
  expect(await listPlugins(business, company, owner, tomorrow)).toEqual([
    {
      plugin_id: id,
      version: saluti.version,
      publisher: saluti.publisher,
      state: "enabled",
      retain_until: null,
    },
  ]);
  const active = await Promise.all(
    surfaces.map((surface) => pluginDeclarations(business, company, sales, id, surface)),
  );
  expect(active).toEqual([
    saluti.ui,
    saluti.actions.map((action) => ({ ...action, calls: [] })),
    saluti.jobs,
    saluti.data.search,
    saluti.events,
  ]);
  expect(await keepGreeting(id)).toBe("saved");
  expect(await search(id)).toEqual(greeting);
  expect(await queued(id)).toBe("queued");
  expect(await queued(id)).toBe("unchanged");
  expect(await perform("disable")).toEqual({ answer: "disabled" });
  expect(await perform("disable")).toEqual({ answer: "unchanged" });
  expect(
    await Promise.all(
      surfaces.map((surface) => pluginDeclarations(business, company, sales, id, surface)),
    ),
  ).toEqual([null, null, null, null, null]);
  expect(await search(id)).toEqual([]);
  expect(await queued(id)).toBe("missing");
  expect(await keepGreeting(id)).toBe("missing");
  expect(
    (await admin.query("select state from weft.plugin_jobs where company_id = $1", [company])).rows,
  ).toEqual([{ state: "cancelled" }]);
  expect(
    await installPlugin(
      runtime,
      company,
      owner,
      JSON.stringify({ ...saluti, version: "2.0.0" }),
      tomorrow,
    ),
  ).toEqual({ answer: "install_conflict" });
  expect(await installPlugin(runtime, company, owner, json, tomorrow)).toEqual({
    answer: "enabled",
  });
  expect(await search(id)).toEqual(greeting);
  expect(
    (await admin.query("select state from weft.plugin_jobs where company_id = $1", [company])).rows,
  ).toEqual([{ state: "cancelled" }]);
  const audit = await admin.query(
    `select f.action_id, f.actor_kind, f.actor_name, f.occurred_at, c.body
       from weft.audit_facts f join weft.audit_content c on c.fact_id = f.id
      where f.company_id = $1 and f.target_kind = 'plugin' order by f.action_id`,
    [company],
  );
  expect(audit.rows).toEqual(
    ["disabled", "enabled", "installed"].map((change) => ({
      action_id: `core.plugin.${change}`,
      actor_kind: "user",
      actor_name: owner.id,
      occurred_at: tomorrow(),
      body: { id, version: saluti.version, publisher: saluti.publisher },
    })),
  );
});

it("keeps the original deadline, restores at 30 days and purges one second later", async () => {
  const plugin = "com.example.retention";
  const grants = [{ resource: "core.contact", op: "read", fields: ["name"] }];
  const installed = { ...saluti, id: plugin, data: { ...saluti.data, grants } };
  const card = JSON.stringify(installed);
  const updated = JSON.stringify({ ...installed, version: "1.1.0" });
  const foreign = JSON.stringify({ ...saluti, id: plugin, publisher: "another" });
  expect(await installPlugin(runtime, company, owner, card, tomorrow)).toEqual({
    answer: "installed",
  });
  expect(await keepGreeting(plugin)).toBe("saved");
  expect(await queued(plugin)).toBe("queued");
  expect(await perform("uninstall", plugin)).toEqual({ answer: "uninstalled" });
  expect(await perform("uninstall", plugin, deadline)).toEqual({ answer: "unchanged" });
  expect(await perform("disable", plugin)).toEqual({ answer: "invalid_transition" });
  expect(await search(plugin)).toEqual([]);
  expect(await queued(plugin)).toBe("missing");
  expect(
    (await listPlugins(business, company, owner, deadline))?.find(
      (row) => row.plugin_id === plugin,
    ),
  ).toEqual({
    plugin_id: plugin,
    version: saluti.version,
    publisher: saluti.publisher,
    state: "uninstalled_retained",
    retain_until: deadline(),
  });
  expect(await sweepPlugins(jobs, company, deadline)).toBe(0);
  expect(await installPlugin(runtime, company, owner, foreign, deadline)).toEqual({
    answer: "publisher_mismatch",
  });
  expect(await installPlugin(runtime, company, owner, updated, deadline)).toEqual({
    answer: "restored",
  });
  expect(await search(plugin)).toEqual(greeting);
  const stored = await admin.query(
    `select d.value, p.id, p.manifest#>'{data,grants}' as grants from weft.plugin_data d join weft.plugins p on d.plugin = p.id
      where p.plugin_id = $1 and p.company_id = $2`,
    [plugin, company],
  );
  expect(stored.rows.map((row) => row.value)).toEqual([{ language: "it" }]);
  expect(stored.rows.map((row) => row.grants)).toEqual([grants]);
  const original = stored.rows[0]?.id;
  expect(await perform("uninstall", plugin, deadline)).toEqual({ answer: "uninstalled" });
  expect(await sweepPlugins(jobs, company, nextDay30)).toBe(0);
  expect(await sweepPlugins(jobs, company, secondPast)).toBe(1);
  expect(await sweepPlugins(jobs, company, secondPast)).toBe(0);
  expect(await installPlugin(runtime, company, owner, foreign, secondPast)).toEqual({
    answer: "installed",
  });
  const remaining = await admin.query(
    `select p.manifest->>'publisher' as publisher, p.manifest#>'{data,grants}' as grants,
            (select count(*)::int from weft.plugin_jobs j where j.plugin = $3) as jobs,
            (select count(*)::int from weft.plugin_data d where d.plugin = $3) as data
      from weft.plugins p where p.plugin_id = $1 and p.company_id = $2`,
    [plugin, company, original],
  );
  expect(remaining.rows).toEqual([{ publisher: "another", grants: [], jobs: 0, data: 0 }]);
  expect(await search(plugin)).toEqual([]);
  const audit = await admin.query(
    `select f.action_id, f.actor_kind, f.actor_name, f.occurred_at, c.body
       from weft.audit_facts f join weft.audit_content c on c.fact_id = f.id
      where f.target_id = $1 order by f.action_id, f.occurred_at`,
    [original],
  );
  expect(audit.rows).toEqual(
    [
      ["installed", "user", owner.id, tomorrow(), "1.0.0"],
      ["purged", "system", "plugin_retention", secondPast(), "1.1.0"],
      ["restored", "user", owner.id, deadline(), "1.1.0"],
      ["uninstalled", "user", owner.id, tomorrow(), "1.0.0"],
      ["uninstalled", "user", owner.id, deadline(), "1.1.0"],
    ].map(([event, actorKind, actorName, at, version]) => ({
      action_id: `core.plugin.${event}`,
      actor_kind: actorKind,
      actor_name: actorName,
      occurred_at: at,
      body: { id: plugin, version, publisher: saluti.publisher },
    })),
  );
});

it("purges an expired installation on install before the retention pass sees it", async () => {
  const plugin = "com.example.expired";
  const card = JSON.stringify({ ...saluti, id: plugin });
  const replacement = JSON.stringify({ ...saluti, id: plugin, publisher: "another" });
  expect(await installPlugin(runtime, company, owner, card, tomorrow)).toEqual({
    answer: "installed",
  });
  expect(await keepGreeting(plugin)).toBe("saved");
  expect(await queued(plugin)).toBe("queued");
  expect(await perform("uninstall", plugin)).toEqual({ answer: "uninstalled" });
  expect(await installPlugin(runtime, company, owner, replacement, secondPast)).toEqual({
    answer: "installed",
  });
  expect(await search(plugin)).toEqual([]);
  expect(await sweepPlugins(jobs, company, secondPast)).toBe(0);
  expect(
    (await listPlugins(business, company, owner, secondPast))?.find(
      (row) => row.plugin_id === plugin,
    ),
  ).toEqual({
    plugin_id: plugin,
    version: saluti.version,
    publisher: "another",
    state: "enabled",
    retain_until: null,
  });
});

it("checks plugin-management rights and forces tenant policies on all three tables", async () => {
  const plugin = "com.example.isolation";
  const card = JSON.stringify({ ...saluti, id: plugin });
  expect(await installPlugin(runtime, company, sales, card, tomorrow)).toEqual({
    answer: "denied",
  });
  expect(await installPlugin(runtime, company, otherOwner, card, tomorrow)).toEqual({
    answer: "denied",
  });
  expect(await installPlugin(runtime, company, owner, card, tomorrow)).toEqual({
    answer: "installed",
  });
  expect(await keepGreeting(plugin)).toBe("saved");
  expect(await queued(plugin)).toBe("queued");
  expect(await listPlugins(business, company, sales, tomorrow)).toBeNull();
  expect(await listPlugins(business, other, otherOwner, tomorrow)).toEqual([]);
  expect(await changePlugin(business, company, sales, "disable", plugin, tomorrow)).toEqual({
    answer: "denied",
  });
  expect(await changePlugin(business, company, otherOwner, "uninstall", plugin, tomorrow)).toEqual({
    answer: "denied",
  });
  expect(await changePlugin(business, other, otherOwner, "uninstall", plugin, tomorrow)).toEqual({
    answer: "missing",
  });
  expect(await pluginDeclarations(business, other, otherOwner, plugin, "actions")).toBeNull();
  await expect(
    asViewer(business, company, owner, (client) =>
      client.query("select weft.plugin_install($1, $2, $3, $4)", [
        owner.session,
        owner.id,
        card,
        tomorrow(),
      ]),
    ),
  ).rejects.toMatchObject({ code: "42501" });
  const migrator = new pg.Pool({ connectionString: db.urlFor(MIGRATOR_ROLE) });
  try {
    const visible = (tenant: string) =>
      withCompany(
        migrator,
        tenant,
        async (client) =>
          (
            await client.query(
              `select (select count(*)::int from weft.plugins) as plugins,
                (select count(*)::int from weft.plugin_data) as data,
                (select count(*)::int from weft.plugin_jobs) as jobs`,
            )
          ).rows,
      );
    expect(await visible(company)).toEqual([{ plugins: 4, data: 2, jobs: 2 }]);
    expect(await visible(other)).toEqual([{ plugins: 0, data: 0, jobs: 0 }]);
    await expect(
      withCompany(migrator, other, (client) =>
        client.query(
          "insert into weft.plugins (company_id, plugin_id, manifest, state) values ($1, $2, $3, 'enabled')",
          [company, "com.example.blocked", '{"id":"com.example.blocked"}'],
        ),
      ),
    ).rejects.toMatchObject({ code: "42501" });
  } finally {
    await migrator.end();
  }
});
