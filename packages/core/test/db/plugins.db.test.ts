// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { checkManifestJson } from "@weft/plugin-manifest";
import saluti from "@weft/plugin-saluti/manifest.json" with { type: "json" };
import type pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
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
  pluginSlot,
  RUNTIME_ROLE,
  readRoles,
  searchAuditActor,
  setPersonRoles,
  sweepPlugins,
  withCompany,
} from "../../src/index.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";

const company = randomUUID();
const other = randomUUID();
const id = saluti.id;
const json = JSON.stringify(saluti);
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
  runtime = db.pool(RUNTIME_ROLE);
  business = db.pool(BUSINESS_ROLE);
  jobs = db.pool(JOBS_ROLE);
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
  await db?.drop();
});

function perform(operation: "enable" | "disable" | "uninstall", plugin = id) {
  return changePlugin(business, company, owner, operation, plugin);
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
    business,
    company,
    owner,
    json.replace("Europe/Rome", "Factory"),
  );
  expect(refused).toMatchObject({
    answer: "manifest",
    refusal: { issues: [{ code: "value", path: "manifest.jobs[0].timezone" }] },
  });
  expect(await listPlugins(business, company, owner)).toEqual([]);
  expect(
    (await admin.query("select id from weft.audit_facts where target_kind = 'plugin'")).rowCount,
  ).toBe(0);
  const installs = await Promise.all([
    installPlugin(business, company, owner, json),
    installPlugin(business, company, owner, json),
  ]);
  expect(installs.map((result) => result.answer).sort()).toEqual(["installed", "unchanged"]);
  expect(await listPlugins(business, company, owner)).toEqual([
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
  expect(await pluginSlot(business, company, sales, "contact.detail.tab")).toEqual([
    { plugin_id: id, declaration: saluti.ui[0] },
  ]);
  expect(await pluginSlot(business, other, otherOwner, "contact.detail.tab")).toEqual([]);
  expect(await keepGreeting(id)).toBe("saved");
  expect(await search(id)).toEqual(greeting);
  expect(await queued(id)).toBe("queued");
  expect(await queued(id)).toBe("unchanged");
  expect(await perform("disable")).toEqual({ answer: "disabled" });
  expect(await pluginSlot(business, company, sales, "contact.detail.tab")).toEqual([]);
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
    await installPlugin(business, company, owner, JSON.stringify({ ...saluti, version: "2.0.0" })),
  ).toEqual({ answer: "install_conflict" });
  expect(await installPlugin(business, company, owner, json)).toEqual({
    answer: "enabled",
  });
  expect(await search(id)).toEqual(greeting);
  expect(
    (await admin.query("select state from weft.plugin_jobs where company_id = $1", [company])).rows,
  ).toEqual([{ state: "cancelled" }]);
  expect(await facts(await installation(id))).toEqual([
    fact("disabled", "succeeded", id),
    fact("enabled", "succeeded", id),
    fact("installed", "succeeded", id),
    fact("installed", "failed"),
  ]);
});

async function installation(plugin: string): Promise<string> {
  const result = await admin.query<{ id: string }>(
    "select id from weft.plugins where company_id = $1 and plugin_id = $2",
    [company, plugin],
  );
  const stored = result.rows[0]?.id;
  if (stored === undefined) throw new Error("Missing test installation");
  return stored;
}

async function expire(plugin: string) {
  await admin.query(
    "update weft.plugins set retain_until = statement_timestamp() - interval '1 second' where id = $1",
    [await installation(plugin)],
  );
}

async function facts(target: string) {
  return (
    await admin.query(
      `select f.action_id, f.actor_kind, f.actor_name, f.via, f.outcome, c.body
       from weft.audit_facts f left join weft.audit_content c on c.fact_id = f.id
      where f.target_id = $1 order by f.action_id, f.occurred_at`,
      [target],
    )
  ).rows;
}

it("keeps the original deadline, restores at 30 days and purges one second later", async () => {
  const plugin = "com.example.retention";
  const grants = [{ resource: "core.contact", op: "read", fields: ["name"] }];
  const installed = { ...saluti, id: plugin, data: { ...saluti.data, grants } };
  const card = JSON.stringify(installed);
  const updated = checkManifestJson(JSON.stringify({ ...installed, version: "1.1.0" }));
  if (!updated.ok) throw new Error("Missing valid update card");
  const foreign = JSON.stringify({ ...saluti, id: plugin, publisher: "another" });
  expect(await installPlugin(business, company, owner, card)).toEqual({ answer: "installed" });
  const original = await installation(plugin);
  expect(await keepGreeting(plugin)).toBe("saved");
  expect(await queued(plugin)).toBe("queued");
  expect(await perform("uninstall", plugin)).toEqual({ answer: "uninstalled" });
  expect(await search(plugin)).toEqual([]);
  expect(await queued(plugin)).toBe("missing");
  const deadline = (await listPlugins(business, company, owner))?.find(
    (p) => p.plugin_id === plugin,
  )?.retain_until;
  expect(deadline).toBeInstanceOf(Date);
  expect(await perform("uninstall", plugin)).toEqual({ answer: "unchanged" });
  expect(
    (await listPlugins(business, company, owner))?.find((p) => p.plugin_id === plugin)
      ?.retain_until,
  ).toEqual(deadline);
  expect(await perform("disable", plugin)).toEqual({ answer: "invalid_transition" });
  expect(await installPlugin(business, company, owner, foreign)).toEqual({
    answer: "publisher_mismatch",
  });

  // One statement timestamp makes the deadline and the operation exactly equal.
  await admin.query(`create function pg_temp.at_deadline(p_target uuid, p_card text)
    returns text language plpgsql as $$
    begin
      update weft.plugins set retain_until = statement_timestamp() where id = p_target;
      if p_card is null then return weft.sweep_plugins()::text; end if;
      return weft.plugin_install(p_card);
    end $$`);
  await admin.query("begin");
  try {
    await admin.query("select set_config('weft.company_id', $1, true)", [company]);
    await admin.query("select weft.prove_session($1)", [owner.session]);
    expect(
      (await admin.query("select pg_temp.at_deadline($1, null) as answer", [original])).rows,
    ).toEqual([{ answer: "0" }]);
    expect(
      (
        await admin.query("select pg_temp.at_deadline($1, $2) as answer", [
          original,
          JSON.stringify(updated.manifest),
        ])
      ).rows,
    ).toEqual([{ answer: "restored" }]);
    await admin.query("commit");
  } finally {
    await admin.query("rollback");
  }
  expect(await installation(plugin)).toBe(original);
  expect(await search(plugin)).toEqual(greeting);
  const stored = await admin.query(
    `select d.value, p.manifest#>'{data,grants}' as grants
      from weft.plugin_data d join weft.plugins p on d.plugin = p.id where p.id = $1`,
    [original],
  );
  expect(stored.rows).toEqual([{ value: { language: "it" }, grants }]);
  expect(await perform("uninstall", plugin)).toEqual({ answer: "uninstalled" });
  await expire(plugin);
  expect(await sweepPlugins(jobs, company)).toBe(1);
  expect(await sweepPlugins(jobs, company)).toBe(0);
  expect(await installPlugin(business, company, owner, foreign)).toEqual({ answer: "installed" });
  expect(await installation(plugin)).not.toBe(original);
  const remaining = await admin.query(
    `select (select count(*)::int from weft.plugins where id = $1) as plugins,
            (select count(*)::int from weft.plugin_jobs where plugin = $1) as jobs,
            (select count(*)::int from weft.plugin_data where plugin = $1) as data`,
    [original],
  );
  expect(remaining.rows).toEqual([{ plugins: 0, jobs: 0, data: 0 }]);
  expect(await search(plugin)).toEqual([]);
  expect(await facts(original)).toEqual([
    fact("disabled", "failed"),
    fact("installed", "succeeded", plugin),
    fact("installed", "failed"),
    fact("purged", "succeeded", plugin, "1.1.0", "system"),
    fact("restored", "succeeded", plugin, "1.1.0"),
    fact("uninstalled", "succeeded", plugin),
    fact("uninstalled", "succeeded", plugin, "1.1.0"),
  ]);
});

function fact(
  event: string,
  outcome: "succeeded" | "failed",
  plugin?: string,
  version = saluti.version,
  kind = "user",
) {
  return {
    action_id: `core.plugin.${event}`,
    actor_kind: kind,
    actor_name: kind === "user" ? owner.id : "plugin_retention",
    via: kind === "user" ? "web" : "cli",
    outcome,
    body: plugin === undefined ? null : { previous: [plugin, version, saluti.publisher] },
  };
}

it("attributes the purge performed during install to the installing person", async () => {
  const plugin = "com.example.expired";
  const card = JSON.stringify({ ...saluti, id: plugin });
  const replacement = JSON.stringify({ ...saluti, id: plugin, publisher: "another" });
  expect(await installPlugin(business, company, owner, card)).toEqual({ answer: "installed" });
  const original = await installation(plugin);
  expect(await keepGreeting(plugin)).toBe("saved");
  expect(await queued(plugin)).toBe("queued");
  expect(await perform("uninstall", plugin)).toEqual({ answer: "uninstalled" });
  await expire(plugin);
  expect(await installPlugin(business, company, owner, replacement)).toEqual({
    answer: "installed",
  });
  expect(await search(plugin)).toEqual([]);
  expect(await sweepPlugins(jobs, company)).toBe(0);
  expect(await facts(original)).toEqual([
    fact("installed", "succeeded", plugin),
    fact("purged", "succeeded", plugin),
    fact("uninstalled", "succeeded", plugin),
  ]);
  const actorAudit = await searchAuditActor(
    business,
    company,
    owner,
    owner.id,
    "Review plugin retention",
  );
  expect(
    actorAudit.rows.some((row) => row.target === original && row.action === "core.plugin.purged"),
  ).toBe(true);
});

it("uses database time for the deadline and audit and refuses caller timestamps", async () => {
  const plugin = "com.example.clock";
  const card = JSON.stringify({ ...saluti, id: plugin });
  await installPlugin(business, company, owner, card);
  const target = await installation(plugin);
  for (const date of ["1970-01-01", "9999-12-31"]) {
    await expect(
      asViewer(business, company, owner, (c) =>
        c.query("select weft.plugin_change('uninstall', $1, $2::timestamptz)", [plugin, date]),
      ),
    ).rejects.toMatchObject({ code: "42883" });
    await expect(
      asViewer(business, company, owner, (c) =>
        c.query("select weft.plugin_install($1::text, $2::uuid, $3::text, $4::timestamptz)", [
          owner.session,
          owner.id,
          card,
          date,
        ]),
      ),
    ).rejects.toMatchObject({ code: "42883" });
    await expect(
      withCompany(jobs, company, (c) =>
        c.query("select weft.sweep_plugins($1::timestamptz)", [date]),
      ),
    ).rejects.toMatchObject({ code: "42883" });
  }
  expect(await facts(target)).toEqual([fact("installed", "succeeded", plugin)]);
  const receipt = await asViewer(business, company, owner, (c) =>
    c.query(
      "select weft.plugin_change('uninstall', $1) as answer, statement_timestamp()::text as at",
      [plugin],
    ),
  );
  expect(receipt.rows[0]?.answer).toBe("uninstalled");
  const time = await admin.query(
    `select p.retain_until = $2::timestamptz + interval '720 hours' as deadline,
            f.occurred_at = c.created_at as same_time,
            c.expires_at - c.created_at = interval '365 days' as audit_expiry,
            f.occurred_at between statement_timestamp() - interval '1 minute'
                              and statement_timestamp() as recent
       from weft.plugins p join weft.audit_facts f on f.target_id = p.id
       join weft.audit_content c on c.fact_id = f.id
      where p.id = $1 and f.action_id = 'core.plugin.uninstalled'`,
    [target, receipt.rows[0]?.at],
  );
  expect(time.rows).toEqual([
    { deadline: true, same_time: true, audit_expiry: true, recent: true },
  ]);
});

async function waitingOn(pid: number, event: string) {
  await vi.waitFor(
    async () => {
      const found = await admin.query(
        `select 1 from pg_stat_activity a where a.datname = current_database()
        and $1 = any(pg_blocking_pids(a.pid)) and a.wait_event = $2`,
        [pid, event],
      );
      expect(found.rowCount).toBe(1);
    },
    { timeout: 2000, interval: 20 },
  );
}

async function backend(c: pg.ClientBase): Promise<number> {
  const pid = (await c.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]?.pid;
  if (pid === undefined) throw new Error("Missing backend process ID");
  return pid;
}

it("refuses a concurrent queue request after the disable commits", async () => {
  const plugin = "com.example.job-race";
  await installPlugin(business, company, owner, JSON.stringify({ ...saluti, id: plugin }));
  expect(await queued(plugin)).toBe("queued");
  let enqueue: ReturnType<typeof queued> | undefined;
  try {
    await asViewer(business, company, owner, async (c) => {
      expect(
        (await c.query("select weft.plugin_change('disable', $1) as answer", [plugin])).rows,
      ).toEqual([{ answer: "disabled" }]);
      enqueue = queued(plugin);
      await waitingOn(await backend(c), "transactionid");
    });
  } finally {
    await enqueue;
  }
  expect(await enqueue).toBe("missing");
  const state = await admin.query("select state from weft.plugin_jobs where plugin = $1", [
    await installation(plugin),
  ]);
  expect(state.rows).toEqual([{ state: "cancelled" }]);
});

it("skips a locked expired row and installs cleanly if the sweep commits first", async () => {
  const plugin = "com.example.sweep-race";
  const card = JSON.stringify({ ...saluti, id: plugin });
  await installPlugin(business, company, owner, card);
  const original = await installation(plugin);
  await keepGreeting(plugin);
  await perform("uninstall", plugin);
  await expire(plugin);
  // The test holds only the installation lock. Sweep must skip it.
  await admin.query("begin");
  try {
    await admin.query("select id from weft.plugins where id = $1 for update", [original]);
    await withCompany(jobs, company, async (c) => {
      await c.query("set local lock_timeout = '500ms'");
      expect((await c.query("select weft.sweep_plugins() as n")).rows).toEqual([{ n: 0 }]);
    });
  } finally {
    await admin.query("rollback");
  }
  // The installer can still see the retained version while the sweep is
  // uncommitted. Its row lock must re-read after the deletion commits.
  await admin.query(
    "update weft.plugins set retain_until = statement_timestamp() + interval '1 day' where id = $1",
    [original],
  );
  let reinstall: ReturnType<typeof installPlugin> | undefined;
  const sweeper = await db.connect("admin");
  await sweeper.query("begin");
  try {
    await sweeper.query("select set_config('weft.company_id', $1, true)", [company]);
    await sweeper.query(
      "update weft.plugins set retain_until = statement_timestamp() - interval '1 second' where id = $1",
      [original],
    );
    await sweeper.query("set local role weft_jobs");
    expect((await sweeper.query("select weft.sweep_plugins() as n")).rows).toEqual([{ n: 1 }]);
    reinstall = installPlugin(business, company, owner, card);
    await waitingOn(await backend(sweeper), "transactionid");
    await sweeper.query("commit");
  } finally {
    await sweeper.query("rollback");
    await reinstall;
  }
  expect(await reinstall).toEqual({ answer: "installed" });
  expect(await installation(plugin)).not.toBe(original);
  expect(await search(plugin)).toEqual([]);
  expect(await facts(original)).toEqual([
    fact("installed", "succeeded", plugin),
    fact("purged", "succeeded", plugin, saluti.version, "system"),
    fact("uninstalled", "succeeded", plugin),
  ]);
});

it("orders disable behind uninstall on the team lock and audits its refusal", async () => {
  const plugin = "com.example.management-race";
  await installPlugin(business, company, owner, JSON.stringify({ ...saluti, id: plugin }));
  const target = await installation(plugin);
  let disable: ReturnType<typeof perform> | undefined;
  try {
    await asViewer(business, company, owner, async (c) => {
      expect(
        (await c.query("select weft.plugin_change('uninstall', $1) as answer", [plugin])).rows,
      ).toEqual([{ answer: "uninstalled" }]);
      disable = perform("disable", plugin);
      await waitingOn(await backend(c), "advisory");
    });
  } finally {
    await disable;
  }
  expect(await disable).toEqual({ answer: "invalid_transition" });
  expect(await facts(target)).toEqual([
    fact("disabled", "failed"),
    fact("installed", "succeeded", plugin),
    fact("uninstalled", "succeeded", plugin),
  ]);
});

it("checks plugin-management rights and forces tenant policies on all three tables", async () => {
  const plugin = "com.example.isolation";
  const card = JSON.stringify({ ...saluti, id: plugin });
  expect(await installPlugin(business, company, sales, card)).toEqual({
    answer: "denied",
  });
  expect(await installPlugin(business, company, otherOwner, card)).toEqual({
    answer: "denied",
  });
  expect(await installPlugin(business, company, owner, card)).toEqual({
    answer: "installed",
  });
  expect(await keepGreeting(plugin)).toBe("saved");
  expect(await queued(plugin)).toBe("queued");
  expect(await listPlugins(business, company, sales)).toBeNull();
  expect(await listPlugins(business, other, otherOwner)).toEqual([]);
  expect(await changePlugin(business, company, sales, "disable", plugin)).toEqual({
    answer: "denied",
  });
  expect(await changePlugin(business, company, otherOwner, "uninstall", plugin)).toEqual({
    answer: "denied",
  });
  expect(await changePlugin(business, other, otherOwner, "uninstall", plugin)).toEqual({
    answer: "missing",
  });
  expect(await pluginDeclarations(business, other, otherOwner, plugin, "actions")).toBeNull();
  await expect(
    withCompany(runtime, company, (c) => c.query("select weft.plugin_install($1)", [card])),
  ).rejects.toMatchObject({ code: "42501" });
  const denied = await admin.query(
    `select action_id, outcome, via from weft.audit_facts
      where company_id = $1 and actor_name = $2 and target_kind = 'plugin' order by action_id`,
    [company, sales.id],
  );
  expect(denied.rows).toEqual([
    { action_id: "core.plugin.disabled", outcome: "failed", via: "web" },
    { action_id: "core.plugin.installed", outcome: "failed", via: "web" },
  ]);
  const target = await installation(plugin);
  const migrator = db.pool(MIGRATOR_ROLE);
  const visible = (tenant: string) =>
    withCompany(
      migrator,
      tenant,
      async (client) =>
        (
          await client.query(
            `select (select count(*)::int from weft.plugins where id = $1) as plugins,
                (select count(*)::int from weft.plugin_data where plugin = $1) as data,
                (select count(*)::int from weft.plugin_jobs where plugin = $1) as jobs`,
            [target],
          )
        ).rows,
    );
  expect(await visible(company)).toEqual([{ plugins: 1, data: 1, jobs: 1 }]);
  expect(await visible(other)).toEqual([{ plugins: 0, data: 0, jobs: 0 }]);
  for (const [sql, values] of [
    [
      "insert into weft.plugins (company_id, plugin_id, manifest, state) values ($1, $2, $3, 'enabled')",
      [company, "com.example.blocked", `{"id":"com.example.blocked"}`],
    ],
    [
      "insert into weft.plugin_data (company_id, plugin, resource, record_key, label, value) values ($1, $2, 'saluti.greeting', 'foreign', 'Ciao', '{}')",
      [company, target],
    ],
    [
      "insert into weft.plugin_jobs (company_id, plugin, job_key) values ($1, $2, 'foreign')",
      [company, target],
    ],
  ] as const) {
    await expect(
      withCompany(migrator, other, (client) => client.query(sql, [...values])),
    ).rejects.toMatchObject({ code: "42501" });
  }
});

it("refuses a different publisher on enabled and disabled installations", async () => {
  const plugin = "com.example.publisher";
  await installPlugin(business, company, owner, JSON.stringify({ ...saluti, id: plugin }));
  const target = await installation(plugin);
  const otherCard = JSON.stringify({ ...saluti, id: plugin, publisher: "another" });
  expect(await installPlugin(business, company, owner, otherCard)).toEqual({
    answer: "publisher_mismatch",
  });
  expect(await perform("disable", plugin)).toEqual({ answer: "disabled" });
  expect(await installPlugin(business, company, owner, otherCard)).toEqual({
    answer: "publisher_mismatch",
  });
  expect(await installation(plugin)).toBe(target);
  expect(
    (await listPlugins(business, company, owner))?.find((p) => p.plugin_id === plugin),
  ).toMatchObject({ state: "disabled", publisher: saluti.publisher });
  expect(await facts(target)).toEqual([
    fact("disabled", "succeeded", plugin),
    fact("installed", "succeeded", plugin),
    fact("installed", "failed"),
    fact("installed", "failed"),
  ]);
  expect(await perform("enable", plugin)).toEqual({ answer: "enabled" });
});

it("refuses malformed declarations at the business database boundary", async () => {
  const plugin = "com.example.bad-card";
  const card = checkManifestJson(JSON.stringify({ ...saluti, id: plugin }));
  if (!card.ok) throw new Error("Missing valid fixture card");
  for (const fields of [
    { jobs: "x" },
    { ui: { slot: "contact.detail.tab" } },
    { ui: [{ ...saluti.ui[0], kind: "script" }] },
    { actions: [{ ...card.manifest.actions[0], calls: [{}] }] },
    { events: { emits: [{ id: "saluti.event", version: 1, fields: [3] }], subscribes: [] } },
    {
      data: {
        ...card.manifest.data,
        grants: [{ resource: "core.contact", op: "read", fields: "*" }],
      },
    },
  ]) {
    const malformed = JSON.stringify({ ...card.manifest, ...fields });
    expect(checkManifestJson(malformed).ok).toBe(false);
    expect(
      await asViewer(business, company, owner, (c) =>
        c.query("select weft.plugin_install($1) as answer", [malformed]),
      ).then((r) => r.rows),
    ).toEqual([{ answer: "invalid" }]);
  }
  expect(await pluginDeclarations(business, company, owner, plugin, "ui")).toBeNull();
});

it("refuses a success fact without the lifecycle team-effect receipt", async () => {
  const target = randomUUID();
  await expect(
    asViewer(business, company, owner, async (c) => {
      const call = randomUUID();
      await c.query(
        `select weft.open_person_attempt($1, 'web',
      'core.plugin.installed', 1, 'plugin', $2, 'plugin_test', 60)`,
        [call, target],
      );
      await c.query("select weft.finish_person_call($1, $2)", [
        call,
        JSON.stringify({ previous: [id, saluti.version, saluti.publisher] }),
      ]);
    }),
  ).rejects.toMatchObject({ code: "42501" });
  expect(await facts(target)).toEqual([]);
});

it("returns the first eight enabled declarations for the proved viewer", async () => {
  const pluginIds = Array.from({ length: 9 }, (_, index) => `com.example.tab-${index}`);
  const slot = "contact.detail.tab";
  const listed = async () =>
    (await pluginSlot(business, other, otherOwner, slot)).map(({ plugin_id }) => plugin_id);

  // Insert in reverse order to distinguish ordering from insertion order.
  for (const pluginId of [...pluginIds].reverse()) {
    expect(
      await installPlugin(
        business,
        other,
        otherOwner,
        JSON.stringify({
          ...saluti,
          id: pluginId,
        }),
      ),
    ).toEqual({ answer: "installed" });
  }
  expect(await listed()).toEqual(pluginIds.slice(0, 8));
  const [first] = pluginIds;
  expect(await changePlugin(business, other, otherOwner, "disable", first ?? "")).toEqual({
    answer: "disabled",
  });
  expect(await listed()).toEqual(pluginIds.slice(1));
});

it("installs the normalized Vendite and Bottega fixtures", async () => {
  for (const name of ["vendite", "bottega"]) {
    const file = new URL(
      `../../../plugin-manifest/fixtures/${name}.manifest.json`,
      import.meta.url,
    );
    const json = await readFile(file, "utf8");
    const checked = checkManifestJson(json);
    if (!checked.ok) throw new Error(`Invalid fixture: ${name}`);
    expect(await installPlugin(business, company, owner, json), name).toEqual({
      answer: "installed",
    });
    const saved = await admin.query(
      "select manifest, state from weft.plugins where company_id = $1 and plugin_id = $2",
      [company, checked.manifest.id],
    );
    expect(saved.rows, name).toEqual([{ manifest: checked.manifest, state: "enabled" }]);
  }
});
