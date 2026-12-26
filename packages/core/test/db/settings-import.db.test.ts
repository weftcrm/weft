// SPDX-License-Identifier: AGPL-3.0-only
import { spawn } from "node:child_process";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { RpcRequest, RpcResponse } from "@weft/plugin-sdk";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { withImport, workshopFiles } from "../../../../examples/workshop/package.ts";
import { asViewer } from "../../src/contacts.ts";
import {
  BUSINESS_ROLE,
  changePlugin,
  createOwner,
  createPerson,
  createPrivatePluginPackage,
  encodePrivateTrustConfig,
  type ImportAnswer,
  importPluginSettings,
  inspectPrivatePluginPackage,
  installPlugin,
  installPrivatePlugin,
  issueInstallCode,
  JOBS_ROLE,
  listPluginImports,
  listPlugins,
  mayImportSettings,
  parsePrivateTrustConfig,
  RUNTIME_ROLE,
  readRoles,
  setPersonRoles,
  withCompany,
} from "../../src/index.ts";
import { RunnerError } from "../../src/plugin-runner/errors.ts";
import * as gate from "../../src/plugin-runner/gate.ts";
import { readImportFile } from "../../src/plugin-runner/import-check.ts";
import * as supervisor from "../../src/plugin-runner/supervisor.ts";
import {
  createTestDatabase,
  openFullSession,
  type TestDatabase,
  type WebActor,
} from "../../src/testing.ts";
import { generatedNumbers } from "../generated-numbers.ts";

vi.setConfig({ testTimeout: 60_000 });
const PLUGIN = "com.example.workshop";
const EXAMPLE = fileURLToPath(new URL("../../../../examples/workshop", import.meta.url));
const company = randomUUID();
let db: TestDatabase;
let business: pg.Pool;
let jobs: pg.Pool;
let admin: pg.Client;
let owner: WebActor;
let seller: WebActor;
let store: string;
const publisher = generateKeyPairSync("ed25519");
const reviewer = generateKeyPairSync("ed25519");
const trust = parsePrivateTrustConfig(
  encodePrivateTrustConfig({
    reviewerActive: reviewer.publicKey,
    publishers: { bottega: [publisher.publicKey] },
  }),
);
const options = () => ({ store, trust });

type Input = { operation: string; values: object; context: { file: string; current: unknown } };
type Rpc = (method: RpcRequest["method"], params: Record<string, unknown>) => Promise<RpcResponse>;
/** The code of the sample, in a process of its own that gets one frame and nothing else. */
async function sample(input: Input): Promise<unknown> {
  const child = spawn(process.execPath, [join(EXAMPLE, "plugin.mjs")], {
    env: {},
    stdio: ["pipe", "pipe", "inherit"],
  });
  child.stdin.write(`${JSON.stringify({ token: "t", input })}\n`);
  for await (const line of createInterface({ input: child.stdout })) {
    child.kill();
    return JSON.parse(line).result;
  }
  throw new RunnerError("protocol");
}
const stage: {
  before: () => Promise<void>;
  check: (input: Input, rpc: Rpc) => Promise<unknown>;
  after: () => Promise<void>;
  /** Ends the job with this code before the check gets its start frame. */
  unstarted?: string | undefined;
} = {
  before: async () => {},
  check: sample,
  after: async () => {},
};
let seen: Input[] = [];

const rates = (version: number, patch: object = {}) =>
  JSON.stringify({ version, oak: 42.5, ash: 38, hour: 30, ...patch }, null, 2);
const send = (file: string, digest?: string, as = owner, patch: object = {}) =>
  importPluginSettings(
    business,
    jobs,
    company,
    as,
    {
      pluginId: PLUGIN,
      kind: "rates",
      file: Buffer.from(file),
      ...(digest !== undefined && { digest }),
      ...patch,
    },
    options(),
  );
async function exam(file: string) {
  const answer = await send(file);
  if (answer?.status !== "examined") throw new Error(JSON.stringify(answer));
  return answer;
}
async function imported(file: string) {
  const answer = await send(file, (await exam(file)).digest);
  expect(answer?.status).toBe("imported");
}
const record = async () =>
  (
    await admin.query(
      "select label, value, version from weft.plugin_company_records where resource='workshop.rates'",
    )
  ).rows[0];
const facts = async () =>
  (
    await admin.query(
      `select f.actor_name person, f.target_kind target, c.body from weft.audit_facts f
         join weft.audit_content c on c.fact_id=f.id
        where f.action_id='core.plugin.settings_imported' order by f.occurred_at`,
    )
  ).rows;

type Card = {
  data: {
    adds: { companyRecordTypes: string[] };
    companySchemas: Record<string, object>;
    grants: object[];
  };
  imports: Record<string, unknown>[];
};
/** Two more kinds, which keep their versions: one counts down from 1000, the other counts up. */
const withKeepers = ({ data, imports }: Card) => {
  for (const [id, versions] of [
    ["down", { digits: 3, downFrom: 1000 }],
    ["up", { digits: 3 }],
  ] as const) {
    const resource = `workshop.${id}`;
    data.adds.companyRecordTypes.push(resource);
    data.companySchemas[resource] = { scope: "company", access: "owner", immutable: true };
    data.grants.push(
      { resource, op: "read", fields: ["value", "version"] },
      { resource, op: "create", fields: ["record_key", "label", "value"] },
    );
    imports.push({ ...imports[0], id, resource, key: "rates_", versions });
  }
};

/** The same owner in a session of their own, and what can end it. */
async function guest() {
  const session = await openFullSession(db, owner.id);
  const change = async (sql: string, values: unknown[] = [session]) => {
    await admin.query("set session_replication_role=replica");
    try {
      expect((await admin.query(sql, values)).rowCount).toBe(1);
    } finally {
      await admin.query("set session_replication_role=origin");
    }
  };
  const actor = { ...owner, credential: { kind: "web", session } } as WebActor;
  return { actor, change };
}
const ENDED = {
  "signed out": "delete from weft_auth.sessions where token=$1",
  expired: "update weft_auth.sessions set expires_at=now() - interval '1 second' where token=$1",
  "without the second factor": "update weft_auth.sessions set second_factor_at=null where token=$1",
} as const;

async function install(version: string, change = (_: Card) => {}) {
  const files = withImport(workshopFiles(EXAMPLE));
  const manifest = { ...JSON.parse(files["manifest.json"]), version };
  change(manifest);
  const raw = JSON.stringify(
    createPrivatePluginPackage({
      companyId: company,
      files: { ...files, "manifest.json": JSON.stringify(manifest) },
      publisherPrivateKey: publisher.privateKey,
      reviewerPrivateKey: reviewer.privateKey,
    }),
  );
  const preview = inspectPrivatePluginPackage(raw, company, trust, "en");
  if (!preview.ok) throw new Error(JSON.stringify(preview));
  const { consentDigest } = preview.preview;
  const { answer } = await installPrivatePlugin(
    business,
    company,
    owner,
    raw,
    consentDigest,
    options(),
  );
  expect(answer).toMatch(/^(installed|upgraded)$/);
  return manifest;
}

beforeAll(async () => {
  db = await createTestDatabase();
  business = db.pool(BUSINESS_ROLE);
  jobs = db.pool(JOBS_ROLE);
  admin = await db.connect("admin");
  const runtime = db.pool(RUNTIME_ROLE);
  const hash = async () => "hash-of-the-fixture-password";
  const actor = async (id: string): Promise<WebActor> => ({
    kind: "user",
    id,
    credential: { kind: "web", session: await openFullSession(db, id) },
  });
  await withCompany(runtime, company, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega')", [company]),
  );
  const code = await issueInstallCode(runtime, company);
  owner = await actor(
    await createOwner(runtime, company, { code, name: "Marco", email: "marco@example.test" }, hash),
  );
  const giulia = { name: "Giulia", email: "giulia@example.test" };
  const person = await createPerson(business, company, owner, giulia, hash);
  const role = (await readRoles(business, company, owner)).find((r) => r.readyKey === "sales");
  await setPersonRoles(business, company, owner, person, [role?.id as string]);
  seller = await actor(person);
  store = await mkdtemp(join(tmpdir(), "weft-import-"));
  vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  // The host side of a real supervisor, with a function in the place of the container.
  vi.spyOn(supervisor, "startTargetSupervisor").mockImplementation(async (config) => {
    expect(config.queue).toMatchObject({ kind: "person" });
    return {
      async run(work) {
        const signal = AbortSignal.timeout(8_000);
        if (!(await work.current(signal))) return "context_denied";
        let input: unknown;
        await stage.before();
        if (stage.unstarted) return stage.unstarted;
        try {
          await work.start((value) => {
            input = value;
          }, signal);
        } catch (error) {
          // The real one ends the job and gives the code.
          if (error instanceof RunnerError) return error.code;
          throw error;
        }
        seen.push(input as Input);
        work.result?.(
          await stage.check(input as Input, (method, params) =>
            work.call({ id: "1", method, token: work.token, params } as RpcRequest, signal),
          ),
        );
        return "complete";
      },
      async close() {
        await stage.after();
      },
    };
  });
  await install("1.0.0");
});
afterAll(async () => {
  vi.restoreAllMocks();
  await db?.drop();
  if (store) await rm(store, { recursive: true, force: true });
});
beforeEach(async () => {
  stage.before = async () => {};
  stage.check = sample;
  stage.after = async () => {};
  stage.unstarted = undefined;
  seen = [];
  await admin.query("delete from weft.plugin_company_records where resource='workshop.rates'");
  await admin.query("set session_replication_role=replica");
  await admin.query(
    `delete from weft.audit_content where fact_id in
       (select id from weft.audit_facts where action_id='core.plugin.settings_imported')`,
  );
  await admin.query("delete from weft.audit_facts where action_id='core.plugin.settings_imported'");
  await admin.query("set session_replication_role=origin");
});

describe("import of a settings file", () => {
  it("examines without saving, imports once and records who, when, kind and version", async () => {
    const first = await exam(rates(1));
    expect(first).toEqual({
      status: "examined",
      version: 1,
      digest: expect.stringMatching(/^[0-9a-f]{64}$/),
      findings: {
        new: [
          { field: "oak", line: 3 },
          { field: "ash", line: 4 },
          { field: "hour", line: 5 },
        ],
        changed: [],
        refused: [],
      },
    });
    expect(await record()).toBeUndefined();
    expect(await facts()).toEqual([]);
    expect(await send(rates(1), first.digest)).toEqual({ status: "imported", version: 1 });
    expect(await record()).toEqual({
      label: "Workshop rates",
      value: { version: 1, oak: 42.5, ash: 38, hour: 30 },
      version: 1,
    });

    const second = await exam(rates(3, { ash: 40 }));
    expect(second.findings).toEqual({
      new: [],
      changed: [{ field: "ash", line: 4 }],
      refused: [],
    });
    await send(rates(3, { ash: 40 }), second.digest);
    expect(await record()).toMatchObject({ value: { version: 3, ash: 40 }, version: 2 });
    // The body has the kind and the version of the file, and nothing else.
    expect(await facts()).toEqual(
      [1, 3].map((version) => ({
        person: owner.id,
        target: "plugin",
        body: { kind: "rates", version },
      })),
    );
    const list = await listPluginImports(business, company, owner, PLUGIN);
    expect(list).toEqual(
      [3, 1].map((version) => ({
        kind: "rates",
        version,
        importedAt: expect.any(Date),
        person: "Marco",
      })),
    );
  });

  it("gives the check only the file and the last imported version, and refuses its calls", async () => {
    await imported(rates(1));
    seen = [];
    await exam(rates(2));
    expect(seen).toEqual([
      {
        operation: "workshop.check_rates@1",
        values: {},
        context: { file: rates(2), current: { version: 1, oak: 42.5, ash: 38, hour: 30 } },
      },
    ]);
    const replies: RpcResponse[] = [];
    for (const [method, params] of [
      ["records.read", { resource: "workshop.rates", recordId: "current", fields: ["value"] }],
      [
        "records.write",
        {
          resource: "workshop.sheet",
          op: "create",
          fields: { record_key: "x", label: "x", value: 1 },
        },
      ],
      ["actions.call", { ref: "sales.quotes.list@1", input: {} }],
    ] as const) {
      stage.check = async (_input, rpc) => {
        replies.push(await rpc(method, params));
        return { new: [], changed: [], refused: [] };
      };
      // An answer after a refused call does not count, however well made.
      expect(await send(rates(2)), method).toEqual({ status: "check_failed" });
    }
    expect(replies.map((reply) => reply.ok)).toEqual([false, false, false]);
  });

  it("refuses a file whole when the check refuses a part, also at the confirmation", async () => {
    const { digest } = await exam(rates(1));
    const refused = {
      status: "refused",
      version: 1,
      findings: {
        new: [
          { field: "oak", line: 3 },
          { field: "hour", line: 5 },
        ],
        changed: [],
        refused: [{ code: "unknown_field" }, { code: "not_a_rate", field: "ash", line: 4 }],
      },
    };
    const wrong = rates(1, { ash: -1, other: true });
    expect(await send(wrong)).toEqual(refused);
    expect(await send(wrong, digest)).toEqual(refused);
    expect(await record()).toBeUndefined();
  });

  it("drops an answer with anything that the card does not declare", async () => {
    const empty = { new: [], changed: [], refused: [] };
    for (const answer of [
      "Everything is fine",
      { ...empty, note: "42.5" },
      { ...empty, new: [{ field: "Oak costs 42.5" }] },
      { ...empty, refused: [{ code: "not_a_rate", field: "x".repeat(4096) }] },
    ]) {
      stage.check = async () => answer;
      expect(await send(rates(1)), JSON.stringify(answer)?.slice(0, 80)).toEqual({
        status: "check_failed",
      });
    }
    stage.check = async () => ({ ...empty, new: [{ field: "oak", line: 6 }] });
    expect(await send(rates(1))).toMatchObject({ status: "examined" });
  });

  it("says already imported to a second confirmation, together or after a lost answer", async () => {
    const { digest } = await exam(rates(1));
    const both = await Promise.all([send(rates(1), digest), send(rates(1), digest)]);
    expect(both.map((answer) => answer?.status).sort()).toEqual(["already_imported", "imported"]);
    expect(await send(rates(1), digest)).toEqual({ status: "already_imported", version: 1 });
    expect(await send(rates(1))).toEqual({ status: "already_imported", version: 1 });
    expect((await record()).version).toBe(1);
    expect(await facts()).toHaveLength(1);
  });

  it("makes the second confirmation wait for the first", async () => {
    const { digest } = await exam(rates(1));
    const holder = await db.connect("admin");
    await holder.query("begin");
    // The lock is taken once both files are at the check, so only the confirmations wait for it.
    let checking = 0;
    let locked = () => {};
    const held = new Promise<void>((resolve) => {
      locked = resolve;
    });
    stage.check = async (input) => {
      if (++checking === 2) {
        await holder.query("select weft.lock_team($1)", [company]);
        locked();
      }
      await held;
      return sample(input);
    };
    // Two concurrent calls by the same owner can contend on context issuance (`55P03` -> `busy`).
    const patient = async () => {
      let answer = await send(rates(1), digest);
      for (let retry = 0; retry < 5 && answer?.status === "busy"; retry++)
        answer = await send(rates(1), digest);
      return answer;
    };
    let done = 0;
    const both = [patient(), patient()].map((answer) =>
      answer.finally(() => {
        done++;
        locked();
      }),
    );
    // Both passed the check and wait for the same lock, before they read the record.
    try {
      await vi.waitFor(async () => {
        const { rows } = await admin.query(
          `select count(*)::int n from pg_stat_activity
            where datname=current_database() and wait_event_type='Lock'
              and query like '%plugin_import_lock%'`,
        );
        expect(rows[0].n).toBe(2);
      }, 10_000);
      expect(done).toBe(0);
    } finally {
      locked();
      await holder.query("rollback");
    }
    expect((await Promise.all(both)).map((a) => a?.status).sort()).toEqual([
      "already_imported",
      "imported",
    ]);
    expect(await facts()).toHaveLength(1);
  });

  it("refuses the same version with other values, and a lower version, before the check", async () => {
    await imported(rates(2));
    seen = [];
    expect(await send(rates(2, { oak: 1 }))).toEqual({ status: "version_conflict" });
    expect(await send(rates(1))).toEqual({ status: "version_older" });
    expect(seen).toEqual([]);
    expect(await record()).toMatchObject({ value: { version: 2, oak: 42.5 }, version: 1 });
  });

  it("asks a new exam when the file, the current version or the plugin changed", async () => {
    const again = { status: "exam_again" };
    const { digest } = await exam(rates(1));
    expect(await send(rates(1, { oak: 43 }), digest)).toEqual(again);
    expect(await send(rates(1), "0".repeat(64))).toEqual(again);
    expect(await record()).toBeUndefined();

    const third = await exam(rates(3));
    await imported(rates(2));
    expect(await send(rates(3), third.digest)).toEqual(again);

    // The explanation would read the same, but it compared the file with another version.
    const higher = await exam(rates(5, { ash: 41 }));
    await imported(rates(4, { ash: 40 }));
    expect((await exam(rates(5, { ash: 41 }))).findings).toEqual(higher.findings);
    expect(await send(rates(5, { ash: 41 }), higher.digest)).toEqual(again);

    const before = await exam(rates(5));
    await install("1.0.1");
    expect(await send(rates(5), before.digest)).toEqual(again);
    expect((await record()).version).toBe(2);
  });

  it("asks a new exam when something changes after the repeated check", async () => {
    await imported(rates(1));
    const again = { status: "exam_again" };
    const first = await exam(rates(3));
    stage.after = async () => {
      stage.after = async () => {};
      await imported(rates(2));
    };
    expect(await send(rates(3), first.digest)).toEqual(again);
    expect(await record()).toMatchObject({ value: { version: 2 } });

    const second = await exam(rates(3));
    stage.after = async () => {
      stage.after = async () => {};
      await install("1.0.2");
    };
    expect(await send(rates(3), second.digest)).toEqual(again);
    expect(await record()).toMatchObject({ value: { version: 2 } });
  });

  it("writes the record and the history together or not at all", async () => {
    const { digest } = await exam(rates(1));
    await admin.query(
      `alter table weft.audit_content add constraint no_import
         check (body->>'kind' is distinct from 'rates') not valid`,
    );
    try {
      await expect(send(rates(1), digest)).rejects.toThrow();
      expect(await record()).toBeUndefined();
    } finally {
      await admin.query("alter table weft.audit_content drop constraint no_import");
    }
    expect(await send(rates(1), digest)).toEqual({ status: "imported", version: 1 });
  });

  it("answers the same to everybody but the owner with the second factor, in every state", async () => {
    const { digest } = await exam(rates(1));
    const states: [string, string | undefined, object][] = [
      [rates(1), undefined, {}],
      [rates(1), digest, {}],
      ["not a file", undefined, {}],
      [rates(1), undefined, { pluginId: "com.example.none" }],
      [rates(1), undefined, { kind: "none" }],
    ];
    const refusedTo = async (as: WebActor) => {
      seen = [];
      for (const [file, known, patch] of states)
        expect(await send(file, known, as, patch)).toBeNull();
      expect(await mayImportSettings(business, company, as)).toBe(false);
      expect(await listPluginImports(business, company, as, PLUGIN)).toBeNull();
      expect(seen).toEqual([]);
      for (const sql of [
        "select weft.plugin_import_lock('com.example.workshop', gen_random_uuid())",
        "select weft.plugin_import_record('com.example.workshop', 'rates', 1)",
        "select * from weft.plugin_imports('com.example.workshop')",
        "select weft.plugin_import_version('com.example.workshop', 'rates', 1)",
      ])
        await expect(
          asViewer(business, company, as, (client) => client.query(sql)),
          sql,
        ).rejects.toMatchObject({ code: "42501" });
    };
    await refusedTo(seller);
    // The same owner, in a session that did not pass the second factor.
    const { actor, change } = await guest();
    await change(ENDED["without the second factor"]);
    await refusedTo(actor);
    expect(await record()).toBeUndefined();
  });

  it("does not give the file to the check after the person or the plugin changed", async () => {
    for (const [name, sql] of Object.entries(ENDED)) {
      const { actor, change } = await guest();
      stage.before = () => change(sql);
      expect(await send(rates(1), undefined, actor), name).toBeNull();
    }
    stage.before = async () => {
      await changePlugin(business, company, owner, "disable", PLUGIN, options());
      await changePlugin(business, company, owner, "enable", PLUGIN, options());
      await install("1.0.3");
    };
    expect(await send(rates(1))).toEqual({ status: "exam_again" });
    expect(seen).toEqual([]);
  });

  it("gives only the closed answer after the person or the plugin changed during the check", async () => {
    const { digest } = await exam(rates(1));
    const empty = { new: [], changed: [], refused: [] };
    const results: (() => Promise<unknown>)[] = [
      async () => empty,
      async () => ({ ...empty, refused: [{ code: "not_a_rate", field: "oak", line: 3 }] }),
      async () => "not an answer",
      async () => {
        throw new RunnerError("protocol");
      },
    ];
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const [name, sql] of Object.entries(ENDED))
        for (const known of [undefined, digest])
          for (const result of results) {
            const { actor, change } = await guest();
            stage.check = async () => {
              await change(sql);
              return result();
            };
            expect(await send(rates(1), known, actor), name).toBeNull();
          }
      let version = 10;
      for (const result of results) {
        stage.check = async () => {
          await install(`1.0.${version++}`);
          return result();
        };
        expect(await send(rates(1))).toEqual({ status: "exam_again" });
      }
    } finally {
      log.mockRestore();
    }
    expect(await record()).toBeUndefined();
    expect(await facts()).toEqual([]);
  });

  it("answers busy when the job ends before the check starts, and imports once when asked again", async () => {
    const { digest } = await exam(rates(1));
    seen = [];
    stage.unstarted = "not_started";
    for (const known of [undefined, digest])
      expect(await send(rates(1), known)).toEqual({ status: "busy" });
    expect(seen).toEqual([]);
    expect(await record()).toBeUndefined();
    expect(await facts()).toEqual([]);
    stage.unstarted = undefined;
    expect(await send(rates(1), digest)).toEqual({ status: "imported", version: 1 });
    expect(await facts()).toHaveLength(1);
  });

  it("answers busy when the launcher is too slow to take the job, and imports once when asked again", async () => {
    const { digest } = await exam(rates(1));
    seen = [];
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const known of [undefined, digest]) {
        vi.mocked(supervisor.startTargetSupervisor).mockRejectedValueOnce(
          new RunnerError("not_started"),
        );
        expect(await send(rates(1), known)).toEqual({ status: "busy" });
      }
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
    expect(seen).toEqual([]);
    expect(await record()).toBeUndefined();
    expect(await facts()).toEqual([]);
    expect(await send(rates(1), digest)).toEqual({ status: "imported", version: 1 });
    expect(await facts()).toHaveLength(1);
  });

  it("proves the session, the owner and the plugin in the statement that needs them", async () => {
    const revision = async () =>
      (
        await admin.query("select context_revision r from weft.plugins where plugin_id=$1", [
          PLUGIN,
        ])
      ).rows[0].r;
    const statements = async () => [
      `select weft.plugin_import_lock('${PLUGIN}', '${await revision()}')`,
      `select * from weft.plugin_imports('${PLUGIN}')`,
      `select weft.plugin_import_version('${PLUGIN}', 'rates', 1)`,
    ];
    for (const sql of await statements())
      for (const [name, end] of Object.entries(ENDED)) {
        const { actor, change } = await guest();
        await asViewer(business, company, actor, async (client) => {
          await client.query(sql);
          // Until this transaction ends, the change waits.
          await admin.query("set lock_timeout='100ms'");
          try {
            await expect(change(end), `${name}: ${sql}`).rejects.toMatchObject({ code: "55P03" });
          } finally {
            await admin.query("reset lock_timeout");
          }
        });
        await expect(
          asViewer(business, company, actor, async (client) => {
            // The transaction has proved the session, which ends before the statement.
            await change(end);
            await client.query(sql);
          }),
          `${name}: ${sql}`,
        ).rejects.toMatchObject({ code: "42501" });
      }
    await changePlugin(business, company, owner, "disable", PLUGIN, options());
    try {
      expect(await listPluginImports(business, company, owner, PLUGIN)).toBeNull();
    } finally {
      await changePlugin(business, company, owner, "enable", PLUGIN, options());
    }
    expect(await listPluginImports(business, company, owner, PLUGIN)).toEqual([]);
  });

  it("saves the numbers of the file, or refuses the file with the line of the first", async () => {
    const empty = { new: [], changed: [], refused: [] };
    stage.check = async () => empty;
    for (const [file, line] of [
      ['{"version": 1.00000000000000000001}', 1],
      ['{\n"version": 1,\n"oak": 0.1234567890123456789}', 3],
      ['{"version": 1,\n"oak": 12345678901234567890}', 2],
      ['{"version": 1, "oak": 1e999}', 1],
    ] as const)
      expect(await send(file), file).toEqual({ status: "number_inexact", line });
    expect(seen).toEqual([]);

    const kept: string[] = [];
    for (const number of generatedNumbers(400))
      if ("text" in (readImportFile(Buffer.from(`{"version":1,"n":${number}}`)) ?? {}))
        kept.push(number);
    expect(kept.length).toBeGreaterThan(100);
    // PostgreSQL compares the text of the file with the record as numbers of any length.
    for (let start = 0; start < kept.length; start += 100) {
      const some = kept.slice(start, start + 100);
      const version = 1 + start / 100;
      await imported(`{"version": ${version}.0, "n": [${some.join(", ")}]}`);
      const { rows } = await admin.query(
        `select f.text from weft.plugin_company_records d,
             unnest($1::text[]) with ordinality f(text, place)
          where d.resource='workshop.rates'
            and (d.value->'n'->>(f.place::int - 1))::numeric is distinct from f.text::numeric`,
        [some],
      );
      expect(rows).toEqual([]);
      expect(await record()).toMatchObject({ value: { version } });
    }
  });

  it("records no import that the record does not hold", async () => {
    await imported(rates(1));
    for (const [plugin, kind, version] of [
      [PLUGIN, "rates", 2],
      [PLUGIN, "none", 1],
      ["com.example.none", "rates", 1],
    ])
      await expect(
        asViewer(business, company, owner, (client) =>
          client.query("select weft.plugin_import_record($1,$2,$3)", [plugin, kind, version]),
        ),
      ).rejects.toMatchObject({ code: "42501" });
    expect(await facts()).toHaveLength(1);
  });

  it("keeps the values of the file out of answers, logs, errors and history", async () => {
    const lines: unknown[] = [];
    const spies = (["log", "info", "warn", "error"] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation((...args) => void lines.push(args)),
    );
    const answers: (ImportAnswer | null)[] = [];
    const secret = 918273.5;
    const valid = rates(1, { oak: secret });
    try {
      const examined = await exam(valid);
      answers.push(examined, await send(valid, examined.digest), await send(valid));
      answers.push(await send(rates(1, { oak: secret + 1 })));
      answers.push(await send(rates(2, { oak: `${secret}` })));
      answers.push(await send(`{"version": 2, "oak": ${secret}`));
      answers.push(await send(`{"version": 2, "oak": "${secret}\\u0000"}`));
      stage.check = async () => {
        throw new RunnerError(String(secret));
      };
      answers.push(await send(rates(2, { oak: secret })));
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(answers.map((answer) => answer?.status)).toEqual([
      "examined",
      "imported",
      "already_imported",
      "version_conflict",
      "refused",
      "file_invalid",
      "file_invalid",
      "unavailable",
    ]);
    const { rows } = await admin.query("select body::text from weft.audit_content");
    // A digest or an id may hold these five digits by chance: only whole ones are left out.
    const said = JSON.stringify([answers, lines, rows]).replace(
      /(?<![0-9a-f])(?:[0-9a-f]{64}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?![0-9a-f])/g,
      "",
    );
    expect(said).not.toContain("91827");
  });

  it("refuses a file that is too large, or that is not one JSON object with a version", async () => {
    const wide = (size: number) => rates(1).padEnd(size);
    expect(await send(wide(4097))).toEqual({ status: "file_too_large" });
    expect(await send(wide(4096))).toMatchObject({ status: "examined" });
    for (const file of [
      "",
      "[]",
      "null",
      '{"oak": 1}',
      '{"version": "1"}',
      '{"version": 0}',
      '{"version": 1.5}',
      '{"version": 2147483648}',
      '{"version": 1, "version": 2}',
      '{"version": 1, "oak": "\\ud800"}',
    ])
      expect(await send(file), file).toEqual({ status: "file_invalid" });
    const latin = { file: Buffer.from('{"version": 1, "oak": "\xe8"}', "latin1") };
    expect(await send("", undefined, owner, latin)).toEqual({ status: "file_invalid" });
  });

  it("lists the last 50 imports, newest first", async () => {
    for (let version = 1; version <= 51; version++) {
      stage.check = async () => ({ new: [], changed: [], refused: [] });
      await imported(rates(version));
    }
    const list = await listPluginImports(business, company, owner, PLUGIN);
    expect(list?.map(({ version }) => version)).toEqual(
      Array.from({ length: 50 }, (_, n) => 51 - n),
    );
  });

  it("is not there for a disabled plugin, another kind or a card alone", async () => {
    const missing = { status: "plugin_unavailable" };
    expect(await send(rates(1), undefined, owner, { kind: "none" })).toEqual(missing);
    expect(await send(rates(1), undefined, owner, { pluginId: "com.example.none" })).toEqual(
      missing,
    );
    expect(await send(rates(1), undefined, owner, { pluginId: "../x" })).toEqual(missing);
    await changePlugin(business, company, owner, "disable", PLUGIN, options());
    expect(await send(rates(1))).toEqual(missing);
    await changePlugin(business, company, owner, "enable", PLUGIN, options());
    expect(await send(rates(1))).toMatchObject({ status: "examined" });

    const files = withImport(workshopFiles(EXAMPLE));
    // Without its screens, which are refused in the same way before.
    const { screens: _, ...alone } = JSON.parse(files["manifest.json"]);
    const card = { ...alone, id: "com.example.other" };
    expect(await installPlugin(business, company, owner, JSON.stringify(card))).toMatchObject({
      answer: "imports_unsigned",
    });
    const listed = await listPlugins(business, company, owner);
    expect(listed?.find((p) => p.plugin_id === PLUGIN)?.privatePackage?.imports).toEqual([
      {
        id: "rates",
        title: { en: "Workshop rates", it: "Tariffe di laboratorio" },
        maxBytes: 4096,
        fields: card.imports[0].fields,
        refusals: card.imports[0].refusals,
      },
    ]);
  });
});

describe("a kind that keeps its versions", () => {
  const all = async (kind: string) =>
    (
      await admin.query(
        `select record_key key, value, version from weft.plugin_company_records
          where resource=$1 order by record_key`,
        [`workshop.${kind}`],
      )
    ).rows;
  const older = (kind: string, key: string, value: unknown) =>
    admin.query(
      `insert into weft.plugin_company_records(company_id,plugin,resource,record_key,label,value,company_scoped)
         select company_id,id,$1,$2,'Old',$3,true from weft.plugins where plugin_id=$4`,
      [`workshop.${kind}`, key, JSON.stringify(value), PLUGIN],
    );
  const examine = async (kind: string, file: string) => {
    const answer = await send(file, undefined, owner, { kind });
    if (answer?.status !== "examined") throw new Error(JSON.stringify(answer));
    return answer.digest;
  };
  const keep = async (kind: string, file: string) =>
    send(file, await examine(kind, file), owner, { kind });
  const status = async (kind: string, file: string) =>
    (await send(file, undefined, owner, { kind }))?.status;
  const value = (version: number, patch: object = {}) => JSON.parse(rates(version, patch));

  it("finds nothing for a plugin that is off", async () => {
    const find = () =>
      asViewer(business, company, owner, async (client) => {
        const sql = "select weft.plugin_import_version($1,'up',1) as answer";
        return (await client.query(sql, [PLUGIN])).rows[0].answer;
      });
    expect(await find()).toEqual({ key: "rates_001", record: null });
    await changePlugin(business, company, owner, "disable", PLUGIN, options());
    try {
      expect(await find()).toBeNull();
    } finally {
      await changePlugin(business, company, owner, "enable", PLUGIN, options());
    }
  });

  beforeAll(async () => {
    await install("2.0.0", withKeepers);
  });
  beforeEach(async () => {
    await admin.query(
      "delete from weft.plugin_company_records where resource in ('workshop.down','workshop.up')",
    );
  });

  it("adds a fixed record for each version and leaves the others as they are", async () => {
    for (const [kind, keys] of [
      ["down", ["rates_990", "rates_998", "rates_999"]],
      ["up", ["rates_001", "rates_002", "rates_010"]],
    ] as const) {
      expect(await keep(kind, rates(1))).toEqual({ status: "imported", version: 1 });
      expect(await keep(kind, rates(2, { oak: 43 }))).toEqual({ status: "imported", version: 2 });
      // The numbers between 2 and 10 stay empty.
      expect(await keep(kind, rates(10))).toEqual({ status: "imported", version: 10 });
      const records = await all(kind);
      expect(records.map(({ key }) => key)).toEqual(keys);
      const values = [value(1), value(2, { oak: 43 }), value(10)];
      expect(records.map((row) => row.value)).toEqual(kind === "up" ? values : values.reverse());
      expect(records.map(({ version }) => version)).toEqual([1, 1, 1]);
      expect(seen.at(-1)?.context.current).toEqual(value(2, { oak: 43 }));

      seen = [];
      expect(await status(kind, rates(10))).toBe("already_imported");
      expect(await status(kind, rates(10, { oak: 1 }))).toBe("version_conflict");
      expect(await status(kind, rates(5))).toBe("version_older");
      expect(await status(kind, rates(2, { oak: 43 }))).toBe("version_older");
      expect(await status(kind, rates(2, { oak: 44 }))).toBe("version_older");
      expect(seen).toEqual([]);
      expect(await all(kind)).toEqual(records);
    }
    expect((await facts()).map(({ body }) => body)).toEqual(
      ["down", "up"].flatMap((kind) => [1, 2, 10].map((version) => ({ kind, version }))),
    );
    // The kind that replaces has its own record, and the same versions there.
    await imported(rates(1));
    await imported(rates(2));
    expect(await record()).toMatchObject({ value: { version: 2 }, version: 2 });
  });

  it("respects the records of an older form of the plugin", async () => {
    for (const [kind, key] of [
      ["down", "rates_988"],
      ["up", "rates_012"],
    ] as const) {
      // Another key: the value says the version.
      await older(kind, "zz-seven", { version: 7, form: 1 });
      await older(kind, "a-note", "text");
      expect(await status(kind, rates(6))).toBe("version_older");
      expect(await status(kind, rates(7))).toBe("version_conflict");
      expect(await keep(kind, rates(8))).toEqual({ status: "imported", version: 8 });
      expect(seen.at(-1)?.context.current).toEqual({ version: 7, form: 1 });

      // The key of version 12, with a value that does not say it.
      await older(kind, key, { form: 0 });
      expect(await status(kind, rates(11))).toBe("version_older");
      expect(await status(kind, rates(12))).toBe("version_conflict");
      const before = await all(kind);
      expect(await keep(kind, rates(13))).toEqual({ status: "imported", version: 13 });
      expect(seen.at(-1)?.context.current).toEqual({ form: 0 });
      expect(await all(kind)).toEqual(expect.arrayContaining(before));
    }
  });

  it("refuses a number that its keys cannot hold, before the check", async () => {
    expect(await keep("up", rates(999))).toEqual({ status: "imported", version: 999 });
    expect(await keep("down", rates(1000))).toEqual({ status: "imported", version: 1000 });
    expect((await all("down")).map(({ key }) => key)).toEqual(["rates_000"]);
    seen = [];
    expect(await status("up", rates(1000))).toBe("version_too_high");
    expect(await status("down", rates(1001))).toBe("version_too_high");
    expect(seen).toEqual([]);
  });

  it("imports once, and asks a new exam when another version arrived", async () => {
    const first = await examine("down", rates(1));
    const both = await Promise.all(
      [1, 2].map(() => send(rates(1), first, owner, { kind: "down" })),
    );
    expect(both.map((answer) => answer?.status).sort()).toEqual(["already_imported", "imported"]);

    const third = await examine("down", rates(3));
    await keep("down", rates(2));
    expect((await send(rates(3), third, owner, { kind: "down" }))?.status).toBe("exam_again");

    const fourth = await examine("down", rates(4));
    // The plugin writes a higher version between the check and the write.
    stage.after = async () => {
      stage.after = async () => {};
      await older("down", "rates_991", value(9));
    };
    expect((await send(rates(4), fourth, owner, { kind: "down" }))?.status).toBe("exam_again");
    expect((await all("down")).map(({ key }) => key)).toEqual([
      "rates_991",
      "rates_998",
      "rates_999",
    ]);
    expect(await facts()).toHaveLength(2);
  });

  it("records only a version that is under its own key", async () => {
    await older("down", "other", value(5));
    await older("down", "rates_996", value(4));
    const fact = (version: number) =>
      asViewer(business, company, owner, (client) =>
        client.query("select weft.plugin_import_record($1,'down',$2)", [PLUGIN, version]),
      );
    await expect(fact(5)).rejects.toMatchObject({ code: "42501" });
    await fact(4);
    expect(await facts()).toHaveLength(1);
  });

  it("follows a new rule of the key, but a type stays fixed or free", async () => {
    await keep("up", rates(2));
    await expect(
      install("2.1.0", (card) => {
        withKeepers(card);
        Object.assign(card.data.companySchemas["workshop.up"] ?? {}, { immutable: false });
        card.imports = card.imports.filter(({ id }) => id !== "up");
      }),
    ).rejects.toThrow("migration_invalid");
    try {
      await install("2.1.0", (card) => {
        withKeepers(card);
        Object.assign(card.imports.at(-1) ?? {}, { versions: { digits: 5 } });
      });
      expect(await status("up", rates(1))).toBe("version_older");
      expect(await keep("up", rates(3))).toEqual({ status: "imported", version: 3 });
      expect((await all("up")).map(({ key }) => key)).toEqual(["rates_00003", "rates_002"]);
    } finally {
      await install("2.2.0", withKeepers);
    }
  });

  it("is told to the page", async () => {
    const listed = await listPlugins(business, company, owner);
    const imports = listed?.find((p) => p.plugin_id === PLUGIN)?.privatePackage?.imports;
    expect(imports?.map(({ versions }) => versions)).toEqual([
      undefined,
      { digits: 3, downFrom: 1000 },
      { digits: 3 },
    ]);
  });
});
