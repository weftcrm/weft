// SPDX-License-Identifier: AGPL-3.0-only
// The action log against a real database: every allowed call that completes or
// fails while the process runs leaves exactly one fact, "succeeded" with its
// effect or "failed" with nothing else; a denied call leaves none; bodies expire;
// and no Weft role can write the log except through the audit writer, nor read,
// change or truncate it.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type ActionData, type ActionDef, MAX_ACTION_VERSION } from "../../src/actions.ts";
import {
  ActionDeniedError,
  ActionFailedError,
  type ActionRegistry,
  type ActionRequest,
  createActionRegistry,
  RECOVERY_DELAYS_MS,
} from "../../src/audit.ts";
import {
  CORE_ACTIONS,
  createPool,
  INSTALLED_REF,
  INSTALLER,
  JOBS_ROLE,
  MIGRATOR_ROLE,
  RUNTIME_ROLE,
  readInstallation,
  recordInstallation,
  runWorker,
  withCompany,
} from "../../src/index.ts";
import { createTestDatabase, type TestDatabase } from "../../src/testing.ts";
import { createPlaces, placesPool } from "./places.ts";

// Fixture: the fictional company "Bottega Esempio", with its places Milano and Torino.
const COMPANY_ID = randomUUID();
const COMPANY = { kind: "company", id: COMPANY_ID } as const;
/** A company that was never provisioned: a context it could be given. */
const OTHER_COMPANY_ID = randomUUID();

/** The statement of the test actions that add a site. */
const SITE_STATEMENTS = {
  add_site: "insert into weft_fixture.places (company_id, name) values ($1, $2)",
} as const;

function addSite(data: ActionData, companyId: string, name: "Milano" | "Torino") {
  return data.run("add_site", [companyId, name]);
}

let leaked: ActionData | undefined;
/** How many times the handler of test.site.unlisted ran. */
let unlistedRuns = 0;

/** What test.site.witness saw before its effect finished. */
let witnessed: { callId: string; state: string | undefined; facts: number } | undefined;
/** How many times the handler of test.site.added ran. */
let addedRuns = 0;

/** Test actions: their effects use the places of the tests (places.ts), which the runtime role may write. */
const ACTIONS: ActionDef[] = [
  {
    id: "test.site.added",
    version: 1,
    target: "company",
    allow: { system: ["installer"] },
    undo: { kind: "inverse", action: "test.site.removed@1" },
    statements: SITE_STATEMENTS,
    async run(data, call) {
      addedRuns++;
      const { name } = call.input as { name: "Milano" | "Torino" };
      await addSite(data, call.target.id, name);
      return { output: `added ${name}` };
    },
  },
  {
    id: "test.site.removed",
    version: 1,
    target: "company",
    allow: { system: [] },
    undo: { kind: "inverse", action: "test.site.added@1" },
    async run() {
      return {};
    },
  },
  {
    id: "test.site.broken",
    version: 1,
    target: "company",
    allow: { system: ["installer"] },
    undo: { kind: "none", reason: "It always fails." },
    statements: SITE_STATEMENTS,
    async run(data, call) {
      await addSite(data, call.target.id, "Milano");
      throw new Error("the effect failed halfway");
    },
  },
  {
    // Its effect and its fact are written; the commit is refused (see beforeAll).
    id: "test.site.vetoed",
    version: 1,
    target: "company",
    allow: { system: ["installer"] },
    undo: { kind: "none", reason: "It never commits." },
    content: { keepDays: 30 },
    statements: SITE_STATEMENTS,
    async run(data, call) {
      await addSite(data, call.target.id, "Torino");
      return { output: "added Torino", content: { site: "Torino" } };
    },
  },
  {
    // Tries to run the statement it is given by name, and carries on when it is refused.
    id: "test.site.tampered",
    version: 1,
    target: "company",
    allow: { system: ["installer"] },
    undo: { kind: "none", reason: "It never commits." },
    statements: {
      ...SITE_STATEMENTS,
      // It reads as a data statement; the server refuses a second statement.
      both: "select 1; commit",
    },
    async run(data, call) {
      await addSite(data, call.target.id, "Torino");
      await data.run(call.input as string).catch(() => undefined);
      return { output: "added Torino" };
    },
  },
  {
    id: "test.site.leaked",
    version: 1,
    target: "company",
    allow: { system: ["installer"] },
    undo: { kind: "none", reason: "It changes nothing." },
    statements: SITE_STATEMENTS,
    async run(data) {
      leaked = data;
      return {};
    },
  },
  {
    // Moves its transaction to another company, with a data statement.
    id: "test.site.moved",
    version: 1,
    target: "company",
    allow: { system: ["installer"] },
    undo: { kind: "none", reason: "It never commits." },
    statements: { move: "select pg_catalog.set_config('weft.company_id', $1, true)" },
    async run(data) {
      await data.run("move", [randomUUID()]);
      return {};
    },
  },
  {
    // Sets its own company at session scope, where it would outlive the transaction.
    id: "test.site.pinned",
    version: 1,
    target: "company",
    allow: { system: ["installer"] },
    undo: { kind: "none", reason: "It changes nothing." },
    statements: { pin: "select pg_catalog.set_config('weft.company_id', $1, false)" },
    async run(data, call) {
      await data.run("pin", [call.target.id]);
      return { output: "pinned" };
    },
  },
  {
    id: "test.note.kept",
    version: 1,
    target: "company",
    allow: { system: ["installer"] },
    undo: { kind: "none", reason: "A test note changes nothing." },
    content: { keepDays: 30 },
    async run(_data, call) {
      return { content: { note: call.input } };
    },
  },
  {
    id: "test.note.unkept",
    version: 1,
    target: "company",
    allow: { system: ["installer"] },
    undo: { kind: "none", reason: "A test note changes nothing." },
    async run() {
      return { content: { note: "a body nobody declared" } };
    },
  },
  {
    id: "test.version.last",
    version: MAX_ACTION_VERSION,
    target: "company",
    allow: { system: ["installer"] },
    undo: { kind: "none", reason: "It changes nothing." },
    async run() {
      return {};
    },
  },
  {
    // Sees the pending attempt, and no fact, before its effect finishes.
    id: "test.site.witness",
    version: 1,
    target: "company",
    allow: { system: ["installer"] },
    undo: { kind: "none", reason: "It only looks." },
    async run(_data, call) {
      const attempt = await admin.query<{ state: string }>(
        "select state from weft.action_attempts where id = $1",
        [call.callId],
      );
      const stored = await admin.query<{ n: number }>(
        "select count(*)::int as n from weft.audit_facts where id = $1",
        [call.callId],
      );
      witnessed = {
        callId: call.callId,
        state: attempt.rows[0]?.state,
        facts: stored.rows[0]?.n ?? 0,
      };
      return { output: "seen" };
    },
  },
  {
    // Registered in the code but not in the database, which does not admit it.
    id: "test.site.unlisted",
    version: 1,
    target: "company",
    allow: { system: ["installer"] },
    undo: { kind: "none", reason: "It never runs." },
    statements: SITE_STATEMENTS,
    async run(data, call) {
      unlistedRuns++;
      await addSite(data, call.target.id, "Milano");
      return {};
    },
  },
  {
    id: "test.follow.kept",
    version: 1,
    target: "company",
    allow: { system: ["installer"] },
    undo: { kind: "none", reason: "The follow decides whether it stays." },
    statements: SITE_STATEMENTS,
    async run(data, call) {
      await addSite(data, call.target.id, "Milano");
      return {
        output: "kept",
        follow: [{ action: "test.follow.boom@1", target: call.target }],
      };
    },
  },
  {
    id: "test.follow.boom",
    version: 1,
    target: "company",
    allow: { system: ["installer"] },
    undo: { kind: "none", reason: "It always fails." },
    async run() {
      throw new Error("the follow failed");
    },
  },
  {
    id: "test.follow.outer",
    version: 1,
    target: "company",
    allow: { system: ["installer"] },
    undo: { kind: "none", reason: "The depth of the follow decides." },
    statements: SITE_STATEMENTS,
    async run(data, call) {
      await addSite(data, call.target.id, "Torino");
      return {
        output: "outer",
        follow: [{ action: "test.follow.middle@1", target: call.target }],
      };
    },
  },
  {
    id: "test.follow.middle",
    version: 1,
    target: "company",
    allow: { system: ["installer"] },
    undo: { kind: "none", reason: "It only follows." },
    async run(_data, call) {
      return { follow: [{ action: "test.follow.inner@1", target: call.target }] };
    },
  },
  {
    id: "test.follow.inner",
    version: 1,
    target: "company",
    allow: { system: ["installer"] },
    undo: { kind: "none", reason: "It only follows." },
    async run(_data, call) {
      return { follow: [{ action: "test.follow.lower@1", target: call.target }] };
    },
  },
  {
    id: "test.follow.lower",
    version: 1,
    target: "company",
    allow: { system: ["installer"] },
    undo: { kind: "none", reason: "It only follows." },
    async run(_data, call) {
      return { follow: [{ action: "test.follow.bottom@1", target: call.target }] };
    },
  },
  {
    id: "test.follow.bottom",
    version: 1,
    target: "company",
    allow: { system: ["installer"] },
    undo: { kind: "none", reason: "It never runs." },
    statements: SITE_STATEMENTS,
    async run(data, call) {
      await addSite(data, call.target.id, "Milano");
      return { output: "bottom" };
    },
  },
  {
    id: "test.follow.noted",
    version: 1,
    target: "company",
    allow: { system: ["installer"] },
    undo: { kind: "none", reason: "It only follows." },
    async run(_data, call) {
      return {
        output: "noted",
        follow: [{ action: "test.follow.marked@1", target: call.target }],
      };
    },
  },
  {
    id: "test.follow.marked",
    version: 1,
    target: "company",
    allow: { system: ["installer"] },
    undo: { kind: "none", reason: "It changes nothing." },
    async run() {
      return { output: "marked" };
    },
  },
];

let database: TestDatabase;
let runtime: pg.Pool;
let admin: pg.Client;
const registry = createActionRegistry(ACTIONS);

/** Registers in the database, as the migrations do for the core, the actions of `actions`. */
async function registerInDatabase(client: pg.ClientBase, actions: ActionRegistry, skip: string[]) {
  for (const ref of actions.refs.filter((each) => !skip.includes(each))) {
    const info = actions.describe(ref);
    await client.query(
      `insert into weft_meta.actions (action_id, action_version, target_kind, allow_system, keep_days)
       values ($1, $2, $3, $4, $5)`,
      [info?.id, info?.version, info?.target, info?.allow.system, info?.content?.keepDays ?? null],
    );
  }
}

function request(overrides: Partial<ActionRequest> = {}): ActionRequest {
  return {
    companyId: COMPANY_ID,
    actor: INSTALLER,
    via: "cli",
    action: "test.site.added@1",
    target: COMPANY,
    input: { name: "Milano" },
    ...overrides,
  };
}

interface FactRow {
  id: string;
  occurred_at: Date;
  retain_until: Date;
  outcome: string;
  actor_kind: string;
  actor_name: string;
  via: string;
  action_id: string;
  action_version: number;
  target_kind: string;
  target_id: string;
}

/** Every fact, read by the admin, which bypasses row-level security. */
async function facts(): Promise<FactRow[]> {
  const result = await admin.query<FactRow>(
    "select * from weft.audit_facts order by occurred_at, id",
  );
  return result.rows;
}

/** The facts written since `before`. */
async function factsSince(before: FactRow[]): Promise<FactRow[]> {
  const known = new Set(before.map(({ id }) => id));
  return (await facts()).filter(({ id }) => !known.has(id));
}

async function contentCount(): Promise<number> {
  const result = await admin.query<{ n: number }>(
    "select count(*)::int as n from weft.audit_content",
  );
  return result.rows[0]?.n ?? -1;
}

async function attemptCount(): Promise<number> {
  const result = await admin.query<{ n: number }>(
    "select count(*)::int as n from weft.action_attempts",
  );
  return result.rows[0]?.n ?? -1;
}

async function waitForReady(path: string): Promise<string> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const text = (await readFile(path, "utf8")).trim();
      if (text.length > 0) return text;
    } catch {
      // The child has not committed the attempt yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("the child did not commit its attempt");
}

async function attemptState(id: string): Promise<string | undefined> {
  const result = await admin.query<{ state: string }>(
    "select state from weft.action_attempts where id = $1",
    [id],
  );
  return result.rows[0]?.state;
}

async function siteNames(): Promise<string[]> {
  const result = await admin.query<{ name: string }>(
    "select name from weft_fixture.places order by name",
  );
  return result.rows.map((row) => row.name);
}

function errorCode(error: unknown): string | undefined {
  return (error as { code?: string }).code;
}

/**
 * Runs `statements` in order as `client`, inside one transaction of the company
 * (by default Bottega Esempio) that is then rolled back; returns the first error,
 * or the last result.
 */
async function asCompany(
  client: pg.ClientBase,
  statements: string | string[],
  values: unknown[] = [],
  companyId: string = COMPANY_ID,
): Promise<unknown> {
  await client.query("begin");
  try {
    await client.query("select pg_catalog.set_config('weft.company_id', $1, true)", [companyId]);
    let result: unknown;
    for (const sql of [statements].flat()) {
      result = await client.query(sql, sql.includes("$") ? values : []);
    }
    return result;
  } catch (error) {
    return error;
  } finally {
    await client.query("rollback");
  }
}

/** The arguments of weft.record_action() for a call of test.site.added, with `overrides`. */
function writerCall(overrides: Record<string, unknown> = {}): unknown[] {
  const call = {
    id: randomUUID(),
    outcome: "succeeded",
    actorKind: "system",
    actorName: "installer",
    via: "cli",
    actionId: "test.site.added",
    actionVersion: 1,
    targetKind: "company",
    targetId: COMPANY_ID,
    body: null,
    ...overrides,
  };
  return Object.values(call);
}

const WRITER = "select weft.record_action($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)";

/**
 * What a scripted pool does to one checkout: "refuse" fails to connect;
 * "lose-after" loses the answer to the commit after the server committed, and
 * "lose-before" before the commit reached it; "deny" has the audit writer refuse
 * the call, as an error the server would give again; "ok" changes nothing.
 */
type Checkout = "ok" | "refuse" | "lose-after" | "lose-before" | "deny";

/**
 * A pool that hands out the connections of `pool`, the n-th checkout changed as
 * `script[n]` says (none past the end); `checkouts()` counts them.
 */
function scriptedPool(pool: pg.Pool, script: readonly Checkout[]) {
  let checkouts = 0;
  const scripted = {
    async connect() {
      const step = script[checkouts++] ?? "ok";
      if (step === "refuse") throw new Error("connect ECONNREFUSED 127.0.0.1:5432");
      const client = await pool.connect();
      if (step === "ok") return client;
      return new Proxy(client, {
        get(target, key) {
          if (key === "query") {
            return async (config: unknown, values?: unknown[]) => {
              if (config === "commit" && step !== "deny") {
                if (step === "lose-after") await target.query("commit");
                throw new Error("Connection terminated unexpectedly");
              }
              if (step === "deny" && String(config).startsWith("select weft.record_action(")) {
                throw Object.assign(new Error("the audit writer refused the call"), {
                  severity: "ERROR",
                  code: "42501",
                });
              }
              return target.query(config as string, values);
            };
          }
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
  } as unknown as pg.Pool;
  return { pool: scripted, checkouts: () => checkouts };
}

/**
 * A pool whose effect transaction loses the answer to its commit. The checkout
 * before that one commits the pending attempt and must succeed.
 */
function losingCommitAnswer(pool: pg.Pool, when: "after" | "before"): pg.Pool {
  return scriptedPool(pool, ["ok", when === "after" ? "lose-after" : "lose-before"]).pool;
}

beforeAll(async () => {
  database = await createTestDatabase();
  runtime = placesPool(database.urlFor(RUNTIME_ROLE));
  admin = await database.connect("admin");
  await withCompany(runtime, COMPANY_ID, async (client) => {
    await client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [
      COMPANY_ID,
    ]);
  });
  await createPlaces(admin);
  await registerInDatabase(admin, registry, ["test.site.unlisted@1"]);
  // A commit that fails after the fact was written, as a serialization failure
  // would: a deferred trigger refuses the commit of every test.site.vetoed call.
  await admin.query(`
    create function public.test_refuse_commit() returns trigger language plpgsql as $$
    begin
      raise exception 'the commit was refused' using errcode = '40001';
    end $$;
    revoke all on function public.test_refuse_commit() from public;
    create constraint trigger test_refuse_commit after insert on weft.audit_facts
      deferrable initially deferred for each row
      when (new.action_id = 'test.site.vetoed' and new.outcome = 'succeeded')
      execute function public.test_refuse_commit();
  `);
});

beforeEach(async () => {
  // Each scenario starts without sites; the admin bypasses row-level security.
  await admin.query("delete from weft_fixture.places");
});

afterAll(async () => {
  await runtime?.end();
  await database?.drop();
});

describe("action log", () => {
  it("writes one succeeded fact with the effect of every allowed call, saying who, what, on which record, when and how", async () => {
    const before = await facts();
    const started = (await admin.query<{ now: Date }>("select now()")).rows[0]?.now ?? new Date(0);

    expect(await registry.perform(runtime, request())).toBe("added Milano");
    expect(
      await registry.perform(runtime, request({ via: "web", input: { name: "Torino" } })),
    ).toBe("added Torino");

    const written = await factsSince(before);
    expect(written).toHaveLength(2);
    expect(written.map(({ via }) => via).sort()).toEqual(["cli", "web"]);
    expect(new Set(written.map(({ id }) => id)).size).toBe(2);
    for (const fact of written) {
      expect(fact).toMatchObject({
        outcome: "succeeded",
        actor_kind: "system",
        actor_name: "installer",
        action_id: "test.site.added",
        action_version: 1,
        target_kind: "company",
        target_id: COMPANY_ID,
      });
      expect(fact.occurred_at.getTime()).toBeGreaterThanOrEqual(started.getTime());
    }
    expect(await siteNames()).toEqual(["Milano", "Torino"]);
  });

  it("writes no fact for a denied call: an unregistered action, a malformed name, an actor or a target it does not allow", async () => {
    const before = await facts();
    const attempts = await attemptCount();
    const denied = [
      request({ action: "test.site.renamed@1" }),
      request({ action: "test.site.added@2" }),
      request({ action: "test.site.added" }),
      request({ action: "test.site.added@2147483648" }),
      request({ actor: { kind: "system", name: "jobs" } }),
      request({ action: "test.site.removed@1" }),
      request({ target: { kind: "site", id: COMPANY_ID } }),
      request({ target: { kind: "company", id: randomUUID() } }),
    ];
    const reasons = [];
    for (const call of denied) {
      const error = await registry.perform(runtime, call).catch((caught: unknown) => caught);
      expect(error, call.action).toBeInstanceOf(ActionDeniedError);
      reasons.push((error as ActionDeniedError).reason);
    }
    expect(reasons).toEqual([
      "unregistered",
      "unregistered",
      "malformed",
      "malformed",
      "actor",
      "actor",
      "target",
      "target",
    ]);
    // The core's own install event is not in this registry either.
    await expect(registry.perform(runtime, request({ action: INSTALLED_REF }))).rejects.toThrow(
      "denied action core.system.installed@1: no such action is registered",
    );
    expect(await facts()).toEqual(before);
    expect(await attemptCount()).toBe(attempts);
    expect(await siteNames()).toEqual([]);
  });

  it("writes one failed fact and keeps no business write when the handler fails", async () => {
    const before = await facts();

    const error = await registry
      .perform(runtime, request({ action: "test.site.broken@1" }))
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ActionFailedError);
    const failure = error as ActionFailedError;
    expect(failure.recorded).toBe("failed");
    expect(failure.message).toContain("the effect failed halfway");

    const written = await factsSince(before);
    expect(written).toEqual([
      expect.objectContaining({
        id: failure.callId,
        outcome: "failed",
        actor_name: "installer",
        action_id: "test.site.broken",
        target_id: COMPANY_ID,
      }),
    ]);
    expect(await siteNames()).toEqual([]);
  });

  it("writes one failed fact, and keeps no body and no business write, when the commit fails after the fact was written", async () => {
    const before = await facts();
    const bodies = await contentCount();

    const error = await registry
      .perform(runtime, request({ action: "test.site.vetoed@1" }))
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ActionFailedError);
    const failure = error as ActionFailedError;
    expect(failure.recorded).toBe("failed");
    expect(errorCode(failure.cause)).toBe("40001");

    // The succeeded fact and the body went with the transaction; the failed fact
    // took the same id in a transaction of its own.
    expect(await factsSince(before)).toEqual([
      expect.objectContaining({ id: failure.callId, outcome: "failed" }),
    ]);
    expect(await contentCount()).toBe(bodies);
    expect(await siteNames()).toEqual([]);
  });

  it("reconciles a commit whose answer was lost under the same call id: one fact, saying what happened", async () => {
    // The server committed and the answer was lost: the call was carried out.
    let before = await facts();
    expect(
      await registry.perform(
        losingCommitAnswer(runtime, "after"),
        request({ input: { name: "Torino" } }),
      ),
    ).toBe("added Torino");
    expect(await factsSince(before)).toEqual([expect.objectContaining({ outcome: "succeeded" })]);
    expect(await siteNames()).toEqual(["Torino"]);

    // The commit never reached the server: nothing was kept, and the log says so.
    before = await facts();
    const error = await registry
      .perform(losingCommitAnswer(runtime, "before"), request())
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ActionFailedError);
    expect(await factsSince(before)).toEqual([
      expect.objectContaining({ id: (error as ActionFailedError).callId, outcome: "failed" }),
    ]);
    expect(await siteNames()).toEqual(["Torino"]);
  });

  it("lets a handler run only the statements it declares, neither end nor change the transaction it runs in, nor use it after returning", async () => {
    for (const name of [
      "commit",
      "rollback",
      "select 1",
      "constructor",
      "__proto__",
      "toString",
      // Declared, and it reads as a data statement: the server refuses its second statement.
      "both",
    ]) {
      const before = await facts();
      const error = await registry
        .perform(runtime, request({ action: "test.site.tampered@1", input: name }))
        .catch((caught: unknown) => caught);
      expect(error, name).toBeInstanceOf(ActionFailedError);
      // Had the statement committed, the site would be there without its fact.
      expect(await siteNames(), name).toEqual([]);
      expect(await factsSince(before), name).toEqual([
        expect.objectContaining({ outcome: "failed" }),
      ]);
    }

    await expect(
      registry.perform(runtime, request({ action: "test.site.moved@1" })),
    ).rejects.toThrow("changed the company of its transaction");

    await registry.perform(runtime, request({ action: "test.site.leaked@1" }));
    await expect(leaked?.run("add_site", [COMPANY_ID, "Milano"])).rejects.toThrow(
      "its transaction is no longer open to it",
    );
    expect(await siteNames()).toEqual([]);
  });

  it("leaves no company context on its connection, even when the handler sets its own company at session scope", async () => {
    // One connection, so the query after the call reuses the same session.
    const single = new pg.Pool({ connectionString: database.urlFor(RUNTIME_ROLE), max: 1 });
    const backend = async () =>
      (await single.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]?.pid;
    try {
      const before = await facts();
      const pid = await backend();
      expect(await registry.perform(single, request({ action: "test.site.pinned@1" }))).toBe(
        "pinned",
      );
      expect(await factsSince(before)).toEqual([
        expect.objectContaining({ action_id: "test.site.pinned", outcome: "succeeded" }),
      ]);

      // The same session, with no company: it sees no row of the company.
      expect(await backend()).toBe(pid);
      const setting = await single.query<{ value: string | null }>(
        "select pg_catalog.current_setting('weft.company_id', true) as value",
      );
      expect(setting.rows[0]?.value ?? "").toBe("");
      const seen = await single.query<{ n: number }>(
        "select count(*)::int as n from weft.companies",
      );
      expect(seen.rows[0]?.n).toBe(0);
    } finally {
      await single.end();
    }
  });

  it("accepts a fact only through the audit writer, and only for a call the registry of the database allows", async () => {
    const before = await facts();
    const app = await database.connect(RUNTIME_ROLE);

    // The app holds no privilege on the tables of the log.
    for (const sql of [
      `insert into weft.audit_facts
         (company_id, id, outcome, actor_kind, actor_name, via, action_id, action_version, target_kind, target_id)
       values ($1, gen_random_uuid(), 'succeeded', 'system', 'installer', 'cli', 'test.site.added', 1, 'company', $1)`,
      `insert into weft.audit_content (company_id, fact_id, body, expires_at)
       values ($1, gen_random_uuid(), '{}', now() + interval '1 day')`,
    ]) {
      expect(errorCode(await asCompany(app, sql, [COMPANY_ID])), sql).toBe("42501");
    }

    // The writer applies the rules of authorize() to what weft_meta.actions holds.
    for (const [overrides, code] of [
      [{ actionId: "test.site.renamed" }, "42501"],
      [{ actionId: "test.site.unlisted" }, "42501"],
      [{ actionVersion: 2 }, "42501"],
      [{ actorName: "jobs" }, "42501"],
      [{ actorKind: "user" }, "42501"],
      [{ actionId: "test.site.removed" }, "42501"],
      [{ targetKind: "site" }, "42501"],
      [{ targetId: randomUUID() }, "42501"],
      [{ body: '{"note": "not declared"}' }, "42501"],
      [{ actionId: "test.note.kept", outcome: "failed", body: "{}" }, "42501"],
      [{ outcome: "maybe" }, "22023"],
      [{ id: null }, "22023"],
      [{ actionVersion: "2147483648" }, "22003"],
    ] as const) {
      const error = await asCompany(app, WRITER, writerCall(overrides));
      expect(errorCode(error), JSON.stringify(overrides)).toBe(code);
    }
    // Without the company of the transaction it writes nothing.
    const outside = await app.query(WRITER, writerCall()).catch((caught: unknown) => caught);
    expect(errorCode(outside)).toBe("42501");

    // weft.admit_action() applies the same rules, writes nothing, and reveals only
    // the refusal.
    const ADMIT = "select weft.admit_action($1, $2, $3, $4, $5, $6)";
    /** The actor, action and target of a writer call: what weft.admit_action() takes. */
    const admitArgs = (call: unknown[]) => [...call.slice(2, 4), ...call.slice(5, 9)];
    expect(await asCompany(app, ADMIT, admitArgs(writerCall()))).toMatchObject({ rowCount: 1 });
    for (const overrides of [
      { actionId: "test.site.unlisted" },
      { actionVersion: 2 },
      { actorName: "jobs" },
      { targetKind: "site" },
      { targetId: randomUUID() },
    ]) {
      const error = await asCompany(app, ADMIT, admitArgs(writerCall(overrides)));
      expect(errorCode(error), JSON.stringify(overrides)).toBe("42501");
    }
    const unscoped = await app
      .query(ADMIT, ["system", "installer", "test.site.added", 1, "company", COMPANY_ID])
      .catch((caught: unknown) => caught);
    expect(errorCode(unscoped)).toBe("42501");
    expect(await facts()).toEqual(before);
  });

  it("refuses, before its handler runs, a call the registry of the database does not admit", async () => {
    // test.site.unlisted is registered in the code but not in the database.
    const before = await facts();
    const attempts = await attemptCount();
    const runs = unlistedRuns;
    const error = await registry
      .perform(runtime, request({ action: "test.site.unlisted@1" }))
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ActionDeniedError);
    expect((error as ActionDeniedError).reason).toBe("database");
    expect((error as ActionDeniedError).message).toBe(
      "denied action test.site.unlisted@1: the registry of the database does not admit the call",
    );
    expect(unlistedRuns).toBe(runs);
    expect(await siteNames()).toEqual([]);
    expect(await facts()).toEqual(before);
    expect(await attemptCount()).toBe(attempts);
  });

  it("refuses, before its handler runs, a call for a company that was never provisioned", async () => {
    // A registered action, an allowed actor, the company as target: only the
    // company row is missing, and a fact could not reference it.
    const before = await facts();
    const attempts = await attemptCount();
    const runs = addedRuns;
    const error = await registry
      .perform(
        runtime,
        request({
          companyId: OTHER_COMPANY_ID,
          target: { kind: "company", id: OTHER_COMPANY_ID },
        }),
      )
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ActionDeniedError);
    expect((error as ActionDeniedError).reason).toBe("database");
    expect(addedRuns).toBe(runs);
    expect(await siteNames()).toEqual([]);
    expect(await facts()).toEqual(before);
    expect(await attemptCount()).toBe(attempts);

    // The database says why, to both of its functions.
    const app = await database.connect(RUNTIME_ROLE);
    for (const sql of [
      "select weft.admit_action($1, $2, $3, $4, $5, $6)",
      "select weft.record_action(gen_random_uuid(), 'failed', $1, $2, 'cli', $3, $4, $5, $6, null)",
    ]) {
      const refused = await asCompany(
        app,
        sql,
        ["system", "installer", "test.site.added", 1, "company", OTHER_COMPANY_ID],
        OTHER_COMPANY_ID,
      );
      expect(errorCode(refused), sql).toBe("42501");
      expect(String(refused), sql).toContain("the company of the transaction does not exist");
    }
  });

  it("answers a repeated call id with its stored outcome only when every detail matches, and keeps the original fact", async () => {
    await registry.perform(runtime, request());
    const original = (await facts()).at(-1) as FactRow;
    expect(original.outcome).toBe("succeeded");
    const before = await facts();
    const app = await database.connect(RUNTIME_ROLE);
    const failed = { id: original.id, outcome: "failed" };

    // Another via, another action or another version: refused.
    for (const overrides of [
      { via: "web" },
      { actionId: "test.note.kept" },
      { actionId: "test.version.last", actionVersion: MAX_ACTION_VERSION },
    ]) {
      const error = await asCompany(app, WRITER, writerCall({ ...failed, ...overrides }));
      expect(errorCode(error), JSON.stringify(overrides)).toBe("42501");
      expect(String(error)).toContain("the call is already recorded with other details");
    }
    // Another company: refused too (v1 holds one company, so any other is unknown).
    const elsewhere = await asCompany(
      app,
      WRITER,
      writerCall({ ...failed, targetId: OTHER_COMPANY_ID }),
      OTHER_COMPANY_ID,
    );
    expect(errorCode(elsewhere)).toBe("42501");
    // The same call: the stored outcome, and nothing written.
    const same = (await asCompany(app, WRITER, writerCall(failed))) as pg.QueryResult;
    expect(same.rows).toEqual([{ record_action: "succeeded" }]);
    expect(await facts()).toEqual(before);
  });

  it("records a failed call after its first recovery connection fails, under the same call id", async () => {
    const before = await facts();
    // The attempt, the call, a recovery that cannot connect, then one that can.
    const scripted = scriptedPool(runtime, ["ok", "ok", "refuse", "ok"]);
    const error = await registry
      .perform(scripted.pool, request({ action: "test.site.broken@1" }))
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ActionFailedError);
    const failure = error as ActionFailedError;
    expect(failure.recorded).toBe("failed");
    expect(scripted.checkouts()).toBe(4);
    expect(await factsSince(before)).toEqual([
      expect.objectContaining({ id: failure.callId, outcome: "failed" }),
    ]);
    expect(await siteNames()).toEqual([]);
  });

  it("records a failed call once when the answer to its recovery is lost", async () => {
    const before = await facts();
    // The attempt commits. The recovery commits its failed fact and loses the answer; the next one finds it.
    const scripted = scriptedPool(runtime, ["ok", "ok", "lose-after", "ok"]);
    const error = await registry
      .perform(scripted.pool, request({ action: "test.site.broken@1" }))
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ActionFailedError);
    const failure = error as ActionFailedError;
    expect(failure.recorded).toBe("failed");
    expect(scripted.checkouts()).toBe(4);
    expect(await factsSince(before)).toEqual([
      expect.objectContaining({ id: failure.callId, outcome: "failed" }),
    ]);
  });

  it("records a failed call when its first recovery runs into lock_timeout and the lock then clears", async () => {
    const before = await facts();
    // Another session holds a lock that keeps inserts out of the facts table.
    const locker = await database.connect("admin");
    await locker.query("begin");
    await locker.query("lock table weft.audit_facts in share mode");
    const lockTimeouts: string[] = [];
    const waiting = new pg.Pool({
      connectionString: database.urlFor(RUNTIME_ROLE),
      options: "-c lock_timeout=100",
    });
    // Releases the lock as soon as the server gives up waiting for it.
    const pool = {
      async connect() {
        const client = await waiting.connect();
        return new Proxy(client, {
          get(target, key) {
            if (key === "query") {
              return async (config: unknown, values?: unknown[]) => {
                try {
                  return await target.query(config as string, values);
                } catch (error) {
                  if (errorCode(error) === "55P03") {
                    lockTimeouts.push(String(config));
                    await locker.query("rollback");
                  }
                  throw error;
                }
              };
            }
            const value = Reflect.get(target, key, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      },
    } as unknown as pg.Pool;
    try {
      const error = await registry
        .perform(pool, request({ action: "test.site.broken@1" }))
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ActionFailedError);
      const failure = error as ActionFailedError;
      expect(failure.recorded).toBe("failed");
      // The first recovery timed out on the lock; the next one, same id, wrote the fact.
      expect(lockTimeouts).toEqual([
        "select weft.record_action($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb) as outcome",
      ]);
      expect(await factsSince(before)).toEqual([
        expect.objectContaining({ id: failure.callId, outcome: "failed" }),
      ]);
      expect(await siteNames()).toEqual([]);
    } finally {
      // A no-op once the lock was released; frees it if the test failed before.
      await locker.query("rollback");
      await waiting.end();
    }
  });

  it("stops recovering after a bounded number of attempts, or at once on a refusal that would happen again", async () => {
    let before = await facts();
    // The attempt and the effect, four recoveries that cannot connect, then reconcile.
    let scripted = scriptedPool(runtime, [
      "ok",
      "ok",
      "refuse",
      "refuse",
      "refuse",
      "refuse",
      "ok",
    ]);
    let error = await registry
      .perform(scripted.pool, request({ action: "test.site.broken@1" }))
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ActionFailedError);
    const reconciled = error as ActionFailedError;
    expect(reconciled.recorded).toBe("failed");
    expect(scripted.checkouts()).toBe(2 + RECOVERY_DELAYS_MS.length + 1);
    expect(await factsSince(before)).toEqual([
      expect.objectContaining({ id: reconciled.callId, outcome: "failed" }),
    ]);
    expect(await attemptState(reconciled.callId)).toBe("reconciled");

    before = await facts();
    scripted = scriptedPool(runtime, [
      "ok",
      "ok",
      "refuse",
      "refuse",
      "refuse",
      "refuse",
      "refuse",
    ]);
    error = await registry
      .perform(scripted.pool, request({ action: "test.site.broken@1" }))
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ActionFailedError);
    const abandoned = error as ActionFailedError;
    expect(abandoned.recorded).toBe("unknown");
    expect(String(abandoned.recordingError)).toContain("ECONNREFUSED");
    expect(scripted.checkouts()).toBe(2 + RECOVERY_DELAYS_MS.length + 1);
    expect(await factsSince(before)).toEqual([]);
    expect(await attemptState(abandoned.callId)).toBe("pending");

    before = await facts();
    scripted = scriptedPool(runtime, ["ok", "ok", "deny"]);
    error = await registry
      .perform(scripted.pool, request({ action: "test.site.broken@1" }))
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ActionFailedError);
    const refused = error as ActionFailedError;
    expect(refused.recorded).toBe("unknown");
    expect(scripted.checkouts()).toBe(3);
    expect(await factsSince(before)).toEqual([]);
    expect(await attemptState(refused.callId)).toBe("pending");
  });

  it("commits a pending attempt before the effect and reconciles an abandoned one into one failed fact", async () => {
    expect(await registry.perform(runtime, request({ action: "test.site.witness@1" }))).toBe(
      "seen",
    );
    expect(witnessed?.state).toBe("pending");
    expect(witnessed?.facts).toBe(0);
    const seen = witnessed?.callId ?? "";
    expect(await attemptState(seen)).toBe("reconciled");
    expect(await facts()).toContainEqual(
      expect.objectContaining({ id: seen, outcome: "succeeded" }),
    );

    const before = await facts();
    const scripted = scriptedPool(runtime, [
      "ok",
      "ok",
      "refuse",
      "refuse",
      "refuse",
      "refuse",
      "refuse",
    ]);
    const error = await registry
      .perform(scripted.pool, request({ action: "test.site.broken@1" }))
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ActionFailedError);
    const failure = error as ActionFailedError;
    expect(failure.recorded).toBe("unknown");
    expect(await factsSince(before)).toEqual([]);
    expect(await attemptState(failure.callId)).toBe("pending");

    await admin.query(
      "update weft.action_attempts set lease_expires_at = clock_timestamp() - interval '1 second' where id = $1",
      [failure.callId],
    );
    const jobs = createPool(database.urlFor(JOBS_ROLE), { role: JOBS_ROLE });
    const controller = new AbortController();
    const worker = runWorker(jobs, COMPANY_ID, {
      intervalMs: 50,
      backoff: "0 seconds",
      grace: "0 seconds",
      signal: controller.signal,
    });
    try {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && (await attemptState(failure.callId)) !== "reconciled") {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    } finally {
      controller.abort();
      await worker;
      await jobs.end();
    }
    expect(await factsSince(before)).toEqual([
      expect.objectContaining({ id: failure.callId, outcome: "failed" }),
    ]);
    expect(await attemptState(failure.callId)).toBe("reconciled");
    expect(await siteNames()).toEqual([]);
  });

  it("keeps reconciling through a database outage while the application is still alive", async () => {
    const jobs = createPool(database.urlFor(JOBS_ROLE), { role: JOBS_ROLE });
    const controller = new AbortController();
    let worker: Promise<void> | undefined;
    try {
      const invalid = await Promise.race([
        runWorker(jobs, COMPANY_ID, { backoff: "soon", intervalMs: 50 }).then(
          () => "resolved",
          (error: unknown) => error,
        ),
        new Promise((resolve) => setTimeout(() => resolve("stayed up"), 500)),
      ]);
      expect(invalid).toBeInstanceOf(TypeError);

      const before = await facts();
      const runtimeOutage = scriptedPool(runtime, [
        "ok",
        "ok",
        "refuse",
        "refuse",
        "refuse",
        "refuse",
        "refuse",
      ]);
      const error = await registry
        .perform(runtimeOutage.pool, request({ action: "test.site.broken@1" }))
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ActionFailedError);
      const failure = error as ActionFailedError;
      expect(failure.recorded).toBe("unknown");
      expect(await factsSince(before)).toEqual([]);
      expect(await attemptState(failure.callId)).toBe("pending");
      expect(await siteNames()).toEqual([]);

      const jobsOutage = scriptedPool(jobs, ["ok", "refuse"]);
      let workerError: unknown;
      worker = runWorker(jobsOutage.pool, COMPANY_ID, {
        intervalMs: 50,
        backoff: "0 seconds",
        grace: "0 seconds",
        signal: controller.signal,
      }).catch((caught: unknown) => {
        workerError = caught;
      });
      // The first pass must finish, and the next checkout must already have
      // failed, before the lease expires. Otherwise that first pass records
      // the fact and the outage is never observed.
      const refused = Date.now() + 5_000;
      while (Date.now() < refused && jobsOutage.checkouts() < 2 && workerError === undefined) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(workerError).toBeUndefined();
      expect(jobsOutage.checkouts()).toBeGreaterThanOrEqual(2);
      expect(await attemptState(failure.callId)).toBe("pending");
      await admin.query(
        "update weft.action_attempts set lease_expires_at = clock_timestamp() - interval '1 second' where id = $1",
        [failure.callId],
      );
      const deadline = Date.now() + 5_000;
      while (
        Date.now() < deadline &&
        workerError === undefined &&
        (await attemptState(failure.callId)) !== "reconciled"
      ) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(workerError).toBeUndefined();
      expect(jobsOutage.checkouts()).toBeGreaterThanOrEqual(3);
      expect(await attemptState(failure.callId)).toBe("reconciled");
      expect(await factsSince(before)).toEqual([
        expect.objectContaining({ id: failure.callId, outcome: "failed" }),
      ]);
      expect(await siteNames()).toEqual([]);
    } finally {
      controller.abort();
      await worker;
      await jobs.end();
    }
  }, 20_000);

  it("keeps the worker running when a query on an open connection times out, and reconciles once the lock clears", async () => {
    const jobs = createPool(database.urlFor(JOBS_ROLE), {
      role: JOBS_ROLE,
      queryTimeoutMillis: 300,
    });
    const blocker = await database.connect("admin");
    const controller = new AbortController();
    const logged: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
    let worker: Promise<void> | undefined;
    let workerError: unknown;
    try {
      // An open connection first, so the timeout hits a query, not a checkout.
      await withCompany(jobs, COMPANY_ID, (client) => client.query("select 1"));
      const callId = randomUUID();
      await withCompany(runtime, COMPANY_ID, async (client) => {
        await client.query(
          "select weft.open_action_attempt($1, 'system', 'installer', 'cli', 'test.site.added', 1, 'company', $2, 'attempt-owner', 60)",
          [callId, COMPANY_ID],
        );
      });
      await admin.query(
        "update weft.action_attempts set lease_expires_at = clock_timestamp() - interval '1 second' where id = $1",
        [callId],
      );
      await blocker.query("begin");
      await blocker.query("lock table weft.action_attempts in access exclusive mode");
      worker = runWorker(jobs, COMPANY_ID, {
        intervalMs: 50,
        backoff: "0 seconds",
        grace: "0 seconds",
        signal: controller.signal,
      }).catch((caught: unknown) => {
        workerError = caught;
      });
      const timedOut = Date.now() + 5_000;
      while (
        Date.now() < timedOut &&
        workerError === undefined &&
        !logged.some((line) => line.includes("Query read timeout"))
      ) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(workerError).toBeUndefined();
      expect(logged.some((line) => line.includes("Query read timeout"))).toBe(true);

      await blocker.query("commit");
      const deadline = Date.now() + 5_000;
      while (
        Date.now() < deadline &&
        workerError === undefined &&
        (await attemptState(callId)) !== "reconciled"
      ) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(workerError).toBeUndefined();
      expect(await attemptState(callId)).toBe("reconciled");
      expect(await facts()).toContainEqual(
        expect.objectContaining({ id: callId, outcome: "failed" }),
      );
    } finally {
      controller.abort();
      await worker;
      spy.mockRestore();
      await blocker.query("rollback").catch(() => undefined);
      await blocker.end();
      await jobs.end();
    }
  }, 20_000);

  it("closes an attempt only when its fact exists, and a reconciled lookup refuses other details", async () => {
    const callId = randomUUID();
    await withCompany(runtime, COMPANY_ID, async (client) => {
      await client.query(
        "select weft.open_action_attempt($1, 'system', 'installer', 'cli', 'test.site.added', 1, 'company', $2, 'attempt-owner', 60)",
        [callId, COMPANY_ID],
      );
    });
    await expect(
      withCompany(runtime, COMPANY_ID, (client) =>
        client.query("select weft.close_action_attempt($1)", [callId]),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    expect(await attemptState(callId)).toBe("pending");
    expect(await facts()).not.toContainEqual(expect.objectContaining({ id: callId }));

    const before = await facts();
    await registry.perform(runtime, request());
    const stored = (await factsSince(before))[0];
    expect(stored?.outcome).toBe("succeeded");
    await admin.query("update weft.action_attempts set actor_name = 'other' where id = $1", [
      stored?.id,
    ]);
    await expect(
      withCompany(runtime, COMPANY_ID, (client) =>
        client.query("select weft.reconcile_action_attempt($1) as outcome", [stored?.id]),
      ),
    ).rejects.toMatchObject({ code: "42501", message: expect.stringMatching(/other details/) });
    expect(await facts()).toContainEqual(
      expect.objectContaining({ id: stored?.id, outcome: "succeeded", actor_name: "installer" }),
    );
  });

  it("a process killed after its pending attempt and before the effect leaves one failed fact once the worker runs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "weft-die-"));
    const ready = join(dir, "ready");
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL("./die-before-effect.ts", import.meta.url))],
      {
        env: {
          ...process.env,
          WEFT_DATABASE_URL: database.urlFor(RUNTIME_ROLE),
          WEFT_COMPANY_ID: COMPANY_ID,
          WEFT_READY: ready,
        },
      },
    );
    let stderr = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    try {
      const callId = await waitForReady(ready);
      expect(await attemptState(callId)).toBe("pending");
      expect(await siteNames()).toEqual([]);
      const exited = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("the child stayed up")), 5_000);
        child.on("close", () => {
          clearTimeout(timer);
          resolve();
        });
      });
      child.kill("SIGKILL");
      await exited;
      await admin.query(
        "update weft.action_attempts set lease_expires_at = clock_timestamp() - interval '1 second' where id = $1",
        [callId],
      );
      const jobs = createPool(database.urlFor(JOBS_ROLE), { role: JOBS_ROLE });
      const controller = new AbortController();
      const worker = runWorker(jobs, COMPANY_ID, {
        intervalMs: 50,
        backoff: "0 seconds",
        grace: "0 seconds",
        signal: controller.signal,
      });
      try {
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline && (await attemptState(callId)) !== "reconciled") {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      } finally {
        controller.abort();
        await worker;
        await jobs.end();
      }
      expect(await attemptState(callId)).toBe("reconciled");
      expect(await facts()).toContainEqual(
        expect.objectContaining({ id: callId, outcome: "failed" }),
      );
      expect(await siteNames()).toEqual([]);
    } catch (error) {
      child.kill("SIGKILL");
      throw new Error(`${(error as Error).message}\n${stderr}`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps a fact 12 calendar months, at a time the database sets", async () => {
    await registry.perform(runtime, request());
    const fact = (await facts()).at(-1) as FactRow;
    const expected = await admin.query<{ until: Date }>(
      "select (($1::timestamptz at time zone 'UTC') + interval '12 months') at time zone 'UTC' as until",
      [fact.occurred_at],
    );
    expect(fact.retain_until).toEqual(expected.rows[0]?.until);
    // Nobody can choose the retention, which is generated, not even the owner.
    const owner = await database.connect(MIGRATOR_ROLE);
    const error = await asCompany(
      owner,
      `insert into weft.audit_facts
         (company_id, id, outcome, actor_kind, actor_name, via, action_id, action_version, target_kind, target_id, retain_until)
       values ($1, gen_random_uuid(), 'succeeded', 'system', 'installer', 'cli', 'test.site.added', 1, 'company', $1, now())`,
      [COMPANY_ID],
    );
    expect(errorCode(error)).toBe("428C9");
  });

  it("records versions up to the largest the log can store", async () => {
    const before = await facts();
    await registry.perform(runtime, request({ action: `test.version.last@${MAX_ACTION_VERSION}` }));
    expect(await factsSince(before)).toEqual([
      expect.objectContaining({
        action_id: "test.version.last",
        action_version: MAX_ACTION_VERSION,
      }),
    ]);
  });

  it("lets no Weft role change or delete a fact", async () => {
    await registry.perform(runtime, request());
    const before = await facts();

    // The app holds no privilege on the log.
    const app = await database.connect(RUNTIME_ROLE);
    for (const sql of [
      "update weft.audit_facts set actor_name = 'someone_else'",
      "delete from weft.audit_facts",
      "update weft.audit_content set body = '{}'",
      "delete from weft.audit_content",
      "truncate weft.audit_facts",
      "truncate weft.audit_content",
    ]) {
      expect(errorCode(await asCompany(app, sql)), sql).toBe("42501");
    }
    // The owner holds the privileges, but forced row-level security has no update
    // or delete policy, so it matches no row to change.
    const owner = await database.connect(MIGRATOR_ROLE);
    for (const sql of [
      "update weft.audit_facts set actor_name = 'someone_else'",
      "update weft.audit_facts set outcome = 'failed'",
      "delete from weft.audit_facts",
      "update weft.audit_content set body = '{}'",
      "delete from weft.audit_content",
    ]) {
      expect(await asCompany(owner, sql), sql).toMatchObject({ rowCount: 0 });
    }
    expect(await facts()).toEqual(before);
  });

  it("keeps its facts and bodies when the migration owner tries to truncate them", async () => {
    await registry.perform(runtime, request({ action: "test.note.kept@1", input: "Milano" }));
    const before = await facts();
    const bodies = await contentCount();
    expect(bodies).toBeGreaterThan(0);

    const owner = await database.connect(MIGRATOR_ROLE);
    // The owner gave up TRUNCATE on both tables of the log, cascades included.
    for (const sql of [
      "truncate weft.audit_facts",
      "truncate weft.audit_facts cascade",
      "truncate weft.audit_content",
      "truncate weft.audit_facts, weft.audit_content",
      "truncate weft.companies cascade",
    ]) {
      const error = await asCompany(owner, sql);
      expect(errorCode(error), sql).toBe("42501");
      expect((error as Error).message, sql).toMatch(/permission denied/);
    }
    // Taking the privilege back does not help: a trigger refuses the truncate.
    for (const table of ["weft.audit_facts", "weft.audit_content"]) {
      const error = await asCompany(owner, [
        "grant truncate on weft.audit_facts, weft.audit_content to weft_migrator",
        `truncate ${table} cascade`,
      ]);
      expect(errorCode(error), table).toBe("42501");
      expect((error as Error).message, table).toMatch(/the action log cannot be truncated/);
    }

    expect(await facts()).toEqual(before);
    expect(await contentCount()).toBe(bodies);
  });

  it("keeps a body with its fact only where the action declares one, for the days it declares", async () => {
    const before = await facts();
    await registry.perform(runtime, request({ action: "test.note.kept@1", input: "Milano first" }));
    const [fact] = await factsSince(before);
    expect(fact?.outcome).toBe("succeeded");

    const content = await admin.query<{
      body: unknown;
      created_at: Date;
      expires_at: Date;
    }>("select body, created_at, expires_at from weft.audit_content where fact_id = $1", [
      fact?.id,
    ]);
    expect(content.rows).toHaveLength(1);
    const row = content.rows[0];
    expect(row?.body).toEqual({ note: "Milano first" });
    expect(row?.created_at).toEqual(fact?.occurred_at);
    // keepDays: 30, counted in whole UTC days.
    expect((row?.expires_at.getTime() ?? 0) - (row?.created_at.getTime() ?? 0)).toBe(
      30 * 86_400_000,
    );

    // An action that declares no content cannot keep one: the call fails, its fact
    // says so, and no body is kept.
    const bodies = await contentCount();
    const marked = await facts();
    const error = await registry
      .perform(runtime, request({ action: "test.note.unkept@1" }))
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ActionFailedError);
    expect((error as Error).message).toContain("returned content but declares none");
    expect(await factsSince(marked)).toEqual([expect.objectContaining({ outcome: "failed" })]);
    expect(await contentCount()).toBe(bodies);
  });

  it("hides a body once it expires, from every role, even inside a transaction opened before", async () => {
    const before = await facts();
    await registry.perform(runtime, request({ action: "test.note.kept@1", input: "expiring" }));
    const [fact] = await factsSince(before);
    // The body now expires in a moment.
    await admin.query(
      "update weft.audit_content set expires_at = clock_timestamp() + interval '1500 milliseconds' where fact_id = $1",
      [fact?.id],
    );
    const expiry = await admin.query<{ expires_at: Date }>(
      "select expires_at from weft.audit_content where fact_id = $1",
      [fact?.id],
    );

    // The owner may read the table. One transaction reads before and after the expiry.
    const owner = await database.connect(MIGRATOR_ROLE);
    const read = () =>
      owner.query("select body from weft.audit_content where fact_id = $1", [fact?.id]);
    await owner.query("begin");
    try {
      await owner.query("select pg_catalog.set_config('weft.company_id', $1, true)", [COMPANY_ID]);
      const opened = await owner.query<{ now: Date }>("select now()");
      expect((await read()).rows).toEqual([{ body: { note: "expiring" } }]);
      await owner.query("select pg_catalog.pg_sleep(2)");
      expect((await read()).rows).toEqual([]);
      // The transaction started before the expiry: now() alone would still show it.
      expect(opened.rows[0]?.now.getTime()).toBeLessThan(expiry.rows[0]?.expires_at.getTime() ?? 0);
    } finally {
      await owner.query("rollback");
    }
    // It is still stored until the retention job removes it (S19), but no role sees it.
    const stored = await admin.query("select 1 from weft.audit_content where fact_id = $1", [
      fact?.id,
    ]);
    expect(stored.rowCount).toBe(1);

    // The database refuses a body that would outlive the 12 months of its fact, or that has no expiry.
    for (const expiresAt of ["now() + interval '12 months 1 day'", "now()", "null"]) {
      const error = await asCompany(
        owner,
        `insert into weft.audit_content (company_id, fact_id, body, expires_at)
         values ($1, $2, '{}', ${expiresAt})`,
        [COMPANY_ID, fact?.id],
      );
      expect(errorCode(error), expiresAt).toMatch(/^23(514|502)$/);
    }
  });

  it("cannot be read by the app: no route lists audit rows yet", async () => {
    await recordInstallation(runtime, COMPANY_ID);
    const app = await database.connect(RUNTIME_ROLE);
    for (const table of ["weft.audit_facts", "weft.audit_content", "weft_meta.actions"]) {
      const error = await asCompany(app, `select * from ${table}`);
      expect(errorCode(error), table).toBe("42501");
      const count = await asCompany(app, `select count(*) from ${table}`);
      expect(errorCode(count), table).toBe("42501");
    }
    // The only thing the app may learn from the log is when Weft was installed.
    const installed = await asCompany(app, "select weft.installed_at() as at");
    expect((installed as pg.QueryResult).rows[0]?.at).toBeInstanceOf(Date);
  });

  it("shows a company only its own facts", async () => {
    const owner = await database.connect(MIGRATOR_ROLE);
    // Without a company context the owner sees no fact.
    const outside = await owner.query("select count(*)::int as n from weft.audit_facts");
    expect(outside.rows[0]?.n).toBe(0);
    // Another company sees no fact and no installation.
    const other = randomUUID();
    expect(
      await withCompany(runtime, other, async (client) => {
        const result = await client.query("select weft.installed_at() as at");
        return result.rows[0]?.at;
      }),
    ).toBeNull();
  });
});

describe("installation", () => {
  it("records Weft installed as a system event of the installer, which the status page reads", async () => {
    const company = randomUUID();
    const fresh = await createTestDatabase();
    const pool = createPool(fresh.urlFor(RUNTIME_ROLE));
    try {
      await withCompany(pool, company, (client) =>
        client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [
          company,
        ]),
      );
      expect(await readInstallation(pool, company)).toBeUndefined();

      // An install whose transaction did not commit is not an installation.
      await withCompany(pool, company, (client) =>
        client.query(WRITER, [
          randomUUID(),
          "failed",
          "system",
          "installer",
          "cli",
          "core.system.installed",
          1,
          "company",
          company,
          null,
        ]),
      );
      expect(await readInstallation(pool, company)).toBeUndefined();

      await recordInstallation(pool, company);
      await recordInstallation(pool, company);

      const observer = await fresh.connect("admin");
      const rows = await observer.query<FactRow>(
        "select * from weft.audit_facts where outcome = 'succeeded' order by occurred_at",
      );
      expect(rows.rows).toHaveLength(2);
      expect(rows.rows[0]).toMatchObject({
        actor_kind: "system",
        actor_name: "installer",
        via: "cli",
        action_id: "core.system.installed",
        action_version: 1,
        target_kind: "company",
        target_id: company,
      });
      // The first install that succeeded is the installation time.
      expect(await readInstallation(pool, company)).toEqual(rows.rows[0]?.occurred_at);
      // No body: the event changes nothing that would need one.
      const content = await observer.query("select count(*)::int as n from weft.audit_content");
      expect(content.rows[0]?.n).toBe(0);
    } finally {
      await pool.end();
      await fresh.drop();
    }
  });

  it("registers in the database exactly the actions of the core", async () => {
    const fresh = await createTestDatabase();
    try {
      const observer = await fresh.connect("admin");
      const rows = await observer.query(
        `select action_id, action_version, target_kind, allow_system, keep_days,
                grant_resource, grant_operation, grant_fields
           from weft_meta.actions order by action_id collate "C", action_version`,
      );
      // Byte order, as CORE_ACTIONS is sorted: the server's own collation may
      // put "core.password.changed" before "core.password.change_refused".
      expect(rows.rows).toEqual(
        CORE_ACTIONS.map((info) => ({
          action_id: info.id,
          action_version: info.version,
          target_kind: info.target,
          allow_system: [...info.allow.system],
          keep_days: info.content?.keepDays ?? null,
          grant_resource: info.allow.grant?.resource ?? null,
          grant_operation: info.allow.grant?.operation ?? null,
          grant_fields: info.allow.grant === undefined ? null : [...info.allow.grant.fields],
        })),
      );
    } finally {
      await fresh.drop();
    }
  });
});

it("rolls a call back when its follow throws and keeps none of the effect", async () => {
  // The attempt commits before the effect. The follow throws inside that
  // effect, so the site insert is gone and the call is recorded as failed.
  const before = await facts();
  const error = await registry
    .perform(runtime, request({ action: "test.follow.kept@1" }))
    .catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(ActionFailedError);
  expect((error as ActionFailedError).message).toContain("the follow failed");
  expect(await siteNames()).toEqual([]);
  const written = await factsSince(before);
  expect(written).toEqual([
    expect.objectContaining({
      id: (error as ActionFailedError).callId,
      outcome: "failed",
      actor_kind: "system",
      actor_name: "installer",
      action_id: "test.follow.kept",
    }),
  ]);
  expect(await attemptState(written[0]?.id ?? "")).toBe("reconciled");
});

it("refuses a follow nested deeper than three levels and keeps none of the effect", async () => {
  const before = await facts();
  const error = await registry
    .perform(runtime, request({ action: "test.follow.outer@1" }))
    .catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(ActionFailedError);
  expect((error as ActionFailedError).message).toContain("a follow is nested too deep");
  expect(await siteNames()).toEqual([]);
  const written = await factsSince(before);
  expect(written).toEqual([
    expect.objectContaining({
      id: (error as ActionFailedError).callId,
      outcome: "failed",
      action_id: "test.follow.outer",
    }),
  ]);
});

it("records a follow for an installer on its own attempt", async () => {
  const before = await facts();
  expect(await registry.perform(runtime, request({ action: "test.follow.noted@1" }))).toBe("noted");
  const written = await factsSince(before);
  expect(written.map((fact) => fact.action_id).sort()).toEqual([
    "test.follow.marked",
    "test.follow.noted",
  ]);
  for (const fact of written) {
    expect(fact).toMatchObject({
      outcome: "succeeded",
      actor_kind: "system",
      actor_name: "installer",
      target_kind: "company",
      target_id: COMPANY_ID,
    });
    expect(await attemptState(fact.id)).toBe("reconciled");
  }
});
