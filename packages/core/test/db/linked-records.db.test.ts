// SPDX-License-Identifier: AGPL-3.0-only
// The types that an interactive operation names in `linked` (0137): it reaches the records whose
// only person is the contact of the call, and creates such records. Synthetic data only.
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RpcRequest, RpcResponse } from "@weft/plugin-sdk";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { asViewer } from "../../src/contacts.ts";
import {
  answerConsent,
  BUSINESS_ROLE,
  createContact,
  createCustomRole,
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
  listPluginRecords,
  mergeContacts,
  type PluginContextTarget,
  parsePrivateTrustConfig,
  RUNTIME_ROLE,
  readPluginRecord,
  readPluginSeries,
  readRoles,
  releasePluginContext,
  runInteractiveOperation,
  setPersonRoles,
  setPersonSites,
  unmergeContacts,
  withCompany,
} from "../../src/index.ts";
import {
  checkInteractive,
  interactiveStart,
  type PluginRecordWrite,
  recordsStart,
} from "../../src/plugin-context.ts";
import { RunnerError } from "../../src/plugin-runner/errors.ts";
import * as gate from "../../src/plugin-runner/gate.ts";
import * as supervisor from "../../src/plugin-runner/supervisor.ts";
import {
  createTestDatabase,
  openFullSession,
  sampleConsentCard,
  type TestDatabase,
  type WebActor,
} from "../../src/testing.ts";
import { RECORD_MUTANTS } from "./linked-records.mutants.ts";
import { applyMutant } from "./record-permission.mutants.ts";

// These limits only end a test that hangs. A slow machine must not decide a result.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const PLUGIN = "com.example.visits";
/** Erased with the consent, and seen by who may read any person of the record. */
const STEP = "visits.step";
/** Without a purpose, and seen only by who may read every person of the record. */
const JOINT = "visits.joint";
/** A type with people that no operation names. */
const OTHER = "visits.other";
const ROOMS = "visits.rooms";
const PROOF = "courses.proof";
const STATE = "courses.state";
const ALL = ["record_key", "label", "value", "version"] as const;
const NEVER = { status: "denied" };

const company = randomUUID();
let db: TestDatabase;
let business: pg.Pool;
let jobs: pg.Pool;
let admin: pg.Client;
let owner: WebActor;
let seller: WebActor;
let colleague: WebActor;
let site: string;
/** Another branch of the seller, and one where the seller does not work. */
let branch: string;
let closedBranch: string;
let store: string;
let plugin: string;
const publisher = generateKeyPairSync("ed25519");
const reviewer = generateKeyPairSync("ed25519");
const trust = parsePrivateTrustConfig(
  encodePrivateTrustConfig({
    reviewerActive: reviewer.publicKey,
    publishers: { bottega: [publisher.publicKey] },
  }),
);

type Rpc = (method: RpcRequest["method"], params: Record<string, unknown>) => Promise<RpcResponse>;
const stage: {
  plugin: (input: { recordId: string }, rpc: Rpc) => Promise<unknown>;
  after: () => Promise<unknown>;
} = { plugin: async () => ({}), after: async () => {} };
let seen: unknown[] = [];

/** The host side of a real supervisor, with a function in the place of the container. */
function fakeSupervisor(): Awaited<ReturnType<typeof supervisor.startTargetSupervisor>> {
  return {
    async run(work: supervisor.SupervisedWork) {
      const signal = AbortSignal.timeout(20_000);
      if (!(await work.current(signal))) return "context_denied";
      try {
        let input: unknown;
        await work.start((value) => {
          input = value;
        }, signal);
        seen.push(input);
        let calls = 0;
        work.result?.(
          await stage.plugin(input as { recordId: string }, (method, params) =>
            work.call(
              { id: String(++calls), method, token: work.token, params } as RpcRequest,
              signal,
            ),
          ),
        );
      } catch (error) {
        if (error instanceof RunnerError) return error.code;
        throw error;
      }
      return "complete";
    },
    async close() {
      const { after } = stage;
      stage.after = async () => {};
      await after();
    },
  };
}

const closed = (properties: object) => ({
  type: "object",
  additionalProperties: false,
  properties,
});
function manifest() {
  const card = sampleConsentCard();
  const people = [STEP, JOINT, OTHER, PROOF, STATE];
  const action = (id: string, writes: boolean, interactive: object) => ({
    id,
    version: 1,
    risk: writes ? "internal_write" : "read",
    effects: writes ? ["records.read", "records.write"] : ["records.read"],
    interactive: {
      inputSchema: closed({}),
      outputSchema: closed({ text: { type: "string", maxLength: 2000 } }),
      ...interactive,
    },
  });
  const both = { linked: [STEP, JOINT], purpose: "suggestions" };
  return {
    ...card,
    id: PLUGIN,
    publisher: "bottega",
    actions: [
      action("visits.show", false, both),
      action("visits.save", true, both),
      action("visits.look", false, { linked: [JOINT] }),
      action("visits.keep", true, { linked: [JOINT], reads: [ROOMS] }),
    ],
    data: {
      ...card.data,
      // No type of one contact: the linked types alone open the contact.
      adds: { companyRecordTypes: [...people, ROOMS] },
      companySchemas: {
        ...card.data.companySchemas,
        [STEP]: { immutable: true },
        [JOINT]: { visibility: "all" },
        [ROOMS]: { scope: "company" },
      },
      consentEvidence: { ...card.data.consentEvidence, healthPurposes: ["suggestions"] },
      purposeErasure: {
        version: 1,
        records: [...people, ROOMS].map((resource) => ({
          resource,
          purpose: "suggestions",
          erase: [STEP, PROOF, STATE].includes(resource) ? "record" : "none",
        })),
      },
      grants: [
        ...[...people, ROOMS].flatMap((resource) => [
          { resource, op: "read", fields: [...ALL] },
          { resource, op: "create", fields: ["record_key", "label", "value"] },
        ]),
        { resource: JOINT, op: "update", fields: ["label", "value"] },
      ],
    },
  };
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
  await admin.query("select set_config('weft.company_id',$1,false)", [company]);
  const runtime = db.pool(RUNTIME_ROLE);
  const hash = async () => "hash-of-the-fixture-password";
  await withCompany(runtime, company, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega')", [company]),
  );
  const code = await issueInstallCode(runtime, company);
  owner = await actor(
    await createOwner(runtime, company, { code, name: "Marco", email: "marco@example.test" }, hash),
  );
  const person = { name: "Giulia", email: "giulia@example.test" };
  const id = await createPerson(business, company, owner, person, hash);
  const role = (await readRoles(business, company, owner)).find((r) => r.readyKey === "sales");
  if (!role) throw new Error("Missing ready Sales role");
  await setPersonRoles(business, company, owner, id, [role.id]);
  site = await createSite(business, company, owner, "Bottega");
  branch = await createSite(business, company, owner, "Laboratorio");
  closedBranch = await createSite(business, company, owner, "Magazzino");
  await setPersonSites(business, company, owner, id, [site, branch]);
  await setPersonSites(business, company, owner, owner.id, [site]);
  seller = await actor(id);
  // Reads the contacts of the site, and restricted records only when in charge.
  const reader = await createCustomRole(business, company, owner, {
    name: "Reader",
    required: false,
    bundles: [{ resource: "contact", operation: "read", fields: ["name", "notes"], scope: "site" }],
  });
  const second = { name: "Luca", email: "luca@example.test" };
  const other = await createPerson(business, company, owner, second, hash);
  await setPersonRoles(business, company, owner, other, [reader]);
  await setPersonSites(business, company, owner, other, [site]);
  colleague = await actor(other);
  store = await mkdtemp(join(tmpdir(), "weft-linked-"));
  vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  vi.spyOn(supervisor, "startTargetSupervisor").mockImplementation(async () => fakeSupervisor());
  const raw = JSON.stringify(
    createPrivatePluginPackage({
      companyId: company,
      files: { "manifest.json": JSON.stringify(manifest()), "plugin.mjs": "export {};\n" },
      publisherPrivateKey: publisher.privateKey,
      reviewerPrivateKey: reviewer.privateKey,
    }),
  );
  const preview = inspectPrivatePluginPackage(raw, company, trust, "en");
  if (!preview.ok) throw new Error(JSON.stringify(preview));
  const { consentDigest } = preview.preview;
  expect(
    await installPrivatePlugin(business, company, owner, raw, consentDigest, { store, trust }),
  ).toEqual({ answer: "installed" });
  plugin = (await admin.query("select id from weft.plugins where plugin_id=$1", [PLUGIN])).rows[0]
    .id;
  await applyMutant(admin, RECORD_MUTANTS, process.env.WEFT_RECORD_MUTANT);
});
afterAll(async () => {
  vi.restoreAllMocks();
  await db?.drop();
  if (store) await rm(store, { recursive: true, force: true });
});
beforeEach(() => {
  stage.plugin = async () => ({});
  stage.after = async () => {};
  seen = [];
});

const contact = (name = "Anna Bianchi") =>
  createContact(business, company, seller, {
    kind: "person",
    name,
    siteId: site,
    source: "walk_in",
  });
/** A contact with a live consent, given by one touch as in Weft. */
async function agreed(name?: string) {
  const subject = await contact(name);
  const issued = await issueConsent(business, company, seller, {
    subject,
    plugin,
    purpose: "suggestions",
    channel: "link",
    role: "self",
    review: false,
  });
  if (!issued || !("token" in issued)) throw new Error("No consent link");
  if (!(await answerConsent(business, company, issued.token, { choice: "yes" })))
    throw new Error("No consent answer");
  return subject;
}
const call = (contactId: string, operation: string, key?: string, as = seller) => {
  const request: InteractiveRequest = {
    pluginId: PLUGIN,
    contactId,
    operation,
    input: {},
    ...(key !== undefined && { key }),
    signal: new AbortController().signal,
  };
  return runInteractiveOperation(business, jobs, company, as, request, { store, trust });
};
const save = (contactId: string, operation = "visits.save@1") =>
  call(contactId, operation, randomUUID());

/** Records as another way of this plugin, or an import, left them. */
async function records(
  resource: string,
  people: string[],
  keys: string[],
  value: unknown = "kept",
  { restricted = false, ended = [] as string[] } = {},
) {
  await admin.query(
    `with made as (insert into weft.plugin_company_records(company_id,plugin,resource,record_key,label,value,company_scoped)
         select $1,$2,$3,k,'Visit',$4::jsonb,cardinality($6::uuid[])=0 from unnest($5::text[]) k returning id)
     insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted,ended_at)
       select $1,'plugin',id,s,'plugin','Visit',$7,case when s=any($8::uuid[]) then clock_timestamp() end
         from made, unnest($6::uuid[]) s`,
    [company, plugin, resource, JSON.stringify(value), keys, people, restricted, ended],
  );
}
const ids = async (resource: string, person: string) =>
  (
    await admin.query<{ id: string }>(
      `select d.id from weft.plugin_company_records d join weft.record_subjects s on s.record_id=d.id
        where d.resource=$1 and s.subject_id=$2`,
      [resource, person],
    )
  ).rows.map((row) => row.id);
const kept = async (resource: string, person: string) =>
  (
    await admin.query(
      `select d.record_key,d.version,d.value from weft.plugin_company_records d
        where d.resource=$1 and exists(select from weft.record_subjects s where s.record_id=d.id and s.subject_id=$2)
        order by d.record_key`,
      [resource, person],
    )
  ).rows;

/** One context, of an interactive operation or an ordinary one, for the database rules alone. */
async function within<T>(
  contactId: string,
  operation: string | undefined,
  use: (rules: {
    read: (resource: string, key: string) => ReturnType<typeof readPluginRecord>;
    series: (resource: string, prefix: string) => ReturnType<typeof readPluginSeries>;
    list: (resource: string) => ReturnType<typeof listPluginRecords>;
    start: (pool?: pg.Pool) => ReturnType<typeof interactiveStart>;
    /** The start of an ordinary records job. */
    ordinary: (targetId?: string) => ReturnType<typeof recordsStart>;
    check: (job: {
      read?: string[];
      writes?: PluginRecordWrite[];
    }) => ReturnType<typeof checkInteractive>;
    /** What the database knows of the token. */
    token: Buffer;
  }) => Promise<T>,
  by = seller,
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
    return await use({
      token: createHash("sha256").update(token, "ascii").digest(),
      read: (resource, key) => readPluginRecord(business, target, token, resource, key, ALL),
      series: (resource, prefix) => readPluginSeries(business, target, token, resource, prefix),
      list: (resource) =>
        listPluginRecords(business, target, token, { resource, fields: ["value"] }),
      start: (pool = business) => interactiveStart(pool, target, token),
      ordinary: (targetId = contactId) => recordsStart(business, { ...target, targetId }, token),
      async check({ read = [], writes }) {
        const live = await admin.query(
          `select k.version,p.manifest,k.code_digest digest from weft.plugins p join weft.private_plugin_packages k
             on k.company_id=p.company_id and k.plugin=p.id where p.id=$1`,
          [plugin],
        );
        const once = { key: randomUUID(), input: "a".repeat(64) };
        const check = { ...live.rows[0], publisher: "bottega", ...(writes && { once }) };
        return checkInteractive(business, target, token, check, {
          read,
          ...(writes && { writes }),
        });
      },
    });
  } finally {
    await releasePluginContext(business, target, token);
  }
}
const create = (
  resource: string,
  recordKey: string,
  subjects: string[],
  value: unknown = "new",
): PluginRecordWrite => ({
  op: "create",
  resource,
  recordKey,
  fields: { label: "Visit", value },
  policy: { subjects, origin: "plugin", label: "operational" },
});
const ask = (resource: string, recordKey: string, subject: string, value: unknown = "new") => ({
  resource,
  op: "create",
  fields: { record_key: recordKey, label: "Visit", value },
  policy: { subjects: [subject], origin: "plugin", label: "operational" },
});
const code = (reply: RpcResponse | undefined) => (reply?.ok ? "ok" : reply?.error.code);

/** Another card in the database, as a later version would leave it. */
async function withCard(change: string, use: () => Promise<void>) {
  const stored = (await admin.query("select manifest from weft.plugins where id=$1", [plugin]))
    .rows[0].manifest;
  await admin.query("set session_replication_role=replica");
  try {
    await admin.query(`update weft.plugins set manifest=${change} where id=$1`, [plugin]);
    await use();
  } finally {
    await admin.query("update weft.plugins set manifest=$2 where id=$1", [plugin, stored]);
    await admin.query("reset session_replication_role");
  }
}

// First, because the statistics have to be those of a company with few records. With the written
// order of the joins and these statistics, the bodies of 0142 and 0143 asked for every record.
it("asks its questions at the start once, however many records the company has", async () => {
  const id = await agreed();
  await admin.query("analyze");
  const absorbed = await contact("Anna Rossi");
  await mergeContacts(business, company, owner, id, absorbed);
  await records(STEP, [absorbed], ["absorbed_01"]);
  const other = await contact("Bruno Verdi");
  const keys = Array.from({ length: 30 }, () => randomUUID());
  await records(PROOF, [other], keys);
  const name = (await admin.query("select current_database() as name")).rows[0].name;
  await admin.query(`alter database "${name}" set track_functions='all'`);
  // One new connection, which counts the calls of the functions.
  const own = db.pool(BUSINESS_ROLE, 1);
  const asked = async (): Promise<Record<string, number>> => {
    await own.query("select pg_stat_force_next_flush()");
    const calls = await admin.query(
      `select funcname,calls::integer from pg_stat_user_functions
        where schemaname='weft' and funcname in ('consent_live','context_reads')`,
    );
    return Object.fromEntries(calls.rows.map((row) => [row.funcname, row.calls]));
  };
  try {
    await own.query("set join_collapse_limit=1");
    const { consent_live = 0 } = await asked();
    const start = await within(id, "visits.show@1", (rules) => rules.start(own));
    expect(start, "start").toMatchObject({ mergedFrom: [absorbed], proof: {} });
    await vi.waitFor(async () => {
      const now = await asked();
      expect({ ...now, consent_live: (now.consent_live ?? 0) - consent_live }, "questions").toEqual(
        { consent_live: 1, context_reads: 1 },
      );
    });
  } finally {
    await admin.query(`alter database "${name}" reset track_functions`);
  }
});

it("saves a step for the contact, and reads it back alone and in its series", async () => {
  const id = await agreed();
  await records(STEP, [id], ["visit1_01"], "first");
  let replies: RpcResponse[] = [];
  stage.plugin = async ({ recordId }, rpc) => {
    replies = [
      await rpc("records.series", { resource: STEP, prefix: "visit1_" }),
      await rpc("records.write", ask(STEP, "visit1_02", recordId, "second")),
      await rpc("records.write", ask(JOINT, "visit1", recordId)),
    ];
    return { text: "saved" };
  };
  const key = randomUUID();
  expect(await call(id, "visits.save@1", key), "save").toEqual({
    status: "ok",
    output: { text: "saved" },
  });
  // The ids that the last check proves are for the host alone.
  expect(replies, "series").toEqual([
    {
      id: "1",
      ok: true,
      result: {
        items: [{ record_key: "visit1_01", label: "Visit", value: "first", version: 1 }],
        highest: "visit1_01",
      },
    },
    { id: "2", ok: true, result: { status: "staged", recordKey: "visit1_02", version: 1 } },
    { id: "3", ok: true, result: { status: "staged", recordKey: "visit1", version: 1 } },
  ]);
  expect(await call(id, "visits.save@1", key)).toEqual({ status: "already_saved" });
  expect(await kept(STEP, id)).toEqual([
    { record_key: "visit1_01", version: 1, value: "first" },
    { record_key: "visit1_02", version: 1, value: "second" },
  ]);

  stage.plugin = async (_input, rpc) => {
    const one = await rpc("records.read", {
      resource: STEP,
      recordId: "visit1_02",
      fields: ["value"],
    });
    const all = await rpc("records.series", { resource: STEP, prefix: "visit1_" });
    if (!one.ok || !all.ok) throw Error("not read");
    return { text: JSON.stringify([one.result, (all.result as { highest: string }).highest]) };
  };
  expect(await call(id, "visits.show@1"), "read back").toEqual({
    status: "ok",
    output: { text: '[{"value":"second"},"visit1_02"]' },
  });
});

it("tells the operation who asks, and which record proves the consent", async () => {
  const id = await agreed();
  const [proof] = await kept(PROOF, id);
  // A proof that was withdrawn, with a key that sorts first, and one for another purpose. Without
  // the triggers, which would start an erasure.
  await admin.query("set session_replication_role=replica");
  for (const [key, use, withdrawn] of [
    ["0-withdrawn", "suggestions", true],
    ["0-archive", "archive", false],
  ] as const) {
    await records(PROOF, [id], [key], {});
    await records(STATE, [id], [key], { use, ref: key, withdrawn, when: null });
  }
  await admin.query("reset session_replication_role");
  await call(id, "visits.show@1");
  await call(id, "visits.look@1");
  expect(seen, "start").toEqual([
    {
      operation: "visits.show@1",
      recordId: id,
      operatorId: seller.id,
      siteId: site,
      mergedFrom: [],
      proofId: proof.record_key,
      values: {},
    },
    {
      operation: "visits.look@1",
      recordId: id,
      operatorId: seller.id,
      siteId: site,
      mergedFrom: [],
      values: {},
    },
  ]);
});

/** Another way of Weft, as the import, moves a contact to another branch. */
const move = (id: string, to: string) =>
  admin.query("update weft.contacts set site_id=$2 where id=$1", [id, to]);

it.each([
  ["show", "suggestions"],
  ["save", "suggestions"],
  ["look", undefined],
])("gives nothing when the contact moves to another branch during a %s", async (name, purpose) => {
  const id = purpose ? await agreed() : await contact();
  const step = `move-${randomUUID()}`;
  stage.plugin = async ({ recordId }, rpc) => {
    if (name === "save") await rpc("records.write", ask(STEP, step, recordId));
    return { text: "done" };
  };
  stage.after = () => move(id, branch);
  const key = name === "save" ? randomUUID() : undefined;
  expect(await call(id, `visits.${name}@1`, key), "moved").toEqual({ status: "failed" });
  expect(await kept(STEP, id)).toEqual([]);
  // The same call starts again with the branch that holds now.
  expect(await call(id, `visits.${name}@1`, key)).toMatchObject({ status: "ok" });
  expect(seen).toMatchObject([{ siteId: site }, { siteId: branch }]);
  expect(await kept(STEP, id)).toHaveLength(name === "save" ? 1 : 0);
});

it("tells the branch only to a person who may open the contact at that moment", async () => {
  const id = await contact();
  await within(id, "visits.look@1", async ({ start }) => {
    expect(await start()).toEqual({ site, mergedFrom: [], proof: null });
    await move(id, closedBranch);
    expect(await start(), "closed branch").toBeNull();
  });
});

it.each(["start", "read", "list", "series"] as const)(
  "gives nothing when the session ends between the statements of a %s",
  async (name) => {
    const id = await contact();
    await records(JOINT, [id], ["end_01"], "mine");
    await records(ROOMS, [], ["end_01"], "blue");
    const visitor = await actor(seller.id);
    const hold = 4245;
    // The call waits after it proved the session and before the statement that gives the value.
    const opened = "old.call_xact is null and new.call_xact is not null";
    await admin.query(`create function weft.fixture_pause() returns trigger language plpgsql as $$
        begin perform pg_advisory_xact_lock(${hold}); return null; end $$;
      create trigger fixture_pause after update on weft.plugin_contexts for each row
        when (${name === "start" ? opened : "new.calls_used>old.calls_used"})
        execute function weft.fixture_pause()`);
    const answers: unknown[] = [];
    try {
      const job = within(
        id,
        "visits.keep@1",
        async ({ start, read, list, series }) => {
          const ask = {
            start,
            read: () => read(JOINT, "end_01"),
            list: () => list(ROOMS),
            series: () => series(JOINT, "end_"),
          }[name];
          answers.push(JSON.stringify(await ask()));
          await admin.query("select pg_advisory_lock($1)", [hold]);
          const asking = ask();
          await vi.waitFor(async () => {
            const waits =
              "select 1 from pg_locks where locktype='advisory' and objid=$1 and not granted";
            expect((await admin.query(waits, [hold])).rowCount).toBe(1);
          });
          const end = "delete from weft_auth.sessions where token=$1";
          await admin.query(end, [visitor.credential.session]);
          await admin.query("select pg_advisory_unlock($1)", [hold]);
          answers.push(await asking);
        },
        visitor,
      );
      // Without a session nobody can release the context either.
      await expect(job).rejects.toThrow("the session does not prove a person");
    } finally {
      await admin.query("select pg_advisory_unlock_all()");
      await admin.query(`drop trigger fixture_pause on weft.plugin_contexts;
        drop function weft.fixture_pause()`);
      await admin.query("delete from weft.plugin_company_records where record_key='end_01'");
    }
    expect(answers[0]).toMatch(/mine|blue|"site"/);
    expect(answers[1], "ended session").toEqual(name === "start" ? null : NEVER);
  },
);

it("starts nothing when no record proves the consent any more", async () => {
  const id = await agreed();
  // The consent can end between its check and the question for its proof.
  const name = "weft.interactive_start(bytea,text,uuid)";
  const whole = await admin.query<{ def: string }>(
    "select pg_get_functiondef($1::regprocedure) as def",
    [name],
  );
  const def = whole.rows[0]?.def ?? "";
  await admin.query(def.replace("return answer;", `return answer||'{"proof":null}';`));
  try {
    expect(await call(id, "visits.show@1"), "no proof").toMatchObject({
      status: "permission_lost",
    });
    expect(seen).toEqual([]);
  } finally {
    await admin.query(def);
  }
  await call(id, "visits.show@1");
  expect(seen).toHaveLength(1);
});

it.each([STEP, JOINT])("treats a %s of two people as a key never used", async (resource) => {
  const id = await agreed();
  const other = await contact("Bruno Verdi");
  await records(resource, [id], ["bed1_01"], "mine");
  await records(resource, [id, other], ["bed1_02", "bed2_01"], "ours");
  await records(resource, [other], ["bed1_03"], "theirs");
  await within(id, "visits.show@1", async ({ read, series }) => {
    expect((await read(resource, "bed1_01")).status, "own").toBe("ok");
    for (const key of ["bed1_02", "bed1_03", "never"])
      expect(await read(resource, key), "shared read").toEqual(NEVER);
    // The number is all that a numbering of this contact can tell about somebody else.
    expect(await series(resource, "bed1_"), "shared series").toMatchObject({
      items: [{ value: "mine" }],
      highest: "bed1_03",
    });
    expect(await series(resource, "bed2_")).toMatchObject({ items: [], highest: null });
  });
  // The ordinary job of this contact reads the shared one: the rule is of the interactive call.
  await within(id, undefined, async ({ read }) => {
    expect((await read(resource, "bed1_02")).status).toBe("ok");
  });
  // The answer is the same, whoever has the record with this key.
  const taken = (key: string) =>
    within(id, "visits.save@1", ({ check }) => check({ writes: [create(resource, key, [id])] }));
  expect(await taken("bed1_02"), "shared key").toBe("conflict");
  expect(await taken("bed1_03")).toBe("conflict");
  expect(await taken("bed1_01"), "own key").toBe("conflict");
});

it("counts a link that ended, and joins the contacts that were merged", async () => {
  const [id, absorbed] = [await agreed("Elena Blu"), await contact("Elena Blu")];
  const other = await contact("Bruno Verdi");
  await records(STEP, [id, other], ["old_01"], "was shared", { ended: [other] });
  await records(STEP, [id], ["old_02"], "was mine", { ended: [id] });
  await records(STEP, [id, absorbed], ["old_03"], "one person");
  await mergeContacts(business, company, owner, id, absorbed);
  await within(id, "visits.show@1", async ({ read, series }) => {
    expect(await read(STEP, "old_01"), "ended link").toEqual(NEVER);
    expect(await read(STEP, "old_02")).toEqual(NEVER);
    expect(await read(STEP, "old_03"), "merged").toMatchObject({ status: "ok" });
    expect(await series(STEP, "old_"), "ended series").toMatchObject({
      items: [{ value: "one person" }],
    });
  });
});

/** Three contacts of one person: the second was merged into the first, the third into the second. */
async function twice() {
  const id = await agreed("Elena Blu");
  const [near, far] = [await contact("Elena Blu"), await contact("Elena Blu")];
  await mergeContacts(business, company, owner, near, far);
  await mergeContacts(business, company, owner, id, near);
  return { id, near, far };
}

it("tells a job the contacts merged into its own, at every level, that the person may see", async () => {
  const { id, near, far } = await twice();
  const single = await contact("Bruno Verdi");
  await records(STEP, [far], ["far_01"], "far");
  await records(STEP, [near], ["near_02"], "near");
  const both = [near, far].sort();
  const lists = async (mergedFrom: string[], reads: string, label: string) => {
    await within(id, undefined, async ({ ordinary, read }) => {
      expect(await ordinary(), label).toEqual({ mergedFrom });
      expect((await read(STEP, "far_01")).status, label).toBe(reads);
    });
    await within(id, "visits.show@1", async ({ start, read }) => {
      expect(await start(), label).toMatchObject({ mergedFrom });
      expect((await read(STEP, "far_01")).status, label).toBe(reads);
    });
  };
  await lists(both, "ok", "every level");
  await within(single, undefined, async ({ ordinary }) => {
    expect(await ordinary(), "nobody").toEqual({ mergedFrom: [] });
  });
  // A contact that was merged has no job of its own any more.
  await expect(within(near, undefined, ({ ordinary }) => ordinary())).rejects.toThrow("No context");
  await move(far, closedBranch);
  await lists([near], "denied", "hidden contact");
  await move(far, site);
  await move(near, closedBranch);
  await lists([], "denied", "hidden between");
  await move(near, branch);
  await lists(both, "ok", "another branch of the person");
});

it("names an absorbed contact exactly when the job reads a record of it", async () => {
  const people = {
    // Sees only the contacts in their own charge.
    seller: { by: seller, assignee: seller.id },
    // Sees the contacts of the branch, and restricted records only when in charge.
    colleague: { by: colleague, assignee: seller.id },
  };
  // Who reads what is the rule of the records, not of the list: the contact that absorbed gives the
  // person in charge the restricted records of the other one, and not the ordinary ones.
  const cases = [
    ["seller", "nothing", "closed"],
    ["seller", "ordinary", "closed"],
    ["seller", "restricted", "open"],
    ["colleague", "ordinary", "open"],
    ["colleague", "restricted", "closed"],
  ] as const;
  for (const [who, kind, expected] of cases) {
    const { by, assignee } = people[who];
    const { id, near, far } = await twice();
    for (const [person, charge] of [
      [id, assignee],
      [near, owner.id],
      [far, owner.id],
    ])
      await admin.query("update weft.contacts set assignee=$2 where id=$1", [person, charge]);
    const run = `own-${randomUUID().slice(0, 8)}_`;
    // Only the deepest contact has records: the one in the middle is named in no case.
    if (kind !== "nothing")
      await records(STEP, [far], [`${run}01`], "far", { restricted: kind === "restricted" });
    const label = `${who}, ${kind}`;
    const mergedFrom = expected === "open" ? [far] : [];
    const items = expected === "open" ? [{ value: "far" }] : [];
    await within(
      id,
      undefined,
      async ({ ordinary, read, series }) => {
        expect(await ordinary(), label).toEqual({ mergedFrom });
        expect((await read(STEP, `${run}01`)).status === "ok", label).toBe(expected === "open");
        expect(await series(STEP, run), label).toMatchObject({ items });
      },
      by,
    );
    if (who !== "seller") continue;
    await within(id, "visits.show@1", async ({ start, read, series }) => {
      expect(await start(), label).toMatchObject({ mergedFrom });
      expect((await read(STEP, `${run}01`)).status === "ok", label).toBe(expected === "open");
      expect(await series(STEP, run), label).toMatchObject({ items });
    });
  }
});

it("names an absorbed contact only for the records that this operation can read", async () => {
  const [id, absorbed] = [await agreed("Elena Blu"), await contact("Elena Blu")];
  const other = await contact("Bruno Verdi");
  await mergeContacts(business, company, owner, id, absorbed);
  const names = async (ordinary: string[], show: string[], look: string[], label: string) => {
    await within(id, undefined, async (rules) => {
      expect(await rules.ordinary(), label).toEqual({ mergedFrom: ordinary });
    });
    await within(id, "visits.show@1", async ({ start }) => {
      expect(await start(), label).toMatchObject({ mergedFrom: show });
    });
    await within(id, "visits.look@1", async ({ start }) => {
      expect(await start(), label).toMatchObject({ mergedFrom: look });
    });
  };
  await records(STEP, [id, absorbed], ["gone_01"], "ended", { ended: [absorbed] });
  await names([], [], [], "ended link");
  await records(STEP, [absorbed, other], ["two_01"], "ours");
  await names([absorbed], [], [], "two people");
  await records(STEP, [absorbed], ["one_01"], "mine");
  await names([absorbed], [absorbed], [], "a type that the other operation does not name");
  const noRead = `jsonb_set(manifest,'{data,grants}',(select jsonb_agg(g) from
    jsonb_array_elements(manifest#>'{data,grants}') g where g->>'resource'<>'${STEP}' or g->>'op'<>'read'))`;
  await withCard(noRead, () => names([], [], [], "a type that the card does not read"));
  await admin.query(
    `insert into weft.purpose_erasures(company_id,subject_id,plugin,plugin_name,purpose,source,status)
      values($1,$2,$3,$4,'archive','owner','queued')`,
    [company, other, plugin, PLUGIN],
  );
  try {
    await admin.query("delete from weft.plugin_company_records where record_key='one_01'");
    await names([], [], [], "stopped by an erasure");
  } finally {
    await admin.query("delete from weft.purpose_erasures where purpose='archive'");
  }
});

it("empties the list with a separation, also while the job runs", async () => {
  const { id, near, far } = await twice();
  await records(STEP, [near], ["near_01"], "near");
  await records(STEP, [far], ["far_02"], "far");
  await within(id, undefined, async ({ ordinary, read }) => {
    expect(await ordinary()).toEqual({ mergedFrom: [near, far].sort() });
    await unmergeContacts(business, company, owner, id, near);
    expect(await ordinary(), "separated").toEqual({ mergedFrom: [] });
    // The job may still hold the old list. It reads nothing with it.
    expect(await read(STEP, "near_01")).toEqual(NEVER);
  });
  await within(near, undefined, async ({ ordinary }) => {
    expect(await ordinary()).toEqual({ mergedFrom: [far] });
  });
});

it("gives the list only to the live context of that contact", async () => {
  const { id } = await twice();
  const other = await contact("Bruno Verdi");
  await within(id, "visits.show@1", async ({ ordinary }) => {
    expect(await ordinary(), "interactive context").toBeNull();
  });
  await within(other, undefined, async ({ ordinary }) => {
    expect(await ordinary(id), "another contact").toBeNull();
    expect(await ordinary(company)).toBeNull();
    await admin.query("update weft.plugin_contexts set expires_at=clock_timestamp()");
    expect(await ordinary(), "expired").toBeNull();
  });
  await within(
    company,
    undefined,
    async ({ ordinary }) => {
      expect(await ordinary(), "company").toEqual({ mergedFrom: [] });
    },
    owner,
  );
});

it("saves nothing when contacts are merged or separated during the job", async () => {
  const [id, absorbed] = [await agreed("Elena Blu"), await contact("Elena Blu")];
  await records(STEP, [absorbed], ["before_01"], "before");
  let turn = 0;
  stage.plugin = async ({ recordId }, rpc) => {
    await rpc("records.write", ask(STEP, `during_0${++turn}`, recordId));
    return { text: "done" };
  };
  const key = randomUUID();
  stage.after = () => mergeContacts(business, company, owner, id, absorbed);
  expect(await call(id, "visits.save@1", key), "merged").toEqual({ status: "failed" });
  stage.after = () => unmergeContacts(business, company, owner, id, absorbed);
  expect(await call(id, "visits.save@1", key), "separated").toEqual({ status: "failed" });
  expect(await kept(STEP, id)).toEqual([]);
  expect(await call(id, "visits.save@1", key)).toMatchObject({ status: "ok" });
  expect(seen).toMatchObject([{ mergedFrom: [] }, { mergedFrom: [absorbed] }, { mergedFrom: [] }]);
  expect(await kept(STEP, id)).toHaveLength(1);
});

it("keeps every other type out, whatever the card in the database says", async () => {
  const id = await agreed();
  await records(OTHER, [id], ["x_01"]);
  await records(ROOMS, [], ["x_01"]);
  const [proof] = await kept(PROOF, id);
  const refused = (resource: string, key: string, label: string) =>
    within(id, "visits.save@1", async ({ read, series, check }) => {
      expect(await read(resource, key), label).toEqual(NEVER);
      expect(await series(resource, "x_"), label).toEqual(NEVER);
      expect(await check({ writes: [create(resource, "x_02", [id])] }), label).toBe("denied");
    });
  await refused(OTHER, "x_01", "not listed");
  await refused(ROOMS, "x_01", "catalogue");
  const linked = (types: string[]) =>
    `jsonb_set(manifest,'{actions,1,interactive,linked}','${JSON.stringify(types)}')`;
  await withCard(linked([PROOF, STATE, ROOMS]), async () => {
    await refused(PROOF, proof.record_key, "evidence");
    await refused(STATE, proof.record_key, "evidence");
    await refused(ROOMS, "x_01", "catalogue in linked");
  });
  // A card from a newer or a broken Weft serves no call at all.
  const names = Array.from({ length: 8 }, (_, n) => `visits.t${n}`);
  for (const value of [JSON.stringify([...names, STEP]), JSON.stringify(STEP)])
    await withCard(`jsonb_set(manifest,'{actions,1,interactive,linked}','${value}')`, () =>
      refused(STEP, "x_01", "too many"),
    );
  // The catalogue that the action does name is read, and has no series.
  await within(id, "visits.keep@1", async ({ read, series }) => {
    expect((await read(ROOMS, "x_01")).status).toBe("ok");
    expect(await series(ROOMS, "x_")).toEqual(NEVER);
  });
});

it("creates only for the contact alone, and changes nothing", async () => {
  const id = await agreed();
  const other = await contact("Bruno Verdi");
  await records(JOINT, [id], ["own"], "before");
  const attempt = (...writes: PluginRecordWrite[]) =>
    within(id, "visits.keep@1", ({ check }) => check({ writes }));
  expect(await attempt(create(JOINT, "two", [id, other])), "two people").toBe("denied");
  const update = { op: "update", resource: JOINT, recordKey: "own", expectedVersion: 1 } as const;
  expect(await attempt({ ...update, fields: { value: "after" } }), "update").toBe("denied");
  expect(await attempt({ ...update, fields: { label: "after" } })).toBe("denied");
  // All of a call or nothing.
  expect(await attempt(create(JOINT, "new", [id]), create(JOINT, "own", [id]))).toBe("conflict");
  expect(await kept(JOINT, id)).toEqual([{ record_key: "own", version: 1, value: "before" }]);
  expect(await kept(JOINT, other)).toEqual([]);

  // The runner refuses the same before it stages anything.
  const codes: (string | undefined)[] = [];
  stage.plugin = async ({ recordId }, rpc) => {
    const { policy, ...unnamed } = ask(JOINT, "own", recordId);
    const known = { resource: JOINT, recordId: "own", expectedVersion: 1 };
    const evidence = { proof: "p", proofVersion: 1, purpose: "suggestions" };
    for (const [method, params] of [
      ["records.write", { ...known, op: "update", fields: { label: "x" } }],
      ["records.write", { ...known, op: "link", fields: { subject: other } }],
      ["records.write", { ...known, op: "unlink", fields: { subject: other } }],
      [
        "records.write",
        { ...known, op: "bindAsset", fields: { subject: recordId, asset: other, ...evidence } },
      ],
      ["records.write", { ...unnamed, policy: { ...policy, subjects: [recordId, other] } }],
      ["records.write", { ...unnamed, policy, resource: OTHER }],
      ["records.list", { resource: JOINT, fields: ["value"] }],
      ["numbers.read", { series: "sheets", resource: JOINT, recordId: "own" }],
      ["records.write", unnamed],
    ] as const)
      codes.push(code(await rpc(method, params)));
    return {};
  };
  expect(await save(id, "visits.keep@1")).toEqual({ status: "ok", output: {} });
  expect(codes).toEqual([...Array(8).fill("denied"), "invalid"]);
});

/** What ends the right on a record after the job read it. */
const endings: Record<string, (id: string, other: string) => Promise<unknown>> = {
  "gets a second person": (id, other) =>
    admin.query(
      `insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
        select company_id,kind,record_id,$2,origin,label,false from weft.record_subjects where record_id=$1`,
      [id, other],
    ),
  "loses its person": (id) =>
    admin.query("update weft.record_subjects set ended_at=clock_timestamp() where record_id=$1", [
      id,
    ]),
  "is removed": (id) => admin.query("delete from weft.plugin_company_records where id=$1", [id]),
  "is stopped by an erasure": () =>
    admin.query(
      `insert into weft.purpose_erasures(company_id,subject_id,plugin,plugin_name,purpose,source,status)
        select $1,s.subject_id,$2,$3,'archive','owner','queued' from weft.record_subjects s
          join weft.plugin_company_records d on d.id=s.record_id where d.record_key='end_01'`,
      [company, plugin, PLUGIN],
    ),
};
it.each(
  Object.keys(endings).flatMap((name) =>
    (["records.read", "records.series"] as const).flatMap((method) =>
      (["show", "save"] as const).map((operation) => [name, method, operation] as const),
    ),
  ),
)("gives no answer from a record that %s after %s of a %s", async (name, method, operation) => {
  const id = await agreed();
  const other = await contact("Bruno Verdi");
  await records(STEP, [id], ["end_01"], "mine");
  const [record] = await ids(STEP, id);
  stage.plugin = async ({ recordId }, rpc) => {
    const reply =
      method === "records.read"
        ? await rpc(method, { resource: STEP, recordId: "end_01", fields: ["value"] })
        : await rpc(method, { resource: STEP, prefix: "end_" });
    expect(JSON.stringify(reply)).toContain("mine");
    if (operation === "save") await rpc("records.write", ask(JOINT, "copy", recordId, "mine"));
    return { text: "mine" };
  };
  stage.after = () => endings[name]?.(record ?? "", other) ?? Promise.reject(Error(name));
  try {
    const answer = operation === "save" ? await save(id) : await call(id, "visits.show@1");
    expect(answer, name).toEqual({ status: "permission_lost" });
    expect(await kept(JOINT, id)).toEqual([]);
  } finally {
    await admin.query("delete from weft.purpose_erasures where purpose='archive'");
    await admin.query("delete from weft.plugin_company_records where resource in ($1,$2)", [
      STEP,
      JOINT,
    ]);
  }
});

it("gives a restricted record only to the person in charge, and proves it again", async () => {
  const id = await contact();
  await records(JOINT, [id], ["free_01"], "free");
  await records(JOINT, [id], ["free_02"], "restricted", { restricted: true });
  const all = await ids(JOINT, id);
  const answers = (by: WebActor) =>
    within(
      id,
      "visits.look@1",
      async ({ read, series, check }) => {
        const many = await series(JOINT, "free_");
        return [
          (await read(JOINT, "free_01")).status,
          (await read(JOINT, "free_02")).status,
          many.status === "ok" && many.items.map((item) => item.value),
          await check({ read: all }),
        ];
      },
      by,
    );
  expect(await answers(seller), "in charge").toEqual(["ok", "ok", ["free", "restricted"], "ready"]);
  expect(await answers(colleague), "colleague").toEqual(["ok", "denied", ["free"], "denied"]);
});

it("proves again that the operation names the type of a record", async () => {
  const id = await agreed();
  await records(STEP, [id], ["again_01"]);
  const read = await ids(STEP, id);
  const again = (operation: string) => within(id, operation, ({ check }) => check({ read }));
  expect(await again("visits.show@1")).toBe("ready");
  expect(await again("visits.look@1"), "listed").toBe("denied");
});

it("keeps a consent whose proof belongs to two people", async () => {
  const id = await agreed();
  const other = await contact("Bruno Verdi");
  const [proof] = await ids(PROOF, id);
  await admin.query(
    `insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
      select company_id,kind,record_id,$2,origin,label,restricted from weft.record_subjects where record_id=$1`,
    [proof, other],
  );
  await records(STEP, [id], ["both_01"], "mine");
  stage.plugin = async ({ recordId }, rpc) => {
    const reply = await rpc("records.series", { resource: STEP, prefix: "both_" });
    await rpc("records.write", ask(STEP, "both_02", recordId));
    return { text: code(reply) };
  };
  expect(await save(id), "shared proof").toEqual({ status: "ok", output: { text: "ok" } });
  expect(seen).toEqual([
    expect.objectContaining({ proofId: (await kept(PROOF, id))[0].record_key }),
  ]);
  expect(await kept(STEP, id)).toHaveLength(2);
});

/** A change of what proves the consent. The consent holds before and after it, with the same key. */
const proofs: Record<string, string> = {
  "another proof": `with moved as (update weft.plugin_company_records set id=gen_random_uuid()
      where id=$1 and $2::uuid is not null returning id)
    update weft.record_subjects s set record_id=moved.id from moved where s.record_id=$1`,
  "another state of the proof": `with moved as (update weft.plugin_company_records set id=gen_random_uuid()
      where id=$2 and $1::uuid is not null returning id)
    update weft.record_subjects s set record_id=moved.id from moved where s.record_id=$2`,
  "a consent that ended and came back":
    "update weft.plugin_company_records set version=version+2 where id=$2 and $1::uuid is not null",
};
it.each(
  Object.keys(proofs).flatMap((name) => (["show", "save"] as const).map((kind) => [name, kind])),
)("gives nothing and saves nothing with %s under the same key, for a %s", async (name, kind) => {
  const id = await contact();
  const [paper, step] = [`paper-${randomUUID()}`, `swap-${randomUUID()}`];
  await records(PROOF, [id], [paper], {});
  const state = { use: "suggestions", ref: paper, withdrawn: false, when: null };
  await records(STATE, [id], [paper], state);
  stage.plugin = async ({ recordId }, rpc) => {
    if (kind === "save") await rpc("records.write", ask(STEP, step, recordId));
    return { text: "done" };
  };
  stage.after = async () => {
    const [[proof], [stored]] = [await ids(PROOF, id), await ids(STATE, id)];
    // Without the triggers, which guard the evidence of a consent.
    await admin.query("set session_replication_role=replica");
    const { rowCount } = await admin.query(proofs[name] ?? "", [proof, stored]);
    await admin.query("reset session_replication_role");
    expect(rowCount).toBe(1);
  };
  const again = kind === "save" ? randomUUID() : undefined;
  expect(await call(id, `visits.${kind}@1`, again), "same key").toEqual({ status: "failed" });
  expect(await kept(STEP, id)).toEqual([]);
  expect(await kept(PROOF, id)).toMatchObject([{ record_key: paper }]);
  // The same call goes on with the proof that holds now.
  expect(await call(id, `visits.${kind}@1`, again)).toEqual({
    status: "ok",
    output: { text: "done" },
  });
  expect(await kept(STEP, id)).toHaveLength(kind === "save" ? 1 : 0);
});

/** What takes a record away between the statement that finds its key and the one that gives its value. */
const races: Record<string, (id: string, other: string, person: string) => Promise<unknown>> = {
  ...endings,
  "gives its key to a shared record": async (id, other, person) => {
    await endings["is removed"]?.(id, other);
    await records(JOINT, [person, other], ["end_01"], "shared");
  },
  "gives its key to a restricted record": async (id, other, person) => {
    await endings["is removed"]?.(id, other);
    await records(JOINT, [person], ["end_01"], "reserved", { restricted: true });
  },
};
it.each<[string, string]>([
  ...Object.keys(races).map((name): [string, string] => [JOINT, name]),
  [ROOMS, "is removed"],
])("answers as for a key never used when a %s %s during the read", async (resource, name) => {
  const [id, other] = [await contact(), await contact("Bruno Verdi")];
  await records(resource, resource === ROOMS ? [] : [id], ["end_01"], "open");
  const stored = "select id from weft.plugin_company_records where record_key='end_01'";
  const [record] = (await admin.query<{ id: string }>(stored)).rows;
  const ordinary = "weft.plugin_record_read(bytea,text,uuid,text,text,text[])";
  const hold = 4244;
  // The ordinary read waits after it found its row. The value is read in the next statement.
  await admin.query(`alter function ${ordinary} rename to fixture_read;
      create function ${ordinary} returns jsonb language plpgsql volatile as $$
      declare answer jsonb;
      begin
        answer := weft.fixture_read($1,$2,$3,$4,$5,$6);
        perform pg_advisory_xact_lock(${hold});
        return answer;
      end $$`);
  try {
    await within(
      id,
      resource === ROOMS ? "visits.keep@1" : "visits.look@1",
      async ({ read }) => {
        expect(await read(resource, "end_01")).toMatchObject({ status: "ok" });
        await admin.query("select pg_advisory_lock($1)", [hold]);
        const reading = read(resource, "end_01");
        await vi.waitFor(async () => {
          const waits =
            "select 1 from pg_locks where locktype='advisory' and objid=$1 and not granted";
          expect((await admin.query(waits, [hold])).rowCount).toBe(1);
        });
        await races[name]?.(record?.id ?? "", other, id);
        await admin.query("select pg_advisory_unlock($1)", [hold]);
        expect(await reading, "during").toEqual(NEVER);
        expect(await read(resource, "end_01"), "after").toEqual(NEVER);
        expect(await read(resource, "never"), "never").toEqual(NEVER);
      },
      // Reads a restricted record only when in charge.
      colleague,
    );
  } finally {
    await admin.query("select pg_advisory_unlock_all()");
    await admin.query(`drop function ${ordinary};
        alter function weft.fixture_read(bytea,text,uuid,text,text,text[]) rename to plugin_record_read`);
    await admin.query("delete from weft.purpose_erasures where purpose='archive'");
    await admin.query("delete from weft.plugin_company_records where record_key='end_01'");
  }
});

/** Every way in which a function of a call can refuse. */
interface Refusal {
  readonly sql: string;
  readonly values?: (id: string, other: string) => unknown[];
  readonly answer: unknown;
  /** After the check that opens the writes of this transaction. */
  readonly checked?: true;
  readonly operation?: string;
}
const WRITE =
  "select weft.interactive_record_write($1,$2,$3,$4,$5,$6,$7,$8,null)->>'status' as answer";
const writing =
  (op: string, resource: string, key: string, shared = false, label = "Visit") =>
  (id: string, other: string) => [
    op,
    resource,
    key,
    op === "update"
      ? { label }
      : {
          label,
          value: 1,
          policy: { subjects: shared ? [id, other] : [id], origin: "plugin", label: "operational" },
        },
    op === "update" ? 1 : null,
  ];
const CHECK = `select status as answer from weft.interactive_check($1,$2,$3,$4,'bottega',$5,$6,$7,true,$8)`;
const refusals: Record<string, Refusal> = {
  "a write before the check": {
    sql: WRITE,
    values: writing("create", JOINT, "early"),
    answer: "denied",
  },
  "an update": {
    sql: WRITE,
    values: writing("update", JOINT, "mine"),
    answer: "denied",
    checked: true,
  },
  "a write for two people": {
    sql: WRITE,
    values: writing("create", JOINT, "two", true),
    answer: "denied",
    checked: true,
  },
  "a write of another type": {
    sql: WRITE,
    values: writing("create", OTHER, "new"),
    answer: "denied",
    checked: true,
  },
  "a write under a taken key": {
    sql: WRITE,
    values: writing("create", JOINT, "mine"),
    answer: "record_exists",
    checked: true,
  },
  "a write with a wrong field": {
    sql: WRITE,
    values: writing("create", JOINT, "wrong", false, ""),
    answer: "invalid",
    checked: true,
  },
  "a write that fails": {
    sql: WRITE,
    values: writing("create", JOINT, "boom"),
    answer: "23514",
    checked: true,
  },
  "a read of a record of two people": {
    sql: `select weft.interactive_record_read($1,$2,$3,'${JOINT}','pair','{value}')->>'status' as answer`,
    answer: "denied",
  },
  "a read of another type": {
    sql: `select weft.interactive_record_read($1,$2,$3,'${OTHER}','pair','{value}')->>'status' as answer`,
    answer: "denied",
  },
  "a list": {
    sql: `select weft.interactive_record_list($1,$2,$3,'${JOINT}','{value}',10,null)->>'status' as answer`,
    answer: "denied",
  },
  "a series with a wrong prefix": {
    sql: `select weft.interactive_record_series($1,$2,$3,'${JOINT}','x')->>'status' as answer`,
    answer: "invalid",
  },
  "a question about another person": {
    sql: "select weft.interactive_consent($1,$2,$3,$4,'suggestions') as answer",
    values: (_id, other) => [other],
    answer: null,
  },
  "a question for a proof without a purpose": {
    sql: "select weft.interactive_start($1,$2,$3)->'proof' as answer",
    answer: null,
    operation: "visits.keep@1",
  },
  "a check of a record that is gone": {
    sql: CHECK,
    answer: "denied",
  },
};
it.each(Object.keys(refusals))("leaves an ordinary read as it was after %s", async (name) => {
  const refusal = refusals[name] as Refusal;
  const id = await agreed();
  const other = await contact("Bruno Verdi");
  await admin.query("delete from weft.plugin_company_records where resource=$1", [JOINT]);
  await records(JOINT, [id, other], ["pair"], "of two");
  await records(JOINT, [id], ["mine"], "of one");
  const live = await admin.query<{ version: string; digest: string }>(
    `select k.version,k.code_digest digest from weft.plugins p join weft.private_plugin_packages k
       on k.company_id=p.company_id and k.plugin=p.id where p.id=$1`,
    [plugin],
  );
  const { version, digest } = live.rows[0] ?? {};
  const check = (read: string[]) => [digest, version, randomUUID(), "a".repeat(64), read];
  await admin.query(`alter table weft.plugin_company_records
    add constraint fixture_boom check (record_key<>'boom') not valid`);
  try {
    await within(id, undefined, ({ token: ordinary }) =>
      within(id, refusal.operation ?? "visits.save@1", ({ token }) =>
        asViewer(business, company, seller, async (client) => {
          const read = async () =>
            (
              await client.query(
                `select weft.plugin_record_read($1,$2,$3,'${JOINT}','pair','{value}') as answer`,
                [ordinary, PLUGIN, id],
              )
            ).rows[0].answer;
          const ask = async (sql: string, values: unknown[]) => {
            await client.query("savepoint refusal");
            try {
              return (await client.query(sql, [token, PLUGIN, id, ...values])).rows[0]?.answer;
            } catch (error) {
              await client.query("rollback to savepoint refusal");
              return (error as { code?: string }).code;
            }
          };
          const before = await read();
          expect(before).toMatchObject({ status: "ok", record: { value: "of two" } });
          if (refusal.checked) expect(await ask(CHECK, check([]))).toBe("ready");
          const values =
            refusal.sql === CHECK ? check([randomUUID()]) : (refusal.values?.(id, other) ?? []);
          expect(await ask(refusal.sql, values)).toEqual(refusal.answer);
          expect(await read(), "after").toEqual(before);
        }),
      ),
    );
  } finally {
    await admin.query("alter table weft.plugin_company_records drop constraint fixture_boom");
  }
});

it("saves nothing when the consent ends during the job, or has another proof", async () => {
  const id = await agreed();
  stage.plugin = async ({ recordId }, rpc) => {
    await rpc("records.write", ask(STEP, "late_01", recordId));
    return {};
  };
  stage.after = async () => {
    await records(PROOF, [id], ["0-newer"], {});
    const state = { use: "suggestions", ref: "0-newer", withdrawn: false, when: null };
    await records(STATE, [id], ["0-newer"], state);
  };
  const key = randomUUID();
  expect(await call(id, "visits.save@1", key), "another proof").toEqual({ status: "failed" });
  expect(await kept(STEP, id)).toEqual([]);
  // The same call goes on with the new one, so its key was not used.
  stage.after = async () => {};
  expect(await call(id, "visits.save@1", key)).toEqual({ status: "ok", output: {} });
  expect(seen.at(-1)).toMatchObject({ proofId: "0-newer" });
  stage.after = () =>
    admin.query(
      `update weft.plugin_company_records d set value=d.value||'{"withdrawn":true}',version=d.version+1
        from weft.record_subjects s where s.record_id=d.id and s.subject_id=$1 and d.resource=$2`,
      [id, STATE],
    );
  expect(await save(id)).toEqual({ status: "consent_missing" });
});

it("saves one of two calls that chose the same number", async () => {
  const id = await agreed();
  let arrived = 0;
  let open = () => {};
  const both = new Promise<void>((resolve) => {
    open = resolve;
  });
  stage.plugin = async ({ recordId }, rpc) => {
    const reply = await rpc("records.series", { resource: STEP, prefix: "pair_" });
    expect(reply).toMatchObject({ ok: true, result: { items: [], highest: null } });
    await rpc("records.write", ask(STEP, "pair_01", recordId));
    if (++arrived === 2) open();
    await both;
    return {};
  };
  // Two concurrent calls by the same person can contend on context issuance (`55P03` -> `busy`).
  const patient = async () => {
    let answer = await save(id);
    for (let retry = 0; retry < 5 && answer.status === "busy"; retry++) answer = await save(id);
    return answer;
  };
  const answers = await Promise.all([patient().finally(open), patient().finally(open)]);
  expect(answers.map(({ status }) => status).sort()).toEqual(["conflict", "ok"]);
  expect(await kept(STEP, id)).toHaveLength(1);
});
