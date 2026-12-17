// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { asViewer } from "../../src/contacts.ts";
import {
  BUSINESS_ROLE,
  changePlugin,
  createOwner,
  createPerson,
  ensureVendite,
  installOfficialPlugin,
  installPlugin,
  issueInstallCode,
  JOBS_ROLE,
  listPlugins,
  type PersonActor,
  RUNTIME_ROLE,
  readRoles,
  reconcileVenditeMenu,
  setPersonRoles,
  VENDITE_ID,
  venditeAction,
  venditeUserDisable,
  withCompany,
} from "../../src/index.ts";
import * as gate from "../../src/plugin-runner/gate.ts";
import * as runner from "../../src/plugin-runner/index.ts";
import { repositoryRoot } from "../../src/repository-root.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";

const company = randomUUID();
const hash = async () => "hash-of-the-fixture-password";
const AT_LIMIT = "b".repeat(120);
const PAST_LIMIT = "b".repeat(121);
const KEY_LIMIT = `k${"a".repeat(62)}`;
const KEY_PAST = `k${"a".repeat(63)}`;

let db: TestDatabase;
let runtime: pg.Pool;
let business: pg.Pool;
let admin: pg.Client;
let owner: PersonActor;
let sales: PersonActor;

async function actor(personId: string): Promise<PersonActor> {
  return {
    kind: "user",
    id: personId,
    credential: { kind: "web" as const, session: await openFullSession(db, personId) },
  };
}

beforeAll(async () => {
  db = await createTestDatabase();
  runtime = db.pool(RUNTIME_ROLE);
  business = db.pool(BUSINESS_ROLE);
  admin = await db.connect("admin");
  await withCompany(runtime, company, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, $2)", [company, "Bottega"]),
  );
  const code = await issueInstallCode(runtime, company);
  owner = await actor(
    await createOwner(runtime, company, { code, name: "Ada", email: "ada@example.test" }, hash),
  );
  const personId = await createPerson(
    business,
    company,
    owner,
    { name: "Nico", email: "nico@example.test" },
    hash,
  );
  const role = (await readRoles(business, company, owner)).find(
    (item) => item.readyKey === "sales",
  );
  if (role === undefined) throw new Error("Missing ready Sales role");
  await setPersonRoles(business, company, owner, personId, [role.id]);
  sales = await actor(personId);
  await installOfficialPlugin(business, company, owner, "com.weft.tax-it");
  await admin.query("drop index weft.companies_one_company");
});

afterAll(async () => {
  await db?.drop();
});

async function gateValue(): Promise<unknown> {
  return asViewer(business, company, owner, async (client) => {
    const result = await client.query<{ value: unknown }>(
      "select weft.plugin_data_get($1, 'vendite.settings', 'gate') as value",
      [VENDITE_ID],
    );
    return result.rows[0]?.value;
  });
}

async function facts(companyId = company): Promise<string[]> {
  const result = await admin.query<{ action_id: string }>(
    `select action_id from weft.audit_facts
      where company_id = $1 and action_id like 'core.plugin.%'
      order by occurred_at, action_id`,
    [companyId],
  );
  return result.rows.map((row) => row.action_id);
}

it("installs Vendite once, leaves it disabled when the barrier refuses, and keeps a second record", async () => {
  vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_report_missing");
  const first = await ensureVendite(business, company, owner);
  expect(first).toEqual({ answer: "disabled", menu: false });
  const second = await ensureVendite(business, company, owner);
  expect(second).toEqual({ answer: "unchanged", menu: false });
  expect(await gateValue()).toBe("barrier_report_missing");
  const listed = await listPlugins(business, company, owner);
  expect(listed).toEqual([
    expect.objectContaining({ plugin_id: "com.weft.tax-it", state: "enabled" }),
    expect.objectContaining({ plugin_id: VENDITE_ID, state: "disabled" }),
  ]);
  expect(await facts()).toEqual(
    expect.arrayContaining(["core.plugin.installed", "core.plugin.disabled"]),
  );
  expect((await facts()).filter((id) => id === "core.plugin.installed")).toHaveLength(2);

  vi.mocked(gate.targetBarrierStatus).mockResolvedValue("barrier_ready");
  const opened = await ensureVendite(business, company, owner);
  expect(opened).toEqual({ answer: "enabled", menu: true });
  const saved = await asViewer(business, company, owner, (client) =>
    client.query(
      "select weft.plugin_data_put($1, 'vendite.settings', 'note', 'Note', '\"kept\"') as answer",
      [VENDITE_ID],
    ),
  );
  expect(saved.rows[0]?.answer).toBe("saved");
  expect(KEY_LIMIT).toHaveLength(63);
  expect(KEY_PAST).toHaveLength(64);
  const atLimit = await asViewer(business, company, owner, (client) =>
    client.query(
      "select weft.plugin_data_put($1, 'vendite.settings', $2, 'Limit', '\"yes\"') as answer",
      [VENDITE_ID, KEY_LIMIT],
    ),
  );
  expect(atLimit.rows[0]?.answer).toBe("saved");
  const past = await asViewer(business, company, owner, (client) =>
    client.query(
      "select weft.plugin_data_put($1, 'vendite.settings', $2, 'Past', '\"no\"') as answer",
      [VENDITE_ID, KEY_PAST],
    ),
  );
  expect(past.rows[0]?.answer).toBe("invalid");

  expect(await venditeUserDisable(business, company, owner)).toEqual({ answer: "disabled" });
  expect(await gateValue()).toBe("user");
  const kept = await asViewer(business, company, owner, (client) =>
    client.query("select weft.plugin_data_get($1, 'vendite.settings', 'note') as value", [
      VENDITE_ID,
    ]),
  );
  expect(kept.rows[0]?.value).toBe("kept");
  const stayed = await ensureVendite(business, company, owner);
  expect(stayed).toEqual({ answer: "unchanged", menu: false });
  expect(await venditeAction(business, undefined, company, owner, "sales.products.list@1")).toBe(
    "plugin_disabled",
  );
  expect(await venditeAction(business, undefined, company, owner, AT_LIMIT)).toBe("invalid");
  expect(await venditeAction(business, undefined, company, owner, PAST_LIMIT)).toBe("invalid");
  expect(await venditeAction(business, undefined, company, sales, "sales.products.list@1")).toBe(
    "plugin_disabled",
  );

  const start = vi.spyOn(runner, "startTargetPluginRunner");
  expect(await changePlugin(business, company, owner, "enable", VENDITE_ID)).toEqual({
    answer: "enabled",
  });
  start.mockResolvedValue({
    runDeclaredAction: async () => "vendite_not_ready",
    close: async () => undefined,
  } as never);
  process.env.WEFT_PLUGIN_ARTEFACT_STORE = "/tmp/weft-vendite-test-store";
  try {
    expect(await venditeAction(business, business, company, owner, "sales.orders.list@1")).toBe(
      "vendite_not_ready",
    );
    expect(await venditeAction(business, business, company, sales, "sales.orders.list@1")).toBe(
      "vendite_not_ready",
    );
    expect(start).toHaveBeenCalledTimes(2);
  } finally {
    delete process.env.WEFT_PLUGIN_ARTEFACT_STORE;
    start.mockRestore();
  }
  expect(await venditeUserDisable(business, company, owner)).toEqual({ answer: "disabled" });
  vi.mocked(gate.targetBarrierStatus).mockRestore();
});

it("refuses a tampered Vendite package and does not install it", async () => {
  const root = await mkdtemp(join(tmpdir(), "weft-vendite-"));
  const previous = process.env.WEFT_OFFICIAL_PLUGIN_ROOT;
  try {
    await cp(join(repositoryRoot(), "plugins"), root, { recursive: true });
    const entry = join(root, "vendite", "release", "plugin.mjs");
    const bytes = await readFile(entry);
    bytes[bytes.length - 1] = bytes[bytes.length - 1] === 10 ? 11 : 10;
    await writeFile(entry, bytes);
    process.env.WEFT_OFFICIAL_PLUGIN_ROOT = root;
    const other = randomUUID();
    await withCompany(runtime, other, (client) =>
      client.query("insert into weft.companies (id, name) values ($1, $2)", [other, "Officina"]),
    );
    const code = await issueInstallCode(runtime, other);
    const person = await actor(
      await createOwner(runtime, other, { code, name: "Lea", email: "lea@example.test" }, hash),
    );
    const result = await ensureVendite(business, other, person);
    expect(result).toEqual({ answer: "integrity_mismatch", menu: false });
    expect(await listPlugins(business, other, person)).toEqual([]);
    expect(await facts(other)).toEqual(["core.plugin.integrity_mismatch"]);
  } finally {
    if (previous === undefined) delete process.env.WEFT_OFFICIAL_PLUGIN_ROOT;
    else process.env.WEFT_OFFICIAL_PLUGIN_ROOT = previous;
    await rm(root, { recursive: true, force: true });
  }
});

async function freshOwner(name: string, email: string, companyName: string) {
  const id = randomUUID();
  await withCompany(runtime, id, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, $2)", [id, companyName]),
  );
  const code = await issueInstallCode(runtime, id);
  const person = await actor(await createOwner(runtime, id, { code, name, email }, hash));
  await installOfficialPlugin(business, id, person, "com.weft.tax-it");
  return { id, person };
}

async function venditeState(companyId: string, person: PersonActor) {
  const listed = await listPlugins(business, companyId, person);
  return listed?.find((plugin) => plugin.plugin_id === VENDITE_ID)?.state;
}

it("reuses a ready barrier only for an unchanged enabled plugin and still checks the menu slot", async () => {
  const barrier = vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  try {
    const { id, person } = await freshOwner("Lia", "lia@example.test", "Menu");
    const onError = vi.fn();
    const menu = () => reconcileVenditeMenu(business, id, person, onError);
    expect(await menu()).toBe(true);

    barrier.mockClear();
    expect(await menu()).toBe(true);
    expect(barrier).toHaveBeenCalledTimes(1);

    // Reconciliation can fail before the slot read. A ready slot is still visible.
    const failure = new Error("reconciliation failed");
    barrier.mockRejectedValueOnce(failure);
    expect(await menu()).toBe(true);
    expect(onError).toHaveBeenCalledExactlyOnceWith(failure);

    // Enabled alone is insufficient. The installed declaration must offer the slot.
    await admin.query(
      "update weft.plugins set manifest = jsonb_set(manifest, '{ui}', '[]') where company_id = $1 and plugin_id = $2",
      [id, VENDITE_ID],
    );
    barrier.mockClear();
    expect(await menu()).toBe(false);
    expect(barrier).toHaveBeenCalledTimes(1);

    barrier.mockResolvedValue("barrier_report_stale");
    expect(await menu()).toBe(false);
    expect(await venditeState(id, person)).toBe("disabled");

    barrier.mockResolvedValue("barrier_ready");
    expect(await venditeUserDisable(business, id, person)).toEqual({ answer: "unchanged" });
    expect(await menu()).toBe(false);
    await admin.query("delete from weft_auth.sessions where user_id = $1", [person.id]);
    expect(await menu()).toBe(false);
  } finally {
    barrier.mockRestore();
  }
});

it("changePlugin refuses to enable an official code plugin while the barrier refuses", async () => {
  vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_report_missing");
  try {
    expect(await changePlugin(business, company, owner, "enable", VENDITE_ID)).toEqual({
      answer: "denied",
    });
    expect(await venditeState(company, owner)).toBe("disabled");
  } finally {
    vi.mocked(gate.targetBarrierStatus).mockRestore();
  }
});

it("ensureVendite accepts two concurrent calls and leaves one row", async () => {
  vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  try {
    const { id, person } = await freshOwner("Ciro", "ciro@example.test", "Concurrent");
    const [first, second] = await Promise.all([
      ensureVendite(business, id, person),
      ensureVendite(business, id, person),
    ]);
    for (const result of [first, second]) {
      expect(["installed", "enabled", "unchanged", "restored"]).toContain(result.answer);
      expect(result.menu).toBe(true);
    }
    const listed = await listPlugins(business, id, person);
    expect(listed?.filter((plugin) => plugin.plugin_id === VENDITE_ID)).toEqual([
      expect.objectContaining({ state: "enabled" }),
    ]);
  } finally {
    vi.mocked(gate.targetBarrierStatus).mockRestore();
  }
});

async function waitForLockWaiters(count: number): Promise<void> {
  for (let tries = 0; tries < 400; tries += 1) {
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

it("overlapping ensureVendite calls under a refusing barrier record only the install and the disable", async () => {
  vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_report_missing");
  const { id, person } = await freshOwner("Nia", "nia@example.test", "Overlap");
  const holder = await db.connect("admin");
  let pending:
    | Promise<
        [Awaited<ReturnType<typeof ensureVendite>>, Awaited<ReturnType<typeof ensureVendite>>]
      >
    | undefined;
  try {
    await holder.query("begin");
    await holder.query(
      "select pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))",
      [`weft.team:${id}`],
    );
    pending = Promise.all([
      ensureVendite(business, id, person),
      ensureVendite(business, id, person),
    ]);
    await waitForLockWaiters(2);
    await holder.query("commit");
    const [first, second] = await pending;
    pending = undefined;
    expect([first.answer, second.answer].sort()).toEqual(["disabled", "unchanged"]);
    expect(first.menu).toBe(false);
    expect(second.menu).toBe(false);
    expect(await venditeState(id, person)).toBe("disabled");
    expect(await facts(id)).toEqual([
      "core.plugin.installed",
      "core.plugin.disabled",
      "core.plugin.installed",
    ]);
  } finally {
    vi.mocked(gate.targetBarrierStatus).mockRestore();
    await holder.query("rollback").catch(() => undefined);
    if (pending !== undefined) await pending.catch(() => undefined);
    await holder.end();
  }
});

it("plugin_data_get refuses a person who cannot manage plugins and hides another company's row", async () => {
  const kept = await asViewer(business, company, owner, (client) =>
    client.query<{ value: unknown }>(
      "select weft.plugin_data_get($1, 'vendite.settings', 'note') as value",
      [VENDITE_ID],
    ),
  );
  expect(kept.rows[0]?.value).toBe("kept");
  await expect(
    asViewer(business, company, sales, (client) =>
      client.query("select weft.plugin_data_get($1, 'vendite.settings', 'note') as value", [
        VENDITE_ID,
      ]),
    ),
  ).rejects.toMatchObject({ code: "42501" });
  const { id, person } = await freshOwner("Pia", "pia@example.test", "Tenant");
  const hidden = await asViewer(business, id, person, (client) =>
    client.query<{ value: unknown }>(
      "select weft.plugin_data_get($1, 'vendite.settings', 'note') as value",
      [VENDITE_ID],
    ),
  );
  expect(hidden.rows[0]?.value).toBeNull();
});

it("installPlugin and installOfficialPlugin leave an official code plugin disabled while the barrier refuses", async () => {
  const barrier = vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_report_missing");
  const card = await readFile(
    join(repositoryRoot(), "plugins/vendite/release/manifest.json"),
    "utf8",
  );
  try {
    const { id, person } = await freshOwner("Bea", "bea@example.test", "Barrier");
    expect(await installOfficialPlugin(business, id, person, VENDITE_ID)).toEqual({
      answer: "installed",
    });
    expect(await venditeState(id, person)).toBe("disabled");
    expect(await installPlugin(business, id, person, card)).toEqual({ answer: "unchanged" });
    expect(await venditeState(id, person)).toBe("disabled");

    barrier.mockResolvedValue("barrier_ready");
    expect(await changePlugin(business, id, person, "enable", VENDITE_ID)).toEqual({
      answer: "enabled",
    });
    expect(await venditeState(id, person)).toBe("enabled");

    barrier.mockResolvedValue("barrier_report_missing");
    expect(await installPlugin(business, id, person, card)).toEqual({ answer: "disabled" });
    expect(await venditeState(id, person)).toBe("disabled");

    expect(await changePlugin(business, id, person, "uninstall", VENDITE_ID)).toEqual({
      answer: "uninstalled",
    });
    expect(await installPlugin(business, id, person, card)).toEqual({ answer: "restored" });
    expect(await venditeState(id, person)).toBe("disabled");
  } finally {
    barrier.mockRestore();
  }
});

it("restores only consumers suspended by automatic barrier shutdown and audits recovery", async () => {
  vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  try {
    const { id, person } = await freshOwner("Manager", "manager@example.test", "Workshop");
    await ensureVendite(business, id, person);
    const review = await readFile(
      new URL("../fixtures/quote-review.manifest.json", import.meta.url),
      "utf8",
    );
    const reader = "com.example.review";
    const manual = "com.example.manual";
    const optedOut = "com.example.optout";
    for (const name of [reader, manual, optedOut]) {
      expect(await installPlugin(business, id, person, review.replace(reader, name))).toEqual({
        answer: "installed",
      });
    }
    await changePlugin(business, id, person, "disable", manual);
    const state = async (plugin: string) =>
      (await listPlugins(business, id, person))?.find((row) => row.plugin_id === plugin)?.state;
    vi.mocked(gate.targetBarrierStatus).mockResolvedValue("barrier_report_stale");
    await ensureVendite(business, id, person);
    expect(await state(reader)).toBe("disabled");
    expect(await changePlugin(business, id, person, "disable", optedOut)).toEqual({
      answer: "unchanged",
    });
    vi.mocked(gate.targetBarrierStatus).mockResolvedValue("barrier_ready");
    await ensureVendite(business, id, person);
    expect(await state(reader)).toBe("enabled");
    expect(await state(manual)).toBe("disabled");
    expect(await state(optedOut)).toBe("disabled");
    const audit = await admin.query(
      "select f.action_id from weft.audit_facts f join weft.plugins p on p.id=f.target_id where f.company_id=$1 and p.plugin_id=$2 and f.outcome='succeeded' order by f.occurred_at",
      [id, reader],
    );
    expect(audit.rows.map((row) => row.action_id)).toEqual([
      "core.plugin.installed",
      "core.plugin.suspended",
      "core.plugin.enabled",
    ]);
    vi.mocked(gate.targetBarrierStatus).mockResolvedValue("barrier_report_stale");
    await ensureVendite(business, id, person);
    vi.mocked(gate.targetBarrierStatus).mockResolvedValue("barrier_ready");
    expect(await changePlugin(business, id, person, "enable", VENDITE_ID)).toEqual({
      answer: "enabled",
    });
    expect(
      (
        await admin.query(
          "select sales_resume from weft.plugins where company_id=$1 and plugin_id=$2",
          [id, reader],
        )
      ).rows[0].sales_resume,
    ).toBeNull();
    vi.mocked(gate.targetBarrierStatus).mockResolvedValue("barrier_report_stale");
    await ensureVendite(business, id, person);
    vi.mocked(gate.targetBarrierStatus).mockResolvedValue("barrier_ready");
    await ensureVendite(business, id, person);
    expect(await state(reader)).toBe("disabled");
    await changePlugin(business, id, person, "enable", reader);
    await venditeUserDisable(business, id, person);
    await changePlugin(business, id, person, "enable", VENDITE_ID);
    await ensureVendite(business, id, person);
    expect(await state(reader)).toBe("disabled");
    await changePlugin(business, id, person, "enable", reader);
    await withCompany(db.pool(JOBS_ROLE), id, (client) =>
      client.query(
        "select weft.plugin_integrity_quarantine($1,'weft',revision) from weft.plugin_integrity_live($1,'weft')",
        [VENDITE_ID],
      ),
    );
    expect(await state(reader)).toBe("disabled");
    expect(
      (
        await admin.query(
          "select actor_name from weft.audit_facts where company_id=$1 and action_id='core.plugin.suspended' order by occurred_at desc limit 1",
          [id],
        )
      ).rows[0].actor_name,
    ).toBe("plugin_integrity");
  } finally {
    vi.restoreAllMocks();
  }
});

it("leaves a suspended consumer off after Sales is removed, restored and recovered again", async () => {
  const barrier = vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  try {
    const { id, person } = await freshOwner("Marco", "marco@restore.example", "Bottega Esempio");
    await ensureVendite(business, id, person);
    const review = await readFile(
      new URL("../fixtures/quote-review.manifest.json", import.meta.url),
      "utf8",
    );
    expect(await installPlugin(business, id, person, review)).toEqual({ answer: "installed" });
    const reader = async () =>
      (
        await admin.query(
          "select state,sales_resume from weft.plugins where company_id=$1 and plugin_id='com.example.review'",
          [id],
        )
      ).rows[0];
    barrier.mockResolvedValue("barrier_report_stale");
    await ensureVendite(business, id, person);
    expect(await reader()).toEqual({ state: "disabled", sales_resume: expect.any(String) });
    expect(await changePlugin(business, id, person, "uninstall", VENDITE_ID)).toEqual({
      answer: "uninstalled",
    });
    barrier.mockResolvedValue("barrier_ready");
    expect(await installOfficialPlugin(business, id, person, VENDITE_ID)).toEqual({
      answer: "restored",
    });
    expect(await reader()).toEqual({ state: "disabled", sales_resume: null });
    barrier.mockResolvedValue("barrier_report_stale");
    await ensureVendite(business, id, person);
    barrier.mockResolvedValue("barrier_ready");
    expect(await ensureVendite(business, id, person)).toEqual({ answer: "enabled", menu: true });
    expect(await reader()).toEqual({ state: "disabled", sales_resume: null });
  } finally {
    barrier.mockRestore();
  }
});
