// SPDX-License-Identifier: AGPL-3.0-only

import { resolve4 } from "node:dns/promises";
import { EventEmitter } from "node:events";
import { request } from "node:https";
import { Readable } from "node:stream";
import { selectedContext } from "../../src/ai/policy.ts";
import {
  changeDelegation,
  connectorStatus,
  dispatchResponse,
} from "../../src/connectors/responses.ts";
import { vaultKeys } from "../../src/connectors/vault.ts";
import { declaredHistory, internalDeclaration, liveConsent } from "../../src/plugin-context.ts";
import { acceptQuoteFixture } from "../paper-fixture.ts";

vi.mock("node:dns/promises", () => ({ resolve4: vi.fn() }));
vi.mock("node:https", () => ({ request: vi.fn() }));

import { execFileSync } from "node:child_process";
import { createHash, createHmac, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkManifestJson, fieldPersons } from "@weft/plugin-manifest";
import saluti from "@weft/plugin-saluti/manifest.json" with { type: "json" };
import { reserveHistoricalNumbers } from "@weft/plugin-sdk/import";
import type pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { pendingEffects, sendOnce, verifyEffect } from "../../src/connectors/effects.ts";
import { changeInbound, listInbound, receiveInbound } from "../../src/connectors/inbound.ts";
import { changeConnector, listConnectors, useConnector } from "../../src/connectors/vault.ts";
import { asViewer } from "../../src/contacts.ts";
import {
  AFTER_SALES,
  afterSalesDay,
  answerConsent,
  BUSINESS_ROLE,
  CONVERSATIONS_ID,
  changeAfterSales,
  changePlugin,
  checkIncomingDuplicates,
  closeImportSession,
  consentFile,
  consentOptions,
  contactIdFromSeed,
  createContact,
  createOwner,
  createPerson,
  createPrivatePluginPackage,
  createSite,
  declareHistoricalConsent,
  downloadSalesCopy,
  encodePrivateTrustConfig,
  hashImportToken,
  importAfterSales,
  importAsset,
  importContact,
  importConversation,
  importPayment,
  importSalesRevision,
  importSubjectRecord,
  inspectPrivatePluginPackage,
  installOfficialPlugin,
  installPlugin,
  installPrivatePlugin,
  issueAssetLink,
  issueConsent,
  issueInstallCode,
  issuePluginContext,
  JOBS_ROLE,
  listContactPrivateAssets,
  listPluginIntegrityFailures,
  listPluginRecords,
  listPlugins,
  listSalesRevisions,
  loadOfficialPlugin,
  loadPrivatePlugin,
  MIGRATOR_ROLE,
  mergeContacts,
  openAssetDownload,
  openConsent,
  openImportSession,
  openPrivateModelAsset,
  type PluginContextTarget,
  parsePrivateTrustConfig,
  pluginDeclarations,
  pluginNumber,
  pluginSlot,
  projectPluginContact,
  projectPluginEvent,
  projectPluginEventForDispatch,
  publishContactFields,
  RUNTIME_ROLE,
  readAfterSales,
  readContact,
  readContactCustomFields,
  readConversationThread,
  readPayments,
  readPluginRecord,
  readRoles,
  readSalesRevision,
  releasePluginContext,
  reservePluginNumber,
  restorePlugin,
  reviewRecord,
  revokeAsset,
  searchAuditActor,
  setAssetImportLimit,
  setContactCustomValue,
  setPersonRoles,
  setPersonSites,
  sweepPlugins,
  sweepPurposeErasures,
  undoPluginRecord,
  unmergeContacts,
  withCompany,
  writePluginRecord,
} from "../../src/index.ts";
import {
  ArtefactChanged,
  ArtefactMismatch,
  readArtefactFile,
  writeArtefact,
} from "../../src/plugin-runner/artefact-store.ts";
import { pluginFlow } from "../../src/plugin-runner/flow.ts";
import { runnerFingerprint, TARGET_REPORT } from "../../src/plugin-runner/gate.ts";
import { startTargetPluginRunner } from "../../src/plugin-runner/index.ts";
import { TARGET_KEY } from "../../src/plugin-runner/report-key.ts";
import { REPORT_PROBES } from "../../src/plugin-runner/report-probes.ts";
import * as supervisor from "../../src/plugin-runner/supervisor.ts";
import {
  TARGET_BASE,
  TARGET_DEADLINES,
  TARGET_LIMITS,
} from "../../src/plugin-runner/target-profile.ts";
import type { WebActor } from "../../src/testing.ts";
import {
  createTestDatabase,
  openFullSession,
  sampleConsentCard,
  sampleSalesRevision,
  type TestDatabase,
} from "../../src/testing.ts";
import { publicConfig, signReport } from "../barrier/sign-report.ts";
import { applyMutant } from "./purpose-erasure.mutants.ts";

vi.mock("../../src/plugin-runner/artefact-store.ts", { spy: true });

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
let owner: WebActor;
let otherOwner: WebActor;
let sales: WebActor;

async function actor(personId: string): Promise<WebActor> {
  return {
    kind: "user",
    id: personId,
    credential: { kind: "web" as const, session: await openFullSession(db, personId) },
  };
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
  await applyMutant(admin, process.env.WEFT_PURPOSE_MUTANT);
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
  const updated = checkManifestJson(JSON.stringify({ ...installed, version: "1.2.0" }));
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
    await admin.query("select weft.prove_session($1)", [owner.credential.session]);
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
    fact("purged", "succeeded", plugin, "1.2.0", "system"),
    fact("restored", "succeeded", plugin, "1.2.0"),
    fact("uninstalled", "succeeded", plugin),
    fact("uninstalled", "succeeded", plugin, "1.2.0"),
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
          owner.credential.session,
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
    await waitingOn(await backend(sweeper), "advisory");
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

it("rechecks stored version, action, slot and capability contracts before loading declarations", async () => {
  const plugin = "com.example.reload-fixture";
  const [tab] = saluti.ui;
  if (!tab) throw new Error("Missing Saluti view");
  const json = JSON.stringify({
    ...saluti,
    id: plugin,
    ui: [tab, { ...tab, slot: "app.menu" }],
  });
  expect(await installPlugin(business, company, owner, json)).toEqual({ answer: "installed" });
  const refused = vi.fn();
  const actions = () => pluginDeclarations(business, company, sales, plugin, "actions", refused);
  const isVisible = async (slot: string) =>
    (await pluginSlot(business, company, sales, slot, refused)).some(
      ({ plugin_id }) => plugin_id === plugin,
    );
  const write = (value: unknown) =>
    admin.query("update weft.plugins set manifest = $3 where company_id = $1 and plugin_id = $2", [
      company,
      plugin,
      JSON.stringify(value),
    ]);

  const admitted = checkManifestJson(json);
  if (!admitted.ok) throw new Error("Missing valid reload fixture");
  const card = admitted.manifest;
  try {
    expect(await actions()).toEqual(card.actions);
    expect(await isVisible("contact.detail.tab")).toBe(true);
    expect(await isVisible("app.menu")).toBe(true);
    expect(await pluginDeclarations(business, other, otherOwner, plugin, "actions")).toBeNull();

    for (const [patch, code, path] of [
      [{ unknown: true }, "unknown_property", "manifest"],
      [{ engines: { weft: ">1.0.0 <1.0.1" } }, "version_range", "manifest.engines.weft"],
      [
        { providesCapabilities: { "sample.unknown": "1" } },
        "capability",
        'manifest.providesCapabilities["sample.unknown"]',
      ],
      [
        { actions: [{ ...card.actions[0], unknown: true }] },
        "unknown_property",
        "manifest.actions[0]",
      ],
      [
        { ui: [...card.ui, { ...tab, slot: "app.unknown" }] },
        "unknown_slot",
        "manifest.ui[2].slot",
      ],
      [{ ui: {} }, "type", "manifest.ui"],
      [{ unknown: "x".repeat(262_145) }, "size", "manifest"],
    ] as const) {
      refused.mockClear();
      await write({ ...card, ...patch });
      expect(await actions()).toBeNull();
      expect(await isVisible("contact.detail.tab")).toBe(false);
      expect(await isVisible("app.menu")).toBe(false);
      expect(refused.mock.calls).toEqual(
        Array.from({ length: 3 }, () => [{ plugin_id: plugin, code, path }]),
      );
      const installed = await listPlugins(business, company, owner, { checkManifests: true });
      expect(installed?.find(({ plugin_id }) => plugin_id === plugin)).toMatchObject({
        state: "enabled",
        manifestIssue: { code, path },
      });
    }

    expect(await listPlugins(business, company, sales, { checkManifests: true })).toBeNull();
    await write(card);
    const installed = await listPlugins(business, company, owner, { checkManifests: true });
    expect(installed?.find(({ plugin_id }) => plugin_id === plugin)?.manifestIssue).toBeUndefined();
    expect(await actions()).toEqual(card.actions);
    expect(await changePlugin(business, company, owner, "disable", plugin)).toEqual({
      answer: "disabled",
    });
    expect(await actions()).toBeNull();
    expect(await isVisible("contact.detail.tab")).toBe(false);
  } finally {
    await admin.query("delete from weft.plugins where company_id = $1 and plugin_id = $2", [
      company,
      plugin,
    ]);
  }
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
  const refused = vi.fn();
  const listed = async () =>
    (await pluginSlot(business, other, otherOwner, slot, refused)).map(
      ({ plugin_id }) => plugin_id,
    );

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

  const oversized = "com.example.before-tabs";
  expect(
    await installPlugin(business, other, otherOwner, JSON.stringify({ ...saluti, id: oversized })),
  ).toEqual({ answer: "installed" });
  try {
    await admin.query(
      "update weft.plugins set manifest = manifest || jsonb_build_object('unknown', repeat('x', 262145)) where company_id = $1 and plugin_id = $2",
      [other, oversized],
    );
    expect(await listed()).toEqual(pluginIds.slice(1));
    expect(refused.mock.calls).toEqual([
      [{ plugin_id: oversized, code: "size", path: "manifest" }],
    ]);
  } finally {
    await admin.query("delete from weft.plugins where company_id = $1 and plugin_id = $2", [
      other,
      oversized,
    ]);
  }
});

it("refuses missing sales capabilities and a conflicting official card", async () => {
  const bottegaFile = new URL(
    "../../../plugin-manifest/fixtures/bottega.manifest.json",
    import.meta.url,
  );
  const bottegaJson = await readFile(bottegaFile, "utf8");
  const bottega = checkManifestJson(bottegaJson);
  if (!bottega.ok) throw new Error("Invalid fixture: bottega");
  expect(await installPlugin(business, company, owner, bottegaJson)).toEqual({
    answer: "engine_mismatch",
  });
  expect(
    await installPlugin(
      business,
      company,
      owner,
      JSON.stringify({ ...JSON.parse(bottegaJson), engines: saluti.engines }),
    ),
  ).toEqual({
    answer: "capability_missing",
  });
  const saved = await admin.query(
    "select manifest, state from weft.plugins where company_id = $1 and plugin_id = $2",
    [company, bottega.manifest.id],
  );
  expect(saved.rows).toEqual([]);

  const venditeFile = new URL(
    "../../../plugin-manifest/fixtures/vendite.manifest.json",
    import.meta.url,
  );
  const venditeJson = await readFile(venditeFile, "utf8");
  const vendite = checkManifestJson(venditeJson);
  if (!vendite.ok) throw new Error("Invalid fixture: vendite");
  expect(await installPlugin(business, company, owner, venditeJson)).toEqual({
    answer: "install_conflict",
  });
  const official = await admin.query(
    "select plugin_id from weft.plugins where company_id = $1 and plugin_id = $2",
    [company, vendite.manifest.id],
  );
  expect(official.rows).toEqual([]);
});

const contactName = "Anna Bianchi";
const contactPhone = "+390200000000";
const denied = { answer: "denied" };
const nameProjection = { answer: "ok", fields: { name: contactName } };
let contextSiteId: string | undefined;

async function contextContact() {
  contextSiteId ??= await createSite(business, company, owner, "Milano");
  return createContact(business, company, owner, {
    name: contactName,
    kind: "person",
    phone: contactPhone,
    email: "anna@example.test",
    siteId: contextSiteId,
  });
}

function contextCard(plugin: string, fields: string[], subscription: string[] = [], op = "read") {
  return JSON.stringify({
    ...saluti,
    id: plugin,
    data: { ...saluti.data, grants: [{ resource: "core.contact", op, fields }] },
    events: {
      emits: [],
      subscribes: subscription.length
        ? [{ id: "core.contact.created", version: 1, fields: subscription }]
        : [],
    },
  });
}

async function needToken(
  target: PluginContextTarget,
  parent?: { pluginId: string; token: string },
) {
  const token = await issuePluginContext(business, target, parent);
  if (!token) throw new Error("Missing plugin context");
  return token;
}

it("fences runner event delivery and replays one audited mutation", async () => {
  const plugin = "com.example.runner-events";
  const oldFact = await contactCreatedFact(await contextContact());
  const manifest = JSON.parse(contextCard(plugin, ["contact_id", "name"], ["contact_id"]));
  manifest.data.grants.push({
    resource: "saluti.greeting",
    op: "create",
    fields: ["record_key", "label", "value"],
  });
  expect(await installPlugin(business, company, owner, JSON.stringify(manifest))).toEqual({
    answer: "installed",
  });
  const installed = await installation(plugin);
  const contact = await contextContact();
  const fact = await contactCreatedFact(contact);
  const key = randomUUID();
  const digest = "f".repeat(64);
  const tokenHash = randomBytes(32);
  async function ask(sql: string, values: readonly unknown[], tenant = company): Promise<unknown> {
    return withCompany(jobs, tenant, async (client) => {
      const { rows } = await client.query<{ result: unknown }>(`select ${sql} as result`, [
        ...values,
      ]);
      return rows[0]?.result;
    });
  }
  const issue = (event: string, token: Buffer = tokenHash, tenant = company) =>
    ask(
      "weft.plugin_event_context_issue($1,$2,$3,$4,$5,$6)",
      [installed, event, token, digest, manifest.publisher, manifest.version],
      tenant,
    );
  const take = (audience = digest) =>
    ask("weft.plugin_event_context_take($1,$2,$3)", [installed, tokenHash, audience]);
  const write = (
    value: string,
    token: Buffer = tokenHash,
    resource = "saluti.greeting",
    receipt = key,
    record = "first",
  ) =>
    ask("weft.plugin_event_create_record($1,$2,$3,$4,$5,$6,$7,$8)", [
      installed,
      token,
      digest,
      receipt,
      resource,
      record,
      "Example label",
      JSON.stringify(value),
    ]);
  expect(await issue(oldFact)).toBe("denied");
  expect(await issue(fact, tokenHash, other)).toBe("denied");
  expect(await issue(fact, Buffer.alloc(33))).toBe("denied");
  const before = (await admin.query<{ now: Date }>("select clock_timestamp() as now")).rows[0]?.now;
  expect(await issue(fact)).toBe("issued");
  expect(await issue(fact, randomBytes(32))).toBe("busy");
  const lease = (
    await admin.query<{ expires_at: Date; now: Date }>(
      "select expires_at, clock_timestamp() as now from weft.plugin_event_contexts where installation = $1",
      [installed],
    )
  ).rows[0];
  if (!before || !lease) throw new Error("Missing TTL fixture");
  expect(lease.expires_at.getTime() - before.getTime()).toBeGreaterThanOrEqual(30_000);
  expect(lease.expires_at.getTime() - lease.now.getTime()).toBeLessThanOrEqual(30_000);
  expect(await write("First")).toBe("context_denied");
  expect(await take("e".repeat(64))).toBeNull();
  expect(await take()).toEqual({ contact_id: contact });
  expect(await take()).toBeNull();
  expect(await write("First", randomBytes(32))).toBe("context_denied");
  expect(await write("First", tokenHash, "other.greeting")).toBe("denied");
  expect((await Promise.all([write("First"), write("First")])).sort()).toEqual([
    "replayed",
    "saved",
  ]);
  expect(await write("Changed")).toBe("idempotency_conflict");
  expect(
    (
      await admin.query(
        "select value from weft.plugin_data where company_id = $1 and plugin = $2",
        [company, installed],
      )
    ).rows,
  ).toEqual([{ value: "First" }]);
  expect(
    (
      await admin.query(
        `select f.outcome, c.body from weft.audit_facts f join weft.audit_content c on c.fact_id = f.id
          where f.action_id = 'core.plugin.data.created' and f.target_id = $1`,
        [installed],
      )
    ).rows,
  ).toEqual([
    {
      outcome: "succeeded",
      body: {
        installation: installed,
        acting_for_user: null,
        fact,
        resource: "saluti.greeting",
        record_key: "first",
      },
    },
  ]);
  await admin.query(
    `insert into weft.plugin_write_receipts (company_id, installation, idempotency_key, input_hash)
     select $1, $2, gen_random_uuid(), sha256(int4send(n)) from generate_series(1, 2046) n`,
    [company, installed],
  );
  const last = randomUUID();
  expect(await write("First", tokenHash, "saluti.greeting", last, "last")).toBe("saved");
  expect(await write("First", tokenHash, "saluti.greeting", last, "last")).toBe("replayed");
  expect(
    (
      await admin.query(
        `select r.contact=f.target_id as own from weft.plugin_write_receipts r, weft.audit_facts f
          where r.idempotency_key=$1 and f.id=$2`,
        [last, fact],
      )
    ).rows,
  ).toEqual([{ own: true }]);
  expect(await write("First", tokenHash, "saluti.greeting", randomUUID(), "over")).toBe(
    "receipt_limit",
  );
  expect(
    (
      await admin.query(
        "select count(*)::int as count from weft.plugin_write_receipts where installation = $1",
        [installed],
      )
    ).rows,
  ).toEqual([{ count: 2048 }]);

  await admin.query(
    "update weft.plugins set manifest = jsonb_set(manifest, '{data,export}', 'true') where id = $1",
    [installed],
  );
  expect(await write("First")).toBe("context_denied");
  const expired = randomBytes(32);
  expect(await issue(fact, expired)).toBe("issued");
  expect(
    await ask("weft.plugin_event_context_take($1,$2,$3)", [installed, expired, digest]),
  ).toEqual({ contact_id: contact });
  await admin.query(
    "update weft.plugin_event_contexts set expires_at = clock_timestamp() where installation = $1",
    [installed],
  );
  expect(await write("First", expired)).toBe("context_denied");

  const target: PluginContextTarget = {
    companyId: company,
    actor: owner,
    pluginId: plugin,
    operation: "core.contact.read@1",
    targetId: contact,
  };
  const personBearer = await needToken(target);
  const personHash = createHash("sha256").update(personBearer).digest();
  const audience = (codeDigest: string) =>
    asViewer(business, company, owner, (client) =>
      client.query("select installation from weft.plugin_runner_person($1,$2,$3,$4,$5,$6)", [
        personHash,
        plugin,
        contact,
        codeDigest,
        manifest.publisher,
        manifest.version,
      ]),
    );
  expect((await audience(digest)).rows).toEqual([{ installation: installed }]);
  expect((await audience("e".repeat(64))).rows).toEqual([]);
  expect((await audience(digest)).rows).toEqual([{ installation: installed }]);
  expect(await perform("disable", plugin)).toEqual({ answer: "disabled" });
  expect(await write("First")).toBe("context_denied");
  expect(await perform("enable", plugin)).toEqual({ answer: "enabled" });
  expect(await issue(fact)).toBe("denied");
  expect(await take()).toBeNull();
});

it("binds contact context to tenant, user, plugin, operation and record", async () => {
  const target: PluginContextTarget = {
    companyId: company,
    actor: owner,
    operation: "core.contact.read@1",
    pluginId: "com.example.context-bound",
    targetId: await contextContact(),
  };
  const card = contextCard(target.pluginId, ["name", "phone"]);
  expect(await installPlugin(business, company, owner, card)).toEqual({ answer: "installed" });
  expect(await installPlugin(business, other, otherOwner, card)).toEqual({ answer: "installed" });
  const token = await needToken(target);
  const read = (scope: PluginContextTarget, value = token, fields = ["name"]) =>
    projectPluginContact(business, scope, value, fields);
  expect(await read(target, token, ["phone", "name"])).toEqual({
    answer: "ok",
    fields: { name: contactName, phone: [contactPhone] },
  });
  expect(await read(target, token, ["name", "phone", "email"])).toEqual(denied);
  expect(await read(target, token, ["name", "name"])).toEqual(denied);
  expect(await read(target, token, [])).toEqual(denied);
  expect(await read({ ...target, companyId: other, actor: otherOwner })).toEqual(denied);
  expect(await read({ ...target, actor: sales })).toEqual(denied);
  const nextSession = { ...target, actor: await actor(owner.id) };
  expect(await read(nextSession)).toEqual(denied);
  await releasePluginContext(business, nextSession, token);
  expect(await read(target)).toEqual(nameProjection);
  expect(
    await read({
      ...target,
      actor: { ...owner, credential: { kind: "web" as const, session: sales.credential.session } },
    }),
  ).toEqual(denied);
  expect(await read({ ...target, pluginId: id })).toEqual(denied);
  expect(await read({ ...target, targetId: randomUUID() })).toEqual(denied);
  expect(await read(target, randomBytes(32).toString("hex"))).toEqual(denied);
  expect((await issuePluginContext(business, { ...target, actor: sales })) === null).toBe(true);
  expect(
    await projectPluginEvent(business, { ...target, operation: "core.contact.created@1" }, token),
  ).toEqual(denied);

  const digest = createHash("sha256").update(token, "ascii").digest();
  const before = await admin.query(
    `select plugin_chain, fields, expires_at > clock_timestamp() as live,
            (extract(epoch from expires_at - issued_at) * 1000000)::int as ttl_us
       from weft.plugin_contexts where token_hash = $1`,
    [digest],
  );
  expect(before.rows).toEqual([
    { plugin_chain: [target.pluginId], fields: ["name", "phone"], live: true, ttl_us: 30_000_000 },
  ]);
  await asViewer(business, company, owner, async (client) => {
    const direct = await client.query(
      "select weft.plugin_context_project($1, $2, $3, $4, $5) as projection",
      [digest, target.pluginId, "core.contact.created@1", target.targetId, null],
    );
    expect(direct.rows).toEqual([{ projection: null }]);
  });
  // The verifier accepts a time only from its private SQL caller. Pin the
  // microsecond boundary without depending on wall-clock timing in CI.
  await asViewer(db.pool(MIGRATOR_ROLE), company, owner, async (client) => {
    const boundary = await client.query(
      `select step, (weft.plugin_context_for($1, $2, $3, $4, $5,
                    c.expires_at + step * interval '1 microsecond')).id is not null as valid
         from weft.plugin_contexts c cross join generate_series(-1, 1) step
        where c.token_hash = $1 order by step`,
      [digest, owner.id, target.pluginId, target.operation, target.targetId],
    );
    expect(boundary.rows).toEqual([
      { step: -1, valid: true },
      { step: 0, valid: false },
      { step: 1, valid: false },
    ]);
  });
  await admin.query(
    "update weft.plugin_contexts set expires_at = clock_timestamp() where token_hash = $1",
    [digest],
  );
  expect(await read(target)).toEqual(denied);

  if (!contextSiteId) throw new Error("Missing test site");
  await setPersonSites(business, company, owner, sales.id, [contextSiteId]);
  const assigned: PluginContextTarget = {
    ...target,
    actor: sales,
    targetId: await createContact(business, company, sales, {
      kind: "person",
      name: contactName,
      siteId: contextSiteId,
    }),
  };
  const assignedToken = await needToken(assigned);
  expect(await read(assigned, assignedToken)).toEqual(nameProjection);
  const updateOnly = { ...target, pluginId: "com.example.context-update-only" };
  expect(
    await installPlugin(
      business,
      company,
      owner,
      contextCard(updateOnly.pluginId, ["name"], [], "update"),
    ),
  ).toEqual({ answer: "installed" });
  expect((await issuePluginContext(business, updateOnly)) === null).toBe(true);

  await setPersonSites(business, company, owner, sales.id, []);
  expect(await read(assigned, assignedToken)).toEqual(denied);
});

it("intersects contact grants at the user field boundary on issuance and reuse", async () => {
  await contextContact();
  if (!contextSiteId) throw new Error("Missing test site");
  await setPersonSites(business, company, owner, sales.id, [contextSiteId]);
  const target: PluginContextTarget = {
    companyId: company,
    actor: sales,
    operation: "core.contact.read@1",
    pluginId: "com.example.context-field-mask",
    targetId: await createContact(business, company, sales, {
      kind: "person",
      name: contactName,
      phone: contactPhone,
      siteId: contextSiteId,
    }),
  };
  expect(
    await installPlugin(business, company, owner, contextCard(target.pluginId, ["name", "phone"])),
  ).toEqual({ answer: "installed" });
  const original = await needToken(target);
  expect(await projectPluginContact(business, target, original, ["name", "phone"])).toEqual({
    answer: "ok",
    fields: { name: contactName, phone: [contactPhone] },
  });
  const grants = (
    await admin.query<{ id: string; fields: string[] }>(
      `update weft.role_grants g set fields = array_remove(g.fields, 'phone')
        from weft.roles r where r.id = g.role_id and r.company_id = $1
         and r.ready_key = 'sales' and g.resource = 'contact' and g.operation = 'read'
         and 'phone' = any(g.fields) returning g.id, g.fields`,
      [company],
    )
  ).rows;
  expect(grants.length).toBe(1);
  try {
    expect(await projectPluginContact(business, target, original, ["name"])).toEqual(denied);
    const narrowed = await needToken(target);
    expect(await projectPluginContact(business, target, narrowed, ["name"])).toEqual(
      nameProjection,
    );
    expect(await projectPluginContact(business, target, narrowed, ["phone"])).toEqual(denied);
  } finally {
    for (const grant of grants) {
      await admin.query("update weft.role_grants set fields = $2 where id = $1", [
        grant.id,
        [...grant.fields, "phone"],
      ]);
    }
    await setPersonSites(business, company, owner, sales.id, []);
  }
});

it("narrows every delegated context and refuses a ninth plugin", async () => {
  const target: PluginContextTarget = {
    companyId: company,
    actor: owner,
    operation: "core.contact.read@1",
    pluginId: "com.example.context-chain",
    targetId: await contextContact(),
  };
  expect(
    await installPlugin(business, company, owner, contextCard(target.pluginId, ["name"])),
  ).toEqual({ answer: "installed" });
  const parentToken = await needToken(target);
  const broad = { ...target, pluginId: "com.example.context-chain-2" };
  expect(
    await installPlugin(business, company, owner, contextCard(broad.pluginId, ["name", "phone"])),
  ).toEqual({ answer: "installed" });
  const broadToken = await needToken(broad);
  expect(await projectPluginContact(business, broad, broadToken, ["phone"])).toEqual({
    answer: "ok",
    fields: { phone: [contactPhone] },
  });
  const parent = { pluginId: target.pluginId, token: parentToken };
  const child = await needToken(broad, parent);
  const parentDigest = createHash("sha256").update(parentToken, "ascii").digest();
  const childDigest = createHash("sha256").update(child, "ascii").digest();
  const deadlines = await admin.query(
    `select c.expires_at = p.expires_at as inherited, c.issued_at > p.issued_at as later
       from weft.plugin_contexts c cross join weft.plugin_contexts p
      where c.token_hash = $1 and p.token_hash = $2`,
    [childDigest, parentDigest],
  );
  expect(deadlines.rows).toEqual([{ inherited: true, later: true }]);
  expect(
    (await issuePluginContext(business, target, { pluginId: broad.pluginId, token: child })) ===
      null,
  ).toBe(true);
  expect(await projectPluginContact(business, broad, child, ["name"])).toEqual(nameProjection);
  expect(await projectPluginContact(business, broad, child, ["phone"])).toEqual(denied);
  expect(await projectPluginContact(business, broad, child, ["name", "phone"])).toEqual(denied);
  await asViewer(business, company, owner, async (client) => {
    const direct = await client.query(
      "select weft.plugin_context_project($1, $2, $3, $4, $5) as projection",
      [childDigest, broad.pluginId, broad.operation, broad.targetId, ["phone"]],
    );
    expect(direct.rows).toEqual([{ projection: null }]);
  });
  expect((await issuePluginContext(business, target, parent)) === null).toBe(true);
  expect(
    (await issuePluginContext(business, broad, { ...parent, pluginId: broad.pluginId })) === null,
  ).toBe(true);
  let previous = { pluginId: broad.pluginId, token: child };
  for (let hop = 3; hop <= 9; hop++) {
    const next = { ...target, pluginId: `com.example.context-chain-${hop}` };
    expect(
      await installPlugin(business, company, owner, contextCard(next.pluginId, ["name", "phone"])),
    ).toEqual({ answer: "installed" });
    if (hop === 9) {
      expect((await issuePluginContext(business, next, previous)) === null).toBe(true);
    } else {
      previous = { pluginId: next.pluginId, token: await needToken(next, previous) };
      expect(await projectPluginContact(business, next, previous.token, ["name"])).toEqual(
        nameProjection,
      );
    }
  }
  expect(await perform("disable", target.pluginId)).toEqual({ answer: "disabled" });
  expect(await projectPluginContact(business, broad, child, ["name"])).toEqual(denied);
  expect(await projectPluginContact(business, broad, broadToken, ["phone"])).toEqual({
    answer: "ok",
    fields: { phone: [contactPhone] },
  });
  expect(await perform("uninstall", target.pluginId)).toEqual({ answer: "uninstalled" });
  const removed = await admin.query(
    `select exists (select from weft.plugin_contexts where $1 = any (plugin_chain)) as chain,
            exists (select from weft.plugin_contexts where token_hash = $2) as other`,
    [target.pluginId, createHash("sha256").update(broadToken, "ascii").digest()],
  );
  expect(removed.rows).toEqual([{ chain: false, other: true }]);
});

async function contactCreatedFact(contact: string) {
  const { rows } = await admin.query<{ id: string }>(
    "select id from weft.audit_facts where action_id = 'core.contact.created' and target_id = $1",
    [contact],
  );
  const fact = rows[0]?.id;
  if (!fact) throw new Error("Missing contact-created fact");
  return fact;
}

it("projects only subscribed contact events and invalidates outstanding contexts on revocation", async () => {
  const olderContact = await contextContact();
  const olderFact = await contactCreatedFact(olderContact);
  const dispatch = (fact: string, tenant = company) =>
    projectPluginEventForDispatch(jobs, tenant, fact);
  const olderRecipients = await dispatch(olderFact);
  const pluginId = "com.example.context-events";
  const full = contextCard(pluginId, ["name", "contact_id"], ["contact_id", "name", "phone"]);
  expect(await installPlugin(business, company, owner, full)).toEqual({ answer: "installed" });
  expect(await dispatch(olderFact)).toEqual(olderRecipients);

  const excluded = [
    ["com.example.no-subscription", ["contact_id"], []],
    ["com.example.no-event-grant", ["name"], ["contact_id"]],
    ["com.example.no-event-field", ["contact_id"], ["name"]],
  ] as const;
  for (const [otherId, fields, subscription] of excluded) {
    expect(
      await installPlugin(
        business,
        company,
        owner,
        contextCard(otherId, [...fields], [...subscription]),
      ),
    ).toEqual({ answer: "installed" });
  }

  const contact = await contextContact();
  const factId = await contactCreatedFact(contact);
  const target: PluginContextTarget = {
    companyId: company,
    actor: owner,
    operation: "core.contact.created@1",
    pluginId,
    targetId: factId,
  };
  const read: PluginContextTarget = {
    ...target,
    operation: "core.contact.read@1",
    targetId: contact,
  };
  const recipient = {
    installation_id: await installation(pluginId),
    plugin_id: pluginId,
    fields: { contact_id: contact },
  };
  const background = olderRecipients.map((each) => ({ ...each, fields: { contact_id: contact } }));
  const withRecipient = [...background, recipient].sort(({ plugin_id: a }, { plugin_id: b }) =>
    a < b ? -1 : a === b ? 0 : 1,
  );
  expect((await issuePluginContext(business, { ...target, actor: sales })) === null).toBe(true);
  expect(await dispatch(factId, other)).toEqual([]);
  expect(await dispatch(contact)).toEqual([]);
  await expect(
    asViewer(business, company, owner, (client) =>
      client.query("select * from weft.plugin_event_for($1)", [factId]),
    ),
  ).rejects.toMatchObject({ code: "42501" });
  const event = await needToken(target);
  const name = await needToken(read);
  expect(await projectPluginEvent(business, target, event)).toEqual({
    answer: "ok",
    fields: { contact_id: contact },
  });
  expect((await issuePluginContext(business, { ...target, targetId: contact })) === null).toBe(
    true,
  );
  for (const [otherId] of excluded) {
    expect((await issuePluginContext(business, { ...target, pluginId: otherId })) === null).toBe(
      true,
    );
  }

  expect(await dispatch(factId)).toEqual(withRecipient);
  expect(await perform("disable", pluginId)).toEqual({ answer: "disabled" });
  expect(await dispatch(factId)).toEqual(background);
  expect(await projectPluginEvent(business, target, event)).toEqual(denied);
  expect(await projectPluginContact(business, read, name, ["name"])).toEqual(denied);
  expect((await issuePluginContext(business, target)) === null).toBe(true);

  const duringDisable = await contextContact();
  const disabledFact = await contactCreatedFact(duringDisable);
  expect(await perform("enable", pluginId)).toEqual({ answer: "enabled" });
  expect(await projectPluginEvent(business, target, event)).toEqual(denied);
  expect(await dispatch(factId)).toEqual(background);
  expect(await dispatch(disabledFact)).toEqual(
    background.map((each) => ({ ...each, fields: { contact_id: duringDisable } })),
  );

  const next = await needToken(read);
  expect(await perform("uninstall", pluginId)).toEqual({ answer: "uninstalled" });
  expect(await dispatch(factId)).toEqual(background);
  expect(await projectPluginContact(business, read, next, ["name"])).toEqual(denied);
  expect(
    await installPlugin(
      business,
      company,
      owner,
      contextCard(pluginId, ["contact_id"], ["contact_id"]),
    ),
  ).toEqual({ answer: "restored" });
  expect(await projectPluginContact(business, read, next, ["name"])).toEqual(denied);
  expect((await issuePluginContext(business, read)) === null).toBe(true);
  expect(await dispatch(factId)).toEqual(background);

  // The new enabled interval admits new facts only. Revoking the grant drops
  // the recipient immediately even when its installation stays enabled.
  const newerContact = await contextContact();
  const newerFact = await contactCreatedFact(newerContact);
  expect(await dispatch(newerFact)).toEqual(
    withRecipient.map((each) => ({ ...each, fields: { contact_id: newerContact } })),
  );
  const beforeRevocation = await needToken(target);
  await admin.query(
    "update weft.plugins set manifest = jsonb_set(manifest, '{data,grants}', '[]') where id = $1",
    [await installation(pluginId)],
  );
  expect(await projectPluginEvent(business, target, beforeRevocation)).toEqual(denied);
  expect(await dispatch(newerFact)).toEqual(
    background.map((each) => ({ ...each, fields: { contact_id: newerContact } })),
  );

  // An installation and a fact committed together do not cross the
  // eligibility boundary, even if the installation got its ordinal first.
  if (!contextSiteId) throw new Error("Missing test site");
  const sameCommitCard = checkManifestJson(
    contextCard("com.example.context-same-commit", ["contact_id"], ["contact_id"]),
  );
  if (!sameCommitCard.ok) throw new Error("Invalid test card");
  const seed = randomUUID();
  const sameCommitContact = contactIdFromSeed(seed);
  const sameCommitFact = randomUUID();
  await asViewer(business, company, owner, async (client) => {
    expect(
      (
        await client.query("select weft.plugin_install($1) as answer", [
          JSON.stringify(sameCommitCard.manifest),
        ])
      ).rows,
    ).toEqual([{ answer: "installed" }]);
    await client.query(
      "select weft.open_person_attempt($1, 'web', 'core.contact.created', 1, 'contact', $2, 'plugin_test', 60)",
      [sameCommitFact, sameCommitContact],
    );
    await client.query(
      "select weft.contact_create($1, $2, $3, 'person', 'Anna', null, null, $4, null, null)",
      [sameCommitFact, sameCommitContact, seed, contextSiteId],
    );
    await client.query("select weft.finish_person_call($1, null)", [sameCommitFact]);
  });
  expect(await dispatch(sameCommitFact)).toEqual(
    background.map((each) => ({ ...each, fields: { contact_id: sameCommitContact } })),
  );
});

it("bounds the tenant context store and reclaims expired tokens on issuance", async () => {
  const target: PluginContextTarget = {
    companyId: company,
    actor: owner,
    operation: "core.contact.read@1",
    pluginId: "com.example.context-quota",
    targetId: await contextContact(),
  };
  expect(
    await installPlugin(business, company, owner, contextCard(target.pluginId, ["name"])),
  ).toEqual({ answer: "installed" });
  await admin.query("delete from weft.plugin_contexts where company_id = $1", [company]);
  await admin.query(
    `insert into weft.plugin_contexts
       (company_id, token_hash, person, session_id, slot, plugin_chain, revisions, operation, target,
        fields, issued_at, expires_at)
     select $1, sha256(int4send(n)), gen_random_uuid(), gen_random_uuid(), n, array[$2::text], '{}', $3, $4,
            '{name}', statement_timestamp(), statement_timestamp() + interval '30 seconds'
       from generate_series(1, 2047) n`,
    [company, target.pluginId, target.operation, target.targetId],
  );
  const first = await needToken(target);
  expect(await projectPluginContact(business, target, first, ["name"])).toEqual(nameProjection);
  expect((await issuePluginContext(business, target)) === null).toBe(true);
  await admin.query(
    "update weft.plugin_contexts set expires_at = clock_timestamp() where token_hash = sha256(int4send(1))",
  );
  const next = await needToken(target);
  expect(await projectPluginContact(business, target, next, ["name"])).toEqual(nameProjection);
  const count = async () =>
    (
      await admin.query(
        "select count(*)::int as n from weft.plugin_contexts where company_id = $1",
        [company],
      )
    ).rows;
  expect(await count()).toEqual([{ n: 2048 }]);
  await admin.query(
    "update weft.plugin_contexts set expires_at = clock_timestamp() where slot between 100 and 200",
  );
  expect(await sweepPlugins(jobs, company)).toBe(0);
  expect(await count()).toEqual([{ n: 1948 }]);
  expect(await sweepPlugins(jobs, company)).toBe(0);
  expect(await count()).toEqual([{ n: 1947 }]);
});

it("caps each person independently and issues without the team lock", async () => {
  const target: PluginContextTarget = {
    companyId: company,
    actor: owner,
    operation: "core.contact.read@1",
    pluginId: "com.example.person-cap",
    targetId: await contextContact(),
  };
  if (!contextSiteId) throw new Error("Missing test site");
  expect(
    await installPlugin(business, company, owner, contextCard(target.pluginId, ["name"])),
  ).toEqual({ answer: "installed" });
  await setPersonSites(business, company, owner, sales.id, [contextSiteId]);
  const salesContact = await createContact(business, company, sales, {
    kind: "person",
    name: contactName,
    siteId: contextSiteId,
  });
  await admin.query("delete from weft.plugin_contexts where company_id = $1", [company]);
  for (let n = 0; n < 31; n++) await needToken(target);
  const last = randomBytes(32).toString("hex");
  const digest = createHash("sha256").update(last, "ascii").digest();
  await asViewer(business, company, owner, async (client) => {
    const issued = await client.query(
      "select weft.plugin_context_issue($1, $2, $3, $4, null, null) as issued",
      [digest, target.pluginId, target.operation, target.targetId],
    );
    expect(issued.rows).toEqual([{ issued: true }]);
    // Another session cannot claim the last slot for this person while the
    // first transaction is still publishing it.
    const secondSession = { ...target, actor: await actor(owner.id) };
    const contended = await issuePluginContext(business, secondSession).then(
      () => false,
      (error: unknown) => (error as { code?: string })?.code === "plugin_context_contended",
    );
    expect(contended).toBe(true);
  });
  expect(await projectPluginContact(business, target, last, ["name"])).toEqual(nameProjection);
  expect((await issuePluginContext(business, target)) === null).toBe(true);
  const caps = async () =>
    (
      await admin.query(
        "select person, count(*)::int as n from weft.plugin_contexts where company_id = $1 group by person",
        [company],
      )
    ).rows;
  expect(await caps()).toEqual([{ person: owner.id, n: 32 }]);

  await admin.query("begin");
  try {
    await admin.query("select weft.lock_team($1)", [company]);
    await asViewer(business, company, sales, async (client) => {
      await client.query("set local lock_timeout = '500ms'");
      const issued = await client.query(
        "select weft.plugin_context_issue(sha256(int4send(1)), $1, $2, $3, null, null) as issued",
        [target.pluginId, target.operation, salesContact],
      );
      expect(issued.rows).toEqual([{ issued: true }]);
    });
  } finally {
    await admin.query("rollback");
  }
  expect(await caps()).toEqual(
    expect.arrayContaining([
      { person: owner.id, n: 32 },
      { person: sales.id, n: 1 },
    ]),
  );
  await releasePluginContext(business, target, last);
  expect(await projectPluginContact(business, target, last, ["name"])).toEqual(denied);
  await needToken(target);
  await admin.query("delete from weft.plugin_contexts where company_id = $1", [company]);
});

it("audits the official refusal and disables an altered load without removing data", async () => {
  const directory = await mkdtemp(join(tmpdir(), "weft-integrity-db-"));
  const source = new URL("../../../../plugins/saluti/release", import.meta.url);
  const copied = join(directory, "saluti", "release");
  await cp(source, copied, { recursive: true });
  const manifest = join(copied, "manifest.json");
  const original = await readFile(manifest, "utf8");
  const altered = original.replace("Ciao da Saluti!", "Ciao da saluti!");
  expect(altered).not.toBe(original);
  const install = () => installOfficialPlugin(business, other, otherOwner, id);
  const change = (operation: "enable" | "disable") =>
    changePlugin(business, other, otherOwner, operation, id);
  const load = () => loadOfficialPlugin(jobs, other, id, saluti.publisher);
  vi.stubEnv("WEFT_OFFICIAL_PLUGIN_ROOT", directory);
  try {
    await writeFile(manifest, altered);
    expect(await install()).toEqual({ answer: "integrity_mismatch" });
    expect(
      (await listPlugins(business, other, otherOwner))?.filter(({ plugin_id }) => plugin_id === id),
    ).toEqual([]);
    await writeFile(manifest, original);
    expect(await install()).toEqual({ answer: "installed" });
    const target = (
      await admin.query<{ id: string }>(
        "select id from weft.plugins where company_id = $1 and plugin_id = $2",
        [other, id],
      )
    ).rows[0]?.id;
    await admin.query(
      "insert into weft.plugin_data (company_id, plugin, resource, record_key, label, value) values ($1,$2,'saluti.greeting','hello','Ciao','{}')",
      [other, target],
    );
    expect(await change("disable")).toEqual({ answer: "disabled" });
    await writeFile(manifest, altered);
    expect(await change("enable")).toEqual({ answer: "integrity_mismatch" });
    expect(await listPluginIntegrityFailures(business, other, otherOwner)).toEqual([id]);
    await writeFile(manifest, original);
    expect(await change("enable")).toEqual({ answer: "enabled" });
    expect(await listPluginIntegrityFailures(business, other, otherOwner)).toEqual([]);
    expect(await installPlugin(business, other, otherOwner, altered)).toEqual({
      answer: "install_conflict",
    });
    expect(await load()).toMatchObject({ answer: "verified", manifest: { id } });
    const revision = (
      await admin.query<{ context_revision: string }>(
        "select context_revision from weft.plugins where id = $1",
        [target],
      )
    ).rows[0]?.context_revision;
    expect(revision).toBeDefined();
    expect(await change("disable")).toEqual({ answer: "disabled" });
    expect(await change("enable")).toEqual({ answer: "enabled" });
    await withCompany(jobs, other, (client) =>
      client.query("select weft.plugin_integrity_quarantine($1,$2,$3)", [
        id,
        saluti.publisher,
        revision,
      ]),
    );
    expect(await listPluginIntegrityFailures(business, other, otherOwner)).toEqual([]);
    await withCompany(jobs, other, (client) =>
      client.query("select weft.plugin_job_queue($1, 'daily_greeting')", [id]),
    );
    await writeFile(manifest, altered);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      vi.mocked(readArtefactFile).mockRejectedValueOnce(new ArtefactChanged(Buffer.from(original)));
      expect(await load()).toEqual({ answer: "integrity_unavailable" });
      expect(log.mock.calls).toEqual([
        ["weft plugin integrity: verification unavailable", "entry_changed", "manifest.json"],
      ]);
    } finally {
      log.mockRestore();
    }
    vi.mocked(readArtefactFile).mockRejectedValueOnce(new ArtefactChanged(Buffer.from(altered)));
    expect(await load()).toEqual({ answer: "integrity_mismatch" });
    expect(await load()).toEqual({ answer: "missing" });
    expect(await listPluginIntegrityFailures(business, other, otherOwner)).toEqual([id]);
    expect(
      (await listPlugins(business, other, otherOwner))?.find(({ plugin_id }) => plugin_id === id)
        ?.state,
    ).toBe("disabled");
    expect(
      (
        await admin.query("select record_key, label from weft.plugin_data where plugin = $1", [
          target,
        ])
      ).rows,
    ).toEqual([{ record_key: "hello", label: "Ciao" }]);
    expect(
      (await admin.query("select state from weft.plugin_jobs where plugin = $1", [target])).rows,
    ).toEqual([{ state: "cancelled" }]);
    expect(
      (
        await admin.query(
          `select actor_kind, actor_name, via, outcome from weft.audit_facts
        where company_id = $1 and action_id = 'core.plugin.integrity_mismatch'
        order by occurred_at`,
          [other],
        )
      ).rows,
    ).toEqual([
      { actor_kind: "user", actor_name: otherOwner.id, via: "web", outcome: "failed" },
      { actor_kind: "user", actor_name: otherOwner.id, via: "web", outcome: "failed" },
      { actor_kind: "system", actor_name: "plugin_integrity", via: "cli", outcome: "failed" },
    ]);
    await expect(
      asViewer(business, other, otherOwner, (client) =>
        client.query("select weft.plugin_integrity_quarantine($1,$2,$3)", [
          id,
          saluti.publisher,
          randomUUID(),
        ]),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    await changePlugin(business, other, otherOwner, "uninstall", id);
  } finally {
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});

it("restores a previous official card through retention without reporting tampering", async () => {
  const tenant = randomUUID();
  const manager = await newCompany(tenant, "Anna");
  const install = () => installOfficialPlugin(business, tenant, manager, id);
  const change = (operation: "enable" | "disable" | "uninstall") =>
    changePlugin(business, tenant, manager, operation, id);
  const previous = checkManifestJson(
    JSON.stringify({
      ...saluti,
      version: "1.0.0",
      data: { ...saluti.data, grants: [] },
    }),
  );
  if (!previous.ok) throw new Error("Missing valid Saluti 1.0 fixture");
  const admitted = await asViewer(business, tenant, manager, (client) =>
    client.query("select weft.plugin_install($1) as answer", [JSON.stringify(previous.manifest)]),
  );
  expect(admitted.rows).toEqual([{ answer: "installed" }]);
  const target = (
    await admin.query<{ id: string }>(
      "select id from weft.plugins where company_id = $1 and plugin_id = $2",
      [tenant, id],
    )
  ).rows[0]?.id;
  await admin.query(
    "insert into weft.plugin_data (company_id, plugin, resource, record_key, label, value) values ($1,$2,'saluti.greeting','hello','Ciao','{}')",
    [tenant, target],
  );
  expect(await loadOfficialPlugin(jobs, tenant, id, saluti.publisher)).toEqual({
    answer: "release_mismatch",
  });
  expect(await install()).toEqual({ answer: "release_mismatch" });
  expect(await installPlugin(business, tenant, manager, json)).toEqual({
    answer: "release_mismatch",
  });
  expect(await change("enable")).toEqual({ answer: "release_mismatch" });
  expect(await listPlugins(business, tenant, manager)).toEqual([
    { plugin_id: id, version: "1.0.0", publisher: "example", state: "enabled", retain_until: null },
  ]);
  expect(await change("disable")).toEqual({ answer: "disabled" });
  expect(await change("enable")).toEqual({ answer: "release_mismatch" });
  expect(await change("uninstall")).toEqual({ answer: "uninstalled" });
  expect(await install()).toEqual({ answer: "restored" });
  expect(await loadOfficialPlugin(jobs, tenant, id, saluti.publisher)).toMatchObject({
    answer: "verified",
    manifest: { version: "1.3.0" },
  });
  expect(
    (await admin.query("select label from weft.plugin_data where plugin = $1", [target])).rows,
  ).toEqual([{ label: "Ciao" }]);
  expect(
    (
      await admin.query(
        "select id from weft.audit_facts where company_id = $1 and action_id = 'core.plugin.integrity_mismatch'",
        [tenant],
      )
    ).rows,
  ).toEqual([]);
});

it("keeps an official installation enabled when verification is unavailable", async () => {
  const directory = await mkdtemp(join(tmpdir(), "weft-integrity-unavailable-"));
  const stage = join(directory, "not-a-directory");
  await writeFile(stage, "");
  const install = () => installOfficialPlugin(business, other, otherOwner, id);
  const load = () => loadOfficialPlugin(jobs, other, id, saluti.publisher);
  const state = () => listPlugins(business, other, otherOwner);
  const audit = () =>
    admin.query(
      "select id from weft.audit_facts where company_id = $1 and action_id = 'core.plugin.integrity_mismatch' order by id",
      [other],
    );
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    expect(await install()).toEqual({ answer: "restored" });
    const before = await state();
    const facts = (await audit()).rows;
    for (const [setting, value] of [
      ["WEFT_OFFICIAL_PLUGIN_ROOT", join(directory, "missing")],
      ["WEFT_PLUGIN_ARTEFACT_STORE", stage],
    ] as const) {
      vi.stubEnv(setting, value);
      expect(await install()).toEqual({ answer: "integrity_unavailable" });
      expect(await changePlugin(business, other, otherOwner, "enable", id)).toEqual({
        answer: "integrity_unavailable",
      });
      expect(await load()).toEqual({ answer: "integrity_unavailable" });
      expect(await state()).toEqual(before);
      expect((await audit()).rows).toEqual(facts);
      vi.unstubAllEnvs();
    }
    expect(log.mock.calls).toEqual([
      ...Array.from({ length: 3 }, () => [
        "weft plugin integrity: verification unavailable",
        "plugins_root",
        "ENOENT",
      ]),
      ...Array.from({ length: 3 }, () => [
        "weft plugin integrity: verification unavailable",
        "store_invalid",
      ]),
    ]);
    expect(await load()).toMatchObject({ answer: "verified" });
  } finally {
    log.mockRestore();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});

it("lets only the verifying role quarantine a compiled official identity", async () => {
  const generic = "com.example.integrity-control";
  expect(
    await installPlugin(business, other, otherOwner, JSON.stringify({ ...saluti, id: generic })),
  ).toEqual({ answer: "installed" });
  const revision = (
    await admin.query<{ context_revision: string }>(
      "select context_revision from weft.plugins where company_id = $1 and plugin_id = $2",
      [other, generic],
    )
  ).rows[0]?.context_revision;
  expect(revision).toBeDefined();
  await expect(
    withCompany(runtime, other, (client) =>
      client.query("select * from weft.plugin_integrity_live($1,$2)", [id, saluti.publisher]),
    ),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    withCompany(runtime, other, (client) =>
      client.query("select weft.plugin_integrity_quarantine($1,$2,$3)", [
        id,
        saluti.publisher,
        revision,
      ]),
    ),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    withCompany(jobs, other, (client) =>
      client.query("insert into weft_meta.official_plugins values ($1,$2)", [
        generic,
        saluti.publisher,
      ]),
    ),
  ).rejects.toMatchObject({ code: "42501" });
  await withCompany(jobs, other, async (client) => {
    expect(
      (
        await client.query("select * from weft.plugin_integrity_live($1,$2)", [
          generic,
          saluti.publisher,
        ])
      ).rows,
    ).toEqual([]);
    await client.query("select weft.plugin_integrity_quarantine($1,$2,$3)", [
      generic,
      saluti.publisher,
      revision,
    ]);
  });
  expect(
    (
      await admin.query(
        "select state, integrity_failed from weft.plugins where context_revision = $1",
        [revision],
      )
    ).rows,
  ).toEqual([{ state: "enabled", integrity_failed: false }]);
  expect(await loadOfficialPlugin(jobs, other, id, saluti.publisher)).toMatchObject({
    answer: "verified",
  });
});

it("enforces paged reads, byte caps, true concurrency, server-side undo, timeouts, budgets, two-site and tenant isolation, and role revocation for plugin records", async () => {
  await installPlugin(business, company, owner, json);
  await perform("enable", id);

  const siteA = await createSite(business, company, owner, "Site A");
  const siteB = await createSite(business, company, owner, "Site B");
  const roles = await readRoles(business, company, owner);
  const salesRole = roles.find((r) => r.readyKey === "sales");
  const readOnlyRole = roles.find((r) => r.readyKey === "read_only");
  if (!salesRole || !readOnlyRole) throw new Error("Missing ready roles");

  const salesAId = await createPerson(
    business,
    company,
    owner,
    { name: "Elena", email: "elena-s62@example.test" },
    hash,
  );
  await setPersonRoles(business, company, owner, salesAId, [salesRole.id]);
  await setPersonSites(business, company, owner, salesAId, [siteA]);
  const salesA = await actor(salesAId);

  const salesBId = await createPerson(
    business,
    company,
    owner,
    { name: "Dario", email: "dario-s62@example.test" },
    hash,
  );
  await setPersonRoles(business, company, owner, salesBId, [salesRole.id]);
  await setPersonSites(business, company, owner, salesBId, [siteB]);
  const salesB = await actor(salesBId);

  const viewerId = await createPerson(
    business,
    company,
    owner,
    { name: "Marco Viewer", email: "viewer-s62@example.test" },
    hash,
  );
  await setPersonRoles(business, company, owner, viewerId, [readOnlyRole.id]);
  await setPersonSites(business, company, owner, viewerId, [siteA]);
  const readOnly = await actor(viewerId);

  const contactA = await createContact(business, company, salesA, {
    kind: "person",
    name: "Anna Site A",
    siteId: siteA,
  });
  const contactB = await createContact(business, company, salesB, {
    kind: "person",
    name: "Paolo Site B",
    siteId: siteB,
  });

  const targetA: PluginContextTarget = {
    companyId: company,
    actor: salesA,
    pluginId: id,
    publisher: saluti.publisher,
    operation: "core.plugin.records@1",
    targetId: contactA,
  };
  const targetBAsA: PluginContextTarget = { ...targetA, targetId: contactB };
  const targetB: PluginContextTarget = { ...targetA, actor: salesB, targetId: contactB };

  // Two-site isolation: salesA cannot open a context for contact B at site B.
  expect(await issuePluginContext(business, targetBAsA)).toBeNull();

  // Cross-company isolation: otherOwner in another tenant cannot open a context for contact A.
  expect(
    await issuePluginContext(business, { ...targetA, companyId: other, actor: otherOwner }),
  ).toBeNull();

  const tokenA = await issuePluginContext(business, targetA);
  const tokenB = await issuePluginContext(business, targetB);
  expect(tokenA).not.toBeNull();
  expect(tokenB).not.toBeNull();
  if (!tokenA || !tokenB) return;

  // Cross-site shared key: both contacts can create the exact same record_key
  // without colliding or leaking record_exists across sites.
  const idemKey = randomUUID();
  const createdA = await writePluginRecord(business, targetA, tokenA, {
    op: "create",
    resource: "saluti.greeting",
    recordKey: "greeting",
    fields: { label: "Site A greeting", value: "Hello A" },
    idempotencyKey: idemKey,
  });
  expect(createdA).toMatchObject({ status: "saved", recordKey: "greeting", version: 1 });
  const createdB = await writePluginRecord(business, targetB, tokenB, {
    op: "create",
    resource: "saluti.greeting",
    recordKey: "greeting",
    fields: { label: "Site B greeting", value: "Hello B" },
  });
  expect(createdB).toMatchObject({ status: "saved", recordKey: "greeting", version: 1 });

  // Idempotency replay and conflict.
  expect(
    await writePluginRecord(business, targetA, tokenA, {
      op: "create",
      resource: "saluti.greeting",
      recordKey: "greeting",
      fields: { label: "Site A greeting", value: "Hello A" },
      idempotencyKey: idemKey,
    }),
  ).toEqual({ status: "replayed", recordKey: "greeting", version: 1 });
  expect(
    await writePluginRecord(business, targetA, tokenA, {
      op: "create",
      resource: "saluti.greeting",
      recordKey: "greeting",
      fields: { label: "Different", value: "Hello A" },
      idempotencyKey: idemKey,
    }),
  ).toEqual({ status: "idempotency_conflict" });

  // Undeclared plugin, resource, or field are denied.
  expect(
    await listPluginRecords(business, { ...targetA, pluginId: "com.example.other" }, tokenA, {
      resource: "saluti.greeting",
      fields: ["label"],
    }),
  ).toEqual({ status: "denied" });
  expect(
    await listPluginRecords(business, targetA, tokenA, {
      resource: "saluti.undeclared",
      fields: ["label"],
    }),
  ).toEqual({ status: "denied" });
  expect(
    await listPluginRecords(business, targetA, tokenA, {
      resource: "saluti.greeting",
      fields: ["secret"],
    }),
  ).toEqual({ status: "invalid" });

  // True concurrency: two simultaneous updates at version 1 -> one saved (v2), one version_conflict.
  const tokenA2 = await issuePluginContext(business, targetA);
  expect(tokenA2).not.toBeNull();
  if (!tokenA2) return;
  const [race1, race2] = await Promise.all([
    writePluginRecord(business, targetA, tokenA, {
      op: "update",
      resource: "saluti.greeting",
      recordKey: "greeting",
      fields: { label: "Race winner 1", value: "v2-a" },
      expectedVersion: 1,
    }),
    writePluginRecord(business, targetA, tokenA2, {
      op: "update",
      resource: "saluti.greeting",
      recordKey: "greeting",
      fields: { label: "Race winner 2", value: "v2-b" },
      expectedVersion: 1,
    }),
  ]);
  const savedRace = [race1, race2].find((r) => r.status === "saved");
  const conflictRace = [race1, race2].find((r) => r.status === "version_conflict");
  expect(savedRace).toMatchObject({ status: "saved", recordKey: "greeting", version: 2 });
  expect(conflictRace).toEqual({ status: "version_conflict", currentVersion: 2 });
  if (!savedRace || savedRace.status !== "saved") return;

  // Undo rejects fabricated factId, and real undo by factId restores server-stored previous values.
  expect(
    await undoPluginRecord(business, targetA, tokenA, {
      resource: "saluti.greeting",
      recordKey: "greeting",
      factId: randomUUID(),
    }),
  ).toEqual({ status: "denied" });
  const reverted = await undoPluginRecord(business, targetA, tokenA, {
    resource: "saluti.greeting",
    recordKey: "greeting",
    factId: savedRace.factId,
  });
  expect(reverted).toMatchObject({
    status: "reverted",
    recordKey: "greeting",
    label: "Site A greeting",
    value: "Hello A",
    version: 3,
  });
  // Replaying the same factId after version advanced is rejected with version_conflict.
  expect(
    await undoPluginRecord(business, targetA, tokenA, {
      resource: "saluti.greeting",
      recordKey: "greeting",
      factId: savedRace.factId,
    }),
  ).toEqual({ status: "version_conflict", currentVersion: 3 });

  // Timeout rollback: holding lock_team causes statementTimeoutMs to cancel with zero ghost commit.
  const blocker = await db.connect("admin");
  try {
    await blocker.query("begin");
    await blocker.query("select weft.lock_team($1)", [company]);
    const timedOut = await writePluginRecord(
      business,
      targetA,
      tokenA,
      {
        op: "update",
        resource: "saluti.greeting",
        recordKey: "greeting",
        fields: { label: "Ghost write", value: "never" },
        expectedVersion: 3,
      },
      { statementTimeoutMs: 50 },
    );
    expect(timedOut).toEqual({ status: "timeout" });
  } finally {
    await blocker.query("rollback");
    await blocker.end();
  }
  expect(
    await readPluginRecord(business, targetA, tokenA2, "saluti.greeting", "greeting", [
      "label",
      "version",
    ]),
  ).toEqual({ status: "ok", record: { label: "Site A greeting", version: 3 } });

  // plugin_data_put bumps version on global rows and never touches contact-scoped rows.
  await asViewer(business, company, owner, async (client) => {
    expect(
      (
        await client.query(
          "select weft.plugin_data_put($1, 'saluti.greeting', 'greeting', 'Global v1', '\"g1\"') as answer",
          [id],
        )
      ).rows[0]?.answer,
    ).toBe("saved");
    expect(
      (
        await client.query(
          "select weft.plugin_data_put($1, 'saluti.greeting', 'greeting', 'Global v2', '\"g2\"') as answer",
          [id],
        )
      ).rows[0]?.answer,
    ).toBe("saved");
  });
  const globalRow = await admin.query<{ version: number; label: string }>(
    `select d.version, d.label from weft.plugin_data d
      join weft.plugins p on p.id = d.plugin
     where d.company_id = $1 and p.plugin_id = $2 and d.record_key = 'greeting' and d.contact_id is null`,
    [company, id],
  );
  expect(globalRow.rows).toEqual([{ version: 2, label: "Global v2" }]);
  expect(
    await readPluginRecord(business, targetA, tokenA2, "saluti.greeting", "greeting", [
      "label",
      "version",
    ]),
  ).toEqual({ status: "ok", record: { label: "Site A greeting", version: 3 } });

  // Byte-bounded pagination (>64 KiB total across 5 rows of 14 KiB each):
  // every returned page stays under 64 KiB and cursor retrieves all rows.
  const pageToken = await issuePluginContext(business, targetA);
  expect(pageToken).not.toBeNull();
  if (!pageToken) return;
  const bigValue = "x".repeat(14_000);
  for (let i = 1; i <= 5; i++) {
    expect(
      await writePluginRecord(business, targetA, pageToken, {
        op: "create",
        resource: "saluti.greeting",
        recordKey: `big-${i}`,
        fields: { label: `Big ${i}`, value: bigValue },
      }),
    ).toMatchObject({ status: "saved", version: 1 });
  }
  const collected: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const page = await listPluginRecords(business, targetA, pageToken, {
      resource: "saluti.greeting",
      fields: ["record_key", "label", "value", "version"],
      limit: 50,
      ...(cursor ? { cursor } : {}),
    });
    expect(page.status).toBe("ok");
    if (page.status !== "ok") return;
    expect(Buffer.byteLength(JSON.stringify(page), "utf8")).toBeLessThan(65_536);
    for (const item of page.items) {
      if (item.record_key) collected.push(item.record_key);
    }
    cursor = page.nextCursor ?? undefined;
    pages += 1;
  } while (cursor !== undefined);
  expect(pages).toBeGreaterThanOrEqual(2);
  expect(collected).toEqual(["big-1", "big-2", "big-3", "big-4", "big-5", "greeting"]);
  await releasePluginContext(business, targetA, pageToken);

  // Read-only viewer can read but cannot write.
  const viewerTarget: PluginContextTarget = { ...targetA, actor: readOnly };
  const viewerToken = await issuePluginContext(business, viewerTarget);
  expect(viewerToken).not.toBeNull();
  if (!viewerToken) return;
  expect(
    await readPluginRecord(business, viewerTarget, viewerToken, "saluti.greeting", "greeting", [
      "label",
    ]),
  ).toEqual({ status: "ok", record: { label: "Site A greeting" } });
  expect(
    await writePluginRecord(business, viewerTarget, viewerToken, {
      op: "update",
      resource: "saluti.greeting",
      recordKey: "greeting",
      fields: { label: "Viewer edit" },
      expectedVersion: 3,
    }),
  ).toEqual({ status: "denied" });
  await releasePluginContext(business, viewerTarget, viewerToken);

  // Per-context call budget (16 admitted calls max; manifest/resource denials do not consume budget).
  const budgetToken = await issuePluginContext(business, targetA);
  expect(budgetToken).not.toBeNull();
  if (!budgetToken) return;
  expect(
    await listPluginRecords(business, targetA, budgetToken, {
      resource: "saluti.undeclared",
      fields: ["label"],
    }),
  ).toEqual({ status: "denied" });
  for (let i = 0; i < 16; i++) {
    expect(
      await readPluginRecord(business, targetA, budgetToken, "saluti.greeting", "greeting", [
        "label",
      ]),
    ).toMatchObject({ status: "ok" });
  }
  expect(
    await readPluginRecord(business, targetA, budgetToken, "saluti.greeting", "greeting", [
      "label",
    ]),
  ).toEqual({ status: "budget_exceeded" });
  await releasePluginContext(business, targetA, budgetToken);

  // Role revocation immediately invalidates an already-issued token.
  const revokedToken = await issuePluginContext(business, targetA);
  expect(revokedToken).not.toBeNull();
  if (!revokedToken) return;
  await setPersonRoles(business, company, owner, salesAId, [readOnlyRole.id]);
  expect(
    await writePluginRecord(business, targetA, revokedToken, {
      op: "update",
      resource: "saluti.greeting",
      recordKey: "greeting",
      fields: { label: "After downgrade" },
      expectedVersion: 3,
    }),
  ).toEqual({ status: "denied" });
  await setPersonSites(business, company, owner, salesAId, [siteB]);
  expect(
    await readPluginRecord(business, targetA, revokedToken, "saluti.greeting", "greeting", [
      "label",
    ]),
  ).toEqual({ status: "denied" });
  await releasePluginContext(business, targetA, revokedToken);

  // Disabling the plugin immediately invalidates an active token.
  // Before disabling, verify plugin_data_get and plugin_search never return
  // contact-scoped rows (including records on contacts invisible to the caller),
  // while still returning global (contact_id is null) rows.
  const pluginManagerRoleId = randomUUID();
  await admin.query(
    `insert into weft.roles (id, company_id, name, ready_key) values ($1, $2, 'Plugin manager', null)`,
    [pluginManagerRoleId, company],
  );
  await admin.query(
    `insert into weft.role_grants (company_id, role_id, resource, operation, scope, fields)
     values ($1, $2, 'plugin', 'update', 'all', array['lifecycle'])`,
    [company, pluginManagerRoleId],
  );
  const managerSiteAId = await createPerson(
    business,
    company,
    owner,
    { name: "Manager A", email: "manager-a@example.test" },
    hash,
  );
  await setPersonRoles(business, company, owner, managerSiteAId, [pluginManagerRoleId]);
  await setPersonSites(business, company, owner, managerSiteAId, [siteA]);
  const managerSiteA = await actor(managerSiteAId);
  // Manager A has no contact read grant and cannot open a plugin context for contact B.
  expect(await issuePluginContext(business, { ...targetB, actor: managerSiteA })).toBeNull();
  // Create a contact-scoped row on contact B with no matching global key.
  expect(
    await writePluginRecord(business, targetB, tokenB, {
      op: "create",
      resource: "saluti.greeting",
      recordKey: "site-b-secret",
      fields: { label: "Site B secret", value: "Private to site B" },
    }),
  ).toMatchObject({ status: "saved", recordKey: "site-b-secret", version: 1 });
  // Enable search on saluti.greeting for this check so plugin_search would match
  // if contact_id is null were missing.
  await admin.query(
    `update weft.plugins
        set manifest = jsonb_set(manifest, '{data,search}', '["saluti.greeting"]'::jsonb)
      where company_id = $1 and plugin_id = $2`,
    [company, id],
  );
  await asViewer(business, company, managerSiteA, async (client) => {
    // Contact B (site B, invisible to managerSiteA) has a contact-scoped "site-b-secret" row.
    // plugin_data_get must not return contact-scoped rows.
    const hiddenGet = await client.query<{ v: unknown }>(
      "select weft.plugin_data_get($1, 'saluti.greeting', 'site-b-secret') as v",
      [id],
    );
    expect(hiddenGet.rows[0]?.v).toBeNull();
    // plugin_search must not return contact-scoped rows from site B or site A.
    const hiddenSearch = await client.query<{ record_key: string; label: string }>(
      "select record_key, label from weft.plugin_search($1, 'Site B')",
      [id],
    );
    expect(hiddenSearch.rows).toEqual([]);
    // Global rows (contact_id is null) remain readable and searchable, never
    // shadowed by contact-scoped rows sharing the same record_key.
    const globalGet = await client.query<{ v: unknown }>(
      "select weft.plugin_data_get($1, 'saluti.greeting', 'greeting') as v",
      [id],
    );
    expect(globalGet.rows[0]?.v).toBe("g2");
    const globalSearch = await client.query<{ record_key: string; label: string }>(
      "select record_key, label from weft.plugin_search($1, 'Global')",
      [id],
    );
    expect(globalSearch.rows).toEqual([{ record_key: "greeting", label: "Global v2" }]);
  });

  const disableToken = await issuePluginContext(business, viewerTarget);
  expect(disableToken).not.toBeNull();
  if (!disableToken) return;
  await perform("disable", id);
  expect(
    await listPluginRecords(business, viewerTarget, disableToken, {
      resource: "saluti.greeting",
      fields: ["label"],
    }),
  ).toEqual({ status: "denied" });
  await releasePluginContext(business, viewerTarget, disableToken);
  await releasePluginContext(business, targetA, tokenA);
  await releasePluginContext(business, targetA, tokenA2);
  await releasePluginContext(business, targetB, tokenB);

  // Verify user-attributed audit facts (actor_kind = 'user') and previous snapshot on reverted fact.
  const facts = await admin.query<{
    action_id: string;
    actor_kind: string;
    actor_name: string;
    body: Record<string, unknown>;
  }>(
    `select f.action_id, f.actor_kind, f.actor_name, ac.body
       from weft.audit_facts f
       join weft.audit_content ac on ac.company_id = f.company_id and ac.fact_id = f.id
      where f.company_id = $1 and f.action_id in (
        'core.plugin.record.created', 'core.plugin.record.updated', 'core.plugin.record.reverted'
      )
      order by f.occurred_at, f.id`,
    [company],
  );
  expect(facts.rows.every((r) => r.actor_kind === "user")).toBe(true);
  expect(facts.rows.map((r) => r.action_id)).toEqual(
    expect.arrayContaining([
      "core.plugin.record.created",
      "core.plugin.record.updated",
      "core.plugin.record.reverted",
    ]),
  );
  const revertedFact = facts.rows.find((r) => r.action_id === "core.plugin.record.reverted");
  expect(revertedFact?.body).toMatchObject({
    reverted_fact_id: savedRace.factId,
    previous: { version: 2 },
    version: 3,
  });
});

it("imports private history once and rechecks every subject before SDK paging, edits and undo", async () => {
  await installPlugin(business, company, owner, json);
  await perform("enable", id);
  const first = await createSite(business, company, owner, "First");
  const second = await createSite(business, company, owner, "Second");
  await setPersonSites(business, company, owner, sales.id, [first, second]);
  const a = await createContact(business, company, sales, {
    kind: "person",
    name: "North",
    siteId: first,
  });
  const b = await createContact(business, company, sales, {
    kind: "person",
    name: "South",
    siteId: second,
  });
  const session = await openImportSession(business, company, owner, {
    source: "sample",
    adapterKind: "subject_records",
    batchKey: "batch",
  });
  const resource = "saluti.greeting";
  const common = {
    sourceTable: "archive",
    contactId: a,
    authorId: sales.id,
    createdAt: "2019-10-10T10:00:00Z",
    policy: { subjects: [a, b] },
  };
  const note = { ...common, sourceKey: "note", kind: "note" as const, body: "Historical note" };
  const plugin = {
    ...common,
    sourceKey: "plugin",
    kind: "plugin" as const,
    pluginId: id,
    recordKey: "archive",
    resource,
    label: "Private label",
    value: "Private data",
  };
  const apply = (row: typeof note | typeof plugin) =>
    importSubjectRecord(business, company, owner, session, row);
  for (const row of [note, plugin]) {
    const inserted = await apply(row);
    expect(inserted.outcome).toBe("applied");
    expect(await apply(row)).toEqual({ ...inserted, outcome: "skipped" });
  }
  expect(await apply({ ...note, body: "Different" })).toEqual({ outcome: "conflict" });
  await expect(
    apply({ ...note, sourceKey: "wrong", policy: { subjects: [a, randomUUID()] } }),
  ).rejects.toThrow();
  await closeImportSession(business, company, owner, session, "completed");
  await expect(apply(note)).rejects.toThrow();
  expect((await readContact(business, company, sales, a))?.notes).toMatchObject([
    { body: note.body, authorId: sales.id, createdAt: new Date(note.createdAt) },
  ]);
  expect((await readContact(business, company, owner, a))?.notes).toEqual([]);
  const target: PluginContextTarget = {
    companyId: company,
    actor: sales,
    pluginId: id,
    publisher: saluti.publisher,
    operation: "core.plugin.records@1",
    targetId: a,
  };
  const token = await issuePluginContext(business, target);
  if (!token) throw new Error("Missing context");
  const read = () =>
    readPluginRecord(business, target, token, resource, "archive", ["label", "value"]);
  expect(await read()).toMatchObject({ status: "ok", record: { value: plugin.value } });
  const updated = await writePluginRecord(business, target, token, {
    op: "update",
    resource,
    recordKey: "archive",
    fields: { label: "Sensitive" },
    expectedVersion: 1,
  });
  if (updated.status !== "saved") throw new Error("Missing edit");
  expect(
    await writePluginRecord(business, target, token, {
      op: "create",
      resource,
      recordKey: "new",
      fields: { label: "New", value: "Private" },
      policy: common.policy,
    }),
  ).toMatchObject({ status: "saved" });
  await setPersonSites(business, company, owner, sales.id, [first]);
  expect((await readContact(business, company, sales, a))?.notes).toEqual([]);
  expect(await read()).toEqual({ status: "missing" });
  expect(
    await listPluginRecords(business, target, token, { resource, fields: ["label"], limit: 1 }),
  ).toEqual({ status: "ok", items: [], nextCursor: null });
  expect(
    await writePluginRecord(business, target, token, {
      op: "update",
      resource,
      recordKey: "archive",
      fields: { label: "Denied" },
      expectedVersion: 1,
    }),
  ).toEqual({ status: "missing" });
  expect(
    await undoPluginRecord(business, target, token, {
      resource,
      recordKey: "archive",
      factId: updated.factId,
    }),
  ).toEqual({ status: "missing" });
  const warn = vi.fn(async () => {});
  expect(
    await checkIncomingDuplicates(business, company, sales, { name: "South" }, warn),
  ).toBeUndefined();
  expect(warn).toHaveBeenCalledWith({ elsewhere: { siteName: "Second", assigneeName: "Giulia" } });
  await perform("disable", id);
  expect(await read()).toEqual({ status: "denied" });
});

async function makeReadyBarrierRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "weft-private-db-barrier-"));
  const barrierKey = generateKeyPairSync("ed25519").privateKey;
  for (const entry of [
    "deploy/test-server/plugin-barrier.sh",
    "deploy/test-server/compose.plugins.yaml",
    "deploy/test-server/install-plugin-launcher.sh",
    "deploy/test-server/weft-plugin-launcher-run.sh",
    "deploy/test-server/weft-plugin-launcher.service",
    "deploy/test-server/install.sh",
    "packages/core/migrations/0035_plugin_context.sql",
    "packages/core/migrations/0036_plugin_runner.sql",
    "packages/core/migrations/0037_plugin_integrity.sql",
    "packages/core/migrations/0065_plugin_assistant_read.sql",
    "packages/core/migrations/0066_plugin_mcp_tools.sql",
    "packages/core/migrations/0069_plugin_actions.sql",
    "packages/core/migrations/0073_private_plugin_packages.sql",
    "packages/core/migrations/0074_team_import.sql",
    "packages/core/migrations/0075_activity_outcomes.sql",
    "packages/core/migrations/0076_plugin_upgrade.sql",
    "packages/core/migrations/0077_private_assets.sql",
    "packages/core/migrations/0080_active_customers.sql",
    "packages/core/migrations/0081_company_records.sql",
    "packages/core/migrations/0082_line_extensions.sql",
    "packages/core/migrations/0083_inbox.sql",
    "packages/core/src/plugin-integrity/upgrade.ts",
    "packages/core/migrations/0078_connectors.sql",
    "packages/core/src/connectors/accounts.ts",
    "packages/core/src/connectors/vault.ts",
    "packages/core/src/connectors/dispatch.ts",
    "packages/core/migrations/0079_plugin_reads.sql",
    "packages/core/src/connectors/inbound.ts",
    "packages/core/src/connectors/effects.ts",
    "packages/core/src/connectors/responses.ts",
    "packages/core/src/connectors/meta-webhook.ts",
    "packages/core/migrations/0084_plugin_reviews.sql",
    "packages/core/migrations/0085_consent_links.sql",
    "packages/core/migrations/0086_plugin_numbers.sql",
    "packages/core/migrations/0087_import_dates.sql",
    "packages/core/migrations/0088_payments.sql",
    "packages/core/migrations/0089_after_sales.sql",
    "packages/core/migrations/0090_conversations.sql",
    "packages/core/migrations/0091_asset_import.sql",
    "packages/core/migrations/0092_conversation_sequences.sql",
    "packages/core/migrations/0093_company_scope.sql",
    "packages/core/migrations/0094_sequence_temporal_triggers.sql",
    "packages/core/migrations/0095_number_reservation.sql",
    "packages/core/migrations/0096_sequence_filters.sql",
    "packages/core/migrations/0097_subject_sites.sql",
    "packages/core/migrations/0098_ai_budget.sql",
    "packages/core/migrations/0099_conversation_attachments.sql",
    "packages/core/migrations/0100_model_viewer_assets.sql",
    "packages/core/migrations/0101_company_record_access.sql",
    "packages/core/migrations/0102_conversation_mail.sql",
    "packages/core/migrations/0103_personal_accounts.sql",
    "packages/core/migrations/0104_ai_provider_consent.sql",
    "packages/core/migrations/0105_connector_responses.sql",
    "packages/core/migrations/0106_google_calendar.sql",
    "packages/core/migrations/0107_person_rights.sql",
    "packages/core/migrations/0108_ai_provider_events.sql",
    "packages/core/migrations/0109_consent_requests.sql",
    "packages/core/migrations/0110_meta_leads.sql",
    "packages/core/migrations/0111_knowledge.sql",
    "packages/core/migrations/0112_whatsapp.sql",
    "packages/core/migrations/0113_record_assistant.sql",
    "packages/core/migrations/0114_internal_history.sql",
    "packages/core/migrations/0115_plugin_flows.sql",
    "packages/core/migrations/0116_sms.sql",
    "packages/core/migrations/0117_direct_ai.sql",
    "packages/core/migrations/0118_web_lines.sql",
    "packages/core/migrations/0119_consent_history_closed.sql",
    "packages/core/migrations/0120_record_ai_destinations.sql",
    "packages/core/migrations/0121_flow_structure.sql",
    "packages/core/migrations/0122_quote_signature.sql",
    "packages/core/migrations/0123_quote_letters.sql",
    "packages/core/migrations/0124_purpose_erasure.sql",
    "packages/core/migrations/0125_plugin_documents.sql",
    "packages/core/migrations/0126_original_owner.sql",
    "packages/core/migrations/0127_web_reminders.sql",
    "packages/core/migrations/0128_record_permission.sql",
    "packages/core/migrations/0129_technical_holder.sql",
    "packages/core/migrations/0130_checked_lines.sql",
    "packages/core/migrations/0131_interactive_operations.sql",
    "packages/core/migrations/0132_larger_card.sql",
    "packages/core/migrations/0133_record_series.sql",
    "packages/core/migrations/0134_sheet_access.sql",
    "packages/core/migrations/0135_interactive_person.sql",
    "packages/core/migrations/0137_linked_records.sql",
    "packages/core/migrations/0138_quote_proposal.sql",
    "packages/core/migrations/0139_settings_import.sql",
    "packages/core/migrations/0141_older_plugin_entries.sql",
    "packages/core/migrations/0142_merged_contacts.sql",
    "packages/core/migrations/0143_personal_documents.sql",
    "packages/core/migrations/0144_contact_handover.sql",
    "packages/core/migrations/0145_personal_document_links.sql",
    "packages/core/migrations/0146_contact_take.sql",
    "packages/core/migrations/0147_rights_people.sql",
    "packages/core/migrations/0148_person_erasure.sql",
    "packages/core/migrations/0149_person_export.sql",
    "packages/core/migrations/0151_contact_handover_group.sql",
    "packages/core/migrations/0152_proposal_key.sql",
    "packages/core/migrations/0153_production_parts.sql",
    "packages/core/migrations/0154_change_appointment.sql",
    "packages/core/migrations/0155_shop_agenda.sql",
    "packages/core/migrations/0156_opening_hours.sql",
    "packages/core/migrations/0157_conversation_queue.sql",
    "packages/core/migrations/0158_conversation_start.sql",
    "packages/core/migrations/0159_contact_details.sql",
    "packages/core/migrations/0160_collect_imported.sql",
    "packages/core/migrations/0161_receivables.sql",
    "packages/core/migrations/0162_site_key.sql",
    "packages/core/migrations/0163_plugin_cards.sql",
    "packages/core/migrations/0164_address_suggestions.sql",
    "packages/core/migrations/0165_site_booking.sql",
    "packages/core/migrations/0166_order_sheets.sql",
    "packages/core/migrations/0167_supplier_sheets.sql",
    "packages/core/migrations/0168_line_price.sql",
    "packages/core/migrations/0169_quote_discounts.sql",
    "packages/core/migrations/0170_whatsapp_and_contact_mail.sql",
    "packages/core/migrations/0171_plugin_start_order.sql",
    "packages/core/migrations/0172_contact_and_sales.sql",
    "packages/core/migrations/0173_unrecorded_author.sql",
    "packages/core/migrations/0174_order_cancellation.sql",
    "packages/core/migrations/0175_unrecorded_sales.sql",
    "packages/core/migrations/0176_tax_included_regime.sql",
    "packages/core/migrations/0177_balance_to_verify.sql",
    "packages/core/migrations/0178_unrecorded_original.sql",
    "packages/core/migrations/0179_sales_originals.sql",
    "packages/core/migrations/0180_named_signer.sql",
    "packages/core/migrations/0181_price_surcharges.sql",
    "packages/core/migrations/0182_quote_email.sql",
    "packages/core/migrations/0183_imported_order_cancellation.sql",
    "packages/core/migrations/0184_free_line_and_calendar.sql",
    "packages/core/migrations/0185_order_delivery.sql",
    "packages/core/migrations/0186_sales_erasure_hold.sql",
    "packages/core/migrations/0187_sales_erasure_recovery.sql",
    "packages/core/migrations/0188_replay_merge_chain.sql",
    "packages/core/migrations/0189_open_rights.sql",
    "packages/core/migrations/0190_contact_status_counts.sql",
    "packages/core/migrations/0191_long_sale_terms.sql",
    "packages/core/migrations/0192_erased_contact_reads.sql",
    "packages/core/migrations/0193_contact_field_preview.sql",
    "packages/core/migrations/0194_quote_privacy.sql",
    "packages/core/migrations/0195_latest_reprint.sql",
    "packages/core/migrations/0196_conversation_checks.sql",
    "packages/core/migrations/0197_erased_page_checks.sql",
    "packages/core/migrations/0198_contact_field_values.sql",
    "packages/core/migrations/0199_erased_import_digests.sql",
    "packages/core/migrations/0200_record_type_drafts.sql",
    "packages/core/migrations/0201_quote_editions.sql",
    "packages/core/migrations/0202_paper_review.sql",
    "packages/core/migrations/0203_payment_reversals.sql",
    "packages/core/migrations/0204_record_forms.sql",
    "packages/core/migrations/0205_automation_revisions.sql",
    "packages/core/migrations/0206_automation_catalog.sql",
    "packages/core/migrations/0207_automation_tasks.sql",
    "packages/core/migrations/0208_automation_effects.sql",
    "packages/core/migrations/0209_record_automations.sql",
    "packages/core/migrations/0210_contact_reports.sql",
    "packages/core/migrations/0211_sequence_responsibility.sql",
    "packages/core/migrations/0212_automation_service.sql",
    "packages/core/migrations/0213_automation_recovery.sql",
    "packages/core/migrations/0214_automation_composer.sql",
    "packages/core/src/plugin-context.ts",
    "packages/core/src/plugin-integrity/index.ts",
    "packages/core/src/plugin-integrity/private.ts",
    "packages/core/src/plugins.ts",
    "packages/core/src/plugin-runner/assistant-read.ts",
    "packages/core/src/plugin-runner/assistant-write.ts",
    "packages/core/src/plugin-runner/mcp-tools.ts",
    "packages/core/src/grants.ts",
    "packages/core/src/tools/mcp-name.ts",
    "packages/mcp/src/protocol.ts",
    "packages/mcp/src/server.ts",
    "packages/mcp/src/writes.ts",
    "packages/core/src/core-actions.ts",
    "packages/core/src/confirmations.ts",
    "plugins/vendite/release/manifest.json",
    "plugins/vendite/release/plugin.mjs",
    "packages/core/test/barrier/run.ts",
    "packages/plugin-manifest/src/index.ts",
    "packages/plugin-sdk/src/index.ts",
    "pnpm-lock.yaml",
  ]) {
    await mkdir(dirname(join(root, entry)), { recursive: true });
    await writeFile(join(root, entry), "fixture\n");
  }
  await mkdir(dirname(join(root, TARGET_REPORT)), { recursive: true });
  await writeFile(join(root, TARGET_KEY), publicConfig(barrierKey));
  const report = {
    schema: 1 as const,
    environment: "target" as const,
    commit: "a".repeat(40),
    fingerprint: await runnerFingerprint(root),
    host: {
      os: "Ubuntu 26.04 LTS",
      kernel: "7.0.0",
      arch: "x64",
      docker: "29.0.0",
      compose: "5.0.0",
      cgroup: "v2 systemd",
      controllers: "cpu memory pids",
      apparmor: "enabled",
      seccomp: "builtin",
      noNewPrivileges: "daemon default",
      yama: "1",
      unprivilegedUserns: "1",
      node: "24.0.0",
    },
    runtimeBase: TARGET_BASE,
    image: `sha256:${"b".repeat(64)}`,
    brokerUid: 61000,
    limits: TARGET_LIMITS,
    deadlines: TARGET_DEADLINES,
    status: "passed" as const,
    failed_check: null,
    results: {
      ...Object.fromEntries(REPORT_PROBES.map((probe) => [probe, "verified"])),
      wall_deadline: "wall_timeout",
      aggregate_memory: "oom_kill",
      aggregate_pids: "limit_hit",
      aggregate_cpu: "throttled",
      broker_network: "isolated",
      core_death: "lease_recovered_empty_cgroup",
      settings_deviations: "verified",
    },
  };
  await writeFile(join(root, TARGET_REPORT), signReport(report, barrierKey));
  return root;
}

it("installs a signed private code plugin disabled when the barrier is absent and quarantines tampered artefacts", async () => {
  const store = await mkdtemp(join(tmpdir(), "weft-private-db-store-"));
  const trustDir = await mkdtemp(join(tmpdir(), "weft-private-db-trust-"));
  const readyRoot = await makeReadyBarrierRoot();
  const trustPath = join(trustDir, "trust.json");
  const publisherKeyPair = generateKeyPairSync("ed25519");
  const reviewerKeyPair = generateKeyPairSync("ed25519");
  const trustJson = encodePrivateTrustConfig({
    reviewerActive: reviewerKeyPair.publicKey,
    publishers: { bottega: [publisherKeyPair.publicKey] },
  });
  await writeFile(trustPath, trustJson);
  const trust = parsePrivateTrustConfig(trustJson);

  const codePluginId = "com.example.bottega.code";
  const codeManifest = JSON.stringify({
    ...saluti,
    id: codePluginId,
    version: "1.0.0",
    publisher: "bottega",
  });
  const codeSource = `import {readFileSync} from "node:fs";
const input = JSON.parse(readFileSync(0, "utf8"));
process.stdout.write(input.values ? input.operation + ":" + input.values.label : "signed fixture ran");`;
  const codePkg = createPrivatePluginPackage({
    companyId: company,
    files: { "manifest.json": codeManifest, "plugin.mjs": codeSource },
    publisherPrivateKey: publisherKeyPair.privateKey,
    reviewerPrivateKey: reviewerKeyPair.privateKey,
    reviewMode: "manual",
  });
  const codeRaw = JSON.stringify(codePkg);
  const codePreview = inspectPrivatePluginPackage(codeRaw, company, trust, "en");
  expect(codePreview.ok).toBe(true);
  if (!codePreview.ok) return;

  const prevTrustEnv = process.env.WEFT_PRIVATE_PLUGIN_KEYS;
  const prevStoreEnv = process.env.WEFT_PLUGIN_ARTEFACT_STORE;
  process.env.WEFT_PRIVATE_PLUGIN_KEYS = trustPath;
  process.env.WEFT_PLUGIN_ARTEFACT_STORE = store;
  try {
    // Refuses install without matching consent digest.
    expect(
      await installPrivatePlugin(business, company, owner, codeRaw, "0".repeat(64), {
        trust,
        store,
      }),
    ).toEqual({ answer: "consent_required" });

    // Refuses company-scoped approval when presented to another company.
    expect(
      await installPrivatePlugin(
        business,
        other,
        otherOwner,
        codeRaw,
        codePreview.preview.consentDigest,
        { trust, store },
      ),
    ).toEqual({ answer: "private_company_mismatch" });

    // Refuses non-manager without storing the artefact.
    expect(
      await installPrivatePlugin(
        business,
        company,
        sales,
        codeRaw,
        codePreview.preview.consentDigest,
        { trust, store },
      ),
    ).toEqual({ answer: "denied" });

    // ArtefactMismatch during install refuses and records an audited integrity mismatch.
    vi.mocked(writeArtefact).mockRejectedValueOnce(new ArtefactMismatch("simulated"));
    expect(
      await installPrivatePlugin(
        business,
        company,
        owner,
        codeRaw,
        codePreview.preview.consentDigest,
        { trust, store },
      ),
    ).toEqual({ answer: "integrity_mismatch" });

    // With no valid target barrier on this checkout, a signed private code plugin
    // installs disabled and cannot be enabled until the barrier is ready.
    expect(
      await installPrivatePlugin(
        business,
        company,
        owner,
        codeRaw,
        codePreview.preview.consentDigest,
        { trust, store },
      ),
    ).toEqual({ answer: "installed" });

    // Uploading the same manifest through the generic installPlugin path must NOT enable it.
    expect(await installPlugin(business, company, owner, codeManifest)).toEqual({
      answer: "install_conflict",
    });

    // Uploading a different private package digest for the same installed plugin returns install_conflict.
    const conflictPkg = createPrivatePluginPackage({
      companyId: company,
      files: {
        "manifest.json": codeManifest,
        "plugin.mjs": "export function handle() { return { ok: 2 }; }\n",
      },
      publisherPrivateKey: publisherKeyPair.privateKey,
      reviewerPrivateKey: reviewerKeyPair.privateKey,
      reviewMode: "manual",
    });
    const conflictRaw = JSON.stringify(conflictPkg);
    const conflictPreview = inspectPrivatePluginPackage(conflictRaw, company, trust, "en");
    expect(conflictPreview.ok).toBe(true);
    if (!conflictPreview.ok) return;
    expect(
      await installPrivatePlugin(
        business,
        company,
        owner,
        conflictRaw,
        conflictPreview.preview.consentDigest,
        { trust, store },
      ),
    ).toEqual({ answer: "install_conflict" });

    const listed = await listPlugins(business, company, owner);
    const installedCode = listed?.find((p) => p.plugin_id === codePluginId);
    expect(installedCode).toMatchObject({
      plugin_id: codePluginId,
      version: "1.0.0",
      publisher: "bottega",
      state: "disabled",
      privatePackage: {
        publisher_key: codePreview.preview.publisherKey,
        package_digest: codePreview.preview.packageDigest,
        code_digest: codePreview.preview.codeDigest,
        review_mode: "manual",
      },
    });
    expect(await changePlugin(business, company, owner, "enable", codePluginId)).toEqual({
      answer: "denied",
    });

    // Real enable through changePlugin once the target barrier report is ready.
    expect(
      await changePlugin(business, company, owner, "enable", codePluginId, {
        trust,
        store,
        checkoutRoot: readyRoot,
      }),
    ).toEqual({ answer: "enabled" });

    // Load-time verification checks the barrier on every load:
    // default checkout (stale/missing barrier) refuses, ready barrier verifies.
    expect(
      await loadPrivatePlugin(jobs, company, codePluginId, "bottega", { trust, store }),
    ).toMatchObject({ answer: expect.stringMatching(/^barrier_report_/) });
    expect(
      await loadPrivatePlugin(jobs, company, codePluginId, "bottega", {
        trust,
        store,
        checkoutRoot: readyRoot,
      }),
    ).toMatchObject({
      answer: "verified",
      digest: codePreview.preview.codeDigest,
    });
    // Replace only the Linux launcher transport. Execute the exact signed test
    // bundle in a child process after the real DB, barrier and digest checks.
    const target: PluginContextTarget = {
      actor: owner,
      companyId: company,
      pluginId: codePluginId,
      publisher: "bottega",
      operation: "core.contact.read@1",
      targetId: await contextContact(),
    };
    const token = await needToken(target);
    let output = "";
    let submitted: unknown;
    let refuseCall = false;
    const launch = vi.spyOn(supervisor, "startTargetSupervisor").mockResolvedValue({
      async run(work: supervisor.SupervisedWork) {
        await work.start((input) => {
          submitted = input;
        }, AbortSignal.timeout(1000));
        if (refuseCall) {
          expect(
            await work.call(
              {
                id: "test",
                method: "actions.call",
                token: work.token,
                params: { ref: "sales.orders.list@1", input: {} },
              },
              AbortSignal.timeout(1000),
            ),
          ).toMatchObject({ ok: false });
        }
        const path = join(store, work.digest + ".mjs");
        expect(await readFile(path, "utf8")).toBe(codeSource);
        output = execFileSync(process.execPath, [path], {
          input: JSON.stringify(submitted),
          encoding: "utf8",
          env: {},
          timeout: 3000,
        });
        return "complete" as const;
      },
      async close() {},
    });
    try {
      const runner = await startTargetPluginRunner(
        { releaseRoot: readyRoot, artefactStore: store, artefacts: {}, privateOptions: { trust } },
        { business, jobs },
      );
      try {
        expect(await runner.runContact(target, token)).toBe("complete");
        expect(submitted).toMatchObject({ operation: target.operation });
        expect(output).toBe("signed fixture ran");
        output = "";
        const operation = "saluti.greeting.preview@1";
        const form = {
          packageDigest: codePreview.preview.packageDigest,
          values: { label: "Hello" },
        };
        expect(await runner.runDeclaredAction(company, codePluginId, operation, owner, form)).toBe(
          "complete",
        );
        expect(submitted).toEqual({ operation, values: form.values });
        expect(output).toBe("saluti.greeting.preview@1:Hello");
        refuseCall = true;
        expect(await runner.runDeclaredAction(company, codePluginId, operation, owner, form)).toBe(
          "denied",
        );
        await expect(
          runner.runDeclaredAction(company, codePluginId, "unknown.action@1", owner, form),
        ).rejects.toMatchObject({ code: "context_denied" });
        await expect(
          runner.runDeclaredAction(company, codePluginId, operation, owner, {
            ...form,
            packageDigest: "0".repeat(64),
          }),
        ).rejects.toMatchObject({ code: "context_denied" });
      } finally {
        await runner.close();
      }
      expect(output).toBe("saluti.greeting.preview@1:Hello");
    } finally {
      launch.mockRestore();
      await releasePluginContext(business, target, token);
    }
    // Another tenant cannot load this company's private plugin.
    expect(
      await loadPrivatePlugin(jobs, other, codePluginId, "bottega", {
        trust,
        store,
        checkoutRoot: readyRoot,
      }),
    ).toBeUndefined();

    // Tamper the stored artefact on disk: loadPrivatePlugin must quarantine and disable it.
    const bundlePath = join(store, `${codePreview.preview.codeDigest}.mjs`);
    await chmod(bundlePath, 0o644);
    await writeFile(bundlePath, codeSource.replace("signed fixture ran", "altered"));
    expect(
      await loadPrivatePlugin(jobs, company, codePluginId, "bottega", {
        trust,
        store,
        checkoutRoot: readyRoot,
      }),
    ).toEqual({ answer: "integrity_mismatch" });
    expect(await listPluginIntegrityFailures(business, company, owner)).toContain(codePluginId);
    // Generic manifest upload cannot re-enable a quarantined private plugin.
    expect(await installPlugin(business, company, owner, codeManifest)).toEqual({
      answer: "install_conflict",
    });

    // Restore clean bundle and re-enable, then verify runtime publisher key revocation quarantines it.
    await writeFile(bundlePath, codeSource);
    await chmod(bundlePath, 0o444);
    expect(
      await changePlugin(business, company, owner, "enable", codePluginId, {
        trust,
        store,
        checkoutRoot: readyRoot,
      }),
    ).toEqual({ answer: "enabled" });
    const revokedTrust = parsePrivateTrustConfig(
      encodePrivateTrustConfig({
        reviewerActive: reviewerKeyPair.publicKey,
        publishers: {},
      }),
    );
    expect(
      await loadPrivatePlugin(jobs, company, codePluginId, "bottega", {
        trust: revokedTrust,
        store,
        checkoutRoot: readyRoot,
      }),
    ).toEqual({ answer: "integrity_mismatch" });
    expect(await listPluginIntegrityFailures(business, company, owner)).toContain(codePluginId);

    // Declarative signed private plugin (no code) installs enabled immediately;
    // uninstall, block generic restore, block downgrade, and allow signed restore.
    const declPluginId = "com.example.bottega.decl";
    const declManifestV2 = JSON.stringify({
      ...saluti,
      id: declPluginId,
      version: "2.0.0",
      publisher: "bottega",
    });
    const declPkgV2 = createPrivatePluginPackage({
      companyId: company,
      files: { "manifest.json": declManifestV2 },
      publisherPrivateKey: publisherKeyPair.privateKey,
      reviewerPrivateKey: reviewerKeyPair.privateKey,
      reviewMode: "automatic",
    });
    const declRawV2 = JSON.stringify(declPkgV2);
    const declPreviewV2 = inspectPrivatePluginPackage(declRawV2, company, trust, "it");
    expect(declPreviewV2.ok).toBe(true);
    if (!declPreviewV2.ok) return;
    expect(
      await installPrivatePlugin(
        business,
        company,
        owner,
        declRawV2,
        declPreviewV2.preview.consentDigest,
        { trust, store },
      ),
    ).toEqual({ answer: "installed" });
    expect(
      (await listPlugins(business, company, owner))?.find((p) => p.plugin_id === declPluginId)
        ?.state,
    ).toBe("enabled");

    // Uninstall -> generic installPlugin with expanded manifest must be refused.
    expect(await changePlugin(business, company, owner, "uninstall", declPluginId)).toEqual({
      answer: "uninstalled",
    });
    const expandedManifest = JSON.stringify({
      ...saluti,
      id: declPluginId,
      version: "2.0.0",
      publisher: "bottega",
      data: {
        ...saluti.data,
        grants: [{ resource: "core.contact", op: "read", fields: ["name", "phone", "email"] }],
      },
    });
    expect(await installPlugin(business, company, owner, expandedManifest)).toEqual({
      answer: "install_conflict",
    });

    // Downgrade to signed v1.0.0 while v2.0.0 is retained must be refused.
    const declManifestV1 = JSON.stringify({
      ...saluti,
      id: declPluginId,
      version: "1.0.0",
      publisher: "bottega",
    });
    const declPkgV1 = createPrivatePluginPackage({
      companyId: company,
      files: { "manifest.json": declManifestV1 },
      publisherPrivateKey: publisherKeyPair.privateKey,
      reviewerPrivateKey: reviewerKeyPair.privateKey,
    });
    const declRawV1 = JSON.stringify(declPkgV1);
    const declPreviewV1 = inspectPrivatePluginPackage(declRawV1, company, trust, "en");
    expect(declPreviewV1.ok).toBe(true);
    if (!declPreviewV1.ok) return;
    expect(
      await installPrivatePlugin(
        business,
        company,
        owner,
        declRawV1,
        declPreviewV1.preview.consentDigest,
        { trust, store },
      ),
    ).toEqual({ answer: "install_conflict" });

    // Restoring signed v2.0.0 succeeds.
    expect(
      await installPrivatePlugin(
        business,
        company,
        owner,
        declRawV2,
        declPreviewV2.preview.consentDigest,
        { trust, store },
      ),
    ).toEqual({ answer: "restored" });
    expect(
      await loadPrivatePlugin(jobs, company, declPluginId, "bottega", { trust, store }),
    ).toMatchObject({ answer: "verified" });

    // Point 2a: Setting a spoofed GUC in the caller session cannot bypass plugin_install refusal.
    const checkedExpanded = checkManifestJson(expandedManifest);
    expect(checkedExpanded.ok).toBe(true);
    if (!checkedExpanded.ok) return;
    const normalizedExpanded = JSON.stringify(checkedExpanded.manifest);
    const spoofedInstall = await asViewer(business, company, owner, async (c) => {
      await c.query("select set_config('weft.private_install_active', '1', true)");
      const res = await c.query<{ answer: string }>(
        "select weft.plugin_install($1, true) as answer",
        [normalizedExpanded],
      );
      return res.rows[0]?.answer;
    });
    expect(spoofedInstall).toBe("install_conflict");

    // Point 2b: Direct SQL call to plugin_private_install with a forged manifest paired with a real
    // approval and package_digest is refused and quarantined on load and on enable.
    const forgedPluginId = "com.example.bottega.forged";
    const forgedManifestObj = {
      ...saluti,
      id: forgedPluginId,
      version: "1.0.0",
      publisher: "bottega",
      data: {
        ...saluti.data,
        grants: [{ resource: "core.contact", op: "read", fields: ["name", "phone", "email"] }],
      },
    };
    const forgedManifestText = JSON.stringify(forgedManifestObj);
    const checkedForged = checkManifestJson(forgedManifestText);
    expect(checkedForged.ok).toBe(true);
    if (!checkedForged.ok) return;
    const forgedInstallAnswer = await asViewer(business, company, owner, async (c) => {
      const res = await c.query<{ answer: string }>(
        `select weft.plugin_private_install(
           $1, true, $2, $3::jsonb, $4, $5, null, 'automatic', $6::jsonb, $7
         ) as answer`,
        [
          JSON.stringify(checkedForged.manifest),
          forgedManifestText,
          JSON.stringify(declPkgV2.digests),
          declPkgV2.publisherSignature.key,
          declPkgV2.packageDigest,
          JSON.stringify(declPkgV2.approval),
          declPreviewV2.preview.consentDigest,
        ],
      );
      return res.rows[0]?.answer;
    });
    expect(forgedInstallAnswer).toBe("installed");
    expect(
      await loadPrivatePlugin(jobs, company, forgedPluginId, "bottega", { trust, store }),
    ).toEqual({ answer: "integrity_mismatch" });
    expect(
      await changePlugin(business, company, owner, "enable", forgedPluginId, { trust, store }),
    ).toEqual({ answer: "integrity_mismatch" });

    // Point 4: plugin_private_for fails closed when weft.plugins.manifest drifts from pkg.manifest.
    expect(await changePlugin(business, company, owner, "disable", declPluginId)).toEqual({
      answer: "disabled",
    });
    await admin.query(
      "update weft.plugins set manifest = $3::jsonb where company_id = $1 and plugin_id = $2",
      [company, declPluginId, normalizedExpanded],
    );
    expect(
      await changePlugin(business, company, owner, "enable", declPluginId, { trust, store }),
    ).toEqual({ answer: "integrity_mismatch" });

    // Point 5: data_exception (e.g. NUL escape \u0000 -> SQLSTATE 22P05) returns 'invalid'.
    const nulAnswer = await asViewer(business, company, owner, async (c) => {
      const res = await c.query<{ answer: string }>(
        "select weft.plugin_install($1, true) as answer",
        ['{"id":"com.example.null\\u0000"}'],
      );
      return res.rows[0]?.answer;
    });
    expect(nulAnswer).toBe("invalid");
  } finally {
    if (prevTrustEnv === undefined) delete process.env.WEFT_PRIVATE_PLUGIN_KEYS;
    else process.env.WEFT_PRIVATE_PLUGIN_KEYS = prevTrustEnv;
    if (prevStoreEnv === undefined) delete process.env.WEFT_PLUGIN_ARTEFACT_STORE;
    else process.env.WEFT_PLUGIN_ARTEFACT_STORE = prevStoreEnv;
    await rm(store, { recursive: true, force: true });
    await rm(trustDir, { recursive: true, force: true });
    await rm(readyRoot, { recursive: true, force: true });
  }
});

// A signed update, or a return to the previous package, that erases less for
// a purpose waits for the owner's acceptance at that moment.
it("asks the owner before an update or a rollback erases less for a purpose", async () => {
  const publisher = generateKeyPairSync("ed25519"),
    reviewer = generateKeyPairSync("ed25519");
  const trust = parsePrivateTrustConfig(
    encodePrivateTrustConfig({
      reviewerActive: reviewer.publicKey,
      publishers: { bottega: [publisher.publicKey] },
    }),
  );
  const pluginId = "com.example.bottega.erasure";
  const card = sampleConsentCard();
  const install = (version: string, proof: "record" | "none", accept = false) => {
    const manifest = {
      ...card,
      id: pluginId,
      publisher: "bottega",
      version,
      data: {
        ...card.data,
        purposeErasure: {
          version: 1,
          records: [
            { resource: "courses.proof", purpose: "suggestions", erase: proof },
            { resource: "courses.state", purpose: "suggestions", erase: "record" },
          ],
        },
      },
    };
    const raw = JSON.stringify(
      createPrivatePluginPackage({
        companyId: company,
        files: { "manifest.json": JSON.stringify(manifest) },
        publisherPrivateKey: publisher.privateKey,
        reviewerPrivateKey: reviewer.privateKey,
      }),
    );
    const preview = inspectPrivatePluginPackage(raw, company, trust, "en");
    if (!preview.ok) throw Error(preview.answer);
    return installPrivatePlugin(business, company, owner, raw, preview.preview.consentDigest, {
      trust,
      acceptWeakerErasure: accept,
    });
  };
  const current = async () =>
    (await listPlugins(business, company, owner))?.find((p) => p.plugin_id === pluginId);
  expect(await install("1.0.0", "record")).toEqual({ answer: "installed" });
  expect(await install("1.1.0", "none")).toEqual({ answer: "erasure_review" });
  expect((await current())?.version).toBe("1.0.0");
  expect(await install("1.1.0", "none", true)).toEqual({ answer: "upgraded" });
  // Erasing more needs no acceptance.
  expect(await install("1.2.0", "record")).toEqual({ answer: "upgraded" });
  const digest = (await current())?.privatePackage?.package_digest;
  if (!digest) throw Error("missing package");
  expect(await restorePlugin(business, company, owner, pluginId, digest, { trust })).toEqual({
    answer: "erasure_review",
  });
  expect((await current())?.version).toBe("1.2.0");
  expect(
    await restorePlugin(business, company, owner, pluginId, digest, {
      trust,
      acceptWeakerErasure: true,
    }),
  ).toEqual({ answer: "restored" });
  expect((await current())?.version).toBe("1.1.0");
});

// A catalogue card that comes back over a retained plugin passes the same
// check in the database as a signed update. Only an owner can accept, and
// only for the transaction of that change.
it("asks the owner before a catalogue reinstall erases less for a purpose", async () => {
  const pluginId = "com.example.catalogue.erasure";
  const card = sampleConsentCard();
  const json = (version: string, proof: "record" | "none") =>
    JSON.stringify({
      ...card,
      id: pluginId,
      version,
      data: {
        ...card.data,
        purposeErasure: {
          version: 1,
          records: [
            { resource: "courses.proof", purpose: "suggestions", erase: proof },
            { resource: "courses.state", purpose: "suggestions", erase: "record" },
          ],
        },
      },
    });
  const current = async () =>
    (await listPlugins(business, company, owner))?.find((p) => p.plugin_id === pluginId);
  const proof = async () =>
    (
      await admin.query<{ erase: string }>(
        `select manifest#>>'{data,purposeErasure,records,0,erase}' as erase from weft.plugins
         where company_id=$1 and plugin_id=$2`,
        [company, pluginId],
      )
    ).rows[0]?.erase;
  expect(await installPlugin(business, company, owner, json("1.0.0", "record"))).toEqual({
    answer: "installed",
  });
  // A catalogue card never replaces an installed one.
  expect(await installPlugin(business, company, owner, json("1.1.0", "none"))).toEqual({
    answer: "install_conflict",
  });
  expect(await proof()).toBe("record");
  // A reinstall of the retained plugin that erases less.
  expect(await changePlugin(business, company, owner, "uninstall", pluginId)).toEqual({
    answer: "uninstalled",
  });
  expect((await current())?.state ?? "uninstalled_retained").toBe("uninstalled_retained");
  expect(await installPlugin(business, company, owner, json("1.0.0", "none"))).toEqual({
    answer: "erasure_review",
  });
  expect(await proof()).toBe("record");
  // Someone who is not the owner cannot accept.
  expect(
    await asViewer(
      business,
      company,
      sales,
      async (client) =>
        (
          await client.query<{ accepted: boolean }>(
            "select weft.accept_weaker_erasure($1) as accepted",
            [pluginId],
          )
        ).rows[0]?.accepted,
    ),
  ).toBe(false);
  expect(
    await installPlugin(business, company, sales, json("1.0.0", "none"), {
      acceptWeakerErasure: true,
    }),
  ).not.toEqual({ answer: "installed" });
  expect(await proof()).toBe("record");
  // An acceptance holds only for its own transaction.
  await asViewer(business, company, owner, (client) =>
    client.query("select weft.accept_weaker_erasure($1)", [pluginId]),
  );
  expect(await installPlugin(business, company, owner, json("1.0.0", "none"))).toEqual({
    answer: "erasure_review",
  });
  expect(
    await installPlugin(business, company, owner, json("1.0.0", "none"), {
      acceptWeakerErasure: true,
    }),
  ).toEqual({ answer: "restored" });
  expect(await proof()).toBe("none");
  // Erasing more needs no acceptance.
  expect(await changePlugin(business, company, owner, "uninstall", pluginId)).toEqual({
    answer: "uninstalled",
  });
  expect(await installPlugin(business, company, owner, json("1.2.0", "record"))).toEqual({
    answer: "restored",
  });
  expect(await proof()).toBe("record");
  // A direct change of the stored card in the database is checked too.
  await expect(
    admin.query(
      `update weft.plugins set manifest=jsonb_set(manifest,'{data,purposeErasure,records,0,erase}','"none"')
       where company_id=$1 and plugin_id=$2`,
      [company, pluginId],
    ),
  ).rejects.toThrow(/erasure_review/);
});

it("rolls back interrupted signed upgrades and preserves records across upgrade and restore", async () => {
  const publisher = generateKeyPairSync("ed25519"),
    rotated = generateKeyPairSync("ed25519"),
    reviewer = generateKeyPairSync("ed25519");
  const trust = parsePrivateTrustConfig(
    encodePrivateTrustConfig({
      reviewerActive: reviewer.publicKey,
      publishers: { bottega: [publisher.publicKey, rotated.publicKey] },
    }),
  );
  const pluginId = "com.example.bottega.upgrade";
  const resource = "shelf.shared";
  const install = async (version: string, standalone = false) => {
    const manifest = {
      ...saluti,
      id: pluginId,
      publisher: "bottega",
      version,
      data: {
        ...saluti.data,
        adds: {
          ...saluti.data.adds,
          numberSeries: ["ticket"],
          companyRecordTypes: version === "1.0.0" ? [] : [resource],
        },
        ...(standalone ? { companySchemas: { [resource]: { scope: "company" } } } : {}),
        grants:
          version === "1.0.0"
            ? saluti.data.grants
            : [
                ...saluti.data.grants,
                ...saluti.data.grants
                  .filter((g) => g.resource === "saluti.greeting")
                  .map((g) => ({ ...g, resource })),
              ],
      },
    };
    const raw = JSON.stringify(
      createPrivatePluginPackage({
        companyId: company,
        files: { "manifest.json": JSON.stringify(manifest) },
        publisherPrivateKey: version === "1.0.0" ? publisher.privateKey : rotated.privateKey,
        reviewerPrivateKey: reviewer.privateKey,
      }),
    );
    const preview = inspectPrivatePluginPackage(raw, company, trust, "en");
    if (!preview.ok) throw Error(preview.answer);
    return installPrivatePlugin(business, company, owner, raw, preview.preview.consentDigest, {
      trust,
    });
  };
  const current = async () =>
    (await listPlugins(business, company, owner))?.find((p) => p.plugin_id === pluginId);
  expect(await install("1.0.0")).toEqual({ answer: "installed" });
  const target: PluginContextTarget = {
    actor: owner,
    companyId: company,
    pluginId,
    publisher: "bottega",
    operation: "core.plugin.records@1",
    targetId: await contextContact(),
  };
  const token = await needToken(target);
  expect(
    await writePluginRecord(business, target, token, {
      op: "create",
      resource: "saluti.greeting",
      recordKey: "greeting",
      fields: { label: "Hello", value: "World" },
    }),
  ).toMatchObject({ status: "saved" });
  const firstNumber = {
    series: "ticket",
    resource: "saluti.greeting",
    recordId: "greeting",
    idempotencyKey: randomUUID(),
  };
  expect(await pluginNumber(business, target, token, true, firstNumber)).toEqual({
    status: "ok",
    number: 1,
  });
  await releasePluginContext(business, target, token);
  await admin.query(`create function weft.interrupt_upgrade() returns trigger language plpgsql as $$ begin raise exception 'interrupted'; end $$;
 create trigger interrupt_upgrade before update of manifest on weft.plugins for each row when (new.plugin_id='com.example.bottega.upgrade') execute function weft.interrupt_upgrade()`);
  try {
    await expect(install("1.1.0")).rejects.toThrow("interrupted");
  } finally {
    await admin.query(
      "drop trigger interrupt_upgrade on weft.plugins; drop function weft.interrupt_upgrade()",
    );
  }
  expect((await current())?.version).toBe("1.0.0");
  const previousKey = (await current())?.privatePackage?.publisher_key;
  expect(await install("1.1.0")).toEqual({ answer: "upgraded" });
  const upgraded = await needToken(target);
  expect(
    await writePluginRecord(business, target, upgraded, {
      op: "create",
      resource,
      recordKey: "box",
      fields: { label: "Box", value: 1 },
      policy: { subjects: [target.targetId] },
    }),
  ).toMatchObject({ status: "saved" });
  expect(await pluginNumber(business, target, upgraded, true, firstNumber)).toEqual({
    status: "ok",
    number: 1,
  });
  expect(
    await writePluginRecord(business, target, upgraded, {
      op: "create",
      resource: firstNumber.resource,
      recordKey: "second",
      fields: { label: "Second", value: "Sample" },
    }),
  ).toMatchObject({ status: "saved" });
  expect(
    await pluginNumber(business, target, upgraded, true, {
      ...firstNumber,
      recordId: "second",
      idempotencyKey: randomUUID(),
    }),
  ).toEqual({ status: "ok", number: 2 });
  await releasePluginContext(business, target, upgraded);
  expect((await current())?.privatePackage?.publisher_key).not.toBe(previousKey);
  expect(await loadPrivatePlugin(jobs, company, pluginId, "bottega", { trust })).toMatchObject({
    answer: "verified",
  });
  expect(await install("1.0.1")).toEqual({ answer: "version_not_newer" });
  expect(
    (
      await admin.query(
        `select f.id from weft.audit_facts f join weft.plugins p on p.id=f.target_id
    where p.company_id=$1 and p.plugin_id=$2 and f.action_id='core.plugin.installed' and f.outcome='failed'`,
        [company, pluginId],
      )
    ).rowCount,
  ).toBe(1);
  const info = (await current())?.privatePackage;
  expect(info?.previousVersion).toBe("1.0.0");
  if (!info) throw Error("missing backup");
  const revoked = parsePrivateTrustConfig(
    encodePrivateTrustConfig({
      reviewerActive: generateKeyPairSync("ed25519").publicKey,
      reviewerRevoked: [reviewer.publicKey],
      publishers: { bottega: [publisher.publicKey] },
    }),
  );
  expect(
    await restorePlugin(business, company, owner, pluginId, info.package_digest, {
      trust: revoked,
    }),
  ).toEqual({ answer: "private_approval_invalid" });
  expect((await current())?.version).toBe("1.1.0");
  const retired = parsePrivateTrustConfig(
    encodePrivateTrustConfig({
      reviewerActive: generateKeyPairSync("ed25519").publicKey,
      reviewerRetired: [reviewer.publicKey],
      publishers: { bottega: [publisher.publicKey, rotated.publicKey] },
    }),
  );
  expect(
    await restorePlugin(business, company, owner, pluginId, info.package_digest, {
      trust: retired,
    }),
  ).toEqual({ answer: "restored" });
  expect((await current())?.version).toBe("1.0.0");
  expect((await current())?.privatePackage?.publisher_key).toBe(previousKey);
  // A rollback may hide the type, but cannot turn retained subject data into company data.
  await expect(install("1.2.0", true)).rejects.toMatchObject({ code: "23514" });
  const next = await needToken(target);
  expect(
    await readPluginRecord(business, target, next, "saluti.greeting", "greeting", [
      "label",
      "value",
      "version",
    ]),
  ).toMatchObject({ status: "ok", record: { label: "Hello", value: "World", version: 1 } });
  await releasePluginContext(business, target, next);
  expect(await loadPrivatePlugin(jobs, company, pluginId, "bottega", { trust: revoked })).toEqual({
    answer: "integrity_mismatch",
  });
  expect((await current())?.state).toBe("disabled");
});

it("refuses a signed plugin rollback that would widen company access and keeps the current version usable", async () => {
  const publisher = generateKeyPairSync("ed25519");
  const reviewer = generateKeyPairSync("ed25519");
  const trust = parsePrivateTrustConfig(
    encodePrivateTrustConfig({
      reviewerActive: reviewer.publicKey,
      publishers: { bottega: [publisher.publicKey] },
    }),
  );
  const pluginId = "com.example.bottega.pricing";
  const resource = "pricing.rules";
  const install = async (version: string, restricted: boolean) => {
    const manifest = {
      ...saluti,
      id: pluginId,
      publisher: "bottega",
      version,
      actions: [],
      ui: [],
      jobs: [],
      data: {
        adds: { companyRecordTypes: [resource] },
        companySchemas: {
          [resource]: { scope: "company", ...(restricted ? { access: "owner" } : {}) },
        },
        grants: saluti.data.grants
          .filter((g) => g.resource === "saluti.greeting")
          .map((g) => ({ ...g, resource })),
        search: [],
        export: false,
      },
    };
    const raw = JSON.stringify(
      createPrivatePluginPackage({
        companyId: company,
        files: { "manifest.json": JSON.stringify(manifest) },
        publisherPrivateKey: publisher.privateKey,
        reviewerPrivateKey: reviewer.privateKey,
      }),
    );
    const preview = inspectPrivatePluginPackage(raw, company, trust, "en");
    if (!preview.ok) throw Error(preview.answer);
    return installPrivatePlugin(business, company, owner, raw, preview.preview.consentDigest, {
      trust,
    });
  };
  const current = async () =>
    (await listPlugins(business, company, owner))?.find((p) => p.plugin_id === pluginId);
  const target: PluginContextTarget = {
    actor: owner,
    companyId: company,
    pluginId,
    publisher: "bottega",
    operation: "core.plugin.records@1",
    targetId: company,
  };
  const otherViewer = { ...target, actor: sales };
  expect(await install("1.0.0", false)).toEqual({ answer: "installed" });
  const token = await needToken(target);
  expect(
    await writePluginRecord(business, target, token, {
      op: "create",
      resource,
      recordKey: "main",
      fields: { label: "Rule", value: 10 },
    }),
  ).toMatchObject({ status: "saved" });
  expect(
    await readPluginRecord(business, otherViewer, await needToken(otherViewer), resource, "main", [
      "value",
    ]),
  ).toEqual({ status: "ok", record: { value: 10 } });
  expect(await install("1.1.0", true)).toEqual({ answer: "upgraded" });
  const installed = await current();
  const digest = installed?.privatePackage?.package_digest;
  if (!digest) throw Error("Missing package digest");
  expect(installed.privatePackage?.previousVersion).toBe("1.0.0");
  expect(await restorePlugin(business, company, owner, pluginId, digest, { trust })).toEqual({
    answer: "restore_would_widen_access",
  });
  expect(await current()).toMatchObject({
    state: "enabled",
    version: "1.1.0",
    privatePackage: { package_digest: digest, previousVersion: "1.0.0" },
  });
  expect(
    (
      await admin.query(
        "select owner_only from weft.plugin_company_records where company_id=$1 and resource=$2",
        [company, resource],
      )
    ).rows,
  ).toEqual([{ owner_only: true }]);
  expect(await issuePluginContext(business, otherViewer)).toBeNull();
  const fresh = await needToken(target);
  expect(await readPluginRecord(business, target, fresh, resource, "main", ["value"])).toEqual({
    status: "ok",
    record: { value: 10 },
  });
  expect(
    await writePluginRecord(business, target, fresh, {
      op: "update",
      resource,
      recordKey: "main",
      expectedVersion: 1,
      fields: { value: 11 },
    }),
  ).toMatchObject({ status: "saved", version: 2 });
  expect(await install("1.2.0", true)).toEqual({ answer: "upgraded" });
});

it("imports immutable private assets and checks both sites, assignment, purpose and revocation", {
  timeout: 60000,
}, async () => {
  const first = await createSite(business, company, owner, "Archive North");
  const second = await createSite(business, company, owner, "Archive South");
  await setPersonSites(business, company, owner, sales.id, [first, second]);
  const subjects = await Promise.all(
    [first, second].map((siteId) =>
      createContact(business, company, sales, { kind: "person", name: siteId, siteId }),
    ),
  );
  const session = await openImportSession(business, company, owner, {
    source: "archive",
    adapterKind: "private_assets",
    batchKey: "batch",
  });
  const bytes = Buffer.alloc(70000, 0x20);
  bytes.write("v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n#");
  const input = {
    sourceTable: "originals",
    sourceKey: "original",
    authorId: sales.id,
    createdAt: "2019-10-10T10:00:00Z",
    subjects,
    purpose: "operational" as const,
    displayName: "original.obj",
    bytes,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
  const apply = (row: Parameters<typeof importAsset>[4]) =>
    importAsset(business, company, owner, session, row);
  const result = await apply(input);
  if (result.outcome !== "applied") throw new Error("Missing original");
  expect(await apply(input)).toEqual({ ...result, outcome: "skipped" });
  expect(await apply({ ...input, displayName: "replacement.bin" })).toEqual({
    outcome: "conflict",
  });
  await expect(apply({ ...input, bytes: Buffer.from("other") })).rejects.toThrow();
  await expect(
    apply({ ...input, sourceKey: "missing", subjects: [randomUUID()] }),
  ).rejects.toThrow();
  await expect(setAssetImportLimit(business, company, sales, 1)).rejects.toThrow();
  for (const length of [8_650_752, 41_943_040]) {
    const large = Buffer.alloc(length, 0x55);
    large[length - 1] = 0x66;
    const sha256 = createHash("sha256").update(large).digest("hex");
    const imported = await apply({ ...input, sourceKey: String(length), bytes: large, sha256 });
    if (imported.outcome !== "applied") throw new Error("Missing large original");
    const token = (await issueAssetLink(business, company, sales, imported.targetId))?.split(
      "#",
    )[1];
    if (!token) throw new Error("Missing large link");
    const download = await openAssetDownload(business, company, sales, imported.targetId, token);
    expect(download?.byteSize).toBe(length);
    expect(
      createHash("sha256")
        .update(Buffer.from(await new Response(download?.body).arrayBuffer()))
        .digest("hex"),
    ).toBe(sha256);
  }
  const oversized = Buffer.alloc(67_108_865);
  await expect(
    apply({
      ...input,
      sourceKey: "blocked",
      bytes: oversized,
      sha256: createHash("sha256").update(oversized).digest("hex"),
    }),
  ).rejects.toThrow("file_too_big");
  await setAssetImportLimit(business, company, owner, bytes.length - 1);
  await setAssetImportLimit(business, company, owner, bytes.length - 1);
  expect(await apply(input)).toEqual({ ...result, outcome: "skipped" });
  expect(
    (
      await admin.query(
        `select f.actor_name,c.body from weft.audit_facts f
    join weft.audit_content c on c.company_id=f.company_id and c.fact_id=f.id
    where f.company_id=$1 and f.target_id=$1 and f.action_id='core.asset.import_limit_set'
      and f.outcome='succeeded'`,
        [company],
      )
    ).rows,
  ).toEqual([
    { actor_name: owner.id, body: { previousBytes: 67_108_864, maxBytes: bytes.length - 1 } },
  ]);
  await expect(apply({ ...input, sourceKey: "blocked" })).rejects.toThrow("file_too_big");
  await setAssetImportLimit(business, company, owner, bytes.length);
  const blocked = await apply({ ...input, sourceKey: "blocked", purpose: "consent" });
  if (blocked.outcome !== "applied") throw new Error("Missing private asset");
  await closeImportSession(business, company, owner, session, "completed");
  await expect(apply(input)).rejects.toMatchObject({
    code: "42501",
    message: "import_session_closed",
  });
  expect(await issueAssetLink(business, company, sales, blocked.targetId)).toBeUndefined();
  const pluginId = "com.example.evidence";
  const proof = "shared.proof",
    state = "shared.state";
  const card = {
    ...saluti,
    id: pluginId,
    actions: [],
    ui: [],
    jobs: [],
    data: {
      adds: { companyRecordTypes: [proof, state] },
      search: [],
      export: false,
      companySchemas: {
        [proof]: { immutable: true },
        [state]: {
          visibility: "all",
          publicFields: { use: "text", ref: "text", withdrawn: "boolean", when: "timestamp" },
        },
      },
      consentEvidence: {
        proof,
        state,
        purposes: ["archive", "other"],
        healthPurposes: ["archive"],
        fields: { purpose: "use", proofRef: "ref", revoked: "withdrawn", revokedAt: "when" },
      },
      grants: [proof, state].flatMap((resource) => [
        ...saluti.data.grants
          .filter((g) => g.resource === "saluti.greeting")
          .map((g) => ({
            ...g,
            resource,
            ...(resource === proof && g.op === "update" ? { fields: ["label"] } : {}),
          })),
        { resource, op: "link", fields: ["subject"] },
      ]),
    },
  };
  const configured = Object.assign(card, {
    connectors: [
      {
        id: "render",
        secretRef: "fixture",
        baseUrl: "configured-at-install",
        methods: ["POST"],
        paths: ["/figure", "/measure", "/report"],
        maxBodyKb: 1,
        responses: [
          {
            action: "figure",
            path: "/figure",
            method: "POST",
            purpose: "archive",
            kind: "asset",
            maxBytes: 1024,
            extension: "obj",
            mediaTypes: ["model/obj"],
          },
          {
            action: "report",
            path: "/report",
            method: "POST",
            purpose: "archive",
            kind: "asset",
            maxBytes: 1024,
            extension: "pdf",
            mediaTypes: ["Application/PDF"],
          },
          {
            action: "measure",
            path: "/measure",
            method: "POST",
            purpose: "archive",
            kind: "json",
            maxBytes: 1024,
            schema: {
              type: "object",
              additionalProperties: false,
              required: ["x"],
              properties: { x: { type: "number", minimum: 0, maximum: 10 } },
            },
          },
        ],
      },
    ],
  });
  for (const [extension, type] of [
    ["bin", "application/octet-stream"],
    ["html", "text/html"],
    ["obj", "image/png"],
    ["pdf", "model/obj"],
  ] as const) {
    const invalid = structuredClone(configured);
    Object.assign(invalid.connectors[0]?.responses[0] ?? {}, { extension, mediaTypes: [type] });
    expect(checkManifestJson(JSON.stringify(invalid))).toMatchObject({
      ok: false,
      issues: [{ code: "connector_asset_type" }],
    });
  }
  const invalidCard = structuredClone(card);
  Object.assign(invalidCard.data.companySchemas[state], { immutable: true });
  expect(await installPlugin(business, company, owner, JSON.stringify(invalidCard))).toMatchObject({
    answer: "manifest",
    refusal: { issues: [{ code: "reference", path: "manifest.data.consentEvidence" }] },
  });
  expect(await installPlugin(business, company, owner, JSON.stringify(card))).toEqual({
    answer: "installed",
  });
  await perform("enable", pluginId);
  const target: PluginContextTarget = {
    companyId: company,
    actor: sales,
    pluginId,
    publisher: saluti.publisher,
    operation: "core.plugin.records@1",
    targetId: subjects[0] as string,
  };
  const immutableState = await admin.query(
    "select weft.plugin_card_shape(jsonb_set(manifest,array['data','companySchemas',$2::text,'immutable'],'true')) as accepted from weft.plugins where plugin_id=$1 and company_id=$3",
    [pluginId, state, company],
  );
  expect(immutableState.rows[0].accepted).toBe(false);
  const shape = async (field: string) =>
    (
      await admin.query(
        "select weft.plugin_card_shape(jsonb_set(manifest,'{data,consentEvidence,fields,revoked}',to_jsonb($2::text))) as accepted from weft.plugins where plugin_id=$1 and company_id=$3",
        [pluginId, field, company],
      )
    ).rows[0].accepted;
  expect(await shape("withdrawn")).toBe(true);
  for (const field of ["private", "use"]) expect(await shape(field)).toBe(false);
  const newContext = async () => {
    const token = await issuePluginContext(business, target);
    if (!token) throw new Error("Missing context");
    return token;
  };
  let bearer = await newContext();
  const write = (opts: Parameters<typeof writePluginRecord>[3]) =>
    writePluginRecord(business, target, bearer, opts);
  const value = { use: "archive", ref: "document", withdrawn: false, when: null };
  for (const [resource, recordKey] of [
    [proof, "document"],
    [state, "decision"],
  ] as const) {
    expect(
      await write({
        op: "create",
        resource,
        recordKey,
        fields: { label: "Example", value: resource === proof ? "private" : value },
        policy: { subjects: resource === proof ? subjects : [target.targetId] },
      }),
    ).toMatchObject({ status: "saved" });
  }
  // A consent state names one person since 0121. This one comes from before
  // and covers both subjects.
  await admin.query("alter table weft.record_subjects disable trigger consent_state_one_subject");
  try {
    await admin.query(
      `insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
       select r.company_id,'plugin',r.id,s,'plugin','restricted',true
         from weft.plugin_company_records r join weft.plugins p on p.id=r.plugin,
           unnest($3::uuid[]) s
        where p.plugin_id=$1 and r.resource=$2 and r.record_key='decision'`,
      [pluginId, state, subjects.slice(1)],
    );
  } finally {
    await admin.query("alter table weft.record_subjects enable trigger consent_state_one_subject");
  }
  const rewriteProof = (expectedVersion: number) =>
    write({
      op: "update",
      resource: proof,
      recordKey: "document",
      fields: { value: "replacement" },
      expectedVersion,
    });
  expect(await rewriteProof(1)).toEqual({ status: "denied" });
  const asset = blocked.targetId;
  // A context binds the evidence of its own contact only.
  const bind = async (
    subject: string,
    expectedVersion = 1,
    purpose = "archive",
    proofVersion = 1,
    assetId = asset,
    context = subject,
  ) => {
    const where = { ...target, targetId: context };
    const token = context === target.targetId ? bearer : await issuePluginContext(business, where);
    if (!token) throw new Error("Missing context");
    return writePluginRecord(business, where, token, {
      op: "bindAsset",
      resource: state,
      recordKey: "decision",
      expectedVersion,
      fields: { subject, asset: assetId, proof: "document", proofVersion, purpose },
    });
  };
  const issue = () => issueAssetLink(business, company, sales, asset);
  expect(await bind(target.targetId, 1, "other")).toEqual({ status: "denied" });
  expect(await bind(target.targetId)).toMatchObject({ status: "saved" });
  expect(await issue()).toBeUndefined();
  const partner = subjects[1] as string;
  expect(await bind(partner, 1, "archive", 1, asset, target.targetId), "other person").toEqual({
    status: "denied",
  });
  expect(await bind(partner)).toMatchObject({ status: "saved" });
  const old = (await issue())?.split("#")[1];
  if (!old) throw new Error("Missing link");
  const open = (token: string) => openAssetDownload(business, company, sales, asset, token);
  const snapshot = async () =>
    (
      await admin.query("select consent_purpose,bindings from weft.private_assets where id=$1", [
        asset,
      ])
    ).rows[0];
  const before = await snapshot();
  expect(before.consent_purpose).toBe("archive");
  expect(Object.keys(before.bindings)).toHaveLength(2);
  const consent = { ...before.bindings[target.targetId], purpose: "archive" };
  await installOfficialPlugin(business, company, owner, CONVERSATIONS_ID);
  const mail = await openImportSession(business, company, owner, {
    source: "archive",
    adapterKind: "conversations",
    batchKey: "mail",
  });
  const receipt = await importConversation(business, company, owner, mail, {
    sourceTable: "mail",
    sourceKey: "one",
    direction: "inbound",
    channelKind: "email",
    lineKey: "default",
    contactId: target.targetId,
    sentAt: input.createdAt,
    body: "",
    attachments: [{ ...input, sourceKey: "enclosure", purpose: "consent", consent }],
  });
  await closeImportSession(business, company, owner, mail, "completed");
  if (receipt.outcome !== "applied") throw new Error("Missing archived message");
  const files = async () =>
    (await readConversationThread(business, company, sales, receipt.threadId))?.messages[0]
      ?.attachments;
  const enclosure = (await files())?.[0]?.id;
  if (!enclosure) throw new Error("Missing consent attachment");
  const key = (await issueAssetLink(business, company, sales, enclosure))?.split("#")[1];
  if (!key) throw new Error("Missing attachment link");
  const download = () => openAssetDownload(business, company, sales, enclosure, key);
  expect(await download()).toBeDefined();
  await setPersonSites(business, company, owner, sales.id, [first]);
  expect(await files()).toEqual([]);
  expect(await download()).toBeUndefined();
  await setPersonSites(business, company, owner, sales.id, [first, second]);
  expect(await download()).toBeDefined();
  const secondSession = await openImportSession(business, company, owner, {
    source: "archive",
    adapterKind: "private_assets",
    batchKey: "bind",
  });

  const atomic = (sourceKey: string, evidence = consent) =>
    importAsset(business, company, owner, secondSession, {
      ...input,
      sourceKey,
      purpose: "consent",
      consent: evidence,
    });
  for (const invalid of [
    { purpose: "other" },
    { proofVersion: 2 },
    { version: 2 },
    { proof: randomUUID() },
  ])
    await expect(atomic("atomic", { ...consent, ...invalid })).rejects.toThrow("file_malformed");
  await expect(
    importAsset(business, company, owner, secondSession, {
      ...input,
      sourceKey: "atomic",
      purpose: "operational",
      consent,
    }),
  ).rejects.toThrow("file_malformed");
  const pair = await Promise.all([atomic("atomic"), atomic("atomic")]);
  expect(pair.map((x) => x.outcome).sort()).toEqual(["applied", "skipped"]);
  const applied = pair.find((x) => x.outcome === "applied");
  if (applied?.outcome !== "applied") throw new Error("Missing atomic original");
  expect(await issueAssetLink(business, company, sales, applied.targetId)).toBeDefined();
  expect(await atomic("atomic")).toEqual({ ...applied, outcome: "skipped" });
  expect(await atomic("atomic", { ...consent, purpose: "other" })).toEqual({ outcome: "conflict" });
  expect(
    await write({
      op: "create",
      resource: state,
      recordKey: "alternative",
      fields: { label: "Alternative", value: { ...value, use: "other" } },
      policy: { subjects: [target.targetId] },
    }),
  ).toMatchObject({ status: "saved" });
  expect(
    await write({
      op: "bindAsset",
      resource: state,
      recordKey: "alternative",
      expectedVersion: 1,
      fields: {
        subject: target.targetId,
        asset,
        proof: "document",
        proofVersion: 1,
        purpose: "other",
      },
    }),
  ).toEqual({ status: "denied" });
  expect(await snapshot()).toEqual(before);
  expect(await open(old)).toBeDefined();
  const [racing, revision] = await Promise.all([
    issue(),
    write({
      op: "update",
      resource: proof,
      recordKey: "document",
      fields: { label: "Revised" },
      expectedVersion: 1,
    }),
  ]);
  expect(revision).toMatchObject({ status: "saved" });
  expect(await files()).toEqual([]);
  expect(await download()).toBeUndefined();
  if (racing)
    expect(
      await openAssetDownload(business, company, sales, asset, racing.split("#")[1] as string),
    ).toBeUndefined();
  expect(await issue()).toBeUndefined();
  expect(await bind(target.targetId)).toEqual({ status: "denied" });
  for (const subject of subjects)
    expect(await bind(subject, 1, "archive", 2)).toMatchObject({ status: "saved" });
  const extra = await createContact(business, company, sales, {
    kind: "person",
    name: "Additional contact",
    siteId: first,
  });
  let proofVersion = 2;
  let stateVersion = 1;
  for (const resource of [proof, state]) {
    bearer = await newContext();
    for (const op of ["link", "unlink"] as const) {
      if (resource === state) {
        // A consent state names one person: a new person is refused, and the
        // state still does not cover the extra contact.
        if (op === "unlink") continue;
        expect(
          await write({
            op,
            resource,
            recordKey: "decision",
            fields: { subject: extra },
            expectedVersion: stateVersion,
          }),
        ).toEqual({ status: "denied" });
        await expect(
          importAsset(business, company, owner, secondSession, {
            ...input,
            sourceKey: "partial",
            subjects: [target.targetId, extra],
            purpose: "consent",
            consent: { ...consent, proofVersion, version: stateVersion },
          }),
        ).rejects.toThrow("file_malformed");
        continue;
      }
      const token = (await issue())?.split("#")[1];
      if (!token) throw new Error("Missing link");
      const expectedVersion = resource === proof ? proofVersion++ : stateVersion++;
      expect(
        await write({
          op,
          resource,
          recordKey: resource === proof ? "document" : "decision",
          fields: { subject: extra },
          expectedVersion,
        }),
      ).toMatchObject({ status: "saved", version: expectedVersion + 1 });
      expect(await open(token)).toBeUndefined();
      expect(await issue()).toBeUndefined();
      for (const subject of subjects)
        expect(await bind(subject, stateVersion, "archive", proofVersion)).toMatchObject({
          status: "saved",
        });
    }
  }
  const survivor = await createContact(business, company, sales, {
    kind: "person",
    name: "Current contact",
    siteId: first,
  });
  const prior = (await issue())?.split("#")[1];
  if (!prior) throw new Error("Missing link");
  await mergeContacts(business, company, owner, survivor, target.targetId);
  const currentEvidence = { ...consent, proofVersion, version: stateVersion };
  await expect(atomic("merged", currentEvidence)).rejects.toMatchObject({
    code: "42501",
    message: "subject denied",
  });
  expect(await open(prior)).toBeUndefined();
  expect(await issue()).toBeDefined();
  await unmergeContacts(business, company, owner, survivor, target.targetId);
  bearer = await newContext();
  const rotated = (await issue())?.split("#")[1];
  const live = (await issue())?.split("#")[1];
  if (!live || !rotated) throw new Error("Missing link");
  expect(await open(rotated)).toBeUndefined();
  expect(await open(old)).toBeUndefined();
  const stream = (await open(live))?.body.getReader();
  expect((await stream?.read())?.value?.byteLength).toBe(65536);
  const update = (withdrawn: boolean, expectedVersion: number) =>
    write({
      op: "update",
      resource: state,
      recordKey: "decision",
      fields: { value: { ...value, withdrawn } },
      expectedVersion,
    });
  // S109 uses the same two-site, two-subject consent binding as the download.
  const checkModel = async (id: string, visible: boolean) => {
    const listed = await listContactPrivateAssets(business, company, sales, target.targetId);
    expect(listed.some((row) => row.id === id)).toBe(visible);
    const opened = await openPrivateModelAsset(
      business,
      company,
      sales,
      target.targetId,
      id,
      "obj",
    );
    if (visible) expect(opened?.model.triangleCount).toBe(1);
    else expect(opened).toBeUndefined();
  };
  await checkModel(asset, true);
  await setPersonSites(business, company, owner, sales.id, [first]);
  await checkModel(asset, false);
  await setPersonSites(business, company, owner, sales.id, [first, second]);
  await checkModel(asset, true);

  // Pause before the tail transaction, after integrity and the first 64 KiB.
  let reads = 0;
  const interrupted = Object.create(business, {
    connect: {
      value: async () => {
        if (++reads === 3) await setPersonSites(business, company, owner, sales.id, [first]);
        return business.connect();
      },
    },
  });
  expect(
    await openPrivateModelAsset(interrupted, company, sales, target.targetId, asset, "obj"),
  ).toBeUndefined();
  expect(reads).toBe(3);
  await setPersonSites(business, company, owner, sales.id, [first, second]);
  await checkModel(asset, true);
  const counts = async () =>
    (
      await admin.query(
        `select
    (select count(*) from weft.private_assets where company_id=$1) assets,
    (select count(*) from weft.record_subjects where company_id=$1 and kind='asset') subjects,
    (select count(*) from weft.import_records where session_id=$2) receipts`,
        [company, secondSession.sessionId],
      )
    ).rows[0];
  for (const subject of subjects)
    expect(await bind(subject, stateVersion, "archive", proofVersion, enclosure)).toMatchObject({
      status: "saved",
    });
  const activeKey = (await issueAssetLink(business, company, sales, enclosure))?.split("#")[1];
  if (!activeKey) throw new Error("Missing renewed link");
  const renewed = () => openAssetDownload(business, company, sales, enclosure, activeKey);
  expect(await renewed()).toBeDefined();
  // Exercise the real credential, context, consent and effect transactions.
  // Only DNS and HTTPS are simulated.
  vi.stubEnv("WEFT_VAULT_KEY", randomBytes(32).toString("hex"));
  const ownerScope = { business, companyId: company, actor: owner };
  const sender = { ...ownerScope, actor: sales };
  const installed = (await listConnectors(ownerScope)).find((i) => i.plugin === pluginId);
  if (!installed) throw new Error("Missing connector");
  const installation = installed.installation;
  expect(
    await changeConnector(ownerScope, {
      installation,
      connector: "render",
      reference: null,
      origin: "https://service.example",
      token: "fixture",
    }),
  ).toBe(true);
  const reference = (await listConnectors(ownerScope)).find(
    (i) => i.plugin === pluginId,
  )?.reference;
  if (!reference) throw new Error("Missing reference");
  const delegate = (enabled: boolean) => changeDelegation(ownerScope, reference, "figure", enabled);
  let onSend: () => Promise<unknown> = async () => {};
  let payload = "v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n";
  let media = "model/obj";
  vi.mocked(resolve4).mockResolvedValue(["8.8.8.8"]);
  vi.mocked(request).mockImplementation(((_options: unknown, reply: (res: unknown) => void) => {
    const req = new EventEmitter();
    return Object.assign(req, {
      end: async () => {
        try {
          await onSend();
        } catch {
          req.emit("error");
          return;
        }
        reply(
          Object.assign(Readable.from([Buffer.from(payload)]), {
            headers: { "content-type": media },
            statusCode: 200,
            complete: true,
          }),
        );
      },
    });
  }) as unknown as typeof request);
  const call = (
    effect: string,
    action = "figure",
    pool = business,
    signal = AbortSignal.timeout(5000),
    people = subjects,
  ) =>
    dispatchResponse(
      { ...sender, business: pool },
      installation,
      createHash("sha256").update(bearer).digest(),
      target.targetId,
      {
        connector: "render",
        action,
        effect,
        subjects: people.map((subject) => ({
          subject,
          proof: "document",
          state: "decision",
          version: stateVersion,
          proofVersion,
        })),
      },
      signal,
    );
  const effect = randomUUID();
  expect(await call(effect)).toBeUndefined();
  expect(request).not.toHaveBeenCalled();
  expect(await delegate(true)).toBe(true);
  await expect(changeDelegation(sender, reference, "figure", true)).rejects.toMatchObject({
    code: "42501",
  });
  const deliveries = await Promise.all([call(effect), call(effect)]);
  expect(request).toHaveBeenCalledTimes(1);
  const responseReceipt = deliveries.find(Boolean);
  expect(responseReceipt).toEqual({ assetId: expect.any(String) });
  const savedId = (responseReceipt as { assetId: string }).assetId;
  expect(
    (await listContactPrivateAssets(business, company, sales, target.targetId)).some(
      (item) => item.id === savedId,
    ),
  ).toBe(true);
  expect(
    (
      await admin.query("select original from weft.private_assets where id=$1", [savedId])
    ).rows[0].original.equals(Buffer.from(payload)),
  ).toBe(true);
  expect(deliveries.filter(Boolean)).toHaveLength(1);
  expect(await connectorStatus(sender, installation, effect)).toBe("sent");
  expect(await connectorStatus(ownerScope, installation, effect)).toBeNull();
  expect(await call(effect)).toBeUndefined();
  expect(request).toHaveBeenCalledTimes(1);
  // Lose the caller after PostgreSQL acknowledges the save, before the receipt reaches it.
  const lostEffect = randomUUID();
  let authorizationContext = "";
  const controller = new AbortController();
  const pool = Object.create(business, {
    connect: {
      value: async () => {
        const client = await business.connect();
        let saving = false;
        return Object.create(client, {
          release: { value: client.release.bind(client) },
          query: {
            value: async (sql: string, args?: unknown[]) => {
              const result = await client.query(sql, args);
              if (sql.includes("connector_response") && args?.[4] === "save") {
                saving = true;
                authorizationContext = result.rows[0].authorization_context;
              }
              if (saving && result.command === "COMMIT") controller.abort();
              return result;
            },
          },
        });
      },
    },
  });
  const beforeCommit = await counts();
  expect(await call(lostEffect, "figure", pool, controller.signal)).toBeUndefined();
  expect(controller.signal.aborted).toBe(true);
  expect(await connectorStatus(sender, installation, lostEffect)).toBe("sent");
  const stable = await counts();
  expect(Number(stable.assets)).toBe(Number(beforeCommit.assets) + 1);
  expect(await call(lostEffect)).toBeUndefined();
  expect(request).toHaveBeenCalledTimes(2);
  expect(await counts()).toEqual(stable);
  const stored = await admin.query(
    "select authorization_hash from weft.connector_effects where company_id=$1 and effect=$2",
    [company, lostEffect],
  );
  expect(stored.rows[0].authorization_hash).toEqual(
    createHmac("sha256", vaultKeys().authorizationKey).update(authorizationContext).digest(),
  );
  const mesh = payload;
  payload = "<html>not geometry</html>";
  const malformed = randomUUID();
  expect(await call(malformed)).toBeUndefined();
  expect(await connectorStatus(sender, installation, malformed)).toBe("uncertain");
  expect(await counts()).toEqual(stable);
  payload = mesh;
  for (const [interrupt, restore] of [
    [() => delegate(false), () => delegate(true)],
    // The grant still exists at save, but its generation changed (host MAC check).
    [
      async () => {
        await delegate(false);
        await delegate(true);
      },
      async () => {},
    ],
    [
      () => setPersonSites(business, company, owner, sales.id, [first]),
      () => setPersonSites(business, company, owner, sales.id, [first, second]),
    ],
    [() => perform("disable", pluginId), () => perform("enable", pluginId)],
    [
      async () => {
        throw new Error("lost");
      },
      async () => {},
    ],
  ] as const) {
    const id = randomUUID();
    onSend = interrupt;
    const sends = vi.mocked(request).mock.calls.length;
    expect(await call(id)).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(sends + 1);
    await restore();
    bearer = await newContext();
    expect(await connectorStatus(sender, installation, id)).toBe("uncertain");
    expect(await call(id)).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(sends + 1);
    expect(await counts()).toEqual(stable);
  }
  // Only the stored MAC changes. The host still sees the same authorization context.
  const changedStamp = randomUUID();
  let changed = 0;
  onSend = async () => {
    changed =
      (
        await admin.query(
          "update weft.connector_effects set authorization_hash=$1 where company_id=$2 and effect=$3",
          [randomBytes(32), company, changedStamp],
        )
      ).rowCount ?? 0;
  };
  expect(await call(changedStamp)).toBeUndefined();
  expect(changed).toBe(1);
  expect(await connectorStatus(sender, installation, changedStamp)).toBe("uncertain");
  expect(await counts()).toEqual(stable);
  onSend = async () => {};
  expect(await changeDelegation(ownerScope, reference, "measure", true)).toBe(true);
  media = "Application/JSON; charset=utf-8";
  for (payload of ['{"x":1e999}', '{"x":1,"extra":2}', '{"x":1,"x":2}', " ".repeat(1025)]) {
    expect(await call(randomUUID(), "measure")).toBeUndefined();
  }
  payload = '{"x":1}';
  expect(await call(randomUUID())).toBeUndefined();
  expect(await call(randomUUID(), "measure")).toEqual({ x: 1 });
  expect(await counts()).toEqual(stable);
  expect(await changeDelegation(ownerScope, reference, "report", true)).toBe(true);
  media = "APPLICATION/pdf; version=1.7";
  payload = "%PDF-1.7\n%%EOF";
  const report = (await call(randomUUID(), "report")) as { assetId: string };
  const linkKey = (await issueAssetLink(business, company, sales, report.assetId))?.split("#")[1];
  if (!linkKey) throw new Error("Missing report link");
  const reportDownload = await openAssetDownload(business, company, sales, report.assetId, linkKey);
  expect(reportDownload).toMatchObject({
    mediaType: "application/pdf",
    displayName: report.assetId + ".pdf",
  });
  expect(await new Response(reportDownload?.body).text()).toBe(payload);
  media = "model/obj";
  payload = "v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n";
  // A connector file uses the same subject bindings as an imported original.
  const { underErasureLock } = await import("./rights-lock.ts");
  const personalEffect = randomUUID();
  const personal = (await underErasureLock(
    admin,
    company,
    target.targetId,
    () => call(personalEffect, "figure", business, undefined, [target.targetId]),
    async () => {
      expect(
        (
          await admin.query("select id from weft.plugins where id=$1 for update nowait", [
            installation,
          ])
        ).rowCount,
      ).toBe(1);
    },
  )) as { assetId: string };
  expect(personal).toMatchObject({ assetId: expect.any(String) });
  expect(
    (
      await admin.query(
        "select sender,octet_length(authorization_hash) as size from weft.connector_effects where effect=$1",
        [personalEffect],
      )
    ).rows,
  ).toEqual([{ sender: sales.id, size: 32 }]);
  const { personRights } = await import("../../src/rights.ts");
  await admin.query("update weft.contacts set assignee=$1 where id=$2", [
    owner.id,
    target.targetId,
  ]);
  try {
    const exported = await personRights(business, company, owner, target.targetId, "export");
    expect(exported).toMatchObject({
      review: true,
      data: {
        originals: expect.arrayContaining([
          expect.objectContaining({
            name: personal.assetId + ".obj",
            bytes: Buffer.from(payload).toString("base64"),
            receivedAt: expect.any(String),
          }),
        ]),
      },
    });
    expect(JSON.stringify(exported)).not.toContain(savedId);
    expect(JSON.stringify(exported)).not.toContain(personalEffect);
    expect(JSON.stringify(exported)).not.toContain(sales.id);
  } finally {
    await admin.query("update weft.contacts set assignee=$1 where id=$2", [
      sales.id,
      target.targetId,
    ]);
  }
  const single = await importAsset(business, company, owner, secondSession, {
    ...input,
    sourceKey: "individual",
    subjects: [target.targetId],
    purpose: "consent",
    consent: currentEvidence,
  });
  if (single.outcome !== "applied") throw new Error("Missing individual original");
  await expect(
    admin.query("update weft.private_assets set display_name='changed' where id=$1", [
      single.targetId,
    ]),
  ).rejects.toThrow("immutable original");
  const beforeRace = await counts();
  expect(beforeRace.receipts).toBe("2");
  const race = () =>
    Promise.allSettled([atomic("race", currentEvidence), update(true, stateVersion)] as const);
  let outcomes: Awaited<ReturnType<typeof race>> | undefined;
  onSend = async () => {
    outcomes = await race();
  };
  expect(await call(randomUUID())).toBeUndefined();
  if (!outcomes) throw new Error("Missing withdrawal");
  const [attempt, withdrawal] = outcomes;
  expect(
    (await listContactPrivateAssets(business, company, sales, target.targetId)).some(
      (item) => item.id === savedId,
    ),
  ).toBe(false);
  const pending = (await pendingEffects(ownerScope)).filter((row) => row.plugin === installation);
  expect(pending.length).toBeGreaterThan(0);
  await admin.query(
    "update weft.connector_effects set started_at=now()-interval '1 minute' where plugin=$1",
    [installation],
  );
  for (const row of pending) expect(await verifyEffect(ownerScope, row.effect)).toBe(true);
  expect(
    (await facts(installation))
      .filter((f) => f.action_id === "core.plugin.connector_changed")
      .map((f) => f.body),
  ).toContainEqual({ previous: ["revoke", "render", "figure"] });
  vi.unstubAllEnvs();
  expect(withdrawal).toMatchObject({ status: "fulfilled", value: { status: "saved" } });
  expect(await renewed()).toBeUndefined();
  expect(await files()).toEqual([]);
  expect(
    (await admin.query("select from weft.private_assets where id=$1", [single.targetId])).rowCount,
  ).toBe(0);
  expect(
    (
      await admin.query("select operation from weft.person_rights where subject_id=$1", [
        currentEvidence.state,
      ])
    ).rows,
  ).toEqual([{ operation: 4 }]);
  expect(
    (await admin.query("select from weft.private_assets where id=$1", [personal.assetId])).rowCount,
  ).toBe(0);
  expect(
    (
      await admin.query("select from weft.record_subjects where kind='asset' and record_id=$1", [
        personal.assetId,
      ])
    ).rowCount,
  ).toBe(0);
  expect(
    (
      await admin.query(
        "select from weft.private_assets where id=$1 and revoked_at is not null and link_hash is null",
        [savedId],
      )
    ).rowCount,
  ).toBe(1);
  expect(await connectorStatus(sender, installation, personalEffect)).toBe("sent");
  const committed = await counts();
  if (attempt.status === "fulfilled") {
    if (attempt.value.outcome !== "applied") throw new Error("Missing racing import");
    expect(await issueAssetLink(business, company, sales, attempt.value.targetId)).toBeUndefined();
    expect(committed.receipts).toBe("3");
    expect(Number(committed.assets)).toBe(Number(beforeRace.assets) - 1);
    expect(Number(committed.subjects)).toBe(Number(beforeRace.subjects) + subjects.length - 2);
  } else {
    expect(attempt.reason).toMatchObject({ problem: "malformed" });
    expect(committed).toEqual({
      ...beforeRace,
      assets: String(Number(beforeRace.assets) - 2),
      subjects: String(Number(beforeRace.subjects) - 2),
    });
  }
  await expect(
    atomic("revoked", { ...consent, proofVersion, version: stateVersion + 1 }),
  ).rejects.toThrow("file_malformed");
  expect(await counts()).toEqual(committed);
  await closeImportSession(business, company, owner, secondSession, "completed");
  await setAssetImportLimit(business, company, owner, 67_108_864);
  expect(await rewriteProof(proofVersion)).toEqual({ status: "denied" });
  await expect(stream?.read()).rejects.toThrow();
  expect(await open(live)).toBeUndefined();
  expect(await issue()).toBeUndefined();
  expect(await bind(target.targetId, stateVersion + 1, "archive", proofVersion)).toEqual({
    status: "denied",
  });
  expect(await update(false, stateVersion + 1)).toEqual({ status: "denied" });
  await checkModel(asset, false);
  // The withdrawal queued the erasure of these people; new evidence waits for it.
  expect(await sweepPurposeErasures(jobs, company)).toBeGreaterThan(0);
  bearer = await newContext();
  for (const [resource, recordKey] of [
    [proof, "new-proof"],
    [state, "new-state"],
  ] as const) {
    expect(
      await write({
        op: "create",
        resource,
        recordKey,
        fields: {
          label: "Fresh consent",
          value: resource === proof ? "replacement" : { ...value, ref: "new-proof" },
        },
        policy: { subjects: resource === proof ? subjects : [target.targetId] },
      }),
    ).toMatchObject({ status: "saved" });
  }
  // Fresh evidence cannot implicitly replace the revoked binding.
  await checkModel(asset, false);
  const id = result.targetId;
  const link = await issueAssetLink(business, company, sales, id);
  const token = link?.split("#")[1];
  if (!token) throw new Error("Missing download");
  const read = () => openAssetDownload(business, company, sales, id, token);
  expect(Buffer.from(await new Response((await read())?.body).arrayBuffer()).equals(bytes)).toBe(
    true,
  );
  expect(await openAssetDownload(business, company, owner, id, token)).toBeUndefined();
  await setPersonSites(business, company, owner, sales.id, [first]);
  expect(await read()).toBeUndefined();
  await setPersonSites(business, company, owner, sales.id, [first, second]);
  expect(await read()).toBeDefined();
  await checkModel(id, true);
  await admin.query("update weft.contacts set assignee=$1 where id=$2", [owner.id, subjects[0]]);
  await checkModel(id, false);
  expect(await read()).toBeUndefined();
  await admin.query("update weft.contacts set assignee=$1 where id=$2", [sales.id, subjects[0]]);
  await admin.query("update weft.contacts set assignee=$1 where id=any($2::uuid[])", [
    owner.id,
    subjects,
  ]);
  const { openRights } = await import("../../src/rights.ts");
  expect(await openRights(business, company, owner)).toContainEqual({
    subject_id: target.targetId,
    modules: ["asset"],
    erasure: false,
    calendar_copies: 0,
    contacts: 1,
  });
  const issued = (await issueAssetLink(business, company, owner, id))?.split("#")[1];
  if (!issued) throw new Error("Missing owner download");
  const check = () =>
    asViewer(
      business,
      company,
      owner,
      async (client) =>
        (
          await client.query(
            `select weft.asset_authorized($1,$2) as authorized,
         exists(select from weft.asset_download($1,$2)) as original,
         exists(select from weft.asset_chunk($1,$2,null)) as headers,
         exists(select from weft.asset_chunk($1,$2,65536)) as tail`,
            [id, createHash("sha256").update(issued).digest()],
          )
        ).rows[0],
    );
  const allowed = { authorized: true, original: true, headers: true, tail: true };
  const hidden = { authorized: false, original: false, headers: false, tail: false };
  expect(await check()).toEqual(allowed);
  await setPersonSites(business, company, owner, owner.id, [first]);
  expect(await check()).toEqual(hidden);
  expect(await issueAssetLink(business, company, owner, id)).toBeUndefined();
  await setPersonSites(business, company, owner, owner.id, [first, second]);
  expect(await check()).toEqual(allowed);
  await admin.query("update weft.private_assets set expires_at=now() where id=$1", [id]);
  expect(await check()).toEqual(hidden);
  expect(await revokeAsset(business, company, owner, id)).toBe(true);
  expect(
    (
      await admin.query(
        "select distinct action_id from weft.audit_facts where target_id=$1 and action_id like 'core.asset.%' order by action_id",
        [subjects[0]],
      )
    ).rows.map((row) => row.action_id),
  ).toEqual(["core.asset.downloaded", "core.asset.linked", "core.asset.revoked"]);
  expect(await read()).toBeUndefined();
  expect(await issueAssetLink(business, company, sales, id)).toBeUndefined();
});

it("isolates connector credentials and invalidates references on rotation and revocation", async () => {
  const plugin = "com.example.connector";
  const declaration = {
    id: "orders",
    inbound: ["receive"],
    secretRef: "provider_token",
    baseUrl: "configured-at-install",
    paths: ["/orders"],
    methods: ["POST"],
    maxBodyKb: 1,
  };
  const card = JSON.stringify({ ...saluti, id: plugin, connectors: [declaration] });
  const scope = { business, companyId: company, actor: owner };
  const root = randomBytes(32).toString("hex");
  vi.stubEnv("WEFT_VAULT_KEY", root);
  try {
    expect(await installPlugin(business, company, owner, card)).toEqual({ answer: "installed" });
    const current = async () =>
      (await listConnectors(scope)).find((item) => item.plugin === plugin);
    const installation = (await current())?.installation;
    if (!installation) throw new Error("Missing installation");
    const input = {
      installation,
      connector: "orders",
      reference: null,
      origin: "https://service.example",
      token: "synthetic",
    };
    expect(await changeConnector(scope, input)).toBe(true);
    expect(await changeConnector(scope, input)).toBe(false);
    const first = (await current())?.reference;
    if (!first) throw new Error("Missing reference");
    expect(JSON.stringify(await current()).includes(input.token)).toBe(false);
    expect(
      await useConnector(scope, first, async (_spec, _origin, token) => token === input.token),
    ).toBe(true);
    expect(
      await useConnector(
        { ...scope, companyId: other, actor: otherOwner },
        first,
        async () => true,
      ),
    ).toBeNull();
    await expect(listConnectors({ ...scope, actor: sales })).rejects.toMatchObject({
      code: "42501",
    });
    await expect(business.query("select * from weft.connector_keys")).rejects.toMatchObject({
      code: "42501",
    });
    expect(
      await changeConnector(scope, { ...input, reference: first, origin: "https://other.example" }),
    ).toBe(false);
    expect(await changeConnector(scope, { ...input, reference: first, token: "replacement" })).toBe(
      true,
    );
    expect(await useConnector(scope, first, async () => true)).toBeNull();
    const next = (await current())?.reference;
    if (!next) throw new Error("Missing replacement");
    expect(
      await useConnector(scope, next, async (_spec, _origin, token) => token === "replacement"),
    ).toBe(true);
    expect(await changeConnector(scope, { ...input, reference: next, token: null })).toBe(true);
    expect(await useConnector(scope, next, async () => true)).toBeNull();
    const audit = (await facts(installation)).filter(
      (f) => f.action_id === "core.plugin.connector_changed",
    );
    expect(audit).toEqual(
      ["connect", "rotate", "disconnect"].map((operation) => ({
        action_id: "core.plugin.connector_changed",
        actor_kind: "user",
        actor_name: owner.id,
        via: "web",
        outcome: "succeeded",
        body: { previous: [operation, "orders"] },
      })),
    );

    expect(await changeConnector(scope, input)).toBe(true);
    const active = (await current())?.reference;
    if (!active) throw new Error("Missing active reference");
    const deliver = () => useConnector(scope, active, async () => true);
    const setup = {
      installation,
      connector: input.connector,
      reference: null,
      action: "receive",
      disconnect: false,
    };
    expect(await changeInbound(scope, { ...setup, action: "other" })).toBe(false);
    const issued = await changeInbound(scope, setup);
    if (typeof issued !== "object") throw new Error("Missing generated secret");
    let secret = Buffer.from(issued.secret, "hex");
    expect(secret.length).toBe(32);
    expect(JSON.stringify(await listInbound(scope)).includes(issued.secret)).toBe(false);
    const reference = (await listInbound(scope)).find(
      (k) => k.installation === installation,
    )?.reference;
    if (!reference) throw new Error("Missing inbound reference");
    const receive = (companyId = company, event = "evt", live = reference) => {
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = createHmac("sha256", secret)
        .update([live, "receive", timestamp, event, "{}"].join("\n"))
        .digest("hex");
      return receiveInbound(
        { business, companyId },
        new Request("https://example.test/api/connectors", {
          method: "POST",
          body: "{}",
          headers: {
            "x-weft-action": "receive",
            "x-weft-reference": live,
            "x-weft-event": event,
            "x-weft-timestamp": timestamp,
            "x-weft-signature": signature,
          },
        }),
      );
    };
    const forged = await asViewer(
      business,
      company,
      owner,
      async (client) =>
        (
          await client.query("select weft.inbound_accept($1,$2,$3,$4,$5) as accepted", [
            reference,
            "receive",
            "forged",
            Buffer.from("{}"),
            randomBytes(32),
          ])
        ).rows[0].accepted,
    );
    expect(forged).toBe(false);
    expect(await receive(other)).toBe(false);
    expect(await Promise.all([receive(), receive()])).toEqual([true, true]);
    expect(
      (await admin.query("select 1 from weft.connector_inbox where plugin=$1", [installation]))
        .rowCount,
    ).toBe(1);
    for (let i = 2; i < 60; i++) expect(await receive(company, String(i))).toBe(true);
    expect(await receive(company, "limited")).toBe(false);
    expect(await changeInbound(scope, { ...setup, reference, disconnect: true })).toBe(true);
    expect(await receive(company, "revoked")).toBe(false);
    const replacement = await changeInbound(scope, setup);
    if (typeof replacement !== "object") throw new Error("Missing replacement secret");
    expect(replacement.secret === issued.secret).toBe(false);
    const renewed = (await listInbound(scope)).find(
      (k) => k.installation === installation,
    )?.reference;
    if (!renewed) throw new Error("Missing replacement reference");
    expect(await receive(company, "evt", renewed)).toBe(false);
    secret = Buffer.from(replacement.secret, "hex");
    expect(await receive(company, "evt", renewed)).toBe(true);
    expect(
      (
        await admin.query("select 1 from weft.connector_inbox where plugin=$1 and event_id='evt'", [
          installation,
        ])
      ).rowCount,
    ).toBe(1);
    expect(await receive(company, "new", renewed)).toBe(true);
    expect(await changeInbound(scope, { ...setup, reference: renewed, disconnect: true })).toBe(
      true,
    );
    const effect = randomUUID();
    const transport = vi.fn(async (): Promise<boolean> => {
      throw new Error("stopped after sending");
    });
    await expect(sendOnce(scope, active, effect, transport)).rejects.toThrow(
      "stopped after sending",
    );
    expect(await sendOnce(scope, active, effect, transport)).toBe(false);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(await pendingEffects(scope)).toMatchObject([{ effect }]);
    await expect(verifyEffect({ ...scope, actor: sales }, effect)).rejects.toMatchObject({
      code: "42501",
    });
    await admin.query(
      "update weft.connector_effects set started_at=now()-interval '1 minute' where effect=$1",
      [effect],
    );
    expect(await verifyEffect(scope, effect)).toBe(true);
    expect(await pendingEffects(scope)).toEqual([]);
    expect(await sendOnce(scope, active, effect, transport)).toBe(false);

    vi.stubEnv("WEFT_VAULT_KEY", randomBytes(32).toString("hex"));
    expect(await deliver()).toBeNull();
    vi.stubEnv("WEFT_VAULT_KEY", root);
    const flipByte = () =>
      admin.query(
        "update weft.connector_keys set sealed=set_byte(sealed,0,get_byte(sealed,0) # 1) where plugin=$1",
        [installation],
      );
    await flipByte();
    expect(await deliver()).toBeNull();
    await flipByte();
    expect(
      await useConnector(scope, active, async () => {
        const result = await admin.query(
          "select pg_try_advisory_xact_lock(hashtextextended('weft.team:' || $1::text,0)) as available",
          [company],
        );
        return result.rows[0].available;
      }),
    ).toBe(true);
    await perform("disable", plugin);
    expect((await current())?.enabled).toBe(false);
    expect(await deliver()).toBeNull();
    await perform("enable", plugin);
    expect(await deliver()).toBe(true);
    const stored = async () =>
      (await admin.query("select 1 from weft.connector_keys where plugin=$1", [installation]))
        .rowCount;
    expect(await stored()).toBe(1);
    await perform("uninstall", plugin);
    expect(await stored()).toBe(0);
    expect(await current()).toBeUndefined();
    expect(await installPlugin(business, company, owner, card)).toEqual({ answer: "restored" });
    expect((await current())?.reference).toBeNull();
    expect(await changeConnector(scope, input)).toBe(true);
    await admin.query(
      "update weft.plugins set manifest=manifest || jsonb_build_object('version','2.0.0') where id=$1",
      [installation],
    );
    expect(await stored()).toBe(0);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("shares one company record across contacts and protects concurrent writes and history", async () => {
  const pluginId = "com.example.shared";
  const resource = "shared.shelf";
  const card = JSON.stringify({
    ...saluti,
    id: pluginId,
    actions: [],
    ui: [],
    jobs: [],
    data: {
      adds: {
        numberSeries: ["ticket"],
        companyRecordTypes: [
          resource,
          "shared.blind",
          "shared.joint",
          "shared.fixed",
          "shared.links",
        ],
      },
      companySchemas: {
        "shared.joint": { visibility: "all" },
        "shared.fixed": { immutable: true },
      },
      search: [],
      export: false,
      grants: [
        { resource, op: "link", fields: ["subject"] },
        { resource: "shared.joint", op: "link", fields: ["subject"] },
        { resource: "shared.links", op: "link", fields: ["subject"] },
        { resource: "shared.blind", op: "create", fields: ["record_key", "label", "value"] },
        ...saluti.data.grants
          .filter((g) => g.resource === "saluti.greeting")
          .flatMap((g) => [
            { ...g, resource },
            { ...g, resource: "shared.joint" },
            { ...g, resource: "shared.fixed" },
          ]),
      ],
    },
  });
  expect(await installPlugin(business, company, owner, card)).toEqual({ answer: "installed" });
  await perform("enable", pluginId);
  const north = await createSite(business, company, owner, "Shared north");
  const south = await createSite(business, company, owner, "Shared south");
  await setPersonSites(business, company, owner, owner.id, [north, south]);
  await setPersonSites(business, company, owner, sales.id, [north, south]);
  const a = await createContact(business, company, sales, {
    kind: "person",
    name: "One",
    siteId: north,
  });
  const b = await createContact(business, company, sales, {
    kind: "person",
    name: "Two",
    siteId: south,
  });
  const c = await createContact(business, company, owner, {
    kind: "person",
    name: "Three",
    siteId: north,
  });
  const policy = { subjects: [a, b] };
  const recordKey = "state";
  const fields = { label: "Private marker", value: "Private sample" };
  async function context(viewer: WebActor, targetId: string, pool = business) {
    const target: PluginContextTarget = {
      companyId: company,
      actor: viewer,
      pluginId,
      publisher: saluti.publisher,
      operation: "core.plugin.records@1",
      targetId,
    };
    const token = await issuePluginContext(pool, target);
    if (!token) throw new Error("Missing context");
    return {
      number: (assign: boolean, idempotencyKey: string) =>
        pluginNumber(pool, target, token, assign, {
          series: "ticket",
          idempotencyKey,
          ...(assign ? { resource, recordId: "open" } : {}),
        }),
      joint: () => readPluginRecord(pool, target, token, "shared.joint", "links", ["version"]),
      change: (
        op: "link" | "unlink",
        subject: string,
        expectedVersion: number,
        type = resource,
        key = "links",
      ) =>
        writePluginRecord(pool, target, token, {
          op,
          resource: type,
          recordKey: key,
          fields: { subject },
          expectedVersion,
        }),
      malformed: (fields: string) =>
        asViewer(pool, company, viewer, async (client) => {
          const result = await client.query(
            "select weft.plugin_record_read($1,$2,$3,$4,$5,$6) as result",
            [
              createHash("sha256").update(token).digest(),
              pluginId,
              targetId,
              resource,
              recordKey,
              fields,
            ],
          );
          return result.rows[0].result;
        }),
      create: (
        key = recordKey,
        subjects = [targetId, ...policy.subjects.filter((s) => s !== targetId)],
        operational = false,
        type = resource,
      ) =>
        writePluginRecord(pool, target, token, {
          op: "create",
          resource: type,
          recordKey: key,
          fields,
          policy: operational ? { subjects, origin: "plugin", label: "operational" } : { subjects },
        }),
      read: (key = recordKey) =>
        readPluginRecord(pool, target, token, resource, key, ["value", "version"], {
          statementTimeoutMs: 1500,
        }),
      update: (key = recordKey, type = resource) =>
        writePluginRecord(pool, target, token, {
          op: "update",
          resource: type,
          recordKey: key,
          expectedVersion: 1,
          fields: { value: "Edited marker" },
        }),
    };
  }
  const first = await context(sales, a);
  const second = await context(sales, b, db.pool(BUSINESS_ROLE, 1));
  const denied = await context(owner, c);
  const created = await Promise.all([first.create(), second.create()]);
  expect(created.map((r) => r.status).sort()).toEqual(["record_exists", "saved"]);
  expect(await first.create("unused", [a], true, "shared.blind")).toEqual({ status: "denied" });
  for (const fields of ["{value,value}", "{{value}}", "[0:0]={value}", "{NULL}"])
    expect(await first.malformed(fields)).toEqual({ status: "invalid" });
  const edits = await Promise.all([first.update(), second.update()]);
  expect(edits.map((r) => r.status).sort()).toEqual(["saved", "version_conflict"]);
  const shared = { status: "ok", record: { value: "Edited marker", version: 2 } };
  await admin.query("begin");
  try {
    await admin.query("select weft.lock_team($1)", [company]);
    await admin.query("select id from weft.plugin_company_records where company_id=$1 for update", [
      company,
    ]);
    expect(await first.read()).toEqual(shared);
  } finally {
    await admin.query("rollback");
  }
  expect(await second.read()).toEqual(shared);
  for (const result of [
    await denied.read(),
    await denied.read("absent"),
    await denied.update(),
    await denied.create(),
  ])
    expect(result).toEqual({ status: "denied" });
  const audit = await admin.query(
    "select body from weft.audit_content where fact_id=any($1::uuid[])",
    [[...created, ...edits].flatMap((r) => (r.status === "saved" ? [r.factId] : []))],
  );
  expect(audit.rows).toHaveLength(2);
  expect(JSON.stringify(audit.rows)).not.toMatch(/Private marker|Private sample|Edited marker/);
  const roles = await readRoles(business, company, owner);
  async function reader(name: string, role: string, site: string) {
    const bundle = roles.find((r) => r.readyKey === role);
    if (!bundle) throw new Error("Missing role");
    const person = await createPerson(
      business,
      company,
      owner,
      { name, email: `shared-${name}@example.test` },
      hash,
    );
    await setPersonRoles(business, company, owner, person, [bundle.id]);
    await setPersonSites(business, company, owner, person, [site]);
    return actor(person);
  }
  const west = await createSite(business, company, owner, "Shared west");
  const remote = await createContact(business, company, owner, {
    kind: "person",
    name: "Remote",
    siteId: west,
  });
  const northReader = await reader("north", "read_only", north);
  const southReader = await reader("south", "site_manager", south);
  const outside = await reader("west", "site_manager", west);
  const masked = await reader("masked", "warehouse", north);
  expect(await first.create("open", [a, b], true)).toMatchObject({ status: "saved" });
  const northView = await context(northReader, a);
  const southView = await context(southReader, b);
  const westView = await context(outside, remote);
  const original = { status: "ok", record: { value: fields.value, version: 1 } };
  const ticket = randomUUID();
  expect(await northView.number(true, ticket)).toEqual({ status: "denied" });
  expect(await southView.number(true, ticket)).toEqual({ status: "denied" });
  expect(await first.number(true, ticket)).toEqual({ status: "ok", number: 1 });
  expect(await northView.number(false, ticket)).toEqual({ status: "denied" });
  expect(await westView.number(false, ticket)).toEqual({ status: "denied" });
  expect(await northView.read("open")).toEqual({ status: "denied" });
  expect(await northView.update("open")).toEqual({ status: "denied" });
  expect(await southView.read("open")).toEqual({ status: "denied" });
  expect(await southView.update("open")).toEqual({ status: "denied" });
  expect(await second.update("open")).toMatchObject({ status: "saved" });
  expect(await second.read("open")).toEqual(shared);
  expect(await westView.read("open")).toEqual({ status: "denied" });
  expect(await westView.update("open")).toEqual({ status: "denied" });
  expect(await westView.create("open", [remote], true)).toEqual({ status: "denied" });
  expect(await (await context(masked, a)).read("open")).toEqual({ status: "denied" });

  const changes = await context(sales, a);
  expect(await changes.create("links", [a, b], true, "shared.joint")).toMatchObject({
    status: "saved",
  });
  expect(await northView.joint()).toEqual({ status: "denied" });
  expect(await changes.joint()).toMatchObject({ status: "ok" });
  // A context of a third contact reaches neither record, also when the person may read them all.
  const third = await context(owner, c);
  expect(await third.read("open")).toEqual({ status: "denied" });
  expect(await third.joint()).toEqual({ status: "denied" });
  expect(await third.number(false, ticket)).toEqual({ status: "denied" });
  expect(await third.update("open")).toEqual({ status: "denied" });
  // Reuse a context on a retained site. Both visibility modes require every site.
  const ownerView = await context(owner, a);
  expect(await ownerView.read("open")).toEqual(shared);
  expect(await ownerView.joint()).toMatchObject({ status: "ok" });
  expect(await ownerView.number(false, ticket)).toEqual({ status: "ok", number: 1 });
  await setPersonSites(business, company, owner, owner.id, [north]);
  expect(await ownerView.read("open")).toEqual({ status: "denied" });
  expect(await ownerView.joint()).toEqual({ status: "denied" });
  expect(await ownerView.number(false, ticket)).toEqual({ status: "denied" });
  expect(await ownerView.change("unlink", a, 2, resource, "open")).toEqual({ status: "denied" });
  expect(await ownerView.create("cross", [a, b], true)).toEqual({ status: "denied" });
  await setPersonSites(business, company, owner, owner.id, [north, south]);
  expect(await ownerView.read("open")).toEqual(shared);
  const neighbor = await createContact(business, company, sales, {
    kind: "person",
    name: "Nearby",
    siteId: south,
  });
  expect(await southView.update("links", "shared.joint")).toEqual({ status: "denied" });
  expect(await southView.change("unlink", b, 1, "shared.joint")).toEqual({ status: "denied" });
  expect(await southView.change("link", neighbor, 1, "shared.joint")).toEqual({ status: "denied" });
  expect(await southView.change("unlink", b, 2, "shared.joint")).toEqual({ status: "denied" });
  // Seed a record because this resource grants only link, without create or read.
  await admin.query(
    `
    with seeded as (
      insert into weft.plugin_company_records(company_id,plugin,resource,record_key,label,value)
      select company_id,id,'shared.links','links','Sample','{}' from weft.plugins
      where company_id=$1 and plugin_id=$2 returning id
    )
    insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
    select $1,'plugin',id,$3,'plugin','operational',false from seeded`,
    [company, pluginId, a],
  );
  const links = await context(sales, a);
  expect(await links.change("link", b, 2, "shared.links")).toEqual({ status: "denied" });
  expect(await links.change("link", b, 1, "shared.links")).toMatchObject({
    status: "saved",
    version: 2,
  });
  expect(await links.change("unlink", b, 1, "shared.links")).toEqual({ status: "denied" });
  expect(await links.change("unlink", b, 2, "shared.links")).toMatchObject({
    status: "saved",
    version: 3,
  });
  const fixed = await context(sales, a);
  expect(await fixed.create("links", [a, b], true, "shared.fixed")).toMatchObject({
    status: "saved",
  });
  // An update grant neither overrides immutable values nor permits changes to contacts.
  expect(await fixed.update("links", "shared.fixed")).toEqual({ status: "denied" });
  expect(await fixed.change("unlink", b, 1, "shared.fixed")).toEqual({ status: "denied" });
  expect(await fixed.change("link", neighbor, 1, "shared.fixed")).toEqual({ status: "denied" });
  expect(await changes.change("unlink", b, 1, "shared.joint")).toMatchObject({ status: "saved" });
  expect(await northView.joint()).toMatchObject({ status: "ok" });
  expect(await southView.joint()).toEqual({ status: "denied" });
  expect(await changes.create("links", [a], true)).toMatchObject({ status: "saved" });
  expect(await changes.change("unlink", a, 1)).toEqual({ status: "denied" });
  expect(await changes.change("link", remote, 1)).toEqual({ status: "denied" });
  expect(await northView.change("link", b, 1)).toEqual({ status: "denied" });
  // The context of a contact that the record does not name yet cannot add it. Both callers below are
  // on a contact of the record, so the order in which they arrive does not matter.
  expect(await second.change("link", b, 1)).toEqual({ status: "denied" });
  const rival = await context(sales, a, db.pool(BUSINESS_ROLE, 1));
  const concurrent = await Promise.all([changes.change("link", b, 1), rival.change("link", b, 1)]);
  expect(concurrent.map((r) => r.status).sort()).toEqual(["saved", "version_conflict"]);
  expect(await southView.read("links")).toEqual({ status: "denied" });
  expect(await changes.change("unlink", b, 2)).toMatchObject({ status: "saved", version: 3 });
  expect(await southView.read("links")).toEqual({ status: "denied" });
  expect(await changes.change("link", b, 3)).toMatchObject({ status: "saved", version: 4 });
  expect(await changes.change("unlink", a, 4)).toMatchObject({ status: "saved", version: 5 });
  expect(await northView.read("links")).toEqual({ status: "denied" });
  expect(await changes.change("unlink", b, 5)).toEqual({ status: "denied" });
  // Keep the link on the original contact even after the survivor edits the record.
  const absorbed = await createContact(business, company, sales, {
    kind: "person",
    name: "Original",
    siteId: north,
  });
  const survivor = await createContact(business, company, sales, {
    kind: "person",
    name: "Survivor",
    siteId: north,
  });
  expect(await (await context(sales, absorbed)).create("merged", [absorbed], true)).toMatchObject({
    status: "saved",
  });
  await mergeContacts(business, company, owner, survivor, absorbed);
  const merged = await context(sales, survivor);
  expect(await merged.read("merged")).toEqual(original);
  expect(await merged.update("merged")).toMatchObject({ status: "saved" });
  expect(await merged.create("merged", [survivor], true)).toEqual({ status: "record_exists" });
  await unmergeContacts(business, company, owner, survivor, absorbed);
  expect(await (await context(sales, absorbed)).read("merged")).toEqual(shared);

  const history = await openImportSession(business, company, owner, {
    source: "history",
    adapterKind: "subject_records",
    batchKey: "history",
  });
  const note = await importSubjectRecord(business, company, owner, history, {
    kind: "note",
    sourceTable: "archive",
    sourceKey: "entry",
    authorId: sales.id,
    contactId: absorbed,
    createdAt: "2019-10-10T10:00:00Z",
    policy: { subjects: [absorbed] },
    body: "Example history",
  });
  expect(note.outcome).toBe("applied");
  await closeImportSession(business, company, owner, history, "completed");
  const notes = async (actor: WebActor, id: string) =>
    (await readContact(business, company, actor, id))?.notes ?? [];
  const assign = async (actor: WebActor) =>
    admin.query("update weft.contacts set assignee=$1 where id=$2", [actor.id, survivor]);
  const historyView = await context(sales, a);
  expect(await historyView.create("prior", [a, absorbed])).toMatchObject({ status: "saved" });
  await assign(owner);
  await mergeContacts(business, company, owner, survivor, absorbed);
  expect(await historyView.change("unlink", absorbed, 1, resource, "prior")).toEqual({
    status: "denied",
  });
  expect(await notes(owner, survivor)).toHaveLength(1);
  expect(await notes(sales, survivor)).toHaveLength(0);
  await assign(sales);
  expect(await historyView.change("unlink", absorbed, 1, resource, "prior")).toMatchObject({
    status: "saved",
  });
  const archived = await admin.query(
    "select id from weft.plugin_company_records where company_id=$1 and record_key='prior'",
    [company],
  );
  const priorId = archived.rows[0].id;
  await reviewRecord(business, company, sales, "plugin", priorId, "Checked active contacts");
  expect(
    (
      await admin.query(
        "select restricted from weft.record_subjects where record_id=$1 and ended_at is not null",
        [priorId],
      )
    ).rows,
  ).toEqual([{ restricted: true }]);
  expect(await notes(owner, survivor)).toHaveLength(0);
  expect(await notes(sales, survivor)).toHaveLength(1);
  await assign(owner);
  await unmergeContacts(business, company, owner, survivor, absorbed);
  expect(await notes(owner, absorbed)).toHaveLength(0);
  expect(await notes(sales, absorbed)).toHaveLength(1);
  const session = await openImportSession(business, company, owner, {
    source: "sample",
    adapterKind: "subject_records",
    batchKey: "shared",
  });
  const row = {
    ...fields,
    sourceTable: "archive",
    sourceKey: "shared",
    contactId: a,
    authorId: sales.id,
    createdAt: "2019-10-10T10:00:00Z",
    kind: "plugin" as const,
    pluginId,
    resource,
    recordKey: "historic",
    policy,
  };
  const apply = (input: typeof row) =>
    importSubjectRecord(business, company, owner, session, input);
  const imported = await apply(row);
  if (imported.outcome !== "applied") throw new Error("Missing historical row");
  expect((await apply(row)).outcome).toBe("skipped");
  expect((await apply({ ...row, sourceKey: "other" })).outcome).toBe("conflict");
  await closeImportSession(business, company, owner, session, "completed");
  expect(await northView.read("historic")).toEqual({ status: "denied" });
  await expect(
    reviewRecord(business, company, owner, "plugin", imported.targetId, "Inspection"),
  ).rejects.toThrow();
  await reviewRecord(
    business,
    company,
    sales,
    "plugin",
    imported.targetId,
    "Verified operational text",
  );
  expect(await northView.read("historic")).toEqual({ status: "denied" });
  expect(await westView.read("historic")).toEqual({ status: "denied" });
  await setPersonSites(business, company, owner, sales.id, [north]);
  expect(await first.read("historic")).toEqual({ status: "denied" });
  expect(await second.read()).toEqual({ status: "denied" });
  expect(await changes.change("link", a, 5)).toEqual({ status: "denied" });
  await setPersonSites(business, company, owner, sales.id, [north, south]);
  await perform("uninstall", pluginId);
  expect(await first.read()).toEqual({ status: "denied" });
  expect(await installPlugin(business, company, owner, card)).toEqual({ answer: "restored" });
  await perform("enable", pluginId);
  expect(await (await context(sales, a)).read()).toEqual(shared);
  await perform("uninstall", pluginId);
  await expire(pluginId);
  await installPlugin(business, company, owner, card);
  await perform("enable", pluginId);
  expect(await (await context(sales, a)).read()).toEqual({ status: "denied" });
}, 30000);

it("imports independent order revisions once and rechecks both sites for every copy", async () => {
  const sites = await Promise.all(
    ["West sales", "East sales"].map((name) => createSite(business, company, owner, name)),
  );
  await setPersonSites(business, company, owner, owner.id, []);
  await setPersonSites(business, company, owner, sales.id, sites);
  const subjects = await Promise.all(
    sites.map((siteId) =>
      createContact(business, company, sales, { kind: "person", name: siteId, siteId }),
    ),
  );
  const session = await openImportSession(business, company, owner, {
    source: "sales_test",
    adapterKind: "sales",
    batchKey: "batch",
  });
  const input = {
    ...sampleSalesRevision(sales.id, subjects),
    sourceTable: "orders",
    sourceKey: "first",
  };
  const apply = (row: Parameters<typeof importSalesRevision>[4]) =>
    importSalesRevision(business, company, owner, session, row);
  // The SQL gate must reject malformed input even without the TypeScript adapter.
  const raw = (row: unknown) =>
    asViewer(business, company, owner, (client) =>
      client.query("select weft.import_sales_revision($1,$2,$3,$4,$5,$6)", [
        session.sessionId,
        hashImportToken(session.token),
        session.batchKey,
        "orders",
        "invalid",
        JSON.stringify(row),
      ]),
    );
  const line = input.document.lines[0];
  const money = input.document.money;
  if (!line?.money || !money) throw new Error("Missing priced sample");
  for (const patch of [
    { rateBps: "abc" },
    { discountBps: undefined },
    { vatIncluded: 1 },
    { discountBps: 10001 },
  ]) {
    await expect(
      raw({
        ...input,
        document: { ...input.document, lines: [{ ...line, money: { ...line.money, ...patch } }] },
      }),
    ).rejects.toThrow("invalid historical line");
  }
  for (const patch of [
    { discountBps: -1 },
    { regime: 3 },
    { rule: "other" },
    { rates: [{ rateBps: 0.1 }] },
    { rates: [{ rateBps: 1, netMinor: "bad" }] },
    { payableMinor: "-99999" },
    { vatMinor: "100" },
  ]) {
    await expect(
      raw({ ...input, document: { ...input.document, money: { ...money, ...patch } } }),
    ).rejects.toThrow(/historical/);
  }
  await expect(
    apply({ ...input, document: { ...input.document, money: { ...money, discountBps: 10001 } } }),
  ).rejects.toThrow("document discount");
  const result = await apply(input);
  if (result.outcome !== "applied") throw new Error("Missing order");
  expect(await apply(input)).toEqual({ ...result, outcome: "skipped" });
  expect(await apply({ ...input, sequence: 32 })).toEqual({ outcome: "conflict" });
  const next = {
    ...input,
    previousId: result.targetId,
    sourceKey: "next",
    document: { ...input.document, revision: 2, title: "Second" },
  };
  await expect(apply({ ...next, quoteId: result.targetId })).rejects.toThrow();
  const second = await apply(next);
  if (second.outcome !== "applied") throw new Error("Missing revision");
  const quote = await apply({
    ...input,
    kind: "quote",
    sourceKey: "quote",
    document: { ...input.document, number: "Q31" },
  });
  if (quote.outcome !== "applied") throw new Error("Missing quote");
  const linked = {
    ...input,
    sourceKey: "linked",
    quoteId: quote.targetId,
    sequence: 40,
    document: {
      ...input.document,
      number: "O40",
      lines: [{ ...line, money: { ...line.money, grossMinor: "1101" } }],
    },
  };
  await expect(apply(linked)).rejects.toThrow("undocumented link");
  const order = await apply({ ...linked, evidence: "Acceptance 1" });
  expect(order).toMatchObject({ outcome: "applied", lineGrossGapMinor: "-1" });
  expect(await apply({ ...linked, evidence: "Acceptance 1" })).toMatchObject({
    outcome: "skipped",
    lineGrossGapMinor: "-1",
  });
  const hidden = await apply({
    ...input,
    purpose: "consent",
    sourceKey: "hidden",
    sequence: 41,
    document: { ...input.document, number: "O41" },
  });
  if (hidden.outcome !== "applied") throw new Error("Missing restricted order");
  expect(await readSalesRevision(business, company, sales, hidden.targetId)).toBeNull();
  await closeImportSession(business, company, owner, session, "completed");
  await expect(apply(input)).rejects.toThrow();
  const payments = await openImportSession(business, company, owner, {
    source: "sales_test",
    adapterKind: "payments",
    batchKey: "bank",
  });
  const meta = { sourceTable: "ledger", authorId: sales.id, createdAt: input.createdAt };
  for (const archived of ["yes", null, 1]) {
    await expect(
      importPayment(business, company, owner, payments, {
        ...meta,
        sourceKey: "invalid-archive",
        kind: "account",
        details: "Sample",
        archived: archived as unknown as boolean,
      }),
    ).rejects.toThrow("invalid account");
  }
  const bank = await importPayment(business, company, owner, payments, {
    ...meta,
    sourceKey: "bank",
    kind: "account",
    details: "Test bank",
    archived: true,
  });
  if (bank.outcome !== "applied") throw new Error("Missing bank");
  const deposit = {
    ...meta,
    sourceKey: "deposit",
    kind: "receipt",
    amount: "500",
    revision: result.targetId,
    account: bank.targetId,
  } as const;
  const applyPayment = (row: Parameters<typeof importPayment>[4]) =>
    importPayment(business, company, owner, payments, row);
  expect((await applyPayment(deposit)).outcome).toBe("applied");
  expect((await applyPayment(deposit)).outcome).toBe("skipped");
  expect((await applyPayment({ ...deposit, amount: "1" })).outcome).toBe("conflict");
  await applyPayment({ ...deposit, sourceKey: "void", kind: "void" });
  await applyPayment({ ...deposit, sourceKey: "reverse", kind: "reversal", amount: "50" });
  expect(await readPayments(business, company, sales, result.targetId)).toMatchObject({
    latest: second.targetId,
    editable: false,
    net: "450",
    accounts: [{ active: false }],
  });
  await closeImportSession(business, company, owner, payments, "completed");
  await expect(applyPayment(deposit)).rejects.toThrow();
  const read = () => readSalesRevision(business, company, sales, result.targetId);
  expect((await read())?.document).toEqual(input.document);
  expect((await readSalesRevision(business, company, sales, second.targetId))?.document).toEqual(
    next.document,
  );
  expect(await listSalesRevisions(business, company, sales)).toHaveLength(4);
  const number = input.document.number;
  expect(
    await listSalesRevisions(business, company, sales, null, {
      number,
      after: { number, revision: 2 },
    }),
  ).toEqual([expect.objectContaining({ id: result.targetId, revision: 1 })]);
  for (const command of [
    "update weft.sales_revisions set revision=revision",
    "delete from weft.sales_revisions",
    // Reach the immutable trigger past the foreign key from private assets.
    "truncate weft.sales_revisions cascade",
  ]) {
    await expect(admin.query(command)).rejects.toThrow("immutable");
  }
  const absorbed = subjects[0];
  const siteId = sites[0];
  if (!absorbed || !siteId) throw new Error("Missing subject");
  const queue = () => readAfterSales(business, company, sales);
  const change = (input: Record<string, unknown>) =>
    changeAfterSales(business, company, sales, input);
  await installOfficialPlugin(business, company, owner, AFTER_SALES);
  const historical = await openImportSession(business, company, owner, {
    source: "work_test",
    adapterKind: "after_sales",
    batchKey: "batch",
  });
  const snapshot = {
    site: siteId,
    contact: absorbed,
    kind: "delivery" as const,
    order: result.targetId,
    detail: "Example Street 1",
    history: [{ author: sales.id, at: "2020-02-01T10:00:00Z", state: "open" as const }],
    sourceTable: "cases",
    sourceKey: "1",
  };
  const load = (row: Parameters<typeof importAfterSales>[4]) =>
    importAfterSales(business, company, owner, historical, row);
  expect(await load(snapshot)).toMatchObject({ outcome: "applied" });
  expect(await load(snapshot)).toMatchObject({ outcome: "skipped" });
  expect(await load({ ...snapshot, detail: "Different" })).toEqual({ outcome: "conflict" });
  const { order: _, ...ticket } = snapshot;
  expect(await load({ ...ticket, sourceKey: "2", kind: "ticket" })).toMatchObject({
    outcome: "applied",
  });
  await closeImportSession(business, company, owner, historical, "completed");
  await expect(load(snapshot)).rejects.toThrow();
  const delivery = (await queue()).cases.find((row) => row.kind === "delivery");
  if (!delivery) throw new Error("Missing delivery");
  expect(delivery.history).toMatchObject([
    { author: "Giulia", state: "open", at: snapshot.history[0]?.at },
  ]);
  expect(delivery.people.some((person) => person.id === owner.id)).toBe(false);
  await expect(
    change({ id: delivery.id, op: "assign", assignee: owner.id, version: 1 }),
  ).rejects.toThrow();
  const move = (op: string, version: number, extra = {}) =>
    change({ op, version, id: delivery.id, ...extra });
  await move("assign", 1, { assignee: sales.id });
  await expect(move("cancel", 1, { reason: "Stale", confirmed: true })).rejects.toThrow();
  await expect(move("deliver", 2)).rejects.toThrow();
  await expect(move("schedule", 2, { local: "2026-03-29T02:30" })).rejects.toThrow();
  await move("schedule", 2, { local: "2026-03-29T10:30" });
  const day = () => afterSalesDay(business, company, sales, "2026-03-29");
  expect(await day()).toMatchObject([{ id: delivery.id, local_time: "10:30" }]);
  await move("unschedule", 3);
  expect(await day()).toEqual([]);
  await move("schedule", 4, { local: "2026-03-29T11:30" });
  await expect(move("correct", 4, { detail: "Stale" })).rejects.toThrow();
  for (const detail of ["   ", "a".repeat(2001), snapshot.detail, null]) {
    await expect(move("correct", 5, { detail })).rejects.toThrow();
  }
  await move("correct", 5, { detail: "Example Street 2\nRing twice" });
  const revised = (await queue()).cases.find((row) => row.id === delivery.id);
  expect(revised).toMatchObject({
    state: "scheduled",
    detail: "Example Street 2\nRing twice",
    person: "Giulia",
  });
  expect(revised?.history.at(-1)).toMatchObject({ author: "Giulia", corrected: true });
  expect(await day()).toMatchObject([{ id: delivery.id, local_time: "11:30" }]);
  await move("deliver", 6);
  await expect(move("correct", 7, { detail: "Late" })).rejects.toThrow();
  await expect(move("cancel", 7, { reason: "late", confirmed: true })).rejects.toThrow();
  const id = (await queue()).cases.find((row) => row.kind === "ticket")?.id;
  await change({ id, op: "assign", version: 1, assignee: sales.id });
  await change({ id, op: "resolve", version: 2, reason: "Fixed" });
  await expect(change({ id, op: "correct", version: 3, detail: "Closed" })).rejects.toThrow();
  await expect(change({ id, op: "reopen", version: 3 })).rejects.toThrow();
  await change({ id, op: "reopen", version: 3, reason: "Again" });
  const failedTransitions = async () =>
    (await facts(absorbed)).filter(
      (row) => row.action_id === "core.plugin.after_sales.changed" && row.outcome === "failed",
    );
  const failures = (await failedTransitions()).length;
  await expect(change({ id, op: "cancel", version: 4, reason: "Duplicate" })).rejects.toThrow();
  expect(await failedTransitions()).toHaveLength(failures + 1);
  await change({ id, op: "correct", version: 4, detail: "New description" });
  expect((await queue()).cases.find((row) => row.id === id)?.detail).toBe("New description");
  await change({ id, op: "cancel", version: 5, reason: "Duplicate", confirmed: true });
  await expect(change({ id, op: "correct", version: 6, detail: "Cancelled" })).rejects.toThrow();
  await expect(change({ id, op: "reopen", version: 6, reason: "Again" })).rejects.toThrow();
  const survivor = await createContact(business, company, sales, {
    kind: "person",
    name: "Survivor",
    siteId,
  });
  const follow = await change({
    op: "create",
    contact: absorbed,
    kind: "ticket",
    detail: "Follow",
  });
  await mergeContacts(business, company, owner, survivor, absorbed);
  expect((await queue()).cases).toMatchObject([{ id: follow, name: "Survivor" }]);
  const closed = () => readAfterSales(business, company, sales, { closed: true });
  expect((await closed()).cases.find((row) => row.id === delivery.id)?.name).toBe("Survivor");
  await change({ id: follow, op: "assign", version: 1, assignee: sales.id });
  await change({ id: follow, op: "schedule", version: 2, local: "2026-03-29T10:30" });
  expect(await day()).toMatchObject([{ id: follow, name: "Survivor" }]);
  expect((await read())?.document).toEqual(input.document);
  expect(await listSalesRevisions(business, company, sales, survivor)).toHaveLength(4);
  expect(await listSalesRevisions(business, company, sales, absorbed)).toEqual([]);
  await unmergeContacts(business, company, owner, survivor, absorbed);
  expect(await day()).toMatchObject([{ id: follow, name: siteId }]);
  await setPersonSites(business, company, owner, owner.id, [siteId]);
  await changeAfterSales(business, company, owner, {
    id: follow,
    op: "assign",
    version: 3,
    assignee: owner.id,
  });
  expect(await day()).toEqual([]);
  expect(await afterSalesDay(business, company, owner, "2026-03-29")).toMatchObject([
    { id: follow, local_time: "10:30" },
  ]);
  const reassigned = (await readAfterSales(business, company, owner)).cases.find(
    (row) => row.id === follow,
  );
  expect(reassigned?.history.at(-1)).toMatchObject({
    author: "Marco",
    assignee: "Marco",
    state: "scheduled",
  });
  expect(reassigned?.history.at(-1)?.appointment).toEqual(reassigned?.history.at(-2)?.appointment);
  const audit = await facts(absorbed);
  expect(audit).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        action_id: "core.plugin.after_sales.created",
        outcome: "succeeded",
        body: expect.objectContaining({ operation: "create", version: 1 }),
      }),
      expect.objectContaining({
        action_id: "core.plugin.after_sales.changed",
        outcome: "succeeded",
        body: expect.objectContaining({ operation: "assign", state: "scheduled", version: 4 }),
      }),
      expect.objectContaining({
        action_id: "core.plugin.after_sales.changed",
        outcome: "failed",
        body: null,
      }),
    ]),
  );
  expect(await listSalesRevisions(business, company, sales, survivor)).toEqual([]);
  expect(await listSalesRevisions(business, company, sales, absorbed)).toHaveLength(4);
  const grants = await admin.query<{ id: string }>(
    `update weft.role_grants g set fields=array_remove(g.fields,'lines')
    from weft.roles r where r.id=g.role_id and r.company_id=$1 and r.ready_key='sales'
      and g.resource='quote' and g.operation='read' and 'lines'=any(g.fields) returning g.id`,
    [company],
  );
  try {
    expect(grants.rows).toHaveLength(1);
    expect((await closed()).cases.map((row) => row.kind)).toEqual(["ticket"]);
    expect(await read()).toBeNull();
  } finally {
    for (const grant of grants.rows)
      await admin.query(
        "update weft.role_grants set fields=array_append(fields,'lines') where id=$1",
        [grant.id],
      );
  }
  expect((await read())?.document).toEqual(input.document);
  expect(await readSalesRevision(business, company, owner, result.targetId)).toBeNull();
  await setPersonSites(business, company, owner, sales.id, sites.slice(0, 1));
  expect(await read()).toBeNull();
  expect(await listSalesRevisions(business, company, sales)).toEqual([]);
  expect((await closed()).cases.map((row) => row.kind)).toEqual(["ticket"]);
  await expect(
    change({
      op: "create",
      contact: absorbed,
      kind: "delivery",
      order: result.targetId,
      detail: "Example",
    }),
  ).rejects.toThrow();
  expect(await downloadSalesCopy(business, company, sales, result.targetId, "it")).toBeUndefined();
  await setPersonSites(business, company, owner, sales.id, sites.slice(1));
  expect((await queue()).cases).toEqual([]);
  await setPersonSites(business, company, owner, sales.id, sites);
  const pending = await change({
    op: "create",
    contact: absorbed,
    kind: "ticket",
    detail: "Check",
  });
  // Hundreds of contacts and historical orders, only real subject pairs.
  await admin.query(
    `with people as (
    insert into weft.contacts(company_id,id,kind,name,site_id,assignee,created_by)
      select $1,gen_random_uuid(),'person','Picker '||n,$2,$3,$3 from generate_series(1,201) n returning id,name
    ), orders as (
      insert into weft.sales_revisions(company_id,id,kind,number,revision,payload)
        select $1,gen_random_uuid(),'order',name,1,'{"authorId":"sample","purpose":"operational"}' from people returning id,number
    )
    insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
      select $1,'sales_revision',o.id,p.id,'sample','order',false from people p join orders o on o.number=p.name`,
    [company, siteId, sales.id],
  );
  expect((await queue()).choices).toEqual([]);
  const pick = (choicePage: number) =>
    readAfterSales(business, company, sales, { search: "Picker", choicePage });
  const firstPage = await pick(1);
  expect(firstPage.choices).toHaveLength(50);
  expect(firstPage.moreChoices).toBe(true);
  expect(firstPage.choices.filter((row) => row.order)).toHaveLength(25);
  expect((await pick(2)).choices[0]?.contact).not.toEqual(firstPage.choices[0]?.contact);
  await admin.query(
    `insert into weft.after_sales(company_id,contact_id,site_id,kind,detail,state,history)
    select $1,$2,$3,'ticket','Sample','open','[]' from generate_series(1,25)`,
    [company, absorbed, siteId],
  );
  expect((await queue()).cases).toHaveLength(25);
  expect((await queue()).hasNext).toBe(true);
  expect((await readAfterSales(business, company, sales, { page: 2 })).cases).toHaveLength(2);
  const ownerCase = await changeAfterSales(business, company, owner, {
    op: "create",
    contact: await createContact(business, company, owner, {
      kind: "person",
      name: "Owner case",
      siteId,
    }),
    kind: "ticket",
    detail: "Check access",
  });
  const ownQueue = await readAfterSales(business, company, owner, { focus: ownerCase });
  expect(ownQueue.cases[0]?.people.map((person) => person.id)).not.toContain(sales.id);
  await expect(
    changeAfterSales(business, company, owner, {
      id: ownerCase,
      op: "assign",
      version: 1,
      assignee: sales.id,
    }),
  ).rejects.toThrow();
  await perform("disable", AFTER_SALES);
  await expect(
    change({ op: "assign", id: pending, version: 1, assignee: sales.id }),
  ).rejects.toThrow();
  expect((await queue()).cases).toEqual([]);
  expect((await queue()).choices).toEqual([]);
  await perform("uninstall", AFTER_SALES);
  await expire(AFTER_SALES);
  expect(await installOfficialPlugin(business, company, owner, AFTER_SALES)).toMatchObject({
    answer: "installed",
  });
  expect((await queue()).cases).toEqual([]);
  expect((await closed()).cases).toEqual([]);
  expect(
    (
      await admin.query(
        "select from weft.import_records where company_id=$1 and target_kind='after_sales'",
        [company],
      )
    ).rowCount,
  ).toBe(0);
}, 30000);

it("numbers plugin records atomically across sites and isolates tenants and plugins", async () => {
  await admin.query("delete from weft.plugin_contexts where company_id=$1", [company]);
  const resource = "saluti.greeting";
  const series = "invoice";
  const key = randomUUID();
  async function setup(companyId: string, actor: WebActor, pluginId: string) {
    const card = JSON.stringify({
      ...saluti,
      id: pluginId,
      actions: [],
      jobs: [],
      ui: [],
      data: {
        ...saluti.data,
        adds: { recordTypes: [resource], numberSeries: [series, "ticket"] },
        search: [],
        grants: saluti.data.grants.filter((g) => g.resource === resource),
      },
    });
    expect(await installPlugin(business, companyId, actor, card)).toEqual({ answer: "installed" });
    await changePlugin(business, companyId, actor, "enable", pluginId);
    const siteId = await createSite(business, companyId, actor, pluginId);
    const target: PluginContextTarget = {
      companyId,
      actor,
      pluginId,
      publisher: saluti.publisher,
      operation: "core.plugin.records@1",
      targetId: await createContact(business, companyId, actor, {
        kind: "person",
        name: "Sample",
        siteId,
      }),
    };
    async function create(recordKey: string, t = target, token?: string) {
      expect(
        await writePluginRecord(business, t, token ?? (await needToken(t)), {
          resource,
          recordKey,
          op: "create",
          fields: { label: "Sample", value: "Example" },
        }),
      ).toMatchObject({ status: "saved" });
    }
    async function assign(recordId: string, idempotencyKey: string, t = target, s = series) {
      return pluginNumber(business, t, await needToken(t), true, {
        series: s,
        resource,
        recordId,
        idempotencyKey,
      });
    }
    await create("first");
    return { assign, create, target, card };
  }
  const pluginId = "com.example.numbered";
  const { assign, create, target, card } = await setup(company, owner, pluginId);
  const session = await openImportSession(business, company, owner, {
    source: "sample",
    adapterKind: "subject_records",
    batchKey: "numbers",
  });
  const reserve = reservePluginNumber.bind(null, business, company, owner, session);
  await expect(
    reservePluginNumber(business, company, sales, session, pluginId, series, 100),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(reserve(pluginId, "missing", 100)).rejects.toMatchObject({ code: "42501" });
  await expect(
    reservePluginNumber(
      business,
      company,
      owner,
      { ...session, batchKey: "wrong" },
      pluginId,
      series,
      100,
    ),
  ).rejects.toThrow();
  expect(await reserveHistoricalNumbers(reserve, pluginId, series, [7, 84, 12])).toBe(84);
  expect(await reserve(pluginId, series, 84)).toBe(84);
  expect(await reserve(pluginId, series, 7)).toBe(84);
  const reservations = await admin.query(
    `select c.body from weft.audit_facts f join weft.audit_content c on c.fact_id=f.id
     where f.company_id=$1 and f.action_id='core.plugin.number.reserved'`,
    [company],
  );
  expect(reservations.rows).toEqual([
    {
      body: {
        installation: expect.any(String),
        counter: expect.any(String),
        session: session.sessionId,
        previous: 0,
        number: 84,
      },
    },
  ]);
  const historical = randomUUID();
  const row = {
    sourceTable: "archive",
    sourceKey: "high",
    contactId: target.targetId,
    authorId: owner.id,
    createdAt: "2019-10-10T10:00:00Z",
    kind: "plugin" as const,
    pluginId,
    resource,
    recordKey: "historic",
    label: "Old",
    value: "Original",
    policy: { subjects: [target.targetId] },
    numbers: [{ series, number: 84, idempotencyKey: historical }],
  };
  const apply = (input: typeof row) =>
    importSubjectRecord(business, company, owner, session, input);
  expect((await apply(row)).outcome).toBe("applied");
  expect((await apply(row)).outcome).toBe("skipped");
  expect(
    (
      await apply({
        ...row,
        sourceKey: "low",
        recordKey: "low",
        numbers: [{ series, number: 7, idempotencyKey: randomUUID() }],
      })
    ).outcome,
  ).toBe("applied");
  await expect(
    apply({
      ...row,
      sourceKey: "rollback",
      recordKey: "rollback",
      numbers: [{ series, number: 999, idempotencyKey: randomUUID() }, ...row.numbers],
    }),
  ).rejects.toThrow();
  await closeImportSession(business, company, owner, session, "completed");
  await expect(reserve(pluginId, series, 100)).rejects.toMatchObject({ code: "42501" });
  const read = async (params: Record<string, string>, t = target) =>
    pluginNumber(business, t, await needToken(t), false, { series, ...params });
  expect(await read({ idempotencyKey: historical })).toEqual({ status: "ok", number: 84 });
  expect(await read({ recordId: "low", resource })).toEqual({ status: "ok", number: 7 });
  const retryToken = await needToken(target);
  await admin.query("begin");
  try {
    await admin.query("select weft.lock_team($1)", [company]);
    for (const [token, name] of [
      [randomBytes(32).toString("hex"), series],
      [retryToken, "unknown"],
    ] as const) {
      expect(
        await pluginNumber(
          business,
          target,
          token,
          true,
          { series: name, resource, recordId: "first", idempotencyKey: key },
          { statementTimeoutMs: 1500 },
        ),
      ).toEqual({ status: "denied" });
    }
  } finally {
    await admin.query("rollback");
  }
  const retries = await Promise.all(
    Array.from({ length: 12 }, () =>
      pluginNumber(business, target, retryToken, true, {
        series,
        resource,
        recordId: "first",
        idempotencyKey: key,
      }),
    ),
  );
  expect(retries).toEqual(Array(12).fill({ status: "ok", number: 85 }));
  expect(await assign("first", randomUUID())).toEqual({ status: "denied" });
  expect(await assign("first", key, target, "ticket")).toEqual({ status: "ok", number: 1 });
  const raceSession = await openImportSession(business, company, owner, {
    source: "sample",
    adapterKind: "subject_records",
    batchKey: "race",
  });
  const [maximum, native] = await Promise.all([
    reservePluginNumber(business, company, owner, raceSession, pluginId, "ticket", 50),
    assign("low", randomUUID(), target, "ticket"),
  ]);
  expect(maximum).toBe(50);
  expect([
    { status: "ok", number: 2 },
    { status: "ok", number: 51 },
  ]).toContainEqual(native);
  expect(await assign("historic", randomUUID(), target, "ticket")).toEqual({
    status: "ok",
    number: native.status === "ok" && native.number === 51 ? 52 : 51,
  });
  await closeImportSession(business, company, owner, raceSession, "completed");
  expect(await assign("first", key, target, "missing")).toEqual({ status: "denied" });
  const siteId = await createSite(business, company, owner, "Second numbers");
  const second = {
    ...target,
    targetId: await createContact(business, company, owner, {
      kind: "person",
      name: "Second",
      siteId,
    }),
  };
  expect(await read({ idempotencyKey: key }, second)).toEqual({ status: "denied" });
  const entries = Array.from({ length: 32 }, (_, i) => ({
    id: "row" + i,
    t: i % 2 ? target : second,
  }));
  const creators = new Map([
    [target, await needToken(target)],
    [second, await needToken(second)],
  ]);
  for (const { id, t } of entries) await create(id, t, creators.get(t));
  const tokens = new Map([
    [target, await needToken(target)],
    [second, await needToken(second)],
  ]);
  const results = await Promise.all(
    entries.map(({ id, t }) =>
      pluginNumber(business, t, tokens.get(t) ?? "", true, {
        series,
        resource,
        recordId: id,
        idempotencyKey: randomUUID(),
      }),
    ),
  );
  expect(results.map((r) => (r.status === "ok" ? r.number : 0)).sort((a, b) => a - b)).toEqual(
    entries.map((_, i) => 86 + i),
  );
  for (const scope of [
    await setup(other, otherOwner, pluginId),
    await setup(company, owner, "com.example.another"),
  ]) {
    expect(
      await pluginNumber(business, scope.target, await needToken(target), true, {
        series,
        resource,
        recordId: "first",
        idempotencyKey: key,
      }),
    ).toEqual({ status: "denied" });
    expect(await scope.assign("first", key)).toEqual({ status: "ok", number: 1 });
  }
  await perform("uninstall", pluginId);
  await installPlugin(business, company, owner, card);
  await perform("enable", pluginId);
  expect(await assign("first", key)).toEqual({ status: "ok", number: 85 });
  await create("next");
  expect(await assign("next", randomUUID())).toEqual({ status: "ok", number: 118 });
  const audit = await admin.query(
    "select count(*)::int as total,count(import_session)::int as imported from weft.plugin_numbers where company_id=$1 and plugin_id=$2 and series=$3",
    [company, pluginId, series],
  );
  expect(audit.rows).toEqual([{ total: 36, imported: 2 }]);
  const facts = await admin.query(
    `select f.action_id,c.body from weft.audit_facts f
    join weft.audit_content c on c.fact_id=f.id
    where f.company_id=$1 and f.target_id=any($2::uuid[]) and f.outcome='succeeded'
    and f.action_id in ('core.plugin.number.initialized','core.plugin.number.assigned')
    and c.body->>'series'=$3 order by (c.body->>'number')::bigint`,
    [company, [target.targetId, second.targetId], series],
  );
  expect(facts.rows).toHaveLength(36);
  expect(facts.rows.map(({ action_id, body }) => [action_id, body.number])).toEqual([
    ["core.plugin.number.initialized", 7],
    ["core.plugin.number.initialized", 84],
    ...Array.from({ length: 34 }, (_, i) => ["core.plugin.number.assigned", 85 + i]),
  ]);
  for (const { body } of facts.rows)
    expect(body).toEqual({
      installation: expect.any(String),
      record_id: expect.any(String),
      resource,
      series,
      number: expect.any(Number),
    });
}, 30000);

it("enforces company scope without contacts across writes, imports and pages", async () => {
  const pluginId = "com.example.prices";
  const resource = "prices.list";
  const denied = "prices.hidden";
  const fixed = "prices.fixed";
  const manifest = {
    ...saluti,
    id: pluginId,
    actions: [],
    ui: [],
    jobs: [],
    data: {
      adds: { companyRecordTypes: [resource, denied, fixed], numberSeries: ["ticket"] },
      companySchemas: {
        [resource]: { scope: "company" },
        [fixed]: { scope: "company", immutable: true, access: "owner" },
        [denied]: { scope: "company" },
      },
      search: [],
      export: false,
      grants: saluti.data.grants
        .filter((g) => g.resource === "saluti.greeting")
        .flatMap((g) => [
          { ...g, resource },
          { ...g, resource: fixed },
        ]),
    },
  };
  expect(await installPlugin(business, company, owner, JSON.stringify(manifest))).toEqual({
    answer: "installed",
  });
  await perform("enable", pluginId);
  const target: PluginContextTarget = {
    companyId: company,
    actor: owner,
    pluginId,
    publisher: saluti.publisher,
    operation: "core.plugin.records@1",
    targetId: company,
  };
  const token = await issuePluginContext(business, target);
  if (!token) throw new Error("Missing company context");
  const fields = { label: "List", value: { price: 10 } };
  const create = (resource: string) =>
    writePluginRecord(business, target, token, {
      resource,
      op: "create",
      recordKey: "main",
      fields,
    });
  expect(await create(denied)).toEqual({ status: "denied" });
  const shared = await create(resource);
  if (shared.status !== "saved") throw Error("Missing shared record");
  expect(shared.version).toBe(1);
  const saved = await create(fixed);
  if (saved.status !== "saved") throw Error("Missing private record");
  expect(
    await writePluginRecord(business, target, token, {
      op: "update",
      resource: fixed,
      recordKey: "main",
      expectedVersion: 1,
      fields: { label: "Revised" },
    }),
  ).toMatchObject({ status: "saved", version: 2 });
  // Actor search itself requires ownership. Isolate the per-fact filter with a real sales proof.
  await admin.query("begin");
  try {
    await admin.query("select set_config('weft.company_id',$1,true)", [company]);
    await admin.query("select weft.prove_session($1)", [sales.credential.session]);
    const visible = async (fact: string) =>
      (
        await admin.query(
          `select weft.history_fact_visible($1,'user',f.target_id,array['name'],f,true) as visible
       from weft.audit_facts f where f.company_id=$2 and f.id=$3`,
          [sales.id, company, fact],
        )
      ).rows;
    expect(await visible(shared.factId)).toEqual([{ visible: true }]);
    expect(await visible(saved.factId)).toEqual([{ visible: false }]);
  } finally {
    await admin.query("rollback");
  }
  const audit = (person: WebActor) =>
    searchAuditActor(business, company, person, owner.id, "Check plugin records");
  expect((await audit(owner)).rows.map((r) => r.id)).toContain(saved.factId);
  await expect(audit(sales)).rejects.toThrow();
  expect(
    await listPluginRecords(business, target, token, { resource: fixed, fields: ["record_key"] }),
  ).toMatchObject({ status: "ok", items: [{ record_key: "main" }] });
  const update = (resource: string) =>
    writePluginRecord(business, target, token, {
      resource,
      op: "update",
      recordKey: "main",
      fields: { value: 20 },
      expectedVersion: 1,
    });
  expect(await update(fixed)).toEqual({ status: "denied" });
  expect(await update(resource)).toMatchObject({ status: "saved", version: 2 });
  expect(await update(resource)).toMatchObject({ status: "version_conflict" });
  expect(
    await readPluginRecord(business, target, token, resource, "main", ["version", "value"]),
  ).toEqual({ status: "ok", record: { version: 2, value: 20 } });
  expect(await readPluginRecord(business, target, token, denied, "main", ["value"])).toEqual({
    status: "denied",
  });
  const session = await openImportSession(business, company, owner, {
    source: "prices",
    adapterKind: "subject_records",
    batchKey: "lists",
  });
  const apply = (key: string, type = resource) =>
    importSubjectRecord(business, company, owner, session, {
      kind: "plugin",
      sourceTable: "lists",
      sourceKey: key,
      pluginId,
      resource: type,
      recordKey: key,
      authorId: owner.id,
      createdAt: "2020-01-01T00:00:00Z",
      ...fields,
    });
  expect((await apply("private", fixed)).outcome).toBe("applied");
  await createSite(business, company, owner, "Company records");
  const sites = (
    await admin.query("select id from weft.sites where company_id=$1", [company])
  ).rows.map((r) => r.id);
  for (const key of ["site_manager", "sales", "read_only", "owner"]) {
    const role = (await readRoles(business, company, owner)).find((r) => r.readyKey === key);
    if (!role) throw Error("Missing role");
    const id = await createPerson(
      business,
      company,
      owner,
      { name: key, email: `records-${key}@example.test` },
      hash,
    );
    await setPersonRoles(business, company, owner, id, [role.id]);
    await setPersonSites(business, company, owner, id, sites);
    const viewer = { ...target, actor: await actor(id) };
    const bearer = await needToken(viewer);
    const read = (type: string, recordKey: string) =>
      readPluginRecord(business, viewer, bearer, type, recordKey, ["value"]);
    expect(await read(resource, "main")).toMatchObject({ status: "ok" });
    if (key === "owner") {
      expect(await read(fixed, "main")).toMatchObject({ status: "ok" });
      // Keep the original web proof so session admission cannot mask the active-owner check.
      await admin.query("begin");
      try {
        await admin.query("select set_config('weft.company_id',$1,true)", [company]);
        await admin.query("select weft.prove_session($1)", [viewer.actor.credential.session]);
        const access = async () =>
          (
            await admin.query(
              "select weft.record_web_owner($1) as allowed, (weft.current_proof()).person as person",
              [id],
            )
          ).rows;
        expect(await access()).toEqual([{ allowed: true, person: id }]);
        await admin.query("update weft_auth.users set deactivated_at=now() where id=$1", [id]);
        expect(await access()).toEqual([{ allowed: false, person: id }]);
        await admin.query("commit");
      } catch (error) {
        await admin.query("rollback");
        throw error;
      }
      expect(await read(fixed, "main")).toEqual({ status: "denied" });
      continue;
    }
    expect(
      await undoPluginRecord(business, viewer, bearer, {
        resource: fixed,
        recordKey: "main",
        factId: saved.factId,
      }),
    ).toEqual({ status: "denied" });
    expect(
      await writePluginRecord(business, viewer, bearer, {
        op: "link",
        resource: fixed,
        recordKey: "main",
        expectedVersion: 2,
        fields: { subject: randomUUID() },
      }),
    ).toEqual({ status: "denied" });
    for (const recordKey of ["main", "private", "absent"]) {
      expect(await read(fixed, recordKey)).toEqual({ status: "denied" });
      expect(
        await writePluginRecord(business, viewer, bearer, {
          op: "create",
          resource: fixed,
          recordKey,
          fields,
        }),
      ).toEqual({ status: "denied" });
      expect(
        await writePluginRecord(business, viewer, bearer, {
          op: "update",
          resource: fixed,
          recordKey,
          expectedVersion: 2,
          fields: { label: "changed" },
        }),
      ).toEqual({ status: "denied" });
      expect(
        await pluginNumber(business, viewer, bearer, true, {
          series: "ticket",
          resource: fixed,
          recordId: recordKey,
          idempotencyKey: randomUUID(),
        }),
      ).toEqual({ status: "denied" });
    }
    expect(
      await listPluginRecords(business, viewer, bearer, {
        resource: fixed,
        fields: ["record_key"],
        limit: 1,
      }),
    ).toEqual({ status: "denied" });
  }
  await expect(apply("blocked", denied)).rejects.toMatchObject({ code: "42501" });
  for (let i = 0; i < 65; i++) expect((await apply(`list${i}`)).outcome).toBe("applied");
  expect((await apply("list0")).outcome).toBe("skipped");
  const page = (cursor?: string) =>
    listPluginRecords(business, target, token, {
      resource,
      fields: ["record_key"],
      limit: 50,
      ...(cursor ? { cursor } : {}),
    });
  const first = await page();
  if (first.status !== "ok" || !first.nextCursor) throw new Error("Missing page");
  const second = await page(first.nextCursor);
  if (second.status !== "ok") throw new Error("Missing second page");
  expect(second.nextCursor).toBeNull();
  expect(new Set([...first.items, ...second.items].map((r) => r.record_key)).size).toBe(66);
  expect(
    (
      await admin.query(
        "select from weft.record_subjects s join weft.plugin_company_records d on d.id=s.record_id where d.resource=$1",
        [resource],
      )
    ).rowCount,
  ).toBe(0);
  expect(
    (
      await admin.query(
        `select from weft.audit_facts f join weft.audit_content a on a.fact_id=f.id
         join weft.plugins p on p.company_id=f.company_id and p.id::text=a.body->>'installation'
         where f.target_kind='user' and f.target_id=$1 and p.plugin_id=$2
           and f.action_id='core.plugin.company_record.updated'`,
        [owner.id, pluginId],
      )
    ).rowCount,
  ).toBe(2);
  await expect(
    admin.query(
      "update weft.plugins set manifest=manifest #- '{data,companySchemas,prices.list}' where company_id=$1 and plugin_id=$2",
      [company, pluginId],
    ),
  ).rejects.toMatchObject({ code: "23514" });

  const narrow =
    "update weft.plugins set manifest=jsonb_set(manifest,'{data,companySchemas,prices.list,access}','\"owner\"') where company_id=$1 and plugin_id=$2";
  await admin.query("begin");
  await admin.query(narrow, [company, pluginId]);
  await admin.query("rollback");
  expect(
    (
      await admin.query(
        "select from weft.plugin_company_records where resource=$1 and owner_only",
        [resource],
      )
    ).rowCount,
  ).toBe(0);
  await admin.query(narrow, [company, pluginId]);
  expect(
    (
      await admin.query(
        "select from weft.plugin_company_records where resource=$1 and owner_only",
        [resource],
      )
    ).rowCount,
  ).toBe(66);
  await expect(
    admin.query(
      "update weft.plugins set manifest=manifest #- '{data,companySchemas,prices.list,access}' where company_id=$1 and plugin_id=$2",
      [company, pluginId],
    ),
  ).rejects.toMatchObject({ code: "23514" });
  expect(await issuePluginContext(business, { ...target, actor: sales })).toBeNull();
  await perform("disable", pluginId);
  expect(await issuePluginContext(business, target)).toBeNull();
  await perform("uninstall", pluginId);
  const base = { ...saluti, id: pluginId, actions: [], ui: [], jobs: [] };
  expect(await installPlugin(business, company, owner, JSON.stringify(base))).toEqual({
    answer: "restored",
  });
  await perform("enable", pluginId);
  expect(await issuePluginContext(business, target)).toBeNull();
  expect(
    (
      await admin.query(
        "select count(*)::int as retained from weft.plugin_company_records where company_id=$1 and resource=$2 and owner_only",
        [company, resource],
      )
    ).rows,
  ).toEqual([{ retained: 66 }]);
  await perform("uninstall", pluginId);
  const linked = { ...manifest, data: { ...manifest.data, companySchemas: {} } };
  await expect(
    installPlugin(business, company, owner, JSON.stringify(linked)),
  ).rejects.toMatchObject({ code: "23514" });
  await expect(
    installPlugin(business, company, owner, JSON.stringify(manifest)),
  ).rejects.toMatchObject({ code: "23514", message: "record access cannot widen" });
  const blind = {
    ...manifest,
    data: {
      ...manifest.data,
      companySchemas: {
        ...manifest.data.companySchemas,
        [resource]: { scope: "company", access: "owner" },
      },
      grants: manifest.data.grants.filter((g) => g.op === "create"),
    },
  };
  expect(await installPlugin(business, company, owner, JSON.stringify(blind))).toEqual({
    answer: "restored",
  });
  await perform("enable", pluginId);
  const blindToken = await needToken(target);
  for (const recordKey of ["main", "unused"]) {
    expect(
      await writePluginRecord(business, target, blindToken, {
        op: "create",
        resource,
        recordKey,
        fields,
      }),
    ).toEqual({ status: "denied" });
  }
}, 30000);

it("serves private 3D model assets with site checks and keeps revoked assets closed (S109)", async () => {
  await admin.query(
    "update weft.import_sessions set state='completed', closed_at=now() where company_id=$1 and state='open'",
    [company],
  );
  const first = await createSite(business, company, owner, "Milano");
  const second = await createSite(business, company, owner, "Torino");
  await setPersonSites(business, company, owner, sales.id, [first]);
  const contactId = await createContact(business, company, sales, {
    kind: "person",
    name: "Anna Modello",
    source: "referral",
    siteId: first,
  });

  const objBytes = Buffer.from(
    "v 0 0 0\nv 2 0 0\nv 0 2 0\nv 0 0 2\nf 1 2 3\nf 1 2 4\nf 2 3 4\nf 1 3 4\n",
    "utf8",
  );
  const sha256 = createHash("sha256").update(objBytes).digest("hex");

  const session = await openImportSession(business, company, owner, {
    source: "legacy_models",
    adapterKind: "private_assets",
    adapterVersion: 1,
    batchKey: "models-1",
    validMinutes: 15,
  });
  const imported = await importAsset(business, company, owner, session, {
    sourceTable: "models",
    sourceKey: "mesh-1",
    authorId: sales.id,
    createdAt: "2026-12-20T10:00:00.000Z",
    subjects: [contactId],
    purpose: "operational",
    displayName: "sample-mesh.obj",
    sha256,
    bytes: objBytes,
  });
  if (imported.outcome !== "applied") throw new Error("Expected applied asset import");
  await closeImportSession(business, company, owner, session, "completed");

  const assetId = imported.targetId;

  // Assigned salesperson at Milano can list and open the parsed 3D model.
  const listed = await listContactPrivateAssets(business, company, sales, contactId);
  expect(listed).toEqual([
    {
      id: assetId,
      displayName: "sample-mesh.obj",
      mediaType: "application/octet-stream",
      byteSize: objBytes.byteLength,
    },
  ]);
  const opened = await openPrivateModelAsset(business, company, sales, contactId, assetId, "obj");
  expect(opened?.displayName).toBe("sample-mesh.obj");
  expect(opened?.model.vertexCount).toBe(4);
  expect(opened?.model.triangleCount).toBe(4);

  // An owner without assignment/site access cannot open the private model (S69w).
  expect(await listContactPrivateAssets(business, company, owner, contactId)).toEqual([]);
  expect(
    await openPrivateModelAsset(business, company, owner, contactId, assetId, "obj"),
  ).toBeUndefined();

  // Removing Milano from the salesperson's sites immediately closes the private model.
  await setPersonSites(business, company, owner, sales.id, [second]);
  expect(await listContactPrivateAssets(business, company, sales, contactId)).toEqual([]);
  expect(
    await openPrivateModelAsset(business, company, sales, contactId, assetId, "obj"),
  ).toBeUndefined();

  // Restoring Milano reopens access, and revoking the private asset permanently closes it.
  await setPersonSites(business, company, owner, sales.id, [first]);
  expect(
    await openPrivateModelAsset(business, company, sales, contactId, assetId, "obj"),
  ).toBeDefined();

  // Existing capability link is untouched by read-only model viewing.
  const link = await issueAssetLink(business, company, sales, assetId);
  const token = link?.split("#")[1];
  if (!token) throw new Error("Missing capability link");
  expect(
    await openPrivateModelAsset(business, company, sales, contactId, assetId, "obj"),
  ).toBeDefined();
  expect(await openAssetDownload(business, company, sales, assetId, token)).toBeDefined();

  // The owner also needs assignment to revoke. Restore the original
  // assignee afterward to isolate revocation from the visibility check.
  expect(await revokeAsset(business, company, owner, assetId)).toBe(false);
  await admin.query("update weft.contacts set assignee=$1 where id=$2", [owner.id, contactId]);
  expect(await revokeAsset(business, company, owner, assetId)).toBe(true);
  await admin.query("update weft.contacts set assignee=$1 where id=$2", [sales.id, contactId]);
  expect(await listContactPrivateAssets(business, company, sales, contactId)).toEqual([]);
  expect(
    await openPrivateModelAsset(business, company, sales, contactId, assetId, "obj"),
  ).toBeUndefined();
  expect(await openAssetDownload(business, company, sales, assetId, token)).toBeUndefined();

  // Four visible models. Import dates take precedence over arrival dates.
  const ids = ["1", "2", "3", "4"].map((n) => "00000000-0000-4000-8000-00000000000" + n);
  for (const [index, id] of ids.entries()) {
    await admin.query(
      `insert into weft.private_assets(company_id,id,purpose,media_type,display_name,original,fingerprint,received_at)
      select company_id,$2,'operational',media_type,display_name,original,fingerprint,$3 from weft.private_assets where id=$1`,
      [assetId, id, ["2030-01-01", null, "2027-01-01", "2030-01-01"][index]],
    );
    await admin.query(
      `insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
      values($1,'asset',$2,$3,'asset','operational',false)`,
      [company, id, contactId],
    );
  }
  for (const [oldest, newest] of [
    [ids[0], ids[3]],
    [ids[3], ids[0]],
  ]) {
    await admin.query("begin");
    try {
      await admin.query("select set_config('weft.company_id',$1,true)", [company]);
      for (const [id, date] of [
        [oldest, "2025-01-01"],
        [newest, "2026-01-01"],
      ]) {
        await admin.query(
          `insert into weft.import_records(company_id,session_id,source,source_table,source_key,transform_version,fingerprint,target_kind,target_id,outcome,original_created_at)
        select company_id,session_id,source,source_table,$2::uuid::text,transform_version,fingerprint,target_kind,$2,outcome,$3
        from weft.import_records where target_id=$1
        on conflict(company_id,source,source_table,source_key) do update set original_created_at=excluded.original_created_at`,
          [assetId, id, date],
        );
      }
      await admin.query("commit");
    } catch (error) {
      await admin.query("rollback");
      throw error;
    }
    expect(
      (await listContactPrivateAssets(business, company, sales, contactId)).map((row) => row.id),
    ).toEqual([ids[2], newest, oldest, ids[1]]);
  }
});

it("exports only an assigned person and reapplies erasure before a restored copy opens", async () => {
  const { personRights, coreStores } = await import("../../src/rights.ts");
  const { replicateRights, replayRights } = await import("../../src/restore.ts");
  const { addContactNote } = await import("../../src/contacts.ts");
  const siteId = await createSite(business, company, owner, "Rights");
  const subject = await createContact(business, company, owner, {
    siteId,
    kind: "person",
    name: "Example",
    phone: "1234567",
  });
  await addContactNote(business, company, owner, subject, "Private note");
  const { changeContactPhone } = await import("../../src/index.ts");
  const phone = (
    await admin.query("select id from weft.contact_channels where contact_id=$1", [subject])
  ).rows[0].id;
  await changeContactPhone(business, company, owner, subject, phone, "+39 02 0000 0104");
  const history = async () =>
    (
      await admin.query(
        `select count(f.id)::int facts,count(b.id)::int bodies
    from weft.audit_facts f left join weft.audit_content b on b.fact_id=f.id
    where f.target_id=$1 and f.action_id='core.contact.phone_changed'`,
        [subject],
      )
    ).rows[0];
  expect(await history()).toEqual({ facts: 1, bodies: 1 });
  const request = (operation: "export" | "erase") =>
    personRights(business, company, owner, subject, operation);
  expect(await personRights(business, company, sales, subject, "export")).toBeNull();
  expect(await request("export")).toMatchObject({
    review: false,
    data: { notes: ["Private note"], contact: { name: "Example" } },
  });
  await setPersonSites(business, company, owner, owner.id, []);
  expect(await request("export")).toBeNull();
  expect(await request("erase")).toBeNull();
  await setPersonSites(business, company, owner, owner.id, [siteId]);
  expect(await request("erase")).toEqual({ review: false });
  expect(await history()).toEqual({ facts: 1, bodies: 0 });
  expect(await request("export")).toMatchObject({
    data: { contact: { name: "—" }, notes: [], channels: [] },
  });
  const migrator = db.pool(MIGRATOR_ROLE);
  let snapshot: Awaited<
    ReturnType<import("../../src/restore.ts").RightsReplica["verifiedSnapshot"]>
  > = null;
  const replica: import("../../src/restore.ts").RightsReplica = {
    async replicate(_, entries) {
      snapshot = { entries, head: entries.length };
    },
    async verifiedSnapshot() {
      return snapshot;
    },
  };
  await expect(replayRights(migrator, company, replica, coreStores, new Map())).rejects.toThrow(
    "unavailable",
  );
  await replicateRights(migrator, company, replica);
  await admin.query("delete from weft.person_rights where subject_id=$1", [subject]);
  await admin.query("alter table weft.contacts disable trigger rights_guard");
  try {
    await admin.query("update weft.contacts set name='Before',erased_at=null where id=$1", [
      subject,
    ]);
  } finally {
    await admin.query("alter table weft.contacts enable trigger rights_guard");
  }
  await expect(replayRights(migrator, company, replica, [], new Map())).rejects.toThrow(
    "Missing rights handler",
  );
  await replayRights(migrator, company, replica, coreStores, new Map());
  await replayRights(migrator, company, replica, coreStores, new Map());
  expect(await request("export")).toMatchObject({ data: { contact: { name: "—" } } });
});

it("holds an inseparable family note and never exports it to either subject", async () => {
  const { personRights, addContactNote } = await import("../../src/index.ts");
  const siteId = await createSite(business, company, owner, "Family");
  const create = (name: string) =>
    createContact(business, company, owner, { siteId, kind: "person", name });
  const parent = await create("Parent");
  const child = await create("Minor");
  await addContactNote(business, company, owner, parent, "Shared", {
    subjects: [parent, child],
    label: "restricted",
  });
  for (const subject of [parent, child]) {
    expect(await personRights(business, company, owner, subject, "export")).toMatchObject({
      review: true,
      data: { notes: [] },
    });
  }
  expect(await personRights(business, company, owner, child, "erase")).toEqual({ review: true });
  expect(
    (await admin.query("select body from weft.notes where contact_id=$1", [parent])).rows,
  ).toEqual([{ body: "Shared" }]);
});

it("inventories personal stores and the reason for each exclusion", async () => {
  const covered = {
    "weft.knowledge_audit": "Staff decisions and revision keys only",
    "weft.knowledge_sources":
      "Owner-reviewed company material only, no contact links or customer records",
    "weft.action_attempts": "technical targets only",
    "weft.address_calls":
      "Who asked for address suggestions and when, for one day. No contact, text, suggestion or place",
    "weft.address_months": "Monthly count of address requests only",
    "weft.address_settings": "Key reference, notice and acceptance of the owner only",
    "weft.activities": "activities",
    "weft.activity_completion_events": "event identifiers only",
    "weft.after_sales": "afterSales",
    "weft.agenda_settings": "Company settings and budgets",
    "weft.ai_accounts": "Staff provider credentials only, independent of customer contacts",
    "weft.ai_provider_decisions":
      "Company provider approvals and routing events only. No customer identifiers, consent evidence, measurements or prompts.",
    "weft.direct_calls": "Opaque operation IDs and usage totals without prompts or subjects",
    "weft.direct_keys": "Company credential and role settings only",
    "weft.ai_provider_usage": "Aggregate token counts per provider decision",
    "weft.meta_apps": "Encrypted company app credentials and webhook proof only",
    "weft.meta_forms": "Company routing, staff assignment, credentials and recovery checkpoints",
    "weft.meta_requests":
      "metaRequests exports linked requests and erases their contents and review links. Queued requests have a contact and use the same handlers. Only a tenant digest prevents redelivery after erasure",
    "weft.migration_history": "Schema and shared metadata",
    "weft.meta_quarantine":
      "Unlinked malformed envelopes have no verified contact identity. Sealed for recovery and expire like unlinked mail",
    "weft.conversation_queues": "Company sites and staff delegation only",
    "weft.wa_lines": "Company provider account and line configuration only",
    "weft.web_bookings":
      "webRequests exports the booking with its request. Erasure takes away the person and the appointment: only the hour, the length and the place stay",
    "weft.web_keys": "Hashes of company keys, site and staff delegation only",
    "weft.web_requests":
      "webRequests exports the requests of the contact and erases their contents, also of one that still waits with a phone number or an address of the person. Only digests stay",
    "weft.web_reminder_sites": "Company site, line, window and wording settings only",
    "weft.web_reminder_numbers":
      "Earlier phone numbers of a contact kept so STOP still holds: exported with the channels, erased with the contact",
    "weft.wa_keys": "Sealed company credentials only",
    "weft.wa_numbers": "Tenant-scoped suppression digests only, resolved for linked messages",
    "weft.wa_oppositions":
      "Visible message matches exported, suppression digest retained on erasure",
    "weft.wa_events":
      "Unlinked quarantine expires in mail_sweep. A phone alone cannot establish identity. Delivered payloads are emptied and message IDs digested",
    "weft.mailboxes": "Company addresses, site and staff delegation only",
    "weft.mail_oppositions":
      "Visible channel matches exported, suppression digest retained after erasure",
    "weft.ai_alerts": "Company settings and budgets",
    "weft.ai_budget": "Company settings and budgets",
    "weft.ai_changes": "Company settings and budgets",
    "weft.ai_reservations": "Company settings and budgets",
    "weft.asset_import_limits": "Company settings and budgets",
    "weft.assistant_confirmation_nonces": "Staff accounts and authorization only",
    "weft.assistant_confirmation_steps": "confirmation references only",
    "weft.assistant_confirmations": "Staff accounts and authorization only",
    "weft.assistant_connection_rates": "Staff accounts and authorization only",
    "weft.assistant_connection_use": "Staff accounts and authorization only",
    "weft.assistant_connections": "Staff accounts and authorization only",
    "weft.assistant_key_forms": "Staff accounts and authorization only",
    "weft.assistant_person_rates": "Staff accounts and authorization only",
    "weft.assistant_request_keys":
      "Digests of requests. Those of a plugin record are deleted with the contact.",
    "weft.assistant_tokens": "Staff accounts and authorization only",
    "weft.audit_content": "Inverse bodies erased by erase_subject",
    "weft.audit_facts": "facts retained without inverse bodies",
    "weft.audit_retention": "Company settings and budgets",
    "weft.automation_record_events":
      "Pending record references with no payload, discarded on restore or consumption",
    "weft.automation_results": "Opaque outcomes removed with the rule",
    "weft.automation_revisions": "Manual export review and erasure with the parent rule",
    "weft.automation_rules": "manual review",
    "weft.call_queue": "Derived timestamps only",
    "weft.call_refresh": "Derived timestamps only",
    "weft.calendar_accounts":
      "Appointment links exported and erased, staff identity, credentials and unrelated private events excluded",
    "weft.calendar_history":
      "Item history exported and erased, account and company settings belong to staff",
    "weft.site_booking": "Company settings and staff references only",
    "weft.site_hours": "Company settings only",
    "weft.calendar_revocations":
      "Encrypted provider revocation queue with no subject or event data",
    "weft.consent_requests": "Ticket metadata exported and removed on hold or erasure",
    "weft.consent_receipts":
      "Personal evidence and state exported and erased, shared evidence reviewed",
    "weft.consent_declarations": "History exported and reason redacted on erasure",
    "weft.consent_refusals": "Exported with minimal suppression retained",
    "weft.consent_withdrawers":
      "Who withdrew a state bound to several people, removed with the person on erasure",
    "weft.consent_versions": "Plugin identifier, purpose, version and copy digest only",
    "weft.companies": "Company settings and budgets",
    "weft.company_themes": "Company settings and budgets",
    "weft.connector_effects":
      "sender identifies staff, authorization_hash is an opaque authorization MAC. No subject key or provider content. Keep delivery state for sender-only checks and duplicate prevention",
    "weft.connector_inbox":
      "Unlinked mail quarantine expires via mail_sweep. A sender address alone cannot establish identity. Delivered payloads are emptied",
    "weft.connector_keys": "Plugin transport and installation state, no core subject mapping",
    "weft.contact_channels": "channels",
    "weft.contact_custom_fields": "Field definitions and catalog configuration",
    "weft.contact_custom_values": "custom",
    "weft.contact_merge_moves": "Row references. Their digests are cleared with the contact.",
    "weft.contact_merges": "Contact erasure and merge review",
    "weft.contact_relation_facts": "technical facts only",
    "weft.contact_relations": "Contact erasure and merge review",
    "weft.contact_status_changes": "status references only",
    "weft.contact_statuses": "Field definitions and catalog configuration",
    "weft.contacts": "Contact erasure and merge review",
    "weft.conversation_alerts": "Notification delivery references and staff preferences",
    "weft.conversation_attachments": "Message and original handlers",
    "weft.conversation_channels": "Field definitions and catalog configuration",
    "weft.conversation_choices": "Notification delivery references and staff preferences",
    "weft.conversation_messages": "Message and original handlers",
    "weft.conversation_sequence_enrollments": "sequences",
    "weft.conversation_sequences": "Field definitions and catalog configuration",
    "weft.conversation_templates": "Field definitions and catalog configuration",
    "weft.conversation_threads": "messages",
    "weft.conversation_wait_rules": "Field definitions and catalog configuration",
    "weft.deal_moves": "Deal export and stage references",
    "weft.deal_stages": "Field definitions and catalog configuration",
    "weft.deals": "deals",
    "weft.document_counters": "Field definitions and catalog configuration",
    "weft.document_numbers": "Field definitions and catalog configuration",
    "weft.document_series": "Field definitions and catalog configuration",
    "weft.duplicate_checks": "matching references only",
    "weft.duplicate_keys": "refreshed by contact triggers",
    "weft.external_effects": "Job scheduling and operational references",
    "weft.file_byte_drops": "File access revocation and cleanup",
    "weft.file_capabilities": "File access revocation and cleanup",
    "weft.file_uploads": "Staging and print metadata without original bytes",
    "weft.files": "files",
    "weft.import_records":
      "Import references. The digest of a row of the person is cleared with the contact.",
    "weft.import_sessions":
      "Import scheduling and sealed consent roster. Technical contact UUIDs remain after erasure.",
    "weft.inbound_keys": "Plugin transport and installation state, no core subject mapping",
    "weft.index_builds": "Job scheduling and operational references",
    "weft.install_codes": "Staff accounts and authorization only",
    "weft.interactive_receipts":
      "Operation keys with a salted digest, no personal value. Contact erasure removes them.",
    "weft.jobs": "Job scheduling and operational references",
    "weft.notes": "notes",
    "weft.notification_emails": "Notification delivery references and staff preferences",
    "weft.notification_mail_sent": "Notification delivery references and staff preferences",
    "weft.notification_preferences": "Notification delivery references and staff preferences",
    "weft.notifications":
      "Body-free references. AI suspension notices link to the company decision and store provider identifiers only.",
    "weft.oauth_clients": "Staff accounts and authorization only",
    "weft.oauth_grants": "Staff accounts and authorization only",
    "weft.oauth_refresh": "Staff accounts and authorization only",
    "weft.oauth_requests": "Staff accounts and authorization only",
    "weft.order_document_checks":
      "Owner review and identifiers in the buyer export, held with the order.",
    "weft.order_cancellations":
      "orderCancellations exports the reason; its order holds the erasure for a contract review",
    "weft.order_completions":
      "orderConfirmations exports the note of each completed part; its order holds the erasure for a contract review",
    "weft.order_delivery": "Calendar dates and lead time only, retained with the order revision",
    "weft.order_revisions": "Quote export and contract review",
    "weft.order_shop_checks":
      "shopChecks exports each check with its notes; its order holds the erasure for a contract review",
    "weft.outbox": "Job scheduling and operational references",
    "weft.payment_events": "Quote export and contract review",
    "weft.person_appearance": "Staff accounts and authorization only",
    "weft.person_rights": "recovery references only",
    "weft.personal_document_links":
      "Digest and end of a link, deleted with its document, on a merge and after a restore",
    "weft.personal_document_templates":
      "Style, fonts and fixed drawings of a signed package, no person data",
    "weft.personal_documents":
      "Frozen pages deleted with the consent, on hold and on erasure. An export asks for a review.",
    "weft.pings": "Job scheduling and operational references",
    "weft.plugin_company_records": "Record erasure or plugin review",
    "weft.plugin_contexts": "Plugin transport and installation state, no core subject mapping",
    "weft.plugin_counters": "Plugin transport and installation state, no core subject mapping",
    "weft.plugin_data": "manual review",
    "weft.plugin_event_contexts":
      "Plugin transport and installation state, no core subject mapping",
    "weft.plugin_jobs": "Plugin transport and installation state, no core subject mapping",
    "weft.plugin_document_events": "Staff audit of document decisions without document contents",
    "weft.plugin_documents":
      "Actor-bound previews erased on hold. Issued order copies stay under contract review.",
    "weft.plugin_sheet_owners":
      "Subject and purpose of each protected sheet value. Withdrawal and erase_sheet_values remove only that person's values; the row keeps no value.",
    "weft.plugin_sheets":
      "Restricted plugin subject links require export and erasure review. Signed sheets survive purge. S69a redacts protected values on health withdrawal.",
    "weft.plugin_numbers": "Plugin transport and installation state, no core subject mapping",
    "weft.plugin_record_runs":
      "The highest number of a record numbering. It goes with the last record, and an erasure lowers it.",
    "weft.plugin_write_receipts":
      "Plugin transport and installation state, no core subject mapping",
    "weft.plugins": "Plugin transport and installation state, no core subject mapping",
    "weft.price_lists": "Field definitions and catalog configuration",
    "weft.price_surcharges": "Field definitions and catalog configuration",
    "weft.prices": "Field definitions and catalog configuration",
    "weft.private_assets":
      "Imports, messages and connector files share subject-scoped export, erasure and withdrawal handlers",
    "weft.private_plugin_packages":
      "Plugin transport and installation state, no core subject mapping",
    "weft.product_variants": "Field definitions and catalog configuration",
    "weft.products": "Field definitions and catalog configuration",
    "weft.purpose_declarations":
      "Purpose erasure declaration snapshots: record types and paths, no person data",
    "weft.purpose_erasure_items":
      "Purpose erasure items: outcome, reason and record id; the kept withdrawal state holds only purpose, state, time and proof reference",
    "weft.purpose_erasures": "Purpose erasure jobs and owner outcomes without protected values",
    "weft.purpose_holds": "Paths blocked for reading during review, without the values",
    "weft.purpose_runs": "Engine run marker for the current transaction, no person data",
    "weft.purpose_weaker_accepts":
      "Owner acceptance of a weaker card for one transaction, no person data",
    "weft.purpose_writers":
      "Target of one plugin write for its transaction only, removed when the write ends",
    "weft.mail_service": "Whether the installation can send email, no person data",
    "weft.push_devices": "Notification delivery references and staff preferences",
    "weft.push_queue": "Notification delivery references and staff preferences",
    "weft.quote_email_sends":
      "Quote email send state and print fingerprint only, no recipient, subject, or body; erasure closes queued sends and wipes linked thread, messages, and files",
    "weft.quote_letters": "Quote export and contract review",
    "weft.quote_line_facts": "Staging and print metadata without original bytes",
    "weft.quote_line_kinds": "Field definitions and catalog configuration",
    "weft.quote_lines": "Quote export and contract review",
    "weft.quote_edition_profiles": "Company print configuration and scope",
    "weft.quote_edition_decisions": "Staff approval history with company texts",
    "weft.quote_paper_editions": "The selected publication is purged with the sale",
    "weft.quote_prints": "Staging and print metadata without original bytes",
    "weft.quote_share_downloads": "Quote export and contract review",
    "weft.quote_share_settings": "Field definitions and catalog configuration",
    "weft.quote_share_texts": "Quote export and contract review",
    "weft.quote_shares": "Quote export and contract review",
    "weft.quote_sheet_reviews": "Page confirmations and file digests are purged with the sale",
    "weft.quote_signatures":
      "quoteSignatures exports the evidence of each signature; it holds the signer's erasure for a privacy review as a contractual document",
    "weft.quote_signing_requests":
      "Open signing screens close on erasure and unsigned requests of the signer are deleted; a signed request stays with its evidence",
    "weft.quotes": "quotes",
    "weft.record_ai_choices": "Staff destination preference as an opaque reference",
    "weft.record_ai_events":
      "Staff call attribution and opaque references. sweep_assistants expires metadata without a fact",
    "weft.record_ai_policy": "Staff access and retention settings",
    "weft.record_ai_turns":
      "clear_record_ai on contact erasure and merge, sweep_assistants on expiry",
    "weft.record_links": "Record references without values",
    "weft.record_reviews": "Record references without values",
    "weft.record_shares": "Record references without values",
    "weft.record_subjects": "rights_shared and subject cleanup",
    "weft.record_type_versions": "Field definitions and catalog configuration",
    "weft.record_types": "Field definitions and catalog configuration",
    "weft.records": "Record erasure or plugin review",
    "weft.role_grants": "Staff accounts and authorization only",
    "weft.rights_replays":
      "Marker of a journal replay for its transaction only, removed after each entry",
    "weft.roles": "Staff accounts and authorization only",
    "weft.sales_erasure_decisions":
      "Opaque sales erasure decision IDs, review dates and timestamps for backup recovery only; never stores written reasons, names or document numbers",
    "weft.sales_print_settings": "Field definitions and catalog configuration",
    "weft.sales_revisions": "Quote export and contract review",
    "weft.schedules": "Job scheduling and operational references",
    "weft.session_proofs": "Staff accounts and authorization only",
    "weft.sites": "Company settings and budgets",
    "weft.sms_codes":
      "Keyed HMAC verification code digests only, no plaintext code or contact PII; active codes expired on erasure",
    "weft.sms_deliveries":
      "smsDeliveries exports linked delivery metadata without code or message body; erasure removes contact, phone key, last digits and target reference while retaining individual delivery rows for spend and status",
    "weft.sms_oppositions":
      "Keyed HMAC channel suppression digest retained after erasure with no plaintext phone or contact link",
    "weft.sms_settings":
      "Company SMS settings, sealed provider credentials, country allowlist, rate limits and daily spend cap only",
    "weft.sms_templates": "Owner-approved fixed SMS service templates only",
    "weft.sms_webhook_nonces":
      "Short-lived webhook replay-protection nonces only, no customer data",
    "weft.task_changes": "taskChanges",
    "weft.tax_regime_checks": "Field definitions and catalog configuration",
    "weft.tax_regime_documents": "Field definitions and catalog configuration",
    "weft.tax_regime_selection": "Field definitions and catalog configuration",
    "weft.team_effects": "technical references",
    "weft.user_roles": "Staff accounts and authorization only",
    "weft.user_sites": "Staff accounts and authorization only",
    "weft_auth.account_locks": "Staff authentication only",
    "weft_auth.accounts": "Staff authentication only",
    "weft_auth.audited_writes": "technical references",
    "weft_auth.imported_credentials": "Staff authentication only",
    "weft_auth.lockout_settings": "Staff authentication only",
    "weft_auth.password_resets": "Staff authentication only",
    "weft_auth.recovery_codes": "Staff authentication only",
    "weft_auth.reset_request_events": "Staff authentication only",
    "weft_auth.sessions": "Staff authentication only",
    "weft_auth.sign_in_failures": "Staff authentication only",
    "weft_auth.two_factors": "Staff authentication only",
    "weft_auth.users": "Staff authentication only",
    "weft_auth.verifications": "Staff authentication only",
    "weft_index.keys": "projection of cleaned index",
    "weft_index_data.keys": "erased with contact",
    "weft_meta.actions": "Schema and shared metadata",
    "weft_meta.assistant_follows": "Schema and shared metadata",
    "weft_meta.assistant_reviews": "Schema and shared metadata",
    "weft_meta.contact_relation_types": "Schema and shared metadata",
    "weft_meta.contact_sources": "Schema and shared metadata",
    "weft_meta.contact_status_colours": "Schema and shared metadata",
    "weft_meta.contact_status_types": "Schema and shared metadata",
    "weft_meta.deal_stage_types": "Schema and shared metadata",
    "weft_meta.disk_budget": "Schema and shared metadata",
    "weft_meta.grant_companies": "Schema and shared metadata",
    "weft_meta.official_plugins": "Schema and shared metadata",
    "weft_meta.ready_contact_statuses": "Schema and shared metadata",
    "weft_meta.ready_deal_stages": "Schema and shared metadata",
    "weft_meta.ready_role_grants": "Schema and shared metadata",
    "weft_meta.ready_roles": "Schema and shared metadata",
    "weft_meta.resource_fields": "Schema and shared metadata",
    "weft_meta.resources": "Schema and shared metadata",
    "weft_meta.schema_migrations": "Schema and shared metadata",
  };
  // Inventory every relation, including indirect foreign keys, arbitrary
  // column names and free text or JSON with no declared relationship.
  const inventory = async () =>
    (
      await admin.query<{ store: string }>(`
    select n.nspname||'.'||c.relname as store
    from pg_class c join pg_namespace n on n.oid=c.relnamespace
    where n.nspname like 'weft%' and c.relkind in ('r','p','v','m','f')`)
    ).rows
      .map((row) => row.store)
      .sort();
  expect(await inventory()).toEqual(Object.keys(covered).sort());
  await admin.query("begin");
  try {
    await admin.query(`
      create table weft.probe_fk(person uuid references weft.contacts(id));
      create table weft.probe_subject(link uuid references weft.record_subjects(id));
      create table weft.probe_named(target_id uuid);
      create table weft.probe_json(payload jsonb);
      create table weft.probe_text(body text)`);
    expect((await inventory()).filter((name) => !Object.hasOwn(covered, name))).toEqual([
      "weft.probe_fk",
      "weft.probe_json",
      "weft.probe_named",
      "weft.probe_subject",
      "weft.probe_text",
    ]);
  } finally {
    await admin.query("rollback");
  }
});

it("exports merged rights by site and replays one held request before resolution", async () => {
  const { personRights, openRights, coreStores } = await import("../../src/rights.ts");
  const { replicateRights, replayRights } = await import("../../src/restore.ts");
  const { addContactNote } = await import("../../src/index.ts");
  const a = await createSite(business, company, owner, "First");
  const b = await createSite(business, company, owner, "Second");
  const survivor = await createContact(business, company, owner, {
    siteId: a,
    kind: "person",
    name: "Survivor",
  });
  const absorbed = await createContact(business, company, owner, {
    siteId: b,
    kind: "person",
    name: "Absorbed",
    phone: "1234567",
  });
  const bytes = Buffer.from("Synthetic original");
  const assetId = randomUUID();
  await admin.query(
    `with original as (
    insert into weft.private_assets(company_id,id,purpose,media_type,display_name,original,fingerprint)
    values ($1,$2,'operational','application/octet-stream','held.bin',$3,sha256($3)) returning id)
    insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
    select $1,'asset',id,$4,'sample','original',true from original`,
    [company, assetId, bytes, survivor],
  );
  await addContactNote(business, company, owner, absorbed, "Moved");
  await mergeContacts(business, company, owner, survivor, absorbed);
  const request = (op: "export" | "erase" | "resolve") =>
    personRights(business, company, owner, survivor, op);
  expect(await request("export")).toMatchObject({
    review: false,
    data: {
      originals: [{ bytes: bytes.toString("base64") }],
      merged: [{ name: "Absorbed" }],
      notes: ["Moved"],
      channels: [{ kind: "phone" }],
    },
  });
  expect(
    (
      await admin.query(
        "select actor_name,via from weft.audit_facts where target_id=$1 and action_id='core.asset.downloaded'",
        [survivor],
      )
    ).rows,
  ).toEqual([{ actor_name: owner.id, via: "web" }]);
  await setPersonSites(business, company, owner, owner.id, [a]);
  expect(await request("export")).toMatchObject({
    review: true,
    data: { merged: [], notes: [], channels: [] },
  });
  await setPersonSites(business, company, owner, owner.id, [a, b]);
  // The owner has not confirmed that this person has two contacts.
  for (let i = 0; i < 2; i++) expect(await request("erase")).toMatchObject({ review: true });
  expect(await openRights(business, company, sales)).toEqual([]);
  expect(await openRights(business, company, owner)).toEqual([
    { subject_id: survivor, modules: ["merge"], erasure: true, calendar_copies: 0, contacts: 2 },
  ]);
  const migrator = db.pool(MIGRATOR_ROLE);
  let snapshot: Awaited<
    ReturnType<import("../../src/restore.ts").RightsReplica["verifiedSnapshot"]>
  > = null;
  const replica: import("../../src/restore.ts").RightsReplica = {
    async replicate(_, entries) {
      snapshot = { entries, head: entries.length };
    },
    async verifiedSnapshot() {
      return snapshot;
    },
  };
  await replicateRights(migrator, company, replica);
  const decisions = async () =>
    (await replica.verifiedSnapshot(company))?.entries
      // Operation 11 only names a contact of the request before it.
      .filter((e) => e.subject === survivor && e.operation !== 11)
      .map((e) => e.operation);
  expect(await decisions()).toEqual([5]);
  // Everything from the first entry of this person on. The entries of other tests stay.
  const forgetJournal = () =>
    admin.query(
      `delete from weft.person_rights j where j.company_id=$2 and j.ordinal>=
        (select min(ordinal) from weft.person_rights where company_id=$2 and subject_id=$1)`,
      [survivor, company],
    );
  await forgetJournal();
  // Simulate an older backup with a still-live original.
  await admin.query("alter table weft.private_assets disable trigger immutable_original");
  try {
    await admin.query("update weft.private_assets set revoked_at=null where id=$1", [assetId]);
  } finally {
    await admin.query("alter table weft.private_assets enable trigger immutable_original");
  }
  expect(await issueAssetLink(business, company, owner, assetId)).toBeDefined();
  await replayRights(migrator, company, replica, coreStores, new Map());
  expect(await issueAssetLink(business, company, owner, assetId)).toBeUndefined();
  expect(await request("resolve")).toEqual({ review: true });
  await unmergeContacts(business, company, owner, survivor, absorbed);
  expect(await request("resolve")).toEqual({ review: false });
  expect(await openRights(business, company, owner)).toEqual([]);
  await replicateRights(migrator, company, replica);
  expect(await decisions()).toEqual([5, 1]);
  await forgetJournal();
  await admin.query("alter table weft.contacts disable trigger rights_guard");
  try {
    await admin.query("update weft.contacts set erased_at=null,name='Survivor' where id=$1", [
      survivor,
    ]);
  } finally {
    await admin.query("alter table weft.contacts enable trigger rights_guard");
  }
  // The backup predates the unmerge, even though its verified journal
  // includes the later resolution. Replaying twice must preserve the prefix.
  await mergeContacts(business, company, owner, survivor, absorbed);
  await replayRights(migrator, company, replica, coreStores, new Map());
  await replayRights(migrator, company, replica, coreStores, new Map());
  expect(await openRights(business, company, owner)).toEqual([
    { subject_id: survivor, modules: ["merge"], erasure: true, calendar_copies: 0, contacts: 2 },
  ]);
  expect(await request("erase")).toEqual({ review: true });
  await replicateRights(migrator, company, replica);
  expect(await decisions()).toEqual([5, 1]);
  await unmergeContacts(business, company, owner, survivor, absorbed);
  expect(await request("resolve")).toEqual({ review: false });
  expect(await openRights(business, company, owner)).toEqual([]);
  expect(await request("export")).toMatchObject({ data: { contact: { name: "—" } } });
});

it("erases calendar links and history without exposing private events or resurrecting a cancelled meeting", async () => {
  const { addContactActivity, personRights, installOfficialPlugin } = await import(
    "../../src/index.ts"
  );
  const { underErasureLock } = await import("./rights-lock.ts");
  const siteId = await createSite(business, company, owner, "Calendar privacy");
  const subject = await createContact(business, company, owner, {
    siteId,
    kind: "person",
    name: "Meeting",
  });
  await addContactActivity(business, company, owner, subject, {
    kind: "meeting",
    title: "Appointment",
    localTime: "2054-01-03T11:00",
    assignee: null,
  });
  const item = (await admin.query("select id from weft.activities where contact_id=$1", [subject]))
    .rows[0].id;
  await admin.query("begin");
  try {
    await admin.query("select set_config('weft.company_id',$1,true)", [company]);
    await admin.query("update weft.activities set calendar_cancelled=true where id=$1", [item]);
    await admin.query("commit");
  } finally {
    await admin.query("rollback");
  }
  await installOfficialPlugin(business, company, owner, "com.weft.google-calendar");
  const other = randomUUID();
  const links = {
    external: { item, etag: "private-tag", state: "retired", start: 100, end: 200 },
    unrelated: { item: other, start: 400, end: 500 },
  };
  const events = { unlinked: { summary: "Private title" } };
  await admin.query(
    "insert into weft.calendar_history(company_id,person,operation,item) values($1,$2,'cancel',$3),($1,$2,'move',$4),($1,$2,'disconnect',null)",
    [company, owner.id, item, other],
  );
  for (const key of ["connected", "disconnected"]) {
    await admin.query(
      "insert into weft.calendar_accounts(company_id,person,identity_hash,sealed,links,private_events) values($1,$2,$3,$4,$5,$6)",
      [company, owner.id, key, key === "connected" ? Buffer.from("fixture") : null, links, events],
    );
  }
  const probe = async () => {
    expect(
      (
        await admin.query(
          "select id from weft.calendar_accounts where person=$1 for update nowait",
          [owner.id],
        )
      ).rowCount,
    ).toBe(2);
  };
  await underErasureLock(
    admin,
    company,
    subject,
    () =>
      asViewer(business, company, owner, (c) =>
        c.query("select weft.calendar_web('view','{}',null)"),
      ),
    probe,
  );
  const tick = (version: string | null) =>
    withCompany(jobs, company, (c) =>
      c.query("select weft.calendar_job($1,null) snapshot", [version]),
    );
  const snapshot = (await underErasureLock(admin, company, subject, () => tick(null), probe))
    .rows[0].snapshot;
  expect(snapshot.version).toBeTruthy();
  const exported = await personRights(business, company, owner, subject, "export");
  expect(exported).toMatchObject({
    data: {
      activities: [
        {
          calendarCancelled: true,
          calendar: {
            history: [{ operation: "cancel" }],
            links: [
              { state: "retired", start: 100 },
              { state: "retired", start: 100 },
            ],
          },
        },
      ],
    },
  });
  expect(JSON.stringify(exported)).not.toMatch(
    /Private title|private-tag|unlinked|external|connected|fixture/,
  );
  const check = () => personRights(business, company, owner, subject, "check");
  expect(await check()).toEqual({ review: false });
  await admin.query("update weft.calendar_accounts set links=links || $1::jsonb where person=$2", [
    {
      sent: { item, start: 100, end: 200 },
      removed: { item, state: "confirm", remote: null },
      cancelled: { item, state: "conflict", remote: null },
      private: { item, external: true },
    },
    owner.id,
  ]);
  expect(await check()).toEqual({ review: false, calendarCopies: 2 });
  // A held request with its blocker cleared still needs explicit resolution.
  await admin.query(
    `insert into weft.person_rights(company_id,ordinal,operation,subject_id)
     select $1,coalesce(max(ordinal),0)+1,5,$2 from weft.person_rights where company_id=$1`,
    [company, subject],
  );
  expect(await personRights(business, company, owner, subject, "erase")).toEqual({
    review: true,
    calendarCopies: 2,
  });
  const { openRights } = await import("../../src/rights.ts");
  expect(await openRights(business, company, owner)).toContainEqual({
    subject_id: subject,
    erasure: true,
    modules: [],
    calendar_copies: 2,
    contacts: 1,
  });
  expect(await personRights(business, company, owner, subject, "resolve")).toEqual({
    review: false,
    calendarCopies: 2,
  });
  expect(await check()).toEqual({ review: false });
  expect((await tick(snapshot.version)).rows[0].snapshot).toBeNull();
  const rows = await admin.query(
    "update weft.calendar_accounts set private_events=$1 where person=$2 returning links,private_events,octet_length(erased_events[1]) n",
    [{ ...events, external: { summary: "Forgotten" } }, owner.id],
  );
  expect(rows.rowCount).toBe(2);
  for (const row of rows.rows)
    expect(row).toEqual({ links: { unrelated: links.unrelated }, private_events: events, n: 32 });
  expect(
    (
      await admin.query(
        "select operation from weft.calendar_history where person=$1 order by seq",
        [owner.id],
      )
    ).rows,
  ).toEqual([{ operation: "move" }, { operation: "disconnect" }]);
  expect((await admin.query("select from weft.activities where id=$1", [item])).rowCount).toBe(0);
});

it("serializes erasure against a second connection and removes task history", async () => {
  const { addContactActivity, changeContactTask, addContactNote, personRights } = await import(
    "../../src/index.ts"
  );
  const siteId = await createSite(business, company, owner, "Tasks");
  const subject = await createContact(business, company, owner, {
    siteId,
    kind: "person",
    name: "Task owner",
  });
  await addContactActivity(business, company, owner, subject, {
    kind: "task",
    title: "Old title",
    localTime: "2030-01-03T11:00",
    assignee: owner.id,
  });
  const task = (
    await admin.query("select id,revision from weft.activities where contact_id=$1", [subject])
  ).rows[0];
  await changeContactTask(business, company, owner, subject, {
    operation: "complete",
    task: task.id,
    revision: task.revision ?? task.id,
  });
  expect(await personRights(business, company, owner, subject, "export")).toMatchObject({
    data: { taskChanges: [{ title: "Old title" }] },
  });
  const { underErasureLock } = await import("./rights-lock.ts");
  for (const sql of ["select weft.sweep_audit_retention()", "select weft.sweep_task_snapshots()"]) {
    await underErasureLock(
      admin,
      company,
      subject,
      () => withCompany(jobs, company, (c) => c.query(sql)),
      async () => {
        expect(
          (
            await admin.query(
              "select id from weft.task_changes where contact_id=$1 for update nowait",
              [subject],
            )
          ).rowCount,
        ).toBe(1);
      },
    );
  }
  const write = () => addContactNote(business, company, owner, subject, "Late");
  let racing: Promise<unknown> | undefined;
  await asViewer(business, company, owner, async (c) => {
    await c.query("select weft.person_request($1,'erase')", [subject]);
    racing = write().catch((error: unknown) => error);
    await expect
      .poll(
        async () =>
          (
            await admin.query(
              "select count(*)::int n from pg_stat_activity where datname=current_database() and pg_backend_pid()<>pid and cardinality(pg_blocking_pids(pid))>0",
            )
          ).rows[0].n,
      )
      .toBeGreaterThan(0);
  });
  expect(await racing).toBeInstanceOf(Error);
  await expect(write()).rejects.toThrow();
  for (const table of ["task_changes", "notes", "activities"])
    expect(
      (await admin.query(`select from weft.${table} where contact_id=$1`, [subject])).rowCount,
    ).toBe(0);
  expect(
    (
      await admin.query(
        `select f.action_id,f.actor_name,b.id from weft.audit_facts f left join weft.audit_content b on b.fact_id=f.id where f.target_id=$1 and f.action_id like 'core.contact.data_%' order by f.action_id`,
        [subject],
      )
    ).rows,
  ).toEqual(
    ["erased", "exported"].map((op) => ({
      action_id: `core.contact.data_${op}`,
      actor_name: owner.id,
      id: null,
    })),
  );
});

it("exports after-sales and historical rights without disclosing other subjects", async () => {
  const { personRights } = await import("../../src/rights.ts");
  const site = await createSite(business, company, owner, "Service");
  const buyer = await createContact(business, company, owner, {
    siteId: site,
    kind: "person",
    name: "Buyer",
  });
  await admin.query(
    `insert into weft.after_sales(company_id,contact_id,site_id,kind,detail,state,history)
 values($1,$2,$3,'ticket','Check fit','open',jsonb_build_array(jsonb_build_object('state','open','author',$4::uuid)))`,
    [company, buyer, site, owner.id],
  );
  await admin.query(
    `with item as (
 insert into weft.sales_revisions(company_id,id,kind,number,revision,payload) values($1,gen_random_uuid(),'order','Sample',1,'{"authorId":"sample","purpose":"operational","document":{"title":"First"}}') returning id)
 insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
 select $1,'sales_revision',id,$2,'sample','order',false from item`,
    [company, buyer],
  );
  const result = await personRights(business, company, owner, buyer, "export");
  expect(result).toMatchObject({
    review: false,
    data: {
      salesRevisions: [{ document: { title: "First" } }],
      afterSales: [{ detail: "Check fit", history: [{ state: "open" }] }],
    },
  });
  expect(JSON.stringify(result)).not.toContain(owner.id);
  expect(await personRights(business, company, owner, buyer, "erase")).toEqual({ review: true });
});

it("serializes every guarded delete and evidence withdrawal before touching rows", async () => {
  const { underErasureLock } = await import("./rights-lock.ts");
  const { createContact, createSite } = await import("../../src/index.ts");
  const siteId = await createSite(business, company, owner, "Lock probes");
  const subject = await createContact(business, company, owner, {
    siteId,
    kind: "person",
    name: "Probe",
  });
  const statements = await admin.query<{
    sql: string;
  }>(`select format('delete from %s where false',tgrelid::regclass) as sql
    from pg_trigger where tgname='rights_lock' and (tgtype & 8)<>0`);
  expect(statements.rowCount).toBeGreaterThanOrEqual(19);
  const writer = await db.connect("admin");
  for (const sql of [
    ...statements.rows.map((row) => row.sql),
    "update weft.plugin_company_records set value=value where false",
  ]) {
    await underErasureLock(admin, company, subject, async () => {
      await writer.query("begin");
      try {
        await writer.query("select set_config('weft.company_id',$1,true)", [company]);
        await writer.query(sql);
      } finally {
        await writer.query("rollback");
      }
    });
  }
}, 15000);

it("rejects row locks before the team lock in guarded writers", async () => {
  const tables = await admin.query<{
    name: string;
  }>(`select c.relname as name from pg_trigger t join pg_class c on t.tgrelid=c.oid
 where t.tgname='rights_lock' and c.relnamespace='weft'::regnamespace`);
  const guarded = new Set(tables.rows.map((r) => r.name));
  // A cascade can request the team lock even when the caller never writes
  // a guarded table directly. Check the first statement of maintenance paths.
  const entries = [
    "sweep_plugins",
    "sweep_audit_retention",
    "file_prune_capabilities",
    "file_prune_uploads",
    "file_reap",
    "file_publish_hold",
    "file_publish",
    "file_abandon",
    "inbound_accept",
    "connector_response",
    "calendar_web",
    "calendar_job",
  ];
  const first = await admin.query(
    "select proname,prosrc from pg_proc where pronamespace='weft'::regnamespace and proname=any($1)",
    [entries],
  );
  expect(first.rowCount).toBe(entries.length);
  for (const entry of first.rows)
    expect(entry.prosrc, entry.proname).toMatch(/\bbegin\s+perform weft\.lock_team\(/i);
  expect(
    (
      await admin.query(
        "select tgrelid::regclass::text from pg_trigger where tgname='rights_lock' and tgrelid<>'weft.plugin_company_records'::regclass and (tgtype & 31)<>30",
      )
    ).rows,
  ).toEqual([]);
  const inverted = (body: string) => {
    const sql = body.toLowerCase().replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, "");
    const lock = sql.search(/\bfor\s+(?:no\s+key\s+|key\s+)?(?:update|share)\b/);
    if (lock < 0 || /weft\.(?:lock_team|team_effect|plugin_manager)\s*\(/.test(sql.slice(0, lock)))
      return false;
    // A lock within a single UPDATE statement follows the statement trigger.
    const later = sql.slice(sql.indexOf(";", lock) + 1);
    return [...later.matchAll(/\b(?:update|insert\s+into|delete\s+from)\s+weft\.(\w+)/g)].some(
      (match) => guarded.has(match[1] ?? ""),
    );
  };
  expect(
    inverted(
      "select * from weft.contacts for share; perform weft.lock_team(company); update weft.automation_rules set paused=true;",
    ),
  ).toBe(true);
  const routines = await admin.query<{ proname: string; prosrc: string }>(
    `select proname,prosrc from pg_proc where pronamespace='weft'::regnamespace`,
  );
  // Private anchor helpers run inside an already locked activity, service
  // or sequence mutation. They never acquire contact rows themselves.
  const anchors = new Set([
    "conversation_recalculate_anchor",
    "conversation_skip_expired",
    "conversation_stop_anchor",
  ]);
  expect(
    routines.rows
      .filter(
        ({ prosrc, proname }) =>
          inverted(prosrc) &&
          (!anchors.has(proname) ||
            /from\s+weft\.contacts\b[^;]*\bfor\s+(?:update|share)/i.test(prosrc)),
      )
      .map((r) => r.proname),
  ).toEqual([]);
});

it("records one consent answer and rejects stale links and declarations as evidence", {
  timeout: 180000,
}, async () => {
  const card = sampleConsentCard();
  const siteId = await createSite(business, company, owner, "Courses");
  await setPersonSites(business, company, owner, sales.id, [siteId]);
  const subject = await createContact(business, company, owner, {
    kind: "person",
    name: "Private sample",
    siteId,
  });
  const copy = card.data.consentRequests.suggestions;
  for (const invalid of [
    { illustration: ['M0 0" onclick="alert(1)'] },
    ...[{ d: 'M0 0" onclick="alert(1)' }, { tone: "url(test)" }, { width: 4 }, { opacity: -1 }].map(
      (change) => ({ illustration: { wide: [{ ...copy.illustration.wide[0], ...change }] } }),
    ),
    { version: "" },
    { self: { ...copy.self, question: "<script>" } },
    { parent: null },
    { soleParent: undefined },
  ]) {
    const bad = structuredClone(card);
    Object.assign(bad.data.consentRequests.suggestions, invalid);
    expect(checkManifestJson(JSON.stringify(bad)).ok).toBe(false);
  }
  expect(await installPlugin(business, company, owner, JSON.stringify(card))).toEqual({
    answer: "installed",
  });
  const options = async (id = subject) =>
    (await consentOptions(business, company, owner, id)).find((o) => o.pluginId === card.id);
  const plugin = (await options())?.plugin;
  if (!plugin) throw Error("missing question");
  const target = { plugin, subject, purpose: "suggestions" };
  const issue = async (
    review = false,
    channel: "link" | "tablet" | "message" | "cancel" = "link",
    id = subject,
  ) =>
    issueConsent(business, company, owner, {
      ...target,
      subject: id,
      channel,
      role: "self",
      review,
    });
  const token = async (...args: Parameters<typeof issue>) => {
    const value = await issue(...args);
    if (!value?.token) throw Error("missing request");
    return value.token;
  };
  const read = (key: string) => openConsent(business, company, key);
  const answer = (key: string, choice: "yes" | "no") =>
    answerConsent(business, company, key, { choice });
  await admin.query("select set_config('weft.company_id',$1,false)", [company]);
  const changeCard = async (version: string, patch: object) => {
    const updated = { ...copy, ...patch, version };
    await admin.query(
      "update weft.plugins set manifest=jsonb_set(manifest,'{data,consentRequests,suggestions}',$1::jsonb) where id=$2",
      [updated, plugin],
    );
  };
  // Direct database updates must enforce the same requirement as the schema.
  await expect(changeCard("incomplete", { soleParent: undefined })).rejects.toThrow(
    "invalid consent request",
  );
  const declared = structuredClone(card) as typeof card & {
    data: typeof card.data & {
      purposeErasure: {
        version: 1;
        records: { resource: string; purpose: string; erase: "none" | "record" | "parts" }[];
      };
      consentRequests: typeof card.data.consentRequests & {
        suggestions: typeof card.data.consentRequests.suggestions & {
          eraseOnDecline?: boolean;
        };
      };
    };
  };
  // A complete declaration accounts for every record type of the purpose.
  declared.data.purposeErasure = {
    version: 1,
    records: [
      { resource: "courses.proof", purpose: "suggestions", erase: "record" },
      { resource: "courses.state", purpose: "suggestions", erase: "record" },
    ],
  };
  declared.data.consentRequests.suggestions.eraseOnDecline = true;
  expect(checkManifestJson(JSON.stringify(declared)).ok).toBe(true);
  for (const invalid of [
    { eraseOnDecline: true },
    ...[
      "we'll delete them",
      "we’ll erase them",
      "i dati vengono cancellati",
      "procediamo alla cancellazione",
      "your data is deleted",
    ].map((no) => ({ self: { ...copy.self, no } })),
    {
      declared: {
        ...copy.declared,
        decline: "Se scegli No li cancelliamo e puoi comprare lo stesso.",
      },
    },
    { self: { ...copy.self, question: "{givenName}?" } },
    { parent: { ...copy.parent, question: "{givenName} {givenName}?" } },
    { guardian: { ...copy.guardian, detail: "{givenName}" } },
  ]) {
    const bad = structuredClone(card);
    Object.assign(bad.data.consentRequests.suggestions, invalid);
    expect(checkManifestJson(JSON.stringify(bad)).ok).toBe(false);
    await expect(changeCard("unsafe", invalid)).rejects.toThrow(/erasure|givenName/);
  }
  const oldTicket = await token();
  await admin.query("alter table weft.plugins disable trigger consent_pin");
  try {
    await changeCard("legacy", {
      declared: { ...copy.declared, decline: "Se scegli No li cancelliamo" },
    });
    await admin.query(
      "update weft.consent_requests r set card_hash=sha256(convert_to(p.manifest::text,'UTF8')) from weft.plugins p where r.plugin=p.id and p.id=$1",
      [plugin],
    );
  } finally {
    await admin.query("alter table weft.plugins enable trigger consent_pin");
  }
  expect(await read(oldTicket)).toBeNull();
  expect(await answer(oldTicket, "yes")).toBeNull();
  expect(await issue()).toBeNull();
  await changeCard("1", {});
  const replaced = await token();
  await changeCard("2", { self: { ...copy.self, question: "Different?" } });
  expect(await read(replaced)).toBeNull();
  await changeCard("1", {});
  expect(await declareHistoricalConsent(business, company, owner, target, "New contact")).toBe(
    false,
  );
  const first = await token();
  expect(await read(first)).toMatchObject({ text: copy.self, previous: null });
  expect(JSON.stringify(await read(first))).not.toContain(subject);
  expect(await openConsent(business, other, first)).toBeNull();
  expect(await read("x".repeat(43))).toBeNull();
  expect(await consentOptions(business, company, sales, subject)).toEqual([]);
  const saved = await admin.query("select token_hash from weft.consent_requests where subject=$1", [
    subject,
  ]);
  expect(saved.rows[0].token_hash).toEqual(createHash("sha256").update(first).digest());
  expect(await issue(false, "cancel")).toEqual({ cancelled: true });
  expect(await read(first)).toBeNull();
  const stale = await token();
  await admin.query("update weft.consent_requests set expires_at=now() where subject=$1", [
    subject,
  ]);
  // A concurrent lock makes the expired ticket invisible to SKIP LOCKED cleanup.
  await admin.query("begin");
  try {
    await admin.query("select from weft.consent_requests where subject=$1 for update", [subject]);
    const expired = answer(stale, "yes");
    const watcher = await db.connect("admin");
    await expect
      .poll(
        async () =>
          (
            await watcher.query(
              "select count(*)::int n from pg_stat_activity where datname=current_database() and wait_event_type='Lock' and query like 'select weft.consent_answer%'",
            )
          ).rows[0].n,
      )
      .toBe(1);
    await admin.query("commit");
    expect(await expired).toBeNull();
  } finally {
    await admin.query("rollback");
  }
  expect(await answer(stale, "yes")).toBeNull();
  const stored = async (id = subject) =>
    (
      await admin.query(
        "select *,extract(epoch from expires_at-clock_timestamp())::integer as remaining from weft.consent_requests where subject=$1",
        [id],
      )
    ).rows[0];
  expect(await stored()).toBeUndefined();
  await token();
  const expire = async () =>
    admin.query("update weft.consent_requests set expires_at=now() where subject=$1", [subject]);
  await expire();
  await sweepPlugins(jobs, company);
  expect(await stored()).toBeUndefined();
  const current = await token(false, "tablet");
  expect((await stored()).remaining).toBeLessThanOrEqual(600);
  expect((await stored()).remaining).toBeGreaterThan(550);
  const contender = await db.connect("admin");
  await admin.query("begin");
  try {
    await admin.query("select weft.consent_answer($1,null,null,null)", [
      createHash("sha256").update(current).digest(),
    ]);
    for (const sql of [
      "select from weft.consent_requests where subject=$1",
      "select from weft.contacts where id=$1",
    ]) {
      await expect(contender.query(sql + " for update nowait", [subject])).rejects.toMatchObject({
        code: "55P03",
      });
    }
  } finally {
    await admin.query("rollback");
  }
  await admin.query("update weft_auth.users set deactivated_at=now() where id=$1", [owner.id]);
  expect(await read(current)).toBeNull();
  await admin.query("update weft_auth.users set deactivated_at=null where id=$1", [owner.id]);
  await admin.query(
    "alter table weft.consent_receipts add constraint test_abort check(false) not valid",
  );
  await expect(answer(current, "yes")).rejects.toThrow("test_abort");
  expect((await options())?.status).toBe("none");
  await admin.query("alter table weft.consent_receipts drop constraint test_abort");
  await admin.query("begin");
  await admin.query("select from weft.contacts where id=$1 for update", [subject]);
  const race = Promise.all([answer(current, "yes"), answer(current, "yes")]);
  try {
    await expect
      .poll(
        async () =>
          (
            await contender.query(
              "select count(*)::int n from pg_stat_activity where datname=current_database() and wait_event_type='Lock' and query like 'select weft.consent_answer%'",
            )
          ).rows[0].n,
      )
      .toBe(2);
  } finally {
    await admin.query("commit");
  }
  const answers = await race;
  expect(answers.filter(Boolean)).toHaveLength(1);
  expect(await read(current)).toBeNull();
  const choiceDate = expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/);
  expect(answers.find(Boolean)).toEqual({ tablet: true, confirmation: copy.self.yes, choiceDate });
  expect(await stored()).toBeUndefined();
  const personal = await token(true);
  const deadline = (await stored()).expires_at;
  const review = (await answer(personal, "yes"))?.review;
  expect((await stored()).expires_at).toEqual(deadline);
  if (!review) throw Error("missing review");
  expect(await read(review)).toMatchObject({ previous: "yes" });
  const receipts = async (id = subject) =>
    (await admin.query("select * from weft.consent_receipts where subject=$1", [id])).rows;
  expect(await receipts()).toHaveLength(1);
  const [row] = await receipts();
  expect(row.digest).toEqual(createHash("sha256").update(row.body).digest());
  expect(JSON.parse(row.body.toString())).toMatchObject({
    answer: "yes",
    text: copy.self,
    version: "1",
    channel: "tablet",
    subject,
    role: "self",
    site: siteId,
    operator: owner.id,
  });
  expect(row.service_confirmation).toBe("disabled");
  expect(await consentFile(business, company, owner, row.id)).toEqual(row.body);
  expect(await consentFile(business, company, sales, row.id)).toBeNull();
  expect((await options())?.receipt?.sha256).toBe(row.digest.toString("hex"));
  await admin.query("select set_config('weft.company_id',$1,false)", [company]);
  const valid = async (record: typeof row, id = subject) =>
    (
      await admin.query("select weft.valid_evidence($1,'suggestions',$2) valid", [
        id,
        { proof: record.proof, state: record.state, version: 1, proofVersion: 1 },
      ])
    ).rows[0].valid;
  expect(await valid(row)).toBe(true);
  expect(await answer(review, "no")).toEqual({ confirmation: copy.self.no, choiceDate });
  expect(await valid(row)).toBe(false);
  expect((await receipts())[0].service_confirmation).toBe("cancelled");
  expect((await options())?.status).toBe("revoked");
  expect(await issue()).toBeNull();
  expect(
    (
      await admin.query(
        "select from weft.audit_facts where action_id='core.consent.revoked' and target_id=$1",
        [subject],
      )
    ).rowCount,
  ).toBe(1);
  const invitation = await issue(true, "message");
  const message = invitation?.requestId;
  if (!message) throw Error("missing message request id");
  expect(invitation).toEqual({ requestId: (await stored()).id });
  expect(await read(message)).toBeNull();
  expect(
    (
      await admin.query("select weft.consent_answer($1,true,null,null) result", [
        (await stored()).token_hash,
      ])
    ).rows[0].result,
  ).toBeNull();
  expect(await answer(message, "yes")).toBeNull();
  expect(
    await answerConsent(business, company, message, { messageId: "in-1", reply: "SÌ" }),
  ).toEqual({ confirmation: copy.self.yes });
  expect((await options())?.status).toBe("yes");
  expect(await valid(row)).toBe(false);
  expect(
    (await admin.query("select from weft.consent_refusals where subject=$1", [subject])).rowCount,
  ).toBe(0);
  await expect(
    admin.query(
      "update weft.plugins set manifest=jsonb_set(manifest,'{data,consentRequests,suggestions,self,question}',to_jsonb('changed'::text)) where id=$1",
      [plugin],
    ),
  ).rejects.toThrow("consent version reused");
  const moved = await token(true);
  const second = await createSite(business, company, owner, "Courses South");
  await admin.query("update weft.contacts set site_id=$1 where id=$2", [second, subject]);
  expect(await read(moved)).toBeNull();
  const child = await createContact(business, company, owner, {
    kind: "person",
    name: "Alex Private",
    siteId,
  });
  const minor = (
    role: "parent" | "soleParent" | "guardian" = "parent",
    actor = owner,
    review = false,
    channel: "qr" | "message" = "qr",
  ) =>
    issueConsent(business, company, actor, {
      ...target,
      subject: child,
      role,
      birth: new Date().getFullYear() - 10 + "-02-01",
      channel,
      responder: subject,
      review,
    });
  expect(await minor()).toBeNull();
  await admin.query(
    "insert into weft.contact_relations(company_id,first_id,second_id,type) values($1,least($2::uuid,$3::uuid),greatest($2,$3),'family')",
    [company, child, subject],
  );
  const sole = (await minor("soleParent"))?.token ?? "";
  expect((await read(sole))?.text).toEqual({
    ...copy.soleParent,
    question: "Alex · " + copy.soleParent.question,
  });
  // A surname change invalidates an issued link even when the displayed word stays the same.
  await admin.query("update weft.contacts set name='Alex Example' where id=$1", [child]);
  expect(await read(sole)).toBeNull();
  await publishContactFields(
    business,
    company,
    owner,
    JSON.stringify({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: { given_name: { type: "string" } },
      additionalProperties: false,
    }),
    "team",
  );
  const field = (await readContactCustomFields(business, company, owner, child))?.fields.find(
    (f) => f.key === "given_name",
  );
  if (!field) throw Error("missing given name");
  const setGiven = (name: string | null) =>
    setContactCustomValue(
      business,
      company,
      owner,
      child,
      field.id,
      field.access,
      name && JSON.stringify(name),
    );
  await setGiven("Maria Chiara");
  const compound = (await minor("soleParent"))?.token ?? "";
  expect((await read(compound))?.text.question).toBe("Maria Chiara · " + copy.soleParent.question);
  // The message adapter sees the published wording without either form of the child's name.
  const parentMessage = (await minor("parent", owner, false, "message"))?.requestId;
  if (!parentMessage) throw Error("missing parent message request");
  const preview = await admin.query(
    "select weft.consent_answer($1,null,'in-2',null)->'text' as copy",
    [createHash("sha256").update(parentMessage).digest()],
  );
  expect(preview.rows[0].copy).toEqual(copy.parent);
  const guardian = (await minor("guardian"))?.token ?? "";
  expect((await read(guardian))?.text).toEqual(copy.guardian);
  const edited = (await minor())?.token ?? "";
  expect((await read(edited))?.text.question).toBe("Maria Chiara · " + copy.parent.question);
  await setGiven(null);
  expect(await answer(edited, "yes")).toBeNull();
  await changeCard("3", { guardian: undefined });
  expect(await minor("guardian")).toBeNull();
  await changeCard("1", {});
  const assign = async (id: string, user: string) =>
    admin.query("update weft.contacts set assignee=$1 where id=$2", [user, id]);
  await setPersonSites(business, company, owner, sales.id, [siteId, second]);
  await setGiven("Maria Chiara");
  await assign(child, sales.id);
  await assign(subject, sales.id);
  const givenForSales = async () =>
    (
      await admin.query(
        "select weft.consent_given_name($1,c) as given from weft.contacts c where c.id=$2",
        [sales.id, child],
      )
    ).rows[0].given;
  expect(await givenForSales()).toBe("Maria Chiara");
  await admin.query("begin");
  try {
    await admin.query(
      `update weft.role_grants g set fields=array_remove(g.fields,'custom_fields')
        from weft.roles r where r.id=g.role_id and r.company_id=$1 and r.ready_key='sales'
          and g.resource='contact' and g.operation='read'`,
      [company],
    );
    expect(await givenForSales()).toBe("Alex");
  } finally {
    await admin.query("rollback");
  }
  expect(await minor("guardian", sales)).toBeNull();
  // Simulate an already-issued ticket for a role without a name prefix. Keep
  // its text digest valid so the role and age guards are tested independently.
  const simulateRole = (role: "self" | "guardian") =>
    admin.query(
      `update weft.consent_requests r set role=$2,card_hash=sha256(convert_to(p.manifest::text,'UTF8'))
         from weft.plugins p where r.subject=$1 and p.id=r.plugin and p.company_id=r.company_id`,
      [child, role],
    );
  const staleGuardian = (await minor("parent", sales))?.token ?? "";
  await simulateRole("guardian");
  expect(await read(staleGuardian)).toBeNull();
  const lost = (await minor("parent", sales))?.token ?? "";
  expect(await read(lost)).not.toBeNull();
  await setPersonSites(business, company, owner, sales.id, [second]);
  expect(await read(lost)).toBeNull();
  await setPersonSites(business, company, owner, sales.id, [siteId, second]);
  await assign(child, owner.id);
  await assign(subject, owner.id);
  await setGiven(null);
  const family = (await minor())?.token ?? "";
  await admin.query(
    "update weft.contact_relations set revision=gen_random_uuid() where first_id=$1 or second_id=$1",
    [child],
  );
  expect(await read(family)).toBeNull();
  const parent = (await minor())?.token ?? "";
  expect(await read(parent)).toMatchObject({
    text: { ...copy.parent, question: "Alex · " + copy.parent.question },
  });
  await admin.query("update weft.consent_requests set majority=current_date where subject=$1", [
    child,
  ]);
  expect(await answer(parent, "yes")).toBeNull();
  await setGiven("Maria Chiara");
  const named = { question: "Le preferenze di {givenName}?" };
  await changeCard("named", {
    parent: { ...copy.parent, ...named },
    soleParent: { ...copy.soleParent, ...named },
    guardian: { ...copy.guardian, ...named },
  });
  for (const role of ["soleParent", "guardian", "parent"] as const) {
    const ticket = (await minor(role))?.token ?? "";
    expect((await read(ticket))?.text.question).toBe("Le preferenze di Maria Chiara?");
  }
  expect(await minor("parent", owner, false, "message")).toBeNull();
  const parentTicket = (await minor())?.token ?? "";
  const parentReview = (await answer(parentTicket, "yes"))?.review ?? "";
  expect(await issue(true, "link", child)).toBeNull();
  await simulateRole("self");
  expect(await read(parentReview)).toBeNull();
  const [minorProof] = await receipts(child);
  expect(await valid(minorProof, child)).toBe(true);
  const hold = async (id: string, operation = 5) =>
    admin.query(
      "insert into weft.person_rights(company_id,ordinal,operation,subject_id) select $1,coalesce(max(ordinal),0)+1,$2,$3 from weft.person_rights where company_id=$1",
      [company, operation, id],
    );
  const releaseHold = async (id: string) =>
    admin.query("delete from weft.person_rights where subject_id=$1", [id]);
  const childContext: PluginContextTarget = {
    companyId: company,
    actor: owner,
    pluginId: card.id,
    targetId: child,
    operation: "core.plugin.records@1",
  };
  const childToken = await needToken(childContext);
  const childStatus = () => liveConsent(business, childContext, childToken, "suggestions");
  const directStatus = async (id: string) =>
    (
      await admin.query(
        "select weft.consent_status($1,p,'suggestions') status from weft.plugins p where id=$2",
        [id, plugin],
      )
    ).rows[0].status;
  const closeLink = async (record: string, closed: boolean) =>
    admin.query(
      "update weft.record_subjects set ended_at=case when $2 then now() end where record_id=$1 and kind='plugin'",
      [record, closed],
    );
  expect(await childStatus()).toBe("yes");
  for (const person of [subject, child]) {
    for (const operation of [1, 5]) {
      await hold(person, operation);
      expect(await directStatus(child)).toBe("none");
      expect(await childStatus()).toBeNull();
      expect(
        await internalDeclaration(business, childContext, childToken, "suggestions"),
      ).toBeNull();
      expect(await options(child)).toBeUndefined();
      expect(
        (
          await admin.query("select weft.history_status($1,$2,'suggestions') status", [
            child,
            plugin,
          ])
        ).rows[0].status,
      ).toBeNull();
      await releaseHold(person);
      expect(await childStatus()).toBe("yes");
    }
  }
  await closeLink(minorProof.proof, true);
  expect(await childStatus()).toBe("none");
  await closeLink(minorProof.proof, false);
  expect(JSON.parse(minorProof.body.toString()).text.question).toBe(
    "Le preferenze di Maria Chiara?",
  );
  await changeCard("1", {});
  await assign(subject, sales.id);
  expect(await consentFile(business, company, sales, minorProof.id)).toEqual(minorProof.body);
  expect(await valid(minorProof, subject)).toBe(false);
  const linkForSales = async () =>
    (await admin.query("select weft.company_link($1,$2,false) as id", [sales.id, minorProof.proof]))
      .rows[0].id;
  expect(await linkForSales()).toBe(subject);
  await setPersonSites(business, company, owner, sales.id, [second]);
  expect(await linkForSales()).toBeNull();
  expect(await consentFile(business, company, sales, minorProof.id)).toBeNull();
  await setPersonSites(business, company, owner, sales.id, [siteId, second]);
  expect(await linkForSales()).toBe(subject);
  await setPersonSites(business, company, owner, sales.id, [siteId]);
  expect(await linkForSales()).toBeNull();
  expect(await consentFile(business, company, sales, minorProof.id)).toBeNull();
  // Even an otherwise valid path through the child cannot bypass the responder's site.
  await assign(child, sales.id);
  expect(await linkForSales()).toBeNull();
  expect(await consentFile(business, company, sales, minorProof.id)).toBeNull();
  await setPersonSites(business, company, owner, sales.id, [siteId, second]);
  expect(await linkForSales()).toBe(child);
  await assign(child, owner.id);
  await assign(subject, owner.id);

  // A shared receipt requires review. Resolve cannot bypass that hold. Roll back
  // each isolated request to show that only the hold blocked this valid proof.
  const active = (await minor("parent", owner, true))?.token ?? "";
  expect(await read(active)).not.toBeNull();
  for (const person of [subject, child]) {
    expect(await valid(minorProof, child)).toBe(true);
    await admin.query("begin");
    try {
      await admin.query("select weft.prove_session($1)", [owner.credential.session]);
      const request = async (op: string) =>
        (await admin.query("select weft.person_request($1,$2) result", [person, op])).rows[0]
          .result;
      expect(await request("erase")).toMatchObject({ review: true });
      expect(await valid(minorProof, child)).toBe(false);
      expect(await receipts(child)).toHaveLength(1);
      expect(await request("resolve")).toMatchObject({ review: true });
      expect(await valid(minorProof, child)).toBe(false);
      expect(
        (await admin.query("select from weft.consent_requests where subject=$1", [child])).rowCount,
      ).toBe(0);
    } finally {
      await admin.query("rollback");
    }
    expect(await valid(minorProof, child)).toBe(true);
    expect(await read(active)).not.toBeNull();
  }
  await admin.query("update weft.consent_receipts set majority=current_date where subject=$1", [
    child,
  ]);
  expect(await valid(minorProof, child)).toBe(false);
  expect((await options(child))?.status).toBe("renew");

  expect((await read(await token(false, "link", child)))?.text).toEqual(copy.renew);
  const history = await openImportSession(business, company, owner, {
    source: "courses",
    adapterKind: "contacts",
    batchKey: "batch",
  });
  const imported = await importContact(business, company, owner, history, {
    sourceKey: "1",
    sourceTable: "contacts",
    kind: "person",
    name: "Imported",
    siteId,
    createdById: owner.id,
    assigneeId: owner.id,
  });
  const legacy = imported.targetId;
  if (!legacy) throw Error("missing imported person");
  const another = async (key: string) => {
    const person = await importContact(business, company, owner, history, {
      sourceKey: key,
      sourceTable: "contacts",
      kind: "person",
      name: "Imported " + key,
      siteId,
      createdById: owner.id,
      assigneeId: owner.id,
    });
    if (!person.targetId) throw Error("missing subject");

    return person.targetId;
  };
  const agreed = await another("2");
  const withdrawn = await another("3");
  const shared = await another("shared");
  const excluded = await another("excluded");
  const dependent = await another("dependent");
  const absorbed = await another("absorbed");
  const closed = await another("closed");
  const reopened = await another("reopened");
  const manualHold = await another("manual-hold");
  const revokedHold = await another("revoked-hold");
  const ward = await another("ward");
  const wardCard = await another("ward-card");
  const grown = await another("grown");
  const renewOnly = await another("renew-only");
  const guarded = await another("guarded");
  const soleWard = await another("sole-ward");
  const siblingA = await another("sibling-a");
  const siblingB = await another("sibling-b");
  const mergeYes = await another("merge-yes");
  const mergeNo = await another("merge-no");
  const mergeYesAbsorbed = await another("merge-yes-absorbed");
  const mergeNoSurvivor = await another("merge-no-survivor");
  const mergeCleanA = await another("merge-clean-a");
  const mergeCleanB = await another("merge-clean-b");
  const pluginRevoke = await another("plugin-revoke");
  const eraseHold = await another("erase-hold");
  const parentShift = await another("parent-shift");
  const soleShift = await another("sole-shift");
  const chainYesA = await another("chain-yes-a");
  const chainYesB = await another("chain-yes-b");
  const chainYesC = await another("chain-yes-c");
  const k4Survivor = await another("k4-survivor");
  const k4Absorbed = await another("k4-absorbed");
  const r5OpenA = await another("r5-open-a");
  const r5NoA = await another("r5-no-a");
  const r5OpenB = await another("r5-open-b");
  const r5NoB = await another("r5-no-b");
  const r5OpenC = await another("r5-open-c");
  const r5MidC = await another("r5-mid-c");
  const r5NoC = await another("r5-no-c");
  const r5MergedSurvivor = await another("r5-merged-survivor");
  const r5MergedAbsorbed = await another("r5-merged-absorbed");
  const r5WithdrawSurvivor = await another("r5-withdraw-survivor");
  const r5WithdrawAbsorbed = await another("r5-withdraw-absorbed");
  const r5DeclareA = await another("r5-declare-a");
  const r5DeclareB = await another("r5-declare-b");
  const r5RaceA = await another("r5-race-a");
  const r5RaceB = await another("r5-race-b");
  const r5ImportA = await another("r5-import-a");
  const r5ImportB = await another("r5-import-b");
  const r6DisOpen = await another("r6-dis-open");
  const r6DisNo = await another("r6-dis-no");
  const r6SepOpen = await another("r6-sep-open");
  const r6SepNo = await another("r6-sep-no");
  const r6PurpOpen = await another("r6-purp-open");
  const r6PurpNo = await another("r6-purp-no");
  const r6YesDis = await another("r6-yes-dis");
  const r6YesDisNo = await another("r6-yes-dis-no");
  const r6YesSep = await another("r6-yes-sep");
  const r6YesSepNo = await another("r6-yes-sep-no");
  const r6YesPurp = await another("r6-yes-purp");
  const r6YesPurpNo = await another("r6-yes-purp-no");
  const r6RootSurvivor = await another("r6-root-survivor");
  const r6RootAbsorbed = await another("r6-root-absorbed");
  const r6Carry = await another("r6-carry");
  const r6CarryNo = await another("r6-carry-no");
  const r6SpreadOpen = await another("r6-spread-open");
  const r6SpreadYes = await another("r6-spread-yes");
  const r6PastA = await another("r6-past-a");
  const r6PastB = await another("r6-past-b");
  const r6LiveA = await another("r6-live-a");
  const r6LiveB = await another("r6-live-b");
  const r6Lock = await another("r6-lock");
  const r6LockNo = await another("r6-lock-no");
  const r6RevDisYes = await another("r6-rev-dis-yes");
  const r6RevDisLive = await another("r6-rev-dis-live");
  const r6RevPurpYes = await another("r6-rev-purp-yes");
  const r6RevPurpLive = await another("r6-rev-purp-live");
  const soleAlready = await another("sole-already");
  const roster = [
    legacy,
    agreed,
    withdrawn,
    shared,
    dependent,
    absorbed,
    closed,
    reopened,
    manualHold,
    revokedHold,
    ward,
    wardCard,
    grown,
    renewOnly,
    guarded,
    soleWard,
    siblingA,
    siblingB,
    mergeYes,
    mergeNo,
    mergeYesAbsorbed,
    mergeNoSurvivor,
    mergeCleanA,
    mergeCleanB,
    pluginRevoke,
    eraseHold,
    parentShift,
    soleShift,
    chainYesA,
    chainYesB,
    chainYesC,
    k4Survivor,
    k4Absorbed,
    r5OpenA,
    r5NoA,
    r5OpenB,
    r5NoB,
    r5OpenC,
    r5MidC,
    r5NoC,
    r5MergedSurvivor,
    r5MergedAbsorbed,
    r5WithdrawSurvivor,
    r5WithdrawAbsorbed,
    r5DeclareA,
    r5DeclareB,
    r5RaceA,
    r5RaceB,
    r5ImportA,
    r5ImportB,
    r6DisOpen,
    r6DisNo,
    r6SepOpen,
    r6SepNo,
    r6PurpOpen,
    r6PurpNo,
    r6YesDis,
    r6YesDisNo,
    r6YesSep,
    r6YesSepNo,
    r6YesPurp,
    r6YesPurpNo,
    r6RootSurvivor,
    r6RootAbsorbed,
    r6Carry,
    r6CarryNo,
    r6SpreadOpen,
    r6SpreadYes,
    r6PastA,
    r6PastB,
    r6LiveA,
    r6LiveB,
    r6Lock,
    r6LockNo,
    r6RevDisYes,
    r6RevDisLive,
    r6RevPurpYes,
    r6RevPurpLive,
    soleAlready,
  ].sort();
  const seal = (subjects: string[]) => ({
    subjects,
    sha256: createHash("sha256")
      .update([...new Set(subjects)].sort().join(","))
      .digest("hex"),
  });
  const eligible = seal([...roster].reverse());
  const declare = (id: string, actor = owner, list = eligible) =>
    declareHistoricalConsent(
      business,
      company,
      actor,
      { ...target, subject: id },
      "Historical record",
      history,
      list,
    );
  await expect(declare(legacy, sales)).rejects.toThrow();
  expect(await declare(subject)).toBe(false);
  await assign(legacy, sales.id);
  await expect(
    declareHistoricalConsent(business, company, sales, { ...target, subject: legacy }, "History"),
  ).rejects.toThrow();
  await assign(legacy, owner.id);
  const before = await token(false, "link", legacy);
  expect(
    await declareHistoricalConsent(
      business,
      company,
      owner,
      { ...target, subject: legacy },
      "History",
      history,
    ),
  ).toBe(false);
  expect(await declare(legacy, owner, { ...eligible, sha256: "0".repeat(64) })).toBe(false);
  expect(
    (
      await admin.query("select consent_digest from weft.import_sessions where id=$1", [
        history.sessionId,
      ])
    ).rows[0].consent_digest,
  ).toBeNull();
  expect(await declare(legacy, owner, seal([...roster, subject]))).toBe(false);
  expect(await declare(legacy)).toBe(eligible.sha256);
  expect(
    await declareHistoricalConsent(
      business,
      company,
      owner,
      { ...target, subject: excluded },
      "History",
      history,
    ),
  ).toBe(false);
  expect(await declare(excluded)).toBe(false);
  expect(await declare(excluded, owner, seal([...roster, excluded]))).toBe(false);
  expect(await declare(await another("late"))).toBe(false);

  expect(
    (
      await admin.query(
        "select consent_subjects,consent_digest from weft.import_sessions where id=$1",
        [history.sessionId],
      )
    ).rows,
  ).toEqual([
    {
      consent_subjects: roster,
      consent_digest: createHash("sha256").update(roster.join(",")).digest(),
    },
  ]);
  expect(
    await declareHistoricalConsent(
      business,
      company,
      owner,
      { ...target, subject: agreed },
      "History",
    ),
  ).toBe(false);
  expect(await read(before)).toBeNull();
  await changeCard("4", { internalDeclaration: false });
  expect((await options(legacy))?.status).toBe("none");
  await changeCard("1", {});
  expect((await read(await token(false, "link", legacy)))?.text).toEqual(copy.declared);
  expect((await options(legacy))?.status).toBe("declared");
  const display: PluginContextTarget = {
    companyId: company,
    actor: owner,
    pluginId: card.id,
    targetId: legacy,
    operation: "core.plugin.records@1",
  };
  const contextToken = await needToken(display);
  const flag = (target = display, purpose = "suggestions") =>
    internalDeclaration(business, target, contextToken, purpose);
  expect(await flag()).toBe(true);
  expect(await liveConsent(business, display, contextToken, "suggestions")).toBe("declared");
  const otherStatus = (id: string) =>
    liveConsent(business, display, contextToken, "suggestions", undefined, id);
  // A context answers for its own contact only, also when the person may read the other one.
  expect(await otherStatus(legacy)).toBe("declared");
  expect(await otherStatus(child)).toBeNull();
  const caller = { ...display, pluginId: "com.example.courses-caller" };
  expect(
    await installPlugin(business, company, owner, JSON.stringify({ ...card, id: caller.pluginId })),
  ).toEqual({ answer: "installed" });
  const delegated = await needToken(display, {
    pluginId: caller.pluginId,
    token: await needToken(caller),
  });
  expect(await internalDeclaration(business, display, delegated, "suggestions")).toBeNull();
  expect(await flag(display, "other")).toBeNull();
  expect(await flag({ ...display, targetId: subject })).toBeNull();
  expect(
    await flag({
      ...display,
      actor: { ...owner, credential: { kind: "assistant", token: contextToken } },
    }),
  ).toBeNull();
  expect(await flag({ ...display, actor: sales })).toBeNull();
  expect(await receipts(legacy)).toEqual([]);
  expect(await valid(row, legacy)).toBe(false);
  expect(
    (
      await admin.query(
        "select from weft.audit_facts where action_id='core.consent.declared' and target_id=$1",
        [legacy],
      )
    ).rowCount,
  ).toBe(1);
  // Inventory the live SQL entry points. A new caller needs an explicit review.
  const surfaces =
    await admin.query(`select proname from pg_proc where pronamespace='weft'::regnamespace
    and prosrc ~ 'weft[.](internal_asset|history_status|asset_authorized|asset_view_chunk|contact_private_assets|asset_download|asset_chunk|consent_live)[(]'
    order by proname`);
  expect(surfaces.rows.map((row) => row.proname)).toEqual([
    "asset_authorized",
    "asset_chunk",
    "asset_download",
    "asset_link",
    "asset_view_chunk",
    "consent_history",
    "consent_options",
    "contact_private_assets",
    // 0121: flow sources and printed sheets apply the 0119 history rule. 0124
    // wraps both to also close a value whose owner nobody can tell.
    "flow_source_before_purpose",
    "import_original",
    // 0131: the state of one purpose, for the contact of an interactive call.
    "interactive_consent",
    // 0131: the same contact, inside the final check. No role of the application may call it.
    "interactive_live",
    // The start of an interactive call: a consent that is not live, or that a decision
    // holds back, only takes the proof away. The state itself is not in the answer.
    "interactive_start",
    "internal_asset",
    // Document history only lists operational originals after checking download and revision access.
    "sales_originals",
    "sheet_open_payload_before_purpose",
    "trace_original",
  ]);
  expect(await liveConsent(business, display, delegated, "suggestions")).toBeNull();
  expect(
    await liveConsent(business, { ...display, targetId: subject }, contextToken, "suggestions"),
  ).toBeNull();
  expect(
    await liveConsent(
      business,
      { ...display, actor: { ...owner, credential: { kind: "assistant", token: contextToken } } },
      contextToken,
      "suggestions",
    ),
  ).toBeNull();
  const status = async (targetId: string) => {
    const context = { ...display, targetId };
    const key = await needToken(context);
    try {
      return await liveConsent(business, context, key, "suggestions");
    } finally {
      await releasePluginContext(business, context, key);
    }
  };
  const historyFlag = async (targetId: string) => {
    const context = { ...display, targetId };
    const key = await needToken(context);
    try {
      return await declaredHistory(business, context, key, "suggestions");
    } finally {
      await releasePluginContext(business, context, key);
    }
  };
  const historyClosed = { declaredYesAt: null, declarationOpen: false };
  const historyOpen = { declaredYesAt: null, declarationOpen: true };
  expect(await historyFlag(legacy)).toEqual(historyOpen);
  expect(await status(agreed)).toBe("none");
  const firstRefusal = await another("refusal");
  await answer(await token(false, "link", firstRefusal), "no");
  expect(await status(firstRefusal)).toBe("no");
  expect(await status(child)).toBe("renew");
  expect(
    await declareHistoricalConsent(
      business,
      company,
      owner,
      { ...target, subject: agreed },
      "History",
      history,
    ),
  ).toBe(eligible.sha256);
  expect(await declare(withdrawn)).toBe(eligible.sha256);
  expect(await declare(shared)).toBe(eligible.sha256);
  expect(await declare(absorbed)).toBe(eligible.sha256);
  const linkFamily = async (responder: string) => {
    await admin.query(
      "insert into weft.contact_relations(company_id,first_id,second_id,type) values($1,least($2::uuid,$3::uuid),greatest($2,$3),'family')",
      [company, dependent, responder],
    );
  };
  await linkFamily(excluded);
  await linkFamily(firstRefusal);
  const requestFor = (responder: string, review = false) =>
    issueConsent(business, company, owner, {
      ...target,
      subject: dependent,
      role: "parent",
      birth: new Date().getFullYear() - 10 + "-02-01",
      channel: "qr",
      responder,
      review,
    });
  const initial = (await requestFor(excluded))?.token;
  if (!initial) throw Error("missing family request");
  expect(await answer(initial, "yes")).not.toBeNull();
  const reviewByOther = (await requestFor(firstRefusal, true))?.token;
  if (!reviewByOther) throw Error("missing review");
  await hold(excluded);
  expect(await directStatus(dependent)).toBe("none");
  expect(await declare(dependent)).toBe(false);
  expect(await requestFor(firstRefusal)).toBeNull();
  await releaseHold(excluded);
  expect(await status(dependent)).toBe("yes");
  expect(await read(reviewByOther)).not.toBeNull();
  const [familyProof] = await receipts(dependent);
  await closeLink(familyProof.proof, true);
  const pendingToken = (await requestFor(firstRefusal))?.token;
  if (!pendingToken) throw Error("missing second family request");
  await hold(excluded);
  expect(await read(pendingToken)).toBeNull();
  expect(await answer(pendingToken, "no")).toBeNull();
  await releaseHold(excluded);
  expect(await read(pendingToken)).not.toBeNull();
  expect(await declare(dependent)).toBe(eligible.sha256);
  expect(await declare(closed)).toBe(eligible.sha256);
  expect(await declare(reopened)).toBe(eligible.sha256);
  expect(await declare(manualHold)).toBe(eligible.sha256);
  expect(await declare(revokedHold)).toBe(eligible.sha256);
  expect(await declare(ward)).toBe(eligible.sha256);
  expect(await declare(wardCard)).toBe(eligible.sha256);
  expect(await declare(grown)).toBe(eligible.sha256);
  expect(await declare(renewOnly)).toBe(eligible.sha256);
  expect(await declare(guarded)).toBe(eligible.sha256);
  expect(await declare(soleWard)).toBe(eligible.sha256);
  expect(await declare(siblingA)).toBe(eligible.sha256);
  expect(await declare(siblingB)).toBe(eligible.sha256);
  expect(await declare(mergeYes)).toBe(eligible.sha256);
  expect(await declare(mergeNo)).toBe(eligible.sha256);
  expect(await declare(mergeYesAbsorbed)).toBe(eligible.sha256);
  expect(await declare(mergeNoSurvivor)).toBe(eligible.sha256);
  expect(await declare(mergeCleanA)).toBe(eligible.sha256);
  expect(await declare(mergeCleanB)).toBe(eligible.sha256);
  expect(await declare(pluginRevoke)).toBe(eligible.sha256);
  expect(await declare(eraseHold)).toBe(eligible.sha256);
  expect(await declare(parentShift)).toBe(eligible.sha256);
  expect(await declare(soleShift)).toBe(eligible.sha256);
  expect(await declare(chainYesA)).toBe(eligible.sha256);
  expect(await declare(chainYesB)).toBe(eligible.sha256);
  expect(await declare(chainYesC)).toBe(eligible.sha256);
  expect(await declare(k4Survivor)).toBe(eligible.sha256);
  expect(await declare(k4Absorbed)).toBe(eligible.sha256);
  expect(await declare(r5OpenA)).toBe(eligible.sha256);
  expect(await declare(r5OpenB)).toBe(eligible.sha256);
  expect(await declare(r5OpenC)).toBe(eligible.sha256);
  expect(await declare(r5MergedSurvivor)).toBe(eligible.sha256);
  expect(await declare(r5MergedAbsorbed)).toBe(eligible.sha256);
  expect(await declare(r5WithdrawSurvivor)).toBe(eligible.sha256);
  expect(await declare(r5WithdrawAbsorbed)).toBe(eligible.sha256);
  expect(await declare(r5ImportA)).toBe(eligible.sha256);
  expect(await declare(r6DisOpen)).toBe(eligible.sha256);
  expect(await declare(r6SepOpen)).toBe(eligible.sha256);
  expect(await declare(r6PurpOpen)).toBe(eligible.sha256);
  expect(await declare(r6YesDis)).toBe(eligible.sha256);
  expect(await declare(r6YesSep)).toBe(eligible.sha256);
  expect(await declare(r6YesPurp)).toBe(eligible.sha256);
  expect(await declare(r6RootSurvivor)).toBe(eligible.sha256);
  expect(await declare(r6Carry)).toBe(eligible.sha256);
  expect(await declare(r6SpreadOpen)).toBe(eligible.sha256);
  expect(await declare(r6SpreadYes)).toBe(eligible.sha256);
  expect(await declare(r6RevDisYes)).toBe(eligible.sha256);
  expect(await declare(r6RevPurpYes)).toBe(eligible.sha256);
  expect(await declare(soleAlready)).toBe(eligible.sha256);
  // M8: a no after unmerge does not block a later declaration of the other contact.
  await mergeContacts(business, company, owner, r6PastA, r6PastB);
  await unmergeContacts(business, company, owner, r6PastA, r6PastB);
  await answer(await token(false, "link", r6PastB), "no");
  expect(await declare(r6PastA)).toBe(eligible.sha256);
  // M12: a live withdrawal in the current tree refuses a declaration.
  await answer(await token(false, "link", r6LiveB), "yes");
  const r6LiveState = (
    await admin.query("select state from weft.consent_receipts where subject=$1", [r6LiveB])
  ).rows[0]?.state;
  await admin.query(
    "update weft.plugin_company_records set value=value||jsonb_build_object('withdrawn',true),version=version+1 where id=$1",
    [r6LiveState],
  );
  expect(await status(r6LiveB)).toBe("revoked");
  await mergeContacts(business, company, owner, r6LiveA, r6LiveB);
  expect(await declare(r6LiveA)).toBe(false);
  await unmergeContacts(business, company, owner, r6LiveA, r6LiveB);
  // M13: a merge that already waits for the team lock runs before a declaration
  // that starts while that lock is held. The declaration then sees the no.
  await answer(await token(false, "link", r6LockNo), "no");
  const lockHolder = await db.connect("admin");
  await lockHolder.query("begin");
  try {
    await lockHolder.query("select weft.lock_team($1)", [company]);
    const waiting = async (needle: string) =>
      (
        await admin.query(
          "select count(*)::int as n from pg_stat_activity where datname=current_database() and pid<>pg_backend_pid() and wait_event_type='Lock' and query like $1",
          [`%${needle}%`],
        )
      ).rows[0].n;
    const lockedMerge = mergeContacts(business, company, owner, r6Lock, r6LockNo);
    await expect.poll(() => waiting("contact_merge")).toBe(1);
    const lockedDeclare = declare(r6Lock);
    await expect.poll(() => waiting("consent_declare")).toBe(1);
    await lockHolder.query("commit");
    await lockedMerge;
    expect(await lockedDeclare).toBe(false);
    expect(
      (
        await admin.query(
          "select ended_at from weft.consent_declarations where subject=$1 and ended_at is null",
          [r6Lock],
        )
      ).rowCount,
    ).toBe(0);
  } finally {
    await lockHolder.query("rollback");
    await lockHolder.end();
  }
  await unmergeContacts(business, company, owner, r6Lock, r6LockNo);
  // R5: a declaration stays refused after a cautious merge, including after unmerge.
  await answer(await token(false, "link", r5DeclareB), "no");
  await mergeContacts(business, company, owner, r5DeclareA, r5DeclareB);
  expect(await declare(r5DeclareA)).toBe(false);
  await unmergeContacts(business, company, owner, r5DeclareA, r5DeclareB);
  expect(await declare(r5DeclareA)).toBe(false);
  await answer(await token(false, "link", r5RaceB), "no");
  await Promise.all([mergeContacts(business, company, owner, r5RaceA, r5RaceB), declare(r5RaceA)]);
  expect(
    (
      await admin.query(
        "select ended_at from weft.consent_declarations where subject=$1 and ended_at is null",
        [r5RaceA],
      )
    ).rowCount,
  ).toBe(0);
  await unmergeContacts(business, company, owner, r5RaceA, r5RaceB);
  expect(await declare(r5RaceA)).toBe(false);
  const dependentContext = { ...display, targetId: dependent };
  const dependentToken = await needToken(dependentContext);
  const dependentFlag = () =>
    internalDeclaration(business, dependentContext, dependentToken, "suggestions");
  expect(await dependentFlag()).toBe(true);
  await hold(excluded);
  expect(await dependentFlag()).toBeNull();
  await releaseHold(excluded);
  expect(await dependentFlag()).toBe(true);
  await closeImportSession(business, company, owner, history, "completed");
  const later = await openImportSession(business, company, owner, {
    source: "later",
    adapterKind: "contacts",
    batchKey: "batch",
  });
  const added = await importContact(business, company, owner, later, {
    sourceKey: "4",
    sourceTable: "contacts",
    kind: "person",
    name: "Later",
    siteId,
    createdById: owner.id,
    assigneeId: owner.id,
  });
  if (!added.targetId) throw Error("missing subject");
  expect(
    await declareHistoricalConsent(
      business,
      company,
      owner,
      { ...target, subject: added.targetId },
      "History",
      later,
      seal([added.targetId]),
    ),
  ).toBe(false);
  await closeImportSession(business, company, owner, later, "completed");
  const files = await openImportSession(business, company, owner, {
    source: "models",
    adapterKind: "private_assets",
    batchKey: "batch",
  });
  const bytes = Buffer.from("v 0 0 0\nv 2 0 0\nv 0 2 0\nf 1 2 3\n" + "# padding\n".repeat(7000));
  const historical = async (subjects: string[], purpose = "suggestions") => {
    const result = await importAsset(business, company, owner, files, {
      sourceTable: "models",
      sourceKey: randomUUID(),
      authorId: owner.id,
      createdAt: "2026-12-20T10:00:00Z",
      subjects,
      purpose: "consent",
      displayName: "historical.obj",
      sha256: createHash("sha256").update(bytes).digest("hex"),
      bytes,
      consent: { purpose, historyPlugin: plugin },
    });
    if (result.outcome !== "applied") throw Error("missing model");
    return result.targetId;
  };
  await expect(historical([legacy, added.targetId])).rejects.toThrow();
  await expect(historical([legacy], "other")).rejects.toThrow();
  const model = await historical([legacy, shared]);
  const joint = await historical([shared, withdrawn]);
  const solo = await historical([shared]);
  const combined = await historical([absorbed, shared]);
  const legacySolo = await historical([legacy]);
  const agreedSolo = await historical([agreed]);
  const closedSolo = await historical([closed]);
  const reopenedSolo = await historical([reopened]);
  const manualSolo = await historical([manualHold]);
  const revokedSolo = await historical([revokedHold]);
  const wardSolo = await historical([ward]);
  const wardCardSolo = await historical([wardCard]);
  const grownSolo = await historical([grown]);
  const renewSolo = await historical([renewOnly]);
  const guardedSolo = await historical([guarded]);
  const soleSolo = await historical([soleWard]);
  const siblingASolo = await historical([siblingA]);
  const siblingBSolo = await historical([siblingB]);
  const mergeYesSolo = await historical([mergeYes]);
  const mergeAbsorbedSolo = await historical([mergeYesAbsorbed]);
  const mergeCleanSolo = await historical([mergeCleanA]);
  const pluginRevokeSolo = await historical([pluginRevoke]);
  const eraseSolo = await historical([eraseHold]);
  const parentShiftSolo = await historical([parentShift]);
  const soleShiftSolo = await historical([soleShift]);
  const chainYesASolo = await historical([chainYesA]);
  const chainYesBSolo = await historical([chainYesB]);
  const chainYesCSolo = await historical([chainYesC]);
  const k4AbsorbedSolo = await historical([k4Absorbed]);
  const r5OpenASolo = await historical([r5OpenA]);
  const r5OpenBSolo = await historical([r5OpenB]);
  const r5OpenCSolo = await historical([r5OpenC]);
  const r5MergedAbsorbedSolo = await historical([r5MergedAbsorbed]);
  const r5WithdrawAbsorbedSolo = await historical([r5WithdrawAbsorbed]);
  const r6DisOpenSolo = await historical([r6DisOpen]);
  const r6SepOpenSolo = await historical([r6SepOpen]);
  const r6PurpOpenSolo = await historical([r6PurpOpen]);
  const r6YesDisSolo = await historical([r6YesDis]);
  const r6YesSepSolo = await historical([r6YesSep]);
  const r6YesPurpSolo = await historical([r6YesPurp]);
  const r6RootSurvivorSolo = await historical([r6RootSurvivor]);
  const r6SpreadOpenSolo = await historical([r6SpreadOpen]);
  const r6SpreadYesSolo = await historical([r6SpreadYes]);
  const r6RevDisYesSolo = await historical([r6RevDisYes]);
  const r6RevPurpYesSolo = await historical([r6RevPurpYes]);
  const soleAlreadySolo = await historical([soleAlready]);
  await answer(await token(false, "link", r5ImportB), "no");
  const r5ImportRace = await Promise.allSettled([
    historical([r5ImportA]),
    mergeContacts(business, company, owner, r5ImportA, r5ImportB),
  ]);
  expect(
    (
      await admin.query(
        "select ended_at from weft.consent_declarations where subject=$1 and ended_at is null",
        [r5ImportA],
      )
    ).rowCount,
  ).toBe(0);
  await unmergeContacts(business, company, owner, r5ImportA, r5ImportB);
  await expect(historical([r5DeclareA])).rejects.toThrow();
  await closeImportSession(business, company, owner, files, "completed");
  const view = (subject: string, id: string) =>
    openPrivateModelAsset(business, company, owner, subject, id, "obj");
  const reads = async () =>
    (
      await admin.query(
        "select from weft.audit_facts where action_id='core.asset.declared_read' and company_id=$1",
        [company],
      )
    ).rowCount;
  const assistant = await asViewer(
    business,
    company,
    owner,
    async (c) =>
      (await c.query("select weft.record_ai($1,'view',null) projection", [legacy])).rows[0]
        .projection,
  );
  expect(assistant).toMatchObject({ enabled: true, texts: [] });
  expect(JSON.stringify(assistant)).not.toContain("historical.obj");
  expect(() => selectedContext(assistant.texts, [model], assistant.kind)).toThrow("stale_text");
  expect(await reads()).toBe(0);
  expect(await view(legacy, model)).toBeDefined();
  expect(await view(legacy, legacySolo)).toBeDefined();
  expect((await options(legacy))?.originals).toEqual(
    expect.arrayContaining([
      { id: model, name: "historical.obj" },
      { id: legacySolo, name: "historical.obj" },
    ]),
  );
  expect((await options(legacy))?.originals).toHaveLength(2);
  // External consumers must still see neither an authorized original nor a proof.
  await admin.query("begin");
  try {
    await admin.query("select weft.prove_session($1)", [owner.credential.session]);
    expect(
      (
        await admin.query(
          "select weft.asset_visible(id) visible, bindings from weft.private_assets where id=$1",
          [model],
        )
      ).rows,
    ).toEqual([{ visible: false, bindings: {} }]);
  } finally {
    await admin.query("rollback");
  }
  await setPersonSites(business, company, owner, owner.id, [second]);
  expect(await view(legacy, model)).toBeUndefined();
  await setPersonSites(business, company, owner, owner.id, [siteId, second]);
  await changeCard("4", { internalDeclaration: false });
  expect(await view(legacy, model)).toBeUndefined();
  await changeCard("1", {});
  await assign(shared, sales.id);
  expect(await view(legacy, model)).toBeUndefined();
  await assign(shared, owner.id);
  expect(await listContactPrivateAssets(business, company, sales, legacy)).toEqual([]);
  expect(await listContactPrivateAssets(business, company, owner, legacy)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: model }),
      expect.objectContaining({ id: legacySolo }),
    ]),
  );
  expect(await listContactPrivateAssets(business, company, owner, legacy)).toHaveLength(2);
  expect(await reads()).toBe(2);
  const key = (await issueAssetLink(business, company, owner, model))?.split("#")[1];
  if (!key) throw Error("missing link");
  const soloKey = (await issueAssetLink(business, company, owner, legacySolo))?.split("#")[1];
  if (!soloKey) throw Error("missing solo link");
  const download = () => openAssetDownload(business, company, owner, model, key);
  const soloDownload = () => openAssetDownload(business, company, owner, legacySolo, soloKey);
  const blocked = async () => {
    expect(await listContactPrivateAssets(business, company, owner, legacy)).toEqual([]);
    expect(await view(legacy, model)).toBeUndefined();
    expect(await download()).toBeUndefined();
    expect(await issueAssetLink(business, company, owner, model)).toBeUndefined();
  };
  await hold(legacy);
  expect(
    await internalDeclaration(business, display, await needToken(display), "suggestions"),
  ).toBeNull();
  expect(await status(legacy)).toBeNull();
  expect(await options(legacy)).toBeUndefined();
  await blocked();
  await releaseHold(legacy);
  expect(await status(legacy)).toBe("declared");
  await admin.query("update weft.plugins set state='disabled' where id=$1", [plugin]);
  await blocked();
  await admin.query("update weft.plugins set state='enabled' where id=$1", [plugin]);
  const interrupted = (await download())?.body.getReader();
  expect((await interrupted?.read())?.value?.length).toBe(65536);
  expect(await reads()).toBe(3);
  const grants = await admin.query(
    "update weft.role_grants set fields=array_remove(fields,'files') where company_id=$1 and resource='contact' and operation='read' and 'files'=any(fields) returning id",
    [company],
  );
  expect(grants.rowCount).toBeGreaterThan(0);
  await blocked();
  await expect(interrupted?.read()).rejects.toThrow();
  await admin.query(
    "update weft.role_grants set fields=array_append(fields,'files') where id=any($1::uuid[])",
    [grants.rows.map((g) => g.id)],
  );
  expect(await view(legacy, model)).toBeDefined();
  await assign(legacy, sales.id);
  await assign(shared, sales.id);
  expect(await listContactPrivateAssets(business, company, sales, legacy)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: model }),
      expect.objectContaining({ id: legacySolo }),
    ]),
  );
  expect(await listContactPrivateAssets(business, company, sales, legacy)).toHaveLength(2);
  expect(await openAssetDownload(business, company, sales, model, key)).toBeUndefined();
  await assign(legacy, owner.id);
  await assign(shared, owner.id);
  const reader = (await download())?.body.getReader();
  expect((await reader?.read())?.value?.length).toBe(65536);
  await answer(await token(false, "link", legacy), "no");
  await expect(declare(legacy)).rejects.toThrow("import_session_closed");
  expect((await options(legacy))?.status).toBe("no");
  const ended = async (id: string) =>
    (
      await admin.query(
        "select ended_by from weft.consent_declarations where subject=$1 and ended_at is not null",
        [id],
      )
    ).rows[0]?.ended_by;
  expect(await ended(legacy)).toBe("no");
  expect(
    await internalDeclaration(business, display, await needToken(display), "suggestions"),
  ).toBe(false);
  expect(await status(legacy)).toBe("no");
  expect(await historyFlag(legacy)).toEqual(historyClosed);
  await expect(reader?.read()).rejects.toThrow();
  expect(await download()).toBeUndefined();
  expect(await soloDownload()).toBeUndefined();
  expect(await view(legacy, legacySolo)).toBeUndefined();
  expect(await view(shared, model)).toBeUndefined();
  const agreedTicket = await token(false, "link", agreed);
  expect(
    (
      await admin.query("select shown_variant from weft.consent_requests where subject=$1", [
        agreed,
      ])
    ).rows[0]?.shown_variant,
  ).toBe("declared");
  await answer(agreedTicket, "yes");
  expect(await ended(agreed)).toBe("yes");
  expect(await view(agreed, agreedSolo)).toBeDefined();
  const agreedYes = (
    await admin.query<{ at: Date }>(
      "select declared_yes_at at from weft.consent_declarations where subject=$1",
      [agreed],
    )
  ).rows[0]?.at;
  if (!agreedYes) throw Error("missing declared yes");
  const agreedHistory = await historyFlag(agreed);
  expect(agreedHistory?.declarationOpen).toBe(false);
  expect(Date.parse(agreedHistory?.declaredYesAt ?? "")).toBe(agreedYes.getTime());
  expect(
    (
      await admin.query("select shown_variant from weft.consent_requests where subject=$1", [
        agreed,
      ])
    ).rows[0]?.shown_variant,
  ).toBe("self");
  await answer(await token(false, "link", shared), "yes");
  expect(await ended(shared)).toBe("yes");
  expect(await status(shared)).toBe("yes");
  expect(await view(shared, joint)).toBeDefined();
  await changeCard("4", { internalDeclaration: false });
  expect(await view(shared, solo)).toBeUndefined();
  await changeCard("1", {});
  const proved = await view(shared, solo);
  expect(proved?.model.triangleCount).toBe(1);

  const outside = async (id: string, proof: boolean, withdrawn = false) => {
    const state = randomUUID(),
      ref = randomUUID();
    await admin.query(
      "insert into weft.plugin_company_records(company_id,id,plugin,resource,record_key,label,value) values($1,$2,$3,'courses.state',$2::uuid::text,'Example',$4)",
      [company, state, plugin, { use: "suggestions", ref, withdrawn }],
    );
    const link = async (record: string) =>
      admin.query(
        "insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted) values($1,'plugin',$2,$3,'consent','Example',true)",
        [company, record, id],
      );
    await link(state);
    if (proof) {
      await admin.query(
        "insert into weft.plugin_company_records(company_id,id,plugin,resource,record_key,label,value) values($1,$2,$3,'courses.proof',$2::uuid::text,'Example','{}')",
        [company, ref, plugin],
      );
      await link(ref);
    }
    return state;
  };
  // An incomplete pair arriving after a first refusal never changes its meaning.
  const late = await outside(firstRefusal, true, true);
  expect(await status(firstRefusal)).toBe("no");
  await admin.query("update weft.plugin_company_records set value=value-'withdrawn' where id=$1", [
    late,
  ]);
  expect(await status(firstRefusal)).toBe("no");
  const manual = await createContact(business, company, owner, {
    kind: "person",
    siteId,
    name: "Manual",
  });
  const manualState = await outside(manual, true);
  const manualProof = (
    await admin.query("select value->>'ref' ref from weft.plugin_company_records where id=$1", [
      manualState,
    ])
  ).rows[0].ref;
  expect(await status(manual)).toBe("yes");
  await closeLink(manualProof, true);
  expect(await status(manual)).toBe("none");
  await admin.query(
    "update weft.plugin_company_records set value=value||jsonb_build_object('withdrawn',true) where id=$1 and version=1",
    [manualState],
  );
  expect(await status(manual)).toBe("revoked");
  await closeLink(manualProof, false);
  expect(await status(manual)).toBe("revoked");
  await closeLink(manualState, true);
  expect(await status(manual)).toBe("revoked");
  await admin.query(
    "update weft.plugin_company_records set value=value||jsonb_build_object('withdrawn',false,'when',now()) where id=$1",
    [manualState],
  );
  expect(await status(manual)).toBe("revoked");
  const invalid = await outside(withdrawn, false);
  expect(await status(withdrawn)).toBe("declared");
  await admin.query("delete from weft.plugin_company_records where id=$1", [invalid]);
  const external = await outside(withdrawn, false);
  await admin.query(
    "update weft.plugin_company_records set value=value||jsonb_build_object('withdrawn',true),version=version+1 where id=$1",
    [external],
  );
  expect(await ended(withdrawn)).toBe("revoked");
  expect(await status(withdrawn)).toBe("no");
  expect(await view(shared, joint)).toBeUndefined();
  await admin.query("delete from weft.plugin_company_records where id=$1", [external]);
  expect((await options(withdrawn))?.status).toBe("none");
  // Subject exports carry exact self evidence, never another person's receipt or a bearer.
  const rights = async (id: string, operation: "export" | "erase" | "resolve") =>
    asViewer(
      business,
      company,
      owner,
      async (c) =>
        (await c.query("select weft.person_request($1,$2) result", [id, operation])).rows[0].result,
    );
  expect(await rights(child, "export")).toMatchObject({ review: true, consents: { receipts: [] } });
  const parentExport = await rights(subject, "export");
  expect(parentExport.review).toBe(true);
  expect(parentExport.consents.receipts).toHaveLength(2);
  const refused = await rights(legacy, "export");
  expect(refused).toMatchObject({
    consents: { refusals: [{ version: "1" }], declarations: [{ endedBy: "no" }] },
  });
  expect(
    refused.originals.some(
      (row: { name: string; bytes: string }) =>
        row.name === "historical.obj" && Buffer.from(row.bytes, "base64").equals(bytes),
    ),
  ).toBe(true);
  await answer(await token(false, "link", closed), "no");
  expect(await ended(closed)).toBe("no");
  expect(await view(closed, closedSolo)).toBeUndefined();
  expect(await historyFlag(closed)).toEqual(historyClosed);
  const closedExport = await rights(closed, "export");
  expect(
    closedExport.originals.some(
      (row: { name: string; bytes: string }) =>
        row.name === "historical.obj" && Buffer.from(row.bytes, "base64").equals(bytes),
    ),
  ).toBe(true);
  expect(await rights(closed, "erase")).toMatchObject({ review: false });
  expect(
    (await admin.query("select from weft.private_assets where id=$1", [closedSolo])).rowCount,
  ).toBe(0);
  const [yesFile] = await receipts(agreed);
  const reviewKey = await token(true, "link", agreed);
  const own = await rights(agreed, "export");
  expect(own).toMatchObject({
    review: false,
    consents: {
      declarations: [{ endedBy: "yes" }],
      requests: [{ channel: "link" }],
      receipts: [{ sha256: yesFile.digest.toString("hex") }],
    },
  });
  expect(Buffer.from(own.consents.receipts[0].file, "base64")).toEqual(yesFile.body);
  expect(JSON.stringify(own)).not.toContain(reviewKey);
  expect(await rights(agreed, "erase")).toMatchObject({ review: false });
  expect(await read(reviewKey)).toBeNull();
  expect(await receipts(agreed)).toHaveLength(0);
  expect(await issue(false, "link", agreed)).toBeNull();
  expect(
    (
      await admin.query("select from weft.plugin_company_records where id in ($1,$2)", [
        yesFile.proof,
        yesFile.state,
      ])
    ).rowCount,
  ).toBe(0);
  expect(
    (
      await admin.query("select reason,ended_by from weft.consent_declarations where subject=$1", [
        agreed,
      ])
    ).rows,
  ).toEqual([{ reason: "—", ended_by: "yes" }]);
  await answer(await token(true, "link", legacy), "yes");
  expect((await options(legacy))?.status).toBe("yes");
  expect(await status(legacy)).toBe("yes");
  expect(await ended(legacy)).toBe("no");
  expect(await historyFlag(legacy)).toEqual(historyClosed);
  expect(await view(legacy, legacySolo)).toBeUndefined();
  expect(await view(legacy, model)).toBeUndefined();
  expect(await soloDownload()).toBeUndefined();
  expect(await download()).toBeUndefined();
  expect(await issueAssetLink(business, company, owner, legacySolo)).toBeUndefined();
  expect(await listContactPrivateAssets(business, company, owner, legacy)).toEqual([]);
  await admin.query(
    "update weft.plugins set manifest=jsonb_set(manifest,'{data,grants}',$1::jsonb) where id=$2",
    [
      JSON.stringify([
        { resource: "courses.state", op: "update", fields: ["value"] },
        { resource: "courses.proof", op: "read", fields: ["version"] },
      ]),
      plugin,
    ],
  );
  const laterFiles = await openImportSession(business, company, owner, {
    source: "later-models",
    adapterKind: "private_assets",
    batchKey: "batch",
  });
  await expect(
    importAsset(business, company, owner, laterFiles, {
      sourceTable: "models",
      sourceKey: randomUUID(),
      authorId: owner.id,
      createdAt: "2026-12-20T10:00:00Z",
      subjects: [legacy],
      purpose: "consent",
      displayName: "historical.obj",
      sha256: createHash("sha256").update(bytes).digest("hex"),
      bytes,
      consent: { purpose: "suggestions", historyPlugin: plugin },
    }),
  ).rejects.toThrow();
  const [live] = await receipts(legacy);
  if (!live) throw Error("missing live proof");
  const versions = (
    await admin.query(
      `select s.version as "stateVersion", p.version as "proofVersion"
       from weft.plugin_company_records s
       join weft.plugin_company_records p on p.company_id=s.company_id and p.id=$2
       where s.company_id=$1 and s.id=$3`,
      [company, live.proof, live.state],
    )
  ).rows[0];
  if (!versions) throw Error("missing live versions");
  const freshBytes = Buffer.from("v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n");
  const fresh = await importAsset(business, company, owner, laterFiles, {
    sourceTable: "models",
    sourceKey: randomUUID(),
    authorId: owner.id,
    createdAt: "2026-12-20T10:00:00Z",
    subjects: [legacy],
    purpose: "consent",
    displayName: "fresh.obj",
    sha256: createHash("sha256").update(freshBytes).digest("hex"),
    bytes: freshBytes,
    consent: {
      purpose: "suggestions",
      proof: live.proof,
      proofVersion: versions.proofVersion,
      state: live.state,
      version: versions.stateVersion,
    },
  });
  if (fresh.outcome !== "applied" || !fresh.targetId) throw Error("missing fresh original");
  await closeImportSession(business, company, owner, laterFiles, "completed");
  expect(await view(legacy, fresh.targetId)).toBeDefined();
  expect(await view(legacy, legacySolo)).toBeUndefined();
  await answer(await token(true, "link", legacy), "no");
  expect(await status(legacy)).toBe("revoked");
  expect(await historyFlag(legacy)).toEqual(historyClosed);
  expect(await view(legacy, legacySolo)).toBeUndefined();
  expect(await soloDownload()).toBeUndefined();
  expect(await download()).toBeUndefined();
  expect(await view(legacy, fresh.targetId)).toBeUndefined();

  // A: declared yes, withdrawal, ordinary yes. Old originals stay closed.
  await answer(await token(false, "link", reopened), "yes");
  expect(await view(reopened, reopenedSolo)).toBeDefined();
  const reopenedYes = (await historyFlag(reopened))?.declaredYesAt;
  expect(reopenedYes).toEqual(expect.any(String));
  await answer(await token(true, "link", reopened), "no");
  expect(await status(reopened)).toBe("revoked");
  expect(await historyFlag(reopened)).toEqual(historyClosed);
  expect(await view(reopened, reopenedSolo)).toBeUndefined();
  await answer(await token(true, "link", reopened), "yes");
  expect(await status(reopened)).toBe("yes");
  expect(await historyFlag(reopened)).toEqual(historyClosed);
  expect(await view(reopened, reopenedSolo)).toBeUndefined();
  expect((await historyFlag(reopened))?.declaredYesAt).not.toBe(reopenedYes);

  // B: manual proof while declared closes old originals.
  expect(await status(manualHold)).toBe("declared");
  expect(await historyFlag(manualHold)).toEqual(historyOpen);
  await outside(manualHold, true);
  expect(await status(manualHold)).toBe("yes");
  expect(await ended(manualHold)).toBe("yes");
  expect(
    (
      await admin.query("select declared_yes_at from weft.consent_declarations where subject=$1", [
        manualHold,
      ])
    ).rows[0]?.declared_yes_at,
  ).toBeNull();
  expect(await historyFlag(manualHold)).toEqual(historyClosed);
  expect(await view(manualHold, manualSolo)).toBeUndefined();

  // M2: revoked close, then an ordinary yes, stays closed.
  const revokedProof = await outside(revokedHold, true);
  expect(await status(revokedHold)).toBe("yes");
  await admin.query(
    "update weft.plugin_company_records set value=value||jsonb_build_object('withdrawn',true),version=version+1 where id=$1",
    [revokedProof],
  );
  expect(await status(revokedHold)).toBe("revoked");
  expect(await view(revokedHold, revokedSolo)).toBeUndefined();
  await answer(await token(true, "link", revokedHold), "yes");
  expect(await status(revokedHold)).toBe("yes");
  expect(await historyFlag(revokedHold)).toEqual(historyClosed);
  expect(await view(revokedHold, revokedSolo)).toBeUndefined();

  // M3: a yes with no declaration is not declared history.
  const plainYes = await createContact(business, company, owner, {
    kind: "person",
    siteId,
    name: "Plain",
  });
  await outside(plainYes, true);
  expect(await status(plainYes)).toBe("yes");
  expect(await historyFlag(plainYes)).toEqual(historyClosed);

  // M5 and M7: a viewer who is not the assignee, and a plugin chain, are denied.
  // Site scope lets sales open a records context; consent_history still requires
  // the assignee through company_contact_allowed.
  await admin.query(
    `update weft.role_grants g set scope='site'
      from weft.roles r where r.id=g.role_id and r.company_id=$1 and r.ready_key='sales'
        and g.resource='contact' and g.operation='read'`,
    [company],
  );
  try {
    const salesHistory = await needToken({ ...display, actor: sales, targetId: manualHold });
    expect(
      await declaredHistory(
        business,
        { ...display, actor: sales, targetId: manualHold },
        salesHistory,
        "suggestions",
      ),
    ).toBeNull();
    await releasePluginContext(
      business,
      { ...display, actor: sales, targetId: manualHold },
      salesHistory,
    );
  } finally {
    await admin.query(
      `update weft.role_grants g set scope='own'
        from weft.roles r where r.id=g.role_id and r.company_id=$1 and r.ready_key='sales'
          and g.resource='contact' and g.operation='read'`,
      [company],
    );
  }
  const liveDelegated = await needToken(display, {
    pluginId: caller.pluginId,
    token: await needToken(caller),
  });
  expect(await declaredHistory(business, display, liveDelegated, "suggestions")).toBeNull();
  await releasePluginContext(business, display, liveDelegated);

  // B and point 3: parent ordinary yes closes; declared parent text opens.
  await admin.query(
    "insert into weft.contact_relations(company_id,first_id,second_id,type) values($1,least($2::uuid,$3::uuid),greatest($2,$3),'family')",
    [company, ward, subject],
  );
  await admin.query(
    "insert into weft.contact_relations(company_id,first_id,second_id,type) values($1,least($2::uuid,$3::uuid),greatest($2,$3),'family')",
    [company, wardCard, subject],
  );
  const wardTicket = (
    await issueConsent(business, company, owner, {
      ...target,
      subject: ward,
      role: "parent",
      birth: new Date().getFullYear() - 10 + "-02-01",
      channel: "link",
      responder: subject,
      review: false,
    })
  )?.token;
  if (!wardTicket) throw Error("missing parent ticket");
  expect(
    (await admin.query("select shown_variant from weft.consent_requests where subject=$1", [ward]))
      .rows[0]?.shown_variant,
  ).toBe("parent");
  expect((await read(wardTicket))?.text.question).toContain(copy.parent.question);
  await answer(wardTicket, "yes");
  expect(await status(ward)).toBe("yes");
  expect(await historyFlag(ward)).toEqual(historyClosed);
  expect(await view(ward, wardSolo)).toBeUndefined();

  const declaredParent = {
    ...copy.parent,
    question: "Abbiamo già i dati di {givenName}. Confermi?",
  };
  await changeCard("declared-parent", { declaredParent });
  const wardCardTicket = (
    await issueConsent(business, company, owner, {
      ...target,
      subject: wardCard,
      role: "parent",
      birth: new Date().getFullYear() - 10 + "-02-01",
      channel: "link",
      responder: subject,
      review: false,
    })
  )?.token;
  if (!wardCardTicket) throw Error("missing declared parent ticket");
  expect(
    (
      await admin.query("select shown_variant from weft.consent_requests where subject=$1", [
        wardCard,
      ])
    ).rows[0]?.shown_variant,
  ).toBe("declared");
  expect((await read(wardCardTicket))?.text.question).toContain("Abbiamo già i dati");
  await answer(wardCardTicket, "yes");
  expect(await view(wardCard, wardCardSolo)).toBeDefined();
  expect((await historyFlag(wardCard))?.declaredYesAt).toEqual(expect.any(String));
  await changeCard("1", {});

  const familyDeclaredParent = {
    ...copy.parent,
    question: "Abbiamo già i dati di {givenName}. Confermi?",
  };
  const declaredSoleParent = {
    ...copy.soleParent,
    question: "Abbiamo già i dati di {givenName}. Confermi?",
  };
  const declaredGuardian = {
    ...copy.guardian,
    question: "Abbiamo già i dati di {givenName}. Confermi?",
  };
  const familyTicket = async (
    id: string,
    role: "parent" | "soleParent" | "guardian",
    responder: string,
    review = false,
  ) =>
    (
      await issueConsent(business, company, owner, {
        ...target,
        subject: id,
        role,
        birth: new Date().getFullYear() - 10 + "-02-01",
        channel: "link",
        responder,
        review,
      })
    )?.token;
  const linkChildFamily = async (childId: string, responder: string) =>
    admin.query(
      "insert into weft.contact_relations(company_id,first_id,second_id,type) values($1,least($2::uuid,$3::uuid),greatest($2,$3),'family')",
      [company, childId, responder],
    );

  // A parent ticket issued before declaredParent was added is refused by card_hash.
  await linkChildFamily(grown, subject);
  const earlyParent = await familyTicket(grown, "parent", subject);
  if (!earlyParent) throw Error("missing early parent ticket");
  await changeCard("declared-family", {
    declaredParent: familyDeclaredParent,
    declaredSoleParent,
    declaredGuardian,
  });
  expect(await answer(earlyParent, "yes")).toBeNull();

  // F1: majority closes the parent declared yes before any new answer.
  // A renew yes covers new data only. The adult reopens old data only on the declared card.
  const grownTicket = await familyTicket(grown, "parent", subject);
  if (!grownTicket) throw Error("missing grown ticket");
  expect(
    (await admin.query("select shown_variant from weft.consent_requests where subject=$1", [grown]))
      .rows[0]?.shown_variant,
  ).toBe("declared");
  await answer(grownTicket, "yes");
  expect(await view(grown, grownSolo)).toBeDefined();
  await admin.query("update weft.consent_receipts set majority=current_date where subject=$1", [
    grown,
  ]);
  expect(await status(grown)).toBe("renew");
  expect(await historyFlag(grown)).toEqual(historyClosed);
  expect(await view(grown, grownSolo)).toBeUndefined();
  expect(
    (
      await admin.query("select declared_yes_at from weft.consent_declarations where subject=$1", [
        grown,
      ])
    ).rows[0]?.declared_yes_at,
  ).not.toBeNull();
  await linkChildFamily(renewOnly, subject);
  const renewParent = await familyTicket(renewOnly, "parent", subject);
  if (!renewParent) throw Error("missing renew parent ticket");
  await answer(renewParent, "yes");
  expect(await view(renewOnly, renewSolo)).toBeDefined();
  await admin.query("update weft.consent_receipts set majority=current_date where subject=$1", [
    renewOnly,
  ]);
  await changeCard("renew-card", {
    declared: undefined,
    declaredParent: familyDeclaredParent,
    declaredSoleParent,
    declaredGuardian,
  });
  const renewTicket = await token(false, "link", renewOnly);
  expect(
    (
      await admin.query("select shown_variant from weft.consent_requests where subject=$1", [
        renewOnly,
      ])
    ).rows[0]?.shown_variant,
  ).toBe("renew");
  await answer(renewTicket, "yes");
  expect(await status(renewOnly)).toBe("yes");
  expect(await historyFlag(renewOnly)).toEqual(historyClosed);
  expect(await view(renewOnly, renewSolo)).toBeUndefined();
  await changeCard("declared-family", {
    declaredParent: familyDeclaredParent,
    declaredSoleParent,
    declaredGuardian,
  });
  const grownDeclared = await token(false, "link", grown);
  expect((await read(grownDeclared))?.text.explanation).toContain("Abbiamo già le tue preferenze");
  await answer(grownDeclared, "yes");
  expect(await status(grown)).toBe("yes");
  expect(await view(grown, grownSolo)).toBeDefined();
  expect((await historyFlag(grown))?.declaredYesAt).toEqual(expect.any(String));

  // F1: a changed guardian closes the old declared yes until the new guardian answers the declared card.
  const nextGuardian = await createContact(business, company, owner, {
    kind: "person",
    name: "Next Guardian",
    siteId,
  });
  await linkChildFamily(guarded, subject);
  const guardianTicket = await familyTicket(guarded, "guardian", subject);
  if (!guardianTicket) throw Error("missing guardian ticket");
  expect((await read(guardianTicket))?.text.question).toContain("Abbiamo già i dati");
  await answer(guardianTicket, "yes");
  expect(await view(guarded, guardedSolo)).toBeDefined();
  await admin.query(
    "delete from weft.contact_relations where company_id=$1 and first_id=least($2::uuid,$3::uuid) and second_id=greatest($2,$3)",
    [company, guarded, subject],
  );
  expect(await status(guarded)).toBe("yes");
  expect(await historyFlag(guarded)).toEqual(historyClosed);
  expect(await view(guarded, guardedSolo)).toBeUndefined();
  await linkChildFamily(guarded, nextGuardian);
  const nextTicket = await familyTicket(guarded, "guardian", nextGuardian, true);
  if (!nextTicket) throw Error("missing next guardian ticket");
  expect(
    (
      await admin.query("select shown_variant from weft.consent_requests where subject=$1", [
        guarded,
      ])
    ).rows[0]?.shown_variant,
  ).toBe("declared");
  const nextGuardianTicket = (
    await admin.query("select id from weft.consent_requests where subject=$1", [guarded])
  ).rows[0]?.id;
  await answer(nextTicket, "yes");
  expect(await view(guarded, guardedSolo)).toBeDefined();
  expect(await receipts(guarded)).toHaveLength(2);
  expect((await receipts(guarded)).find((row) => row.id === nextGuardianTicket)?.responder).toBe(
    nextGuardian,
  );
  expect(
    (
      await admin.query(
        "select declared_yes_receipt, declared_yes_respondent from weft.consent_declarations where subject=$1",
        [guarded],
      )
    ).rows[0],
  ).toEqual({
    declared_yes_receipt: nextGuardianTicket,
    declared_yes_respondent: nextGuardian,
  });

  // R1: a new parent review yes writes its own receipt and binds only that receipt.
  const nextParent = await createContact(business, company, owner, {
    kind: "person",
    name: "Next Parent",
    siteId,
  });
  await linkChildFamily(parentShift, subject);
  const parentShiftTicket = await familyTicket(parentShift, "parent", subject);
  if (!parentShiftTicket) throw Error("missing parent shift ticket");
  await answer(parentShiftTicket, "yes");
  expect(await view(parentShift, parentShiftSolo)).toBeDefined();
  await admin.query(
    "delete from weft.contact_relations where company_id=$1 and first_id=least($2::uuid,$3::uuid) and second_id=greatest($2,$3)",
    [company, parentShift, subject],
  );
  expect(await view(parentShift, parentShiftSolo)).toBeUndefined();
  await linkChildFamily(parentShift, nextParent);
  const nextParentTicket = await familyTicket(parentShift, "parent", nextParent, true);
  if (!nextParentTicket) throw Error("missing next parent ticket");
  expect(
    (
      await admin.query("select shown_variant from weft.consent_requests where subject=$1", [
        parentShift,
      ])
    ).rows[0]?.shown_variant,
  ).toBe("declared");
  const nextParentId = (
    await admin.query("select id from weft.consent_requests where subject=$1", [parentShift])
  ).rows[0]?.id;
  await answer(nextParentTicket, "yes");
  expect(await view(parentShift, parentShiftSolo)).toBeDefined();
  expect((await receipts(parentShift)).find((row) => row.id === nextParentId)?.responder).toBe(
    nextParent,
  );
  expect(
    (
      await admin.query(
        "select declared_yes_receipt, declared_yes_respondent from weft.consent_declarations where subject=$1",
        [parentShift],
      )
    ).rows[0],
  ).toEqual({
    declared_yes_receipt: nextParentId,
    declared_yes_respondent: nextParent,
  });

  // declaredSoleParent opens only that child.
  await linkChildFamily(soleWard, subject);
  const soleTicket = await familyTicket(soleWard, "soleParent", subject);
  if (!soleTicket) throw Error("missing sole parent ticket");
  expect(
    (
      await admin.query("select shown_variant from weft.consent_requests where subject=$1", [
        soleWard,
      ])
    ).rows[0]?.shown_variant,
  ).toBe("declared");
  await answer(soleTicket, "yes");
  expect(await view(soleWard, soleSolo)).toBeDefined();
  // An only parent who becomes two parents closes the old data for good.
  const secondParent = await createContact(business, company, owner, {
    kind: "person",
    name: "Second Parent",
    siteId,
  });
  await linkChildFamily(soleWard, secondParent);
  expect(await historyFlag(soleWard)).toEqual(historyClosed);
  expect(await view(soleWard, soleSolo)).toBeUndefined();
  await admin.query(
    "delete from weft.contact_relations where company_id=$1 and first_id=least($2::uuid,$3::uuid) and second_id=greatest($2,$3)",
    [company, soleWard, secondParent],
  );
  expect(await view(soleWard, soleSolo)).toBeUndefined();

  // R1: a new sole parent review yes writes its own receipt.
  const nextSole = await createContact(business, company, owner, {
    kind: "person",
    name: "Next Sole",
    siteId,
  });
  await linkChildFamily(soleShift, subject);
  const soleShiftTicket = await familyTicket(soleShift, "soleParent", subject);
  if (!soleShiftTicket) throw Error("missing sole shift ticket");
  await answer(soleShiftTicket, "yes");
  expect(await view(soleShift, soleShiftSolo)).toBeDefined();
  await admin.query(
    "delete from weft.contact_relations where company_id=$1 and first_id=least($2::uuid,$3::uuid) and second_id=greatest($2,$3)",
    [company, soleShift, subject],
  );
  expect(await view(soleShift, soleShiftSolo)).toBeUndefined();
  await linkChildFamily(soleShift, nextSole);
  const nextSoleTicket = await familyTicket(soleShift, "soleParent", nextSole, true);
  if (!nextSoleTicket) throw Error("missing next sole ticket");
  expect(
    (
      await admin.query("select shown_variant from weft.consent_requests where subject=$1", [
        soleShift,
      ])
    ).rows[0]?.shown_variant,
  ).toBe("declared");
  const nextSoleId = (
    await admin.query("select id from weft.consent_requests where subject=$1", [soleShift])
  ).rows[0]?.id;
  await answer(nextSoleTicket, "yes");
  expect(await view(soleShift, soleShiftSolo)).toBeDefined();
  expect((await receipts(soleShift)).find((row) => row.id === nextSoleId)?.responder).toBe(
    nextSole,
  );
  expect(
    (
      await admin.query(
        "select declared_yes_receipt, declared_yes_respondent from weft.consent_declarations where subject=$1",
        [soleShift],
      )
    ).rows[0],
  ).toEqual({
    declared_yes_receipt: nextSoleId,
    declared_yes_respondent: nextSole,
  });

  // Two children with the same parent stay separate.
  await linkChildFamily(siblingA, subject);
  await linkChildFamily(siblingB, subject);
  const siblingTicket = await familyTicket(siblingA, "parent", subject);
  if (!siblingTicket) throw Error("missing sibling ticket");
  await answer(siblingTicket, "yes");
  expect(await view(siblingA, siblingASolo)).toBeDefined();
  expect(await historyFlag(siblingB)).toEqual(historyOpen);
  expect(await view(siblingB, siblingBSolo)).toBeDefined();
  const siblingNo = await familyTicket(siblingB, "parent", subject);
  if (!siblingNo) throw Error("missing sibling no ticket");
  await answer(siblingNo, "no");
  expect(await view(siblingB, siblingBSolo)).toBeUndefined();
  expect(await view(siblingA, siblingASolo)).toBeDefined();

  // N3: a plugin revoke after a declared yes clears it. A later ordinary yes stays closed.
  await answer(await token(false, "link", pluginRevoke), "yes");
  expect(await view(pluginRevoke, pluginRevokeSolo)).toBeDefined();
  const revokeState = (
    await admin.query("select state from weft.consent_receipts where subject=$1", [pluginRevoke])
  ).rows[0]?.state;
  await admin.query(
    "update weft.plugin_company_records set value=value||jsonb_build_object('withdrawn',true),version=version+1 where id=$1",
    [revokeState],
  );
  expect(await status(pluginRevoke)).toBe("revoked");
  expect(
    (
      await admin.query("select declared_yes_at from weft.consent_declarations where subject=$1", [
        pluginRevoke,
      ])
    ).rows[0]?.declared_yes_at,
  ).toBeNull();
  await answer(await token(true, "link", pluginRevoke), "yes");
  expect(await status(pluginRevoke)).toBe("yes");
  expect(await historyFlag(pluginRevoke)).toEqual(historyClosed);
  expect(await view(pluginRevoke, pluginRevokeSolo)).toBeUndefined();

  // F3: export includes the declared yes and variant. Erasure removes both.
  await answer(await token(false, "link", eraseHold), "yes");
  expect(await view(eraseHold, eraseSolo)).toBeDefined();
  const erasedExport = await rights(eraseHold, "export");
  expect(erasedExport.consents.declarations).toEqual([
    expect.objectContaining({
      declaredYesAt: expect.anything(),
      declaredVariant: "declared",
    }),
  ]);
  const erased = await rights(eraseHold, "erase");
  if (erased?.review) await rights(eraseHold, "resolve");
  expect(
    (await admin.query("select erased_at from weft.contacts where id=$1", [eraseHold])).rows[0]
      ?.erased_at,
  ).not.toBeNull();
  expect(
    (
      await admin.query(
        "select declared_yes_at, declared_yes_variant from weft.consent_declarations where subject=$1",
        [eraseHold],
      )
    ).rows[0],
  ).toEqual({ declared_yes_at: null, declared_yes_variant: null });

  // F2: a no on either contact clears both declared yes values, in both directions.
  // Unmerge does not restore them. Two clean contacts keep the declared yes.
  await answer(await token(false, "link", mergeYes), "yes");
  await answer(await token(false, "link", mergeNo), "no");
  expect(await view(mergeYes, mergeYesSolo)).toBeDefined();
  await mergeContacts(business, company, owner, mergeYes, mergeNo);
  expect(await historyFlag(mergeYes)).toEqual(historyClosed);
  expect(await view(mergeYes, mergeYesSolo)).toBeUndefined();
  await unmergeContacts(business, company, owner, mergeYes, mergeNo);
  expect(await historyFlag(mergeYes)).toEqual(historyClosed);
  expect(await view(mergeYes, mergeYesSolo)).toBeUndefined();

  await answer(await token(false, "link", mergeYesAbsorbed), "yes");
  await answer(await token(false, "link", mergeNoSurvivor), "no");
  expect(await view(mergeYesAbsorbed, mergeAbsorbedSolo)).toBeDefined();
  await mergeContacts(business, company, owner, mergeNoSurvivor, mergeYesAbsorbed);
  await unmergeContacts(business, company, owner, mergeNoSurvivor, mergeYesAbsorbed);
  expect(await historyFlag(mergeYesAbsorbed)).toEqual(historyClosed);
  expect(await view(mergeYesAbsorbed, mergeAbsorbedSolo)).toBeUndefined();

  await answer(await token(false, "link", mergeCleanA), "yes");
  await answer(await token(false, "link", mergeCleanB), "yes");
  await mergeContacts(business, company, owner, mergeCleanA, mergeCleanB);
  await unmergeContacts(business, company, owner, mergeCleanA, mergeCleanB);
  expect(await view(mergeCleanA, mergeCleanSolo)).toBeDefined();
  expect((await historyFlag(mergeCleanA))?.declaredYesAt).toEqual(expect.any(String));

  // R2: a no anywhere in a merge chain clears the declared yes. Unmerge does not restore it.
  const chainPerson = async (name: string) =>
    createContact(business, company, owner, { kind: "person", name, siteId });
  const chainNoA = await chainPerson("Chain no A");
  const chainMidA = await chainPerson("Chain mid A");
  await answer(await token(false, "link", chainYesA), "yes");
  await answer(await token(false, "link", chainNoA), "no");
  expect(await view(chainYesA, chainYesASolo)).toBeDefined();
  await mergeContacts(business, company, owner, chainMidA, chainNoA);
  await unmergeContacts(business, company, owner, chainMidA, chainNoA);
  expect(await view(chainYesA, chainYesASolo)).toBeDefined();
  await mergeContacts(business, company, owner, chainMidA, chainNoA);
  await mergeContacts(business, company, owner, chainYesA, chainMidA);
  expect(await historyFlag(chainYesA)).toEqual(historyClosed);
  expect(await view(chainYesA, chainYesASolo)).toBeUndefined();
  await unmergeContacts(business, company, owner, chainYesA, chainMidA);
  await unmergeContacts(business, company, owner, chainMidA, chainNoA);
  expect(await historyFlag(chainYesA)).toEqual(historyClosed);
  expect(await view(chainYesA, chainYesASolo)).toBeUndefined();

  const chainCleanB = await chainPerson("Chain clean B");
  const chainNoB = await chainPerson("Chain no B");
  await answer(await token(false, "link", chainYesB), "yes");
  await answer(await token(false, "link", chainNoB), "no");
  await mergeContacts(business, company, owner, chainNoB, chainCleanB);
  await unmergeContacts(business, company, owner, chainNoB, chainCleanB);
  await mergeContacts(business, company, owner, chainNoB, chainCleanB);
  await mergeContacts(business, company, owner, chainYesB, chainNoB);
  expect(await view(chainYesB, chainYesBSolo)).toBeUndefined();
  await unmergeContacts(business, company, owner, chainYesB, chainNoB);
  await unmergeContacts(business, company, owner, chainNoB, chainCleanB);
  expect(await historyFlag(chainYesB)).toEqual(historyClosed);
  expect(await view(chainYesB, chainYesBSolo)).toBeUndefined();

  const chainMidC = await chainPerson("Chain mid C");
  const chainNoC = await chainPerson("Chain no C");
  await answer(await token(false, "link", chainYesC), "yes");
  await answer(await token(false, "link", chainNoC), "no");
  await mergeContacts(business, company, owner, chainMidC, chainYesC);
  await unmergeContacts(business, company, owner, chainMidC, chainYesC);
  expect(await view(chainYesC, chainYesCSolo)).toBeDefined();
  await mergeContacts(business, company, owner, chainMidC, chainYesC);
  await mergeContacts(business, company, owner, chainNoC, chainMidC);
  expect(await view(chainYesC, chainYesCSolo)).toBeUndefined();
  await unmergeContacts(business, company, owner, chainNoC, chainMidC);
  await unmergeContacts(business, company, owner, chainMidC, chainYesC);
  expect(await historyFlag(chainYesC)).toEqual(historyClosed);
  expect(await view(chainYesC, chainYesCSolo)).toBeUndefined();

  // K4: a no on the survivor while merged clears the absorbed yes on unmerge.
  await answer(await token(false, "link", k4Survivor), "yes");
  await answer(await token(false, "link", k4Absorbed), "yes");
  await mergeContacts(business, company, owner, k4Survivor, k4Absorbed);
  await answer(await token(true, "link", k4Survivor), "no");
  await unmergeContacts(business, company, owner, k4Survivor, k4Absorbed);
  expect(await historyFlag(k4Absorbed)).toEqual(historyClosed);
  expect(await view(k4Absorbed, k4AbsorbedSolo)).toBeUndefined();

  // R5: a cautious merge closes an open declaration. Unmerge does not reopen it.
  const closedDeclaration = async (id: string, original: string) => {
    expect(await historyFlag(id)).toEqual(historyClosed);
    expect(await view(id, original)).toBeUndefined();
    expect(await status(id)).not.toBe("declared");
    await token(false, "link", id);
    expect(
      (await admin.query("select shown_variant from weft.consent_requests where subject=$1", [id]))
        .rows[0]?.shown_variant,
    ).not.toBe("declared");
    await issue(false, "cancel", id);
  };
  await answer(await token(false, "link", r5NoA), "no");
  expect(await historyFlag(r5OpenA)).toEqual(historyOpen);
  expect(await view(r5OpenA, r5OpenASolo)).toBeDefined();
  const r5StaleDeclared = await token(false, "link", r5OpenA);
  expect((await read(r5StaleDeclared))?.text).toEqual(copy.declared);
  await mergeContacts(business, company, owner, r5OpenA, r5NoA);
  expect(await answer(r5StaleDeclared, "yes")).toBeNull();
  await closedDeclaration(r5OpenA, r5OpenASolo);
  expect(
    (
      await admin.query("select ended_by from weft.consent_declarations where subject=$1", [
        r5OpenA,
      ])
    ).rows[0]?.ended_by,
  ).toBe("merged");
  await unmergeContacts(business, company, owner, r5OpenA, r5NoA);
  await closedDeclaration(r5OpenA, r5OpenASolo);

  await answer(await token(false, "link", r5NoB), "no");
  expect(await view(r5OpenB, r5OpenBSolo)).toBeDefined();
  await mergeContacts(business, company, owner, r5NoB, r5OpenB);
  expect(
    (
      await admin.query(
        "select ended_at, ended_by from weft.consent_declarations where subject=$1",
        [r5OpenB],
      )
    ).rows[0],
  ).toEqual({ ended_at: expect.anything(), ended_by: "merged" });
  await unmergeContacts(business, company, owner, r5NoB, r5OpenB);
  await closedDeclaration(r5OpenB, r5OpenBSolo);
  expect(
    (
      await admin.query("select ended_by from weft.consent_declarations where subject=$1", [
        r5OpenB,
      ])
    ).rows[0]?.ended_by,
  ).toBe("merged");

  await answer(await token(false, "link", r5NoC), "no");
  await mergeContacts(business, company, owner, r5MidC, r5NoC);
  await mergeContacts(business, company, owner, r5OpenC, r5MidC);
  await closedDeclaration(r5OpenC, r5OpenCSolo);
  await unmergeContacts(business, company, owner, r5OpenC, r5MidC);
  await unmergeContacts(business, company, owner, r5MidC, r5NoC);
  await closedDeclaration(r5OpenC, r5OpenCSolo);

  // A no while two contacts are merged closes the other open declaration.
  await mergeContacts(business, company, owner, r5MergedSurvivor, r5MergedAbsorbed);
  expect(await historyFlag(r5MergedSurvivor)).toEqual(historyOpen);
  await answer(await token(false, "link", r5MergedSurvivor), "no");
  expect(
    (
      await admin.query(
        "select ended_at, ended_by from weft.consent_declarations where subject=$1",
        [r5MergedAbsorbed],
      )
    ).rows[0],
  ).toEqual({ ended_at: expect.anything(), ended_by: "merged" });
  await unmergeContacts(business, company, owner, r5MergedSurvivor, r5MergedAbsorbed);
  await closedDeclaration(r5MergedAbsorbed, r5MergedAbsorbedSolo);
  expect(
    (
      await admin.query("select ended_by from weft.consent_declarations where subject=$1", [
        r5MergedAbsorbed,
      ])
    ).rows[0]?.ended_by,
  ).toBe("merged");

  // A plugin withdrawal while merged closes the other open declaration.
  await mergeContacts(business, company, owner, r5WithdrawSurvivor, r5WithdrawAbsorbed);
  await answer(await token(false, "link", r5WithdrawSurvivor), "yes");
  const withdrawState = (
    await admin.query("select state from weft.consent_receipts where subject=$1", [
      r5WithdrawSurvivor,
    ])
  ).rows[0]?.state;
  await admin.query(
    "update weft.plugin_company_records set value=value||jsonb_build_object('withdrawn',true),version=version+1 where id=$1",
    [withdrawState],
  );
  expect(await status(r5WithdrawSurvivor)).toBe("revoked");
  expect(
    (
      await admin.query(
        "select ended_at, ended_by from weft.consent_declarations where subject=$1",
        [r5WithdrawAbsorbed],
      )
    ).rows[0],
  ).toEqual({ ended_at: expect.anything(), ended_by: "merged" });
  await unmergeContacts(business, company, owner, r5WithdrawSurvivor, r5WithdrawAbsorbed);
  await closedDeclaration(r5WithdrawAbsorbed, r5WithdrawAbsorbedSolo);

  const r5Imported = r5ImportRace[0];
  if (r5Imported.status === "fulfilled") {
    expect(await view(r5ImportA, r5Imported.value)).toBeUndefined();
  }
  expect(await historyFlag(r5ImportA)).toEqual(historyClosed);
  expect(await historyFlag(r5RaceA)).toEqual(historyClosed);

  // R6: a disabled plugin, or a purpose gone from the manifest, still closes.
  const declarationEnd = async (id: string) =>
    (
      await admin.query(
        "select ended_at, ended_by from weft.consent_declarations where subject=$1",
        [id],
      )
    ).rows[0];
  const declaredYes = async (id: string) =>
    (
      await admin.query("select declared_yes_at from weft.consent_declarations where subject=$1", [
        id,
      ])
    ).rows[0]?.declared_yes_at;
  await answer(await token(false, "link", r6DisNo), "no");
  expect(await changePlugin(business, company, owner, "disable", card.id)).toEqual({
    answer: "disabled",
  });
  await mergeContacts(business, company, owner, r6DisOpen, r6DisNo);
  expect(await declarationEnd(r6DisOpen)).toEqual({
    ended_at: expect.anything(),
    ended_by: "merged",
  });
  expect(await changePlugin(business, company, owner, "enable", card.id)).toEqual({
    answer: "enabled",
  });
  await closedDeclaration(r6DisOpen, r6DisOpenSolo);
  await unmergeContacts(business, company, owner, r6DisOpen, r6DisNo);

  await answer(await token(false, "link", r6SepNo), "no");
  expect(await changePlugin(business, company, owner, "disable", card.id)).toEqual({
    answer: "disabled",
  });
  await mergeContacts(business, company, owner, r6SepOpen, r6SepNo);
  await unmergeContacts(business, company, owner, r6SepOpen, r6SepNo);
  expect(await declarationEnd(r6SepOpen)).toEqual({
    ended_at: expect.anything(),
    ended_by: "merged",
  });
  expect(await changePlugin(business, company, owner, "enable", card.id)).toEqual({
    answer: "enabled",
  });
  await closedDeclaration(r6SepOpen, r6SepOpenSolo);

  await answer(await token(false, "link", r6PurpNo), "no");
  const savedPurpose = (
    await admin.query(
      "select manifest#>'{data,consentRequests,suggestions}' as purpose from weft.plugins where id=$1",
      [plugin],
    )
  ).rows[0].purpose;
  await admin.query(
    "update weft.plugins set manifest=manifest #- '{data,consentRequests,suggestions}' where id=$1",
    [plugin],
  );
  await mergeContacts(business, company, owner, r6PurpOpen, r6PurpNo);
  expect(await declarationEnd(r6PurpOpen)).toEqual({
    ended_at: expect.anything(),
    ended_by: "merged",
  });
  await admin.query(
    "update weft.plugins set manifest=jsonb_set(manifest,'{data,consentRequests,suggestions}',$1::jsonb) where id=$2",
    [savedPurpose, plugin],
  );
  await closedDeclaration(r6PurpOpen, r6PurpOpenSolo);
  await unmergeContacts(business, company, owner, r6PurpOpen, r6PurpNo);

  await answer(await token(false, "link", r6YesDis), "yes");
  expect((await historyFlag(r6YesDis))?.declaredYesAt).toEqual(expect.any(String));
  await answer(await token(false, "link", r6YesDisNo), "no");
  expect(await changePlugin(business, company, owner, "disable", card.id)).toEqual({
    answer: "disabled",
  });
  await mergeContacts(business, company, owner, r6YesDis, r6YesDisNo);
  expect(await declaredYes(r6YesDis)).toBeNull();
  expect(await changePlugin(business, company, owner, "enable", card.id)).toEqual({
    answer: "enabled",
  });
  expect(await historyFlag(r6YesDis)).toEqual(historyClosed);
  expect(await view(r6YesDis, r6YesDisSolo)).toBeUndefined();
  await unmergeContacts(business, company, owner, r6YesDis, r6YesDisNo);

  await answer(await token(false, "link", r6YesSep), "yes");
  await answer(await token(false, "link", r6YesSepNo), "no");
  expect(await changePlugin(business, company, owner, "disable", card.id)).toEqual({
    answer: "disabled",
  });
  await mergeContacts(business, company, owner, r6YesSep, r6YesSepNo);
  await unmergeContacts(business, company, owner, r6YesSep, r6YesSepNo);
  expect(await declaredYes(r6YesSep)).toBeNull();
  expect(await changePlugin(business, company, owner, "enable", card.id)).toEqual({
    answer: "enabled",
  });
  expect(await historyFlag(r6YesSep)).toEqual(historyClosed);
  expect(await view(r6YesSep, r6YesSepSolo)).toBeUndefined();

  await answer(await token(false, "link", r6YesPurp), "yes");
  await answer(await token(false, "link", r6YesPurpNo), "no");
  const savedYesPurpose = (
    await admin.query(
      "select manifest#>'{data,consentRequests,suggestions}' as purpose from weft.plugins where id=$1",
      [plugin],
    )
  ).rows[0].purpose;
  await admin.query(
    "update weft.plugins set manifest=manifest #- '{data,consentRequests,suggestions}' where id=$1",
    [plugin],
  );
  await mergeContacts(business, company, owner, r6YesPurp, r6YesPurpNo);
  expect(await declaredYes(r6YesPurp)).toBeNull();
  await admin.query(
    "update weft.plugins set manifest=jsonb_set(manifest,'{data,consentRequests,suggestions}',$1::jsonb) where id=$2",
    [savedYesPurpose, plugin],
  );
  expect(await historyFlag(r6YesPurp)).toEqual(historyClosed);
  expect(await view(r6YesPurp, r6YesPurpSolo)).toBeUndefined();
  await unmergeContacts(business, company, owner, r6YesPurp, r6YesPurpNo);

  // P1: a withdrawal on the absorbed contact closes the survivor.
  await answer(await token(false, "link", r6RootAbsorbed), "yes");
  await mergeContacts(business, company, owner, r6RootSurvivor, r6RootAbsorbed);
  const r6RootState = (
    await admin.query("select state from weft.consent_receipts where subject=$1", [r6RootAbsorbed])
  ).rows[0]?.state;
  await admin.query(
    "update weft.plugin_company_records set value=value||jsonb_build_object('withdrawn',true),version=version+1 where id=$1",
    [r6RootState],
  );
  expect(await declarationEnd(r6RootSurvivor)).toEqual({
    ended_at: expect.anything(),
    ended_by: "merged",
  });
  await closedDeclaration(r6RootSurvivor, r6RootSurvivorSolo);
  await unmergeContacts(business, company, owner, r6RootSurvivor, r6RootAbsorbed);

  // M6 and M7: ended_by merged stays cautious on a later merge.
  await answer(await token(false, "link", r6CarryNo), "no");
  await mergeContacts(business, company, owner, r6Carry, r6CarryNo);
  await unmergeContacts(business, company, owner, r6Carry, r6CarryNo);
  expect((await declarationEnd(r6Carry))?.ended_by).toBe("merged");
  await mergeContacts(business, company, owner, r6SpreadOpen, r6Carry);
  expect(await declarationEnd(r6SpreadOpen)).toEqual({
    ended_at: expect.anything(),
    ended_by: "merged",
  });
  await closedDeclaration(r6SpreadOpen, r6SpreadOpenSolo);
  await unmergeContacts(business, company, owner, r6SpreadOpen, r6Carry);
  await answer(await token(false, "link", r6SpreadYes), "yes");
  expect((await historyFlag(r6SpreadYes))?.declaredYesAt).toEqual(expect.any(String));
  await mergeContacts(business, company, owner, r6SpreadYes, r6Carry);
  expect(await declaredYes(r6SpreadYes)).toBeNull();
  expect(await historyFlag(r6SpreadYes)).toEqual(historyClosed);
  expect(await view(r6SpreadYes, r6SpreadYesSolo)).toBeUndefined();
  await unmergeContacts(business, company, owner, r6SpreadYes, r6Carry);

  // A live withdrawal, with no refusal, still clears a stored declared yes
  // while the plugin is disabled or the purpose is gone from the manifest.
  await answer(await token(false, "link", r6RevDisYes), "yes");
  expect((await historyFlag(r6RevDisYes))?.declaredYesAt).toEqual(expect.any(String));
  await answer(await token(false, "link", r6RevDisLive), "yes");
  const r6RevDisState = (
    await admin.query("select state from weft.consent_receipts where subject=$1", [r6RevDisLive])
  ).rows[0]?.state;
  await admin.query(
    "update weft.plugin_company_records set value=value||jsonb_build_object('withdrawn',true),version=version+1 where id=$1",
    [r6RevDisState],
  );
  expect(await status(r6RevDisLive)).toBe("revoked");
  expect(await changePlugin(business, company, owner, "disable", card.id)).toEqual({
    answer: "disabled",
  });
  await mergeContacts(business, company, owner, r6RevDisYes, r6RevDisLive);
  expect(await declaredYes(r6RevDisYes)).toBeNull();
  expect(await changePlugin(business, company, owner, "enable", card.id)).toEqual({
    answer: "enabled",
  });
  expect(await historyFlag(r6RevDisYes)).toEqual(historyClosed);
  expect(await view(r6RevDisYes, r6RevDisYesSolo)).toBeUndefined();
  await unmergeContacts(business, company, owner, r6RevDisYes, r6RevDisLive);

  await answer(await token(false, "link", r6RevPurpYes), "yes");
  await answer(await token(false, "link", r6RevPurpLive), "yes");
  const r6RevPurpState = (
    await admin.query("select state from weft.consent_receipts where subject=$1", [r6RevPurpLive])
  ).rows[0]?.state;
  await admin.query(
    "update weft.plugin_company_records set value=value||jsonb_build_object('withdrawn',true),version=version+1 where id=$1",
    [r6RevPurpState],
  );
  expect(await status(r6RevPurpLive)).toBe("revoked");
  const savedRevPurpose = (
    await admin.query(
      "select manifest#>'{data,consentRequests,suggestions}' as purpose from weft.plugins where id=$1",
      [plugin],
    )
  ).rows[0].purpose;
  await admin.query(
    "update weft.plugins set manifest=manifest #- '{data,consentRequests,suggestions}' where id=$1",
    [plugin],
  );
  await mergeContacts(business, company, owner, r6RevPurpYes, r6RevPurpLive);
  expect(await declaredYes(r6RevPurpYes)).toBeNull();
  await admin.query(
    "update weft.plugins set manifest=jsonb_set(manifest,'{data,consentRequests,suggestions}',$1::jsonb) where id=$2",
    [savedRevPurpose, plugin],
  );
  expect(await historyFlag(r6RevPurpYes)).toEqual(historyClosed);
  expect(await view(r6RevPurpYes, r6RevPurpYesSolo)).toBeUndefined();
  await unmergeContacts(business, company, owner, r6RevPurpYes, r6RevPurpLive);

  // J6: an only-parent yes is not current when the child already has a second family link.
  const soleAlreadyParent = await createContact(business, company, owner, {
    kind: "person",
    name: "Sole Already Parent",
    siteId,
  });
  const soleAlreadyOther = await createContact(business, company, owner, {
    kind: "person",
    name: "Sole Already Other",
    siteId,
  });
  await linkChildFamily(soleAlready, soleAlreadyParent);
  await linkChildFamily(soleAlready, soleAlreadyOther);
  const soleAlreadyTicket = await familyTicket(soleAlready, "soleParent", soleAlreadyParent);
  if (!soleAlreadyTicket) throw Error("missing sole already ticket");
  await answer(soleAlreadyTicket, "yes");
  expect(await historyFlag(soleAlready)).toEqual(historyClosed);
  expect(await view(soleAlready, soleAlreadySolo)).toBeUndefined();
  await changeCard("1", {});

  const survivor = await createContact(business, company, owner, {
    kind: "person",
    name: "Survivor",
    siteId,
  });
  const oldLink = (await issueAssetLink(business, company, owner, combined))?.split("#")[1];
  if (!oldLink) throw Error("missing joint link");
  const inaccessible = async () => {
    for (const id of [absorbed, shared, survivor]) {
      expect(await listContactPrivateAssets(business, company, owner, id)).not.toContainEqual(
        expect.objectContaining({ id: combined }),
      );
      expect(await view(id, combined)).toBeUndefined();
    }
    expect(await openAssetDownload(business, company, owner, combined, oldLink)).toBeUndefined();
    expect(await issueAssetLink(business, company, owner, combined)).toBeUndefined();
  };
  expect(await view(shared, combined)).toBeDefined();
  await admin.query(
    "update weft.record_subjects set ended_at=now() where record_id=$1 and subject_id=$2 and kind='asset'",
    [combined, absorbed],
  );
  await inaccessible();
  await admin.query(
    "update weft.record_subjects set ended_at=null where record_id=$1 and subject_id=$2 and kind='asset'",
    [combined, absorbed],
  );
  expect(await view(shared, combined)).toBeDefined();
  await mergeContacts(business, company, owner, survivor, absorbed);
  expect(await status(survivor)).toBe("none");
  await inaccessible();

  const disappearing = await createContact(business, company, owner, {
    kind: "person",
    name: "Other",
    siteId,
  });
  const merged = await token(false, "link", disappearing);
  await mergeContacts(business, company, owner, child, disappearing);
  expect(await read(merged)).toBeNull();
  const deleted = await createContact(business, company, owner, {
    kind: "person",
    name: "Removed",
    siteId,
  });
  const abandoned = await token(false, "link", deleted);
  await admin.query("delete from weft.contacts where id=$1", [deleted]);
  expect(await read(abandoned)).toBeNull();
  expect(await rights(subject, "erase")).toMatchObject({ review: true });
  expect(await receipts(child)).toHaveLength(1);
});

it("commits interactive sheets, decisions and audit exactly once and rolls back a late error", async () => {
  const publisher = generateKeyPairSync("ed25519"),
    reviewer = generateKeyPairSync("ed25519");
  const trust = parsePrivateTrustConfig(
    encodePrivateTrustConfig({
      reviewerActive: reviewer.publicKey,
      publishers: { bottega: [publisher.publicKey] },
    }),
  );
  const card = JSON.parse(
    await readFile(new URL("../../../../examples/workshop/manifest.json", import.meta.url), "utf8"),
  );
  // This package is data only: it carries no file for a screen.
  delete card.screens;
  const manifest = JSON.stringify(card);
  const id = "com.example.workshop";
  expect(checkManifestJson(manifest)).toMatchObject({ ok: true });
  const raw = JSON.stringify(
    createPrivatePluginPackage({
      companyId: company,
      files: { "manifest.json": manifest },
      publisherPrivateKey: publisher.privateKey,
      reviewerPrivateKey: reviewer.privateKey,
    }),
  );
  const preview = inspectPrivatePluginPackage(raw, company, trust, "en");
  if (!preview.ok) throw Error(preview.answer);
  expect(
    await installPrivatePlugin(business, company, owner, raw, preview.preview.consentDigest, {
      trust,
    }),
  ).toEqual({ answer: "installed" });
  const pkg = await loadPrivatePlugin(jobs, company, id, null, { trust });
  if (pkg?.answer !== "verified") throw Error("unverified");
  const { personRights } = await import("../../src/rights.ts");
  const site = await createSite(business, company, owner, "Workshop");
  const target = {
    slot: "contact.detail.tab",
    contact: await createContact(business, company, owner, {
      kind: "person",
      name: "Workshop sample",
      siteId: site,
    }),
  };
  const call = (args: object, actor = owner) =>
    pluginFlow(
      business,
      jobs,
      company,
      actor,
      id,
      { generation: pkg.revision, target, ...args },
      { trust },
    );
  const initial = await call({ phase: "open" });
  expect(initial).toMatchObject({ status: "ok", editable: true });
  const guarded = JSON.parse(manifest);
  guarded.id = "com.example.guarded";
  const proof = "shared.proof",
    state = "shared.state";
  guarded.data.adds.companyRecordTypes = [...guarded.data.adds.companyRecordTypes, proof, state];
  guarded.data.companySchemas = {
    ...guarded.data.companySchemas,
    [proof]: { immutable: true },
    [state]: {
      visibility: "all",
      publicFields: { use: "text", ref: "text", withdrawn: "boolean", when: "timestamp" },
    },
  };
  guarded.data.consentEvidence = {
    proof,
    state,
    purposes: ["archive"],
    healthPurposes: ["archive"],
    fields: { purpose: "use", proofRef: "ref", revoked: "withdrawn", revokedAt: "when" },
  };
  guarded.data.purposeErasure = {
    version: 1,
    records: [
      { resource: proof, purpose: "archive", erase: "record" },
      { resource: state, purpose: "archive", erase: "record" },
      // Only the protected block belongs to the purpose; the rest of the sheet stays.
      { resource: "workshop.sheet", purpose: "archive", erase: "parts", parts: [{ path: "code" }] },
    ],
  };
  for (const resource of [proof, state]) {
    guarded.data.grants.push(
      ...saluti.data.grants
        .filter((g) => g.resource === "saluti.greeting")
        .map((g) => ({
          ...g,
          resource,
          ...(resource === proof && g.op === "update" ? { fields: ["label"] } : {}),
        })),
      { resource, op: "link", fields: ["subject"] },
    );
  }
  const flow = guarded.ui[0].content.flow;
  flow.purpose = "archive";
  flow.access = "owner";
  flow.manual = "details";
  flow.blocks.find((b: { name: string }) => b.name === "code").protected = true;
  guarded.ui[2].content.flow.access = "owner";
  const signed = JSON.stringify(
    createPrivatePluginPackage({
      companyId: company,
      files: { "manifest.json": JSON.stringify(guarded) },
      publisherPrivateKey: publisher.privateKey,
      reviewerPrivateKey: reviewer.privateKey,
    }),
  );
  const checked = inspectPrivatePluginPackage(signed, company, trust, "en");
  if (!checked.ok) throw Error(checked.answer);
  expect(
    await installPrivatePlugin(business, company, owner, signed, checked.preview.consentDigest, {
      trust,
    }),
  ).toEqual({ answer: "installed" });
  const installed = await loadPrivatePlugin(jobs, company, guarded.id, null, { trust });
  if (installed?.answer !== "verified") throw Error("unverified");
  const guard = (data: object, actor = owner) =>
    pluginFlow(
      business,
      jobs,
      company,
      actor,
      guarded.id,
      { generation: installed.revision, target, ...data },
      { trust },
    );
  expect(await guard({ phase: "open", target: { slot: "app.menu" } }, sales)).toMatchObject({
    status: "permission_lost",
  });
  const missing = await guard({ phase: "open" });
  expect(missing).toMatchObject({ mode: "manual", subject: target.contact, requestable: false });
  if (!("stamp" in missing)) throw Error("missing manual stamp");
  const manual = {
    phase: "calculate",
    mode: "manual",
    stamp: missing.stamp,
    values: { width: 42, finish: "oak" },
    decisions: {},
  };
  expect(await guard({ ...manual, values: { ...manual.values, code: "hidden" } })).toMatchObject({
    status: "invalid",
  });
  expect(await guard(manual)).toMatchObject({ status: "ok" });
  expect(await guard({ ...manual, mode: undefined })).toMatchObject({ status: "consent_missing" });
  const context: PluginContextTarget = {
    companyId: company,
    actor: owner,
    pluginId: guarded.id,
    publisher: "bottega",
    operation: "core.plugin.records@1",
    targetId: target.contact,
  };
  const bearer = await issuePluginContext(business, context);
  if (!bearer) throw Error("Missing context");
  const evidence = { use: "archive", ref: "document", withdrawn: false, when: null };
  for (const [resource, recordKey] of [
    [proof, "document"],
    [state, "decision"],
  ] as const) {
    expect(
      await writePluginRecord(business, context, bearer, {
        op: "create",
        resource,
        recordKey,
        fields: { label: "Example", value: resource === proof ? "private" : evidence },
        policy: { subjects: [target.contact] },
      }),
    ).toMatchObject({ status: "saved" });
  }
  // A positive status alone cannot bind a sheet to an unrelated state.
  // Sort an unlinked lookalike first to make this choice deterministic.
  await admin.query(
    `insert into weft.plugin_company_records(company_id,plugin,id,resource,record_key,label,value)
      select company_id,id,'00000000-0000-0000-0000-000000000003',$3,'unlinked','Sample',$4
      from weft.plugins where company_id=$1 and plugin_id=$2`,
    [company, guarded.id, state, evidence],
  );
  const live = await guard({ phase: "open" });
  expect(live).toMatchObject({ mode: "live" });
  if (!("stamp" in live)) throw Error("missing live stamp");
  expect(await guard(manual)).toMatchObject({ status: "consent_missing" });
  const ready = {
    ...manual,
    phase: "confirm",
    request: randomUUID(),
    stamp: live.stamp,
    mode: "live",
    values: { ...manual.values, code: "private" },
    decisions: { code: { action: "correct", text: "private correction" } },
  };
  expect(await guard(ready)).toMatchObject({ status: "ok", saved: { version: 1 } });
  // Closing a proof link alone is not a contrary decision. Keep the signed sheet read-only.
  const unlinked = await admin.query(
    `update weft.record_subjects l set ended_at=now() from weft.plugin_company_records d
      where l.company_id=$1 and l.kind='plugin' and l.record_id=d.id and l.subject_id=$2
        and d.resource=$3 and d.record_key='document' returning l.record_id`,
    [company, target.contact, proof],
  );
  expect(unlinked.rowCount).toBe(1);
  expect(await guard({ phase: "open" })).toMatchObject({
    consent: "none",
    mode: "revoked",
    editable: false,
    saved: { number: 1 },
  });
  await admin.query(
    "update weft.record_subjects set ended_at=null where kind='plugin' and record_id=$1 and subject_id=$2",
    [unlinked.rows[0].record_id, target.contact],
  );
  expect(
    await writePluginRecord(business, context, bearer, {
      op: "update",
      resource: state,
      recordKey: "decision",
      expectedVersion: 1,
      fields: { value: { ...evidence, withdrawn: true, when: new Date().toISOString() } },
    }),
  ).toMatchObject({ status: "saved" });
  expect(await sweepPurposeErasures(jobs, company)).toBeGreaterThan(0);
  expect(await guard(ready)).toMatchObject({ status: "consent_missing" });
  const reopened = await guard({ phase: "open" });
  expect(reopened).toMatchObject({
    mode: "revoked",
    editable: false,
    saved: {
      number: 1,
      removed: ["code"],
      values: { width: 42 },
      decisions: {},
      output: { summary: [], rows: [] },
    },
  });
  expect(JSON.stringify(reopened)).not.toContain("private");
  if (!("stamp" in reopened)) throw Error("missing revoked stamp");
  const revoked = { mode: "revoked", stamp: reopened.stamp };
  expect(await guard({ ...revoked, phase: "internal" })).toMatchObject({
    saved: { number: 1, removed: ["code"] },
  });
  expect(await guard({ ...revoked, phase: "print" })).toMatchObject({
    saved: { values: { width: 42 } },
  });
  expect(await guard({ ...manual, ...revoked })).toMatchObject({ status: "consent_missing" });
  if (!initial.stamp) throw Error("missing stamp");
  const commit = {
    phase: "confirm",
    stamp: initial.stamp,
    mode: "live",
    values: { width: 42, finish: "oak", code: "panel" },
    decisions: { code: { action: "correct", text: "A42" } },
    request: randomUUID(),
  };
  expect(await call({ ...commit, decisions: {} })).toMatchObject({ status: "invalid" });
  expect(await call(commit, sales)).toMatchObject({ status: "permission_lost" });
  const result = await Promise.all([call(commit), call(commit)]);
  for (const answer of result)
    expect(answer).toMatchObject({
      status: "ok",
      saved: { number: 1, version: 1, decisions: commit.decisions },
    });
  expect(await call({ ...commit, request: randomUUID() })).toMatchObject({
    status: "version_changed",
  });
  expect(await call({ ...commit, values: { ...commit.values, width: 43 } })).toMatchObject({
    status: "version_changed",
  });
  const updated = await call({ phase: "open" });
  if (!updated.stamp) throw Error("missing stamp");
  const second = { ...commit, request: randomUUID(), stamp: updated.stamp };
  if (!updated.saved) throw Error("Missing signature");
  const signature = updated.saved;
  const foreign = await createContact(business, company, owner, {
    kind: "person",
    name: "Unrelated",
    siteId: site,
  });
  expect(
    await call({ phase: "open", target: { ...target, contact: foreign, sheet: signature.id } }),
  ).toMatchObject({ status: "permission_lost" });
  const link = await admin.query(
    "select subject_id from weft.record_subjects where kind='plugin' and record_id=$1 and restricted",
    [signature.id],
  );
  expect(link.rows).toEqual([{ subject_id: target.contact }]);
  // Probe phase two directly. A stale input must not depend on the earlier TypeScript check.
  const submit = {
    values: commit.values,
    decisions: commit.decisions,
    template: signature.template,
    output: signature.output,
  };
  const direct = (
    stamp: string,
    generation = pkg.revision,
    digest = pkg.packageDigest,
    request = randomUUID(),
    who = owner,
    identity = target,
    fingerprint: string | null = "a".repeat(64),
    payload: object = submit,
  ) =>
    asViewer(
      business,
      company,
      who,
      async (c) =>
        (
          await c.query("select weft.plugin_flow($1,$2,$3,$4,$5,$6,$7,$8) as response", [
            id,
            generation,
            digest,
            identity,
            stamp,
            request,
            fingerprint,
            payload,
          ])
        ).rows[0].response,
    );
  expect(await direct(initial.stamp)).toMatchObject({ status: "version_changed" });
  for (const [fingerprint, payload] of [
    [null, submit],
    ["wrong", submit],
    ["a".repeat(64), { values: {}, decisions: {} }],
    ["a".repeat(64), { ...submit, values: [] }],
    ["a".repeat(64), { ...submit, decisions: [] }],
  ] as const) {
    expect(
      await direct(
        updated.stamp,
        pkg.revision,
        pkg.packageDigest,
        randomUUID(),
        owner,
        target,
        fingerprint,
        payload,
      ),
    ).toMatchObject({ status: "permission_lost" });
  }
  const wrongMode = { ...target, mode: "manual" };
  expect(
    await direct(updated.stamp, pkg.revision, pkg.packageDigest, randomUUID(), owner, wrongMode),
  ).toMatchObject({ status: "consent_missing" });
  expect(await call({ phase: "check", mode: "live", stamp: initial.stamp })).toMatchObject({
    status: "version_changed",
  });
  expect(await direct(updated.stamp, randomUUID())).toMatchObject({ status: "plugin_updated" });
  expect(await direct(updated.stamp, pkg.revision, "0".repeat(64))).toMatchObject({
    status: "plugin_updated",
  });
  // Probe SQL admission independently of manifest validation and package loading.
  const stored = (
    await admin.query("select id,manifest from weft.plugins where company_id=$1 and plugin_id=$2", [
      company,
      id,
    ])
  ).rows[0];
  const setSpec = async (value: object) => {
    await admin.query(
      "with changed as (update weft.plugins set manifest=$1 where id=$2 returning id) update weft.private_plugin_packages set manifest=$1 where plugin in (select id from changed)",
      [value, stored.id],
    );
    // Keep generation fixed to exercise the operation check, not the rotation trigger.
    await admin.query("update weft.plugins set context_revision=$1 where id=$2", [
      pkg.revision,
      stored.id,
    ]);
  };
  try {
    const noConfirm = structuredClone(stored.manifest);
    delete noConfirm.ui[0].content.flow.confirm;
    await setSpec(noConfirm);
    expect(await direct(updated.stamp)).toMatchObject({ status: "permission_lost" });
    const strict = structuredClone(stored.manifest);
    strict.ui[0].content.flow.purpose = "archive";
    await setSpec(strict);
    expect(await direct(updated.stamp)).toMatchObject({ status: "consent_missing" });
  } finally {
    await setSpec(stored.manifest);
  }
  await admin.query("begin");
  try {
    await admin.query("select pg_advisory_xact_lock(hashtextextended('weft.team:'||$1::text,0))", [
      company,
    ]);
    const trying = direct(initial.stamp);
    try {
      await expect
        .poll(
          async () =>
            (
              await admin.query(
                "select count(*)::int as n from pg_locks where locktype='advisory' and not granted and pg_backend_pid()=any(pg_blocking_pids(pid))",
              )
            ).rows[0].n,
          { timeout: 1500 },
        )
        .toBeGreaterThan(0);
    } finally {
      await admin.query("rollback");
      await trying;
    }
  } finally {
    await admin.query("rollback");
  }
  const replayActor = await actor(
    await createPerson(
      business,
      company,
      owner,
      { name: "Operator", email: "operator@example.test" },
      hash,
    ),
  );
  const roles = await readRoles(business, company, owner);
  const role = (key: string) => {
    const found = roles.find((r) => r.readyKey === key);
    if (!found) throw Error("role");
    return found.id;
  };
  await setPersonSites(business, company, owner, replayActor.id, [site]);
  await setPersonRoles(business, company, owner, replayActor.id, [role("sales")]);
  const mine = {
    ...target,
    contact: await createContact(business, company, replayActor, {
      kind: "person",
      name: "Assigned",
      siteId: site,
    }),
  };
  const own = await call({ phase: "open", target: mine }, replayActor);
  if (!("stamp" in own)) throw Error("missing operator stamp");
  const operatorCommit = { ...commit, target: mine, stamp: own.stamp, request: randomUUID() };
  const mineResult = await call(operatorCommit, replayActor);
  if (!mineResult.saved) throw Error("missing operator sheet");
  const mineArchive = {
    phase: "open",
    target: { slot: "archive", contact: mine.contact, sheet: mineResult.saved.id },
  };
  // Simulate reassignment with an identical request body. Actor identity is server-side.
  await admin.query("update weft.contacts set assignee=$1 where id=$2", [owner.id, mine.contact]);
  expect(await call(operatorCommit)).toMatchObject({ status: "version_changed" });
  await admin.query("update weft.contacts set assignee=$1 where id=$2", [
    replayActor.id,
    mine.contact,
  ]);
  await setPersonRoles(business, company, owner, replayActor.id, [role("read_only")]);
  expect(await call({ phase: "open", target: mine }, replayActor)).toMatchObject({
    status: "ok",
    editable: false,
  });
  expect(await call({ phase: "open", target }, replayActor)).toMatchObject({
    status: "permission_lost",
  });
  // Isolate the explicit site and assignee checks from the shared policy's duplicate checks.
  const policy = (
    await admin.query(
      "select pg_get_functiondef('weft.company_contact_allowed(uuid,weft.contacts,boolean,boolean)'::regprocedure) as body",
    )
  ).rows[0].body;
  try {
    await admin.query(
      "create or replace function weft.company_contact_allowed(viewer uuid,c weft.contacts,restricted boolean,writing boolean) returns boolean language sql stable set search_path='' as $$select true$$",
    );
    expect(await call({ phase: "open", target }, replayActor)).toMatchObject({
      status: "permission_lost",
    });
    expect(await call(mineArchive)).toMatchObject({ status: "permission_lost" });
    expect(await call(mineArchive, replayActor)).toMatchObject({ status: "ok" });
    await setPersonSites(business, company, owner, replayActor.id, []);
    expect(await call(mineArchive, replayActor)).toMatchObject({ status: "permission_lost" });
    expect(await call({ phase: "open", target: mine }, replayActor)).toMatchObject({
      status: "permission_lost",
    });
  } finally {
    await admin.query(policy);
  }
  await admin.query(`create function weft.interrupt_sheet() returns trigger language plpgsql as $$begin raise exception 'interrupted'; end$$;
 create trigger interrupt_sheet before insert on weft.audit_facts for each row when (new.action_id='core.plugin.record.created') execute function weft.interrupt_sheet()`);
  try {
    await expect(call(second)).rejects.toThrow("interrupted");
  } finally {
    await admin.query(
      "drop trigger interrupt_sheet on weft.audit_facts;drop function weft.interrupt_sheet()",
    );
  }
  expect(await call({ phase: "open" })).toEqual(updated);
  expect(await call(second)).toMatchObject({ saved: { version: 2, number: 3 } });
  expect(await call({ phase: "open", target: { slot: "app.menu" } })).toMatchObject({
    status: "ok",
    editable: false,
  });
  const connect = vi.spyOn(business, "connect");
  try {
    expect(await call({ phase: "open", generation: randomUUID() })).toMatchObject({
      status: "plugin_updated",
    });
    expect(connect).not.toHaveBeenCalled();
  } finally {
    connect.mockRestore();
  }
  await setPersonSites(business, company, owner, owner.id, []);
  expect(await call({ phase: "open" })).toMatchObject({ status: "permission_lost" });
  await setPersonSites(business, company, owner, owner.id, [site]);
  const archive = { slot: "archive", contact: target.contact, sheet: signature.id };
  const openArchive = { phase: "open", target: archive };
  expect(await guard({ ...openArchive, generation: pkg.revision })).toMatchObject({
    status: "permission_lost",
  });
  if (!reopened.saved) throw Error("missing restricted sheet");
  const restricted = { phase: "open", target: { ...archive, sheet: reopened.saved.id } };
  expect(await guard(restricted)).toMatchObject({ status: "ok" });
  await setPersonSites(business, company, owner, replayActor.id, [site]);
  await setPersonRoles(business, company, owner, replayActor.id, [role("sales")]);
  await admin.query("update weft.contacts set assignee=$1 where id=$2", [
    replayActor.id,
    target.contact,
  ]);
  try {
    expect(await call(openArchive, replayActor)).toMatchObject({ status: "ok" });
    expect(await guard(restricted, replayActor)).toMatchObject({ status: "permission_lost" });
    const grants = await admin.query(
      "update weft.role_grants set fields=array_remove(fields,'notes') where role_id=$1 and resource='contact' and operation='read' and 'notes'=any(fields) returning id",
      [role("sales")],
    );
    try {
      expect(grants.rowCount).toBe(1);
      expect(await call(openArchive, replayActor)).toMatchObject({ status: "permission_lost" });
    } finally {
      for (const g of grants.rows)
        await admin.query(
          "update weft.role_grants set fields=array_append(fields,'notes') where id=$1",
          [g.id],
        );
    }
  } finally {
    await admin.query("update weft.contacts set assignee=$1 where id=$2", [
      owner.id,
      target.contact,
    ]);
  }
  await perform("disable", id);
  expect(await direct(updated.stamp)).toMatchObject({ status: "plugin_disabled" });
  expect(await call(second)).toMatchObject({ status: "plugin_disabled" });
  const preserved = await call({ phase: "open", target: archive });
  expect(preserved).toMatchObject({ status: "ok", saved: signature, editable: false });
  if (!("stamp" in preserved)) throw Error("missing archive");
  expect(await call({ phase: "print", target: archive, stamp: preserved.stamp })).toMatchObject({
    status: "permission_lost",
  });
  expect(await call({ ...openArchive, generation: randomUUID() })).toMatchObject({
    status: "permission_lost",
  });
  expect(await call({ phase: "internal", target: archive, stamp: "0".repeat(64) })).toMatchObject({
    status: "version_changed",
  });
  await perform("uninstall", id);
  await expire(id);
  await sweepPlugins(jobs, company);
  expect((await admin.query("select id from weft.plugins where plugin_id=$1", [id])).rowCount).toBe(
    0,
  );
  expect(await call({ phase: "internal", target: archive, stamp: preserved.stamp })).toMatchObject({
    saved: signature,
  });
  expect(await call({ phase: "open", target: { ...archive, contact: foreign } })).toMatchObject({
    status: "permission_lost",
  });
  expect(await personRights(business, company, owner, target.contact, "export")).toMatchObject({
    review: true,
  });
  expect(await personRights(business, company, owner, target.contact, "erase")).toMatchObject({
    review: true,
  });
  expect(await call({ phase: "open", target: archive })).toMatchObject({
    status: "permission_lost",
  });
}, 30000);

/** The example package with its line flow as 0115 shipped it, for the compatibility tests. */
function legacyLine<T extends Record<string, string>>(files: T): T {
  const manifest = JSON.parse(String(files["manifest.json"]));
  const flow = manifest.ui[1].content.flow;
  const keep = ["details", "width", "finish", "pieces", "sideA", "code", "sideB", "note"];
  flow.blocks = flow.blocks
    .filter(
      (b: { name?: string; label: string; component: string }) =>
        keep.includes(b.name ?? b.label) || ["summary", "table", "preview"].includes(b.component),
    )
    .map((b: Record<string, unknown>) => {
      const { when, person, prefill, ...rest } = b;
      return rest;
    });
  delete flow.propose;
  return { ...files, "manifest.json": JSON.stringify(manifest) } as T;
}

it("runs an executable flow through the host with bounded reads, immutable lines and fresh authority", async () => {
  const { workshopFiles } = await import("../../../../examples/workshop/package.ts");
  const {
    addQuoteLine,
    removeQuoteLine,
    createQuote,
    selectRegime,
    createPriceList,
    createProduct,
    createVariant,
    setPrice,
    listPrices,
    VENDITE_ID,
  } = await import("../../src/index.ts");
  const gate = await import("../../src/plugin-runner/gate.ts");
  const tenant = randomUUID(),
    person = await newCompany(tenant, "Workshop");
  const base = [business, tenant, person] as const;
  const site = await createSite(...base, "Workshop");
  const [contact, another] = [
    await createContact(...base, { kind: "person", name: "Sample", siteId: site }),
    await createContact(...base, { kind: "person", name: "Other", siteId: site }),
  ].sort() as [string, string];
  const store = await mkdtemp(join(tmpdir(), "workshop-store-"));
  const checkoutRoot = await makeReadyBarrierRoot();
  const publisher = generateKeyPairSync("ed25519"),
    reviewer = generateKeyPairSync("ed25519");
  const trust = parsePrivateTrustConfig(
    encodePrivateTrustConfig({
      reviewerActive: reviewer.publicKey,
      publishers: { bottega: [publisher.publicKey] },
    }),
  );
  const options = { trust, store, checkoutRoot };
  // This test keeps the 0115 line flow: no conditions, people, sheet reads or proposals.
  // A flow without the new parts must read, confirm and refuse exactly as before.
  const files = legacyLine(
    workshopFiles(join(import.meta.dirname, "../../../../examples/workshop")),
  );
  const pluginId = "com.example.workshop";
  const raw = JSON.stringify(
    createPrivatePluginPackage({
      companyId: tenant,
      files,
      publisherPrivateKey: publisher.privateKey,
      reviewerPrivateKey: reviewer.privateKey,
    }),
  );
  const pkg = inspectPrivatePluginPackage(raw, tenant, trust, "en");
  if (!pkg.ok) throw Error(pkg.answer);
  let replacement: unknown,
    hostCall = false,
    contextDenied = false;
  let between: (() => Promise<void>) | undefined;
  const inputs: Record<string, unknown>[] = [];
  const launch = vi.spyOn(supervisor, "startTargetSupervisor").mockResolvedValue({
    async run(work: supervisor.SupervisedWork) {
      const signal = AbortSignal.timeout(8000);
      expect(await work.current(signal)).toBe(true);
      let input: unknown;
      await work.start((x) => {
        input = x;
        inputs.push((x as { context: Record<string, unknown> }).context);
      }, signal);
      if (contextDenied) return "context_denied";
      if (hostCall)
        expect(
          await work.call(
            {
              id: "test",
              method: "actions.call",
              token: work.token,
              params: { ref: "sales.orders.list@1", input: {} },
            },
            signal,
          ),
        ).toMatchObject({ ok: false });
      const path = join(store, work.digest + ".mjs");
      expect(await readFile(path, "utf8")).toEqual(files["plugin.mjs"]);
      const result = JSON.parse(
        execFileSync(process.execPath, [path], {
          input: JSON.stringify({ type: "start", token: work.token, input, result: true }) + "\n",
          encoding: "utf8",
          timeout: 5000,
          env: {},
        }),
      );
      expect(result.token).toBe(work.token);
      work.result?.(replacement ?? result.result);
      await between?.();
      return "complete";
    },
    async close() {},
  });
  const barrier = vi.spyOn(gate, "targetBarrierStatus");
  try {
    expect(await installPrivatePlugin(...base, raw, pkg.preview.consentDigest, options)).toEqual({
      answer: "installed",
    });
    const verified = await loadPrivatePlugin(jobs, tenant, pluginId, null, options);
    if (verified?.answer !== "verified") throw Error("unverified " + verified?.answer);
    const generation = verified.revision;
    const plugin = (
      await admin.query("select id from weft.plugins where company_id=$1 and plugin_id=$2", [
        tenant,
        pluginId,
      ])
    ).rows[0].id;
    const menu = { slot: "app.menu" };
    const call = (target: object, data: object = {}) =>
      pluginFlow(
        business,
        jobs,
        tenant,
        person,
        pluginId,
        { generation, target, phase: "open", ...data },
        options,
      );
    const open = async (target: object) => {
      const state = await call(target);
      expect(state.status).toBe("ok");
      if (!("stamp" in state)) throw Error("no stamp");
      return { stamp: state.stamp, mode: state.mode };
    };
    const catalog = async (count: number, bytes: number) =>
      admin.query(
        "insert into weft.plugin_company_records(company_id,plugin,resource,record_key,label,value,company_scoped) select $1,$2,'workshop.stock',gen_random_uuid()::text,'Sample',to_jsonb(repeat('a',$4)),true from generate_series(1,$3)",
        [tenant, plugin, count, bytes],
      );
    await catalog(17, 5000);
    const policy = (
      await admin.query(
        "select pg_get_functiondef('weft.company_access(uuid,text,text)'::regprocedure) as body",
      )
    ).rows[0].body;
    try {
      await admin.query(
        "create or replace function weft.company_access(viewer uuid,plugin_name text,resource_name text) returns boolean language sql set search_path='' as $$select false$$",
      );
      expect(await call(menu)).toMatchObject({ status: "permission_lost" });
    } finally {
      await admin.query(policy);
    }
    const calculate = {
      ...(await open(menu)),
      phase: "calculate",
      values: { width: 42, finish: ["oak"] },
      decisions: {},
    };
    expect(await call(menu, calculate)).toMatchObject({
      status: "ok",
      output: { rows: [["oak", "420 mm"]] },
    });
    expect(inputs.at(-1)?.catalog).toHaveLength(17);
    for (const bad of [
      { rows: [], summary: [], extra: true },
      { rows: [["wrong"]], summary: [] },
      { rows: [], summary: [["x", "\u0001"]] },
      { rows: [], summary: [["x", "\u202e"]] },
      { rows: Array(32).fill(["a".repeat(256), "b".repeat(256)]), summary: [] },
    ]) {
      replacement = bad;
      expect(await call(menu, calculate)).toMatchObject({ status: "invalid_output" });
    }
    replacement = undefined;
    hostCall = true;
    expect(await call(menu, calculate)).toMatchObject({ status: "unavailable" });
    hostCall = false;
    contextDenied = true;
    expect(await call(menu, calculate)).toMatchObject({ status: "plugin_updated" });
    contextDenied = false;
    await catalog(483, 2);
    expect(await call(menu, { ...calculate, ...(await open(menu)) })).toMatchObject({
      status: "ok",
    });
    expect(inputs.at(-1)?.catalog).toHaveLength(500);
    await catalog(1, 1);
    expect(await call(menu)).toMatchObject({ status: "too_many_records" });
    await admin.query("delete from weft.plugin_company_records where plugin=$1", [plugin]);
    await catalog(400, 5400);
    expect(await call(menu)).toMatchObject({ status: "too_many_records" });
    await admin.query("delete from weft.plugin_company_records where plugin=$1", [plugin]);
    const entry = { slot: "contact.detail.tab", contact };
    const confirmation = {
      phase: "confirm",
      values: { width: 42, finish: "oak", code: "A" },
      decisions: { code: { action: "include" } },
      request: randomUUID(),
    };
    expect(await call(entry, { ...confirmation, ...(await open(entry)) })).toMatchObject({
      status: "ok",
      saved: { output: { rows: [["oak", "420 mm"]] } },
    });
    expect(await installOfficialPlugin(...base, "com.weft.tax-it")).toMatchObject({
      answer: "installed",
    });
    barrier.mockResolvedValue("barrier_ready");
    expect(await installOfficialPlugin(...base, VENDITE_ID)).toMatchObject({ answer: "installed" });
    await selectRegime(...base, "it");
    const product = await createProduct(...base, "Board");
    const variant = await createVariant(...base, product, "Oak");
    const priceList = await createPriceList(...base, "Prices", "EUR", true);
    await setPrice(...base, priceList, variant, 12000n);
    const price = (await listPrices(...base)).find((p) => p.variantId === variant);
    if (!price) throw Error("no price");
    const quote = await createQuote(...base, contact, "Panels");
    const line = await addQuoteLine(...base, quote, {
      kind: "vendite.product",
      priceId: price.id,
      category: "standard",
      body: "Hidden",
      quantity: 1,
    });
    const row = { slot: "sales.quote.line", quote, line, revision: 1 };
    const manual = await open(row);
    expect(manual.mode).toBe("manual");
    expect(await call({ ...row, revision: 2 })).toMatchObject({ status: "version_changed" });
    expect(await call({ ...row, line: randomUUID() })).toMatchObject({ status: "version_changed" });
    expect(
      await call(row, {
        ...manual,
        phase: "calculate",
        values: confirmation.values,
        decisions: {},
      }),
    ).toMatchObject({ status: "ok" });
    expect(inputs.at(-1)).not.toHaveProperty("document");
    expect(inputs.at(-1)?.line).not.toHaveProperty("body");
    expect(inputs.at(-1)?.line).toMatchObject({ id: line, quantity: 1 });
    expect(inputs.at(-1)?.totals).toBeTruthy();
    const request = async (choice: "yes" | "no", review: boolean, subject = contact) => {
      const issued = await issueConsent(...base, {
        plugin,
        purpose: "archive",
        subject,
        channel: "link",
        review,
        role: "self",
      });
      if (!issued?.token) throw Error("missing consent request");
      expect(await answerConsent(business, tenant, issued.token, { choice })).toHaveProperty(
        "confirmation",
      );
    };
    // A withdrawn proof must stop a calculation even before the first signature.
    const empty = { ...entry, contact: another };
    await request("yes", false, another);
    const granted = await open(empty);
    expect(granted.mode).toBe("live");
    between = async () => request("no", true, another);
    try {
      expect(
        await call(empty, { ...confirmation, request: randomUUID(), ...granted }),
      ).toMatchObject({ status: "consent_missing" });
    } finally {
      between = undefined;
    }
    const blocked = await call(empty);
    expect(blocked).toMatchObject({ mode: "revoked", editable: false });
    expect(blocked.saved).toBeUndefined();
    await request("no", false);
    expect(await call(entry)).toMatchObject({
      mode: "manual",
      consent: "no",
      editable: true,
      requestable: true,
    });
    const addPanel = (quoteId: string) =>
      addQuoteLine(...base, quoteId, {
        kind: "vendite.product",
        priceId: price.id,
        category: "standard",
        body: "Panel",
        quantity: 1,
      });
    const extra = { ...row, line: await addPanel(quote) };
    const signedLine = await call(extra, {
      ...confirmation,
      request: randomUUID(),
      ...(await open(extra)),
    });
    if (!signedLine.saved) throw Error("missing draft line signature");
    const sheet = { slot: "archive", contact, sheet: signedLine.saved.id };
    expect(await call(sheet)).toMatchObject({ lineRemoved: false, saved: signedLine.saved });
    await removeQuoteLine(...base, quote, extra.line);
    const removed = await call(sheet);
    expect(removed).toMatchObject({ lineRemoved: true, editable: false, saved: signedLine.saved });
    expect(await call(sheet, { phase: "internal", stamp: removed.stamp })).toMatchObject({
      lineRemoved: true,
      saved: signedLine.saved,
    });
    expect(await call(extra)).toMatchObject({ status: "version_changed" });
    const colleague = await actor(
      await createPerson(...base, { name: "Colleague", email: "panel-reader@example.test" }, hash),
    );
    const role = (await readRoles(...base)).find((r) => r.readyKey === "sales");
    if (!role) throw Error("missing role");
    await setPersonSites(...base, colleague.id, [site]);
    await setPersonRoles(...base, colleague.id, [role.id]);
    const readLine = () =>
      pluginFlow(
        business,
        jobs,
        tenant,
        colleague,
        pluginId,
        { generation, target: sheet, phase: "open" },
        options,
      );
    await admin.query("update weft.contacts set assignee=$1 where id=$2", [colleague.id, contact]);
    try {
      expect(await readLine()).toMatchObject({ status: "ok" });
      for (const field of ["title", "lines"]) {
        const grants = await admin.query(
          "update weft.role_grants set fields=array_remove(fields,$2::text) where role_id=$1 and resource='quote' and operation='read' and $2=any(fields) returning id",
          [role.id, field],
        );
        try {
          expect(grants.rowCount).toBe(1);
          expect(await readLine()).toMatchObject({ status: "permission_lost" });
        } finally {
          for (const g of grants.rows)
            await admin.query(
              "update weft.role_grants set fields=array_append(fields,$2::text) where id=$1",
              [g.id, field],
            );
        }
      }
    } finally {
      await admin.query("update weft.contacts set assignee=$1 where id=$2", [person.id, contact]);
    }
    const session = await openImportSession(...base, {
      source: "workshop",
      adapterKind: "contacts",
      batchKey: "historical",
    });
    const imported = await importContact(...base, session, {
      sourceKey: "1",
      sourceTable: "contacts",
      kind: "person",
      name: "Historical",
      siteId: site,
      createdById: person.id,
      assigneeId: person.id,
    });
    const legacy = imported.targetId;
    if (!legacy) throw Error("missing imported contact");
    const roster = {
      subjects: [legacy],
      sha256: createHash("sha256").update(legacy).digest("hex"),
    };
    expect(
      await declareHistoricalConsent(
        ...base,
        { subject: legacy, plugin, purpose: "archive" },
        "Historical record",
        session,
        roster,
      ),
    ).toBe(roster.sha256);
    const oldQuote = await createQuote(...base, legacy, "Historical quote");
    const oldLine = { ...row, quote: oldQuote, line: await addPanel(oldQuote) };
    const before = inputs.length;
    const declared = await open(oldLine);
    expect(declared.mode).toBe("declared");
    expect(inputs).toHaveLength(before);
    expect(
      await call(oldLine, {
        ...declared,
        phase: "calculate",
        values: confirmation.values,
        decisions: {},
      }),
    ).toMatchObject({ status: "consent_missing" });
    // A pre-existing signed sheet has no link to a new consent proof.
    await admin.query(
      `insert into weft.plugin_sheets(company_id,plugin,plugin_name,generation,subject_id,resource,target,version,request_id,fingerprint,actor,serial,payload)
      select company_id,plugin,plugin_name,generation,$1,resource,target||'{"manual":false}'::jsonb,version,gen_random_uuid(),fingerprint,actor,91,payload from weft.plugin_sheets where request_id=$2`,
      [legacy, confirmation.request],
    );
    const historicalContact = { ...entry, contact: legacy };
    const stored = await open(historicalContact);
    expect(await call(historicalContact, { ...stored, phase: "internal" })).toMatchObject({
      editable: false,
      mode: "declared",
      saved: { number: 91 },
    });
    expect(await call(historicalContact, { ...stored, phase: "print" })).toMatchObject({
      status: "consent_missing",
    });
    expect(
      await call(historicalContact, { ...confirmation, ...stored, request: randomUUID() }),
    ).toMatchObject({ status: "consent_missing" });
    expect(inputs).toHaveLength(before);
    async function* upload() {
      yield Buffer.from(
        '--sheet\r\nContent-Disposition: form-data; name="file"; filename="signed.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.7\nsigned sheet\r\n--sheet--\r\n',
      );
    }
    await acceptQuoteFixture(
      runtime,
      ...base,
      quote,
      upload(),
      "multipart/form-data; boundary=sheet",
      store,
      null,
    );
    const accepted = await open(row);
    expect(
      await call(row, {
        ...accepted,
        phase: "calculate",
        values: confirmation.values,
        decisions: {},
      }),
    ).toMatchObject({ status: "permission_lost" });
    expect(
      await asViewer(
        ...base,
        async (c) =>
          (
            await c.query("select weft.plugin_flow($1,$2,$3,$4,$5,$6,$7,$8) as response", [
              pluginId,
              generation,
              verified.packageDigest,
              row,
              accepted.stamp,
              randomUUID(),
              "a".repeat(64),
              { values: {}, decisions: {}, output: {}, template: {} },
            ])
          ).rows[0].response,
      ),
    ).toMatchObject({ status: "permission_lost" });
    const record = async (resource: string, key: string, value: unknown, subject: string) => {
      const saved = await admin.query(
        "insert into weft.plugin_company_records(company_id,plugin,resource,record_key,label,value) values($1,$2,$3,$4,'Sample',$5) returning id",
        [tenant, plugin, resource, key, JSON.stringify(value)],
      );
      await admin.query(
        "insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted) values($1,'plugin',$2,$3,'plugin','restricted',true)",
        [tenant, saved.rows[0].id, subject],
      );
    };
    await request("yes", true);
    expect(await call(row, { ...accepted, phase: "check" })).toMatchObject({
      status: "consent_missing",
    });
    await record("workshop.sample", "theirs", "Other", another);
    await record("workshop.sample", "shared", "Other", contact);
    await admin.query(
      "insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted) select $1,'plugin',id,$2,'plugin','restricted',true from weft.plugin_company_records where plugin=$3 and record_key='shared'",
      [tenant, another, plugin],
    );
    await admin.query(
      "insert into weft.plugin_company_records(company_id,plugin,resource,record_key,label,value) values($1,$2,'workshop.sample','unlinked','Sample','{}')",
      [tenant, plugin],
    );
    for (let i = 0; i < 17; i++) await record("workshop.sample", "mine" + i, "Own", contact);
    const archive = randomUUID();
    await admin.query(
      "insert into weft.sales_revisions(company_id,id,kind,number,revision,payload) values($1,$2,'quote','Q-42',3,$3)",
      [
        tenant,
        archive,
        {
          kind: "quote",
          authorId: "sample",
          purpose: "operational",
          document: {
            revision: 3,
            money: null,
            lines: [
              {
                id: "old",
                extensions: [
                  { side: "A", schema: "workshop.panel" },
                  { side: "B", schema: "foreign" },
                ],
              },
            ],
          },
        },
      ],
    );
    await admin.query(
      "insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted) values($1,'sales_revision',$2,$3,'sales','operational',false)",
      [tenant, archive, contact],
    );
    const historic = { ...row, historical: true, quote: archive, revision: 3, line: "old" };
    expect(await call(historic)).toMatchObject({
      status: "ok",
      editable: false,
      output: { rows: [["A", "workshop.panel"]] },
    });
    expect(await call({ ...historic, revision: 4 })).toMatchObject({ status: "version_changed" });
    // Current quotes have one contact. Imported revisions can have several.
    // Use real replies for neither, only the first, only the second and both.
    const pair = async (label: string) => {
      const people = [];
      for (const name of [label + " A", label + " B"]) {
        const id = await createContact(...base, { kind: "person", name, siteId: site });
        people.push({ id, name });
      }
      people.sort((a, b) => (a.id < b.id ? -1 : 1));
      const [first, second] = people;
      if (!first || !second) throw Error("missing people");
      const quote = randomUUID();
      await admin.query(
        `insert into weft.sales_revisions(company_id,id,kind,number,revision,payload)
        select company_id,$1,kind,$2,revision,payload from weft.sales_revisions where id=$3`,
        [quote, label, archive],
      );
      await admin.query(
        `insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
        select $1,'sales_revision',$2,id,'sales','operational',false from unnest($3::uuid[]) id`,
        [tenant, quote, people.map((p) => p.id)],
      );
      return { first, second, target: { ...historic, quote } };
    };
    const left = await pair("First");
    const right = await pair("Second");
    const beforeReplies = inputs.length;
    expect(await call(left.target)).toMatchObject({
      status: "consent_missing",
      requestable: true,
      subject: left.first.id,
      recipients: [left.first, left.second],
    });
    await request("yes", false, left.first.id);
    expect(await call(left.target)).toMatchObject({
      status: "consent_missing",
      subject: left.second.id,
      recipients: [left.second],
    });
    await request("yes", false, right.second.id);
    expect(await call(right.target)).toMatchObject({
      status: "consent_missing",
      subject: right.first.id,
      recipients: [right.first],
    });
    expect(inputs).toHaveLength(beforeReplies);
    await request("yes", false, left.second.id);
    expect(await call(left.target)).toMatchObject({
      status: "ok",
      mode: "live",
      editable: false,
      consent: null,
      output: { rows: [["A", "workshop.panel"]] },
    });
    await request("no", true, left.first.id);
    expect(await call(left.target)).toMatchObject({
      status: "ok",
      mode: "revoked",
      editable: false,
      consent: null,
      subject: left.first.id,
      recipients: [left.first],
    });
    const waiting = await pair("Pending");
    await request("no", false, waiting.first.id);
    expect(await call(waiting.target)).toMatchObject({
      status: "consent_missing",
      subject: waiting.second.id,
      recipients: [waiting.second, waiting.first],
    });
    await admin.query("update weft.contacts set assignee=$1 where id=$2", [
      colleague.id,
      waiting.second.id,
    ]);
    expect(await call(waiting.target)).toEqual({ status: "permission_lost" });
    const live = await open(entry);
    expect(live.mode).toBe("live");
    const confirm = {
      ...confirmation,
      request: randomUUID(),
      ...live,
      values: { ...confirmation.values, note: "restricted" },
      decisions: { ...confirmation.decisions, note: { action: "include" } },
    };
    expect(await call(entry, confirm)).toMatchObject({
      status: "ok",
      saved: { values: { note: "restricted" } },
    });
    expect(inputs.at(-1)?.source).toHaveLength(17);
    expect(JSON.stringify(inputs.at(-1)?.source)).not.toContain("Other");
    // Both ceilings apply independently to the subject source as well.
    for (const [count, size] of [
      [484, 1],
      [400, 5400],
    ] as const) {
      await admin.query(
        `with created as (
        insert into weft.plugin_company_records(company_id,plugin,resource,record_key,label,value)
        select $1,$2,'workshop.sample','limit-'||i,'Sample',to_jsonb(repeat('a',$4)) from generate_series(1,$3) i returning id)
        insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
        select $1,'plugin',id,$5,'plugin','restricted',true from created`,
        [tenant, plugin, count, size, contact],
      );
      expect(await call(entry)).toMatchObject({ status: "too_many_records" });
      await admin.query(
        "delete from weft.plugin_company_records where plugin=$1 and record_key like 'limit-%'",
        [plugin],
      );
    }
    // The majority date invalidates the proof without discarding the signed sheet.
    const majority = await admin.query(
      "update weft.consent_receipts set majority=current_date where subject=$1 returning id",
      [contact],
    );
    expect(majority.rowCount).toBe(1);
    const renewing = await open(entry);
    expect(await call(entry, { ...renewing, phase: "internal" })).toMatchObject({
      mode: "revoked",
      consent: "renew",
      editable: false,
      subject: contact,
      saved: { number: 3, values: { note: "restricted" } },
    });
    expect(await call(entry, { ...confirm, ...renewing, request: randomUUID() })).toMatchObject({
      status: "consent_missing",
    });
    expect(
      await call(entry, {
        ...renewing,
        phase: "calculate",
        values: confirmation.values,
        decisions: {},
      }),
    ).toMatchObject({
      status: "consent_missing",
    });
    await request("yes", false);
    const prior = await open(entry);
    const calls = inputs.length;
    await request("no", true);
    expect(await call(entry, { ...prior, phase: "check" })).toMatchObject({
      status: "consent_missing",
    });
    expect(
      await call(entry, {
        ...prior,
        phase: "calculate",
        values: confirmation.values,
        decisions: {},
      }),
    ).toMatchObject({ status: "consent_missing" });
    expect(inputs).toHaveLength(calls);
    await catalog(1, 2);
    const frozenContext = await asViewer(
      ...base,
      async (client) =>
        (
          await client.query(
            "select weft.plugin_flow($1,$2,$3,$4,null,null,null,null)->'context' as context",
            [pluginId, generation, verified.packageDigest, entry],
          )
        ).rows[0].context,
    );
    expect(frozenContext).toMatchObject({ catalog: null, source: null });
    const revoked = await open(entry);
    expect(revoked.mode).toBe("revoked");
    expect(await call(entry, { ...revoked, phase: "internal" })).toMatchObject({
      saved: { values: { note: "restricted" }, number: 3 },
    });
    expect(JSON.stringify(await call(entry, { ...revoked, phase: "print" }))).not.toContain(
      "restricted",
    );
    expect(await call(entry, { ...confirm, ...revoked })).toMatchObject({
      status: "consent_missing",
    });
    // A public caller cannot reach the SQL confirmation branch in this mode.
    // Exercise that independent check without running the plugin.
    const rejected = await asViewer(
      ...base,
      async (client) =>
        (
          await client.query("select weft.plugin_flow($1,$2,$3,$4,null,$5,null,null) as result", [
            pluginId,
            generation,
            verified.packageDigest,
            historicalContact,
            randomUUID(),
          ])
        ).rows[0].result,
    );
    expect(rejected).toMatchObject({ status: "consent_missing" });
    // The declaration permits internal access. An unanswered request takes priority.
    await admin.query(
      "insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted) values($1,'sales_revision',$2,$3,'sales','operational',false)",
      [tenant, right.target.quote, legacy],
    );
    expect(await call(right.target)).toMatchObject({
      status: "consent_missing",
      subject: right.first.id,
      recipients: [right.first, { id: legacy, name: "Historical" }],
    });
    await request("yes", false, right.first.id);
    expect(await call(right.target)).toMatchObject({
      status: "ok",
      mode: "declared",
      consent: null,
      editable: false,
      subject: legacy,
      recipients: [{ id: legacy, name: "Historical" }],
    });
    // A refusal after a declaration alone is "no". An existing signature still rules out manual work.
    await request("no", false, legacy);
    const declined = await open(historicalContact);
    expect(await call(historicalContact, { ...declined, phase: "internal" })).toMatchObject({
      status: "ok",
      consent: "no",
      mode: "revoked",
      editable: false,
      saved: { number: 91 },
    });
    expect(
      await call(historicalContact, {
        ...declined,
        phase: "calculate",
        values: confirmation.values,
        decisions: {},
      }),
    ).toMatchObject({ status: "consent_missing" });
    const latest = await open(menu);
    between = async () => {
      await admin.query("update weft.plugins set context_revision=gen_random_uuid() where id=$1", [
        plugin,
      ]);
    };
    const loader = await import("../../src/plugins.ts");
    const reload = vi.spyOn(loader, "loadPrivatePlugin");
    try {
      expect(await call(menu, { ...calculate, ...latest })).toMatchObject({
        status: "plugin_updated",
      });
      expect(reload.mock.calls.filter((c) => c[3] === null)).toHaveLength(2);
    } finally {
      reload.mockRestore();
    }
  } finally {
    barrier.mockRestore();
    launch.mockRestore();
    await rm(store, { recursive: true, force: true });
    await rm(checkoutRoot, { recursive: true, force: true });
  }
}, 60000);

it("reads sheets, links people, hides answers, proposes values and pages a catalogue on the server", async () => {
  const { workshopFiles } = await import("../../../../examples/workshop/package.ts");
  const {
    addQuoteLine,
    createQuote,
    selectRegime,
    createPriceList,
    createProduct,
    createVariant,
    setPrice,
    listPrices,
    VENDITE_ID,
  } = await import("../../src/index.ts");
  const gate = await import("../../src/plugin-runner/gate.ts");
  const tenant = randomUUID(),
    person = await newCompany(tenant, "Structure");
  const base = [business, tenant, person] as const;
  const site = await createSite(...base, "Workshop");
  const contact = await createContact(...base, { kind: "person", name: "Sample", siteId: site });
  const relative = await createContact(...base, { kind: "person", name: "Relative", siteId: site });
  const stranger = await createContact(...base, { kind: "person", name: "Stranger", siteId: site });
  const [first, second] = [contact, relative].sort();
  await admin.query(
    "insert into weft.contact_relations(company_id,first_id,second_id,type) values($1,$2,$3,'family')",
    [tenant, first, second],
  );
  const store = await mkdtemp(join(tmpdir(), "workshop-store-"));
  const checkoutRoot = await makeReadyBarrierRoot();
  const publisher = generateKeyPairSync("ed25519"),
    reviewer = generateKeyPairSync("ed25519");
  const trust = parsePrivateTrustConfig(
    encodePrivateTrustConfig({
      reviewerActive: reviewer.publicKey,
      publishers: { bottega: [publisher.publicKey] },
    }),
  );
  const options = { trust, store, checkoutRoot };
  const files = workshopFiles(join(import.meta.dirname, "../../../../examples/workshop"));
  const pluginId = "com.example.workshop";
  const raw = JSON.stringify(
    createPrivatePluginPackage({
      companyId: tenant,
      files,
      publisherPrivateKey: publisher.privateKey,
      reviewerPrivateKey: reviewer.privateKey,
    }),
  );
  const pkg = inspectPrivatePluginPackage(raw, tenant, trust, "en");
  if (!pkg.ok) throw Error(pkg.answer);
  const inputs: { values: Record<string, unknown>; context: Record<string, unknown> }[] = [];
  let between: (() => Promise<void>) | undefined;
  const launch = vi.spyOn(supervisor, "startTargetSupervisor").mockResolvedValue({
    async run(work: supervisor.SupervisedWork) {
      const signal = AbortSignal.timeout(8000);
      expect(await work.current(signal)).toBe(true);
      let input: unknown;
      await work.start((x) => {
        input = x;
        inputs.push(x as (typeof inputs)[number]);
      }, signal);
      const path = join(store, work.digest + ".mjs");
      const result = JSON.parse(
        execFileSync(process.execPath, [path], {
          input: JSON.stringify({ type: "start", token: work.token, input, result: true }) + "\n",
          encoding: "utf8",
          timeout: 5000,
          env: {},
        }),
      );
      work.result?.(result.result);
      await between?.();
      return "complete";
    },
    async close() {},
  });
  const barrier = vi.spyOn(gate, "targetBarrierStatus");
  try {
    expect(await installPrivatePlugin(...base, raw, pkg.preview.consentDigest, options)).toEqual({
      answer: "installed",
    });
    const verified = await loadPrivatePlugin(jobs, tenant, pluginId, null, options);
    if (verified?.answer !== "verified") throw Error("unverified " + verified?.answer);
    const generation = verified.revision;
    const plugin = (
      await admin.query("select id from weft.plugins where company_id=$1 and plugin_id=$2", [
        tenant,
        pluginId,
      ])
    ).rows[0].id;
    const call = (target: object, data: object = {}) =>
      pluginFlow(
        business,
        jobs,
        tenant,
        person,
        pluginId,
        { generation, target, phase: "open", ...data },
        options,
      );
    const open = async (target: object) => {
      const state = await call(target);
      expect(state.status).toBe("ok");
      if (!("stamp" in state)) throw Error("no stamp");
      return { stamp: state.stamp, mode: state.mode };
    };
    const consent = async (choice: "yes" | "no", subject: string, review = false) => {
      const issued = await issueConsent(...base, {
        plugin,
        purpose: "archive",
        subject,
        channel: "link",
        review,
        role: "self",
      });
      if (!issued?.token) throw Error("missing consent request");
      expect(await answerConsent(business, tenant, issued.token, { choice })).toHaveProperty(
        "confirmation",
      );
    };
    const payload = async (sheet: string) =>
      (await admin.query("select payload from weft.plugin_sheets where id=$1", [sheet])).rows[0]
        .payload;
    // Two confirmed surveys on the contact flow: the subject's and a stranger's.
    const survey = async (who: string, finish: string) => {
      await consent("yes", who);
      const entry = { slot: "contact.detail.tab", contact: who };
      const saved = await call(entry, {
        ...(await open(entry)),
        phase: "confirm",
        values: { width: 42, finish, code: "S", note: "Survey private" },
        decisions: { code: { action: "include" }, note: { action: "include" } },
        request: randomUUID(),
      });
      if (!saved.saved) throw Error("missing survey " + JSON.stringify(saved));
      return saved.saved;
    };
    const own = await survey(contact, "ash");
    const foreign = await survey(stranger, "oak");
    expect((await payload(own.id)).owners).toEqual({
      note: { subject: contact, purpose: "archive" },
    });
    expect(await installOfficialPlugin(...base, "com.weft.tax-it")).toMatchObject({
      answer: "installed",
    });
    barrier.mockResolvedValue("barrier_ready");
    expect(await installOfficialPlugin(...base, VENDITE_ID)).toMatchObject({ answer: "installed" });
    await selectRegime(...base, "it");
    const product = await createProduct(...base, "Board");
    const variant = await createVariant(...base, product, "Oak");
    const priceList = await createPriceList(...base, "Prices", "EUR", true);
    await setPrice(...base, priceList, variant, 12000n);
    const price = (await listPrices(...base)).find((p) => p.variantId === variant);
    if (!price) throw Error("no price");
    const quote = await createQuote(...base, contact, "Panels");
    const line = await addQuoteLine(...base, quote, {
      kind: "vendite.product",
      priceId: price.id,
      category: "standard",
      body: "Hidden",
      quantity: 1,
    });
    const row = { slot: "sales.quote.line", quote, line, revision: 1 };
    // One linked record of the subject: it reaches the plugin only with the subject's consent.
    const linked = await admin.query(
      "insert into weft.plugin_company_records(company_id,plugin,resource,record_key,label,value) values($1,$2,'workshop.sample','own','Sample','\"Own\"') returning id",
      [tenant, plugin],
    );
    await admin.query(
      "insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted) values($1,'plugin',$2,$3,'plugin','restricted',true)",
      [tenant, linked.rows[0].id, contact],
    );
    const lineOpen = await open(row);
    expect(lineOpen.mode).toBe("live");
    const list = (field: string, values: object, query = "", page = 0) =>
      call(row, { ...lineOpen, phase: "list", values, list: { field, query, page } });

    // Sheets: only the subject's own confirmed survey is offered and readable.
    expect(await list("survey", { origin: "survey" })).toMatchObject({
      status: "ok",
      options: { page: 0, more: false, items: [{ id: own.id, number: own.number }] },
    });
    const calculate = (values: object) =>
      call(row, { ...lineOpen, phase: "calculate", values, decisions: {} });
    const typed = { width: 42, finish: "oak", layout: "single", piece: "P" };
    expect(await calculate({ ...typed, origin: "survey", survey: foreign.id })).toEqual({
      status: "source_unavailable",
    });
    // Hidden answers are dropped before any lookup: never resolved, saved or sent.
    expect(
      await calculate({
        ...typed,
        origin: "typed",
        survey: foreign.id,
        person_a: stranger,
        code: "hidden",
        edge: "round",
      }),
    ).toMatchObject({ status: "ok" });
    expect(Object.keys(inputs.at(-1)?.values ?? {}).sort()).toEqual(
      ["finish", "layout", "origin", "piece", "width"].sort(),
    );
    expect(inputs.at(-1)?.context).not.toHaveProperty("catalog");
    expect(inputs.at(-1)?.context.source).toHaveLength(1);
    expect(inputs.at(-1)?.context.line).toHaveProperty("body");

    // Proposals: from the read sheet and from the plugin; never confirmed by themselves.
    const fromSurvey = { origin: "survey", survey: own.id };
    expect(
      await call(row, { ...lineOpen, phase: "propose", step: 0, values: fromSurvey }),
    ).toMatchObject({ status: "ok", proposals: { width: 42, finish: "ash" } });
    expect(inputs.at(-1)?.context).toMatchObject({ phase: "propose", step: 0 });
    expect(inputs.at(-1)?.context?.sheets).toMatchObject({
      survey: { id: own.id, values: { width: 42, finish: "ash" } },
    });
    expect(JSON.stringify(inputs.at(-1))).not.toContain("Survey private");
    expect(
      await call(row, {
        ...lineOpen,
        phase: "propose",
        step: 1,
        values: { ...fromSurvey, width: 42, finish: "ash", layout: "single" },
      }),
    ).toMatchObject({ status: "ok", proposals: { piece: "W42" } });
    const single = { ...fromSurvey, width: 42, finish: "ash", layout: "single", piece: "W42" };
    const confirm = (values: object, extra: object = {}) =>
      call(row, {
        ...lineOpen,
        phase: "confirm",
        values,
        decisions: { piece: { action: "include" } },
        request: randomUUID(),
        ...extra,
      });
    const read = await calculate(single);
    expect(read).toMatchObject({ status: "ok", sources: { survey: { id: own.id } } });
    expect(read.sources?.survey).not.toHaveProperty("digest");
    const basis = read.basis;
    expect(await confirm(single)).toEqual({ status: "version_changed" });
    expect(await confirm(single, { basis: "0".repeat(64) })).toEqual({ status: "version_changed" });
    const { width: _width, ...noWidth } = single;
    expect(await confirm(noWidth, { basis })).toMatchObject({ status: "invalid", field: "width" });
    expect(
      await confirm({ ...single, width: 43 }, { basis, origins: { width: "proposed" } }),
    ).toEqual({ status: "version_changed" });
    const signed = await confirm(single, {
      basis,
      origins: { width: "proposed", finish: "proposed", piece: "proposed" },
    });
    if (!signed.saved) throw Error("missing line sheet " + JSON.stringify(signed));
    expect(await payload(signed.saved.id)).toMatchObject({
      origins: { width: "proposed", finish: "proposed", piece: "proposed", layout: "typed" },
      sources: { survey: { id: own.id, number: own.number, version: own.version } },
    });

    // People: only the subject or a linked contact; each one's consent closes its fields.
    const lineNow = await open(row);
    const people = (values: object) =>
      call(row, { ...lineNow, phase: "calculate", values, decisions: {} });
    const two = { origin: "typed", width: 42, finish: "oak", layout: "two", person_a: contact };
    const listed = await call(row, {
      ...lineNow,
      phase: "list",
      values: two,
      list: { field: "person_b", query: "", page: 0 },
    });
    expect(listed.options?.items.map((i) => i.id).sort()).toEqual([contact, relative].sort());
    expect(await people({ ...two, person_b: stranger, code: "A" })).toEqual({
      status: "permission_lost",
    });
    const sideB = { ...two, person_b: relative, code: "A", note: "Private B" };
    expect(await people(sideB)).toMatchObject({ status: "invalid", field: "note" });
    const { note: _note, ...withoutNote } = sideB;
    expect(await people(withoutNote)).toMatchObject({
      status: "ok",
      people: { [relative]: { consent: "none", name: "Relative" } },
    });
    await consent("yes", relative);
    const granted = await open(row);
    const ready = await call(row, { ...granted, phase: "calculate", values: sideB, decisions: {} });
    expect(ready).toMatchObject({ status: "ok", people: { [relative]: { consent: "yes" } } });
    // Two confirmations of the same page: one sheet, the other sees a changed version.
    const both = await Promise.all(
      [0, 1].map(() =>
        call(row, {
          ...granted,
          phase: "confirm",
          values: sideB,
          decisions: { code: { action: "include" }, note: { action: "include" } },
          request: randomUUID(),
          basis: ready.basis,
        }),
      ),
    );
    expect(both.map((x) => x.status).sort()).toEqual(["ok", "version_changed"]);
    const pair = both.find((x) => x.saved)?.saved;
    if (!pair) throw Error("missing pair sheet");
    expect(
      (
        await admin.query(
          "select subject_id,purpose,fields from weft.plugin_sheet_owners where sheet=$1",
          [pair.id],
        )
      ).rows,
    ).toEqual([{ subject_id: relative, purpose: "archive", fields: ["note"] }]);
    const audit = await admin.query(
      "select count(*)::int n from weft.audit_facts f left join weft.audit_content c on c.fact_id=f.id where f.company_id=$1 and (f::text like '%Private B%' or coalesce(c::text,'') like '%Private B%')",
      [tenant],
    );
    expect(audit.rows[0].n).toBe(0);
    await expect(
      asViewer(...base, (c) =>
        c.query("update weft.plugin_sheet_owners set fields='{code}' where sheet=$1", [pair.id]),
      ),
    ).rejects.toThrow(/permission denied/);
    // Straight to the database while the relative consents: a submission must name the
    // real owner, and two submissions of one page make one sheet under the team lock.
    const submit = (
      c: pg.PoolClient,
      stamp: string,
      owners: object,
      basis: unknown,
      values: object = sideB,
      chosen: object = { person_a: contact, person_b: relative },
    ) =>
      c
        .query("select weft.plugin_flow($1,$2,$3,$4,$5,$6,$7,$8,$9) r", [
          pluginId,
          generation,
          verified.packageDigest,
          { ...row, mode: "live", phase: "confirm" },
          stamp,
          randomUUID(),
          "a".repeat(64),
          {
            values,
            decisions: { code: { action: "include" }, note: { action: "include" } },
            output: { summary: [], rows: [] },
            template: {},
            owners,
          },
          { persons: chosen, basis },
        ])
        .then((r) => r.rows[0].r);
    const early = await open(row);
    const earlyBasis = (
      await call(row, { ...early, phase: "calculate", values: sideB, decisions: {} })
    ).basis;
    const theirs = { note: { subject: relative, purpose: "archive" } };
    expect(
      await asViewer(...base, (c) =>
        submit(c, early.stamp, { note: { subject: contact, purpose: "archive" } }, earlyBasis),
      ),
    ).toEqual({ status: "permission_lost" });
    let release = () => {};
    const held = new Promise<void>((done) => {
      release = done;
    });
    const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
    const leading = asViewer(...base, async (c) => {
      const answer = await submit(c, early.stamp, theirs, earlyBasis);
      await held;
      return answer;
    });
    await pause(200);
    const trailing = asViewer(...base, (c) => submit(c, early.stamp, theirs, earlyBasis));
    await pause(400);
    release();
    expect((await Promise.all([leading, trailing])).map((x) => x.status)).toEqual([
      "ok",
      "version_changed",
    ]);
    // The relative says No: only the relative's value closes on the verified copy.
    await consent("no", relative, true);
    const sheetTarget = { ...row, revision: 1 };
    const printed = await call(sheetTarget, { ...(await open(sheetTarget)), phase: "print" });
    expect(printed.saved).toMatchObject({ closed: ["note"], values: { code: "A" } });
    expect(printed.saved?.values).not.toHaveProperty("note");
    expect((await payload(own.id)).values).toMatchObject({ note: "Survey private" });
    // The database repeats every check without the runner: stale basis, wrong or
    // missing owner, or an owner whose consent is not live now.
    const direct = await open(row);
    const persons = { person_a: contact, person_b: relative };
    const current = await call(row, {
      ...direct,
      phase: "calculate",
      values: withoutNote,
      decisions: {},
    });
    const forge = async (
      owners: object,
      basis = current.basis,
      values: object = sideB,
      chosen: object = persons,
    ) =>
      asViewer(
        ...base,
        async (c) =>
          (
            await c.query("select weft.plugin_flow($1,$2,$3,$4,$5,$6,$7,$8,$9) r", [
              pluginId,
              generation,
              verified.packageDigest,
              { ...row, mode: "live", phase: "confirm" },
              direct.stamp,
              randomUUID(),
              "a".repeat(64),
              {
                values,
                decisions: { code: { action: "include" }, note: { action: "include" } },
                output: { summary: [], rows: [] },
                template: {},
                owners,
              },
              { persons: chosen, basis },
            ])
          ).rows[0].r,
      );
    expect(await forge(theirs, "0".repeat(64))).toEqual({ status: "version_changed" });
    expect(await forge(theirs)).toEqual({ status: "permission_lost" });
    expect(await forge({})).toEqual({ status: "permission_lost" });
    expect(await forge({ note: { subject: contact, purpose: "archive" } })).toEqual({
      status: "permission_lost",
    });
    // The same call succeeds once side B belongs to the subject, whose consent is live.
    const self = { ...sideB, person_b: contact };
    const selfBasis = (
      await call(row, { ...direct, phase: "calculate", values: self, decisions: {} })
    ).basis;
    const alone = { person_a: contact, person_b: contact };
    expect(await forge({}, selfBasis, self, alone)).toEqual({ status: "permission_lost" });
    expect(
      await forge({ note: { subject: contact, purpose: "archive" } }, selfBasis, self, alone),
    ).toMatchObject({ status: "ok", saved: { owners: { note: { subject: contact } } } });
    // Purpose erasure for one person removes only that person's values.
    await admin.query("begin");
    try {
      await admin.query("select set_config('weft.company_id',$1,true)", [tenant]);
      expect(
        (await admin.query("select weft.erase_sheet_values($1,$2,'archive') n", [relative, plugin]))
          .rows[0].n,
      ).toBe(2);
    } finally {
      await admin.query("commit");
    }
    expect(await payload(pair.id)).toMatchObject({ removed: ["note"], values: { code: "A" } });
    expect((await payload(pair.id)).values).not.toHaveProperty("note");
    expect((await payload(own.id)).values).toMatchObject({ note: "Survey private" });

    // Catalogue pages: search, declared order and an explicit next page, never a cut.
    await admin.query(
      "insert into weft.plugin_company_records(company_id,plugin,resource,record_key,label,value,company_scoped) select $1,$2,'workshop.stock','k'||lpad(n::text,2,'0'),'Stock',jsonb_build_object('name','Stock '||lpad((46-n)::text,2,'0'),'depth',n),true from generate_series(1,45) n",
      [tenant, plugin],
    );
    const fresh = await open(row);
    const page = (n: number, query = "") =>
      call(row, {
        ...fresh,
        phase: "list",
        values: { layout: "single" },
        list: { field: "stock", query, page: n },
      });
    const firstPage = await page(0);
    expect(firstPage.options).toMatchObject({ page: 0, more: true });
    expect(firstPage.options?.items).toHaveLength(20);
    expect(firstPage.options?.items[0]).toMatchObject({ id: "k45", label: "Stock 01" });
    expect((await page(2)).options).toMatchObject({ page: 2, more: false });
    expect((await page(2)).options?.items).toHaveLength(5);
    expect((await page(0, "stock 4")).options?.items.map((i) => i.label)).toEqual([
      "Stock 40",
      "Stock 41",
      "Stock 42",
      "Stock 43",
      "Stock 44",
      "Stock 45",
    ]);
    const picked = { ...typed, origin: "typed", stock: "k10" };
    expect(await call(row, { ...fresh, phase: "propose", step: 0, values: picked })).toMatchObject({
      proposals: { depth: 10 },
    });
    const stocked = await call(row, {
      ...fresh,
      phase: "calculate",
      values: picked,
      decisions: {},
    });
    expect(stocked).toMatchObject({
      status: "ok",
      picked: { stock: { key: "k10", label: "Stock 36" } },
    });
    await admin.query(
      "update weft.plugin_company_records set value=value||'{\"depth\":11}', version=version+1 where plugin=$1 and record_key='k10'",
      [plugin],
    );
    const moved = await open(row);
    expect(moved.stamp).not.toBe(fresh.stamp);
    const after = await call(row, { ...moved, phase: "calculate", values: picked, decisions: {} });
    expect(after.basis).not.toBe(stocked.basis);
    expect(
      await call(row, {
        ...moved,
        phase: "confirm",
        values: picked,
        decisions: { piece: { action: "include" } },
        request: randomUUID(),
        basis: stocked.basis,
      }),
    ).toEqual({ status: "version_changed" });
    await admin.query(
      "delete from weft.plugin_company_records where plugin=$1 and record_key='k10'",
      [plugin],
    );
    expect(
      await call(row, { ...(await open(row)), phase: "calculate", values: picked, decisions: {} }),
    ).toEqual({ status: "version_changed" });
    // Withdrawing the subject's consent closes the read survey too.
    await consent("no", contact, true);
    expect(
      await call(row, { ...(await open(row)), phase: "calculate", values: single, decisions: {} }),
    ).toEqual({ status: "source_unavailable" });
    // The line stays open for typed values, without the subject's records or line text.
    expect(
      await call(row, {
        ...(await open(row)),
        phase: "calculate",
        values: { ...typed, origin: "typed" },
        decisions: {},
      }),
    ).toMatchObject({ status: "ok" });
    expect(inputs.at(-1)?.context.source).toBeNull();
    expect(inputs.at(-1)?.context.line).not.toHaveProperty("body");
  } finally {
    launch.mockRestore();
    barrier.mockRestore();
    await rm(store, { recursive: true, force: true });
    await rm(checkoutRoot, { recursive: true, force: true });
  }
}, 60000);

/**
 * A signed executable workshop in a fresh company, with a line flow that uses every
 * engine 0.1.1 part: a sheet per side, a protected value per person, a side that
 * returns in a later step, and a protected subject field after a person's side.
 */
async function reviewHarness(
  mutate: (manifest: Record<string, any>) => void = () => {},
  body = "Line body",
) {
  const { workshopFiles } = await import("../../../../examples/workshop/package.ts");
  const {
    addQuoteLine,
    createQuote,
    selectRegime,
    createPriceList,
    createProduct,
    createVariant,
    setPrice,
    listPrices,
    VENDITE_ID,
  } = await import("../../src/index.ts");
  const gate = await import("../../src/plugin-runner/gate.ts");
  const tenant = randomUUID(),
    person = await newCompany(tenant, "Review" + tenant.slice(0, 8));
  const base = [business, tenant, person] as const;
  const site = await createSite(...base, "Workshop");
  const contact = await createContact(...base, { kind: "person", name: "Alice", siteId: site });
  const relative = await createContact(...base, { kind: "person", name: "Bob", siteId: site });
  const stranger = await createContact(...base, { kind: "person", name: "Carol", siteId: site });
  const relate = async (a: string, b: string) => {
    const [first, second] = [a, b].sort();
    await admin.query(
      "insert into weft.contact_relations(company_id,first_id,second_id,type) values($1,$2,$3,'family')",
      [tenant, first, second],
    );
  };
  await relate(contact, relative);
  const store = await mkdtemp(join(tmpdir(), "workshop-review-"));
  const checkoutRoot = await makeReadyBarrierRoot();
  const publisher = generateKeyPairSync("ed25519"),
    reviewer = generateKeyPairSync("ed25519");
  const trust = parsePrivateTrustConfig(
    encodePrivateTrustConfig({
      reviewerActive: reviewer.publicKey,
      publishers: { bottega: [publisher.publicKey] },
    }),
  );
  const options = { trust, store, checkoutRoot };
  const files = workshopFiles(join(import.meta.dirname, "../../../../examples/workshop"));
  const manifest = JSON.parse(files["manifest.json"]);
  const line = manifest.ui[1].content;
  const at = (name: string) =>
    line.flow.blocks.findIndex(
      (b: { label: string; name?: string }) => (b.name ?? b.label) === name,
    );
  line.flow.blocks.find((b: { name?: string }) => b.name === "survey").fields = [
    "width",
    "finish",
    "note",
  ];
  const two = { field: "layout", in: ["two"] };
  line.flow.blocks.splice(
    at("note"),
    1,
    {
      component: "sheet",
      label: "surveyB",
      name: "survey_b",
      from: { slot: "contact.detail.tab" },
      fields: ["note"],
    },
    {
      component: "note",
      label: "note",
      name: "note",
      maxLength: 300,
      review: "optional",
      protected: true,
      prefill: { from: "survey_b", field: "note" },
    },
    { component: "step", label: "notes" },
    {
      component: "note",
      label: "subjectNote",
      name: "subject_note",
      maxLength: 300,
      review: "optional",
      protected: true,
      prefill: { from: "survey", field: "note" },
    },
    { component: "step", label: "extra" },
    { component: "text", label: "global", name: "global", maxLength: 40, review: "optional" },
    { component: "side", label: "sideB", side: "B", when: two, person: "person_b" },
    { component: "text", label: "bMore", name: "b_more", maxLength: 40, review: "optional" },
  );
  for (const lang of ["en", "it"])
    Object.assign(line.messages[lang], {
      surveyB: "Survey B",
      notes: "Notes",
      subjectNote: "Subject note",
      extra: "Extra",
      global: "Global",
      bMore: "More B",
    });
  mutate(manifest);
  files["manifest.json"] = JSON.stringify(manifest);
  const pluginId = "com.example.workshop";
  const raw = JSON.stringify(
    createPrivatePluginPackage({
      companyId: tenant,
      files,
      publisherPrivateKey: publisher.privateKey,
      reviewerPrivateKey: reviewer.privateKey,
    }),
  );
  const pkg = inspectPrivatePluginPackage(raw, tenant, trust, "en");
  if (!pkg.ok) throw Error(pkg.answer + " " + JSON.stringify(pkg));
  const inputs: { values: Record<string, unknown>; context: Record<string, unknown> }[] = [];
  const launch = vi.spyOn(supervisor, "startTargetSupervisor").mockResolvedValue({
    async run(work: supervisor.SupervisedWork) {
      const signal = AbortSignal.timeout(8000);
      expect(await work.current(signal)).toBe(true);
      let input: unknown;
      await work.start((x) => {
        input = x;
        inputs.push(x as (typeof inputs)[number]);
      }, signal);
      const result = JSON.parse(
        execFileSync(process.execPath, [join(store, work.digest + ".mjs")], {
          input: JSON.stringify({ type: "start", token: work.token, input, result: true }) + "\n",
          encoding: "utf8",
          timeout: 5000,
          env: {},
        }),
      );
      work.result?.(result.result);
      return "complete";
    },
    async close() {},
  });
  const installed = await installPrivatePlugin(...base, raw, pkg.preview.consentDigest, options);
  if (installed.answer !== "installed") throw Error("install " + JSON.stringify(installed));
  const verified = await loadPrivatePlugin(jobs, tenant, pluginId, null, options);
  if (verified?.answer !== "verified") throw Error("unverified " + verified?.answer);
  let generation = verified.revision;
  const plugin: string = (
    await admin.query("select id from weft.plugins where company_id=$1 and plugin_id=$2", [
      tenant,
      pluginId,
    ])
  ).rows[0].id;
  const call = (target: object, data: object = {}) =>
    pluginFlow(
      business,
      jobs,
      tenant,
      person,
      pluginId,
      { generation, target, phase: "open", ...data },
      options,
    );
  const open = async (target: object) => {
    const state = await call(target);
    if (state.status !== "ok" || !("stamp" in state)) throw Error("open " + JSON.stringify(state));
    return { stamp: state.stamp, mode: state.mode };
  };
  const consent = async (choice: "yes" | "no", subject: string, review = false) => {
    const issued = await issueConsent(...base, {
      plugin,
      purpose: "archive",
      subject,
      channel: "link",
      review,
      role: "self",
    });
    if (!issued?.token) throw Error("missing consent request");
    expect(await answerConsent(business, tenant, issued.token, { choice })).toHaveProperty(
      "confirmation",
    );
  };
  // Runs the purpose erasure worker until nothing is left to do.
  const drain = async () => {
    while ((await sweepPurposeErasures(jobs, tenant)) > 0);
  };
  const payload = async (sheet: string) =>
    (await admin.query("select payload from weft.plugin_sheets where id=$1", [sheet])).rows[0]
      .payload;
  const survey = async (who: string, note: string, width = 42) => {
    const entry = { slot: "contact.detail.tab", contact: who };
    const saved = await call(entry, {
      ...(await open(entry)),
      phase: "confirm",
      values: { width, finish: "ash", code: "S", note },
      decisions: { code: { action: "include" }, note: { action: "include" } },
      request: randomUUID(),
    });
    if (!saved.saved) throw Error("missing survey " + JSON.stringify(saved));
    return saved.saved;
  };
  expect(await installOfficialPlugin(...base, "com.weft.tax-it")).toMatchObject({
    answer: "installed",
  });
  const barrier = vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  expect(await installOfficialPlugin(...base, VENDITE_ID)).toMatchObject({ answer: "installed" });
  await selectRegime(...base, "it");
  const product = await createProduct(...base, "Board");
  const variant = await createVariant(...base, product, "Oak");
  const priceList = await createPriceList(...base, "Prices", "EUR", true);
  await setPrice(...base, priceList, variant, 12000n);
  const price = (await listPrices(...base)).find((p) => p.variantId === variant);
  if (!price) throw Error("no price");
  const quote = await createQuote(...base, contact, "Panels");
  const lineId = await addQuoteLine(...base, quote, {
    kind: "vendite.product",
    priceId: price.id,
    category: "standard",
    body,
    quantity: 1,
  });
  const row = { slot: "sales.quote.line", quote, line: lineId, revision: 1 };
  const company = async <T>(work: (c: pg.ClientBase) => Promise<T>) => {
    await admin.query("begin");
    try {
      await admin.query("select set_config('weft.company_id',$1,true)", [tenant]);
      return await work(admin);
    } finally {
      await admin.query("commit");
    }
  };
  const direct = (args: unknown[]) =>
    asViewer(
      ...base,
      async (c) =>
        (
          await c.query("select weft.plugin_flow($1,$2,$3,$4,$5,$6,$7,$8,$9) r", [
            pluginId,
            generation,
            verified.packageDigest,
            ...args,
          ])
        ).rows[0].r,
    );
  // Installs a later version of the same package: confirmed sheets keep their template.
  const upgrade = async (change: (manifest: Record<string, any>) => void, version: string) => {
    const next = JSON.parse(files["manifest.json"]);
    change(next);
    next.version = version;
    const raw = JSON.stringify(
      createPrivatePluginPackage({
        companyId: tenant,
        files: { ...files, "manifest.json": JSON.stringify(next) },
        publisherPrivateKey: publisher.privateKey,
        reviewerPrivateKey: reviewer.privateKey,
      }),
    );
    const later = inspectPrivatePluginPackage(raw, tenant, trust, "en");
    if (!later.ok) throw Error(later.answer + " " + JSON.stringify(later));
    const done = await installPrivatePlugin(...base, raw, later.preview.consentDigest, options);
    if (done.answer !== "upgraded") throw Error("upgrade " + JSON.stringify(done));
    const loaded = await loadPrivatePlugin(jobs, tenant, pluginId, null, options);
    if (loaded?.answer !== "verified") throw Error("unverified " + loaded?.answer);
    generation = loaded.revision;
  };
  const cleanup = async () => {
    launch.mockRestore();
    barrier.mockRestore();
    await rm(store, { recursive: true, force: true });
    await rm(checkoutRoot, { recursive: true, force: true });
  };
  return {
    tenant,
    person,
    base,
    site,
    contact,
    relative,
    stranger,
    relate,
    plugin,
    pluginId,
    generation,
    verified,
    options,
    call,
    open,
    consent,
    drain,
    payload,
    survey,
    quote,
    lineId,
    row,
    inputs,
    company,
    direct,
    upgrade,
    cleanup,
  };
}

it("gives propose only what one person allows, in every part of its input", async () => {
  const two = { field: "layout", in: ["two"] };
  // A last step that holds only Bob's protected field: side B returns a third time.
  const h = await reviewHarness((manifest) => {
    const line = manifest.ui[1].content;
    line.flow.blocks.splice(
      line.flow.blocks.findIndex((b: { name?: string }) => b.name === "b_more") + 1,
      0,
      { component: "step", label: "bOnly" },
      { component: "side", label: "sideB", side: "B", when: two, person: "person_b" },
      {
        component: "note",
        label: "bPrivate",
        name: "b_private",
        maxLength: 300,
        review: "optional",
        protected: true,
        prefill: { from: "survey_b", field: "note" },
      },
    );
    for (const lang of ["en", "it"])
      Object.assign(line.messages[lang], { bOnly: "Only B", bPrivate: "Private B" });
  }, "ALICE_BODY_MARK");
  const { call, open, consent, row, contact, relative, inputs } = h;
  try {
    await consent("yes", contact);
    await consent("yes", relative);
    // Alice's linked record, Alice's and Bob's sheets: each holds its own marker.
    const linked = await admin.query(
      "insert into weft.plugin_company_records(company_id,plugin,resource,record_key,label,value) values($1,$2,'workshop.sample','own','Sample','\"ALICE_SOURCE_MARK\"') returning id",
      [h.tenant, h.plugin],
    );
    await admin.query(
      "insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted) values($1,'plugin',$2,$3,'plugin','restricted',true)",
      [h.tenant, linked.rows[0].id, contact],
    );
    const alice = await h.survey(contact, "ALICE_SHEET_MARK");
    const bob = await h.survey(relative, "BOB_SHEET_MARK");
    const chosen = {
      origin: "survey",
      survey: alice.id,
      survey_b: bob.id,
      width: 42,
      finish: "ash",
      layout: "two",
      person_a: contact,
      person_b: relative,
      code: "A",
      global: "G",
      b_more: "M",
    };
    // A saved sheet: its protected values are the previous answers of each person.
    const first = await open(row);
    const saved = {
      ...chosen,
      note: "BOB_SAVED_MARK",
      subject_note: "ALICE_SAVED_MARK",
      b_private: "BOB_SAVED_MARK",
    };
    const ready = await call(row, { ...first, phase: "calculate", values: saved, decisions: {} });
    expect(ready.status).toBe("ok");
    const signed = await call(row, {
      ...first,
      phase: "confirm",
      values: saved,
      decisions: Object.fromEntries(
        ["code", "note", "subject_note", "global", "b_more", "b_private"].map((n) => [
          n,
          { action: "include" },
        ]),
      ),
      request: randomUUID(),
      basis: ready.basis,
    });
    if (!signed.saved) throw Error("missing sheet " + JSON.stringify(signed));
    const lineOpen = await open(row);
    const values = {
      ...chosen,
      note: "BOB_VALUE_MARK",
      subject_note: "ALICE_VALUE_MARK",
      b_private: "BOB_VALUE_MARK",
    };
    const marks = {
      alice: ["ALICE_SOURCE_MARK", "ALICE_BODY_MARK", "ALICE_SHEET_MARK", "ALICE_SAVED_MARK"],
      bob: ["BOB_SHEET_MARK", "BOB_SAVED_MARK", "BOB_VALUE_MARK"],
    };
    const seen = async (step: number) => {
      const before = inputs.length;
      expect(await call(row, { ...lineOpen, phase: "propose", step, values })).toMatchObject({
        status: "ok",
      });
      expect(inputs.length).toBe(before + 1);
      const text = JSON.stringify(inputs.at(-1));
      return [...marks.alice, ...marks.bob, "ALICE_VALUE_MARK"].filter((m) => text.includes(m));
    };
    // Unprotected fields only (steps 1 and 4), or a mix of people (step 2): no marker.
    expect(await seen(0)).toEqual([]);
    expect(await seen(1)).toEqual([]);
    expect(await seen(3)).toEqual([]);
    // Alice's field only: her record, the line body, her sheet and her saved value.
    expect(await seen(2)).toEqual(marks.alice);
    // Bob's field only: his sheet, his saved value and his earlier value, nothing of Alice.
    expect(await seen(4)).toEqual(marks.bob);
    // A sheet without owner rows, as before 0121: its protected values stay the subject's.
    await admin.query("delete from weft.plugin_sheet_owners where sheet=$1", [signed.saved.id]);
    await admin.query("update weft.plugin_sheets set payload=payload-'owners' where id=$1", [
      signed.saved.id,
    ]);
    expect(await seen(0)).toEqual([]);
    // The calculation gets the whole shown flow and the subject's line and record.
    await call(row, { ...lineOpen, phase: "calculate", values, decisions: {} });
    const whole = JSON.stringify(inputs.at(-1));
    for (const m of ["ALICE_SOURCE_MARK", "ALICE_BODY_MARK", "ALICE_VALUE_MARK", "BOB_VALUE_MARK"])
      expect(whole).toContain(m);
  } finally {
    await h.cleanup();
  }
});

it("never proposes a value that an older template of its sheet protected", async () => {
  // Version 1: the survey's finish is protected, and the line does not read it.
  const h = await reviewHarness((manifest) => {
    manifest.ui[0].content.flow.blocks.find(
      (b: { name?: string }) => b.name === "finish",
    ).protected = true;
    delete manifest.ui[1].content.flow.blocks.find((b: { name?: string }) => b.name === "finish")
      .prefill;
  });
  const { call, open, consent, row, contact, inputs } = h;
  try {
    await consent("yes", contact);
    const alice = await h.survey(contact, "Alice note", 50);
    // Version 2: finish is no longer protected, and the line now proposes it from the survey.
    await h.upgrade((manifest) => {
      delete manifest.ui[0].content.flow.blocks.find((b: { name?: string }) => b.name === "finish")
        .protected;
      manifest.ui[1].content.flow.blocks.find(
        (b: { name?: string }) => b.name === "finish",
      ).prefill = { from: "survey", field: "finish" };
    }, "1.1.0");
    const lineOpen = await open(row);
    const before = inputs.length;
    const out = await call(row, {
      ...lineOpen,
      phase: "propose",
      step: 0,
      values: { origin: "survey", survey: alice.id },
    });
    // The sheet was confirmed with finish protected: it stays Alice's, never a proposal
    // for a field that no longer protects it, and the plugin does not read it.
    expect(out).toMatchObject({ status: "ok", proposals: { width: 50 } });
    expect(out.proposals).not.toHaveProperty("finish");
    expect(inputs.length).toBe(before + 1);
    const sheets = inputs.at(-1)?.context.sheets as Record<string, { values: object }> | undefined;
    expect(sheets?.survey?.values).toEqual({ width: 50 });
  } finally {
    await h.cleanup();
  }
});

it("keeps each protected value with its person in proposals, owners, later steps and the archive", async () => {
  const h = await reviewHarness();
  const { call, open, consent, row, contact, relative, inputs } = h;
  try {
    await consent("yes", contact);
    await consent("yes", relative);
    const alice = await h.survey(contact, "Alice private");
    const bob = await h.survey(relative, "Bob private");
    const lineOpen = await open(row);
    const first = {
      origin: "survey",
      survey: alice.id,
      width: 42,
      finish: "ash",
      layout: "two",
      person_a: contact,
      person_b: relative,
    };
    const propose = (step: number, values: object) =>
      call(row, { ...lineOpen, phase: "propose", step, values });
    // Side B reads Bob's sheet: Bob's note is proposed for Bob's note only. The plugin
    // fills Alice's code in the same call, so it sees no protected value at all.
    const second = { ...first, survey_b: bob.id };
    expect(await propose(1, second)).toMatchObject({
      status: "ok",
      proposals: { note: "Bob private", code: "W42" },
    });
    expect(JSON.stringify(inputs.at(-1))).not.toMatch(/Alice private|Bob private/);
    // Step 3 holds only Alice's protected note: the plugin may read Alice's values, never Bob's.
    const filled = { ...second, code: "A", note: "Bob private" };
    expect(await propose(2, filled)).toMatchObject({
      status: "ok",
      proposals: { subject_note: "Alice private" },
    });
    expect(JSON.stringify(inputs.at(-1))).toContain("Alice private");
    expect(JSON.stringify(inputs.at(-1))).not.toContain("Bob private");
    // Without Bob as person B, side B has no owner: its sheet cannot be listed or read.
    const { person_b: _b, ...noB } = second;
    expect(
      await call(row, {
        ...lineOpen,
        phase: "list",
        values: noB,
        list: { field: "survey_b", query: "", page: 0 },
      }),
    ).toEqual({ status: "permission_lost" });
    // A hidden field is never listed.
    expect(
      await call(row, {
        ...lineOpen,
        phase: "list",
        values: { origin: "typed" },
        list: { field: "survey", query: "", page: 0 },
      }),
    ).toEqual({ status: "invalid" });
    // Forged origins are refused outside a confirmation.
    expect(
      await call(row, {
        ...lineOpen,
        phase: "calculate",
        values: first,
        decisions: {},
        origins: {},
      }),
    ).toEqual({ status: "invalid" });
    expect(
      await call(row, { ...lineOpen, phase: "propose", step: 0, values: first, origins: {} }),
    ).toEqual({ status: "invalid" });
    // A single layout hides side B in step 2 and step 4, never the steps after it.
    const single = {
      origin: "typed",
      width: 42,
      finish: "ash",
      layout: "single",
      piece: "P",
      subject_note: "Alice later",
      global: "G",
      b_more: "hidden",
    };
    expect(
      await call(row, { ...lineOpen, phase: "calculate", values: single, decisions: {} }),
    ).toMatchObject({
      status: "ok",
    });
    expect(Object.keys(inputs.at(-1)?.values ?? {}).sort()).toEqual(
      ["finish", "global", "layout", "origin", "piece", "subject_note", "width"].sort(),
    );
    // Confirm: Alice's note after Bob's side is Alice's, side B returns with Bob.
    const all = { ...filled, subject_note: "Alice private", global: "G", b_more: "More" };
    const ready = await call(row, { ...lineOpen, phase: "calculate", values: all, decisions: {} });
    expect(ready.status).toBe("ok");
    const review = (names: string[]) =>
      Object.fromEntries(names.map((n) => [n, { action: "include" as const }]));
    const signed = await call(row, {
      ...lineOpen,
      phase: "confirm",
      values: all,
      decisions: review(["code", "note", "subject_note", "global", "b_more"]),
      request: randomUUID(),
      basis: ready.basis,
      origins: { note: "proposed", subject_note: "proposed" },
    });
    if (!signed.saved) throw Error("missing sheet " + JSON.stringify(signed));
    const owners = await h.company(
      async (c) =>
        (
          await c.query(
            "select subject_id,fields from weft.plugin_sheet_owners where sheet=$1 order by fields",
            [signed.saved?.id],
          )
        ).rows,
    );
    expect(owners).toEqual(
      [
        { subject_id: relative, fields: ["note"] },
        { subject_id: contact, fields: ["subject_note"] },
      ].sort((a, b) => String(a.fields[0]).localeCompare(String(b.fields[0]))),
    );
    // The database derives the same owners as the browser helpers.
    const spec = (await h.payload(signed.saved.id)).template;
    const sql = await h.company(
      async (c) =>
        (await c.query("select weft.flow_field_persons($1) p", [{ blocks: spec.blocks }])).rows[0]
          .p,
    );
    expect(sql).toEqual(Object.fromEntries(fieldPersons({ blocks: spec.blocks })));
    // Bob moves to a site this person does not work in: his value closes on the view.
    const away = await h.company(
      async (c) =>
        (
          await c.query("insert into weft.sites(company_id,name) values($1,'Away') returning id", [
            h.tenant,
          ])
        ).rows[0].id as string,
    );
    await admin.query("update weft.contacts set site_id=$2 where id=$1", [relative, away]);
    expect((await call({ ...row, sheet: signed.saved.id })).saved).toMatchObject({
      closed: ["note"],
    });
    await admin.query("update weft.contacts set site_id=$2 where id=$1", [relative, h.site]);
    expect((await call({ ...row, sheet: signed.saved.id })).saved?.values).toMatchObject({
      note: "Bob private",
    });
    // A value no longer bound to a proof is old data: after a No in its history it
    // stays out of a printed copy, even with a yes now.
    const printed = async () => (await call(row, { ...(await open(row)), phase: "print" })).saved;
    expect((await printed())?.values).toMatchObject({ note: "Bob private" });
    const bound = await h.company(async (c) => {
      const before = (
        await c.query(
          "select evidence_id from weft.plugin_sheet_owners where sheet=$1 and subject_id=$2",
          [signed.saved?.id, relative],
        )
      ).rows[0].evidence_id;
      await c.query(
        "update weft.plugin_sheet_owners set evidence_id=null where sheet=$1 and subject_id=$2",
        [signed.saved?.id, relative],
      );
      await c.query(
        "insert into weft.consent_declarations(company_id,plugin,purpose,subject,declared_by,ended_at,ended_by,reason) values($1,$2,'archive',$3,$4,clock_timestamp(),'no','Old card')",
        [h.tenant, h.plugin, relative, h.person.id],
      );
      return before as string;
    });
    expect(await printed()).toMatchObject({ closed: ["note"] });
    await h.company(async (c) => {
      await c.query("delete from weft.consent_declarations where company_id=$1 and subject=$2", [
        h.tenant,
        relative,
      ]);
      await c.query(
        "update weft.plugin_sheet_owners set evidence_id=$3 where sheet=$1 and subject_id=$2",
        [signed.saved?.id, relative, bound],
      );
    });
    expect((await printed())?.values).toMatchObject({ note: "Bob private" });
    // The relation ends: Bob's value closes in the line flow and in the archive alike.
    const [one, two] = [contact, relative].sort();
    await admin.query("delete from weft.contact_relations where first_id=$1 and second_id=$2", [
      one,
      two,
    ]);
    const view = await call({ ...row, sheet: signed.saved.id });
    expect(view.saved).toMatchObject({ closed: ["note"] });
    expect(JSON.stringify(view)).not.toContain("Bob private");
    const archived = await call({ slot: "archive", contact, sheet: signed.saved.id });
    expect(archived).toMatchObject({ status: "ok", saved: { closed: ["note"] } });
    expect(JSON.stringify(archived)).not.toContain("Bob private");
    expect(archived.saved?.values).toMatchObject({ subject_note: "Alice private" });
  } finally {
    await h.cleanup();
  }
}, 60000);

it("signs and prints a quote whose line a flow filled with protected values of two people", async () => {
  const {
    confirmSignature,
    downloadSignedCopy,
    loadPrintFonts,
    openSignature,
    readPrintedText,
    saveSmsSettings,
    saveSmsTemplate,
    sendSignatureCode,
    signatureDocument,
    signatureEvidence,
    SMS_ID,
    startQuoteSignature,
  } = await import("../../src/index.ts");
  const h = await reviewHarness((manifest) => {
    manifest.documents = {
      supplierDocument: "workshop.supplier@1",
      orderDocument: "workshop.order@1",
      purchaseFields: ["layout", "note", "subject_note"],
      supplierRows: ["single", "two"],
    };
    for (const id of ["workshop.supplier", "workshop.order"])
      manifest.actions.push({ id, version: 1, risk: "read", effects: [] });
  });
  const { call, open, consent, row, contact, relative, base } = h;
  vi.stubEnv("WEFT_VAULT_KEY", randomBytes(32).toString("hex"));
  try {
    await consent("yes", contact);
    await consent("yes", relative);
    const alice = await h.survey(contact, "Alice private");
    const bob = await h.survey(relative, "Bob private");
    const lineOpen = await open(row);
    const all = {
      origin: "survey",
      survey: alice.id,
      survey_b: bob.id,
      width: 42,
      finish: "ash",
      layout: "two",
      person_a: contact,
      person_b: relative,
      code: "A",
      note: "Bob private",
      subject_note: "Alice private",
      global: "G",
      b_more: "More",
    };
    const ready = await call(row, { ...lineOpen, phase: "calculate", values: all, decisions: {} });
    expect(ready.status).toBe("ok");
    const saved = await call(row, {
      ...lineOpen,
      phase: "confirm",
      values: all,
      decisions: Object.fromEntries(
        ["code", "note", "subject_note", "global", "b_more"].map((n) => [n, { action: "include" }]),
      ),
      request: randomUUID(),
      basis: ready.basis,
      origins: { note: "proposed", subject_note: "proposed" },
    });
    if (!saved.saved) throw Error("missing sheet " + JSON.stringify(saved));
    const docs = await import("../../src/plugin-documents.ts");
    const client = { pool: business, companyId: h.tenant, actor: h.person };
    expect(await docs.documentSettings(client)).toMatchObject({
      available: [
        expect.objectContaining({
          plugin: h.pluginId,
          generation: h.generation,
          rows: ["single", "two"],
        }),
      ],
    });
    const settings = { plugin: h.pluginId, generation: h.generation, suppliers: ["Joinery"] };
    await docs.saveDocumentSettings(client, settings);
    const preview = () =>
      docs.previewPluginDocument(
        client,
        jobs,
        h.quote,
        "en",
        { line: h.lineId, supplier: "Joinery" },
        h.options,
      );
    const draft = await preview();
    expect(draft.excluded).toEqual(expect.arrayContaining(["note", "subject_note", "person_b"]));
    expect(JSON.stringify(h.inputs.at(-1))).not.toMatch(
      /Alice private|Bob private|person_b|subject_note/,
    );
    await expect(docs.confirmPluginDocument(client, h.quote, draft.id, true)).rejects.toThrow();
    await admin.query(
      "update weft.plugins set manifest=manifest||jsonb_build_object('fiscalIdentifiers',array[]::text[]) where company_id=$1 and plugin_id=$2",
      [h.tenant, "com.weft.tax-it"],
    );
    // A simulated SMS provider and an approved code template, as for any signature.
    expect((await installOfficialPlugin(...base, SMS_ID)).answer).toBe("installed");
    const scope = { business, companyId: h.tenant, actor: h.person };
    expect(
      await saveSmsSettings(scope, {
        provider: "seven",
        apiKey: "simulated-api-key-123456",
        webhookSecret: "simulated-webhook-secret-123456",
        allowedCountries: ["IT"],
        dailySpendCapCents: 10_000,
        estimatedCostCents: 10,
        maxPerActorHour: 200,
        maxPerPhoneHour: 20,
        maxPerPhoneDay: 50,
        maxPerActorDay: 500,
        maxPerSiteHour: 200,
        maxPerCompanyHour: 200,
        phoneCooldownSeconds: 0,
        codeTtlSeconds: 300,
        maxCodeAttempts: 3,
      }),
    ).toBe(true);
    expect(
      await saveSmsTemplate(scope, {
        key: "quote_signature",
        kind: "verification_code",
        body: "Codice per firmare il preventivo: {{code}}.",
      }),
    ).toBe(true);
    const phone = (
      await admin.query(
        "insert into weft.contact_channels(company_id, contact_id, kind, value) values ($1,$2,'phone','+39 347 555 0199') returning id",
        [h.tenant, contact],
      )
    ).rows[0].id as string;
    const texts: string[] = [];
    const transport = async (req: { body: string }) => {
      texts.push((JSON.parse(req.body) as { text: string }).text);
      return {
        status: 200,
        body: JSON.stringify({
          success: "100",
          total_price: 0.08,
          messages: [{ id: `sim-flow-${texts.length}`, parts: 1, price: 0.08, success: true }],
        }),
      };
    };
    const { token } = await startQuoteSignature(...base, {
      quote: h.quote,
      signer: contact,
      phone,
      locale: "it",
      adultConfirmed: true,
    });
    // The screen shows the line, never a protected value of the flow.
    const view = await openSignature(business, h.tenant, token);
    if (view?.state !== "open") throw Error("not open " + JSON.stringify(view));
    const shown = await signatureDocument(view.document, "it");
    expect(shown.lines.map((line) => line.text)).toEqual(["Line body"]);
    expect(JSON.stringify(view)).not.toMatch(/Alice private|Bob private/);
    expect(await sendSignatureCode(business, h.tenant, token, transport)).toEqual({
      ok: true,
      uncertain: false,
    });
    const code = texts.at(-1)?.match(/\b([0-9]{6})\b/)?.[1];
    if (!code) throw Error("no code");
    expect(await confirmSignature(business, h.tenant, token, code)).toMatchObject({ ok: true });
    // The signed copy holds the same content as the screen, and still no protected value.
    const evidence = await signatureEvidence(...base, h.quote);
    expect(await signatureDocument(evidence?.document, "it")).toEqual(shown);
    const copy = await downloadSignedCopy(...base, h.quote);
    if (!copy) throw Error("no signed copy");
    const text = readPrintedText(copy.body, await loadPrintFonts())
      .runs.map((run) => run.text)
      .join(" ");
    expect(text).toContain("Line body");
    expect(text).not.toMatch(/Alice private|Bob private/);
    // The flow sheet of the line is unchanged by the signature.
    expect((await call({ ...row, sheet: saved.saved.id })).saved?.values).toMatchObject({
      note: "Bob private",
      subject_note: "Alice private",
    });
    await expect(docs.confirmPluginDocument(client, h.quote, draft.id, true)).rejects.toThrow();
    const accepted = await preview();
    const delivery = await docs.confirmPluginDocument(client, h.quote, accepted.id, true);
    if (!("url" in delivery)) throw Error();
    expect((await docs.documentList(client, h.quote)).links).toHaveLength(1);
    const pending = await preview();
    await consent("no", relative, true);
    expect((await docs.documentList(client, h.quote)).links).toHaveLength(0);
    await expect(docs.confirmPluginDocument(client, h.quote, pending.id, true)).rejects.toThrow();
    const after = await preview();
    expect(after.pdf).toBeTruthy();
    expect(JSON.stringify(h.inputs.at(-1))).not.toContain(relative);
    // Visit all four pairs of consent states, changing one person at a time.
    // A consent renewal must not bring back a withdrawn link or note.
    for (const [person, choice] of [
      [contact, "no"],
      [relative, "yes"],
      [contact, "yes"],
      [relative, "no"],
    ] as const) {
      const reviewed = await preview();
      const issued = await docs.confirmPluginDocument(client, h.quote, reviewed.id, true);
      if (!("url" in issued)) throw Error();
      const asset = new URL(issued.url, "https://example.test").searchParams.get("file");
      await consent(choice, person, true);
      if (choice === "no")
        expect(
          (await admin.query("select id from weft.private_assets where id=$1", [asset])).rows,
        ).toHaveLength(0);
      const next = await preview();
      expect(next.excluded).toContain("note");
      const wire = JSON.stringify(h.inputs.at(-1));
      for (const field of [contact, relative, "Alice private", "Bob private", "subject_note"])
        expect(wire).not.toContain(field);
    }
    const orderId = (
      await admin.query("select id from weft.order_revisions where quote_id=$1", [h.quote])
    ).rows[0].id;
    const revision = (
      await admin.query(
        "select number,tax_snapshot,document_case from weft.order_revisions where id=$1",
        [orderId],
      )
    ).rows[0];
    await docs.saveDocumentSettings(client, {
      ...settings,
      company: {
        company: "Workshop",
        address: "Main",
        privacyEmail: "a@example.test",
        bank: "Example",
      },
    });
    await docs.verifyDocumentCase(client, h.quote, orderId, {});
    const order = await docs.previewPluginDocument(
      client,
      jobs,
      h.quote,
      "en",
      { orderId },
      h.options,
    );
    expect(
      readPrintedText(Buffer.from(order.pdf, "base64"), await loadPrintFonts())
        .runs.map((r) => r.text)
        .join(" "),
    ).toContain(revision.number);
  } finally {
    vi.unstubAllEnvs();
    await h.cleanup();
  }
}, 60000);

it("reads only the latest open source sheet, under the 0119 history rule, and refuses forged references", async () => {
  const h = await reviewHarness();
  const { call, open, consent, row, contact, relative, stranger, direct } = h;
  try {
    await consent("yes", contact);
    await consent("yes", relative);
    const v1 = await h.survey(contact, "First", 40);
    const v2 = await h.survey(contact, "Second", 44);
    expect(v2.version).toBe(2);
    const lineOpen = await open(row);
    const list = (field: string, values: object, page: unknown = 0) =>
      call(row, { ...lineOpen, phase: "list", values, list: { field, query: "", page } });
    const base = { origin: "survey", layout: "single" };
    // Only the latest version is a source: the replaced one is neither listed nor read.
    expect((await list("survey", base)).options?.items.map((i) => i.id)).toEqual([v2.id]);
    const calc = (values: object) =>
      call(row, { ...lineOpen, phase: "calculate", values, decisions: {} });
    const typed = { width: 42, finish: "ash", layout: "single", piece: "P" };
    expect(await calc({ ...typed, origin: "survey", survey: v1.id })).toEqual({
      status: "source_unavailable",
    });
    expect(await calc({ ...typed, origin: "survey", survey: v2.id })).toMatchObject({
      status: "ok",
    });
    // Straight to the database: the owner of a sheet comes from the manifest and the
    // chosen people, never from the caller.
    const target = { ...row, mode: "live", phase: "calculate" };
    const persons = { person_a: contact, person_b: relative };
    const bob = await h.survey(relative, "Bob");
    expect(
      await direct([
        target,
        lineOpen.stamp,
        null,
        "a".repeat(64),
        null,
        { persons, sheets: { survey_b: { id: bob.id, owner: contact } } },
      ]),
    ).toEqual({ status: "permission_lost" });
    expect(
      await direct([
        target,
        lineOpen.stamp,
        null,
        "a".repeat(64),
        null,
        { persons, sheets: { survey_b: { id: bob.id } } },
      ]),
    ).toMatchObject({ status: "ok", sources: { survey_b: { id: bob.id } } });
    expect(
      await direct([
        target,
        lineOpen.stamp,
        null,
        "a".repeat(64),
        null,
        { persons, sheets: { survey_b: { id: bob.id, extra: 1 } } },
      ]),
    ).toEqual({ status: "permission_lost" });
    expect(
      await direct([
        target,
        lineOpen.stamp,
        null,
        "a".repeat(64),
        null,
        { persons: {}, sheets: { survey_b: { id: bob.id } } },
      ]),
    ).toEqual({ status: "permission_lost" });
    // A value another person owns on the source sheet is never read as its subject's.
    const bobSheet = await h.payload(bob.id);
    await admin.query(
      "update weft.plugin_sheets set payload=jsonb_set(payload,'{owners}',jsonb_build_object('note',jsonb_build_object('subject',$2::text,'purpose','archive'))) where id=$1",
      [bob.id, contact],
    );
    const foreign = await direct([
      target,
      lineOpen.stamp,
      null,
      "a".repeat(64),
      null,
      { persons, sheets: { survey_b: { id: bob.id } } },
    ]);
    expect(foreign.sources.survey_b.values).not.toHaveProperty("note");
    expect(foreign.sources.survey_b.owners).toEqual({});
    await admin.query("update weft.plugin_sheets set payload=$2 where id=$1", [bob.id, bobSheet]);
    // A sheet of another plugin, for the same person and the same slot, is no source.
    const elsewhere = randomUUID();
    await admin.query(
      `insert into weft.plugin_sheets(company_id,plugin,plugin_name,generation,evidence_id,id,subject_id,resource,target,version,request_id,fingerprint,actor,serial,payload)
       select s.company_id,p.id,p.plugin_id,s.generation,s.evidence_id,$2,s.subject_id,s.resource,s.target,1,gen_random_uuid(),'',s.actor,s.serial+2000,s.payload
       from weft.plugin_sheets s join weft.plugins p on p.company_id=s.company_id and p.id<>s.plugin
       where s.id=$1 order by p.plugin_id limit 1`,
      [bob.id, elsewhere],
    );
    expect(
      await direct([
        target,
        lineOpen.stamp,
        null,
        "a".repeat(64),
        null,
        { persons, sheets: { survey_b: { id: elsewhere } } },
      ]),
    ).toEqual({ status: "source_unavailable" });
    expect(
      (
        await direct([
          target,
          lineOpen.stamp,
          null,
          "a".repeat(64),
          null,
          { persons, list: { field: "survey_b", query: "", page: 0 } },
        ])
      ).options.items.map((i: { id: string }) => i.id),
    ).toEqual([bob.id]);
    await admin.query("delete from weft.plugin_sheets where id=$1", [elsewhere]);
    expect(
      await direct([
        target,
        lineOpen.stamp,
        null,
        "a".repeat(64),
        null,
        { persons, list: { field: "survey_b", query: "", page: 0, owner: contact } },
      ]),
    ).toEqual({ status: "permission_lost" });
    expect(
      await direct([
        target,
        lineOpen.stamp,
        null,
        "a".repeat(64),
        null,
        { persons, list: { field: "survey_b", query: "", page: 0 } },
      ]),
    ).toMatchObject({ status: "ok", options: { items: [{ id: bob.id }] } });
    // Malformed input is refused, never an exception; pages stop at 1000.
    for (const page of ["x", 1001, -1, 1.5])
      expect(
        await direct([
          target,
          lineOpen.stamp,
          null,
          "a".repeat(64),
          null,
          { persons: {}, list: { field: "stock", query: "", page } },
        ]),
      ).toEqual({ status: "permission_lost" });
    expect(
      await direct([
        target,
        lineOpen.stamp,
        null,
        "a".repeat(64),
        null,
        { persons: {}, list: { field: "stock", query: 5, page: 0 } },
      ]),
    ).toEqual({ status: "permission_lost" });
    expect(
      await direct([
        target,
        lineOpen.stamp,
        null,
        "a".repeat(64),
        null,
        { persons: {}, extra: true },
      ]),
    ).toEqual({ status: "permission_lost" });
    const confirmTarget = { ...row, mode: "live", phase: "confirm" };
    const submission = (values: object, owners: object = {}) => ({
      values,
      decisions: { piece: { action: "include" }, note: { action: "include" } },
      output: { summary: [], rows: [] },
      template: {},
      owners,
    });
    const two = {
      origin: "typed",
      width: 42,
      finish: "ash",
      layout: "two",
      person_a: contact,
      person_b: relative,
      code: "A",
      note: "B private",
    };
    const ready = await calc(two);
    expect(ready.status).toBe("ok");
    const confirmWith = (values: object, owners: object, answers: object | null) =>
      direct([
        confirmTarget,
        lineOpen.stamp,
        randomUUID(),
        "a".repeat(64),
        submission(values, owners),
        answers,
      ]);
    const bobOwns = { note: { subject: relative, purpose: "archive" } };
    // A structured flow confirms only against a basis.
    expect(await confirmWith(two, bobOwns, { persons })).toEqual({ status: "version_changed" });
    expect(await confirmWith(two, bobOwns, null)).toEqual({ status: "version_changed" });
    // Side B without its person: no fallback to the subject.
    const { person_b: _b, ...withoutB } = two;
    expect(await calc(withoutB)).toEqual({ status: "invalid", field: "note" });
    const aOnly = { person_a: contact };
    const aBasis = (
      await direct([target, lineOpen.stamp, null, "a".repeat(64), null, { persons: aOnly }])
    ).basis;
    expect(
      await confirmWith(
        withoutB,
        { note: { subject: contact, purpose: "archive" } },
        { persons: aOnly, basis: aBasis },
      ),
    ).toEqual({ status: "permission_lost" });
    // The submitted people must be the people chosen and checked.
    expect(
      await confirmWith({ ...two, person_b: "not-a-uuid" }, bobOwns, {
        persons,
        basis: ready.basis,
      }),
    ).toEqual({ status: "permission_lost" });
    expect(
      await confirmWith({ ...two, person_b: stranger }, bobOwns, { persons, basis: ready.basis }),
    ).toEqual({ status: "permission_lost" });
    // Owners name only protected values that are present.
    expect(
      await confirmWith(
        two,
        { ...bobOwns, code: { subject: contact, purpose: "archive" } },
        { persons, basis: ready.basis },
      ),
    ).toEqual({ status: "permission_lost" });
    expect(await confirmWith(two, bobOwns, { persons, basis: ready.basis })).toMatchObject({
      status: "ok",
    });

    // Erasure of one field of the latest survey: that sheet is no source any more.
    expect(
      await h.company(
        async (c) =>
          (await c.query("select weft.erase_sheet_values($1,$2,'other') n", [contact, h.plugin]))
            .rows[0].n,
      ),
    ).toBe(0);
    expect((await h.payload(v2.id)).values).toMatchObject({ note: "Second" });
    await h.company((c) =>
      c.query("select weft.erase_sheet_values($1,$2,'archive')", [contact, h.plugin]),
    );
    expect((await h.payload(v2.id)).removed).toEqual(["note"]);
    const later = await open(row);
    expect(
      await call(row, {
        ...later,
        phase: "list",
        values: base,
        list: { field: "survey", query: "", page: 0 },
      }),
    ).toMatchObject({ status: "ok", options: { items: [] } });
    expect(
      await call(row, {
        ...later,
        phase: "calculate",
        values: { ...typed, origin: "survey", survey: v2.id },
        decisions: {},
      }),
    ).toEqual({ status: "source_unavailable" });

    // History: an old survey of a person whose declaration ended with a No stays
    // closed after an ordinary yes. A survey confirmed after that yes is readable.
    const old = await createContact(...h.base, { kind: "person", name: "Dora", siteId: h.site });
    await h.relate(contact, old);
    const legacy = randomUUID();
    await h.company(async (c) => {
      await c.query(
        "insert into weft.consent_declarations(company_id,plugin,purpose,subject,declared_by,ended_at,ended_by,reason) values($1,$2,'archive',$3,$4,clock_timestamp(),'no','Old card')",
        [h.tenant, h.plugin, old, h.person.id],
      );
      await c.query(
        `insert into weft.plugin_sheets(company_id,plugin,plugin_name,generation,evidence_id,id,subject_id,resource,target,version,request_id,fingerprint,actor,serial,payload)
         select company_id,plugin,plugin_name,generation,null,$2,$3,resource,target,1,gen_random_uuid(),'',actor,serial+1000,
           jsonb_set(payload,'{values,note}','"Old private"')-'owners'
         from weft.plugin_sheets where id=$1`,
        [bob.id, legacy, old],
      );
    });
    await consent("yes", old);
    const persons2 = { person_a: contact, person_b: old };
    const oldValues = { origin: "typed", width: 42, finish: "ash", layout: "two", ...persons2 };
    const fresh = await open(row);
    expect(
      await call(row, {
        ...fresh,
        phase: "list",
        values: oldValues,
        list: { field: "survey_b", query: "", page: 0 },
      }),
    ).toMatchObject({ status: "ok", options: { items: [] } });
    expect(
      await call(row, {
        ...fresh,
        phase: "propose",
        step: 1,
        values: { ...oldValues, survey_b: legacy },
      }),
    ).toEqual({ status: "source_unavailable" });
    const renewed = await h.survey(old, "New private");
    const after = await open(row);
    expect(
      await call(row, {
        ...after,
        phase: "propose",
        step: 1,
        values: { ...oldValues, survey_b: renewed.id },
      }),
    ).toMatchObject({ status: "ok", proposals: { note: "New private" } });
  } finally {
    await h.cleanup();
  }
}, 60000);

it("lists only reachable people, no owner records, and removes one person's values on health withdrawal", async () => {
  const h = await reviewHarness((m) => {
    m.data.consentEvidence.healthPurposes = ["archive"];
  });
  const { call, open, consent, row, contact, relative } = h;
  try {
    await consent("yes", contact);
    await consent("yes", relative);
    // Linked contacts out of reach: another site, merged, erased. Never listed or chosen.
    const away = await h.company(async (c) => {
      const other = (
        await c.query("insert into weft.sites(company_id,name) values($1,'Away') returning id", [
          h.tenant,
        ])
      ).rows[0].id;
      return other as string;
    });
    const linked = async (name: string) => {
      const id = await createContact(...h.base, { kind: "person", name, siteId: h.site });
      await h.relate(contact, id);
      return id;
    };
    const elsewhere = await linked("Elsewhere");
    const merged = await linked("Merged");
    const erased = await linked("Erased");
    await admin.query("update weft.contacts set site_id=$2 where id=$1", [elsewhere, away]);
    await admin.query("update weft.contacts set merged_into=$2 where id=$1", [merged, relative]);
    await admin.query("update weft.contacts set erased_at=clock_timestamp() where id=$1", [erased]);
    const lineOpen = await open(row);
    const two = { origin: "typed", width: 42, finish: "ash", layout: "two", person_a: contact };
    const listed = await call(row, {
      ...lineOpen,
      phase: "list",
      values: two,
      list: { field: "person_b", query: "", page: 0 },
    });
    expect(listed.options?.items.map((i) => i.id).sort()).toEqual([contact, relative].sort());
    for (const who of [elsewhere, merged, erased])
      expect(
        await call(row, {
          ...lineOpen,
          phase: "calculate",
          values: { ...two, person_b: who, code: "A" },
          decisions: {},
        }),
      ).toEqual({ status: "permission_lost" });
    // A check names the chosen people and reads each one's consent again.
    expect(
      await call(row, { ...lineOpen, phase: "check", values: { ...two, person_b: relative } }),
    ).toMatchObject({ status: "ok", people: { [relative]: { consent: "yes" } } });
    // Records only the company owner may see stay out of a page of an open flow.
    await admin.query(
      "insert into weft.plugin_company_records(company_id,plugin,resource,record_key,label,value,company_scoped,owner_only) values($1,$2,'workshop.stock','secret','Stock','{\"name\":\"Owner stock\"}',true,true),($1,$2,'workshop.stock','plain','Stock','{\"name\":\"Plain stock\"}',true,false)",
      [h.tenant, h.plugin],
    );
    // The insert pins access from the card; this row stands for one only the owner may read.
    await admin.query(
      "update weft.plugin_company_records set owner_only=true where company_id=$1 and plugin=$2 and record_key='secret'",
      [h.tenant, h.plugin],
    );
    const stockPage = async () =>
      (
        await call(row, {
          ...(await open(row)),
          phase: "list",
          values: { layout: "single" },
          list: { field: "stock", query: "", page: 0 },
        })
      ).options?.items.map((i) => i.id);
    // This flow is open, so the sheet it saves is too: the row stays out for the owner as well.
    expect(await stockPage()).toEqual(["plain"]);
    const ownerRole = (
      await admin.query("select id from weft.roles where company_id=$1 and ready_key='owner'", [
        h.tenant,
      ])
    ).rows[0].id;
    await admin.query("update weft.roles set ready_key=null, name='Former owner' where id=$1", [
      ownerRole,
    ]);
    try {
      expect(await stockPage()).toEqual(["plain"]);
    } finally {
      await admin.query("update weft.roles set ready_key='owner', name=null where id=$1", [
        ownerRole,
      ]);
    }
    // Two people on one line. Bob withdraws: only Bob's values go, on that sheet only.
    const pair = { ...two, person_b: relative, code: "A", note: "Bob health" };
    const confirmPair = async (note: string) => {
      const now = await open(row);
      const values = { ...pair, note, subject_note: "Alice health" };
      const ready = await call(row, { ...now, phase: "calculate", values, decisions: {} });
      const saved = await call(row, {
        ...now,
        phase: "confirm",
        values,
        decisions: {
          code: { action: "include" },
          note: { action: "include" },
          subject_note: { action: "include" },
        },
        request: randomUUID(),
        basis: ready.basis,
      });
      if (!saved.saved) throw Error("pair " + JSON.stringify(saved));
      return saved.saved.id;
    };
    const before = await confirmPair("Bob before");
    await consent("no", relative, true);
    // The No queues the erasure of this person, plugin and purpose: a new Yes
    // for the same purpose waits until the worker has erased the old data.
    await h.drain();
    expect((await h.payload(before)).values).not.toHaveProperty("note");
    expect((await h.payload(before)).values).toMatchObject({
      subject_note: "Alice health",
      code: "A",
    });
    // Renewed consent: a new sheet binds the new proof; a second withdrawal removes it
    // too, and nothing bound to the earlier proof is left open.
    await consent("yes", relative, true);
    const afterRenewal = await confirmPair("Bob renewed");
    await consent("no", relative, true);
    expect((await h.payload(afterRenewal)).values).not.toHaveProperty("note");
    const open_rows = await h.company(
      async (c) =>
        (
          await c.query(
            "select count(*)::int n from weft.plugin_sheet_owners where subject_id=$1 and removed_at is null",
            [relative],
          )
        ).rows[0].n,
    );
    expect(open_rows).toBe(0);
    expect((await h.payload(afterRenewal)).values).toMatchObject({ subject_note: "Alice health" });
  } finally {
    await h.cleanup();
  }
}, 60000);

it("refuses owners on a flow without a purpose and unproposed origins", async () => {
  const h = await reviewHarness((m) => {
    const survey = m.ui[0].content.flow;
    delete survey.purpose;
    delete survey.manual;
    delete survey.source;
    for (const b of survey.blocks) delete b.protected;
  });
  const { call, open, consent, row, contact, direct } = h;
  try {
    await consent("yes", contact);
    const entry = { slot: "contact.detail.tab", contact };
    const state = await open(entry);
    const values = { width: 42, finish: "ash", code: "S", note: "N" };
    const submission = (owners: object) => ({
      values,
      decisions: { code: { action: "include" }, note: { action: "include" } },
      output: { summary: [], rows: [] },
      template: {},
      owners,
    });
    expect(
      await direct([
        { ...entry, mode: "live", phase: "confirm" },
        state.stamp,
        randomUUID(),
        "a".repeat(64),
        submission({ note: { subject: contact, purpose: "archive" } }),
        null,
      ]),
    ).toEqual({ status: "permission_lost" });
    // A value claimed as proposed must be one the server proposes now, in this flow.
    const line = await open(row);
    const typed = { origin: "typed", width: 42, finish: "ash", layout: "single", piece: "P" };
    const ready = await call(row, { ...line, phase: "calculate", values: typed, decisions: {} });
    const confirm = (origins: object) =>
      call(row, {
        ...line,
        phase: "confirm",
        values: typed,
        decisions: { piece: { action: "include" } },
        request: randomUUID(),
        basis: ready.basis,
        origins,
      });
    expect(await confirm({ width: "typed" })).toEqual({ status: "invalid" });
    expect(await confirm({ code: "proposed" })).toEqual({ status: "invalid" });
    expect(await confirm({ width: "proposed" })).toEqual({ status: "version_changed" });
    expect(await confirm({})).toMatchObject({ status: "ok" });
  } finally {
    await h.cleanup();
  }
}, 60000);

it("gives sheets confirmed before 0121 their owner rows once, for protected values still present", async () => {
  const h = await reviewHarness();
  const { consent, contact, relative } = h;
  try {
    await consent("yes", contact);
    await consent("yes", relative);
    const kept = await h.survey(contact, "Kept private");
    const gone = await h.survey(relative, "Gone private");
    const rows = async () =>
      (
        await admin.query(
          "select sheet,subject_id,purpose,evidence_id,fields,removed_at from weft.plugin_sheet_owners where company_id=$1 order by subject_id=$2 desc",
          [h.tenant, contact],
        )
      ).rows;
    const confirmed = await rows();
    expect(confirmed.map((r) => [r.sheet, r.fields])).toEqual([
      [kept.id, ["note"]],
      [gone.id, ["note"]],
    ]);
    // An older sheet has no row; on the other the protected value is already removed.
    await admin.query("delete from weft.plugin_sheet_owners where company_id=$1", [h.tenant]);
    await admin.query(
      "update weft.plugin_sheets set payload=jsonb_set(payload,'{removed}','[\"note\"]') where id=$1",
      [gone.id],
    );
    const migration = await readFile(
      new URL("../../migrations/0121_flow_structure.sql", import.meta.url),
      "utf8",
    );
    const start = migration.indexOf(
      "do $$",
      migration.indexOf("-- Sheets confirmed before this migration"),
    );
    const block = migration.slice(start, migration.indexOf("\n$$;", start) + 4);
    for (let run = 0; run < 2; run++) {
      await admin.query("begin");
      try {
        await admin.query(block);
      } finally {
        await admin.query("commit");
      }
      expect(await rows()).toEqual([confirmed[0]]);
    }
  } finally {
    await h.cleanup();
  }
}, 60000);
