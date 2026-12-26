// SPDX-License-Identifier: AGPL-3.0-only
import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  MAX_DRAWINGS_BYTES,
  MAX_FONT_BYTES,
  MAX_STYLE_BYTES,
  THEME_COLORS,
} from "@weft/plugin-manifest";
import type { RpcRequest, RpcResponse } from "@weft/plugin-sdk";
import { type CompanyTheme, DEFAULT_THEME, PRESETS } from "@weft/theme";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { asViewer } from "../../src/contacts.ts";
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
  handOverContact,
  type InteractiveRequest,
  inspectPrivatePluginPackage,
  installPlugin,
  installPrivatePlugin,
  issueConsent,
  issueInstallCode,
  issuePluginContext,
  JOBS_ROLE,
  linkedDocumentLive,
  listPluginRecords,
  MIGRATOR_ROLE,
  mergeContacts,
  openLinkedDocument,
  openPersonalDocument,
  openPluginScreen,
  type PluginContextTarget,
  parsePrivateTrustConfig,
  personalDocumentCounts,
  personalDocumentLink,
  personalDocumentLive,
  personalDocuments,
  pluginsWithUnreadableScreens,
  pluginTheme,
  RUNTIME_ROLE,
  readAppearance,
  readContactTake,
  readPluginScreen,
  readPluginScreenAs,
  readRoles,
  releasePluginContext,
  restorePlugin,
  runInteractiveOperation,
  setCompanyTheme,
  setPersonAppearance,
  setPersonRoles,
  setPersonSites,
  sweepPlugins,
  sweepPurposeErasures,
  takeContact,
  takeMarks,
  unmergeContacts,
  withCompany,
} from "../../src/index.ts";
import {
  checkInteractive,
  type InteractiveCheck,
  interactiveStart,
  liveConsent,
  type PluginRecordWrite,
  readPluginRecord,
  writePluginRecord,
} from "../../src/plugin-context.ts";
import { sha256 } from "../../src/plugin-runner/artefact-store.ts";
import { RunnerError } from "../../src/plugin-runner/errors.ts";
import * as gate from "../../src/plugin-runner/gate.ts";
import { MAX_INTERACTIVE_READ, MAX_INTERACTIVE_WRITES } from "../../src/plugin-runner/index.ts";
import * as supervisor from "../../src/plugin-runner/supervisor.ts";
import { type RightsReplica, replayRights, replicateRights } from "../../src/restore.ts";
import { coreStores, personRights } from "../../src/rights.ts";
import {
  createTestDatabase,
  openFullSession,
  sampleConsentCard,
  type TestDatabase,
  type WebActor,
} from "../../src/testing.ts";
import { archive } from "./archive.ts";

// These limits only end a test that hangs. A slow machine must not decide a result.
vi.setConfig({ testTimeout: 60_000 });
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
const FONTS = join(import.meta.dirname, "../../../../apps/web/app/fonts");
/** The fonts that a document asked for, read as the web application reads them. */
let fonts: string[] = [];
const options = () => ({
  store,
  trust,
  font: (key: string) => {
    fonts.push(key);
    return readFile(join(FONTS, `${key}-latin-wght-normal.woff2`));
  },
});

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
  /** How the run ends when the plugin never starts. */
  unstarted?: string | undefined;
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
      if (stage.unstarted) return stage.unstarted;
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
const REPORT = { en: "Panel report", it: "Rapporto dei pannelli" };
function manifest(version: string) {
  const card = sampleConsentCard();
  const contactTypes = ["panels.estimate", "panels.health"];
  const catalogues = ["panels.stock", "panels.private", "panels.reserved"];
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
    personalDocuments: [
      { id: "report", title: REPORT, style: "./documents/report.css" },
      {
        id: "board",
        title: REPORT,
        style: "./documents/report.css",
        drawings: "./documents/board.json",
      },
    ],
    actions: [
      action("panels.price", false, { reads: ["panels.stock"] }),
      action("panels.save", true, { reads: ["panels.stock"] }),
      action("panels.fit", true, { purpose: "suggestions" }),
      action("panels.look", false, { purpose: "suggestions" }),
      action("panels.report", true, {
        purpose: "suggestions",
        document: "report",
        outputSchema: undefined,
      }),
      {
        ...action("panels.signed", true, {
          purpose: "suggestions",
          document: "report",
          names: true,
          linked: ["panels.shared"],
          outputSchema: undefined,
        }),
        effects: ["records.read"],
      },
      action("panels.board", true, {
        purpose: "suggestions",
        document: "board",
        outputSchema: undefined,
      }),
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
        companyRecordTypes: [...card.data.adds.companyRecordTypes, ...catalogues, "panels.shared"],
      },
      companySchemas: {
        ...card.data.companySchemas,
        "panels.stock": { scope: "company" },
        "panels.private": { scope: "company" },
        "panels.reserved": { scope: "company", access: "owner" },
      },
      // Only a purpose about health erases its records when the consent ends.
      consentEvidence: { ...card.data.consentEvidence, healthPurposes: ["suggestions"] },
      purposeErasure: {
        version: 1,
        records: [
          ...["courses.proof", "courses.state", "panels.health"].map((resource) => ({
            resource,
            purpose: "suggestions",
            erase: "record",
          })),
          ...["panels.estimate", "panels.shared", ...catalogues].map((resource) => ({
            resource,
            purpose: "suggestions",
            erase: "none",
          })),
        ],
      },
      grants: [
        ...contactTypes.flatMap((type) => [
          grant(type, "read", ["record_key", "label", "value", "version"]),
          grant(type, "create", ["record_key", "label", "value"]),
          grant(type, "update", ["label", "value"]),
        ]),
        ...catalogues.map((type) => grant(type, "read", ["record_key", "label", "value"])),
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

async function install(
  version: string,
  expected: RegExp = /^(installed|upgraded)$/,
  style = "h1 { color: #123456 }\n",
) {
  const raw = JSON.stringify(
    createPrivatePluginPackage({
      companyId: company,
      files: {
        "manifest.json": JSON.stringify(manifest(version)),
        "plugin.mjs": `export {}; // ${version}\n`,
        "documents/report.css": style,
        "documents/board.json": '{"shapes":{"board":[["rect",{"width":4,"height":2}]]}}',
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
  expect(answer.answer).toMatch(expected);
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
  stage.unstarted = undefined;
  opened = 0;
  ran = 0;
  seen = [];
  fonts = [];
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
async function consent(
  subject: string,
  choice: "yes" | "no",
  review = choice === "no",
  pluginId = PLUGIN,
  purpose = "suggestions",
) {
  const installation = (
    await admin.query("select id from weft.plugins where plugin_id=$1", [pluginId])
  ).rows[0].id;
  const issued = await issueConsent(business, company, seller, {
    subject,
    plugin: installation,
    purpose,
    channel: "link",
    role: "self",
    review,
  });
  if (!issued || !("token" in issued)) throw new Error("No consent link");
  const answered = await answerConsent(business, company, issued.token, { choice });
  if (!answered) throw new Error("No consent answer");
}

/** Opens a document as a person does, with the one function that gives its content. */
const openDocument = (id: string, as: WebActor = seller) =>
  asViewer(
    business,
    company,
    as,
    async (client) =>
      (
        await client.query<{ contact: string; lang: string; content: string; template: string }>(
          "select * from weft.personal_document_read($1)",
          [id],
        )
      ).rows,
  );
const opening = (answer: Awaited<ReturnType<typeof call>>, as?: WebActor) => {
  if (answer.status !== "ok") throw new Error(answer.status);
  return openDocument(String(answer.output.document), as);
};
const consentAs = async (by: WebActor, subject: string) => {
  const issued = await issueConsent(business, company, by, {
    subject,
    plugin: await installation(),
    purpose: "suggestions",
    channel: "link",
    role: "self",
    review: false,
  });
  if (!issued || !("token" in issued)) throw new Error("No consent link");
  await answerConsent(business, company, issued.token, { choice: "yes" });
};
const installation = async (): Promise<string> =>
  (await admin.query("select id from weft.plugins where plugin_id=$1", [PLUGIN])).rows[0].id;
const receipts = async (contactId: string) =>
  (await admin.query("select * from weft.interactive_receipts where contact=$1", [contactId])).rows;
/** Records that another way of this plugin wrote: a tab, an import or an assistant. */
async function outside(
  contactId: string,
  resource: string,
  recordKey: string,
  value: unknown,
  subjects?: string[],
) {
  const target: PluginContextTarget = {
    companyId: company,
    actor: seller,
    pluginId: PLUGIN,
    publisher: "bottega",
    operation: "core.plugin.records@1",
    targetId: contactId,
  };
  const token = await issuePluginContext(business, target);
  if (!token) throw new Error("No context");
  expect(
    await writePluginRecord(business, target, token, {
      op: "create",
      resource,
      recordKey,
      fields: { label: recordKey, value },
      ...(subjects && { policy: { subjects } }),
    }),
  ).toMatchObject({ status: "saved" });
  await releasePluginContext(business, target, token);
}
const catalogue = async (resource: string, recordKey: string, value: unknown) =>
  admin.query(
    `insert into weft.plugin_company_records(company_id,plugin,resource,record_key,label,value,company_scoped)
     values($1,$2,$3,$4,$4,$5,true) on conflict do nothing`,
    [company, await installation(), resource, recordKey, JSON.stringify(value)],
  );
/** A context of one interactive operation, or an ordinary one, for the database rules alone. */
async function within<T>(
  contactId: string,
  operation: string | undefined,
  use: (target: PluginContextTarget, token: string) => Promise<T>,
  by: WebActor = seller,
): Promise<T> {
  const target: PluginContextTarget = {
    companyId: company,
    actor: by,
    pluginId: PLUGIN,
    publisher: "bottega",
    operation: "core.plugin.records@1",
    targetId: contactId,
    ...(operation && { interactive: operation }),
  };
  const token = await issuePluginContext(business, target);
  if (!token) throw new Error("No context");
  try {
    return await use(target, token);
  } finally {
    await releasePluginContext(business, target, token);
  }
}
const liveCheck = async (key?: string, input = "a".repeat(64)): Promise<InteractiveCheck> => ({
  ...(
    await admin.query(
      `select k.version, p.manifest, k.code_digest as digest from weft.plugins p
       join weft.private_plugin_packages k on k.company_id=p.company_id and k.plugin=p.id where p.plugin_id=$1`,
      [PLUGIN],
    )
  ).rows[0],
  publisher: "bottega",
  ...(key && { once: { key, input } }),
});

const saves = (...writes: PluginRecordWrite[]) => ({ read: [], writes });

it("answers a read and a write, and keeps no answer", async () => {
  const id = await contact();
  expect(await call(id, price)).toEqual({ status: "ok", output: { total: 42 } });
  expect(await rows(id)).toEqual([]);
  expect(seen).toEqual([
    {
      operation: "panels.price@1",
      recordId: id,
      operatorId: seller.id,
      siteId: site,
      mergedFrom: [],
      values: { width: 21 },
    },
  ]);

  stage.plugin = saving;
  const key = randomUUID();
  expect(await call(id, { key })).toEqual({
    status: "ok",
    output: { total: 42 },
  });
  expect(await rows(id)).toMatchObject([
    { resource: "panels.estimate", record_key: "latest", version: 1, value: { width: 21 } },
  ]);
  const [receipt, more] = await receipts(id);
  expect(more).toBeUndefined();
  expect(receipt).toMatchObject({
    installation: await installation(),
    key,
    contact: id,
    person: seller.id,
    action: "panels.save@1",
  });
  // Nothing in the row says what was asked or answered, not even to somebody who guesses it.
  expect(Object.keys(receipt).sort()).toEqual(
    "action company_id contact digest id installation key person salt saved_at".split(" "),
  );
  const guess = createHash("sha256").update('{"width":21}').digest("hex");
  expect(receipt.digest.toString("hex")).not.toBe(guess);
  expect(receipt.digest).toEqual(createHash("sha256").update(`${receipt.salt}:${guess}`).digest());
});

it("knows a call that was saved before, and never writes twice", async () => {
  const id = await contact();
  stage.plugin = saving;
  const key = randomUUID();
  expect((await call(id, { key })).status).toBe("ok");
  const saved = await rows(id);
  // The same call, with another case of the key. The page asks a read for the present state.
  expect(await call(id, { key: key.toUpperCase() })).toEqual({ status: "already_saved" });
  expect(await rows(id)).toEqual(saved);
  expect({ opened, ran }).toEqual({ opened: 1, ran: 1 });

  await consent(id, "yes");
  const other = await contact("Bruno Verdi");
  for (const [name, request, contactId, by] of [
    ["another input", { input: { width: 22 } }, id, seller],
    ["another optional field", { input: { width: 21, note: "" } }, id, seller],
    ["another contact", {}, other, seller],
    ["another action", { operation: "panels.fit@1" }, id, seller],
  ] as const)
    expect(await call(contactId, { key, ...request }, by), name).toEqual({ status: "key_reused" });
  expect(await rows(id)).toEqual(saved);
  expect(await rows(other)).toEqual([]);
  expect(ran).toBe(1);
});

it("keeps the key of a call with its records, or neither", async () => {
  const id = await contact();
  const key = randomUUID();
  stage.plugin = async (_input, rpc) => {
    for (const record_key of ["same", "same"])
      await rpc("records.write", {
        resource: "panels.estimate",
        op: "create",
        fields: { record_key, label: "E", value: 1 },
      });
    return {};
  };
  expect(await call(id, { key })).toEqual({ status: "conflict" });
  expect(await receipts(id)).toEqual([]);
  expect(await rows(id)).toEqual([]);
  // The same key is free for the next try, and a call that writes nothing takes it too.
  stage.plugin = async () => ({});
  expect((await call(id, { key })).status).toBe("ok");
  expect(await receipts(id)).toHaveLength(1);
  // One key for the person in this installation, whichever the contact.
  await expect(
    admin.query(
      `insert into weft.interactive_receipts(company_id,installation,key,contact,person,action,digest)
       select company_id,installation,key,$2,person,action,digest from weft.interactive_receipts where key=$1`,
      [key, await contact("Bruno Verdi")],
    ),
  ).rejects.toMatchObject({ code: "23505" });
  expect(await call(id, { key })).toEqual({ status: "already_saved" });
});

it("keeps a key to the person who made it", async () => {
  const [first, second] = [await contact("Elena Blu"), await contact("Elena Blu")];
  const key = randomUUID();
  const write = async (_input: unknown, rpc: Rpc) => {
    await rpc("records.write", {
      resource: "panels.estimate",
      op: "create",
      fields: { record_key: `n${randomUUID()}`, label: "E", value: 1 },
    });
    return {};
  };
  stage.plugin = write;
  expect((await call(first, { key })).status).toBe("ok");
  // For somebody else the key was never used: no refusal and no sign that it exists.
  expect((await call(second, { key, input: { width: 30 } }, owner)).status).toBe("ok");
  expect((await call(first, { key }, await actor(owner.id))).status).toBe("key_reused");
  expect([await rows(first), await rows(second)].map((r) => r.length)).toEqual([1, 1]);
  // Each one still finds the own call after a merge, and an erasure forgets both.
  await mergeContacts(business, company, owner, second, first);
  expect(await call(second, { key })).toEqual({ status: "already_saved" });
  expect(await call(second, { key, input: { width: 30 } }, owner)).toEqual({
    status: "already_saved",
  });
  expect(ran).toBe(2);
  await admin.query("begin");
  try {
    await admin.query("select set_config('weft.company_id',$1,true)", [company]);
    await admin.query("update weft.contacts set erased_at=clock_timestamp() where id=$1", [second]);
    expect([...(await receipts(first)), ...(await receipts(second))]).toEqual([]);
  } finally {
    await admin.query("rollback");
  }
});

it("keeps the key after a merge, and forgets it with the contact, the plugin or in thirty days", async () => {
  const absorbed = await contact("Elena Blu");
  const survivor = await contact("Elena Blu");
  const key = randomUUID();
  stage.plugin = saving;
  expect((await call(absorbed, { key })).status).toBe("ok");
  await mergeContacts(business, company, owner, survivor, absorbed);
  expect(await call(survivor, { key })).toEqual({ status: "already_saved" });
  // The survivor goes: the row that still names the merged contact goes with it.
  for (const [statement, value] of [
    ["update weft.contacts set erased_at=clock_timestamp() where id=$1", survivor],
    ["delete from weft.plugins where plugin_id=$1", PLUGIN],
  ] as const) {
    await admin.query("begin");
    try {
      await admin.query("select set_config('weft.company_id',$1,true)", [company]);
      await admin.query(statement, [value]);
      expect(await receipts(absorbed), statement).toEqual([]);
    } finally {
      await admin.query("rollback");
    }
    expect(await receipts(absorbed)).toHaveLength(1);
  }

  const age = (days: number) =>
    admin.query(
      "update weft.interactive_receipts set saved_at=clock_timestamp()-make_interval(days=>$2) where contact=$1",
      [absorbed, days],
    );
  await age(29);
  await sweepPlugins(jobs, company);
  expect(await receipts(absorbed)).toHaveLength(1);
  await age(31);
  await sweepPlugins(jobs, company);
  expect(await receipts(absorbed)).toEqual([]);
});

it("keeps the key when a withdrawal erases the records of its purpose", async () => {
  const id = await contact();
  await consent(id, "yes");
  const key = randomUUID();
  const fit = { operation: "panels.fit@1", key };
  stage.plugin = async (_input, rpc) => {
    await rpc("records.write", {
      resource: "panels.health",
      op: "create",
      fields: { record_key: "latest", label: "Fit", value: "health-value" },
    });
    return {};
  };
  expect((await call(id, fit)).status).toBe("ok");
  expect(await call(id, fit)).toEqual({ status: "already_saved" });
  await consent(id, "no");
  // Without the consent not even that is said.
  expect(await call(id, fit)).toEqual({ status: "consent_missing" });
  while ((await sweepPurposeErasures(jobs, company)) > 0);
  expect(JSON.stringify(await rows(id))).not.toContain("health-value");
  const [receipt] = await receipts(id);
  expect(receipt).toMatchObject({ key });
  expect(JSON.stringify(receipt)).not.toContain("health");
  await consent(id, "yes", true);
  expect(await call(id, fit)).toEqual({ status: "already_saved" });
});

it("hides the receipts from every role of the application", async () => {
  for (const role of [BUSINESS_ROLE, JOBS_ROLE, RUNTIME_ROLE] as const)
    await expect(
      withCompany(db.pool(role), company, (client) =>
        client.query("select from weft.interactive_receipts"),
      ),
      role,
    ).rejects.toMatchObject({ code: "42501" });
  const granted = await admin.query(
    `select r.rolname, p.privilege from pg_roles r,
       unnest(array['select','insert','update','delete']) p(privilege)
     where r.rolname like 'weft%' and not r.rolsuper
       and r.oid<>(select relowner from pg_class where oid='weft.interactive_receipts'::regclass)
       and has_table_privilege(r.oid,'weft.interactive_receipts',p.privilege)`,
  );
  expect(granted.rows).toEqual([]);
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
  // The second one waits for the first in the database. On a slow machine it can run out of time.
  const patient = async () => {
    let answer = await call(id, { key });
    for (
      let retry = 0;
      retry < 5 && (answer.status === "busy" || answer.status === "failed");
      retry++
    )
      answer = await call(id, { key });
    return answer;
  };
  const answers = await Promise.all([patient().finally(open), patient().finally(open)]);
  expect(answers.map((a) => a.status).sort()).toEqual(["already_saved", "ok"]);
  expect(await rows(id)).toHaveLength(1);
  expect(await receipts(id)).toHaveLength(1);
});

it("answers up to the largest size", async () => {
  const id = await contact();
  const long = "è".repeat(32_000);
  stage.plugin = async () => ({ text: long });
  expect(await call(id)).toEqual({ status: "ok", output: { text: long } });
  stage.plugin = async () => ({ text: "a".repeat(65_530) });
  expect(await call(id)).toEqual({ status: "invalid_output" });
  expect(await receipts(id)).toHaveLength(1);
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
  // Only the session of a person at a page may wait for an answer.
  const assistant = { ...seller, credential: { kind: "assistant", token: "x".repeat(43) } };
  expect(await call(id, {}, assistant as never)).toEqual({ status: "invalid" });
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
  await outside(id, "panels.estimate", "own", "mine");
  await outside(id, "panels.estimate", "joint", "ours", [id, other]);
  await outside(other, "panels.estimate", "joint-back", "ours", [other, id]);
  await outside(other, "panels.estimate", "foreign", "theirs");
  await outside(id, "panels.shared", "linked", "linked", [id]);
  for (const type of ["panels.stock", "panels.private", "panels.reserved"])
    await catalogue(type, "oak", `${type} value`);
  const create = (resource: string, more: object = {}) =>
    ({
      resource,
      op: "create",
      fields: { record_key: "x", label: "X", value: 1 },
      ...more,
    }) as Record<string, unknown>;
  const update = (resource: string, recordId: string) => ({
    resource,
    op: "update",
    recordId,
    expectedVersion: 1,
    fields: { value: 2 },
  });
  const read = (resource: string, recordId: string) => ({ resource, recordId, fields: ["value"] });
  const list = (resource: string) => ({ resource, fields: ["value"] });
  const tries: [string, RpcRequest["method"], Record<string, unknown>][] = [
    ["own list", "records.list", list("panels.estimate")],
    ["own read", "records.read", read("panels.estimate", "own")],
    ["joint read", "records.read", read("panels.estimate", "joint")],
    ["joint read of the other", "records.read", read("panels.estimate", "joint-back")],
    ["foreign read", "records.read", read("panels.estimate", "foreign")],
    ["linked list", "records.list", list("panels.shared")],
    ["linked read", "records.read", read("panels.shared", "linked")],
    ["linked write", "records.write", update("panels.shared", "linked")],
    ["linked create", "records.write", create("panels.shared", { policy: { subjects: [id] } })],
    ["named catalogue list", "records.list", list("panels.stock")],
    ["named catalogue read", "records.read", read("panels.stock", "oak")],
    ["named catalogue write", "records.write", create("panels.stock")],
    ["other catalogue", "records.list", list("panels.private")],
    ["owner catalogue", "records.list", list("panels.reserved")],
    ["health read", "records.list", list("panels.health")],
    ["health write", "records.write", create("panels.health")],
    ["consent proof", "records.write", create("courses.proof")],
    ["consent status", "consent.status", { purpose: "suggestions" }],
    ["consent list", "consent.declared", { purpose: "suggestions" }],
    ["core contact", "records.read", { resource: "core.contact", recordId: id, fields: ["name"] }],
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
      "two people",
      "records.write",
      create("panels.estimate", { policy: { subjects: [id, other] } }),
    ],
    ["own key", "records.write", create("panels.estimate", { idempotencyKey: randomUUID() })],
    ["number", "numbers.read", { series: "panels", idempotencyKey: randomUUID() }],
    ["connector", "connectors.status", { effect: randomUUID() }],
  ];
  const answers: Record<string, unknown> = {};
  // Few calls fit in one job, so each job tries some.
  for (let n = 0; n < tries.length; n += 6) {
    stage.plugin = async (_input, rpc) => {
      for (const [name, method, params] of tries.slice(n, n + 6)) {
        const reply = await rpc(method, params);
        answers[name] = reply.ok ? reply.result : reply.error.code;
      }
      return {};
    };
    expect((await call(id)).status).toBe("ok");
  }
  expect(answers).toEqual({
    "own list": { items: [{ value: "mine" }], nextCursor: null },
    "own read": { value: "mine" },
    "joint read": "missing",
    "joint read of the other": "missing",
    "foreign read": "missing",
    "linked list": "denied",
    "linked read": "denied",
    "linked write": "denied",
    "linked create": "denied",
    "named catalogue list": { items: [{ value: "panels.stock value" }], nextCursor: null },
    "named catalogue read": { value: "panels.stock value" },
    "named catalogue write": "denied",
    "other catalogue": "denied",
    "owner catalogue": "denied",
    "health read": "denied",
    "health write": "denied",
    "consent proof": "denied",
    "consent status": "denied",
    "consent list": "denied",
    "core contact": "denied",
    revert: "denied",
    link: "denied",
    "two people": "denied",
    "own key": "invalid",
    number: "denied",
    connector: "denied",
  });
  // A write of a shared record is staged like any other and refused by the database.
  stage.plugin = async (_input, rpc) => {
    await rpc("records.write", update("panels.estimate", "joint"));
    return {};
  };
  expect(await call(id)).toEqual({ status: "conflict" });
  // Outside a call nothing changed: both people still have the record.
  expect((await rows(id)).map((r) => [r.record_key, r.version])).toEqual([
    ["joint", 1],
    ["own", 1],
  ]);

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
    return {};
  };
  expect((await call(id)).status).toBe("ok");
  expect(last).toMatchObject({ ok: false, error: { code: "budget_exceeded" } });
  expect((await rows(id)).filter((r) => r.record_key.startsWith("n"))).toHaveLength(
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

const phase = (text: string | null) =>
  admin.query(`comment on schema weft_meta is ${text === null ? "null" : `'${text}'`}`);
it("serves nothing while a restored copy is under review", async () => {
  const id = await contact();
  const key = randomUUID();
  stage.plugin = saving;
  expect((await call(id, { key })).status).toBe("ok");
  const before = [await rows(id), await receipts(id)];
  const denied = { status: "permission_lost" };
  try {
    // A phase that nobody knows counts as a review.
    for (const closed of ["review", "unknown-example"]) {
      await phase(closed);
      expect(await call(id, price), closed).toEqual(denied);
      expect(await call(id, { input: { width: 9 } }), closed).toEqual(denied);
      expect(await call(id, { key }), closed).toEqual(denied);
    }
    expect([opened, ran]).toEqual([1, 1]);
    expect([await rows(id), await receipts(id)]).toEqual(before);
    // The database refuses a new context, and every use of one from before the review, on its own.
    await phase("open");
    await within(id, "panels.price@1", async (target, token) => {
      const list = () =>
        listPluginRecords(business, target, token, {
          resource: "panels.estimate",
          fields: ["value"],
        });
      const check = async () =>
        checkInteractive(business, target, token, await liveCheck(), { read: [] });
      expect([(await list()).status, await check()]).toEqual(["ok", "ready"]);
      await phase("review");
      expect(await issuePluginContext(business, target)).toBeNull();
      expect([(await list()).status, await check()]).toEqual(["denied", "denied"]);
    });
    // The key that the archive holds is still known after the opening.
    await phase("open");
    expect(await call(id, { key })).toEqual({ status: "already_saved" });
    expect((await call(id, price)).status).toBe("ok");
  } finally {
    await phase(null);
  }
});

it.each(moments)("drops a call when a review begins while it is %s", async (moment) => {
  const id = await contact();
  until(moment, () => phase("review"));
  try {
    expect(await call(id)).toEqual({ status: "permission_lost" });
    expect([await rows(id), await receipts(id)]).toEqual([[], []]);
    expect(ran).toBe(moment === "waiting" ? 0 : 1);
  } finally {
    await phase(null);
  }
});

it("forgets the key of a person whose erasure an older copy takes from the journal", async () => {
  const [gone, kept] = [await contact("Elena Blu"), await contact("Dario Verdi")];
  const keys = { [gone]: randomUUID(), [kept]: randomUUID() };
  // A record of the plugin would keep the person for a decision of the owner.
  stage.plugin = async () => ({});
  for (const id of [gone, kept]) expect((await call(id, { key: keys[id] })).status).toBe("ok");
  const migrator = db.pool(MIGRATOR_ROLE);
  let entries: Parameters<RightsReplica["replicate"]>[1] = [];
  const replica: RightsReplica = {
    async replicate(_, all) {
      entries = all;
    },
    async verifiedSnapshot() {
      return { entries, head: entries.length };
    },
  };
  await replicateRights(migrator, company, replica);
  // This database is the archive. The person was erased after it was made.
  const ordinal = entries.length + 1;
  entries = [...entries, { id: randomUUID(), ordinal, operation: 1, subject: gone }];
  await replayRights(migrator, company, replica, coreStores, new Map());
  expect(await receipts(gone)).toEqual([]);
  expect(await receipts(kept)).toHaveLength(1);
  expect(await call(kept, { key: keys[kept] })).toEqual({ status: "already_saved" });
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
  expect((await rows(id)).filter((r) => r.resource === "panels.health")).toEqual([]);
  expect(ran).toBe(moment === "waiting" ? 0 : 1);
});

it("tells a read the consent of its own contact and purpose, and nothing to a write", async () => {
  const id = await contact();
  const other = await contact("Bruno Verdi");
  await consent(id, "yes");
  await consent(other, "yes");
  const asked = async (operation: string) => {
    const answers: unknown[] = [];
    stage.plugin = async (_input, rpc) => {
      for (const params of [
        { purpose: "suggestions" },
        { purpose: "suggestions", subject: id },
        { purpose: "suggestions", subject: other },
        { purpose: "archive" },
      ]) {
        const reply = await rpc("consent.status", params);
        answers.push(reply.ok ? "answered" : reply.error.code);
      }
      return {};
    };
    const key = operation === "panels.fit@1" ? randomUUID() : undefined;
    expect((await call(id, { operation, key })).status).toBe("ok");
    return answers;
  };
  expect(await asked("panels.look@1")).toEqual(["answered", "answered", "denied", "denied"]);
  expect(await asked("panels.fit@1")).toEqual(["denied", "denied", "denied", "denied"]);
  expect(await asked("panels.price@1")).toEqual(["denied", "denied", "denied", "denied"]);
});

it("holds the scope of an interactive call in the database, whatever the host asks", async () => {
  const id = await contact();
  const other = await contact("Bruno Verdi");
  await consent(id, "yes");
  await consent(other, "yes");
  await outside(id, "panels.estimate", "own", "mine");
  await outside(id, "panels.estimate", "joint", "ours", [id, other]);
  await outside(other, "panels.estimate", "foreign", "theirs");
  await outside(id, "panels.shared", "linked-too", "linked", [id]);
  for (const type of ["panels.stock", "panels.private", "panels.reserved"])
    await catalogue(type, "oak", `${type} value`);
  const fields = ["value"];
  await within(id, "panels.save@1", async (target, token) => {
    const list = (resource: string, scope = target) =>
      listPluginRecords(business, scope, token, { resource, fields });
    const read = (resource: string, recordKey: string, scope = target) =>
      readPluginRecord(business, scope, token, resource, recordKey, fields);
    expect(await list("panels.estimate")).toMatchObject({ items: [{ value: "mine" }] });
    expect(await read("panels.estimate", "own")).toMatchObject({ record: { value: "mine" } });
    expect(await read("panels.estimate", "joint")).toEqual({ status: "missing" });
    expect(await list("panels.stock")).toMatchObject({ items: [{ value: "panels.stock value" }] });
    expect(await read("panels.stock", "oak")).toMatchObject({ status: "ok" });
    for (const type of ["panels.private", "panels.reserved", "panels.shared", "panels.none"]) {
      expect(await list(type), type).toEqual({ status: "denied" });
      expect(await read(type, "oak"), type).toEqual({ status: "denied" });
    }
    expect(await read("panels.shared", "linked-too")).toEqual({ status: "denied" });
    // The same token for another contact, for the company, and for the functions of other jobs.
    const { interactive, ...plain } = target;
    for (const scope of [
      { ...target, targetId: other },
      { ...target, targetId: company },
      plain,
      { ...plain, targetId: company },
      { ...plain, targetId: other },
    ])
      for (const type of ["panels.estimate", "panels.stock", "panels.shared"])
        expect(await list(type, scope), JSON.stringify(scope)).toEqual({ status: "denied" });
    expect(await liveConsent(business, plain, token, "suggestions")).toBeNull();
    // A write belongs to the transaction of the check, and to nobody but the contact.
    for (const scope of [target, plain])
      expect(
        await writePluginRecord(business, scope, token, {
          op: "create",
          resource: "panels.estimate",
          recordKey: "loose",
          fields: { label: "L", value: 1 },
        }),
      ).toEqual({ status: "denied" });
    const refused: [string, PluginRecordWrite][] = [
      [
        "two people",
        {
          op: "create",
          resource: "panels.estimate",
          recordKey: "w",
          fields: { label: "L", value: 1 },
          policy: { subjects: [id, other] },
        },
      ],
      [
        "a linked record",
        {
          op: "create",
          resource: "panels.shared",
          recordKey: "w",
          fields: { label: "L", value: 1 },
          policy: { subjects: [id] },
        },
      ],
      [
        "a named catalogue",
        {
          op: "create",
          resource: "panels.stock",
          recordKey: "w",
          fields: { label: "L", value: 1 },
        },
      ],
      [
        "a key of its own",
        {
          op: "create",
          resource: "panels.estimate",
          recordKey: "w",
          fields: { label: "L", value: 1 },
          idempotencyKey: randomUUID(),
        },
      ],
      [
        "a link to a record of the contact",
        {
          op: "link",
          resource: "panels.estimate",
          recordKey: "own",
          expectedVersion: 1,
          fields: { subject: other },
        },
      ],
      [
        "a link",
        {
          op: "link",
          resource: "panels.shared",
          recordKey: "linked-too",
          expectedVersion: 1,
          fields: { subject: other },
        },
      ],
    ];
    for (const [name, write] of refused)
      expect(
        await checkInteractive(
          business,
          target,
          token,
          await liveCheck(randomUUID()),
          saves(write),
        ),
        name,
      ).toBe("denied");
    expect(
      await checkInteractive(
        business,
        target,
        token,
        await liveCheck(randomUUID()),
        saves({
          op: "update",
          resource: "panels.estimate",
          recordKey: "joint",
          expectedVersion: 1,
          fields: { value: 2 },
        }),
      ),
    ).toBe("conflict");
  });
  expect(await receipts(id)).toEqual([]);
  expect((await rows(id)).map((r) => [r.record_key, r.version])).toEqual([
    ["joint", 1],
    ["own", 1],
  ]);
  // The purpose and the contact of the operation, and no other.
  await within(id, "panels.look@1", async (target, token) => {
    const asks = (subject: string, purpose: string) =>
      liveConsent(business, target, token, purpose, undefined, subject);
    expect(await asks(id, "suggestions")).not.toBeNull();
    expect(await asks(other, "suggestions")).toBeNull();
    expect(await asks(id, "archive")).toBeNull();
  });
  // An operation that writes is told nothing, although its own check needs that consent.
  await within(id, "panels.fit@1", async (target, token) => {
    expect(await liveConsent(business, target, token, "suggestions")).toBeNull();
    expect(await checkInteractive(business, target, token, await liveCheck(randomUUID()))).toBe(
      "ready",
    );
  });
  await within(id, "panels.price@1", async (target, token) => {
    expect(await liveConsent(business, target, token, "suggestions")).toBeNull();
    // A read has no key and saves nothing.
    expect(
      await checkInteractive(business, target, token, await liveCheck(randomUUID()), saves()),
    ).toBe("denied");
    expect(await checkInteractive(business, target, token, await liveCheck(), saves())).toBe(
      "denied",
    );
  });
  // No context for an action that is not interactive, for the company or for no contact.
  for (const [targetId, interactive] of [
    [id, "panels.revert@1"],
    [id, "panels.save@2"],
    [company, "panels.save@1"],
  ] as const)
    expect(
      await issuePluginContext(business, {
        companyId: company,
        actor: seller,
        pluginId: PLUGIN,
        publisher: "bottega",
        operation: "core.plugin.records@1",
        targetId,
        interactive,
      }),
      `${interactive} ${targetId === company}`,
    ).toBeNull();
});

it("opens every function for the contact of the context alone", async () => {
  const id = await contact();
  const other = await contact("Bruno Verdi");
  for (const subject of [id, other]) await consent(subject, "yes");
  await catalogue("panels.stock", "oak", "panels.stock value");
  // The person may work with both contacts. Only the context decides which one this call is for.
  const every = async (target: PluginContextTarget, token: string) => {
    const { digest, publisher, version } = await liveCheck();
    const hash = createHash("sha256").update(token).digest();
    const asked = await asViewer(business, company, target.actor, (client) =>
      client.query("select from weft.interactive_runner_person($1,$2,$3,$4,$5,$6)", [
        hash,
        PLUGIN,
        target.targetId,
        digest,
        publisher,
        version,
      ]),
    );
    const read = { resource: "panels.stock", fields: ["value"] };
    return {
      runner: asked.rowCount,
      consent: await liveConsent(business, target, token, "suggestions"),
      check: await checkInteractive(business, target, token, await liveCheck()),
      list: (await listPluginRecords(business, target, token, read)).status,
      read: (await readPluginRecord(business, target, token, "panels.stock", "oak", ["value"]))
        .status,
    };
  };
  const stored = (await liveCheck()).manifest;
  await admin.query("set session_replication_role=replica");
  try {
    // One operation with a purpose and a catalogue, to ask everything of one context.
    await admin.query(
      `update weft.plugins set manifest=jsonb_set(manifest,'{actions,3,interactive,reads}','["panels.stock"]')
       where plugin_id=$1`,
      [PLUGIN],
    );
    await within(id, "panels.look@1", async (target, token) => {
      expect(await every(target, token)).toEqual({
        runner: 1,
        consent: expect.any(String),
        check: "ready",
        list: "ok",
        read: "ok",
      });
      expect(await every({ ...target, targetId: other }, token)).toEqual({
        runner: 0,
        consent: null,
        check: "denied",
        list: "denied",
        read: "denied",
      });
    });
  } finally {
    await admin.query("update weft.plugins set manifest=$2 where plugin_id=$1", [PLUGIN, stored]);
    await admin.query("reset session_replication_role");
  }
});

it("enters a call only for its own person, session, plugin, contact and time", async () => {
  const id = await contact();
  const other = await contact("Bruno Verdi");
  // The function by itself, without the policies and the checks that other functions repeat.
  const root = new pg.Pool({ connectionString: db.adminUrl, max: 1 });
  try {
    await within(id, "panels.price@1", async (target, token) => {
      const hash = createHash("sha256").update(token).digest();
      const session = await admin.query<{ id: string }>(
        "select id::text from weft_auth.sessions where user_id=$1 limit 1",
        [owner.id],
      );
      await asViewer(root, company, target.actor, async (client) => {
        await client.query("set local session_replication_role=replica");
        const enter = async (contactId = id) =>
          (
            await client.query<{ id: string | null }>(
              "select id from weft.interactive_enter($1,$2,$3)",
              [hash, PLUGIN, contactId],
            )
          ).rows[0]?.id ?? null;
        const context = (sql: string) => `update weft.plugin_contexts set ${sql}`;
        const changes: Record<string, string> = {
          person: context(`person='${owner.id}'`),
          session: context(`session_id='${session.rows[0]?.id}'`),
          chain: context(`plugin_chain=array['com.example.other','${PLUGIN}']`),
          "an ordinary context": context("interactive=null"),
          contact: context(`target='${other}'`),
          time: context("expires_at=clock_timestamp()-interval '1 second'"),
          "a disabled plugin": "update weft.plugins set state='disabled'",
        };
        for (const [label, sql] of Object.entries(changes)) {
          await client.query("savepoint change");
          const where = sql.includes("weft.plugins ") ? "plugin_id=$1" : "token_hash=$1";
          const changed = await client.query(`${sql} where ${where}`, [
            where.startsWith("plugin") ? PLUGIN : hash,
          ]);
          expect(changed.rowCount, label).toBe(1);
          expect(await enter(), label).toBeNull();
          await client.query("rollback to savepoint change");
        }
        expect(await enter(other)).toBeNull();
        expect(await enter()).toEqual(expect.any(String));
        // An open call serves the one scope that it was opened for.
        const open = async (scope: string) =>
          (
            await client.query<{ id: string | null }>(
              "select id from weft.plugin_context_for($1,$2,$3,'core.plugin.records@1',$4,clock_timestamp())",
              [hash, target.actor.id, PLUGIN, scope],
            )
          ).rows[0]?.id ?? null;
        expect(await open(id)).toEqual(expect.any(String));
        expect(await open(other)).toBeNull();
        expect(await open(company)).toBeNull();
        // A catalogue is entered to read, never to write.
        const catalogue = async (write: boolean) =>
          (
            await client.query<{ id: string | null }>(
              "select id from weft.interactive_enter($1,$2,$3,'panels.stock',$4)",
              [hash, PLUGIN, id, write],
            )
          ).rows[0]?.id ?? null;
        expect(await catalogue(true)).toBeNull();
        expect(await catalogue(false)).toEqual(expect.any(String));
        expect(await open(company)).toEqual(expect.any(String));
        // Each function closes the call again before its transaction goes on.
        const { digest, publisher, version } = await liveCheck();
        const parts: [string, unknown[]][] = [
          ["interactive_record_list($1,$2,$3,'panels.stock',null,5,null)", []],
          ["interactive_record_read($1,$2,$3,'panels.stock','oak',null)", []],
          ["interactive_runner_person($1,$2,$3,$4,$5,$6)", [digest, publisher, version]],
          ["interactive_live($1,$2,$3,$4,$5,$6,'{}')", [digest, publisher, version]],
        ];
        for (const [part, more] of parts) {
          await client.query(`select weft.${part}`, [hash, PLUGIN, id, ...more]);
          expect([await open(id), await open(company)], part).toEqual([null, null]);
        }
      });
    });
  } finally {
    await root.end();
  }
});

it("does not take the record of another contact for one that the call may read", async () => {
  const id = await contact();
  const other = await contact("Bruno Verdi");
  await outside(id, "panels.estimate", "mine", "1");
  await outside(other, "panels.estimate", "theirs", "2");
  // Without a subject of its own, only its contact tells whose record it is.
  const found = await admin.query<{ record_key: string; id: string }>(
    `select record_key, id::text from weft.plugin_data d where contact_id=any($1)
       and not exists(select from weft.record_subjects s where s.record_id=d.id and s.subject_id<>d.contact_id)`,
    [[id, other]],
  );
  const ids = Object.fromEntries(found.rows.map((row) => [row.record_key, row.id]));
  await admin.query("delete from weft.record_subjects where record_id=any($1)", [
    Object.values(ids),
  ]);
  await within(id, "panels.price@1", async (target, token) => {
    const check = async (read: string[]) =>
      checkInteractive(business, target, token, await liveCheck(), { read });
    expect(await check([ids.mine as string])).toBe("ready");
    expect(await check([ids.theirs as string])).toBe("denied");
    expect(await check([null as never]), "a list that is not whole").toBe("denied");
    // The same names in another plugin, and a row of a catalogue that hangs from a contact.
    await admin.query("begin");
    try {
      await admin.query("set local session_replication_role=replica");
      const plugin = (
        await admin.query<{ id: string }>(
          `insert into weft.plugins(company_id,id,plugin_id,manifest,state,context_revision)
           select company_id,gen_random_uuid(),'com.example.twin',jsonb_set(manifest,'{id}','"com.example.twin"'),
             'enabled',gen_random_uuid()
           from weft.plugins where plugin_id=$1 returning id::text`,
          [PLUGIN],
        )
      ).rows[0]?.id;
      const twin = await admin.query<{ id: string }>(
        `insert into weft.plugin_data(company_id,plugin,contact_id,resource,record_key,label,value)
         values($1,$2,$3,'panels.estimate','twin','twin','"3"') returning id::text`,
        [company, plugin, id],
      );
      const stock = `insert into weft.plugin_company_records
        (company_id,plugin,resource,record_key,label,value,company_scoped)
        values($1,$2,'panels.stock',$3,$3,'"4"',$4) returning id::text`;
      const rows = [
        await admin.query<{ id: string }>(stock, [company, plugin, "twin", true]),
        await admin.query<{ id: string }>(stock, [company, await installation(), "hung", false]),
        await admin.query<{ id: string }>(stock, [company, await installation(), "good", true]),
      ].map((result) => result.rows[0]?.id as string);
      await admin.query("commit");
      expect(await check([twin.rows[0]?.id as string]), "a record of a twin").toBe("denied");
      expect(await check([rows[0] as string]), "a catalogue of a twin").toBe("denied");
      expect(await check([rows[1] as string]), "not of the company").toBe("denied");
      expect(await check([rows[2] as string])).toBe("ready");
    } finally {
      await admin.query("rollback");
      await admin.query("delete from weft.plugin_company_records where record_key=any($1)", [
        ["twin", "hung", "good"],
      ]);
      await admin.query("delete from weft.plugin_data where record_key='twin'");
      await admin.query("delete from weft.plugins where plugin_id='com.example.twin'");
    }
  });
});

it("answers no record that it cannot name to the host", async () => {
  const id = await contact();
  await outside(id, "panels.estimate", "mine", "1");
  const read = async () =>
    within(id, "panels.price@1", async (target, token) => [
      (await readPluginRecord(business, target, token, "panels.estimate", "mine", ["value"]))
        .status,
      (
        await listPluginRecords(business, target, token, {
          resource: "panels.estimate",
          fields: ["value"],
        })
      ).status,
    ]);
  expect(await read()).toEqual(["ok", "ok"]);
  // As if the record went away between the two reads of one call.
  const source = async (name: string) =>
    (
      await admin.query<{ sql: string }>("select pg_get_functiondef($1::regproc) as sql", [
        `weft.${name}`,
      ])
    ).rows[0]?.sql as string;
  const page = await source("interactive_page");
  const reader = await source("interactive_record_read");
  await admin.query(page.replace("p.plugin_id=p_plugin", "p.plugin_id=p_plugin and false"));
  try {
    expect(await read()).toEqual(["missing", "ok"]);
  } finally {
    await admin.query(page);
  }
  expect(await read()).toEqual(["ok", "ok"]);
  // And the host passes on no record that came without its id.
  let answer: RpcResponse | undefined;
  stage.plugin = async (_input, rpc) => {
    answer = await rpc("records.read", {
      resource: "panels.estimate",
      recordId: "mine",
      fields: ["value"],
    });
    return {};
  };
  await admin.query(reader.replace("'ids',page->'ids'", "'none',1"));
  try {
    await call(id, price);
    expect(answer).toMatchObject({ ok: false });
  } finally {
    await admin.query(reader);
  }
  await call(id, price);
  expect(answer).toMatchObject({ ok: true, result: { value: "1" } });
});

it("keeps the parts of a call away from every role of the application", async () => {
  const open = await admin.query<{ name: string }>(
    `select p.proname as name from pg_proc p where p.pronamespace='weft'::regnamespace
       and (p.proname like 'interactive%' or p.proname='plugin_records_person') and exists(select from pg_roles r where r.rolname like 'weft%'
         and not r.rolsuper and r.oid<>p.proowner and has_function_privilege(r.oid,p.oid,'execute'))
     order by 1`,
  );
  expect(open.rows.map(({ name }) => name)).toEqual([
    "interactive_check",
    "interactive_consent",
    "interactive_issue",
    "interactive_person",
    "interactive_record_list",
    "interactive_record_read",
    "interactive_record_series",
    "interactive_record_write",
    "interactive_runner_person",
    "interactive_start",
  ]);
});

it("closes a write that came before its check, so an ordinary read finds the record of another contact", async () => {
  const [id, other] = [await contact(), await contact("Bruno Verdi")];
  await outside(other, "panels.estimate", "own", "theirs");
  const digest = (token: string) => createHash("sha256").update(token, "ascii").digest();
  await within(other, undefined, async (_target, ordinary) => {
    await within(id, "panels.save@1", async (_own, token) => {
      const [refused, read] = await asViewer(business, company, seller, async (client) => [
        await client.query(
          `select weft.interactive_record_write($1,$2,$3,'create','panels.estimate','early',
             '{"label":"Early","value":1}',null,null) as answer`,
          [digest(token), PLUGIN, id],
        ),
        await client.query(
          "select weft.plugin_record_read($1,$2,$3,'panels.estimate','own','{value}') as answer",
          [digest(ordinary), PLUGIN, other],
        ),
      ]);
      expect(refused?.rows).toEqual([{ answer: { status: "denied" } }]);
      expect(read?.rows).toMatchObject([{ answer: { status: "ok", record: { value: "theirs" } } }]);
    });
  });
});

it("closes a named catalogue that has a level or belongs to contacts, in the database too", async () => {
  const id = await contact();
  await catalogue("panels.stock", "oak", "panels.stock value");
  const stored = (await liveCheck()).manifest;
  // The owner may read every type elsewhere: no other rule of the database stops them here.
  const listed = (resource = "panels.stock") =>
    within(
      id,
      "panels.price@1",
      (target, token) =>
        listPluginRecords(business, target, token, { resource, fields: ["value"] }),
      owner,
    );
  expect(await listed()).toMatchObject({ status: "ok" });
  for (const type of ["panels.private", "panels.reserved"])
    expect(await listed(type), type).toEqual({ status: "denied" });
  // The triggers that guard a card refuse to widen a level again.
  await admin.query("set session_replication_role=replica");
  const change = (sql: string) =>
    admin.query(`update weft.plugins set manifest=${sql} where plugin_id=$1`, [PLUGIN]);
  try {
    // No package check can bring these cards here. The database does not trust that.
    for (const access of ["owner", "plugin.reserved"]) {
      await change(`jsonb_set(manifest,'{data,companySchemas,panels.stock,access}','"${access}"')`);
      // An owner may read the type elsewhere, and still not through the operation.
      expect((await listed()).status, access).toBe("denied");
    }
    await admin.query("update weft.plugins set manifest=$2 where plugin_id=$1", [PLUGIN, stored]);
    expect(await listed()).toMatchObject({ status: "ok" });
    // Four names are the most that the owner is shown. A longer or unreadable list opens nothing.
    const named = (reads: unknown) =>
      change(
        `jsonb_set(manifest,'{actions,0,interactive,reads}','${JSON.stringify(reads)}'::jsonb)`,
      );
    const four = ["panels.stock", "panels.private", "panels.reserved", "panels.shared"];
    await named(four);
    expect(await listed()).toMatchObject({ status: "ok" });
    for (const reads of [[...four, "panels.more"], "panels.stock", { "panels.stock": 1 }]) {
      await named(reads);
      expect((await listed()).status, JSON.stringify(reads)).toBe("denied");
      await within(id, "panels.price@1", async (target, token) => {
        expect(await checkInteractive(business, target, token, await liveCheck())).toBe("denied");
      });
    }
    // The operation names a type of linked records.
    await change(`jsonb_set(manifest,'{actions,0,interactive,reads}','["panels.shared"]')`);
    await outside(id, "panels.shared", "linked-named", "linked", [id]);
    const { rows } = await admin.query(
      `select t as type,weft.interactive_scope(p.manifest,jsonb_build_object('reads',
           jsonb_build_array('panels.stock','panels.shared')),t) as scope
         from weft.plugins p,unnest(array['panels.stock','panels.shared']) t where p.plugin_id=$1`,
      [PLUGIN],
    );
    expect(rows).toEqual([
      { type: "panels.stock", scope: "company" },
      { type: "panels.shared", scope: null },
    ]);
    expect(await listed("panels.shared")).toEqual({ status: "denied" });
    await within(id, "panels.price@1", async (target, token) => {
      expect(
        await readPluginRecord(business, target, token, "panels.shared", "linked-named", ["value"]),
      ).toEqual({ status: "denied" });
    });
  } finally {
    await admin.query("update weft.plugins set manifest=$2 where plugin_id=$1", [PLUGIN, stored]);
    await admin.query("reset session_replication_role");
  }
});

// A record that the job read, and what may happen to it before the answer leaves.
const endings: Record<string, (id: string, other: string) => Promise<unknown>> = {
  "becomes shared": (id, other) => share("own", id, other),
  "is removed": () =>
    admin.query("delete from weft.plugin_data where record_key='own' and resource=$1", [
      "panels.estimate",
    ]),
  "is replaced under the same key": (id) => replace("panels.estimate", "own", "theirs", id),
  "is stopped by an erasure": async (id) =>
    admin.query(
      `insert into weft.purpose_erasures(company_id,subject_id,plugin,plugin_name,purpose,source,status)
       values($1,$2,$3,$4,'archive','owner','queued')`,
      [company, id, await installation(), PLUGIN],
    ),
  "was a catalogue record that is removed": () =>
    admin.query("delete from weft.plugin_company_records where record_key='oak' and resource=$1", [
      "panels.stock",
    ]),
};
const share = async (recordKey: string, id: string, other: string, client: pg.Client = admin) => {
  const { rowCount } = await client.query(
    `insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
     select d.company_id,'plugin',d.id,$3,'plugin','Estimate',false from weft.plugin_data d
     where d.contact_id=$2 and d.record_key=$1`,
    [recordKey, id, other],
  );
  expect(rowCount).toBe(1);
};
/** Another record takes the key of this one, as after an import. */
async function replace(resource: string, recordKey: string, value: string, contactId?: string) {
  const table = contactId ? "plugin_data" : "plugin_company_records";
  await admin.query(
    `do $$ declare old jsonb; begin
       delete from weft.${table} d where resource='${resource}' and record_key='${recordKey}'
         and to_jsonb(d)->>'contact_id' is not distinct from ${contactId ? `'${contactId}'` : "null"}
         returning to_jsonb(d) into strict old;
       insert into weft.${table} select * from jsonb_populate_record(null::weft.${table},
         old||jsonb_build_object('id',gen_random_uuid(),'value','${value}'));
     end $$`,
  );
}
const readsBoth = async (_input: unknown, rpc: Rpc) => {
  const own = await rpc("records.read", {
    resource: "panels.estimate",
    recordId: "own",
    fields: ["value"],
  });
  const stock = await rpc("records.list", { resource: "panels.stock", fields: ["value"] });
  // The ids are for the host alone.
  expect([own, stock]).toMatchObject([
    { ok: true, result: { value: "mine" } },
    { ok: true, result: { items: [{ value: "beam" }], nextCursor: null } },
  ]);
  expect(JSON.stringify([own, stock])).not.toMatch(/"ids"|record_key/);
};

it.each(
  Object.keys(endings).flatMap((name) =>
    (["read", "write"] as const).map((kind) => [name, kind] as const),
  ),
)("gives no answer from a record that %s after the job of a %s read it", async (name, kind) => {
  const id = await contact();
  const other = await contact("Bruno Verdi");
  await outside(id, "panels.estimate", "own", "mine");
  await admin.query("delete from weft.plugin_company_records where resource='panels.stock'");
  await catalogue("panels.stock", "oak", "beam");
  stage.plugin = async (input, rpc) => {
    await readsBoth(input, rpc);
    // What it read goes to the answer, and to another record of the same contact.
    if (kind === "write") await saving({ values: { width: 1 } }, rpc);
    return { text: "mine beam" };
  };
  stage.after = async () => {
    stage.after = async () => {};
    await endings[name]?.(id, other);
  };
  try {
    expect(await call(id, kind === "read" ? price : {})).toEqual({ status: "permission_lost" });
    expect(ran).toBe(1);
    expect((await rows(id)).filter((r) => r.record_key !== "own")).toEqual([]);
    expect(await receipts(id)).toEqual([]);
  } finally {
    await admin.query("delete from weft.purpose_erasures where purpose='archive'");
    await admin.query("delete from weft.plugin_data where contact_id=$1", [id]);
  }
});

it("waits for the change of a record in another connection, and then gives no answer", async () => {
  const id = await contact();
  const other = await contact("Bruno Verdi");
  await outside(id, "panels.estimate", "own", "mine");
  const second = await db.connect("admin");
  try {
    stage.plugin = async (input, rpc) => {
      await rpc("records.read", {
        resource: "panels.estimate",
        recordId: "own",
        fields: ["value"],
      });
      return saving({ values: { width: 1, ...input.values } }, rpc);
    };
    stage.after = async () => {
      stage.after = async () => {};
      await second.query("begin");
      await second.query("select weft.lock_team($1)", [company]);
      await share("own", id, other, second);
    };
    const lost = call(id);
    expect(await blocked()).toContain("interactive_check");
    await second.query("commit");
    expect(await lost).toEqual({ status: "permission_lost" });
    expect(await receipts(id)).toEqual([]);
  } finally {
    await second.end();
  }
});

it("gives no answer from a record that a separation made shared", async () => {
  const [id, absorbed] = [await contact("Elena Blu"), await contact("Elena Blu")];
  await outside(id, "panels.estimate", "own", "mine", [id, absorbed]);
  await mergeContacts(business, company, owner, id, absorbed);
  let answer: RpcResponse | undefined;
  stage.plugin = async (_input, rpc) => {
    answer = await rpc("records.read", {
      resource: "panels.estimate",
      recordId: "own",
      fields: ["value"],
    });
    return { text: "mine" };
  };
  expect((await call(id, price)).status).toBe("ok");
  expect(answer).toMatchObject({ ok: true, result: { value: "mine" } });
  stage.after = async () => {
    stage.after = async () => {};
    await unmergeContacts(business, company, owner, id, absorbed);
  };
  expect(await call(id, price)).toEqual({ status: "permission_lost" });
});

it("does not mind that a record it read has another value now", async () => {
  const id = await contact();
  await outside(id, "panels.estimate", "own", "mine");
  await catalogue("panels.stock", "oak", "beam");
  stage.plugin = async (_input, rpc) => {
    await rpc("records.read", { resource: "panels.estimate", recordId: "own", fields: ["value"] });
    await rpc("records.list", { resource: "panels.stock", fields: ["value"] });
    return { text: "mine" };
  };
  stage.after = async () => {
    stage.after = async () => {};
    for (const table of ["plugin_data", "plugin_company_records"])
      await admin.query(
        `update weft.${table} set value='"new"',version=version+1 where record_key in ('own','oak')`,
      );
  };
  expect(await call(id)).toEqual({ status: "ok", output: { text: "mine" } });
});

it("proves again the type of a record that was read", async () => {
  const id = await contact();
  await outside(id, "panels.estimate", "own", "mine");
  await catalogue("panels.stock", "oak", "beam");
  const stored = (await liveCheck()).manifest;
  const ids = async (sql: string, values: unknown[] = []) =>
    (await admin.query<{ id: string }>(sql, values)).rows.map((r) => r.id);
  const own = await ids("select id from weft.plugin_data where contact_id=$1", [id]);
  const oak = await ids(
    "select id from weft.plugin_company_records where resource='panels.stock' and record_key='oak'",
  );
  // The card of the moment is the one that the check names, so only the type can refuse.
  const check = (read: string[]) =>
    within(id, "panels.price@1", async (target, token) =>
      checkInteractive(business, target, token, await liveCheck(), { read }),
    );
  const change = (sql: string) =>
    admin.query(`update weft.plugins set manifest=${sql} where plugin_id=$1`, [PLUGIN]);
  expect(await check([...own, ...oak])).toBe("ready");
  expect(await check([...own, ...own])).toBe("ready");
  expect(await check([...own, randomUUID()])).toBe("denied");
  await admin.query("set session_replication_role=replica");
  try {
    await change(`jsonb_set(manifest,'{data,adds,recordTypes}','["panels.health"]')`);
    expect(await check(own)).toBe("denied");
    expect(await check(oak)).toBe("ready");
    await admin.query("update weft.plugins set manifest=$2 where plugin_id=$1", [PLUGIN, stored]);
    await change(`manifest#-'{actions,0,interactive,reads}'`);
    expect(await check(oak)).toBe("denied");
    expect(await check(own)).toBe("ready");
  } finally {
    await admin.query("update weft.plugins set manifest=$2 where plugin_id=$1", [PLUGIN, stored]);
    await admin.query("reset session_replication_role");
  }
});

/** While `held` is set, the ordinary reads wait after they found their rows. */
const HOLD = 4243;
async function pausedReads(use: () => Promise<void>) {
  const ordinary = {
    plugin_record_read: "bytea,text,uuid,text,text,text[]",
    plugin_record_list: "bytea,text,uuid,text,text[],integer,text",
  };
  for (const [name, types] of Object.entries(ordinary)) {
    const values = types.split(",").map((_, n) => `$${n + 1}`);
    await admin.query(`alter function weft.${name}(${types}) rename to fixture_${name};
      create function weft.${name}(${types}) returns jsonb language plpgsql volatile as $$
      declare answer jsonb;
      begin
        answer := weft.fixture_${name}(${values});
        perform pg_advisory_xact_lock(${HOLD});
        return answer;
      end $$`);
  }
  try {
    await use();
  } finally {
    await admin.query("select pg_advisory_unlock_all()");
    for (const [name, types] of Object.entries(ordinary))
      await admin.query(`drop function weft.${name}(${types});
        alter function weft.fixture_${name}(${types}) rename to ${name}`);
  }
}

it.each(
  (["read", "list"] as const).flatMap((method) =>
    (["a record of the contact", "a catalogue"] as const).flatMap((kind) =>
      (["read", "write"] as const).map((operation) => [method, kind, operation] as const),
    ),
  ),
)(
  "names the row that it answers with: %s of %s that is replaced meanwhile, for a %s",
  async (method, kind, operation) => {
    const id = await contact();
    const own = kind === "a record of the contact";
    const [resource, key] = own ? ["panels.estimate", "own"] : ["panels.stock", "oak"];
    await admin.query("delete from weft.plugin_data where record_key='own'");
    await admin.query("delete from weft.plugin_company_records where resource='panels.stock'");
    if (own) await outside(id, resource, key, "gone");
    else await catalogue(resource, key, "gone");
    await pausedReads(async () => {
      stage.plugin = async (_input, rpc) => {
        await admin.query("select pg_advisory_lock($1)", [HOLD]);
        const reading =
          method === "read"
            ? rpc("records.read", { resource, recordId: key, fields: ["value"] })
            : rpc("records.list", { resource, fields: ["value"] });
        expect(await blocked()).toContain(`interactive_record_${method}`);
        await replace(resource, key, "present", own ? id : undefined);
        await admin.query("select pg_advisory_unlock($1)", [HOLD]);
        const reply = await reading;
        if (!reply.ok) throw new Error(reply.error.code);
        const found = reply.result as { value: string; items: { value: string }[] };
        const value = method === "read" ? found.value : found.items[0]?.value;
        if (operation === "write") await saving({ values: { width: 1, value } }, rpc);
        return { text: value };
      };
      // The id that the last check proves belongs to this value, so the row that is gone
      // cannot leave under the id of the other one.
      expect(await call(id, operation === "read" ? price : {})).toEqual({
        status: "ok",
        output: { text: "present" },
      });
      if (operation === "write")
        expect((await rows(id)).find((r) => r.record_key === "latest")?.value).toMatchObject({
          value: "present",
        });
    });
  },
);

// Two rights that never held together: one ends in the moment that the other begins.
const exchanges = {
  "the consent": {
    read: "panels.look@1",
    write: "panels.fit@1",
    async before(id: string) {
      await consent(id, "yes");
      await outside(id, "panels.estimate", "own", "mine");
    },
    job: (rpc: Rpc) =>
      rpc("records.read", { resource: "panels.estimate", recordId: "own", fields: ["value"] }),
    lose: (id: string, other: string) => share("own", id, other),
    async exchange(id: string, other: string) {
      await consent(id, "no");
      await admin.query("delete from weft.record_subjects where subject_id=$1", [other]);
    },
    status: "consent_missing",
  },
  "the place of the person": {
    read: "panels.price@1",
    write: "panels.save@1",
    before: () => catalogue("panels.stock", "oak", "beam"),
    job: (rpc: Rpc) =>
      rpc("records.read", { resource: "panels.stock", recordId: "oak", fields: ["value"] }),
    lose: () =>
      admin.query(
        `create table weft.fixture_oak as select * from weft.plugin_company_records where record_key='oak';
         delete from weft.plugin_company_records where record_key='oak'`,
      ),
    async exchange() {
      await setPersonSites(business, company, owner, seller.id, []);
      await admin.query("insert into weft.plugin_company_records select * from weft.fixture_oak");
    },
    status: "permission_lost",
  },
};
it.each(
  Object.entries(exchanges).flatMap(([name, exchange]) =>
    (["read", "write"] as const).map((kind) => [name, kind, exchange] as const),
  ),
)("weighs %s and the records of a %s at one moment", async (_name, kind, exchange) => {
  // On a slow machine the host reaches its own short limits first and answers `failed`, which decides
  // nothing: the same exchange starts again with another contact.
  let status = "failed";
  while (status === "failed") status = await atOneMoment(kind, exchange);
  // Whether the change that waited has ended when a save asks for the reason is a matter of luck.
  expect(["permission_lost", exchange.status]).toContain(status);
});
async function atOneMoment(
  kind: "read" | "write",
  exchange: (typeof exchanges)[keyof typeof exchanges],
): Promise<string> {
  const id = await contact();
  const other = await contact("Bruno Verdi");
  await admin.query("delete from weft.plugin_data where record_key='own'");
  await exchange.before(id);
  // The last check waits where it closes its first look at the call.
  await admin.query(`create function weft.fixture_hold() returns trigger language plpgsql as $$
    begin perform pg_advisory_xact_lock(${HOLD}); return new; end $$;
    create trigger fixture_hold before update on weft.plugin_contexts for each row
      when (old.call_xact is not null and new.call_xact is null) execute function weft.fixture_hold()`);
  try {
    stage.plugin = async (_input, rpc) => {
      expect(await exchange.job(rpc)).toMatchObject({ ok: true });
      return { text: "mine" };
    };
    stage.after = async () => {
      stage.after = async () => {};
      await exchange.lose(id, other);
      await admin.query("select pg_advisory_lock($1)", [HOLD]);
    };
    const answer = call(id, {
      operation: exchange[kind],
      ...(kind === "read" && { key: undefined }),
    });
    const waiting = await blocked(answer);
    if (waiting === undefined) {
      const { status } = await answer;
      expect(status, "an answer before the exchange").toBe("failed");
      return status;
    }
    expect(waiting).toContain("interactive_check");
    // A call that saves holds the company, so the change itself has to wait for it.
    let changed = false;
    const change = exchange.exchange(id, other).then(() => {
      changed = true;
    });
    if (kind === "read") await change;
    else await new Promise((resolve) => setTimeout(resolve, 100));
    expect(changed).toBe(kind === "read");
    await admin.query("select pg_advisory_unlock($1)", [HOLD]);
    const { status } = await answer;
    await change;
    expect(await receipts(id)).toEqual([]);
    return status;
  } finally {
    await admin.query("select pg_advisory_unlock_all()");
    await admin.query(`drop function if exists weft.fixture_hold() cascade;
      drop table if exists weft.fixture_oak`);
    await setPersonSites(business, company, owner, seller.id, [site]);
  }
}

it("weighs the right on the person again beside the records, not only before them", async () => {
  const id = await contact();
  await catalogue("panels.stock", "oak", "beam");
  const [live] = (
    await admin.query<{ sql: string }>(
      "select pg_get_functiondef('weft.interactive_live'::regproc) as sql",
    )
  ).rows as [{ sql: string }];
  const found = "if found then";
  expect(live.sql.split(found)).toHaveLength(2);
  // The last check waits between its first look at the person and the query that decides.
  await admin.query(
    live.sql.replace(found, `${found} perform pg_advisory_xact_lock_shared(${HOLD});`),
  );
  try {
    stage.plugin = async (_input, rpc) => {
      expect(
        await rpc("records.read", { resource: "panels.stock", recordId: "oak", fields: ["value"] }),
      ).toMatchObject({ ok: true });
      return { text: "beam" };
    };
    stage.after = async () => {
      stage.after = async () => {};
      await admin.query("select pg_advisory_lock($1)", [HOLD]);
    };
    const answer = call(id, price);
    expect(await blocked()).toContain("interactive_check");
    await setPersonSites(business, company, owner, seller.id, []);
    await admin.query("select pg_advisory_unlock($1)", [HOLD]);
    expect(await answer).toEqual({ status: "permission_lost" });
  } finally {
    await admin.query("select pg_advisory_unlock_all()");
    await admin.query(live.sql);
    await setPersonSites(business, company, owner, seller.id, [site]);
  }
});

it("pages the records of a call exactly like the ordinary list", async () => {
  const id = await contact();
  // Four of the first values do not fit in one page of 48 KiB. The last ones fit together.
  for (const [n, size] of [13_000, 13_000, 13_000, 13_000, 9, 9, 9].entries())
    await outside(id, "panels.estimate", `page-${n}`, "x".repeat(size));
  const pages = async (target: PluginContextTarget, token: string, limit: number) => {
    const all: unknown[] = [];
    let cursor: string | null | undefined;
    do {
      const page = await listPluginRecords(business, target, token, {
        resource: "panels.estimate",
        fields: ["record_key", "value", "version"],
        limit,
        ...(cursor && { cursor }),
      });
      if (page.status !== "ok") throw new Error(page.status);
      cursor = page.nextCursor;
      all.push([page.items, cursor]);
      if (page.ids) expect(page.ids).toHaveLength(page.items.length);
    } while (cursor);
    return all;
  };
  for (const limit of [2, 6, 7, 50]) {
    const [interactive, ordinary] = [
      await within(id, "panels.price@1", (target, token) => pages(target, token, limit)),
      await within(id, undefined, (target, token) => pages(target, token, limit)),
    ];
    expect(interactive, `limit ${limit}`).toEqual(ordinary);
    expect(interactive.length, `limit ${limit}`).toBeGreaterThan(1);
  }
  // A value that fits its column can be longer than a page as text. It makes a page of its own.
  await admin.query("update weft.plugin_data set value=$1 where record_key='page-0'", [
    JSON.stringify("\u0001".repeat(10_000)),
  ]);
  const first = await within(id, "panels.price@1", (target, token) => pages(target, token, 50));
  expect((first[0] as [unknown[]])[0]).toHaveLength(1);
});

it("takes for a page only the records of its own scope, type and key", async () => {
  const [id, other] = [await contact(), await contact()];
  await outside(id, "panels.estimate", "scope-a", "first");
  await outside(id, "panels.estimate", "scope-b", "second");
  await outside(id, "panels.health", "scope-c", "another type");
  await outside(other, "panels.estimate", "scope-d", "another contact");
  const plugin = await installation();
  // Rows that no card allows today, as an older card could have left them.
  const left = (resource: string, key: string, whole: boolean) =>
    admin.query(
      `insert into weft.plugin_company_records(company_id,plugin,resource,record_key,label,value,company_scoped)
       values($1,$2,$3,$4,$4,'"company"',$5)`,
      [company, plugin, resource, key, whole],
    );
  await left("panels.estimate", "scope-e", true);
  await left("panels.stock", "scope-f", true);
  await left("panels.stock", "scope-g", false);
  // And rows of another plugin and of another company, without the keys that forbid them.
  await admin.query("set session_replication_role=replica");
  for (const [n, [tenant, owned]] of [
    [company, randomUUID()],
    [randomUUID(), plugin],
  ].entries()) {
    const values = [tenant, owned, `scope-x${n}`];
    await admin.query(
      `insert into weft.plugin_company_records(company_id,plugin,resource,record_key,label,value,company_scoped)
       values($1,$2,'panels.stock',$3,$3,'1',true)`,
      values,
    );
    await admin.query(
      `insert into weft.plugin_data(company_id,plugin,contact_id,resource,record_key,label,value)
       values($1,$2,$4,'panels.estimate',$3,$3,'1')`,
      [...values, id],
    );
  }
  await admin.query("reset session_replication_role");
  // The administrator has no row policy, so the statement alone decides. It asks for a live session.
  const root = new pg.Pool({ connectionString: db.adminUrl, max: 1 });
  const page = async (target: string, resource: string, key: string | null = null) =>
    (
      await asViewer(root, company, seller, (client) =>
        client.query<{ page: { items: { record_key: string }[]; ids: string[] } }>(
          `select weft.interactive_page(jsonb_populate_record(null::weft.plugin_contexts,
          jsonb_build_object('company_id',$1::uuid,'target',$2::uuid,'call_target',$3::uuid,'call_linked',false,
            'person',$7::uuid)),
          $4,$5,array['record_key'],$6,null,50) as page`,
          [company, id, target, PLUGIN, resource, key, seller.id],
        ),
      )
    ).rows[0]?.page.items
      .map((item) => item.record_key)
      .filter((name) => name.startsWith("scope-"));
  try {
    expect(await page(id, "panels.estimate")).toEqual(["scope-a", "scope-b"]);
    expect(await page(company, "panels.stock")).toEqual(["scope-f"]);
    expect(await page(id, "panels.estimate", "scope-b")).toEqual(["scope-b"]);
    expect(await page(id, "panels.estimate", "scope-d")).toEqual([]);
    expect(await page(id, "panels.estimate", "scope-c")).toEqual([]);
    // And a read answers with the record that it asked for, not with the first one.
    await within(id, "panels.price@1", async (target, token) => {
      const read = (key: string) =>
        readPluginRecord(business, target, token, "panels.estimate", key, ["record_key", "value"]);
      expect(await read("scope-b")).toMatchObject({
        status: "ok",
        record: { record_key: "scope-b", value: "second" },
      });
      expect(await read("scope-c")).toMatchObject({ status: "missing" });
    });
  } finally {
    await root.end();
    await admin.query("set session_replication_role=replica");
    for (const table of ["plugin_company_records", "plugin_data"])
      await admin.query(`delete from weft.${table} where record_key like 'scope-%'`);
    await admin.query("reset session_replication_role");
  }
});

it("keeps the plugin as it is until a read or an answer about the consent ends", async () => {
  const id = await contact();
  await consent(id, "yes");
  await outside(id, "panels.estimate", "own", "mine");
  const parts = {
    "interactive_record_list($1,$2,$3,'panels.estimate',array['value'],5,null)": "panels.look@1",
    "interactive_record_read($1,$2,$3,'panels.estimate','own',array['value'])": "panels.look@1",
    "interactive_consent($1,$2,$3,$3,'suggestions')": "panels.look@1",
  };
  const other = await db.connect("admin");
  try {
    await other.query("set lock_timeout='100ms'");
    // An upgrade writes this row. It would change the rules between two steps of one call.
    const upgrade = () =>
      other.query("update weft.plugins set state=state where plugin_id=$1", [PLUGIN]);
    await expect(upgrade()).resolves.toBeDefined();
    for (const [part, operation] of Object.entries(parts))
      await within(id, operation, async (target, token) => {
        await asViewer(business, company, target.actor, async (client) => {
          const { rows } = await client.query<{ answer: unknown }>(
            `select weft.${part} as answer`,
            [createHash("sha256").update(token).digest(), PLUGIN, id],
          );
          expect(JSON.stringify(rows[0]?.answer), part).toMatch(/mine|yes/);
          await expect(upgrade(), part).rejects.toMatchObject({ code: "55P03" });
        });
      });
    await expect(upgrade()).resolves.toBeDefined();
  } finally {
    await other.end();
  }
});

it("weighs the rights of a call with stable functions alone, which share one snapshot", async () => {
  const reached = await admin.query<{ name: string; volatility: string }>(
    `with recursive source as (
       select p.oid,p.proname,p.provolatile,p.prosrc from pg_proc p
         where p.pronamespace in ('weft'::regnamespace,'weft_auth'::regnamespace)
     ), walk as (
       select s.* from source s where s.proname in ('consent_live','interactive_readable','plugin_context_for')
         or exists(select from pg_policies l where l.schemaname='weft' and l.cmd in ('ALL','SELECT')
           and l.tablename in ('plugin_data','plugin_company_records','plugins','plugin_contexts','contacts','record_subjects')
           and l.qual ~ ('[.]'||s.proname||'[(]'))
       union
       select s.* from walk w join source s on w.prosrc ~ ('[.]'||s.proname||'[(]')
     ) select proname as name,provolatile as volatility from walk order by 1`,
  );
  const names = reached.rows.map(({ name }) => name);
  expect(names).toEqual(
    expect.arrayContaining(["consent_status", "interactive_scope", "subjects_visible"]),
  );
  expect(reached.rows.filter(({ volatility }) => volatility === "v")).toEqual([]);
});

it("stops at a bounded number of records, before the plugin sees one more", async () => {
  const id = await contact();
  await admin.query(
    `insert into weft.plugin_company_records(company_id,plugin,resource,record_key,label,value,company_scoped)
     select $1,$2,'panels.stock','bulk'||lpad(n::text,4,'0'),'B','1',true from generate_series(1,$3::int) n`,
    [company, await installation(), MAX_INTERACTIVE_READ + 60],
  );
  try {
    const sizes: unknown[] = [];
    stage.plugin = async (_input, rpc) => {
      let cursor: unknown = "bulk0000";
      for (let n = 0; n <= MAX_INTERACTIVE_READ / 50; n++) {
        const page = await rpc("records.list", {
          resource: "panels.stock",
          fields: ["value"],
          limit: 50,
          cursor,
        });
        const result = page.ok && (page.result as { items: unknown[]; nextCursor: unknown });
        sizes.push(result ? result.items.length : !page.ok && page.error.code);
        if (result) cursor = result.nextCursor;
      }
      // Records that the call already read are not counted twice.
      const again = await rpc("records.read", {
        resource: "panels.stock",
        recordId: "bulk0001",
        fields: ["value"],
      });
      sizes.push(again.ok);
      return {};
    };
    expect(await call(id, price)).toEqual({ status: "ok", output: {} });
    expect(sizes).toEqual([
      ...Array.from({ length: MAX_INTERACTIVE_READ / 50 }, () => 50),
      "budget_exceeded",
      true,
    ]);
    // The database keeps the same limit for itself.
    const all = (
      await admin.query(
        "select id from weft.plugin_company_records where record_key like 'bulk%' order by record_key",
      )
    ).rows.map((r) => r.id);
    await within(id, "panels.price@1", async (target, token) => {
      const check = await liveCheck();
      const most = all.slice(0, MAX_INTERACTIVE_READ);
      expect(await checkInteractive(business, target, token, check, { read: most })).toBe("ready");
      expect(
        await checkInteractive(business, target, token, check, {
          read: all.slice(0, MAX_INTERACTIVE_READ + 1),
        }),
      ).toBe("denied");
    });
  } finally {
    await admin.query("delete from weft.plugin_company_records where record_key like 'bulk%'");
  }
});

/**
 * Wait until a connection waits for a lock that `holder` keeps, and give its query. Undefined when
 * `answer` came first, so nobody will wait any more.
 */
async function blocked(): Promise<string>;
async function blocked(answer: Promise<unknown>): Promise<string | undefined>;
async function blocked(answer?: Promise<unknown>): Promise<string | undefined> {
  let ended = false;
  const end = () => {
    ended = true;
  };
  answer?.then(end, end);
  for (const last = Date.now() + 20_000; Date.now() < last; ) {
    if (ended) return undefined;
    const waiting = await admin.query<{ query: string }>(
      `select query from pg_stat_activity where datname=current_database()
       and wait_event_type='Lock' and cardinality(pg_blocking_pids(pid))>0`,
    );
    if (waiting.rows[0]) return waiting.rows[0].query;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Nobody waits");
}

it("orders the end of a session and the save of a call, at the last point before the commit", async () => {
  const other = await db.connect("admin");
  try {
    await admin.query(`create function weft.fixture_hold() returns trigger language plpgsql as $$
      begin perform pg_advisory_xact_lock(4242); return new; end $$;
      create trigger fixture_hold before insert on weft.plugin_data
        for each row execute function weft.fixture_hold()`);
    stage.plugin = saving;
    // The call has checked everything and writes. The session ends in another connection.
    const first = await contact();
    const visitor = await actor(seller.id);
    const end = (client: pg.Client, session: string) =>
      client.query("delete from weft_auth.sessions where token=$1", [session]);
    await admin.query("select pg_advisory_lock(4242)");
    const saved = call(first, {}, visitor);
    expect(await blocked()).toContain("interactive_record_write");
    let ended = false;
    const revoked = end(other, visitor.credential.session).then(() => {
      ended = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(ended, "the session ends only after the commit").toBe(false);
    expect(await rows(first)).toEqual([]);
    await admin.query("select pg_advisory_unlock(4242)");
    expect((await saved).status).toBe("ok");
    await revoked;
    expect(await rows(first)).toHaveLength(1);
    // The same key right after: the session is gone, so not even `already_saved` leaves.
    const [receipt] = await receipts(first);
    expect(await call(first, { key: receipt.key }, visitor)).toEqual({ status: "permission_lost" });

    // The session ends first and commits while the save waits for it.
    const second = await contact();
    const guest = await actor(seller.id);
    stage.after = async () => {
      stage.after = async () => {};
      await other.query("begin");
      await end(other, guest.credential.session);
    };
    const lost = call(second, {}, guest);
    expect(await blocked()).toContain("interactive_check");
    await other.query("commit");
    expect(await lost).toEqual({ status: "permission_lost" });
    expect(await rows(second)).toEqual([]);
    expect(await receipts(second)).toEqual([]);

    // The same while a repeated call is about to be told that it was saved.
    const third = await contact();
    const reader = await actor(seller.id);
    const key = randomUUID();
    expect((await call(third, { key }, reader)).status).toBe("ok");
    await other.query("begin");
    await end(other, reader.credential.session);
    const repeated = call(third, { key }, reader);
    expect(await blocked()).toContain("interactive_check");
    await other.query("commit");
    expect(await repeated).toEqual({ status: "permission_lost" });
  } finally {
    await admin.query("select pg_advisory_unlock_all()");
    await admin.query("drop function if exists weft.fixture_hold() cascade");
    await other.end();
  }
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
  expect(await call(id, { key })).toMatchObject({ status: "ok" });
});

it("lets a call that never started be sent again, and saves it once", async () => {
  const id = await contact();
  const key = randomUUID();
  stage.plugin = saving;
  stage.unstarted = "not_started";
  for (let again = 0; again < 3; again++)
    expect(await call(id, { key })).toEqual({ status: "busy" });
  stage.unstarted = undefined;
  stage.waiting = async () => {
    throw new RunnerError("not_started");
  };
  expect(await call(id, { key })).toEqual({ status: "busy" });
  stage.waiting = async () => {};
  expect(ran).toBe(0);
  expect(await rows(id)).toEqual([]);
  expect(await receipts(id)).toEqual([]);
  expect(await call(id, { key })).toMatchObject({ status: "ok" });
  // The answer of the call that saved was lost, and the page sends the key again.
  expect(await call(id, { key })).toEqual({ status: "already_saved" });
  expect(ran).toBe(1);
  expect(await rows(id)).toHaveLength(1);
  expect(await receipts(id)).toHaveLength(1);
});

it("answers busy when the launcher kept a start that was sent, and saves the key once", async () => {
  const id = await contact();
  const key = randomUUID();
  // The host sent the start, and the launcher closed before it reached the plugin.
  stage.plugin = async () => {
    throw new RunnerError("not_started");
  };
  expect(await call(id, { key })).toEqual({ status: "busy" });
  expect(await rows(id)).toEqual([]);
  stage.plugin = saving;
  expect(await call(id, { key })).toMatchObject({ status: "ok" });
  expect(await call(id, { key })).toEqual({ status: "already_saved" });
  expect(await rows(id)).toHaveLength(1);
  expect(await receipts(id)).toHaveLength(1);
});

it("answers failed for a plugin that started and broke, and saves nothing twice", async () => {
  const id = await contact();
  const key = randomUUID();
  const broken = ["plugin_exited", "memory_limit", "runtime_failed", "launcher_timeout"];
  for (const code of broken) {
    stage.plugin = async (input, rpc) => {
      // The write is staged, and then the plugin breaks.
      await saving(input, rpc);
      throw new RunnerError(code);
    };
    expect(await call(id, { key }), code).toEqual({ status: "failed" });
    expect(await rows(id), code).toEqual([]);
    expect(await receipts(id), code).toEqual([]);
  }
  stage.plugin = saving;
  expect(await call(id, { key })).toMatchObject({ status: "ok" });
  expect(await call(id, { key })).toEqual({ status: "already_saved" });
  expect(ran).toBe(broken.length + 1);
  expect(await rows(id)).toHaveLength(1);
  expect(await receipts(id)).toHaveLength(1);
});

it("never answers busy after the plugin started, and saves nothing twice", async () => {
  const id = await contact();
  const key = randomUUID();
  stage.plugin = saving;
  const holder = await db.connect("admin");
  // The plugin ended well, and then the database is too slow to save.
  stage.after = async () => {
    stage.after = async () => {};
    await holder.query("begin");
    await holder.query("lock table weft.interactive_receipts in access exclusive mode");
  };
  expect(await call(id, { key })).toEqual({ status: "failed" });
  await holder.query("rollback");
  expect(ran).toBe(1);
  expect(await rows(id)).toEqual([]);
  expect(await receipts(id)).toEqual([]);
  // The same lock before the start is still a call that can be sent again.
  await holder.query("begin");
  await holder.query("lock table weft.interactive_receipts in access exclusive mode");
  expect(await call(id, { key })).toEqual({ status: "busy" });
  await holder.query("rollback");
  expect(ran).toBe(1);
  expect(await call(id, { key })).toMatchObject({ status: "ok" });
  expect(await call(id, { key })).toEqual({ status: "already_saved" });
  expect(await rows(id)).toHaveLength(1);
  expect(await receipts(id)).toHaveLength(1);
});

it("answers unavailable when the runner could not start or clean up, and logs why", async () => {
  const id = await contact();
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const code of ["runner_unavailable", "cleanup_failed", "barrier_unavailable"]) {
      stage.unstarted = code;
      expect(await call(id), code).toEqual({ status: "unavailable" });
      expect(log.mock.lastCall?.join(" ")).toBe(
        `weft plugin runner: interactive operation unavailable ${code}`,
      );
    }
  } finally {
    log.mockRestore();
  }
  expect(await rows(id)).toEqual([]);
});

it("says in the log why the runner is unavailable, and nothing that a launcher made up", async () => {
  const id = await contact();
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const lines: string[] = [];
  const known = [
    "barrier_report_failed",
    "barrier_report_mismatch",
    "barrier_report_missing",
    "barrier_report_stale",
    "barrier_report_tampered",
    "barrier_unavailable",
    "cleanup_failed",
    "invalid_artefact",
    "invalid_launch_request",
    "invalid_limits",
    "invalid_runtime_image",
    "launcher_timeout",
    "protocol",
    "runner_unavailable",
    "runtime_failed",
    "size",
    "stopped",
    "unsupported_platform",
  ];
  // It has the form of our codes, and holds the value of a setting.
  const value = "bottega_secret";
  vi.stubEnv("WEFT_AUTH_SECRET", value);
  const unknown = [value, `barrier_${value}`, "barrier_report", "secret value", ""];
  try {
    for (const code of [...known, ...unknown]) {
      stage.waiting = async () => {
        throw new RunnerError(code);
      };
      expect(await call(id, price), code).toEqual({ status: "unavailable" });
    }
    lines.push(...log.mock.calls.map((line) => line.join(" ")));
    // A queue that is full is no fault of the server.
    log.mockClear();
    stage.waiting = async () => {
      throw new RunnerError("runner_busy");
    };
    expect(await call(id, price)).toEqual({ status: "busy" });
    expect(log).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
    vi.unstubAllEnvs();
  }
  expect(lines).toEqual(
    [...known, ...unknown.map(() => "other")].map(
      (reason) => `weft plugin runner: interactive operation unavailable ${reason}`,
    ),
  );
  expect(lines.join("\n")).not.toContain(value);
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
  const write = (recordKey: string): PluginRecordWrite => ({
    op: "create",
    resource: "panels.health",
    recordKey,
    fields: { label: "Fit", value: 1 },
  });
  const card = await liveCheck();
  const save = (changed: Partial<InteractiveCheck>, writes = [write("a")]) =>
    within(id, "panels.fit@1", async (target, token) =>
      checkInteractive(
        business,
        target,
        token,
        { ...(await liveCheck(randomUUID())), ...changed },
        saves(...writes),
      ),
    );
  expect(await save({ manifest: { ...(card.manifest as object), version: "0.0.1" } })).toBe(
    "denied",
  );
  expect(await save({ once: { key: randomUUID(), input: "short" } })).toBe("denied");
  expect(await save({}, [{ ...write("a"), recordKey: "A B" }])).toBe("invalid");
  expect(await rows(id)).toEqual([]);
  expect(await receipts(id)).toEqual([]);
  expect(await save({})).toBe("ready");
  await consent(id, "no");
  // A withdrawal erases the records of the purpose. A call that comes after adds none.
  const left = await rows(id);
  expect(await save({}, [write("b")])).toBe("consent_missing");
  expect(await save({}, [])).toBe("consent_missing");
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
  const { withDocument, workshopFiles } = await import("../../../../examples/workshop/package.ts");
  const directory = join(import.meta.dirname, "../../../../examples/workshop");
  const raw = JSON.stringify(
    createPrivatePluginPackage({
      companyId: company,
      files: withDocument(workshopFiles(directory), directory),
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
  });
  expect(await estimate(70)).toEqual({
    status: "ok",
    output: { millimetres: 1400, previous: 1200 },
  });
  expect(await estimate(60, key)).toEqual({ status: "already_saved" });

  // Steps of one visit, in a company type with people.
  const step = (contactId: string, height: number) =>
    call(contactId, {
      pluginId: "com.example.workshop",
      operation: "workshop.fit@1",
      input: { visit: "visit-0001", height },
    });
  expect(await step(id, 90)).toEqual({ status: "ok", output: { number: 1 } });
  expect(await step(id, 95)).toEqual({ status: "ok", output: { number: 2, previous: 90 } });
  // Another contact cannot take a number of this visit, and learns nothing of its steps.
  expect(await step(await contact("Bruno Verdi"), 70)).toEqual({ status: "conflict" });
  const steps = await admin.query(
    `select d.record_key,d.value,s.subject_id from weft.plugin_company_records d
      join weft.record_subjects s on s.record_id=d.id where d.resource='workshop.fitting' order by 1`,
  );
  expect(steps.rows).toEqual([
    { record_key: "visit-0001_01", value: { height: 90, by: seller.id }, subject_id: id },
    { record_key: "visit-0001_02", value: { height: 95, by: seller.id }, subject_id: id },
  ]);

  // What the page asks after that answer: the present state, for this contact alone.
  const latest = (contactId: string) =>
    call(contactId, {
      pluginId: "com.example.workshop",
      operation: "workshop.latest@1",
      input: {},
      key: undefined,
    });
  expect(await latest(id)).toEqual({ status: "ok", output: { millimetres: 1400 } });
  expect(await latest(await contact())).toEqual({ status: "ok", output: {} });

  const plan = () =>
    call(id, {
      pluginId: "com.example.workshop",
      operation: "workshop.plan@1",
      input: { lang: "it", width: 60, pieces: 3 },
    });
  expect(await plan()).toEqual({ status: "consent_missing" });
  await consent(id, "yes", false, "com.example.workshop", "archive");
  const made = await plan();
  expect(made).toEqual({ status: "ok", output: { document: expect.any(String) } });
  const [frozen] = await opening(made);
  expect(frozen?.lang).toBe("it");
  expect(frozen?.content).toContain('"Schema dei pannelli"');
  expect(JSON.parse(frozen?.template ?? "")).toMatchObject({
    style: expect.stringContaining("article{--edge:#52606d;color:var(--weft-text-primary);"),
    theme: pluginTheme(DEFAULT_THEME, "light"),
    themeFont: (await readFile(join(FONTS, "inter-latin-wght-normal.woff2"))).toString("base64"),
    drawings: { shapes: { board: expect.any(Array) } },
    fonts: [],
  });
});

describe("a personal document", () => {
  const report = { operation: "panels.report@1" } as const;
  const tree = (text = "Fit") => ({
    lang: "en",
    body: [
      ["h1", "Report"],
      ["p", text],
    ],
  });
  const health = (rpc: Rpc, value = "health-value") =>
    rpc("records.write", {
      resource: "panels.health",
      op: "create",
      fields: { record_key: "latest", label: "Fit", value },
    });
  const listed = (contactId: string, as: WebActor = seller) =>
    asViewer(
      business,
      company,
      as,
      async (client) =>
        (await client.query("select * from weft.personal_documents_of($1)", [contactId])).rows as {
          id: string;
          title: object;
          document: string;
        }[],
    );
  /** What is really stored, whoever may read it. */
  const stored = async (...contacts: string[]) =>
    (
      await admin.query<{ id: string; content: string; template: string; version: string }>(
        "select id, content, template, version from weft.personal_documents where contact=any($1) order by created_at",
        [contacts],
      )
    ).rows;
  const agreed = async (name?: string) => {
    const id = await contact(name);
    await consent(id, "yes");
    return id;
  };
  const make = async (contactId: string, text?: string) => {
    stage.plugin = async () => tree(text);
    const answer = await call(contactId, report);
    if (answer.status !== "ok") throw new Error(answer.status);
    return String(answer.output.document);
  };

  it("is frozen with its writes and its key, once", async () => {
    const id = await agreed();
    stage.plugin = async (_input, rpc) => {
      expect((await health(rpc)).ok).toBe(true);
      return tree();
    };
    const key = randomUUID();
    const answer = await call(id, { ...report, key });
    expect(answer).toEqual({ status: "ok", output: { document: expect.any(String) } });
    expect(await call(id, { ...report, key })).toEqual({ status: "already_saved" });
    expect((await rows(id)).map((row) => row.resource)).toEqual(["panels.health"]);
    const [frozen, ...others] = await stored(id);
    expect(others).toEqual([]);
    expect(await opening(answer)).toEqual([
      {
        contact: id,
        lang: "en",
        content: JSON.stringify(tree()),
        template: JSON.stringify({
          style: "h1{color:#123456}",
          fonts: [],
          theme: pluginTheme(DEFAULT_THEME, "light"),
        }),
      },
    ]);
    expect(await listed(id)).toMatchObject([{ id: frozen?.id, title: REPORT, document: "report" }]);

    // The second one shares the style, and nobody can change either of them.
    await make(id, "Second");
    expect(new Set((await stored(id)).map((row) => row.template)).size).toBe(1);
    for (const table of ["personal_documents", "personal_document_templates"])
      await expect(admin.query(`update weft.${table} set id=id`)).rejects.toMatchObject({
        code: "42501",
      });
    const facts = await admin.query(
      `select actor_name, c.body from weft.audit_facts f join weft.audit_content c on c.fact_id=f.id
       where action_id='core.plugin.document.created' and target_id=$1`,
      [id],
    );
    expect(facts.rows).toHaveLength(2);
    expect(JSON.stringify(facts.rows)).not.toContain("Report");
  });

  /** The company takes another look. */
  const paint = async (theme: CompanyTheme) => {
    const { themeRevision } = await readAppearance(business, company, owner);
    await setCompanyTheme(business, company, owner, { ...theme, expectedRevision: themeRevision });
  };

  it("keeps the look of the company as it was, and gives the same one to the plugin", async () => {
    const id = await agreed();
    let frame: Record<string, unknown> = {};
    const look = async () => {
      stage.plugin = async (input) => {
        frame = input;
        // The look changes while the plugin works: both keep the one of the start.
        await paint({ ...PRESETS.indigo, radius: 1 });
        return tree();
      };
      const answer = await call(id, report);
      if (answer.status !== "ok") throw new Error(answer.status);
      return String(answer.output.document);
    };
    const drawn = (document: string) =>
      openPersonalDocument(business, company, seller, id, document);
    try {
      await install(
        "1.1.1",
        /^upgraded$/,
        "h1 { color: var(--weft-accent-text); }" +
          " p { font-family: var(--weft-font); border-radius: var(--weft-radius); }",
      );
      await paint(PRESETS.warm);
      // Paper is white, whatever the person chose for the screen.
      await setPersonAppearance(business, company, seller, { mode: "dark", singleKey: true });
      const first = await look();
      const warm = pluginTheme(PRESETS.warm, "light");
      expect(frame.theme).toEqual(warm);
      expect(warm).toMatchObject({ mode: "light", radius: 10, font: "nunito", textScale: 1.12 });
      expect(Object.keys(warm.colors)).toEqual([...THEME_COLORS]);
      expect(fonts).toEqual(["nunito"]);
      const kept = await drawn(first);
      expect(kept?.vars).toMatchObject({
        "--weft-accent-text": warm.colors["accent-text"],
        "--weft-radius": "10px",
        "--weft-text-scale": "1.12",
      });
      expect(kept?.fonts).toMatchObject([{ weight: "100 900", style: "normal" }]);

      // Another look changes the next document, and nothing in the first one.
      await paint(PRESETS.sober);
      const second = await look();
      expect((await drawn(second))?.vars["--weft-text-scale"]).toBe("0.92");
      expect(fonts).toEqual(["nunito", "ibm-plex-sans"]);
      expect(await drawn(first)).toEqual(kept);

      // A style that does not use the font does not carry it.
      await install("1.1.2", /^upgraded$/, "h1 { color: var(--weft-accent-text); }");
      expect((await drawn(await look()))?.fonts).toEqual([]);
      expect(fonts).toHaveLength(2);
      // Only a document has a look to keep.
      stage.plugin = async (input) => {
        frame = input as typeof frame;
        return {};
      };
      expect(await call(id, { operation: "panels.look@1", key: undefined })).toMatchObject({
        status: "ok",
      });
      expect(frame).not.toHaveProperty("theme");
    } finally {
      await paint(DEFAULT_THEME);
      await setPersonAppearance(business, company, seller, { mode: "system", singleKey: true });
      await install("1.1.3");
    }
  });

  it("starts nothing for a document when the look or the font cannot be read", async () => {
    const id = await agreed();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    stage.plugin = async () => tree();
    ran = 0;
    try {
      // The inner function: the business role holds no right on it, so its connections stay good.
      await admin.query("alter function weft.appearance_for_base() rename to appearance_away");
      expect(await call(id, report)).toEqual({ status: "unavailable" });
      await admin.query("alter function weft.appearance_away() rename to appearance_for_base");
      await install("1.1.4", /^upgraded$/, "h1 { font-family: var(--weft-font); }");
      const request = { pluginId: PLUGIN, contactId: id, ...report, input: { width: 21 } };
      const answer = await runInteractiveOperation(
        business,
        jobs,
        company,
        seller,
        { ...request, key: randomUUID(), signal: new AbortController().signal },
        { store, trust, font: () => Promise.reject(new Error("no such file")) },
      );
      expect(answer).toEqual({ status: "unavailable" });
      expect([opened, ran, await stored(id)]).toEqual([0, 0, []]);
      expect(error).toHaveBeenCalledTimes(2);
      expect((await call(id, report)).status).toBe("ok");
    } finally {
      error.mockRestore();
      await install("1.1.5");
    }
  });

  it("keeps the largest style, drawings and fonts together with the font of the company", () => {
    // PostgreSQL takes 524288 bytes for one template.
    const largest = ["geist", "ibm-plex-sans", "inter", "nunito"].map(
      (key) => statSync(join(FONTS, `${key}-latin-wght-normal.woff2`)).size,
    );
    const base64 = (bytes: number) => Math.ceil(bytes / 3) * 4;
    const theme = JSON.stringify(pluginTheme(PRESETS.sober, "light")).length;
    const all =
      MAX_STYLE_BYTES +
      MAX_DRAWINGS_BYTES +
      base64(MAX_FONT_BYTES) +
      base64(Math.max(...largest)) +
      theme;
    expect(all).toBeLessThan(524_288 - 32_768);
  });

  it("holds three names when the card asks for them, and gives them to nothing else", async () => {
    const id = await agreed("Dario Segreto");
    const {
      rows: [known],
    } = await admin.query(
      `select s.name as site, u.name as operator from weft.sites s, weft_auth.users u
       where s.id=$1 and u.id=$2`,
      [site, seller.id],
    );
    const names = { contact: "Dario Segreto", ...known };
    const signed = { operation: "panels.signed@1" } as const;
    const lines: unknown[] = [];
    const logs = (["log", "info", "warn", "error"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...line) => void lines.push(...line)),
    );
    let frame: Record<string, unknown> = {};
    stage.plugin = async (input, rpc) => {
      frame = input;
      // It cannot keep them in a record, where the page of the plugin could read them.
      expect((await health(rpc, names.contact)).ok).toBe(false);
      // A name that changes now is no reason to refuse: the document keeps the one it got.
      await admin.query("update weft.contacts set name='Dario Nuovo' where id=$1", [id]);
      const given = frame.names as typeof names;
      return tree(`${given.contact}, ${given.site}, ${given.operator}`);
    };
    const key = randomUUID();
    const answer = await call(id, { ...signed, key }).finally(() => {
      for (const log of logs) log.mockRestore();
    });
    expect(frame.names).toEqual(names);
    expect(answer).toEqual({ status: "ok", output: { document: expect.any(String) } });
    expect((await opening(answer))[0]?.content).toContain(
      `Dario Segreto, ${known.site}, ${known.operator}`,
    );
    const left = await admin.query(
      `select c.body from weft.audit_facts f join weft.audit_content c on c.fact_id=f.id
        where f.target_id=$1 and f.action_id like 'core.plugin.%'`,
      [id],
    );
    const saved = await receipts(id);
    expect([left.rows.length > 0, saved.length]).toEqual([true, 1]);
    expect(JSON.stringify([left.rows, saved, lines])).not.toContain("Dario");
    expect(await rows(id)).toEqual([]);

    // Neither another document nor any other operation gets them.
    for (const operation of ["panels.report@1", "panels.look@1", "panels.price@1"]) {
      stage.plugin = async (input) => {
        frame = input as typeof frame;
        return operation === "panels.report@1" ? tree() : {};
      };
      const key = operation === "panels.report@1" ? randomUUID() : undefined;
      expect(await call(id, { operation, key }), operation).toMatchObject({ status: "ok" });
      expect(frame.operation).toBe(operation);
      expect(frame, operation).not.toHaveProperty("names");
    }

    await consent(id, "no");
    expect(await stored(id)).toEqual([]);
    ran = 0;
    expect(await call(id, signed)).toEqual({ status: "consent_missing" });
    expect(ran).toBe(0);
  });

  /** Runs with the name of a contact, of a branch or of a person hidden from everybody's role. */
  const hiding = async (resource: string) => {
    const { rows: grants } = await admin.query<{ id: string; fields: string[] }>(
      "select * from weft.role_grants where resource=$1 and operation='read' and 'name'=any(fields)",
      [resource],
    );
    expect(grants.length).toBeGreaterThan(0);
    // A grant without a field cannot exist, so the one that had only the name goes.
    const set = async (keep: (field: string) => boolean) => {
      for (const grant of grants) {
        const fields = grant.fields.filter(keep);
        await admin.query("delete from weft.role_grants where id=$1", [grant.id]);
        if (fields.length > 0)
          await admin.query(
            "insert into weft.role_grants select * from jsonb_populate_record(null::weft.role_grants,$1)",
            [JSON.stringify({ ...grant, fields })],
          );
      }
    };
    return { hide: () => set((field) => field !== "name"), show: () => set(() => true) };
  };

  it.each(["contact", "site", "user"])(
    "starts nothing for a document whose name of the %s is hidden from the person",
    async (resource) => {
      const id = await agreed("Dario Segreto");
      const signed = { operation: "panels.signed@1" } as const;
      const { hide, show } = await hiding(resource);
      let waited = false;
      try {
        await hide();
        stage.plugin = async () => tree();
        stage.waiting = async () => {
          waited = true;
        };
        ran = 0;
        expect(await call(id, signed)).toEqual({ status: "names_hidden" });
        // Not even a place in the queue. Another document needs no name.
        expect([ran, waited]).toEqual([0, false]);
        expect((await call(id, report)).status).toBe("ok");
        await show();
        // The right goes while the call waits, and then while the plugin works.
        ran = 0;
        until("waiting", hide);
        expect(await call(id, signed)).toEqual({ status: "names_hidden" });
        expect(ran).toBe(0);
        await show();
        until("finished", hide);
        stage.plugin = async () => tree();
        expect(await call(id, signed)).toEqual({ status: "permission_lost" });
        expect(ran).toBe(1);
        expect(await stored(id)).toHaveLength(1);
      } finally {
        await show();
      }
    },
  );

  it("gives no proof and no names while a decision about the consent waits", async () => {
    const id = await agreed("Dario Segreto");
    const start = () =>
      within(id, "panels.signed@1", (target, token) => interactiveStart(business, target, token));
    const { rows: people } = await admin.query("select name from weft_auth.users where id=$1", [
      seller.id,
    ]);
    expect(await start()).toMatchObject({
      proof: { key: expect.any(String) },
      names: { contact: "Dario Segreto", operator: people[0].name },
    });
    await admin.query(
      `insert into weft.purpose_erasures(company_id,subject_id,plugin,plugin_name,purpose,source,status,reason)
       values($1,$2,$3,'x','suggestions','withdrawal','review','withdrawer_unknown')`,
      [company, id, await installation()],
    );
    try {
      expect(await start()).toEqual({ site, mergedFrom: [], proof: null });
      ran = 0;
      expect(await call(id, { operation: "panels.signed@1" })).toEqual({
        status: "consent_missing",
      });
      expect(ran).toBe(0);
    } finally {
      await admin.query("delete from weft.purpose_erasures where subject_id=$1", [id]);
    }
    expect(await start()).toMatchObject({ names: { contact: "Dario Segreto" } });
  });

  it("gives the names and the merged contacts in the same start, and compares the second ones", async () => {
    const [id, absorbed] = [await agreed("Dario Segreto"), await contact("Dario Vecchio")];
    await outside(absorbed, "panels.shared", "before-the-merge", "linked", [absorbed]);
    await mergeContacts(business, company, owner, id, absorbed);
    let frame: unknown;
    stage.plugin = async (input) => {
      frame = input;
      return tree();
    };
    const signed = { operation: "panels.signed@1" } as const;
    expect(await call(id, signed)).toMatchObject({ status: "ok" });
    expect(frame).toMatchObject({
      mergedFrom: [absorbed],
      names: { contact: "Dario Segreto" },
    });
    expect(await stored(id)).toHaveLength(1);

    // A separation while the plugin works: this document would speak of somebody else too.
    stage.after = async () => {
      stage.after = async () => {};
      await unmergeContacts(business, company, owner, id, absorbed);
    };
    expect(await call(id, signed)).toEqual({ status: "failed" });
    expect(await stored(id)).toHaveLength(1);
    expect(await call(id, signed)).toMatchObject({ status: "ok" });
    expect(frame).toMatchObject({ mergedFrom: [], names: { contact: "Dario Segreto" } });
  });

  it("reads the three names only with the right, the consent and a card that may have them", async () => {
    const id = await agreed("Dario Segreto");
    const named = async (operation: string, by: WebActor = seller) =>
      (
        await within(
          id,
          operation,
          (target, token) => interactiveStart(business, target, token),
          by,
        )
      )?.names;
    expect(await named("panels.signed@1")).toMatchObject({ contact: "Dario Segreto" });
    // The database looks at the card itself, also at one that no check of ours would accept.
    const { rows: cards } = await admin.query(
      "select id, manifest from weft.plugins where plugin_id=$1",
      [PLUGIN],
    );
    const { id: plugin, manifest: card } = cards[0];
    const look = card.actions.findIndex((entry: { id: string }) => entry.id === "panels.look");
    try {
      await admin.query(
        "update weft.plugins set manifest=jsonb_set(manifest,$2,'true') where id=$1",
        [plugin, ["actions", String(look), "interactive", "names"]],
      );
      expect(await named("panels.look@1")).toBeUndefined();
    } finally {
      await admin.query("update weft.plugins set manifest=$2 where id=$1", [plugin, card]);
    }
    await consent(id, "no");
    expect(await named("panels.signed@1").catch(() => undefined)).toBeUndefined();
  });

  it("uses the drawings of the package", async () => {
    const id = await agreed();
    const draw = (name: string) => ({
      lang: "it",
      body: [
        ["h1", "Schema"],
        ["svg", { viewBox: [0, 0, 4, 2], "aria-label": "Pannello" }, ["shape", { name }]],
      ],
    });
    stage.plugin = async () => draw("board");
    const board = { operation: "panels.board@1" };
    const [frozen] = await opening(await call(id, board));
    expect(JSON.parse(frozen?.template ?? "").drawings).toEqual({
      shapes: { board: [["rect", { width: 4, height: 2 }]] },
    });
    stage.plugin = async () => draw("other");
    expect(await call(id, board)).toMatchObject({
      status: "invalid_output",
      problem: { code: "reference" },
    });
    // The other document of the card has no drawings.
    stage.plugin = async () => draw("board");
    expect(await call(id, report)).toMatchObject({ problem: { code: "reference" } });
  });

  it("refuses a wrong one whole, and tells the author only where and why", async () => {
    const id = await agreed();
    const refuse = async (result: unknown) => {
      stage.plugin = async (_input, rpc) => {
        await health(rpc);
        if (result instanceof Error) throw result;
        return result;
      };
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const answer = await call(id, report);
        expect(JSON.stringify([answer, logged.mock.calls])).not.toMatch(/secret/);
        return answer;
      } finally {
        logged.mockRestore();
      }
    };
    expect(
      await refuse({
        lang: "en",
        body: [
          ["h1", "secret"],
          ["script", "secret()"],
        ],
      }),
    ).toEqual({ status: "invalid_output", problem: { code: "tag", path: "body[1]" } });
    expect(await refuse({ total: 1 })).toMatchObject({ problem: { code: "shape" } });
    expect(await refuse(undefined)).toMatchObject({ problem: { code: "shape" } });
    // The runner stops a frame that is too large before the host sees it.
    expect(await refuse(new RunnerError("size"))).toEqual({
      status: "invalid_output",
      problem: { code: "too_large", path: "document" },
    });
    expect([await stored(id), await rows(id), await receipts(id)]).toEqual([[], [], []]);
    // An ordinary operation that is too large says only that it failed.
    stage.plugin = async () => {
      throw new RunnerError("size");
    };
    expect(await call(id)).toEqual({ status: "failed" });
  });

  it("holds more than any other answer", async () => {
    const id = await agreed();
    stage.plugin = async () => ({
      lang: "en",
      body: [["h1", "Report"], ...Array.from({ length: 65 }, () => ["p", "x".repeat(4000)])],
    });
    const [frozen] = await opening(await call(id, report));
    expect(frozen?.content.length).toBeGreaterThan(256_000);
  });

  it("stops at twenty for one contact, also after a merge", async () => {
    const [id, other] = [await agreed("Elena Blu"), await agreed("Elena Blu")];
    await make(id);
    await admin.query("begin");
    await admin.query("select set_config('weft.company_id',$1,true)", [company]);
    await admin.query(
      `insert into weft.personal_documents(company_id,installation,contact,template,document,title,version,purpose,lang,content,person)
       select company_id,installation,$2,template,document,title,version,purpose,lang,content,person
       from weft.personal_documents, generate_series(1,18) where contact=$1`,
      [id, other],
    );
    await admin.query("commit");
    await mergeContacts(business, company, owner, id, other);
    await make(id);
    stage.plugin = async (_input, rpc) => {
      await health(rpc);
      return tree();
    };
    expect(await call(id, report)).toEqual({ status: "document_limit" });
    expect(await stored(id, other)).toHaveLength(20);
    expect(await rows(id)).toEqual([]);
  });

  it.each(moments)("is not made when the consent ends while the call is %s", async (moment) => {
    const id = await agreed();
    until(moment, () => consent(id, "no"));
    const wait = stage.plugin;
    stage.plugin = async (input, rpc, signal) => {
      if (moment === "running") await wait(input, rpc, signal);
      return tree();
    };
    expect(await call(id, report)).toEqual({ status: "consent_missing" });
    expect(await stored(id)).toEqual([]);
  });

  it("is not saved when the consent ended and came back while the call was open", async () => {
    const id = await agreed();
    const again = async () => {
      await consent(id, "no");
      while ((await sweepPurposeErasures(jobs, company)) > 0);
      await consent(id, "yes", true);
    };
    until("finished", again);
    stage.plugin = async (_input, rpc) => {
      expect((await health(rpc)).ok).toBe(true);
      return tree();
    };
    const key = randomUUID();
    expect(await call(id, { ...report, key })).toEqual({ status: "failed" });
    expect([await stored(id), await rows(id), await receipts(id)]).toEqual([[], [], []]);
    // Nothing was saved, so the same key starts again with the consent that holds now.
    stage.after = async () => {};
    expect((await call(id, { ...report, key })).status).toBe("ok");
    expect(await stored(id)).toHaveLength(1);
  });

  it("goes with the withdrawal, in the same transaction, and does not come back", async () => {
    const [id, other] = [await agreed(), await agreed("Bruno Verdi")];
    const [document, kept] = [await make(id), await make(other)];
    expect(await openDocument(document)).toHaveLength(1);
    await consent(id, "no");
    // Before any background work.
    expect(await stored(id)).toEqual([]);
    expect(await openDocument(document)).toEqual([]);
    expect(await openDocument(kept)).toHaveLength(1);
    while ((await sweepPurposeErasures(jobs, company)) > 0);
    await consent(id, "yes", true);
    expect(await listed(id)).toEqual([]);
    expect(await stored(other)).toHaveLength(1);
  });

  it("shows nothing to a person who opens it after the withdrawal, also inside one transaction", async () => {
    const id = await agreed();
    const document = await make(id);
    const read = (client: pg.PoolClient) =>
      client
        .query("select * from weft.personal_document_read($1)", [document])
        .then(({ rowCount }) => rowCount);
    await asViewer(business, company, seller, async (client) => {
      expect(await read(client)).toBe(1);
      await consent(id, "no");
      expect(await read(client)).toBe(0);
    });
  });

  it("belongs to the remaining contact after a merge, and goes back when it is undone", async () => {
    const [absorbed, survivor] = [await agreed("Elena Blu"), await contact("Elena Blu")];
    const document = await make(absorbed);
    await mergeContacts(business, company, owner, survivor, absorbed);
    expect(await openDocument(document)).toMatchObject([{ contact: survivor }]);
    expect(await listed(survivor)).toHaveLength(1);
    expect(await listed(absorbed)).toEqual([]);
    await unmergeContacts(business, company, owner, survivor, absorbed);
    expect(await listed(survivor)).toEqual([]);
    expect(await listed(absorbed)).toHaveLength(1);
    // The person who remains says no: it was about them too.
    await mergeContacts(business, company, owner, survivor, absorbed);
    await consent(survivor, "no", false);
    expect(await stored(absorbed, survivor)).toEqual([]);
  });

  it("keeps the branch of an absorbed contact after a merge", async () => {
    const far = await createSite(business, company, owner, `Far ${randomUUID()}`);
    await setPersonSites(business, company, owner, owner.id, [site, far]);
    const absorbed = await contact("Elena Blu", far, owner);
    await consentAs(owner, absorbed);
    stage.plugin = async () => tree();
    const made = await call(absorbed, report, owner);
    const survivor = await contact("Elena Blu");
    await mergeContacts(business, company, owner, survivor, absorbed);
    expect(await opening(made, seller)).toEqual([]);
    expect(await listed(survivor)).toEqual([]);
    // Who may not open it cannot give it away with a link.
    const id = made.status === "ok" ? String(made.output.document) : "";
    const link = () => personalDocumentLink(business, company, seller, survivor, id, "make");
    expect(await link()).toBeUndefined();
    await setPersonSites(business, company, owner, seller.id, [site, far]);
    try {
      expect(await opening(made, seller)).toMatchObject([{ contact: survivor }]);
      expect((await link())?.token).toBeDefined();
    } finally {
      await setPersonSites(business, company, owner, seller.id, [site]);
      await setPersonSites(business, company, owner, owner.id, [site]);
    }
  });

  it("goes with an erasure of its purpose and with a refusal, each alone", async () => {
    const id = await agreed();
    await make(id);
    const plugin = await installation();
    for (const [statement, values] of [
      [
        `insert into weft.purpose_erasures(company_id,subject_id,plugin,plugin_name,purpose,source,status)
         values($1,$2,$3,'x',$4,'owner','queued')`,
        [company, id, plugin, "suggestions"],
      ],
      [
        `insert into weft.consent_refusals(company_id,subject,plugin,purpose,version,decided_at)
         values($1,$2,$3,$4,'1',now())`,
        [company, id, plugin, "suggestions"],
      ],
      ["select weft.hold_subject($1)", [id]],
    ] as const) {
      await admin.query("begin");
      try {
        await admin.query("select set_config('weft.company_id',$1,true)", [company]);
        await admin.query(statement, [...values]);
        const left = await admin.query("select from weft.personal_documents where contact=$1", [
          id,
        ]);
        expect(left.rowCount, statement).toBe(0);
      } finally {
        await admin.query("rollback");
      }
      expect(await stored(id)).toHaveLength(1);
    }
  });

  it("goes when somebody asks to erase the person, at once or after a review", async () => {
    const mine = async () => {
      const id = await contact("Carla Neri", site, owner);
      await consentAs(owner, id);
      stage.plugin = async () => tree();
      expect((await call(id, report, owner)).status).toBe("ok");
      return id;
    };
    const erase = (id: string) => personRights(business, company, owner, id, "erase");
    const direct = await mine();
    expect(await erase(direct)).toMatchObject({ review: false });
    expect(await stored(direct)).toEqual([]);
    // A record of the plugin holds the rest of the erasure for a decision of the owner.
    const held = await mine();
    stage.plugin = saving;
    expect((await call(held, {}, owner)).status).toBe("ok");
    expect(await erase(held)).toMatchObject({ review: true });
    expect(await stored(held)).toEqual([]);
    stage.plugin = async () => tree();
    expect((await call(held, report, owner)).status).not.toBe("ok");
  });

  it("goes again when an older copy reads the journal of rights", async () => {
    const [gone, withdrawn, kept] = [await agreed(), await agreed(), await agreed()];
    for (const id of [gone, withdrawn, kept]) await make(id);
    const migrator = db.pool(MIGRATOR_ROLE);
    let entries: Parameters<RightsReplica["replicate"]>[1] = [];
    const replica: RightsReplica = {
      async replicate(_, all) {
        entries = all;
      },
      async verifiedSnapshot() {
        return { entries, head: entries.length };
      },
    };
    await replicateRights(migrator, company, replica);
    const states = await admin.query<{ id: string }>(
      `select s.id from weft.plugin_company_records s join weft.record_subjects l on l.record_id=s.id
       where s.resource='courses.state' and l.subject_id=$1`,
      [withdrawn],
    );
    expect(states.rows).toHaveLength(1);
    // This database is the archive: the erasure and the withdrawal came after it.
    const after = [
      { operation: 1, subject: gone },
      { operation: 4, subject: states.rows[0]?.id as string },
    ] as const;
    entries = [
      ...entries,
      ...after.map((entry, n) => ({ ...entry, id: randomUUID(), ordinal: entries.length + 1 + n })),
    ];
    await replayRights(migrator, company, replica, coreStores, new Map());
    expect(await stored(gone, withdrawn)).toEqual([]);
    expect(await stored(kept)).toHaveLength(1);
  });

  it.each([
    ["the withdrawal deleted them", false],
    ["the live database had lost them before, without an entry", true],
  ])(
    "stays erased after a restore, also when the copy is older than a merge: %s",
    async (_, lost) => {
      const [survivor, absorbed] = [await agreed("Elena Blu"), await agreed("Elena Blu")];
      const other = await agreed();
      for (const id of [survivor, absorbed, other]) await make(id);
      const restore = await archive(admin);
      await mergeContacts(business, company, owner, survivor, absorbed);
      // The removal of a plugin leaves no entry, because it is not a decision of the person.
      if (lost)
        await admin.query("delete from weft.personal_documents where contact=any($1)", [
          [survivor, absorbed],
        ]);
      await consent(survivor, "no");
      expect(await stored(survivor, absorbed)).toEqual([]);
      while ((await sweepPurposeErasures(jobs, company)) > 0);
      const migrator = db.pool(MIGRATOR_ROLE);
      let kept: Awaited<ReturnType<RightsReplica["verifiedSnapshot"]>> = null;
      const replica: RightsReplica = {
        async replicate(_, entries, declarations) {
          kept = { entries, declarations, head: entries.length };
        },
        async verifiedSnapshot() {
          return kept;
        },
      };
      await replicateRights(migrator, company, replica);
      await restore();
      expect(await stored(survivor, absorbed)).toHaveLength(2);
      await replayRights(migrator, company, replica, coreStores, new Map());
      expect(await stored(survivor, absorbed)).toEqual([]);
      expect(await stored(other)).toHaveLength(1);
      // The copy has the same journal now, so it can be replicated and restored again.
      const before = kept;
      await replicateRights(migrator, company, replica);
      expect(kept).toEqual(before);
    },
  );

  it("takes the document of a merged contact again after a request that waits for a review", async () => {
    const [survivor, absorbed] = [
      await contact("Elena Blu", site, owner),
      await contact("Elena Blu", site, owner),
    ];
    stage.plugin = async () => tree();
    for (const id of [survivor, absorbed]) {
      await consentAs(owner, id);
      expect((await call(id, report, owner)).status).toBe("ok");
    }
    stage.plugin = saving;
    expect((await call(survivor, {}, owner)).status).toBe("ok");
    stage.plugin = async () => tree();
    const restore = await archive(admin);
    await mergeContacts(business, company, owner, survivor, absorbed);
    // Lost before the request, so the journal names the contacts and not the documents.
    await admin.query("delete from weft.personal_documents where contact=any($1)", [
      [survivor, absorbed],
    ]);
    expect(await personRights(business, company, owner, survivor, "erase")).toMatchObject({
      review: true,
    });
    const migrator = db.pool(MIGRATOR_ROLE);
    let kept: Awaited<ReturnType<RightsReplica["verifiedSnapshot"]>> = null;
    const replica: RightsReplica = {
      async replicate(_, entries, declarations) {
        kept = { entries, declarations, head: entries.length };
      },
      async verifiedSnapshot() {
        return kept;
      },
    };
    await replicateRights(migrator, company, replica);
    await restore();
    expect(await stored(survivor, absorbed)).toHaveLength(2);
    await replayRights(migrator, company, replica, coreStores, new Map());
    expect(await stored(survivor, absorbed)).toEqual([]);
  });

  it("keeps after a restore the document of a person who had left the merge before the withdrawal", async () => {
    const [survivor, separated] = [await agreed("Elena Blu"), await agreed("Elena Blu")];
    const [gone, kept] = [await make(survivor), await make(separated)];
    await mergeContacts(business, company, owner, survivor, separated);
    const restore = await archive(admin);
    await unmergeContacts(business, company, owner, survivor, separated);
    // Made after the copy: the journal names it, and the copy does not have it.
    const later = await make(survivor);
    await consent(survivor, "no");
    const ids = async () => (await stored(survivor, separated)).map((row) => row.id);
    expect(await ids()).toEqual([kept]);
    const migrator = db.pool(MIGRATOR_ROLE);
    let snapshot: Awaited<ReturnType<RightsReplica["verifiedSnapshot"]>> = null;
    const replica: RightsReplica = {
      async replicate(_, entries, declarations) {
        snapshot = { entries, declarations, head: entries.length };
      },
      async verifiedSnapshot() {
        return snapshot;
      },
    };
    await replicateRights(migrator, company, replica);
    const named = await admin.query(
      "select subject_id from weft.person_rights where operation=9 and subject_id=any($1)",
      [[gone, later, kept]],
    );
    expect(named.rows.map((row) => row.subject_id).sort()).toEqual([gone, later].sort());
    await restore();
    expect(await ids()).toEqual([gone, kept]);
    await replayRights(migrator, company, replica, coreStores, new Map());
    expect(await ids()).toEqual([kept]);
    // Nor does the job that goes on with erasures when Weft opens again, also when it starts one
    // again: the erasure keeps the contacts that the journal named.
    const again = await admin.query(
      "update weft.purpose_erasures set status='queued' where subject_id=$1 returning people",
      [survivor],
    );
    expect(again.rows).toEqual([{ people: [survivor] }]);
    while ((await sweepPurposeErasures(jobs, company)) > 0);
    expect(await ids()).toEqual([kept]);
    await unmergeContacts(business, company, owner, survivor, separated);
    // The erasure of the other stores uses the names too, so the proof of this person's consent is
    // still there and the document opens.
    expect(await openDocument(kept)).toMatchObject([{ contact: separated }]);
  });

  it("opens with the rights of the operation, also for a person who only reads", async () => {
    const id = await agreed();
    const document = await make(id);
    const opens = async (as: WebActor) => (await openDocument(document, as)).length;
    expect(await opens(seller)).toBe(1);
    // Another person, even the owner, is not in charge of this contact.
    expect(await opens(owner)).toBe(0);
    expect(await listed(id, owner)).toEqual([]);
    await setPersonSites(business, company, owner, seller.id, []);
    expect(await opens(seller)).toBe(0);
    await setPersonSites(business, company, owner, seller.id, [site]);
    const roles = await admin.query(
      "delete from weft.role_grants where resource='contact' and operation='update' returning *",
    );
    expect(roles.rowCount).toBeGreaterThan(0);
    try {
      expect(await opens(seller)).toBe(1);
      stage.plugin = async () => tree();
      expect((await call(id, report)).status).toBe("permission_lost");
    } finally {
      for (const row of roles.rows)
        await admin.query(
          "insert into weft.role_grants select * from jsonb_populate_record(null::weft.role_grants,$1)",
          [JSON.stringify(row)],
        );
    }
    for (const role of [BUSINESS_ROLE, JOBS_ROLE, RUNTIME_ROLE] as const)
      for (const table of ["personal_documents", "personal_document_templates"])
        await expect(db.pool(role).query(`select from weft.${table}`)).rejects.toMatchObject({
          code: "42501",
        });
  });

  it("does not change when the plugin is updated or off, and goes with the data of the plugin", async () => {
    const id = await agreed();
    const document = await make(id);
    const before = await openDocument(document);
    const { version } = (await stored(id))[0] ?? {};
    await install("7.0.0", undefined, "h1 { color: #654321 }\n");
    expect(await openDocument(document)).toEqual(before);
    const next = await openDocument(await make(id));
    expect(next[0]?.template).toContain("#654321");
    expect((await stored(id)).map((row) => row.version)).toEqual([version, "7.0.0"]);
    await changePlugin(business, company, owner, "disable", PLUGIN, options());
    expect(await openDocument(document)).toEqual(before);
    // What ends the consent still counts while the plugin is off.
    const state = `update weft.plugin_company_records set value=value||'{"withdrawn":true}'
      where resource='courses.state' and id in (select record_id from weft.record_subjects where subject_id=$1)`;
    for (const [change, values] of [
      [state, [id]],
      [
        "update weft.record_subjects set ended_at=now() where kind='plugin' and subject_id=$1",
        [id],
      ],
      ["update weft.consent_receipts set majority='2020-01-01' where subject=$1", [id]],
    ] as const) {
      await admin.query("begin");
      try {
        await admin.query("select set_config('weft.company_id',$1,true)", [company]);
        await admin.query("set local session_replication_role='replica'");
        expect((await admin.query(change, [...values])).rowCount, change).toBeGreaterThan(0);
        const live = await admin.query(
          "select weft.personal_document_consent($1,p,'suggestions') as live from weft.plugins p where plugin_id=$2",
          [id, PLUGIN],
        );
        expect(live.rows, change).toEqual([{ live: false }]);
      } finally {
        await admin.query("rollback");
      }
    }
    while ((await sweepPurposeErasures(jobs, company)) > 0);
    await admin.query("begin");
    try {
      await admin.query("select set_config('weft.company_id',$1,true)", [company]);
      // The requests of the tests before wait for the owner, and hold the plugin until then.
      await admin.query("delete from weft.purpose_erasures where company_id=$1", [company]);
      await admin.query("delete from weft.plugins where plugin_id=$1", [PLUGIN]);
      const left = await admin.query("select from weft.personal_documents where contact=$1", [id]);
      expect(left.rowCount).toBe(0);
    } finally {
      await admin.query("rollback");
      await changePlugin(business, company, owner, "enable", PLUGIN, options());
    }
  });

  const live = (contactId: string, id: string, print = false, as: WebActor = seller) =>
    personalDocumentLive(business, company, as, contactId, id, print);
  const prints = async (...contacts: string[]) =>
    (
      await admin.query<{ target_id: string; actor_name: string; body: object }>(
        `select f.target_id, f.actor_name, c.body from weft.audit_facts f
           join weft.audit_content c on c.fact_id=f.id
         where action_id='core.plugin.document.printed' and target_id=any($1) order by f.occurred_at`,
        [contacts],
      )
    ).rows;
  /** The documents in the export of one person, with the files as text. */
  const exported = async (contactId: string, as: WebActor = owner) => {
    const given = await personRights(business, company, as, contactId, "export");
    if (!given || !("data" in given)) throw new Error("No export");
    const documents = (given.data as Record<string, unknown>).personalDocuments as {
      name: string;
      bytes: string;
      title: string;
      history: { event: string; at: string }[];
      linkExpires?: string;
    }[];
    return {
      review: given.review,
      documents: documents.map(({ bytes, ...rest }) => ({
        ...rest,
        html: Buffer.from(bytes, "base64").toString(),
      })),
    };
  };

  it("opens on the page of its own contact only, and each print leaves a fact without content", async () => {
    const [id, other] = [await agreed(), await agreed("Bruno Verdi")];
    const document = await make(id);
    const open = (contactId: string, name = document) =>
      openPersonalDocument(business, company, seller, contactId, name);
    expect(await open(id)).toEqual({
      lang: "en",
      body: [
        ["h1", {}, {}, ["Report"]],
        ["p", {}, {}, ["Fit"]],
      ],
      style: expect.stringMatching(/^h1\{color:#\d{6}\}$/),
      vars: expect.objectContaining({ "--weft-text-scale": "1" }),
      fonts: [],
    });
    expect(await personalDocuments(business, company, seller, id)).toMatchObject([
      { id: document, plugin_id: PLUGIN, title: REPORT, lang: "en", created_at: expect.any(Date) },
    ]);
    for (const [contactId, name] of [
      [other, document],
      [randomUUID(), document],
      ["x", document],
      [id, randomUUID()],
      [id, "x"],
    ] as const) {
      expect(await open(contactId, name)).toBeUndefined();
      expect(await live(contactId, name)).toBe(false);
      expect(await live(contactId, name, true)).toBe(false);
    }
    expect(await live(id, document)).toBe(true);
    expect(await live(id, document, true, owner)).toBe(false);
    expect(await prints(id, other)).toEqual([]);
    expect([await live(id, document, true), await live(id, document, true)]).toEqual([true, true]);
    const fact = { target_id: id, actor_name: seller.id, body: { plugin_id: PLUGIN, document } };
    expect(await prints(id, other)).toEqual([fact, fact]);
  });

  it("goes to print with the right to read, and no more after a withdrawal", async () => {
    const id = await agreed();
    const document = await make(id);
    const roles = await admin.query(
      "delete from weft.role_grants where resource='contact' and operation='update' returning *",
    );
    expect(roles.rowCount).toBeGreaterThan(0);
    try {
      expect(await live(id, document, true)).toBe(true);
    } finally {
      for (const row of roles.rows)
        await admin.query(
          "insert into weft.role_grants select * from jsonb_populate_record(null::weft.role_grants,$1)",
          [JSON.stringify(row)],
        );
    }
    await setPersonSites(business, company, owner, seller.id, []);
    try {
      expect(await live(id, document, true)).toBe(false);
    } finally {
      await setPersonSites(business, company, owner, seller.id, [site]);
    }
    expect(await live(id, document)).toBe(true);
    await consent(id, "no");
    expect([await live(id, document), await live(id, document, true)]).toEqual([false, false]);
    expect(await openPersonalDocument(business, company, seller, id, document)).toBeUndefined();
    expect(await prints(id)).toHaveLength(1);
  });

  it("keeps its prints through a merge and its undoing", async () => {
    const [absorbed, survivor] = [await agreed("Elena Blu"), await contact("Elena Blu")];
    const document = await make(absorbed);
    await mergeContacts(business, company, owner, survivor, absorbed);
    expect(await live(absorbed, document, true)).toBe(false);
    expect(await live(survivor, document, true)).toBe(true);
    await unmergeContacts(business, company, owner, survivor, absorbed);
    expect(await live(survivor, document)).toBe(false);
    expect(await live(absorbed, document, true)).toBe(true);
    // Each fact is on the contact that showed the document, and the export has both.
    expect((await prints(absorbed, survivor)).map((row) => row.target_id)).toEqual([
      survivor,
      absorbed,
    ]);
    await admin.query("begin");
    try {
      await admin.query("select set_config('weft.company_id',$1,true)", [company]);
      const { rows: given } = await admin.query(
        "select jsonb_array_length(weft.personal_document_export(array[$1]::uuid[])#>'{0,events}') as n",
        [absorbed],
      );
      expect(given).toEqual([{ n: 2 }]);
    } finally {
      await admin.query("rollback");
    }
  });

  it("is in the export of the person as a file to read, with what happened to it", async () => {
    const mine = await contact("Carla Neri", site, owner);
    await consentAs(owner, mine);
    expect(await exported(mine)).toMatchObject({ documents: [] });
    // As for the page: an owner who is not in charge of the contact gets nothing.
    const other = await agreed();
    await make(other);
    expect(await personRights(business, company, owner, other, "export")).toBeNull();
    stage.plugin = async () => tree("<b>Fit</b> & well");
    const answer = await call(mine, report, owner);
    if (answer.status !== "ok") throw new Error(answer.status);
    await live(mine, String(answer.output.document), true, owner);
    const { documents } = await exported(mine);
    expect(documents).toEqual([
      {
        name: "document-1.html",
        mediaType: "text/html",
        title: "Panel report",
        created: expect.any(String),
        history: [
          { event: "created", at: expect.any(String) },
          { event: "print_asked", at: expect.any(String) },
        ],
        html: expect.stringContaining("<h1>Report</h1><p>&lt;b&gt;Fit&lt;/b&gt; &amp; well</p>"),
      },
    ]);
    expect(documents[0]?.html).toContain("<title>Your document</title>");
    expect(documents[0]?.html).toMatch(/h1\{color:#\d{6}\}<\/style>/);
    // An export says nothing of the people of the company or of their numbers.
    expect(JSON.stringify(documents)).not.toMatch(/Marco|Giulia|installation/);
  });

  /** A contact of the owner, who can export it, with one document. */
  const mine = async () => {
    const id = await contact("Carla Neri", site, owner);
    await consentAs(owner, id);
    stage.plugin = async () => tree();
    const answer = await call(id, report, owner);
    if (answer.status !== "ok") throw new Error(answer.status);
    return { id, document: String(answer.output.document) };
  };
  const CHECKING = { status: "being_checked" };

  it("is not in the export while a withdrawal waits for a review", async () => {
    const { id, document } = await mine();
    // Two people share the proof, as in old data, and the withdrawal does not say whose it is.
    const second = await contact("Bruno Verdi", site, owner);
    await admin.query("begin");
    try {
      await admin.query("select set_config('weft.company_id',$1,true)", [company]);
      await admin.query("set local session_replication_role=replica");
      await admin.query(
        `insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
         select company_id,kind,record_id,$2,origin,label,restricted from weft.record_subjects
         where kind='plugin' and subject_id=$1`,
        [id, second],
      );
      await admin.query("set local session_replication_role=origin");
      const { rowCount } = await admin.query(
        `update weft.plugin_company_records set version=version+1,value=value||'{"withdrawn":true}'
         where resource='courses.state' and id in (select record_id from weft.record_subjects where subject_id=$1)`,
        [id],
      );
      expect(rowCount).toBe(1);
      await admin.query("commit");
    } catch (error) {
      await admin.query("rollback");
      throw error;
    }
    expect(await stored(id)).toHaveLength(1);
    expect(await live(id, document, false, owner)).toBe(false);
    const given = await personRights(business, company, owner, id, "export");
    expect(given).toMatchObject({ review: true, data: { personalDocuments: [CHECKING] } });
    expect(JSON.stringify(given)).not.toMatch(/Report|Panel/);
  });

  it("is in the export while its plugin is removed and can come back", async () => {
    const { id, document } = await mine();
    const held = (await personalDocumentCounts(business, company, owner)).get(PLUGIN);
    expect(
      await changePlugin(business, company, owner, "uninstall", PLUGIN, {
        ...options(),
        documents: held,
      }),
    ).toEqual({ answer: "uninstalled" });
    try {
      expect(await live(id, document, false, owner)).toBe(false);
      expect(await exported(id)).toMatchObject({
        documents: [{ title: "Panel report", html: expect.stringContaining("<h1>Report</h1>") }],
      });
    } finally {
      await install("7.1.0", /^restored$/);
    }
    expect(await live(id, document, false, owner)).toBe(true);
  });

  it("is proved once more when the export is ready to leave", async () => {
    const { id } = await mine();
    /** Does something after the export was read and before it leaves. */
    const meanwhile = (change: () => Promise<unknown>) => {
      let asked = 0;
      return new Proxy(business, {
        get(pool, name) {
          if (name === "connect")
            return async () => {
              if (++asked === 2) await change();
              return pool.connect();
            };
          const value = Reflect.get(pool, name);
          return typeof value === "function" ? value.bind(pool) : value;
        },
      });
    };
    const given = async (change: () => Promise<unknown>) =>
      personRights(meanwhile(change), company, owner, id, "export");
    expect(await given(async () => {})).toMatchObject({
      data: { personalDocuments: [{ title: "Panel report" }] },
    });
    const plugin = await installation();
    const wait = (status: string) =>
      admin.query(
        `insert into weft.purpose_erasures(company_id,subject_id,plugin,plugin_name,purpose,source,status,reason)
         values($1,$2,$3,'x','suggestions','withdrawal',$4,'withdrawer_unknown')`,
        [company, id, plugin, status],
      );
    expect(await given(() => wait("review"))).toMatchObject({
      review: true,
      data: { personalDocuments: [CHECKING] },
    });
    await admin.query("delete from weft.purpose_erasures where subject_id=$1", [id]);
    expect(
      await given(() => admin.query("delete from weft.personal_documents where contact=$1", [id])),
    ).toMatchObject({ data: { personalDocuments: [] } });
    // The person who exports lost the contact meanwhile: nothing leaves.
    stage.plugin = async () => tree();
    expect((await call(id, report, owner)).status).toBe("ok");
    const elsewhere = await createSite(business, company, owner, "Out of reach");
    expect(
      await given(() =>
        admin.query("update weft.contacts set site_id=$2,assignee=$3 where id=$1", [
          id,
          elsewhere,
          seller.id,
        ]),
      ),
    ).toBeNull();
  });

  it("asks for a review when the person who exports may not read it", async () => {
    const id = await contact("Carla Neri", site, owner);
    await consentAs(owner, id);
    const before = (await exported(id)).review;
    stage.plugin = async () => tree();
    expect((await call(id, report, owner)).status).toBe("ok");
    expect(await exported(id)).toMatchObject({
      review: before,
      documents: [{ title: "Panel report" }],
    });
    const grants = await admin.query(
      `update weft.role_grants set fields=array_remove(fields,'notes')
       where resource='contact' and 'notes'=any(fields) returning ctid`,
    );
    expect(grants.rowCount).toBeGreaterThan(0);
    try {
      expect(await exported(id)).toMatchObject({ review: true, documents: [] });
    } finally {
      await admin.query(
        `update weft.role_grants set fields=array_append(fields,'notes') where ctid=any($1::tid[])`,
        [grants.rows.map((row) => row.ctid)],
      );
    }
  });

  it("is counted for each plugin, only for a person who manages plugins", async () => {
    const id = await agreed();
    const count = async (as: WebActor = owner) =>
      (await personalDocumentCounts(business, company, as)).get(PLUGIN);
    const before = (await count()) ?? 0;
    await make(id);
    expect(await count()).toBe(before + 1);
    expect(await personalDocumentCounts(business, company, seller)).toEqual(new Map());
    await consent(id, "no");
    expect((await count()) ?? 0).toBe(before);
  });

  it("asks again when a document comes after the person read how many go with the plugin", async () => {
    const id = await agreed();
    const accepted = (await personalDocumentCounts(business, company, owner)).get(PLUGIN) ?? 0;
    await make(id);
    const remove = (documents?: number, as: WebActor = owner) =>
      changePlugin(business, company, as, "uninstall", PLUGIN, {
        ...options(),
        ...(documents !== undefined && { documents }),
      });
    for (const number of [undefined, accepted, accepted + 2])
      expect(await remove(number)).toEqual({ answer: "documents" });
    // The older function takes no number, so it is not a second road.
    const older = await asViewer(business, company, owner, (client) =>
      client.query("select weft.plugin_change('uninstall',$1) as answer", [PLUGIN]),
    );
    expect(older.rows).toEqual([{ answer: "documents" }]);
    // Nobody else learns that there are documents.
    expect(await remove(undefined, seller)).toEqual({ answer: "denied" });
    expect(await live(id, await stored(id).then((rows) => rows[0]!.id))).toBe(true);
  });

  describe("with a link", () => {
    const act = (
      contactId: string,
      id: string,
      what?: "make" | "renew" | "close",
      as: WebActor = seller,
    ) => personalDocumentLink(business, company, as, contactId, id, what);
    const opened = async (token?: string) => {
      const [drawn, still] = [
        await openLinkedDocument(business, company, token ?? ""),
        await linkedDocumentLive(business, company, token ?? ""),
      ];
      expect(still).toBe(drawn !== undefined);
      return still;
    };
    /** A document with a link that opens. */
    const linkedTo = async (id: string, as: WebActor = seller) => {
      const document = await make(id);
      const token = (await act(id, document, "make", as))?.token ?? "";
      expect(await opened(token)).toBe(true);
      return { id, document, token };
    };
    const links = async (document: string) =>
      (await admin.query("select from weft.personal_document_links where document=$1", [document]))
        .rowCount;
    const facts = async (id: string) =>
      (
        await admin.query<{ act: string; body: object }>(
          `select replace(action_id,'core.plugin.document.','') as act, c.body from weft.audit_facts f
             join weft.audit_content c on c.fact_id=f.id
           where action_id like 'core.plugin.document.link%' and target_id=$1 order by f.occurred_at, f.id`,
          [id],
        )
      ).rows;

    it("opens for whoever has the secret, which Weft does not keep", async () => {
      const id = await agreed();
      const document = await make(id);
      expect(await act(id, document)).toEqual({ expires: null });
      const link = await act(id, document, "make");
      const token = link?.token ?? "";
      expect(Buffer.from(token, "base64url")).toHaveLength(32);
      const days = ((link?.expires?.getTime() ?? 0) - Date.now()) / 86_400_000;
      expect(days).toBeGreaterThan(29.99);
      expect(days).toBeLessThan(30.01);
      // The same drawing as in the page of the contact, and nothing else about anybody.
      expect(await openLinkedDocument(business, company, token)).toEqual(
        await openPersonalDocument(business, company, seller, id, document),
      );
      // Said once: the state has the date alone, and a second "make" changes nothing.
      expect(await act(id, document)).toEqual({ expires: link?.expires });
      expect(await act(id, document, "make")).toEqual({ expires: link?.expires });
      expect(await opened(token)).toBe(true);
      // In no table, in clear or as bytes. Only the digest is there.
      const { rows: tables } = await admin.query<{ name: string }>(
        "select format('%I.%I',schemaname,tablename) as name from pg_tables where schemaname like 'weft%'",
      );
      const holds = async (value: string) => {
        const found = await admin.query<{ name: string }>(
          tables
            .map(({ name }) => `select '${name}' as name from ${name} t where t::text like $1`)
            .join(" union all "),
          [`%${value}%`],
        );
        return found.rows.map((row) => row.name);
      };
      expect(await holds(token)).toEqual([]);
      expect(await holds(Buffer.from(token, "base64url").toString("hex"))).toEqual([]);
      expect(await holds(createHash("sha256").update(token).digest("hex"))).toEqual([
        "weft.personal_document_links",
      ]);
    });

    it("has one link that is alive, also when two people press together", async () => {
      const id = await agreed();
      const document = await make(id);
      const both = await Promise.all([act(id, document, "make"), act(id, document, "make")]);
      const [token, ...more] = both.flatMap((link) => link?.token ?? []);
      expect(more).toEqual([]);
      expect(await links(document)).toBe(1);
      const next = await act(id, document, "renew");
      expect([await opened(token), await opened(next?.token)]).toEqual([false, true]);
      expect(await links(document)).toBe(1);
      expect(await act(id, document, "close")).toEqual({ expires: null });
      expect(await opened(next?.token)).toBe(false);
      expect(await links(document)).toBe(0);
      // Closing what is closed is not an act.
      expect(await act(id, document, "close")).toEqual({ expires: null });
      expect((await facts(id)).map((fact) => fact.act)).toEqual([
        "link_make",
        "link_renew",
        "link_close",
      ]);
      const plugin = await installation();
      const said = (await facts(id)).map((fact) => fact.body);
      expect(said).toEqual(said.map(() => ({ plugin_id: PLUGIN, document })));
      expect(JSON.stringify(said)).not.toContain(plugin);
    });

    it("ends after thirty days, and starts again only when somebody renews it", async () => {
      const { id, document, token } = await linkedTo(await agreed());
      const end = (sql: string) =>
        admin.query(
          `update weft.personal_document_links set expires_at=clock_timestamp()+${sql} where document=$1`,
          [document],
        );
      await end("interval '1 minute'");
      expect(await opened(token)).toBe(true);
      await end("interval '0'");
      expect(await opened(token)).toBe(false);
      expect(await act(id, document)).toEqual({ expires: null });
      const next = await act(id, document, "make");
      expect([await opened(token), await opened(next?.token)]).toEqual([false, true]);
    });

    it("is for who works on the contact, not for who only reads", async () => {
      const { id, document, token } = await linkedTo(await agreed());
      const refused = async (as: WebActor = seller) => {
        for (const what of [undefined, "make", "renew", "close"] as const)
          expect(await act(id, document, what, as), what).toBeUndefined();
        expect(await opened(token)).toBe(true);
      };
      // Another person, even the owner, is not in charge of this contact.
      await refused(owner);
      const roles = await admin.query(
        "delete from weft.role_grants where resource='contact' and operation='update' returning *",
      );
      try {
        expect(await live(id, document, true)).toBe(true);
        await refused();
      } finally {
        for (const row of roles.rows)
          await admin.query(
            "insert into weft.role_grants select * from jsonb_populate_record(null::weft.role_grants,$1)",
            [JSON.stringify(row)],
          );
      }
      await setPersonSites(business, company, owner, seller.id, []);
      await refused().finally(() => setPersonSites(business, company, owner, seller.id, [site]));
      const other = await agreed();
      expect(await act(other, document, "renew")).toBeUndefined();
      expect(await facts(id)).toHaveLength(1);
      for (const role of [BUSINESS_ROLE, JOBS_ROLE, RUNTIME_ROLE] as const)
        await expect(
          db.pool(role).query("select from weft.personal_document_links"),
        ).rejects.toMatchObject({ code: "42501" });
    });

    it("closes with a withdrawal and with the erasure of the person", async () => {
      const [no, erased, kept] = [
        await linkedTo(await agreed()),
        await linkedTo(await agreed()),
        await linkedTo(await agreed("Bruno Verdi")),
      ];
      await consent(no.id, "no");
      expect([await opened(no.token), await links(no.document)]).toEqual([false, 0]);
      await admin.query("begin");
      try {
        await admin.query("select set_config('weft.company_id',$1,true)", [company]);
        await admin.query("select weft.hold_subject($1)", [erased.id]);
        const left = await admin.query(
          "select from weft.personal_document_links where document=$1",
          [erased.document],
        );
        expect(left.rowCount).toBe(0);
      } finally {
        await admin.query("rollback");
      }
      expect(await opened(kept.token)).toBe(true);
    });

    it.each(["given", "taken"])(
      "passes with its contact %s, and only the former person loses it",
      async (how) => {
        const hash = async () => "hash-of-the-fixture-password";
        const nora = { name: "Nora", email: `nora-${how}@example.test` };
        const colleague = await actor(await createPerson(business, company, owner, nora, hash));
        const sales = (await readRoles(business, company, owner)).find(
          (r) => r.readyKey === "sales",
        );
        await setPersonRoles(business, company, owner, colleague.id, [sales?.id as string]);
        await setPersonSites(business, company, owner, colleague.id, [site]);
        const probe = { name: "", phone: "+39 02 0000 0146" };
        const known = await createContact(business, company, seller, {
          kind: "person",
          name: "Anna Bianchi",
          siteId: site,
          ...(how === "taken" && { phone: probe.phone }),
        });
        await consent(known, "yes");
        const { id, document, token } = await linkedTo(known);
        expect(await act(id, document, undefined, colleague)).toBeUndefined();
        const until = (await act(id, document))?.expires;
        if (how === "given")
          await handOverContact(business, company, seller, id, {
            from: seller.id,
            to: colleague.id,
            reason: "given",
            family: [],
          });
        else {
          const offer = await readContactTake(business, company, colleague, probe);
          if (offer?.state !== "ready") throw new Error(`${offer?.state}`);
          const seen = takeMarks(offer);
          const taken = await takeContact(business, company, colleague, probe, {
            seen,
            family: false,
          });
          expect(taken).toMatchObject({ state: "taken" });
        }
        // The link is of the person of the document, who still has it at home.
        expect(await opened(token)).toBe(true);
        expect((await act(id, document, undefined, colleague))?.expires).toEqual(until);
        for (const what of [undefined, "make", "renew", "close"] as const)
          expect(await act(id, document, what), what).toBeUndefined();
        expect(await openPersonalDocument(business, company, seller, id, document)).toBeUndefined();
        expect(
          await openPersonalDocument(business, company, colleague, id, document),
        ).toBeDefined();
        // Whoever kept the address of the first one is shut out by a renewal.
        const next = await act(id, document, "renew", colleague);
        expect([await opened(token), await opened(next?.token)]).toEqual([false, true]);
        await act(id, document, "close", colleague);
        expect(await opened(next?.token)).toBe(false);
      },
    );

    it("closes with a merge of its contact, on either side, and with the undoing", async () => {
      const [survivor, absorbed, other] = [
        await linkedTo(await agreed("Elena Blu")),
        await linkedTo(await agreed("Elena Blu")),
        await linkedTo(await agreed("Bruno Verdi")),
      ];
      await mergeContacts(business, company, owner, survivor.id, absorbed.id);
      expect([await opened(survivor.token), await opened(absorbed.token)]).toEqual([false, false]);
      expect([await links(survivor.document), await links(absorbed.document)]).toEqual([0, 0]);
      // The person in charge of the contact that stays can make a new one.
      expect(await act(absorbed.id, absorbed.document, "make")).toBeUndefined();
      const again = await act(survivor.id, absorbed.document, "make");
      expect(await opened(again?.token)).toBe(true);
      await unmergeContacts(business, company, owner, survivor.id, absorbed.id);
      expect([await opened(again?.token), await links(absorbed.document)]).toEqual([false, 0]);
      expect(await opened(other.token)).toBe(true);
    });

    it("is not made while a merge of its contact is on its way", async () => {
      const [survivor, absorbed] = [
        await linkedTo(await agreed("Elena Blu")),
        await linkedTo(await agreed("Elena Blu")),
      ];
      // The merge has closed the links, and stops before its commit.
      await admin.query(`create function weft.fixture_hold() returns trigger language plpgsql as $$
        begin perform pg_advisory_xact_lock(4243); return null; end $$;
        create trigger zz_fixture_hold after update of merged_into on weft.contacts
          for each row execute function weft.fixture_hold()`);
      try {
        await admin.query("select pg_advisory_lock(4243)");
        const merged = mergeContacts(business, company, owner, survivor.id, absorbed.id);
        expect(await blocked(merged)).toBeDefined();
        const made = act(absorbed.id, absorbed.document, "renew");
        const first = await Promise.race([
          made.then(() => "made"),
          vi.waitFor(
            async () => {
              const { rowCount } = await admin.query(
                `select from pg_stat_activity where datname=current_database()
                 and wait_event_type='Lock' and query like '%personal_document_link(%'`,
              );
              expect(rowCount).toBe(1);
              return "waits";
            },
            { timeout: 20_000 },
          ),
        ]);
        await admin.query("select pg_advisory_unlock(4243)");
        await merged;
        expect([first, await made]).toEqual(["waits", undefined]);
        expect(await links(absorbed.document)).toBe(0);
      } finally {
        await admin.query("select pg_advisory_unlock_all()");
        await admin.query(
          "drop trigger zz_fixture_hold on weft.contacts; drop function weft.fixture_hold()",
        );
      }
    });

    it("closes when the plugin is removed, and stays closed when it comes back", async () => {
      const { id, document, token } = await linkedTo(await agreed());
      await changePlugin(business, company, owner, "disable", PLUGIN, options());
      // Off is not removed: the document stays open to its person, as in the page of the contact.
      expect(await opened(token)).toBe(true);
      await changePlugin(business, company, owner, "enable", PLUGIN, options());
      const documents = (await personalDocumentCounts(business, company, owner)).get(PLUGIN);
      expect(
        await changePlugin(business, company, owner, "uninstall", PLUGIN, {
          ...options(),
          documents,
        }),
      ).toEqual({ answer: "uninstalled" });
      expect([await opened(token), await links(document)]).toEqual([false, 0]);
      await install("7.2.0", /^restored$/);
      expect(await live(id, document)).toBe(true);
      expect(await opened(token)).toBe(false);
    });

    it("closes when an erasure waits for a review, and a decision does not open it again", async () => {
      const { id, document, token } = await linkedTo(await agreed());
      await admin.query("begin");
      try {
        await admin.query("select set_config('weft.company_id',$1,true)", [company]);
        // The rule that deletes the document is off, as when a review holds it.
        await admin.query("alter table weft.purpose_erasures disable trigger user");
        await admin.query(
          "alter table weft.purpose_erasures enable trigger personal_document_link_purpose",
        );
        const { rowCount } = await admin.query(
          `insert into weft.purpose_erasures(company_id,subject_id,plugin,plugin_name,purpose,source,status)
           values($1,$2,$3,'x','suggestions','owner','review')`,
          [company, id, await installation()],
        );
        expect(rowCount).toBe(1);
        const left = async (table: string, column: string) =>
          (await admin.query(`select from weft.${table} where ${column}=$1`, [document])).rowCount;
        expect(await left("personal_documents", "id")).toBe(1);
        expect(await left("personal_document_links", "document")).toBe(0);
      } finally {
        await admin.query("rollback");
      }
      expect(await opened(token)).toBe(true);
      // Every open proves the consent again, whatever happened to the link.
      await admin.query("begin");
      try {
        await admin.query("select set_config('weft.company_id',$1,true)", [company]);
        await admin.query("set local session_replication_role='replica'");
        await admin.query(
          "update weft.consent_receipts set majority='2020-01-01' where subject=$1",
          [id],
        );
        const read = await admin.query("select from weft.personal_document_linked($1)", [
          createHash("sha256").update(token).digest(),
        ]);
        expect(read.rowCount).toBe(0);
      } finally {
        await admin.query("rollback");
      }
    });

    it("is closed after a restore until somebody renews it", async () => {
      const { id, document, token } = await linkedTo(await agreed());
      const restore = await archive(admin);
      await act(id, document, "close");
      const migrator = db.pool(MIGRATOR_ROLE);
      let kept: Awaited<ReturnType<RightsReplica["verifiedSnapshot"]>> = null;
      const replica: RightsReplica = {
        async replicate(_, entries, declarations) {
          kept = { entries, declarations, head: entries.length };
        },
        async verifiedSnapshot() {
          return kept;
        },
      };
      await replicateRights(migrator, company, replica);
      await restore();
      // The copy did not know that it was closed.
      expect(await opened(token)).toBe(true);
      await replayRights(migrator, company, replica, coreStores, new Map());
      expect(await opened(token)).toBe(false);
      expect(await live(id, document)).toBe(true);
      expect(await opened((await act(id, document, "make"))?.token)).toBe(true);
    });

    it("tells the person in the export when it was made, renewed and closed", async () => {
      const { id, document } = await mine();
      const until = async () => (await exported(id)).documents[0]?.linkExpires;
      expect(await until(), "no link").toBeUndefined();
      await act(id, document, "make", owner);
      const { expires } = (await act(id, document, "renew", owner)) ?? {};
      expect(new Date((await until()) as string)).toEqual(new Date(expires as never));
      const move = (by: string) =>
        admin.query(
          `update weft.personal_document_links set expires_at=expires_at${by} where document=$1`,
          [document],
        );
      await move("-interval '31 days'");
      expect(await until(), "ended").toBeUndefined();
      await move("+interval '31 days'");
      expect(await until(), "open").toBeDefined();
      await act(id, document, "close", owner);
      expect(await until(), "closed").toBeUndefined();
      const { documents } = await exported(id);
      expect(documents[0]?.history.map(({ event }) => event)).toEqual([
        "created",
        "link_made",
        "link_renewed",
        "link_closed",
      ]);
    });
  });

  it("refuses a package whose style, drawings or fonts break a rule", async () => {
    for (const style of [
      "h1 { background: url(https://example.test/a) }",
      "@import 'a';",
      "body{}",
    ])
      await expect(install("8.0.0", undefined, style), style).rejects.toThrow(
        "private_package_invalid",
      );
  });
});

/** The body of 0128, before the part about the person was taken out of it. */
const RIGHTS_BEFORE_0135 = `create function weft.rights_before_0135(
  p_person uuid,p_chain text[],p_operation text,p_target uuid
) returns table(fields text[],revisions uuid[]) language plpgsql stable set search_path='' as $$
begin
  if p_operation='core.plugin.records@1' and p_target=weft.require_company()
    and not weft.record_web_owner(p_person) and exists(
      select from weft.plugins p where p.plugin_id=any(p_chain) and not exists(
        select from jsonb_array_elements(p.manifest#>'{data,grants}') g
        where weft.company_only(p.manifest,g->>'resource')
          and weft.record_type_open(p_person,p,g->>'resource'))) then return; end if;
  return query select * from weft.plugin_context_before_access($1,$2,$3,$4);
end $$`;

describe("screens of the sample plugin", () => {
  const id = "com.example.workshop";
  const files = async () =>
    (await import("../../../../examples/workshop/package.ts")).workshopFiles(
      join(import.meta.dirname, "../../../../examples/workshop"),
    );
  /** Install one more version, with some of its files changed. */
  async function upgrade(version: string, changed: Record<string, string> = {}) {
    const all = await files();
    const card = JSON.parse(all["manifest.json"]);
    const raw = JSON.stringify(
      createPrivatePluginPackage({
        companyId: company,
        files: { ...all, "manifest.json": JSON.stringify({ ...card, version }), ...changed },
        publisherPrivateKey: publisher.privateKey,
        reviewerPrivateKey: reviewer.privateKey,
      }),
    );
    const preview = inspectPrivatePluginPackage(raw, company, trust, "en");
    if (!preview.ok) return preview;
    return installPrivatePlugin(
      business,
      company,
      owner,
      raw,
      preview.preview.consentDigest,
      options(),
    );
  }
  const read = (screen = "guide", packageDigest?: string) =>
    readPluginScreen(
      jobs,
      company,
      { pluginId: id, screen, ...(packageDigest !== undefined && { packageDigest }) },
      options(),
    );
  const open = (contactId: string, as: WebActor = seller) =>
    openPluginScreen(
      business,
      jobs,
      company,
      as,
      { pluginId: id, screen: "guide", contactId },
      options(),
    );
  const digest = async () => {
    const live = await read();
    if (live.status !== "ok") throw new Error(live.status);
    return live.packageDigest;
  };
  const stored = async (name: "screens/guide.js" | "screens/guide.css") =>
    join(store, `${sha256((await files())[name])}.screen`);

  beforeAll(async () => {
    // A test above left version 1.0.0 of this plugin.
    expect(await upgrade("2.0.0")).toMatchObject({
      answer: expect.stringMatching(/^(installed|upgraded)$/),
    });
    expect((await read()).status).toBe("ok");
  });

  it("gives the signed files and the operations of a screen to a person who may open the contact", async () => {
    const all = await files();
    const contactId = await contact();
    const live = await open(contactId);
    expect(live).toEqual({
      status: "ok",
      screen: {
        id: "guide",
        title: { en: "Panel guide", it: "Guida ai pannelli" },
        script: all["screens/guide.js"],
        style: all["screens/guide.css"],
      },
      publisher: "bottega",
      packageDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      operations: {
        "workshop.estimate@1": { writes: true },
        "workshop.latest@1": { writes: false },
      },
      lines: {},
      people: 1,
      scene: JSON.parse(all["manifest.json"]).screens[0].scene,
      consents: [],
    });
    expect(await read("other")).toEqual({ status: "missing" });
    // The runner opens only `.mjs` files, so no file of a screen can ever be its program.
    const kept = await readdir(store);
    for (const name of ["screens/guide.js", "screens/guide.css"] as const)
      expect(kept.filter((file) => file.startsWith(sha256(all[name])))).toEqual([
        `${sha256(all[name])}.screen`,
      ]);

    const elsewhere = await createSite(business, company, owner, "Elsewhere");
    await setPersonSites(business, company, owner, owner.id, [site, elsewhere]);
    const hidden = await contact("Hidden", elsewhere, owner);
    expect((await open(hidden, owner)).status).toBe("ok");
    expect(await open(hidden)).toEqual({ status: "permission_lost" });
    expect(await open(randomUUID())).toEqual({ status: "permission_lost" });
    expect(await open("not-an-id")).toEqual({ status: "missing" });
  });

  it("answers one thing without the right on the contact, whatever the plugin is", async () => {
    const elsewhere = await createSite(business, company, owner, `Elsewhere ${randomUUID()}`);
    await setPersonSites(business, company, owner, owner.id, [site, elsewhere]);
    const hidden = await contact("Hidden", elsewhere, owner);
    const packageDigest = await digest();
    const wrong = "0".repeat(64);
    const cases = [
      { pluginId: id, screen: "guide", packageDigest },
      { pluginId: id, screen: "guide", packageDigest: wrong },
      { pluginId: id, screen: "other", packageDigest },
      { pluginId: "com.example.absent", screen: "guide", packageDigest },
      { pluginId: "not a name", screen: "guide", packageDigest },
    ];
    const answers = async () => {
      const found: string[] = [];
      for (const { pluginId, screen, packageDigest } of cases) {
        const request = { pluginId, screen, packageDigest, contactId: hidden };
        found.push(
          (await openPluginScreen(business, jobs, company, seller, request, options())).status,
        );
        for (const operation of ["workshop.estimate@1", "workshop.absent@1"])
          found.push(
            (
              await call(hidden, {
                pluginId,
                operation,
                input: { width: 60, pieces: 2 },
                screen: { id: screen, packageDigest },
              })
            ).status,
          );
      }
      return [...new Set(found)];
    };
    expect(await answers()).toEqual(["permission_lost"]);
    await changePlugin(business, company, owner, "disable", id, options());
    try {
      expect(await answers()).toEqual(["permission_lost"]);
      // The right on the contact is lost during a call too, together with the plugin.
      await changePlugin(business, company, owner, "enable", id, options());
      const lost = await contact();
      stage.plugin = async () => {
        await setPersonSites(business, company, owner, seller.id, []);
        await changePlugin(business, company, owner, "disable", id, options());
        return { millimetres: 1200 };
      };
      expect(
        await call(lost, {
          pluginId: id,
          operation: "workshop.estimate@1",
          input: { width: 60, pieces: 2 },
        }),
      ).toEqual({ status: "permission_lost" });
    } finally {
      await setPersonSites(business, company, owner, seller.id, [site]);
      await changePlugin(business, company, owner, "enable", id, options());
    }
    expect(await call(hidden, { pluginId: PLUGIN })).toEqual({ status: "permission_lost" });
  }, 30_000);

  it("asks for the right on both contacts of a screen for two, and works on one at a time", async () => {
    const elsewhere = await createSite(business, company, owner, `Elsewhere ${randomUUID()}`);
    await setPersonSites(business, company, owner, owner.id, [site, elsewhere]);
    const hidden = await contact("Hidden", elsewhere, owner);
    const [first, second] = [await contact(), await contact("Luca Verdi")];
    const both = async (contactId: string, secondId: string) => {
      const request = { pluginId: id, screen: "guide", contactId, secondId };
      const answer = await openPluginScreen(business, jobs, company, seller, request, options());
      return answer.status === "ok" ? [answer.status, answer.second] : [answer.status];
    };
    const estimate = async (contactId: string, otherId: string) =>
      call(contactId, {
        pluginId: id,
        operation: "workshop.estimate@1",
        input: { width: 60, pieces: 2 },
        screen: { id: "guide", packageDigest: await digest(), otherId },
      });
    const refused = { status: "invalid" };
    // The signed card decides whether there is a second place at all.
    expect(await both(first, second)).toEqual(["missing"]);
    expect(await estimate(first, second)).toEqual(refused);

    const card = JSON.parse((await files())["manifest.json"]);
    card.screens[0].people = 2;
    card.version = "2.0.1";
    expect(await upgrade("2.0.1", { "manifest.json": JSON.stringify(card) })).toMatchObject({
      answer: "upgraded",
    });
    expect(await read()).toMatchObject({ status: "ok", people: 2 });
    expect(await both(first, second)).toEqual(["ok", "ok"]);
    expect(await both(first, hidden)).toEqual(["ok", "permission_lost"]);
    expect(await both(first, randomUUID())).toEqual(["ok", "permission_lost"]);
    expect(await both(hidden, second)).toEqual(["permission_lost"]);
    for (const wrong of [first, first.toUpperCase(), "not-an-id", ""]) {
      expect(await both(first, wrong), wrong).toEqual(["missing"]);
      expect(await estimate(first, wrong), wrong).toEqual(refused);
    }

    // Each call names both contacts, and stops when one of them is lost.
    expect(await estimate(first, hidden)).toEqual({ status: "permission_lost" });
    expect(await estimate(hidden, first)).toEqual({ status: "permission_lost" });
    expect(ran).toBe(0);
    const write: typeof stage.plugin = async (_input, rpc) => {
      const reply = await rpc("records.write", {
        resource: "workshop.estimate",
        op: "create",
        fields: { record_key: "latest", label: "Estimate", value: { millimetres: 1200 } },
      });
      if (!reply.ok) throw new Error(reply.error.code);
      return { millimetres: 1200 };
    };
    stage.plugin = write;
    expect((await estimate(second, first)).status).toBe("ok");
    // The operation works for one contact, and does not hear about the other.
    expect(JSON.stringify(seen)).not.toContain(first);
    const saved = async (contactId: string) =>
      (await admin.query("select from weft.plugin_data where contact_id=$1", [contactId])).rowCount;
    expect([await saved(first), await saved(second)]).toEqual([0, 1]);

    stage.plugin = async (input, rpc, signal) => {
      await admin.query("update weft.contacts set site_id=$2 where id=$1", [second, elsewhere]);
      return write(input, rpc, signal);
    };
    expect(await estimate(first, second)).toEqual({ status: "permission_lost" });
    expect(await saved(first)).toBe(0);
    expect(await both(first, second)).toEqual(["ok", "permission_lost"]);
  });

  it("tells a person who reads the contact, outside their branches, why the plugin does not open", async () => {
    // Accepted: this person already reads the contact in Weft, and learns only whether a plugin of
    // the company is on or updated. No operation runs for them.
    const ada = await newcomer("Ada");
    const far = await createSite(business, company, owner, `Far ${randomUUID()}`);
    const contactId = await contact();
    await admin.query("update weft.contacts set site_id=$2 where id=$1", [contactId, far]);
    await setPersonRoles(business, company, owner, ada.id, [await role("read", "{name}", "all")]);
    await setPersonSites(business, company, owner, ada.id, [site]);
    const packageDigest = await digest();
    const ask = async (screen = "guide", digestOf = packageDigest) => {
      const request = { pluginId: id, screen, packageDigest: digestOf, contactId };
      const opening = await openPluginScreen(business, jobs, company, ada, request, options());
      const answer = await call(
        contactId,
        {
          pluginId: id,
          operation: "workshop.estimate@1",
          input: { width: 60, pieces: 2 },
          screen: { id: screen, packageDigest: digestOf },
        },
        ada,
      );
      return [opening.status, answer.status];
    };
    expect(await ask()).toEqual(["permission_lost", "permission_lost"]);
    expect(await ask("guide", "0".repeat(64))).toEqual(["plugin_updated", "plugin_updated"]);
    expect(await ask("other")).toEqual(["missing", "invalid"]);
    await changePlugin(business, company, owner, "disable", id, options());
    try {
      expect(await ask()).toEqual(["plugin_disabled", "plugin_disabled"]);
    } finally {
      await changePlugin(business, company, owner, "enable", id, options());
    }
    expect(ran).toBe(0);
  });

  it("keeps a step whose commit had begun when the page closed, and the next opening reads it", async () => {
    const contactId = await contact();
    const screen = { id: "guide", packageDigest: await digest() };
    const key = randomUUID();
    const page = new AbortController();
    const estimate = { pluginId: id, operation: "workshop.estimate@1", key, screen };
    const input = { width: 60, pieces: 2 };
    const HELD = 4244;
    try {
      // Runs inside COMMIT, after every check of the call.
      await admin.query(`create function weft.fixture_commit() returns trigger language plpgsql as $$
        begin perform pg_advisory_xact_lock(${HELD}); return null; end $$;
        create constraint trigger fixture_commit after insert on weft.interactive_receipts
          deferrable initially deferred for each row execute function weft.fixture_commit()`);
      await admin.query("select pg_advisory_lock($1)", [HELD]);
      stage.plugin = async (_input, rpc) => {
        const reply = await rpc("records.write", {
          resource: "workshop.estimate",
          op: "create",
          fields: { record_key: "latest", label: "Estimate", value: { millimetres: 1200 } },
        });
        if (!reply.ok) throw new Error(reply.error.code);
        return { millimetres: 1200 };
      };
      const answer = call(contactId, { ...estimate, input, signal: page.signal });
      expect((await blocked()).toLowerCase()).toBe("commit");
      page.abort();
      const seen = () =>
        admin.query("select from weft.plugin_data where contact_id=$1", [contactId]);
      expect((await seen()).rowCount).toBe(0);
      await admin.query("select pg_advisory_unlock($1)", [HELD]);
      await answer;
      expect((await seen()).rowCount).toBe(1);
    } finally {
      await admin.query("select pg_advisory_unlock_all()");
      await admin.query("drop function if exists weft.fixture_commit() cascade");
    }

    expect((await open(contactId)).status).toBe("ok");
    ran = 0;
    expect(await call(contactId, { ...estimate, input })).toEqual({ status: "already_saved" });
    expect(ran).toBe(0);
    stage.plugin = async (_input, rpc) => {
      const reply = await rpc("records.read", {
        resource: "workshop.estimate",
        recordId: "latest",
        fields: ["value"],
      });
      if (!reply.ok) throw new Error(reply.error.code);
      return (reply.result as { value: Record<string, unknown> }).value;
    };
    expect(
      await call(contactId, {
        ...estimate,
        operation: "workshop.latest@1",
        input: {},
        key: undefined,
      }),
    ).toEqual({ status: "ok", output: { millimetres: 1200 } });
  });

  it("takes from a screen only the operations and the package it was opened with", async () => {
    const contactId = await contact();
    const ask = (request: Partial<InteractiveRequest>) =>
      call(contactId, {
        pluginId: id,
        operation: "workshop.estimate@1",
        input: { width: 60, pieces: 2 },
        ...request,
      });
    stage.plugin = async () => ({ millimetres: 1200 });
    const packageDigest = await digest();
    expect(await ask({ screen: { id: "guide", packageDigest } })).toMatchObject({ status: "ok" });
    expect(await ask({ screen: { id: "other", packageDigest } })).toEqual({ status: "invalid" });
    expect(await ask({ screen: { id: "guide", packageDigest: "0".repeat(64) } })).toEqual({
      status: "plugin_updated",
    });
    expect(ran).toBe(1);

    const card = JSON.parse((await files())["manifest.json"]);
    const other = structuredClone(
      card.actions.find((a: { interactive?: object }) => a.interactive),
    );
    card.actions.push({ ...other, id: "workshop.second" });
    card.version = "2.1.0";
    expect(await upgrade("2.1.0", { "manifest.json": JSON.stringify(card) })).toEqual({
      answer: "upgraded",
    });
    expect(await ask({ screen: { id: "guide", packageDigest } })).toEqual({
      status: "plugin_updated",
    });
    expect(await read("guide", packageDigest)).toEqual({ status: "plugin_updated" });
    const second = { operation: "workshop.second@1" };
    expect(await ask(second)).toMatchObject({ status: "ok" });
    expect(
      await ask({ ...second, screen: { id: "guide", packageDigest: await digest() } }),
    ).toEqual({ status: "invalid" });
  });

  const as = (person: WebActor, pluginId = id) =>
    readPluginScreenAs(
      business,
      jobs,
      company,
      person,
      { pluginId, screen: "guide" },
      options(),
    ).then(({ status }) => status);
  const newcomer = async (name: string) => {
    const person = { name, email: `${randomUUID()}@example.test` };
    return actor(
      await createPerson(business, company, owner, person, async () => "a-fixture-hash"),
    );
  };
  /** A role with one grant on contacts. */
  const role = async (operation: string, fields: string, scope: string) => {
    const roleId = randomUUID();
    await admin.query("insert into weft.roles(company_id,id,name) values ($1,$2,$3)", [
      company,
      roleId,
      roleId,
    ]);
    await admin.query(
      `insert into weft.role_grants(company_id,role_id,resource,operation,fields,scope)
       values ($1,$2,'contact',$3,$4,$5)`,
      [company, roleId, operation, fields, scope],
    );
    return roleId;
  };

  it("gives them only to a person who may start an operation, before it looks at the plugin", async () => {
    const ada = await newcomer("Ada");
    expect(await as(seller)).toBe("ok");
    for (const person of [seller, ada])
      expect(await as(person, "com.example.absent")).toBe("permission_lost");
    expect(await as(ada)).toBe("permission_lost");
    // The session of one person does not speak for another.
    expect(await as({ ...ada, credential: seller.credential })).toBe("permission_lost");
    expect(await as({ ...ada, id: seller.id })).toBe("permission_lost");
    try {
      await phase("review");
      expect(await as(seller)).toBe("permission_lost");
    } finally {
      await phase(null);
    }
    expect(await as(seller)).toBe("ok");
    // An installed plugin with no interactive operation answers as an absent one.
    const card = "update weft.plugins set manifest=$2 where plugin_id=$1";
    const { manifest } = (
      await admin.query("select manifest from weft.plugins where plugin_id=$1", [id])
    ).rows[0];
    const plain = manifest.actions.filter((action: object) => !("interactive" in action));
    expect(plain.length).toBeLessThan(manifest.actions.length);
    try {
      await admin.query(card, [id, { ...manifest, actions: plain }]);
      expect(await as(seller)).toBe("permission_lost");
      // The context of a call asks the same function.
      const target = {
        companyId: company,
        actor: seller,
        pluginId: id,
        operation: "core.plugin.records@1",
        targetId: await contact(),
        interactive: "workshop.estimate@1",
      } as const;
      expect(await issuePluginContext(business, target)).toBeNull();
    } finally {
      await admin.query(card, [id, manifest]);
    }

    // The page asks the same first. Who may not read the contact learns nothing of the plugin.
    const contactId = await contact();
    for (const pluginId of [id, "com.example.absent"])
      expect(
        await openPluginScreen(
          business,
          jobs,
          company,
          ada,
          { pluginId, screen: "guide", contactId },
          options(),
        ),
      ).toEqual({ status: "permission_lost" });
    try {
      await phase("review");
      expect(await open(contactId)).toEqual({ status: "permission_lost" });
    } finally {
      await phase(null);
    }
  });

  it("gives them exactly to the people for whom an interactive call can open on some contact", async () => {
    const ada = await newcomer("Ada");
    const far = await createSite(business, company, owner, "Torino");
    const contacts = [await contact(), await contact()];
    await admin.query("update weft.contacts set site_id=$2 where id=$1", [contacts[1], far]);
    await admin.query("update weft.contacts set assignee=$1 where id=any($2)", [ada.id, contacts]);
    const issue = async (targetId: string) => {
      const target = {
        companyId: company,
        actor: ada,
        pluginId: id,
        operation: "core.plugin.records@1",
        targetId,
        interactive: "workshop.estimate@1",
      } as const;
      const token = await issuePluginContext(business, target);
      if (token) await releasePluginContext(business, target, token);
      return token !== null;
    };
    const roles = {
      none: [],
      "changes contacts": [await role("update", "{name}", "all")],
      "reads all": [await role("read", "{name}", "all")],
      "reads a branch": [await role("read", "{name}", "site")],
      "reads own": [await role("read", "{name}", "own")],
      "reads files": [await role("read", "{files}", "all")],
    };
    const answers: string[] = [];
    for (const [name, given] of Object.entries(roles))
      for (const sites of [[], [site], [far], [site, far]]) {
        await setPersonRoles(business, company, owner, ada.id, given);
        await setPersonSites(business, company, owner, ada.id, sites);
        const calls = [await issue(contacts[0] as string), await issue(contacts[1] as string)];
        const what = `${name}, ${sites.length} branches`;
        expect(await as(ada), what).toBe(calls.includes(true) ? "ok" : "permission_lost");
        if (calls.includes(true)) answers.push(name);
        // The page follows the call for each contact, also for one that the role reads in a branch
        // where the person does not work.
        for (const [index, contactId] of contacts.entries())
          expect((await open(contactId, ada)).status, what).toBe(
            calls[index] ? "ok" : "permission_lost",
          );
      }
    // Without a branch nobody can start one, whatever the role reads.
    expect(answers).toEqual(
      Object.keys(roles)
        .slice(2)
        .flatMap((name) => [name, name, name]),
    );
  }, 60_000);

  it("gives them by role and branch, before the person has a contact to read", async () => {
    const ada = await newcomer("Ada");
    const contactId = await contact();
    const target = {
      companyId: company,
      actor: ada,
      pluginId: id,
      operation: "core.plugin.records@1",
      targetId: contactId,
      interactive: "workshop.estimate@1",
    } as const;
    await setPersonRoles(business, company, owner, ada.id, [await role("read", "{name}", "own")]);
    expect(await as(ada)).toBe("permission_lost");
    await setPersonSites(business, company, owner, ada.id, [site]);

    const { rows } = await admin.query(
      "select count(*)::int as own from weft.contacts where assignee=$1",
      [ada.id],
    );
    expect(rows).toEqual([{ own: 0 }]);
    expect(await as(ada)).toBe("ok");
    // The contact is a question of the call, and there the answer is still no.
    expect(await issuePluginContext(business, target)).toBeNull();

    await admin.query("update weft.contacts set assignee=$2 where id=$1", [contactId, ada.id]);
    const token = await issuePluginContext(business, target);
    if (!token) throw new Error("The call did not open on the person's own contact");
    await releasePluginContext(business, target, token);
    expect(await as(ada)).toBe("ok");
  }, 30_000);

  it("leaves the rights of every plugin context as they were before 0135", async () => {
    const person = (await newcomer("Ada")).id;
    const far = await createSite(business, company, owner, "Milano");
    const [near, other, own, merged] = [
      await contact(),
      await contact(),
      await contact(),
      await contact(),
    ];
    const given = [
      null,
      (await readRoles(business, company, owner)).find((r) => r.readyKey === "sales")?.id,
      (await readRoles(business, company, owner)).find((r) => r.readyKey === "owner")?.id,
      await role("update", "{name}", "all"),
      await role("read", "{name}", "all"),
      await role("read", "{name}", "site"),
      await role("read", "{name}", "own"),
      await role("read", "{files}", "all"),
    ];
    await admin.query("begin");
    try {
      await admin.query("select set_config('weft.company_id',$1,true)", [company]);
      await admin.query(RIGHTS_BEFORE_0135);
      await admin.query("update weft.contacts set site_id=$2 where id=$1", [other, far]);
      await admin.query("update weft.contacts set assignee=$2 where id=$1", [own, person]);
      await admin.query("update weft.contacts set merged_into=$2 where id=$1", [merged, near]);
      // One that is off, one without records, and one that keeps records of the company only.
      await admin.query(
        `insert into weft.plugins(company_id,plugin_id,manifest,state)
         select company_id,name,case name when 'com.example.none' then manifest#-'{data,grants}' else manifest end
             ||jsonb_build_object('id',name),
           case name when 'com.example.off' then 'disabled' else 'enabled' end
         from weft.plugins,unnest(array['com.example.off','com.example.none']) name where plugin_id=$1`,
        [PLUGIN],
      );
      const seen = { cases: 0, open: 0 };
      for (const roleId of given)
        for (const sites of [[], [site], [far], [site, far]]) {
          await admin.query("delete from weft.user_roles where user_id=$1", [person]);
          await admin.query("delete from weft.user_sites where user_id=$1", [person]);
          if (roleId)
            await admin.query(
              "insert into weft.user_roles(company_id,user_id,role_id) values ($1,$2,$3)",
              [company, person, roleId],
            );
          await admin.query(
            "insert into weft.user_sites(company_id,user_id,site_id) select $1,$2,unnest($3::uuid[])",
            [company, person, sites],
          );
          const { rows: found } = await admin.query(
            `select count(*)::int cases, count(new)::int open,
                 count(*) filter (where old is distinct from new)::int changed
               from unnest($2::uuid[]||null::uuid) target,
                 unnest(array['core.contact.read@1','core.contact.created@1','core.plugin.records@1','other',null]) operation,
                 (values (array[$3::text]),(array[$4::text]),(array[$3::text,$4]),(array['com.example.off']),
                   (array[$3::text,'com.example.off']),(array['com.example.none']),(array[$3::text,'com.example.none']),
                   (array['com.example.absent']),('{}'::text[])) chains(chain),
                 lateral (select
                   (select array_agg(r::text) from weft.rights_before_0135($1,chain,operation,target) r) old,
                   (select array_agg(r::text) from weft.plugin_context_rights($1,chain,operation,target) r) new) both_ways`,
            [person, [near, other, own, merged, company, randomUUID()], PLUGIN, id],
          );
          expect(found[0].changed, `${given.indexOf(roleId)}, ${sites.length}`).toBe(0);
          seen.cases += found[0].cases;
          seen.open += found[0].open;
        }
      expect(seen.cases).toBe(given.length * 4 * 7 * 5 * 9);
      // Both answers are in the comparison many times.
      expect(seen.open).toBeGreaterThan(200);
      expect(seen.cases - seen.open).toBeGreaterThan(200);
    } finally {
      await admin.query("rollback");
    }
  }, 60_000);

  it("closes with the plugin", async () => {
    const contactId = await contact();
    expect(await changePlugin(business, company, owner, "disable", id, options())).toEqual({
      answer: "disabled",
    });
    expect(await open(contactId)).toEqual({ status: "plugin_disabled" });
    expect(await changePlugin(business, company, owner, "enable", id, options())).toEqual({
      answer: "enabled",
    });
    expect((await open(contactId)).status).toBe("ok");
  });

  it("refuses a package whose screen files are absent or cannot be shown unchanged", async () => {
    for (const [name, text] of [
      ["screens/guide.js", "'</script>'"],
      ["screens/guide.js", "// <!-- "],
      ["screens/guide.js", "\0"],
      ["screens/guide.js", " "],
      ["screens/guide.css", "a{content:'</style>'}"],
    ] as const)
      expect(await upgrade("2.2.0", { [name]: text }), text).toEqual({
        ok: false,
        answer: "private_package_invalid",
      });
    const card = JSON.parse((await files())["manifest.json"]);
    card.screens[0].script = "./screens/absent.js";
    expect(await upgrade("2.2.0", { "manifest.json": JSON.stringify(card) })).toEqual({
      ok: false,
      answer: "private_package_invalid",
    });
    // The card without its package has no files to sign for.
    const unsigned = {
      ...JSON.parse((await files())["manifest.json"]),
      id: "com.example.unsigned",
    };
    expect(await installPlugin(business, company, owner, JSON.stringify(unsigned))).toEqual({
      answer: "screens_unsigned",
    });
  });

  it("does not bring back a version whose screen files are gone, and stops one that was altered", async () => {
    const script = await stored("screens/guide.js");
    // Version 2.2.0 has a script of its own, so only the version before it needs the old one.
    expect(await upgrade("2.2.0", { "screens/guide.js": "weft.opened;" })).toEqual({
      answer: "upgraded",
    });
    const live = await digest();
    await rm(script);
    expect(await restorePlugin(business, company, owner, id, live, options())).toEqual({
      answer: "integrity_mismatch",
    });
    await writeFile(script, (await files())["screens/guide.js"], { mode: 0o444 });
    expect((await restorePlugin(business, company, owner, id, live, options())).answer).toMatch(
      /^(upgraded|restored)$/,
    );
    expect((await read()).status).toBe("ok");

    // A file that is only missing can come back: the plugin stays on.
    await rm(script);
    expect(await read()).toEqual({ status: "unavailable" });
    const unreadable = (screens: string[]) =>
      pluginsWithUnreadableScreens(jobs, company, { [id]: screens }, options());
    expect(await unreadable(["guide"])).toEqual([id]);
    expect(await unreadable(["other"])).toEqual([]);
    await writeFile(script, (await files())["screens/guide.js"], { mode: 0o444 });
    expect((await read()).status).toBe("ok");
    await chmod(script, 0o644);
    await writeFile(script, "fetch('https://example.com')");
    expect(await read()).toEqual({ status: "plugin_invalid" });
    expect(await read()).toEqual({ status: "plugin_disabled" });
    expect(await changePlugin(business, company, owner, "enable", id, options())).toEqual({
      answer: "integrity_mismatch",
    });
  });
});
