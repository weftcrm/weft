// SPDX-License-Identifier: AGPL-3.0-only
import { spawn } from "node:child_process";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { RpcRequest, RpcResponse } from "@weft/plugin-sdk";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  answerConsent,
  BUSINESS_ROLE,
  changePlugin,
  createContact,
  createOwner,
  createPerson,
  createPrivatePluginPackage,
  createSite,
  encodePrivateTrustConfig,
  type InteractiveRequest,
  inspectPrivatePluginPackage,
  installPrivatePlugin,
  issueConsent,
  issueInstallCode,
  issuePluginContext,
  JOBS_ROLE,
  type PluginContextTarget,
  parsePrivateTrustConfig,
  RUNTIME_ROLE,
  readRoles,
  releasePluginContext,
  runInteractiveOperation,
  setPersonRoles,
  setPersonSites,
  withCompany,
} from "../../src/index.ts";
import { commitPluginRecords, type PluginRecordWrite } from "../../src/plugin-context.ts";
import { RunnerError } from "../../src/plugin-runner/errors.ts";
import * as gate from "../../src/plugin-runner/gate.ts";
import { MAX_INTERACTIVE_WRITES } from "../../src/plugin-runner/index.ts";
import * as supervisor from "../../src/plugin-runner/supervisor.ts";
import {
  createTestDatabase,
  openFullSession,
  sampleConsentCard,
  type TestDatabase,
  type WebActor,
} from "../../src/testing.ts";

const PLUGIN = "com.example.panels";
const company = randomUUID();
let db: TestDatabase;
let business: pg.Pool;
let jobs: pg.Pool;
let admin: pg.Client;
let owner: WebActor;
let seller: WebActor;
let site: string;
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

type Rpc = (method: RpcRequest["method"], params: Record<string, unknown>) => Promise<RpcResponse>;
/** The parts of a run that a test can hold: the queue, the plugin, and the time after it. */
const stage: {
  waiting: (signal: AbortSignal) => Promise<void>;
  plugin: (
    input: { values: Record<string, unknown> },
    rpc: Rpc,
    signal: AbortSignal,
  ) => Promise<unknown>;
  after: () => Promise<void>;
} = { waiting: async () => {}, plugin: async () => ({}), after: async () => {} };
let opened = 0;
let ran = 0;
let seen: unknown[] = [];

/** The host side of a real supervisor, with a function in the place of the container. */
function fakeSupervisor(): Awaited<ReturnType<typeof supervisor.startTargetSupervisor>> {
  return {
    async run(work: supervisor.SupervisedWork) {
      const signal = AbortSignal.any([
        AbortSignal.timeout(8_000),
        ...(work.signal ? [work.signal] : []),
      ]);
      if (!(await work.current(signal))) return "context_denied";
      try {
        let input: unknown;
        await work.start((value) => {
          input = value;
        }, signal);
        ran++;
        seen.push(input);
        let calls = 0;
        const result = await stage.plugin(
          input as { values: Record<string, unknown> },
          (method, params) =>
            work.call(
              { id: String(++calls), method, token: work.token, params } as RpcRequest,
              signal,
            ),
          signal,
        );
        work.result?.(result);
      } catch (error) {
        if (signal.aborted) return "stopped";
        if (error instanceof RunnerError) return error.code;
        throw error;
      }
      return "complete";
    },
    async close() {
      await stage.after();
    },
  };
}

const text = { type: "string", maxLength: 65_536 };
const closed = (properties: object, required: string[] = []) => ({
  type: "object",
  additionalProperties: false,
  properties,
  required,
});
function manifest(version: string) {
  const card = sampleConsentCard();
  const contactTypes = ["panels.estimate", "panels.answer", "panels.health", "panels.healthanswer"];
  const grant = (resource: string, op: string, fields: string[]) => ({ resource, op, fields });
  const action = (id: string, writes: boolean, interactive: object) => ({
    id,
    version: 1,
    risk: writes ? "internal_write" : "read",
    effects: writes ? ["records.read", "records.write"] : ["records.read"],
    interactive: {
      inputSchema: closed({ width: { type: "number", minimum: 1, maximum: 500 }, note: text }, [
        "width",
      ]),
      outputSchema: closed({ total: { type: "number", minimum: 0, maximum: 5000 }, text }),
      ...interactive,
    },
  });
  return {
    ...card,
    id: PLUGIN,
    version,
    publisher: "bottega",
    actions: [
      action("panels.price", false, {}),
      action("panels.save", true, { receipt: "panels.answer" }),
      action("panels.fit", true, { receipt: "panels.healthanswer", purpose: "suggestions" }),
      // Another action may undo records. An interactive operation still may not.
      {
        id: "panels.revert",
        version: 1,
        risk: "internal_write",
        effects: ["records.write"],
        calls: ["core.plugin.record.reverted@1"],
      },
    ],
    data: {
      ...card.data,
      adds: {
        recordTypes: contactTypes,
        companyRecordTypes: [...card.data.adds.companyRecordTypes, "panels.stock", "panels.shared"],
      },
      companySchemas: { ...card.data.companySchemas, "panels.stock": { scope: "company" } },
      purposeErasure: {
        version: 1,
        records: [
          ...["courses.proof", "courses.state", "panels.health", "panels.healthanswer"].map(
            (resource) => ({ resource, purpose: "suggestions", erase: "record" }),
          ),
          ...["panels.estimate", "panels.answer", "panels.stock", "panels.shared"].map(
            (resource) => ({
              resource,
              purpose: "suggestions",
              erase: "none",
            }),
          ),
        ],
      },
      grants: [
        ...contactTypes.flatMap((type) => [
          grant(type, "read", ["record_key", "label", "value", "version"]),
          grant(type, "create", ["record_key", "label", "value"]),
          grant(type, "update", ["label", "value"]),
        ]),
        grant("panels.stock", "read", ["record_key", "label", "value"]),
        ...["courses.proof", "courses.state", "panels.shared"].flatMap((type) => [
          grant(type, "read", ["record_key", "label", "value", "version"]),
          grant(type, "create", ["record_key", "label", "value"]),
          grant(type, "link", ["subject"]),
        ]),
        grant("courses.state", "update", ["label", "value"]),
      ],
    },
  };
}

async function install(version: string) {
  const raw = JSON.stringify(
    createPrivatePluginPackage({
      companyId: company,
      files: {
        "manifest.json": JSON.stringify(manifest(version)),
        "plugin.mjs": `export {}; // ${version}\n`,
      },
      publisherPrivateKey: publisher.privateKey,
      reviewerPrivateKey: reviewer.privateKey,
    }),
  );
  const preview = inspectPrivatePluginPackage(raw, company, trust, "en");
  if (!preview.ok) throw new Error(JSON.stringify(preview));
  const answer = await installPrivatePlugin(
    business,
    company,
    owner,
    raw,
    preview.preview.consentDigest,
    options(),
  );
  expect(answer.answer).toMatch(/^(installed|upgraded)$/);
  const live = await admin.query(
    "select manifest->>'version' as v from weft.plugins where plugin_id=$1",
    [PLUGIN],
  );
  expect(live.rows[0].v).toBe(version);
}

const actor = async (id: string): Promise<WebActor> => ({
  kind: "user",
  id,
  credential: { kind: "web", session: await openFullSession(db, id) },
});

beforeAll(async () => {
  db = await createTestDatabase();
  business = db.pool(BUSINESS_ROLE);
  jobs = db.pool(JOBS_ROLE);
  admin = await db.connect("admin");
  const runtime = db.pool(RUNTIME_ROLE);
  const hash = async () => "hash-of-the-fixture-password";
  await withCompany(runtime, company, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega')", [company]),
  );
  const code = await issueInstallCode(runtime, company);
  owner = await actor(
    await createOwner(runtime, company, { code, name: "Marco", email: "marco@example.test" }, hash),
  );
  const person = await createPerson(
    business,
    company,
    owner,
    { name: "Giulia", email: "giulia@example.test" },
    hash,
  );
  const role = (await readRoles(business, company, owner)).find((r) => r.readyKey === "sales");
  if (!role) throw new Error("Missing ready Sales role");
  await setPersonRoles(business, company, owner, person, [role.id]);
  site = await createSite(business, company, owner, "Bottega");
  await setPersonSites(business, company, owner, person, [site]);
  await setPersonSites(business, company, owner, owner.id, [site]);
  seller = await actor(person);
  store = await mkdtemp(join(tmpdir(), "weft-interactive-"));
  vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  vi.spyOn(supervisor, "startTargetSupervisor").mockImplementation(async (config) => {
    opened++;
    expect(config.queue).toMatchObject({ kind: "person" });
    await stage.waiting(config.signal as AbortSignal);
    config.signal?.throwIfAborted();
    return fakeSupervisor();
  });
  await install("1.0.0");
});
afterAll(async () => {
  vi.restoreAllMocks();
  await db?.drop();
  if (store) await rm(store, { recursive: true, force: true });
});
beforeEach(() => {
  stage.waiting = async () => {};
  stage.plugin = async ({ values }) => ({ total: Number(values.width) * 2 });
  stage.after = async () => {};
  opened = 0;
  ran = 0;
  seen = [];
});

const contact = (name = "Anna Bianchi", siteId = site, by = seller) =>
  createContact(business, company, by, { kind: "person", name, siteId, source: "walk_in" });
function call(contactId: string, request: Partial<InteractiveRequest> = {}, as: WebActor = seller) {
  return runInteractiveOperation(
    business,
    jobs,
    company,
    as,
    {
      pluginId: PLUGIN,
      contactId,
      operation: "panels.save@1",
      input: { width: 21 },
      key: randomUUID(),
      signal: new AbortController().signal,
      ...request,
    },
    options(),
  );
}
const price = { operation: "panels.price@1", key: undefined } as const;
const rows = async (contactId: string) =>
  (
    await admin.query<{ resource: string; record_key: string; version: number; value: unknown }>(
      `select resource, record_key, version, value from weft.plugin_data
       where contact_id=$1 and resource like 'panels.%' order by resource, record_key`,
      [contactId],
    )
  ).rows;
const saving = async ({ values }: { values: Record<string, unknown> }, rpc: Rpc) => {
  const reply = await rpc("records.write", {
    resource: "panels.estimate",
    op: "create",
    fields: { record_key: "latest", label: "Estimate", value: values },
  });
  return reply.ok ? { total: Number(values.width) * 2 } : { text: reply.error.code };
};
/** Only the person in charge of the contact may ask, as for every protected answer. */
async function consent(subject: string, choice: "yes" | "no", review = choice === "no") {
  const installation = (
    await admin.query("select id from weft.plugins where plugin_id=$1", [PLUGIN])
  ).rows[0].id;
  const issued = await issueConsent(business, company, seller, {
    subject,
    plugin: installation,
    purpose: "suggestions",
    channel: "link",
    role: "self",
    review,
  });
  if (!issued || !("token" in issued)) throw new Error("No consent link");
  const answered = await answerConsent(business, company, issued.token, { choice });
  if (!answered) throw new Error("No consent answer");
}

it("answers a read and a write, and saves the answer with the records of the call", async () => {
  const id = await contact();
  expect(await call(id, price)).toEqual({ status: "ok", output: { total: 42 }, repeated: false });
  expect(await rows(id)).toEqual([]);
  expect(seen).toEqual([{ operation: "panels.price@1", recordId: id, values: { width: 21 } }]);

  stage.plugin = saving;
  const key = randomUUID();
  expect(await call(id, { key })).toEqual({
    status: "ok",
    output: { total: 42 },
    repeated: false,
  });
  expect(await rows(id)).toMatchObject([
    { resource: "panels.answer", record_key: `${key}-0`, version: 1 },
    { resource: "panels.estimate", record_key: "latest", version: 1, value: { width: 21 } },
  ]);
});

it("returns the saved answer after a lost one and never writes twice", async () => {
  const id = await contact();
  stage.plugin = saving;
  const key = randomUUID();
  const first = await call(id, { key });
  const saved = await rows(id);
  // The same call, with another order of keys and another case of the key.
  expect(await call(id, { key: key.toUpperCase() })).toEqual({ ...first, repeated: true });
  expect(await rows(id)).toEqual(saved);
  expect({ opened, ran }).toEqual({ opened: 1, ran: 1 });

  for (const other of [
    { input: { width: 22 } },
    { input: { width: 21, note: "" } },
    { operation: "panels.price@1" },
  ])
    expect(await call(id, { key, ...other }), JSON.stringify(other)).toEqual({
      status: "operation" in other ? "invalid" : "key_reused",
    });
  // Another person cannot learn the answer by its key.
  expect(await call(id, { key }, owner)).toEqual({ status: "key_reused" });
  expect(await rows(id)).toEqual(saved);
  expect(ran).toBe(1);
});

it("saves one of two equal calls that run together", async () => {
  const id = await contact();
  const key = randomUUID();
  let arrived = 0;
  let open = () => {};
  const both = new Promise<void>((resolve) => {
    open = resolve;
  });
  stage.plugin = async (input, rpc) => {
    const result = await saving(input, rpc);
    if (++arrived === 2) open();
    await both;
    return result;
  };
  // The second one waits for the first in the database. On a slow machine that can be `busy`.
  const patient = async () => {
    let answer = await call(id, { key });
    while (answer.status === "busy") answer = await call(id, { key });
    return answer;
  };
  const answers = await Promise.all([patient(), patient()]);
  expect(answers.map((a) => a.status)).toEqual(["ok", "ok"]);
  expect(answers.map((a) => "repeated" in a && a.repeated).sort()).toEqual([false, true]);
  expect(await rows(id)).toHaveLength(2);
});

it("keeps an answer of the largest size and gives it back whole", async () => {
  const id = await contact();
  const key = randomUUID();
  const long = "è".repeat(32_000);
  stage.plugin = async () => ({ text: long });
  expect(await call(id, { key })).toEqual({
    status: "ok",
    output: { text: long },
    repeated: false,
  });
  expect(await rows(id)).toHaveLength(5);
  expect(await call(id, { key })).toEqual({ status: "ok", output: { text: long }, repeated: true });

  const over = randomUUID();
  stage.plugin = async () => ({ text: "a".repeat(65_400) });
  expect(await call(id, { key: over })).toEqual({ status: "invalid_output" });
  expect(await rows(id)).toHaveLength(5);
});

it("refuses a request outside the declaration before it takes a turn", async () => {
  const id = await contact();
  for (const [name, request] of Object.entries({
    operation: { operation: "panels.other@1" },
    version: { operation: "panels.save@2" },
    type: { operation: 7 },
    contact: { contactId: "nobody" },
    company: { contactId: company },
    plugin: { pluginId: "../panels" },
    "missing key": { key: undefined },
    "bad key": { key: "1" },
    "key of a read": { ...price, key: randomUUID() },
    "extra input": { input: { width: 21, name: "x" } },
    "missing input": { input: {} },
    "wide input": { input: { width: 501 } },
    "large input": { input: { width: 21, note: "a".repeat(65_530) } },
    "input text the database refuses": { input: { width: 21, note: "\u0000" } },
  }))
    expect(await call(id, request), name).toEqual({ status: "invalid" });
  expect(await call(id, { pluginId: "com.example.absent" })).toEqual({ status: "plugin_disabled" });
  expect(opened).toBe(0);
});

it("refuses an answer outside the declaration and writes nothing", async () => {
  const id = await contact();
  for (const output of [{ total: 5001 }, { extra: 1 }, "text", null, [1]]) {
    stage.plugin = async (input, rpc) => {
      await saving(input, rpc);
      return output;
    };
    expect(await call(id), JSON.stringify(output)).toEqual({ status: "invalid_output" });
  }
  stage.plugin = async () => {
    throw new RunnerError("plugin_exited");
  };
  expect(await call(id)).toEqual({ status: "failed" });
  expect(await rows(id)).toEqual([]);
});

it("keeps to this plugin's records of this contact", async () => {
  const id = await contact();
  const other = await contact("Bruno Verdi");
  await call(other, { key: randomUUID() });
  const answers: Record<string, unknown> = {};
  const create = (resource: string, more: object = {}) =>
    ({
      resource,
      op: "create",
      fields: { record_key: "x", label: "X", value: 1 },
      ...more,
    }) as Record<string, unknown>;
  stage.plugin = async (_input, rpc) => {
    const tries: [string, RpcRequest["method"], Record<string, unknown>][] = [
      ["receipt list", "records.list", { resource: "panels.answer", fields: ["value"] }],
      ["receipt write", "records.write", create("panels.answer")],
      ["catalogue", "records.list", { resource: "panels.stock", fields: ["value"] }],
      ["health read", "records.list", { resource: "panels.health", fields: ["value"] }],
      ["health write", "records.write", create("panels.health")],
      ["consent proof", "records.write", create("courses.proof")],
      [
        "core contact",
        "records.read",
        { resource: "core.contact", recordId: id, fields: ["name"] },
      ],
      ["revert", "actions.call", { ref: "core.plugin.record.reverted@1", input: {} }],
      [
        "link",
        "records.write",
        {
          resource: "panels.shared",
          op: "link",
          recordId: "x",
          expectedVersion: 1,
          fields: { subject: other },
        },
      ],
      [
        "other person",
        "records.write",
        create("panels.shared", { policy: { subjects: [id, other] } }),
      ],
      ["one person", "records.write", create("panels.shared", { policy: { subjects: [id] } })],
      ["own key", "records.write", create("panels.estimate", { idempotencyKey: randomUUID() })],
      ["number", "numbers.read", { series: "panels", idempotencyKey: randomUUID() }],
      ["connector", "connectors.status", { effect: randomUUID() }],
    ];
    for (const [name, method, params] of tries) {
      const reply = await rpc(method, params);
      answers[name] = reply.ok || reply.error.code;
    }
    return {};
  };
  expect((await call(id)).status).toBe("ok");
  expect(answers).toEqual({
    "receipt list": "denied",
    "receipt write": "denied",
    catalogue: "denied",
    "health read": "denied",
    "health write": "denied",
    "consent proof": "denied",
    "core contact": "invalid",
    revert: "denied",
    link: "denied",
    "other person": "denied",
    "one person": true,
    "own key": "invalid",
    number: "denied",
    connector: "denied",
  });

  // A read never writes, and one call has a bounded number of writes.
  let last: RpcResponse | undefined;
  stage.plugin = async (_input, rpc) => {
    last = await rpc("records.write", create("panels.estimate"));
    return {};
  };
  await call(id, price);
  expect(last).toMatchObject({ ok: false, error: { code: "denied" } });
  stage.plugin = async (_input, rpc) => {
    for (let n = 0; n <= MAX_INTERACTIVE_WRITES; n++)
      last = await rpc("records.write", {
        ...create("panels.estimate"),
        fields: { record_key: `n${n}`, label: "N", value: n },
      });
    return { text: "a".repeat(64_000) };
  };
  expect((await call(id)).status).toBe("ok");
  expect(last).toMatchObject({ ok: false, error: { code: "budget_exceeded" } });
  expect((await rows(id)).filter((r) => r.resource === "panels.estimate")).toHaveLength(
    MAX_INTERACTIVE_WRITES,
  );
});

it("saves all the writes of a call or none", async () => {
  const id = await contact();
  const write = (record_key: string) => ({
    resource: "panels.estimate",
    op: "create",
    fields: { record_key, label: "Estimate", value: 1 },
  });
  stage.plugin = async (_input, rpc) => {
    await rpc("records.write", write("latest"));
    return {};
  };
  expect((await call(id)).status).toBe("ok");
  const before = await rows(id);
  stage.plugin = async (_input, rpc) => {
    await rpc("records.write", write("first"));
    await rpc("records.write", write("latest"));
    return {};
  };
  expect(await call(id)).toEqual({ status: "conflict" });
  stage.plugin = async (_input, rpc) => {
    await rpc("records.write", {
      resource: "panels.estimate",
      op: "update",
      recordId: "latest",
      expectedVersion: 7,
      fields: { value: 2 },
    });
    return {};
  };
  expect(await call(id)).toEqual({ status: "conflict" });
  expect(await rows(id)).toEqual(before);
});

it("follows the person's permissions and places", async () => {
  const far = await createSite(business, company, owner, `Far ${randomUUID()}`);
  await setPersonSites(business, company, owner, owner.id, [site, far]);
  const id = await contact("Carla Neri", far, owner);
  stage.plugin = saving;
  expect(await call(id)).toEqual({ status: "permission_lost" });
  expect(await call(id, price)).toEqual({ status: "permission_lost" });
  expect(opened).toBe(0);
  expect((await call(id, {}, owner)).status).toBe("ok");
});

// Point by point: what ends while the call waits, while it runs and before it is saved.
const moments = ["waiting", "running", "finished"] as const;
const until = (moment: (typeof moments)[number], end: () => Promise<unknown>) => {
  stage.waiting = async () => {};
  stage.plugin = saving;
  if (moment === "waiting")
    stage.waiting = async () => {
      await end();
    };
  else if (moment === "running")
    stage.plugin = async (input, rpc) => {
      await end();
      return saving(input, rpc);
    };
  else
    stage.after = async () => {
      stage.after = async () => {};
      await end();
    };
};
it.each(moments)("drops a call whose session ends while it is %s", async (moment) => {
  const id = await contact();
  const visitor = await actor(seller.id);
  until(moment, () =>
    admin.query("delete from weft_auth.sessions where token=$1", [visitor.credential.session]),
  );
  expect(await call(id, {}, visitor)).toEqual({ status: "permission_lost" });
  expect(await rows(id)).toEqual([]);
  expect(ran).toBe(moment === "waiting" ? 0 : 1);
});

it.each(moments)("drops a call whose person loses the place while it is %s", async (moment) => {
  const id = await contact();
  until(moment, () => setPersonSites(business, company, owner, seller.id, []));
  try {
    expect(await call(id)).toEqual({ status: "permission_lost" });
    expect(await rows(id)).toEqual([]);
    expect(ran).toBe(moment === "waiting" ? 0 : 1);
  } finally {
    await setPersonSites(business, company, owner, seller.id, [site]);
  }
});

it.each(moments)("drops a call whose plugin is disabled while it is %s", async (moment) => {
  const id = await contact();
  until(moment, () => changePlugin(business, company, owner, "disable", PLUGIN, options()));
  try {
    expect(await call(id)).toEqual({ status: "plugin_disabled" });
    expect(await rows(id)).toEqual([]);
    expect(ran).toBe(moment === "waiting" ? 0 : 1);
    expect(await call(id)).toEqual({ status: "plugin_disabled" });
  } finally {
    await changePlugin(business, company, owner, "enable", PLUGIN, options());
  }
});

it.each(moments)("drops a call whose consent is withdrawn while it is %s", async (moment) => {
  const id = await contact();
  const health = { operation: "panels.fit@1" };
  expect(await call(id, health)).toEqual({ status: "consent_missing" });
  expect(opened).toBe(0);
  await consent(id, "yes");
  const writes = async (input: { values: Record<string, unknown> }, rpc: Rpc) => {
    const reply = await rpc("records.write", {
      resource: "panels.health",
      op: "create",
      fields: { record_key: "latest", label: "Fit", value: input.values },
    });
    return { text: reply.ok ? "saved" : reply.error.code };
  };
  until(moment, () => consent(id, "no"));
  if (moment === "running") {
    const wrapped = async () => {
      await consent(id, "no");
    };
    stage.plugin = async (input, rpc) => {
      await wrapped();
      return writes(input, rpc);
    };
  } else stage.plugin = writes;
  expect(await call(id, health)).toEqual({ status: "consent_missing" });
  expect((await rows(id)).filter((r) => r.resource.startsWith("panels.health"))).toEqual([]);
  expect(ran).toBe(moment === "waiting" ? 0 : 1);
});

it("gives a saved answer back only while its consent is live", async () => {
  const id = await contact();
  await consent(id, "yes");
  const key = randomUUID();
  stage.plugin = async (_input, rpc) => {
    const reply = await rpc("records.list", { resource: "panels.health", fields: ["value"] });
    const state = await rpc("consent.status", { subject: id, purpose: "suggestions" });
    // The evidence of the consent is not this operation's to write, even for its own purpose.
    const proof = await rpc("records.write", {
      resource: "courses.proof",
      op: "create",
      fields: { record_key: "x", label: "X", value: 1 },
      policy: { subjects: [id] },
    });
    return { text: `${reply.ok} ${state.ok} ${proof.ok || proof.error.code}` };
  };
  const health = { operation: "panels.fit@1", key };
  expect(await call(id, health)).toEqual({
    status: "ok",
    output: { text: "true false denied" },
    repeated: false,
  });
  expect(await call(id, health)).toMatchObject({ status: "ok", repeated: true });
  await consent(id, "no");
  expect(await call(id, health)).toEqual({ status: "consent_missing" });
});

it.each(moments)("drops a call whose person leaves while it is %s", async (moment) => {
  const id = await contact();
  const page = new AbortController();
  let waited: AbortSignal | undefined;
  until(moment, async () => page.abort());
  const { waiting } = stage;
  stage.waiting = async (signal) => {
    waited = signal;
    await waiting(signal);
  };
  expect(await call(id, { signal: page.signal })).toEqual({ status: "cancelled" });
  expect(await rows(id)).toEqual([]);
  expect(ran).toBe(moment === "waiting" ? 0 : 1);
  // The launcher sees it too, and gives the place in the queue to the next one.
  expect(waited?.aborted).toBe(true);
  // Nothing is left behind: the same person can call at once.
  until("waiting", async () => {});
  expect((await call(id)).status).toBe("ok");
});

it("stops the running job at once when its person leaves", async () => {
  const id = await contact();
  const page = new AbortController();
  let stopped: boolean | undefined;
  stage.plugin = async (_input, _rpc, signal) => {
    page.abort();
    stopped = signal.aborted;
    return {};
  };
  expect(await call(id, { signal: page.signal })).toEqual({ status: "cancelled" });
  expect(stopped).toBe(true);
});

it("says that a full queue and a contended person can be tried again", async () => {
  const id = await contact();
  stage.waiting = async () => {
    throw new RunnerError("runner_busy");
  };
  const key = randomUUID();
  expect(await call(id, { key })).toEqual({ status: "busy" });
  stage.waiting = async () => {
    throw new RunnerError("barrier_unavailable");
  };
  expect(await call(id, { key })).toEqual({ status: "unavailable" });
  expect(await rows(id)).toEqual([]);
  stage.waiting = async () => {};
  expect(await call(id, { key })).toMatchObject({ status: "ok", repeated: false });
});

it("leaves no context behind", async () => {
  const id = await contact();
  await call(id);
  await call(id, { input: {} });
  expect(
    (await admin.query("select count(*)::int as n from weft.plugin_contexts where target=$1", [id]))
      .rows[0].n,
  ).toBe(0);
});

it("checks the card and the consent in the transaction that saves", async () => {
  const id = await contact();
  await consent(id, "yes");
  const target: PluginContextTarget = {
    companyId: company,
    actor: seller,
    pluginId: PLUGIN,
    publisher: "bottega",
    operation: "core.plugin.records@1",
    targetId: id,
  };
  const card = (
    await admin.query(
      `select k.version, p.manifest, k.code_digest as digest from weft.plugins p
       join weft.private_plugin_packages k on k.company_id=p.company_id and k.plugin=p.id where p.plugin_id=$1`,
      [PLUGIN],
    )
  ).rows[0];
  const check = { ...card, publisher: "bottega", purpose: "suggestions" };
  const write = (recordKey: string): PluginRecordWrite => ({
    op: "create",
    resource: "panels.health",
    recordKey,
    fields: { label: "Fit", value: 1 },
  });
  const commit = async (changed: object, writes = [write("a")]) => {
    const token = await issuePluginContext(business, target);
    if (!token) throw new Error("No context");
    try {
      return await commitPluginRecords(business, target, token, [], writes, {
        ...check,
        ...changed,
      });
    } finally {
      await releasePluginContext(business, target, token);
    }
  };
  expect(await commit({ manifest: { ...card.manifest, version: "0.0.1" } })).toBe("denied");
  expect(await commit({}, [{ ...write("a"), recordKey: "A B" }])).toBe("invalid");
  expect(await rows(id)).toEqual([]);
  expect(await commit({})).toBe("saved");
  await consent(id, "no");
  // A withdrawal erases the records of the purpose. A call that comes after adds none.
  const left = await rows(id);
  expect(await commit({}, [write("b")])).toBe("consent_missing");
  expect(await commit({}, [])).toBe("consent_missing");
  expect(await rows(id)).toEqual(left);
});

it("never puts the input, the output or a name in a log or an error", async () => {
  const id = await contact("Dario Segreto");
  const lines: unknown[] = [];
  const logs = (["log", "info", "warn", "error"] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation((...line) => void lines.push(...line)),
  );
  try {
    stage.plugin = async () => ({ text: "secret-output", extra: 1 });
    const input = { width: 21, note: "secret-input" };
    await call(id, { input });
    stage.plugin = async () => {
      throw new Error("secret-output");
    };
    const failed = await call(id, { input }).catch((error: unknown) => error);
    lines.push(failed instanceof Error ? failed.message.replace("secret-output", "") : failed);
  } finally {
    for (const log of logs) log.mockRestore();
  }
  expect(JSON.stringify(lines)).not.toMatch(/secret-|Segreto/);
});

it("stops a call when a new version of the plugin arrives", async () => {
  const id = await contact();
  until("waiting", () => install("1.0.1"));
  expect(await call(id)).toEqual({ status: "plugin_updated" });
  expect(ran).toBe(0);
  until("finished", () => install("1.0.2"));
  expect(await call(id)).toEqual({ status: "plugin_updated" });
  expect(await rows(id)).toEqual([]);
});

it("runs the operation of the sample plugin", async () => {
  const { workshopFiles } = await import("../../../../examples/workshop/package.ts");
  const directory = join(import.meta.dirname, "../../../../examples/workshop");
  const raw = JSON.stringify(
    createPrivatePluginPackage({
      companyId: company,
      files: workshopFiles(directory),
      publisherPrivateKey: publisher.privateKey,
      reviewerPrivateKey: reviewer.privateKey,
    }),
  );
  const preview = inspectPrivatePluginPackage(raw, company, trust, "en");
  if (!preview.ok) throw new Error(JSON.stringify(preview));
  expect(
    await installPrivatePlugin(
      business,
      company,
      owner,
      raw,
      preview.preview.consentDigest,
      options(),
    ),
  ).toEqual({ answer: "installed" });
  // The checked-in file in a process of its own, over the same lines as in the container.
  stage.plugin = async (input, rpc) => {
    const child = spawn(process.execPath, [join(directory, "plugin.mjs")], {
      env: {},
      stdio: ["pipe", "pipe", "inherit"],
    });
    try {
      const token = "sample";
      child.stdin.write(`${JSON.stringify({ type: "start", token, input, result: true })}\n`);
      for await (const line of createInterface({ input: child.stdout })) {
        const message = JSON.parse(line);
        if (message.type === "done") return message.result;
        const reply = await rpc(message.method, message.params);
        child.stdin.write(`${JSON.stringify({ ...reply, id: message.id })}\n`);
      }
      throw new Error("The sample gave no result");
    } finally {
      child.kill("SIGKILL");
    }
  };
  const id = await contact();
  const estimate = (width: number, key = randomUUID()) =>
    call(id, {
      pluginId: "com.example.workshop",
      operation: "workshop.estimate@1",
      input: { width, pieces: 2 },
      key,
    });
  const key = randomUUID();
  expect(await estimate(60, key)).toEqual({
    status: "ok",
    output: { millimetres: 1200 },
    repeated: false,
  });
  expect(await estimate(70)).toEqual({
    status: "ok",
    output: { millimetres: 1400, previous: 1200 },
    repeated: false,
  });
  expect(await estimate(60, key)).toEqual({
    status: "ok",
    output: { millimetres: 1200 },
    repeated: true,
  });
});
