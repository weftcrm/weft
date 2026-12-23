// SPDX-License-Identifier: AGPL-3.0-only
// Erasure of one purpose: each stored item of one person ends erased, kept
// with the owner's written reason, or in review. Synthetic data only.
import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import type { OpenedImportSession, PluginContextTarget } from "../../src/index.ts";
import {
  answerConsent,
  BUSINESS_ROLE,
  changePlugin,
  closeImportSession,
  createContact,
  createOwner,
  createSite,
  decidePurposeErasure,
  decidePurposeItem,
  declareHistoricalConsent,
  importContact,
  installPlugin,
  issueConsent,
  issueInstallCode,
  issuePluginContext,
  JOBS_ROLE,
  listPluginRecords,
  MIGRATOR_ROLE,
  mergeContacts,
  openImportSession,
  openPurposeErasures,
  personRights,
  RUNTIME_ROLE,
  readPluginRecord,
  runOnce,
  sweepPurposeErasures,
  undoPluginRecord,
  unmergeContacts,
  withCompany,
  writePluginRecord,
} from "../../src/index.ts";
import {
  type PurposeDeclaration,
  PurposeRestoreClosed,
  type RightsReplica,
  replayRights,
  replicateRights,
} from "../../src/restore.ts";
import { coreStores } from "../../src/rights.ts";
import type { WebActor } from "../../src/testing.ts";
import {
  createTestDatabase,
  openFullSession,
  sampleConsentCard,
  type TestDatabase,
} from "../../src/testing.ts";
import { applyMutant } from "./purpose-erasure.mutants.ts";

const company = randomUUID();
const other = randomUUID();
const hash = async () => "hash-of-the-fixture-password";
const PROOF = "archive.proof";
const STATE = "archive.state";
const BODY = "archive.body";
const SHEET = "archive.sheet";
const NOTES = "archive.notes";
let db: TestDatabase;
let runtime: pg.Pool;
let business: pg.Pool;
let jobs: pg.Pool;
let admin: pg.Client;
let owner: WebActor;
let otherOwner: WebActor;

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
      { code, name, email: `${name.toLowerCase()}@example.test` },
      hash,
    ),
  );
}

type Part = { path: string; owner?: string; file?: true };
type ErasureRecord = {
  resource: string;
  purpose: string;
  erase: "none" | "record" | "parts";
  parts?: Part[];
};

// Every record type of the plugin, accounted for the purpose.
const COMPLETE: ErasureRecord[] = [
  { resource: PROOF, purpose: "archive", erase: "record" },
  { resource: STATE, purpose: "archive", erase: "record" },
  {
    resource: BODY,
    purpose: "archive",
    erase: "parts",
    parts: [
      { path: "readings[].value", owner: "readings[].person" },
      { path: "weight" },
      { path: "scan", file: true },
    ],
  },
  {
    resource: SHEET,
    purpose: "archive",
    erase: "parts",
    parts: [
      { path: "leftWeight", owner: "leftPerson" },
      { path: "rightWeight", owner: "rightPerson" },
    ],
  },
  { resource: NOTES, purpose: "archive", erase: "none" },
];

function archiveCard(
  id: string,
  options: { records?: ErasureRecord[] | null; eraseOnDecline?: boolean } = {},
) {
  const card = sampleConsentCard();
  const copy = {
    ...card.data.consentRequests.suggestions,
    eraseOnDecline: options.eraseOnDecline === true,
  };
  const records = options.records === undefined ? COMPLETE : options.records;
  const contact = (resource: string) => [
    { resource, op: "create", fields: ["record_key", "label", "value"] },
    { resource, op: "read", fields: ["record_key", "label", "value", "version"] },
    { resource, op: "update", fields: ["label", "value"] },
  ];
  return {
    ...card,
    id,
    data: {
      ...card.data,
      adds: { recordTypes: [BODY, SHEET, NOTES], companyRecordTypes: [PROOF, STATE] },
      grants: [
        ...contact(BODY),
        ...contact(NOTES),
        { resource: PROOF, op: "create", fields: ["record_key", "label", "value"] },
        { resource: PROOF, op: "read", fields: ["record_key", "label", "value", "version"] },
        { resource: PROOF, op: "update", fields: ["label"] },
        { resource: PROOF, op: "link", fields: ["subject"] },
        { resource: STATE, op: "create", fields: ["record_key", "label", "value"] },
        { resource: STATE, op: "read", fields: ["record_key", "label", "value", "version"] },
        { resource: STATE, op: "update", fields: ["label", "value"] },
        { resource: STATE, op: "link", fields: ["subject"] },
      ],
      companySchemas: {
        [PROOF]: { immutable: true },
        [STATE]: {
          publicFields: {
            use: "text",
            ref: "text",
            withdrawn: "boolean",
            when: "timestamp",
            note: "text",
          },
        },
      },
      consentEvidence: {
        proof: PROOF,
        state: STATE,
        purposes: ["archive"],
        healthPurposes: ["archive"],
        fields: { purpose: "use", proofRef: "ref", revoked: "withdrawn", revokedAt: "when" },
      },
      consentRequests: { archive: copy },
      ...(records === null ? {} : { purposeErasure: { version: 1 as const, records } }),
    },
  };
}

async function install(card: ReturnType<typeof archiveCard>) {
  expect(await installPlugin(business, company, owner, JSON.stringify(card))).toEqual({
    answer: "installed",
  });
  const plugin = (
    await admin.query<{ id: string }>(
      "select id from weft.plugins where company_id=$1 and plugin_id=$2",
      [company, card.id],
    )
  ).rows[0]?.id;
  if (!plugin) throw Error("missing plugin");
  return { card, plugin };
}

async function person(name: string) {
  const siteId = await createSite(business, company, owner, name);
  return createContact(business, company, owner, { kind: "person", name, siteId });
}

function target(pluginId: string, subject: string): PluginContextTarget {
  return {
    companyId: company,
    actor: owner,
    pluginId,
    publisher: "example",
    operation: "core.plugin.records@1",
    targetId: subject,
  };
}

// Consent proof of one person, linked to `subjects`, and the state of that
// person alone: a consent state names one person.
async function evidence(pluginId: string, subject: string, key = "one", subjects = [subject]) {
  const context = target(pluginId, subject);
  const bearer = await issuePluginContext(business, context);
  if (!bearer) throw Error("missing context");
  const state = {
    use: "archive",
    ref: `document-${key}`,
    withdrawn: false,
    when: null,
    note: "free text",
  };
  for (const [resource, recordKey, value] of [
    [PROOF, `document-${key}`, "signed sheet"],
    [STATE, `decision-${key}`, state],
  ] as const)
    expect(
      await writePluginRecord(business, context, bearer, {
        op: "create",
        resource,
        recordKey,
        fields: { label: "Signed by a sample signer", value },
        policy: { subjects: resource === STATE ? [subject] : subjects },
      }),
    ).toMatchObject({ status: "saved" });
  return { context, bearer, state, key };
}

async function withdraw(proof: Awaited<ReturnType<typeof evidence>>) {
  expect(
    await writePluginRecord(business, proof.context, proof.bearer, {
      op: "update",
      resource: STATE,
      recordKey: `decision-${proof.key}`,
      expectedVersion: 1,
      fields: { value: { ...proof.state, withdrawn: true, when: new Date().toISOString() } },
    }),
  ).toMatchObject({ status: "saved" });
}

async function link(record: string, subjects: readonly string[], kind = "plugin") {
  for (const subject of subjects)
    await admin.query(
      `insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
       values ($1,$2,$3,$4,'plugin','restricted',true)`,
      [company, kind, record, subject],
    );
}

async function data(
  plugin: string,
  contact: string,
  key: string,
  value: unknown,
  options: { resource?: string; subjects?: string[] } = {},
) {
  const id = (
    await admin.query<{ id: string }>(
      `insert into weft.plugin_data(company_id,plugin,resource,record_key,label,value,contact_id)
       values ($1,$2,$3,$4,'Sample',$5::jsonb,$6) returning id`,
      [company, plugin, options.resource ?? BODY, key, JSON.stringify(value), contact],
    )
  ).rows[0]!.id;
  await link(id, options.subjects ?? []);
  return id;
}

async function sheet(
  plugin: string,
  subject: string,
  values: Record<string, unknown>,
  options: { purpose?: string; subjects?: string[] } = {},
) {
  const payload = {
    template: {
      blocks: [
        { name: "leftWeight", component: "number", protected: true },
        { name: "rightWeight", component: "number", protected: true },
        { name: "leftPerson", component: "choice" },
        { name: "rightPerson", component: "choice" },
        { name: "model", component: "choice" },
      ],
    },
    values,
    decisions: {},
    output: { summary: ["total"], rows: [] },
  };
  const id = (
    await admin.query<{ id: string }>(
      `insert into weft.plugin_sheets(company_id,plugin,plugin_name,generation,subject_id,resource,target,
         version,request_id,fingerprint,actor,serial,payload)
       select $1,$2,plugin_id,gen_random_uuid(),$3,$4,$5::jsonb,1,gen_random_uuid(),'confirmed',$6,1,$7::jsonb
         from weft.plugins where id=$2 returning id`,
      [
        company,
        plugin,
        subject,
        SHEET,
        JSON.stringify({
          sheet: randomUUID(),
          ...(options.purpose ? { purpose: options.purpose } : {}),
        }),
        owner.id,
        JSON.stringify(payload),
      ],
    )
  ).rows[0]!.id;
  await link(id, options.subjects ?? []);
  return id;
}

// A person of the company who is not the owner, to move a contact out of
// the owner's scope.
async function salesUser() {
  return (
    await admin.query<{ id: string }>(
      "insert into weft_auth.users(id,name,email) values (gen_random_uuid(),'Sales sample',$1) returning id",
      [`sales-${randomUUID()}@example.test`],
    )
  ).rows[0]!.id;
}

async function assign(contact: string, user: string) {
  await admin.query("update weft.contacts set assignee=$2 where id=$1", [contact, user]);
}

// The owner accepts a weaker declaration, then the change runs in the same
// transaction.
async function weaken(sql: string, params: unknown[]) {
  await admin.query("begin");
  try {
    await admin.query(
      `insert into weft.purpose_weaker_accepts(company_id,plugin_id,xact)
       select company_id, plugin_id, pg_current_xact_id() from weft.plugins where id=$1`,
      [params[0]],
    );
    const result = await admin.query(sql, params);
    await admin.query("commit");
    return result;
  } catch (error) {
    await admin.query("rollback");
    throw error;
  }
}

async function drain() {
  for (let pass = 0; pass < 50; pass++)
    if ((await sweepPurposeErasures(jobs, company)) === 0) return;
  throw Error("purpose erasure did not settle");
}

async function erasure(subject: string, plugin: string) {
  return (
    await admin.query<{
      id: string;
      status: string;
      reason: string | null;
      declaration_id: string;
      files_reminder: boolean;
    }>(
      `select id,status,reason,declaration_id,files_reminder from weft.purpose_erasures
       where subject_id=$1 and plugin=$2`,
      [subject, plugin],
    )
  ).rows[0];
}

async function items(subject: string, plugin: string) {
  return (
    await admin.query<{ id: string; kind: string; outcome: string; reason: string | null }>(
      `select i.id,i.kind,i.outcome,i.reason from weft.purpose_erasure_items i
       join weft.purpose_erasures e on e.id=i.erasure_id
       where e.subject_id=$1 and e.plugin=$2 order by i.kind, i.outcome, i.reason`,
      [subject, plugin],
    )
  ).rows;
}

async function value(record: string) {
  return (
    await admin.query<{ value: unknown }>("select value from weft.plugin_data where id=$1", [
      record,
    ])
  ).rows[0]?.value;
}

async function sheetValues(id: string) {
  return (
    await admin.query<{ values: Record<string, unknown>; removed: string[] | null }>(
      `select payload->'values' as values, payload->'removed' as removed
       from weft.plugin_sheets where id=$1`,
      [id],
    )
  ).rows[0];
}

async function status(subject: string, plugin: string) {
  return (
    await admin.query<{ status: string }>(
      "select weft.consent_status($1, p, 'archive') as status from weft.plugins p where p.id=$2",
      [subject, plugin],
    )
  ).rows[0]?.status;
}

// One import session for the company: its first declaration seals the roster
// of every historical person of these tests.
const HISTORICAL = ["Closed sample", "Declared sample"] as const;
const historical = new Map<string, string>();
let history: OpenedImportSession | undefined;
let sealed = false;

async function importHistory() {
  history = await openImportSession(business, company, owner, {
    source: "archive",
    adapterKind: "contacts",
    batchKey: "history",
  });
  for (const name of HISTORICAL) {
    const siteId = await createSite(business, company, owner, name);
    if (!history) throw Error("missing import session");
    const row = await importContact(business, company, owner, history, {
      sourceKey: name,
      sourceTable: "contacts",
      kind: "person",
      name,
      siteId,
      createdById: owner.id,
      assigneeId: owner.id,
    });
    if (!row.targetId) throw Error("missing imported person");
    historical.set(name, row.targetId);
  }
}

async function imported(name: (typeof HISTORICAL)[number], plugin: string) {
  const subject = historical.get(name);
  if (!subject) throw Error("missing imported person");
  const roster = [...historical.values()].map((id) => id.toLowerCase()).sort();
  if (!history) throw Error("missing import session");
  expect(
    await declareHistoricalConsent(
      business,
      company,
      owner,
      { plugin, purpose: "archive", subject },
      "Historical record",
      history,
      sealed
        ? undefined
        : { subjects: roster, sha256: createHash("sha256").update(roster.join(",")).digest("hex") },
    ),
  ).toBeTruthy();
  sealed = true;
  return subject;
}

async function ask(plugin: string, subject: string, choice: "yes" | "no", review = false) {
  const issued = await issueConsent(business, company, owner, {
    plugin,
    subject,
    purpose: "archive",
    channel: "link",
    role: "self",
    review,
  });
  if (!issued?.token) throw Error("missing request");
  return answerConsent(business, company, issued.token, { choice });
}

beforeAll(async () => {
  db = await createTestDatabase();
  runtime = db.pool(RUNTIME_ROLE);
  business = db.pool(BUSINESS_ROLE);
  jobs = db.pool(JOBS_ROLE);
  admin = await db.connect("admin");
  owner = await newCompany(company, "Marco");
  await admin.query("drop index weft.companies_one_company");
  otherOwner = await newCompany(other, "Paolo");
  await admin.query("select set_config('weft.company_id',$1,false)", [company]);
  await importHistory();
  await applyMutant(admin, process.env.WEFT_PURPOSE_MUTANT);
});

// Each test starts with no live plugin context: a person may hold only a few.
beforeEach(async () => {
  await admin.query(
    "update weft.plugin_contexts set expires_at=clock_timestamp() where company_id=$1 and expires_at>clock_timestamp()",
    [company],
  );
});

afterAll(async () => {
  if (history) await closeImportSession(business, company, owner, history, "completed");
  await admin?.end();
  await db?.drop();
});

it("removes only the withdrawing person's parts of a shared record and holds the rest", {
  timeout: 60000,
}, async () => {
  const { card, plugin } = await install(archiveCard("com.example.shared"));
  const first = await person("First sample");
  const second = await person("Second sample");
  const holder = await person("Holder sample");
  const shared = await data(
    plugin,
    holder,
    "bed",
    {
      readings: [
        { person: first, value: 80 },
        { person: second, value: 60 },
      ],
      weight: 140,
      model: "Duo",
    },
    { subjects: [first, second] },
  );
  const own = await data(plugin, first, "own", { weight: 80, model: "Solo" });
  await withdraw(await evidence(card.id, first));
  await drain();
  // The first person's reading goes and the second's stays; the shared
  // weight cannot be told apart and waits, out of the record, for the owner.
  expect(await value(shared)).toEqual({
    readings: [{ person: first }, { person: second, value: 60 }],
    model: "Duo",
  });
  expect(await value(own)).toEqual({ model: "Solo" });
  expect(
    (await admin.query("select path, value from weft.purpose_holds where record_id=$1", [shared]))
      .rows,
  ).toEqual([{ path: ["weight"], value: 140 }]);
  expect(await erasure(first, plugin)).toMatchObject({ status: "review", reason: null });
  expect(await items(first, plugin)).toEqual([
    expect.objectContaining({ kind: "company", outcome: "erased" }),
    expect.objectContaining({ kind: "company", outcome: "kept", reason: "withdrawal" }),
    expect.objectContaining({ kind: "record", outcome: "erased" }),
    expect.objectContaining({ kind: "record", outcome: "review", reason: "shared" }),
  ]);
  const outcome = (await openPurposeErasures(business, company, owner)).find(
    (row) => row.subject_id === first,
  );
  expect(outcome).toMatchObject({ subject_name: "First sample", status: "review" });
  expect(JSON.stringify(outcome)).not.toMatch(/140|Duo|signed sheet/);
  const held = outcome?.items.find((item) => item.outcome === "review");
  if (!held) throw Error("missing review item");
  // Keeping needs a written reason and an owner of this company; it puts
  // the held part back.
  expect(await decidePurposeItem(business, company, owner, held.id, "keep", " ")).toBe(false);
  expect(await decidePurposeItem(business, other, otherOwner, held.id, "keep", "No")).toBe(false);
  // Only an owner who has the person in scope sees and decides.
  await assign(first, await salesUser());
  expect(
    (await openPurposeErasures(business, company, owner)).some((row) => row.subject_id === first),
  ).toBe(false);
  expect(
    await decidePurposeItem(business, company, owner, held.id, "keep", "Both still use the bed"),
  ).toBe(false);
  await assign(first, owner.id);
  expect(
    await decidePurposeItem(business, company, owner, held.id, "keep", "Both still use the bed"),
  ).toBe(true);
  expect(await value(shared)).toMatchObject({ weight: 140 });
  expect(await erasure(first, plugin)).toMatchObject({ status: "done" });
  // The second person's withdrawal finds the record through its link.
  await withdraw(await evidence(card.id, second, "two"));
  await drain();
  expect(await value(shared)).toEqual({
    readings: [{ person: first }, { person: second }],
    model: "Duo",
  });
  expect(await erasure(second, plugin)).toMatchObject({ status: "review" });
  // Erase now: the held part goes for good.
  const again = (await items(second, plugin)).find((item) => item.outcome === "review");
  if (!again) throw Error("missing review item");
  expect(await decidePurposeItem(business, company, owner, again.id, "erase", null)).toBe(true);
  expect(
    (await admin.query("select from weft.purpose_holds where record_id=$1", [shared])).rowCount,
  ).toBe(0);
  expect(await value(shared)).toEqual({
    readings: [{ person: first }, { person: second }],
    model: "Duo",
  });
  expect(await erasure(second, plugin)).toMatchObject({ status: "done" });
});

it("takes a new declaration for each new erasure and keeps a running one's", {
  timeout: 60000,
}, async () => {
  const before = COMPLETE.filter((record) => record.resource !== BODY);
  const { card, plugin } = await install(archiveCard("com.example.snapshot", { records: before }));
  const subject = await person("Snapshot sample");
  const body = await data(plugin, subject, "b1", { weight: 80 });
  await withdraw(await evidence(card.id, subject, "one"));
  const running = (await erasure(subject, plugin))?.declaration_id;
  // An update while the erasure waits does not change what it erases.
  await admin.query(
    "update weft.plugins set manifest=jsonb_set(manifest,'{data,purposeErasure,records}',$2::jsonb) where id=$1",
    [plugin, JSON.stringify(COMPLETE)],
  );
  // Writes of the person stop while it waits; a new request for the same
  // erasure keeps its declaration.
  expect(
    (
      await admin.query(
        "select weft.enqueue_purpose_erasure($1,$2,'archive','withdrawal',null,weft.purpose_snapshot($2,'archive')) is not null as ok",
        [subject, plugin],
      )
    ).rows,
  ).toEqual([{ ok: true }]);
  expect((await erasure(subject, plugin))?.declaration_id).toBe(running);
  await drain();
  expect(await erasure(subject, plugin)).toMatchObject({
    status: "review",
    reason: "declaration_incomplete",
  });
  expect(await value(body)).toEqual({});
  const held = (await items(subject, plugin)).find((item) => item.reason === "undeclared");
  if (!held) throw Error("missing undeclared item");
  expect(await decidePurposeItem(business, company, owner, held.id, "keep", "Checked")).toBe(true);
  expect(await value(body)).toEqual({ weight: 80 });
  // The incomplete declaration still waits for its own written reason.
  expect(await erasure(subject, plugin)).toMatchObject({
    status: "review",
    reason: "declaration_incomplete",
  });
  // A later erasure of the same person takes the declaration installed now;
  // the owner's decision on the kept item stands.
  const later = await data(plugin, subject, "b2", { weight: 81, model: "M" });
  await withdraw(await evidence(card.id, subject, "two"));
  expect((await erasure(subject, plugin))?.declaration_id).not.toBe(running);
  await drain();
  expect(await value(later)).toEqual({ model: "M" });
  expect(await value(body)).toEqual({ weight: 80 });
  expect(await erasure(subject, plugin)).toMatchObject({ status: "done", reason: null });
});

it("lets a review hold only its own items", { timeout: 60000 }, async () => {
  const { card, plugin } = await install(
    archiveCard("com.example.review", {
      records: COMPLETE.filter((record) => record.resource !== NOTES),
    }),
  );
  const first = await person("Review sample");
  const second = await person("Other sample");
  const proof = await evidence(card.id, first);
  const elsewhere = await evidence(card.id, second, "other");
  const write = (who: typeof proof, key: string) =>
    writePluginRecord(business, who.context, who.bearer, {
      op: "create",
      resource: BODY,
      recordKey: key,
      fields: { label: "Body", value: { weight: 1 } },
    });
  await withdraw(proof);
  // A new question waits while the erasure is queued.
  expect(
    await issueConsent(business, company, owner, {
      plugin,
      subject: first,
      purpose: "archive",
      channel: "link",
      role: "self",
      review: true,
    }),
  ).toBeNull();
  // While queued the person's declared records stop; another person goes on.
  expect(await write(proof, "during")).toMatchObject({ status: "denied" });
  expect(await write(elsewhere, "during")).toMatchObject({ status: "saved" });
  await drain();
  expect(await erasure(first, plugin)).toMatchObject({
    status: "review",
    reason: "declaration_incomplete",
  });
  // In review nothing else stops: the same person, other people, new consent.
  expect(await write(proof, "after")).toMatchObject({ status: "saved" });
  expect(await write(elsewhere, "after")).toMatchObject({ status: "saved" });
  expect(await ask(plugin, first, "yes", true)).toBeTruthy();
  const outcome = (await openPurposeErasures(business, company, owner)).find(
    (row) => row.subject_id === first,
  );
  expect(outcome).toMatchObject({ subject_name: "Review sample", status: "review" });
  if (!outcome) throw Error("missing outcome");
  // A reason of the whole erasure closes only with a written reason; erase
  // now answers only a merge close.
  expect(await decidePurposeErasure(business, company, owner, outcome.id, "keep", "")).toBe(false);
  await admin.query(
    `insert into weft.consent_declarations(company_id,plugin,purpose,subject,declared_by,reason,ended_at,ended_by)
     values ($1,$2,'archive',$3,$4,'Historical record',clock_timestamp(),'no')`,
    [company, plugin, first, owner.id],
  );
  expect(await decidePurposeErasure(business, company, owner, outcome.id, "erase", null)).toBe(
    false,
  );
  await assign(first, await salesUser());
  expect(
    (await openPurposeErasures(business, company, owner)).some((row) => row.subject_id === first),
  ).toBe(false);
  expect(
    await decidePurposeErasure(business, company, owner, outcome.id, "keep", "Notes are kept"),
  ).toBe(false);
  await assign(first, owner.id);
  expect(
    await decidePurposeErasure(business, other, otherOwner, outcome.id, "keep", "Notes are kept"),
  ).toBe(false);
  expect(
    await decidePurposeErasure(business, company, owner, outcome.id, "keep", "Notes are kept"),
  ).toBe(true);
  expect(await erasure(first, plugin)).toMatchObject({ status: "done" });
});

it("refuses an erasure promise without a complete declaration and holds undeclared types", {
  timeout: 60000,
}, async () => {
  const partial = COMPLETE.filter((record) => record.resource !== NOTES);
  expect(
    await installPlugin(
      business,
      company,
      owner,
      JSON.stringify(
        archiveCard("com.example.promise", { records: partial, eraseOnDecline: true }),
      ),
    ),
  ).not.toEqual({ answer: "installed" });
  const { plugin: promise } = await install(
    archiveCard("com.example.promise", { eraseOnDecline: true }),
  );
  // A later change cannot make the promise untrue, nor add erasure wording.
  await expect(
    admin.query(
      "update weft.plugins set manifest=jsonb_set(manifest,'{data,purposeErasure,records}',$2::jsonb) where id=$1",
      [promise, JSON.stringify(partial)],
    ),
  ).rejects.toThrow(/erasure_review/);
  // Not even with the owner's acceptance of a weaker declaration.
  await expect(
    weaken(
      "update weft.plugins set manifest=jsonb_set(manifest,'{data,purposeErasure,records}',$2::jsonb) where id=$1",
      [promise, JSON.stringify(partial)],
    ),
  ).rejects.toThrow(/erasure/);
  const { card, plugin } = await install(archiveCard("com.example.partial", { records: partial }));
  await expect(
    admin.query(
      `update weft.plugins set manifest=jsonb_set(manifest,'{data,consentRequests,archive,self,no}','"We delete your data."')
       where id=$1`,
      [plugin],
    ),
  ).rejects.toThrow(/erasure/);
  const subject = await person("Partial sample");
  const notes = await data(plugin, subject, "n1", { text: "scan notes" }, { resource: NOTES });
  await withdraw(await evidence(card.id, subject));
  await drain();
  expect(await erasure(subject, plugin)).toMatchObject({
    status: "review",
    reason: "declaration_incomplete",
  });
  expect(await value(notes)).toEqual({});
  expect(await items(subject, plugin)).toContainEqual(
    expect.objectContaining({ kind: "record", outcome: "review", reason: "undeclared" }),
  );
  // A type declared as outside the purpose stays as it is.
  const { card: full, plugin: fullPlugin } = await install(archiveCard("com.example.none"));
  const kept = await data(fullPlugin, subject, "n1", { text: "kept notes" }, { resource: NOTES });
  const outside = await evidence(full.id, subject, "none");
  await withdraw(outside);
  // A type outside the purpose goes on while the erasure waits.
  const write = (resource: string) =>
    writePluginRecord(business, outside.context, outside.bearer, {
      op: "create",
      resource,
      recordKey: "waiting",
      fields: { label: "Waiting", value: { text: "new" } },
    });
  expect(await write(NOTES)).toMatchObject({ status: "saved" });
  expect(await write(BODY)).toMatchObject({ status: "denied" });
  await drain();
  expect(await value(kept)).toEqual({ text: "kept notes" });
  expect(await erasure(subject, fullPlugin)).toMatchObject({ status: "done" });
  // Consent evidence left out of the erasure, or a protected flow block that
  // no part names, leaves the declaration incomplete.
  const third = await person("Evidence sample");
  const { card: proofCard, plugin: proofPlugin } = await install(
    archiveCard("com.example.keepsproof"),
  );
  await weaken(
    "update weft.plugins set manifest=jsonb_set(manifest,'{data,purposeErasure,records}',$2::jsonb) where id=$1",
    [
      proofPlugin,
      JSON.stringify(
        COMPLETE.map((record) =>
          record.resource === PROOF ? { ...record, erase: "none" } : record,
        ),
      ),
    ],
  );
  await withdraw(await evidence(proofCard.id, third));
  await drain();
  expect(await erasure(third, proofPlugin)).toMatchObject({
    status: "review",
    reason: "declaration_incomplete",
  });
  const { card: flowCard, plugin: flowPlugin } = await install(archiveCard("com.example.flow"));
  await admin.query(
    "update weft.plugins set manifest=jsonb_set(manifest,'{ui}',$2::jsonb) where id=$1",
    [
      flowPlugin,
      JSON.stringify([
        {
          slot: "contact.tab",
          content: {
            flow: {
              resource: SHEET,
              purpose: "archive",
              blocks: [
                { name: "leftWeight", protected: true },
                { name: "extra", protected: true },
              ],
            },
          },
        },
      ]),
    ],
  );
  await withdraw(await evidence(flowCard.id, third, "flow"));
  await drain();
  expect(await erasure(third, flowPlugin)).toMatchObject({
    status: "review",
    reason: "declaration_incomplete",
  });
});

it("sends a failing item alone to review and never stops the sweep or the worker", {
  timeout: 60000,
}, async () => {
  const { card, plugin } = await install(archiveCard("com.example.failing"));
  const first = await person("Failing sample");
  const second = await person("Healthy sample");
  const broken = await data(plugin, first, "broken", { readings: "not a list", weight: 1 });
  const fine = await data(plugin, first, "fine", { weight: 2, model: "A" });
  const nested = await data(plugin, first, "nested", { readings: [5], weight: 3 });
  const many: string[] = [];
  for (let i = 0; i < 150; i++) many.push(await data(plugin, second, `many-${i}`, { weight: i }));
  await withdraw(await evidence(card.id, first, "one"));
  await withdraw(await evidence(card.id, second, "two"));
  // Small batches: one pass handles at most one hundred items.
  expect(await sweepPurposeErasures(jobs, company)).toBeLessThanOrEqual(100);
  expect(await erasure(second, plugin)).toMatchObject({ status: "running" });
  await runOnce(jobs, company);
  await drain();
  expect(await value(broken)).toEqual({});
  expect(await value(fine)).toEqual({ model: "A" });
  expect(await value(many[149]!)).toEqual({});
  expect(await items(first, plugin)).toContainEqual(
    expect.objectContaining({ kind: "record", outcome: "review", reason: "value" }),
  );
  expect(
    (await admin.query("select value from weft.purpose_holds where record_id=$1", [broken])).rows,
  ).toEqual([{ value: { readings: "not a list", weight: 1 } }]);
  expect(await value(nested)).toEqual({});
  expect(
    (await admin.query("select value from weft.purpose_holds where record_id=$1", [nested])).rows,
  ).toEqual([{ value: { readings: [5], weight: 3 } }]);
  expect(await erasure(second, plugin)).toMatchObject({ status: "done" });
});

it("erases the files of the purpose for real and leaves ordinary files with a reminder", {
  timeout: 60000,
}, async () => {
  const { card, plugin } = await install(archiveCard("com.example.files"));
  const subject = await person("Files sample");
  const digest = (text: string) => createHash("sha256").update(text).digest();
  const file = async (name: string) =>
    (
      await admin.query<{ id: string }>(
        `insert into weft.files(company_id,contact_id,sha256,byte_size,media_type,display_name,added_by)
         values ($1,$2,$3,10,'application/pdf',$4,$5) returning id`,
        [company, subject, digest(name), name, owner.id],
      )
    ).rows[0]!.id;
  const scan = await file("scan.pdf");
  const ordinary = await file("invoice.pdf");
  await admin.query(
    `insert into weft.file_capabilities(company_id,file_id,token_hash,expires_at,created_by)
     values ($1,$2,$3,now()+interval '1 day',$4)`,
    [company, scan, digest("token"), owner.id],
  );
  await data(plugin, subject, "scan", { scan, weight: 80 });
  await withdraw(await evidence(card.id, subject));
  await drain();
  expect((await admin.query("select from weft.files where id=$1", [scan])).rowCount).toBe(0);
  expect(
    (await admin.query("select from weft.file_capabilities where file_id=$1", [scan])).rowCount,
  ).toBe(0);
  expect(
    (await admin.query("select from weft.file_byte_drops where sha256=$1", [digest("scan.pdf")]))
      .rowCount,
  ).toBe(1);
  expect(
    (await admin.query("select removed_at from weft.files where id=$1", [ordinary])).rows,
  ).toEqual([{ removed_at: null }]);
  expect(await erasure(subject, plugin)).toMatchObject({ status: "done", files_reminder: true });
  expect(
    (await openPurposeErasures(business, company, owner)).find((row) => row.subject_id === subject),
  ).toMatchObject({ files_reminder: true });
});

it("erases consent originals of the same plugin and purpose only", { timeout: 60000 }, async () => {
  const { card, plugin } = await install(archiveCard("com.example.originals"));
  const { plugin: elsewhere } = await install(archiveCard("com.example.elsewhere"));
  const subject = await person("Originals sample");
  const original = async (purpose: string, installation: string) => {
    const id = randomUUID();
    await admin.query(
      `insert into weft.private_assets(company_id,id,purpose,media_type,display_name,original,
         fingerprint,consent_purpose,history_plugin)
       values ($1,$2,'consent','application/pdf','consent.pdf',$3,sha256($3),$4,$5)`,
      [company, id, Buffer.from(id), purpose, installation],
    );
    await link(id, [subject], "asset");
    return id;
  };
  const same = await original("archive", plugin);
  const otherPurpose = await original("marketing", plugin);
  const otherPlugin = await original("archive", elsewhere);
  // The state record of another purpose of the same plugin is not this
  // purpose's data.
  const otherState = randomUUID();
  const otherValue = {
    use: "marketing",
    ref: "document-m",
    withdrawn: false,
    when: null,
    note: "n",
  };
  await admin.query(
    `insert into weft.plugin_company_records(company_id,id,plugin,resource,record_key,label,value)
     values ($1,$2,$3,$4,'decision-m','Marketing state',$5::jsonb)`,
    [company, otherState, plugin, STATE, JSON.stringify(otherValue)],
  );
  await link(otherState, [subject]);
  await withdraw(await evidence(card.id, subject));
  await drain();
  expect(
    (
      await admin.query("select label, value from weft.plugin_company_records where id=$1", [
        otherState,
      ])
    ).rows,
  ).toEqual([{ label: "Marketing state", value: otherValue }]);
  const left = (
    await admin.query<{ id: string }>(
      "select id from weft.private_assets where id=any($1::uuid[]) order by id",
      [[same, otherPurpose, otherPlugin]],
    )
  ).rows.map((row) => row.id);
  expect(left).toEqual([otherPurpose, otherPlugin].sort());
});

it("cancels only that person's queued work of that plugin and purpose", {
  timeout: 60000,
}, async () => {
  const { card, plugin } = await install(archiveCard("com.example.queued"));
  const subject = await person("Queued sample");
  const bystander = await person("Bystander sample");
  const siteId = (
    await admin.query<{ site_id: string }>("select site_id from weft.contacts where id=$1", [
      subject,
    ])
  ).rows[0]!.site_id;
  const [channel, thread, otherThread, outbound, quote, event, rule, otherRule, job] = Array.from(
    { length: 9 },
    () => randomUUID(),
  );
  await admin.query("set session_replication_role = replica");
  try {
    await admin.query(
      `insert into weft.conversation_channels(company_id,id,kind,line_key,label,updated_by)
       values ($1,$2,'whatsapp_web',$3,'Web line',$4)`,
      [company, channel, `line${channel!.replaceAll("-", "").slice(0, 12)}`, owner.id],
    );
    await admin.query(
      `insert into weft.conversation_queues(company_id,channel_id,site_id,operators,purpose)
       values ($1,$2,$3,$4,'archive')`,
      [company, channel, siteId, [owner.id]],
    );
    await admin.query(
      "insert into weft.wa_lines(company_id,channel_id,account,phone_id) values ($1,$2,'web:line-a','web:39')",
      [company, channel],
    );
    await admin.query(
      `insert into weft.conversation_threads(company_id,id,channel_id,contact_id,received_by,wa_peer)
       values ($1,$2,$4,$5,$7,'p:391'),($1,$3,$4,$6,$7,'p:392')`,
      [company, thread, otherThread, channel, subject, bystander, owner.id],
    );
    await admin.query(
      `insert into weft.conversation_messages(company_id,id,thread_id,channel_id,direction,
         delivery_status,body,origin,label)
       values ($1,$2,$3,$5,'outbound','queued','reading 80','whatsapp','whatsapp'),
              ($1,$4,$6,$5,'outbound','queued','your quote','whatsapp','whatsapp')`,
      [company, outbound, thread, quote, channel, otherThread],
    );
    await admin.query(
      `insert into weft.wa_events(company_id,id,fingerprint,account,phone_id,external_id,payload)
       values ($1,$2,$3,'web:line-a','web:39','e1',$4::jsonb)`,
      [company, event, `fp-${event}`, JSON.stringify({ phone: "391", body: "reading 81" })],
    );
    await admin.query(
      `insert into weft.automation_rules(company_id,id,name,created_by,author,contact_id,installation,
         plugin_revision,action_ref,resource,label,value,trigger_ref,next_due)
       values ($1,$2,'Rule',$4,$4,$5,$7,$9,'archive.save@1',$8,'Rule','{}','every5m',now()),
              ($1,$3,'Rule',$4,$4,$6,$7,$9,'archive.save@1',$8,'Rule','{}','every5m',now())`,
      [company, rule, otherRule, owner.id, subject, bystander, plugin, BODY, randomUUID()],
    );
    await admin.query(
      "insert into weft.jobs(company_id,id,kind,payload,state) values ($1,$2,'core.sample',$3::jsonb,'queued')",
      [company, job, JSON.stringify({ note: subject })],
    );
  } finally {
    await admin.query("set session_replication_role = origin");
  }
  await withdraw(await evidence(card.id, subject));
  await drain();
  expect(
    (
      await admin.query(
        "select body, delivery_status from weft.conversation_messages where id=any($1::uuid[]) order by delivery_status",
        [[outbound, quote]],
      )
    ).rows,
  ).toEqual([
    { body: "—", delivery_status: "failed" },
    { body: "your quote", delivery_status: "queued" },
  ]);
  expect(
    (
      await admin.query(
        "select payload->>'body' as body, payload->>'removed' as removed from weft.wa_events where id=$1",
        [event],
      )
    ).rows,
  ).toEqual([{ body: "—", removed: "true" }]);
  expect(
    (
      await admin.query("select id from weft.automation_rules where id=any($1::uuid[])", [
        [rule, otherRule],
      ])
    ).rows,
  ).toEqual([{ id: otherRule }]);
  // A job whose payload only mentions the person is not theirs to cancel.
  expect((await admin.query("select state from weft.jobs where id=$1", [job])).rows).toEqual([
    { state: "queued" },
  ]);
});

it("removes erased values from history and undo while the facts stay", {
  timeout: 60000,
}, async () => {
  const { card, plugin } = await install(archiveCard("com.example.history"));
  const subject = await person("History sample");
  const proof = await evidence(card.id, subject);
  expect(
    await writePluginRecord(business, proof.context, proof.bearer, {
      op: "create",
      resource: BODY,
      recordKey: "b1",
      fields: { label: "Body", value: { weight: 80, model: "L" } },
    }),
  ).toMatchObject({ status: "saved" });
  const updated = await writePluginRecord(business, proof.context, proof.bearer, {
    op: "update",
    resource: BODY,
    recordKey: "b1",
    expectedVersion: 1,
    fields: { value: { weight: 81, model: "L" } },
  });
  if (updated.status !== "saved") throw Error("missing update");
  const record = (
    await admin.query<{ id: string }>(
      "select id from weft.plugin_data where plugin=$1 and record_key='b1'",
      [plugin],
    )
  ).rows[0]!.id;
  // An assistant change keeps its undo as one JSON text per record.
  const effect = randomUUID();
  await admin.query("set session_replication_role = replica");
  await admin.query(
    `insert into weft.team_effects(company_id,id,actor_kind,actor_name,via,action_id,action_version,
       target_kind,target_id,previous)
     values ($1,$2,'user','sample','web','core.plugin.record.updated',1,'contact',$3,$4)`,
    [
      company,
      effect,
      subject,
      [
        JSON.stringify({
          id: record,
          op: "update",
          previous: { label: "Body", value: { weight: 79, model: "L" } },
        }),
      ],
    ],
  );
  await admin.query("set session_replication_role = origin");
  await withdraw(proof);
  await drain();
  expect(await value(record)).toEqual({ model: "L" });
  const facts = (
    await admin.query<{ previous: unknown }>(
      `select ac.body->'previous' as previous from weft.audit_content ac
       join weft.audit_facts f on f.company_id=ac.company_id and f.id=ac.fact_id
       where f.action_id='core.plugin.record.updated' and ac.body->>'record_key'='b1'
         and ac.body->>'installation'=$1`,
      [plugin],
    )
  ).rows;
  expect(facts).toEqual([{ previous: { label: "Body", value: { model: "L" }, version: 1 } }]);
  const effects = (
    await admin.query<{ previous: string[] }>(
      "select previous from weft.team_effects where id=$1",
      [effect],
    )
  ).rows;
  expect(effects.map((row) => row.previous.map((text) => JSON.parse(text)))).toEqual([
    [{ id: record, op: "update", previous: { label: "Body", value: { model: "L" } } }],
  ]);
  // Undo cannot bring an erased value back.
  const token = await issuePluginContext(business, proof.context);
  if (!token) throw Error("missing context");
  await undoPluginRecord(business, proof.context, token, {
    resource: BODY,
    recordKey: "b1",
    factId: updated.factId,
  });
  expect(await value(record)).not.toHaveProperty("weight");
});

it("erases each person's sheet part, finds a partner by link and holds parts nobody owns", {
  timeout: 60000,
}, async () => {
  const { card, plugin } = await install(archiveCard("com.example.sheets"));
  const first = await person("Left sample");
  const second = await person("Right sample");
  const holder = await person("Sheet holder");
  const both = await sheet(
    plugin,
    first,
    { leftPerson: first, rightPerson: second, leftWeight: 80, rightWeight: 60, model: "Duo" },
    { subjects: [second] },
  );
  const partner = await sheet(
    plugin,
    holder,
    { leftPerson: holder, rightPerson: second, leftWeight: 70, rightWeight: 65, model: "Duo" },
    { subjects: [second] },
  );
  const unknown = await sheet(
    plugin,
    first,
    { leftWeight: 90, rightWeight: 50, model: "Duo" },
    { subjects: [second] },
  );
  const otherPurpose = await sheet(
    plugin,
    first,
    { leftPerson: first, leftWeight: 1 },
    { purpose: "marketing" },
  );
  await withdraw(await evidence(card.id, first, "left"));
  await drain();
  expect(await sheetValues(both)).toEqual({
    values: { leftPerson: first, rightPerson: second, rightWeight: 60, model: "Duo" },
    removed: ["leftWeight"],
  });
  expect((await sheetValues(unknown))?.values).toEqual({ model: "Duo" });
  expect((await sheetValues(otherPurpose))?.values).toEqual({ leftPerson: first, leftWeight: 1 });
  expect((await sheetValues(partner))?.values).toMatchObject({ leftWeight: 70, rightWeight: 65 });
  expect(await items(first, plugin)).toContainEqual(
    expect.objectContaining({ kind: "sheet", outcome: "review", reason: "shared" }),
  );
  await withdraw(await evidence(card.id, second, "right"));
  await drain();
  // The parts nobody owns wait once, on the first erasure; the second waits
  // for that decision.
  expect(
    (
      await admin.query(
        `select e.subject_id, i.outcome, i.reason from weft.purpose_erasure_items i
         join weft.purpose_erasures e on e.id=i.erasure_id where i.record_id=$1 order by e.created_at`,
        [unknown],
      )
    ).rows,
  ).toEqual([
    { subject_id: first, outcome: "review", reason: "shared" },
    { subject_id: second, outcome: "review", reason: "shared" },
  ]);
  expect(
    (await admin.query("select from weft.purpose_holds where record_id=$1", [unknown])).rowCount,
  ).toBe(2);
  expect((await sheetValues(partner))?.values).toEqual({
    leftPerson: holder,
    rightPerson: second,
    leftWeight: 70,
    model: "Duo",
  });
  expect((await sheetValues(both))?.values).toEqual({
    leftPerson: first,
    rightPerson: second,
    model: "Duo",
  });
});

it("erases a whole record only when it is the person's and holds a sheet nobody declared", {
  timeout: 60000,
}, async () => {
  const records = COMPLETE.filter((record) => record.resource !== SHEET).map((record) =>
    record.resource === BODY
      ? { resource: BODY, purpose: "archive", erase: "record" as const, owner: "person" }
      : record,
  );
  const { card, plugin } = await install(archiveCard("com.example.whole", { records }));
  const first = await person("Whole sample");
  const second = await person("Whole other");
  const holder = await person("Whole holder");
  const mine = await data(
    plugin,
    holder,
    "mine",
    { person: first, weight: 1 },
    {
      subjects: [first, second],
    },
  );
  const theirs = await data(
    plugin,
    holder,
    "theirs",
    { person: second, weight: 2 },
    {
      subjects: [first, second],
    },
  );
  const loose = await sheet(plugin, first, { leftWeight: 70 });
  await withdraw(await evidence(card.id, first));
  await drain();
  expect(await value(mine)).toBeUndefined();
  expect(await value(theirs)).toEqual({ person: second, weight: 2 });
  // The sheet's type is not declared and the sheet names no purpose.
  expect((await sheetValues(loose))?.values).toEqual({});
  expect(await items(first, plugin)).toContainEqual(
    expect.objectContaining({ kind: "sheet", outcome: "review", reason: "undeclared" }),
  );
});

it("erases the whole merge tree and lets no unmerge happen while the erasure runs", {
  timeout: 60000,
}, async () => {
  const { card, plugin } = await install(archiveCard("com.example.merge"));
  const survivor = await person("Survivor sample");
  const absorbed = await person("Absorbed sample");
  const body = await data(plugin, absorbed, "x1", { weight: 90, model: "M" });
  await mergeContacts(business, company, owner, survivor, absorbed);
  const proof = await evidence(card.id, survivor);
  await withdraw(proof);
  await expect(unmergeContacts(business, company, owner, survivor, absorbed)).rejects.toThrow();
  await drain();
  expect(await value(body)).toEqual({ model: "M" });
  expect(await erasure(survivor, plugin)).toMatchObject({ status: "done" });
});

it("asks the owner after a merge closes a declaration and erases only on the owner's word", {
  timeout: 60000,
}, async () => {
  const { plugin } = await install(archiveCard("com.example.closed"));
  const subject = await imported("Closed sample", plugin);
  const body = await data(plugin, subject, "m1", { weight: 75 });
  await admin.query(
    "update weft.consent_declarations set ended_at=clock_timestamp(), ended_by='merged' where subject=$1 and plugin=$2",
    [subject, plugin],
  );
  await drain();
  const review = await erasure(subject, plugin);
  expect(review).toMatchObject({ status: "review", reason: "merge_close" });
  expect(await value(body)).toEqual({ weight: 75 });
  if (!review) throw Error("missing review");
  expect(await decidePurposeErasure(business, other, otherOwner, review.id, "erase", null)).toBe(
    false,
  );
  expect(await decidePurposeErasure(business, company, owner, review.id, "erase", null)).toBe(true);
  // Journalled like a declared No, with the declaration it erases by.
  expect(
    (
      await admin.query(
        "select operation from weft.person_rights where company_id=$1 order by ordinal desc limit 2",
        [company],
      )
    ).rows.map((row) => row.operation),
  ).toEqual([7, 6]);
  await drain();
  expect(await value(body)).toEqual({});
  expect(await erasure(subject, plugin)).toMatchObject({ status: "done" });
  // A merge that closes a declaration of a purpose without health data asks nothing.
  const { plugin: plain } = await install(archiveCard("com.example.closedplain"));
  await imported("Closed sample", plain);
  await admin.query(
    "update weft.plugins set manifest=jsonb_set(manifest,'{data,consentEvidence,healthPurposes}','[]') where id=$1",
    [plain],
  );
  await admin.query(
    "update weft.consent_declarations set ended_at=clock_timestamp(), ended_by='merged' where subject=$1 and plugin=$2",
    [subject, plain],
  );
  expect(await erasure(subject, plain)).toBeUndefined();
});

it("keeps the withdrawal record with the consent fields only and still answers revoked", {
  timeout: 60000,
}, async () => {
  const { card, plugin } = await install(archiveCard("com.example.state"));
  const subject = await person("State sample");
  await withdraw(await evidence(card.id, subject));
  await drain();
  const kept = (
    await admin.query<{ label: string; value: Record<string, unknown> }>(
      "select label, value from weft.plugin_company_records where plugin=$1 and resource=$2",
      [plugin, STATE],
    )
  ).rows;
  // Purpose, state, time and the opaque proof reference: no free text, no signer.
  expect(kept).toEqual([
    {
      label: "—",
      value: { use: "archive", ref: "document-one", withdrawn: true, when: expect.any(String) },
    },
  ]);
  expect(
    (
      await admin.query("select from weft.plugin_company_records where plugin=$1 and resource=$2", [
        plugin,
        PROOF,
      ])
    ).rowCount,
  ).toBe(0);
  expect(await status(subject, plugin)).toBe("revoked");
  // Erasure of the whole person still removes the kept record.
  expect(await personRights(business, company, owner, subject, "erase")).toMatchObject({
    review: false,
  });
  expect(
    JSON.stringify(
      (await admin.query("select value from weft.plugin_company_records where plugin=$1", [plugin]))
        .rows,
    ),
  ).not.toContain("document-one");
  expect(
    (await admin.query("select from weft.record_subjects where subject_id=$1", [subject])).rowCount,
  ).toBe(0);
  expect(
    (await admin.query("select from weft.purpose_erasures where subject_id=$1", [subject]))
      .rowCount,
  ).toBe(0);
  // A full erasure while a purpose erasure waits is the engine's own work:
  // it removes the person's own consent records past the purpose stop.
  const waiting = await person("Waiting sample");
  expect(await ask(plugin, waiting, "yes")).toBeTruthy();
  await admin.query(
    "select weft.enqueue_purpose_erasure($1,$2,'archive','owner',null,weft.purpose_snapshot($2,'archive'))",
    [waiting, plugin],
  );
  expect(await personRights(business, company, owner, waiting, "erase")).toMatchObject({
    review: false,
  });
  expect(
    (await admin.query("select from weft.consent_receipts where subject=$1", [waiting])).rowCount,
  ).toBe(0);
});

it("keeps old data refused with a No closed after a later ordinary Yes", {
  timeout: 60000,
}, async () => {
  const { card, plugin } = await install(archiveCard("com.example.declared"));
  const subject = await imported("Declared sample", plugin);
  const old = await data(plugin, subject, "old", { weight: 60, model: "Old" });
  expect(await ask(plugin, subject, "no")).toMatchObject({
    confirmation: card.data.consentRequests.archive.self.no,
  });
  expect(await erasure(subject, plugin)).toMatchObject({ status: "queued" });
  await drain();
  expect(await value(old)).toEqual({ model: "Old" });
  expect(await erasure(subject, plugin)).toMatchObject({ status: "done" });
  expect(await ask(plugin, subject, "yes", true)).toBeTruthy();
  expect(await status(subject, plugin)).toBe("yes");
  expect(
    (
      await admin.query<{ history: string }>(
        "select weft.history_status($1,$2,'archive') as history",
        [subject, plugin],
      )
    ).rows,
  ).toEqual([{ history: "no" }]);
  expect(
    (
      await admin.query(
        "select ended_by, declared_yes_at from weft.consent_declarations where subject=$1 and plugin=$2",
        [subject, plugin],
      )
    ).rows,
  ).toEqual([{ ended_by: "no", declared_yes_at: null }]);
  expect(await value(old)).toEqual({ model: "Old" });
  // A No on live evidence is a withdrawal, not a declared No.
  expect(await ask(plugin, subject, "no", true)).toBeTruthy();
  expect(
    (
      await admin.query(
        "select source from weft.purpose_erasures where subject_id=$1 and plugin=$2",
        [subject, plugin],
      )
    ).rows,
  ).toEqual([{ source: "withdrawal" }]);
  await drain();
  // A declared No on a purpose without health data erases nothing.
  const { plugin: plain } = await install(archiveCard("com.example.declaredplain"));
  await imported("Declared sample", plain);
  await admin.query(
    "update weft.plugins set manifest=jsonb_set(manifest,'{data,consentEvidence,healthPurposes}','[]') where id=$1",
    [plain],
  );
  expect(await ask(plain, subject, "no")).toBeTruthy();
  expect(await erasure(subject, plain)).toBeUndefined();
});

it("keeps the engine mark out of reach of every session role", { timeout: 60000 }, async () => {
  for (const pool of [business, jobs, runtime]) {
    await expect(
      withCompany(pool, company, (client) => client.query("select weft.purpose_engine_begin()")),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      withCompany(pool, company, (client) =>
        client.query(
          "insert into weft.purpose_runs(company_id,xact) values ($1,pg_current_xact_id())",
          [company],
        ),
      ),
    ).rejects.toMatchObject({ code: "42501" });
  }
  // No session setting opens the engine: nothing reads the old one.
  expect(
    (
      await admin.query(
        "select proname from pg_proc where pronamespace='weft'::regnamespace and prosrc like '%purpose_erasure_run%'",
      )
    ).rows,
  ).toEqual([]);
  const { card } = await install(archiveCard("com.example.mark"));
  const subject = await person("Mark sample");
  const proof = await evidence(card.id, subject);
  await withdraw(proof);
  expect(
    await readPluginRecord(business, proof.context, proof.bearer, PROOF, `document-${proof.key}`, [
      "record_key",
      "label",
      "value",
      "version",
    ]),
  ).toMatchObject({ status: "denied" });
  await drain();
});

it("replays an erasure with the recorded declaration and stays closed when it cannot", {
  timeout: 90000,
}, async () => {
  const { card, plugin } = await install(archiveCard("com.example.replay"));
  const subject = await person("Replay sample");
  const sheetId = await sheet(plugin, subject, { leftPerson: subject, leftWeight: 77, model: "S" });
  const body = await data(plugin, subject, "r1", { weight: 70, model: "R" });
  const proof = await evidence(card.id, subject);
  const before = (
    await admin.query<{ n: number }>(
      "select coalesce(max(ordinal),0)::int as n from weft.person_rights where company_id=$1",
      [company],
    )
  ).rows[0]!.n;
  const records = (
    await admin.query(
      "select id,resource,record_key,label,value,version from weft.plugin_company_records where plugin=$1",
      [plugin],
    )
  ).rows;
  const links = (
    await admin.query(
      `select kind,record_id,subject_id,origin,label,restricted from weft.record_subjects
       where record_id=any($1::uuid[])`,
      [records.map((row) => row.id)],
    )
  ).rows;
  await withdraw(proof);
  await drain();
  expect(await value(body)).toEqual({ model: "R" });
  const migrator = db.pool(MIGRATOR_ROLE);
  type Copy = {
    entries: Parameters<RightsReplica["replicate"]>[1];
    head: number;
    declarations: readonly PurposeDeclaration[];
  };
  const copy: Copy = { entries: [], head: 0, declarations: [] };
  const replica: RightsReplica = {
    async replicate(_, entries, declarations) {
      copy.entries = entries;
      copy.head = entries.length;
      copy.declarations = declarations;
    },
    async verifiedSnapshot() {
      return copy;
    },
  };
  await replicateRights(migrator, company, replica);
  expect(copy.declarations.length).toBeGreaterThan(0);
  expect(JSON.stringify(copy.declarations)).not.toMatch(/Replay sample|signed sheet/);
  // Open an older copy: the journal tail, the erasure and its declaration go,
  // the data come back.
  const restore = async (bodyValue: unknown) => {
    await admin.query("delete from weft.purpose_erasures where plugin=$1", [plugin]);
    await admin.query("delete from weft.person_rights where company_id=$1 and ordinal>$2", [
      company,
      before,
    ]);
    await admin.query(
      `delete from weft.purpose_declarations d where company_id=$1
       and not exists(select from weft.purpose_erasures e where e.declaration_id=d.id)`,
      [company],
    );
    await admin.query("delete from weft.record_subjects where record_id=any($1::uuid[])", [
      records.map((row) => row.id),
    ]);
    await admin.query("delete from weft.plugin_company_records where plugin=$1", [plugin]);
    for (const row of records)
      await admin.query(
        `insert into weft.plugin_company_records(company_id,id,plugin,resource,record_key,label,value,version)
         values ($1,$2,$3,$4,$5,$6,$7::jsonb,$8)`,
        [
          company,
          row.id,
          plugin,
          row.resource,
          row.record_key,
          row.label,
          JSON.stringify(row.value),
          row.version,
        ],
      );
    for (const row of links)
      await admin.query(
        `insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
         values ($1,$2,$3,$4,$5,$6,$7)`,
        [company, row.kind, row.record_id, row.subject_id, row.origin, row.label, row.restricted],
      );
    await admin.query("update weft.plugin_data set value=$2::jsonb where id=$1", [
      body,
      JSON.stringify(bodyValue),
    ]);
    await admin.query(
      "update weft.plugin_sheets set payload=payload||jsonb_build_object('values',$2::jsonb) where id=$1",
      [sheetId, JSON.stringify({ leftPerson: subject, leftWeight: 77, model: "S" })],
    );
  };
  await restore({ weight: 70, model: "R" });
  // The installed card now declares nothing: the replay uses the recorded one.
  await weaken("update weft.plugins set manifest=manifest #- '{data,purposeErasure}' where id=$1", [
    plugin,
  ]);
  const declarations = copy.declarations;
  copy.declarations = [];
  await expect(
    replayRights(migrator, company, replica, coreStores, new Map()),
  ).rejects.toBeInstanceOf(PurposeRestoreClosed);
  expect(await value(body)).toEqual({ weight: 70, model: "R" });
  copy.declarations = declarations;
  await replayRights(migrator, company, replica, coreStores, new Map());
  expect(await value(body)).toEqual({ model: "R" });
  expect((await sheetValues(sheetId))?.values).toEqual({ leftPerson: subject, model: "S" });
  expect(await erasure(subject, plugin)).toMatchObject({ status: "done" });
  // A restored item that cannot be erased keeps the restore closed, and the
  // copy stays as it was.
  await restore({ readings: "broken", weight: 70 });
  await expect(
    replayRights(migrator, company, replica, coreStores, new Map()),
  ).rejects.toBeInstanceOf(PurposeRestoreClosed);
  expect(await value(body)).toEqual({ readings: "broken", weight: 70 });
});

it("works through the whole story of two people on one shared product", {
  timeout: 120000,
}, async () => {
  const records = COMPLETE.map((record) =>
    record.resource === BODY
      ? {
          ...record,
          parts: [
            { path: "readings[].points[].value", owner: "readings[].person" },
            { path: "scan", owner: "scanPerson", file: true as const },
          ],
        }
      : record,
  );
  const { card, plugin } = await install(archiveCard("com.example.story", { records }));
  const { card: otherCard, plugin: otherPlugin } = await install(
    archiveCard("com.example.story.other"),
  );
  const first = await person("Story first");
  const second = await person("Story second");
  const duplicate = await person("Story first again");
  const digest = createHash("sha256").update("story-scan").digest();
  const scan = (
    await admin.query<{ id: string }>(
      `insert into weft.files(company_id,contact_id,sha256,byte_size,media_type,display_name,added_by)
       values ($1,$2,$3,10,'image/png','scan.png',$4) returning id`,
      [company, first, digest, owner.id],
    )
  ).rows[0]!.id;
  const productValue = {
    readings: [
      {
        person: first,
        points: [
          { at: 1, value: 81 },
          { at: 2, value: 80 },
        ],
      },
      { person: second, points: [{ at: 1, value: 62 }] },
    ],
    scan,
    scanPerson: first,
    model: "Duo",
  };
  const product = await data(plugin, first, "bed", productValue, { subjects: [second] });
  const sheetValuesBefore = {
    leftPerson: first,
    rightPerson: second,
    leftWeight: 81,
    rightWeight: 62,
    model: "Duo",
  };
  const confirmed = await sheet(plugin, first, sheetValuesBefore, {
    subjects: [second],
    purpose: "archive",
  });
  const older = await data(plugin, duplicate, "old", {
    readings: [{ person: duplicate, points: [{ at: 0, value: 79 }] }],
    model: "Old",
  });
  const elsewhere = await data(otherPlugin, first, "elsewhere", { weight: 1 });
  const quote = randomUUID();
  await admin.query("set session_replication_role = replica");
  try {
    await admin.query(
      `insert into weft.quotes(company_id,id,contact_id,title,number,number_year,number_seq,revision,lineage)
       values ($1,$2,$3,'Bed','Q-1',2026,1,1,$2)`,
      [company, quote, first],
    );
    await admin.query(
      `insert into weft.payment_events(company_id,request_id,actor,kind,lineage,revision_id,amount,input)
       values ($1,gen_random_uuid(),$2,'receipt',$3,$3,100,'{}')`,
      [company, owner.id, quote],
    );
  } finally {
    await admin.query("set session_replication_role = origin");
  }
  await mergeContacts(business, company, owner, first, duplicate);
  const proof = await evidence(card.id, first);
  await evidence(otherCard.id, first, "other");
  // An older backup, taken before the withdrawal.
  const before = (
    await admin.query<{ n: number }>(
      "select coalesce(max(ordinal),0)::int as n from weft.person_rights where company_id=$1",
      [company],
    )
  ).rows[0]!.n;
  const companyRows = (
    await admin.query(
      "select id,resource,record_key,label,value,version from weft.plugin_company_records where plugin=$1",
      [plugin],
    )
  ).rows;
  const links = (
    await admin.query(
      `select kind,record_id,subject_id,origin,label,restricted from weft.record_subjects
       where record_id=any($1::uuid[])`,
      [companyRows.map((row) => row.id)],
    )
  ).rows;
  await withdraw(proof);
  await drain();
  const expected = async () => {
    expect(await value(product)).toEqual({
      readings: [
        { person: first, points: [{ at: 1 }, { at: 2 }] },
        { person: second, points: [{ at: 1, value: 62 }] },
      ],
      scanPerson: first,
      model: "Duo",
    });
    expect((await admin.query("select from weft.files where id=$1", [scan])).rowCount).toBe(0);
    expect(await sheetValues(confirmed)).toEqual({
      values: { leftPerson: first, rightPerson: second, rightWeight: 62, model: "Duo" },
      removed: ["leftWeight"],
    });
    expect(await value(older)).toEqual({
      readings: [{ person: duplicate, points: [{ at: 0 }] }],
      model: "Old",
    });
    // Another plugin erases its own data; quotes and payments stay.
    expect(await value(elsewhere)).toEqual({ weight: 1 });
    expect((await admin.query("select from weft.quotes where id=$1", [quote])).rowCount).toBe(1);
    expect(
      (await admin.query("select from weft.payment_events where lineage=$1", [quote])).rowCount,
    ).toBe(1);
    expect(await erasure(first, plugin)).toMatchObject({ status: "done", reason: null });
    expect(await erasure(second, plugin)).toBeUndefined();
  };
  await expected();
  expect(
    (await openPurposeErasures(business, company, owner)).find(
      (row) => row.subject_id === first && row.plugin_name === card.id,
    ),
  ).toMatchObject({ status: "done", subject_name: "Story first", other_plugins: [otherCard.id] });
  // Opening the older backup replays the same erasure.
  const migrator = db.pool(MIGRATOR_ROLE);
  const copy: {
    entries: Parameters<RightsReplica["replicate"]>[1];
    head: number;
    declarations: readonly PurposeDeclaration[];
  } = { entries: [], head: 0, declarations: [] };
  const replica: RightsReplica = {
    async replicate(_, entries, declarations) {
      copy.entries = entries;
      copy.head = entries.length;
      copy.declarations = declarations;
    },
    async verifiedSnapshot() {
      return copy;
    },
  };
  await replicateRights(migrator, company, replica);
  await admin.query("delete from weft.purpose_erasures where plugin=$1", [plugin]);
  await admin.query("delete from weft.person_rights where company_id=$1 and ordinal>$2", [
    company,
    before,
  ]);
  await admin.query(
    `delete from weft.purpose_declarations d where company_id=$1
     and not exists(select from weft.purpose_erasures e where e.declaration_id=d.id)`,
    [company],
  );
  await admin.query("delete from weft.record_subjects where record_id=any($1::uuid[])", [
    companyRows.map((row) => row.id),
  ]);
  await admin.query("delete from weft.plugin_company_records where plugin=$1", [plugin]);
  for (const row of companyRows)
    await admin.query(
      `insert into weft.plugin_company_records(company_id,id,plugin,resource,record_key,label,value,version)
       values ($1,$2,$3,$4,$5,$6,$7::jsonb,$8)`,
      [
        company,
        row.id,
        plugin,
        row.resource,
        row.record_key,
        row.label,
        JSON.stringify(row.value),
        row.version,
      ],
    );
  for (const row of links)
    await admin.query(
      `insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
       values ($1,$2,$3,$4,$5,$6,$7)`,
      [company, row.kind, row.record_id, row.subject_id, row.origin, row.label, row.restricted],
    );
  await admin.query(
    `insert into weft.files(company_id,id,contact_id,sha256,byte_size,media_type,display_name,added_by)
     values ($1,$2,$3,$4,10,'image/png','scan.png',$5)`,
    [company, scan, first, digest, owner.id],
  );
  await admin.query("update weft.plugin_data set value=$2::jsonb where id=$1", [
    product,
    JSON.stringify(productValue),
  ]);
  await admin.query(
    "update weft.plugin_sheets set payload=payload||jsonb_build_object('values',$2::jsonb) where id=$1",
    [confirmed, JSON.stringify(sheetValuesBefore)],
  );
  await replayRights(migrator, company, replica, coreStores, new Map());
  await expected();
});

it("stops reads and lists of the person's declared records only while the erasure waits", {
  timeout: 60000,
}, async () => {
  const { card } = await install(archiveCard("com.example.reads"));
  const first = await person("Reads sample");
  const second = await person("Reads other");
  const proof = await evidence(card.id, first);
  const elsewhere = await evidence(card.id, second, "other");
  // A record the second person shares with the first.
  const both = await evidence(card.id, second, "both", [second, first]);
  for (const who of [proof, elsewhere])
    expect(
      await writePluginRecord(business, who.context, who.bearer, {
        op: "create",
        resource: BODY,
        recordKey: "b1",
        fields: { label: "Body", value: { weight: 70, model: "R" } },
      }),
    ).toMatchObject({ status: "saved" });
  const list = (who: typeof proof) =>
    listPluginRecords(business, who.context, who.bearer, {
      resource: BODY,
      fields: ["record_key", "label", "value", "version"],
    });
  const read = (who: typeof proof) =>
    readPluginRecord(business, who.context, who.bearer, BODY, "b1", [
      "record_key",
      "label",
      "value",
      "version",
    ]);
  await withdraw(proof);
  expect(await list(proof)).toMatchObject({ status: "denied" });
  expect(await read(proof)).toMatchObject({ status: "denied" });
  expect(await list(elsewhere)).toMatchObject({ status: "ok" });
  expect(await read(elsewhere)).toMatchObject({ status: "ok" });
  const company = (key: string) =>
    readPluginRecord(business, both.context, both.bearer, PROOF, `document-${key}`, [
      "record_key",
      "value",
    ]);
  expect(await company("both")).toMatchObject({ status: "denied" });
  expect(await company("other")).toMatchObject({ status: "ok" });
  await drain();
  expect(await read(proof)).toMatchObject({ status: "ok", record: { value: { model: "R" } } });
  expect(await list(proof)).toMatchObject({ status: "ok" });
});

it("clears receipts, the declared yes and assistant turns of that purpose", {
  timeout: 60000,
}, async () => {
  const { card, plugin } = await install(archiveCard("com.example.derived"));
  const subject = await person("Derived sample");
  expect(await ask(plugin, subject, "yes")).toBeTruthy();
  const receipt = (
    await admin.query<{ id: string; responder: string }>(
      "select id, responder from weft.consent_receipts where subject=$1",
      [subject],
    )
  ).rows[0];
  if (!receipt) throw Error("missing receipt");
  const proof = await evidence(card.id, subject);
  await admin.query(
    `insert into weft.consent_declarations(company_id,plugin,purpose,subject,declared_by,reason,ended_at,
       ended_by,declared_yes_at,declared_yes_receipt,declared_yes_respondent,declared_yes_role,
       declared_yes_variant)
     values ($1,$2,'archive',$3,$4,'Historical record',clock_timestamp(),'yes',clock_timestamp(),$5,$6,
       'self','declared')`,
    [company, plugin, subject, owner.id, receipt.id, receipt.responder],
  );
  const turn = randomUUID();
  await admin.query(
    `insert into weft.record_ai_events(company_id,id,person,contact,operation,route,supplier)
     values ($1,$2,$3,$4,'answer','direct','sample')`,
    [company, turn, owner.id, subject],
  );
  await admin.query(
    `insert into weft.record_ai_turns(company_id,id,expires,scope,content)
     values ($1,$2,now()+interval '1 day','contact',$3::jsonb)`,
    [company, turn, JSON.stringify({ text: "the reading was 80" })],
  );
  await withdraw(proof);
  await drain();
  expect(
    (await admin.query("select from weft.consent_receipts where subject=$1", [subject])).rowCount,
  ).toBe(0);
  expect(
    (
      await admin.query(
        "select declared_yes_at from weft.consent_declarations where subject=$1 and plugin=$2",
        [subject, plugin],
      )
    ).rows,
  ).toEqual([{ declared_yes_at: null }]);
  expect(
    (await admin.query("select content from weft.record_ai_turns where id=$1", [turn])).rows,
  ).toEqual([{ content: {} }]);
  // Started without a withdrawal (an owner's erase after a merge close), the
  // erasure clears them itself, also when the proof waits for the owner.
  const second = await person("Derived other");
  const partner = await person("Derived partner");
  expect(await ask(plugin, second, "yes")).toBeTruthy();
  const kept = (
    await admin.query<{ id: string; responder: string; proof: string }>(
      "select id, responder, proof from weft.consent_receipts where subject=$1",
      [second],
    )
  ).rows[0];
  if (!kept) throw Error("missing receipt");
  await link(kept.proof, [partner]);
  await admin.query(
    `insert into weft.consent_declarations(company_id,plugin,purpose,subject,declared_by,reason,ended_at,
       ended_by,declared_yes_at,declared_yes_receipt,declared_yes_respondent,declared_yes_role,
       declared_yes_variant)
     values ($1,$2,'archive',$3,$4,'Historical record',clock_timestamp(),'merged',clock_timestamp(),$5,$6,
       'self','declared')`,
    [company, plugin, second, owner.id, kept.id, kept.responder],
  );
  await admin.query(
    "select weft.enqueue_purpose_erasure($1,$2,'archive','owner',null,weft.purpose_snapshot($2,'archive'))",
    [second, plugin],
  );
  await drain();
  expect(
    (await admin.query("select from weft.consent_receipts where subject=$1", [second])).rowCount,
  ).toBe(0);
  expect(
    (
      await admin.query(
        "select declared_yes_at from weft.consent_declarations where subject=$1 and plugin=$2",
        [second, plugin],
      )
    ).rows,
  ).toEqual([{ declared_yes_at: null }]);
});

it("exports whether a refusal followed a proof and clears it on full erasure", {
  timeout: 60000,
}, async () => {
  const { plugin } = await install(archiveCard("com.example.refusal"));
  const subject = await person("Refusal sample");
  expect(await ask(plugin, subject, "yes")).toBeTruthy();
  expect(await ask(plugin, subject, "no", true)).toBeTruthy();
  await drain();
  expect(
    (await admin.query("select had_proof from weft.consent_refusals where subject=$1", [subject]))
      .rows,
  ).toEqual([{ had_proof: true }]);
  expect(JSON.stringify(await personRights(business, company, owner, subject, "export"))).toContain(
    '"hadProof":true',
  );
  expect(await personRights(business, company, owner, subject, "erase")).toMatchObject({
    review: false,
  });
  expect(
    (await admin.query("select had_proof from weft.consent_refusals where subject=$1", [subject]))
      .rows,
  ).toEqual([{ had_proof: null }]);
});

// An owner ID that is neither in the person's tree nor a live subject of the
// item cannot be told apart: that part waits for the owner, in lists, nested
// paths, whole records and sheets alike.
it("sends a part to review when its owner ID is unknown, unlinked, of another company, erased or no ID", {
  timeout: 90000,
}, async () => {
  const records = COMPLETE.map((record) =>
    record.resource === BODY
      ? {
          ...record,
          parts: [
            { path: "readings[].value", owner: "readings[].person" },
            { path: "left.weight", owner: "left.person" },
          ],
        }
      : record.resource === NOTES
        ? { resource: NOTES, purpose: "archive", erase: "record" as const, owner: "person" }
        : record,
  );
  const { card, plugin } = await install(archiveCard("com.example.unknown", { records }));
  const site = await createSite(business, other, otherOwner, "Elsewhere sample");
  const foreign = await createContact(business, other, otherOwner, {
    kind: "person",
    name: "Elsewhere sample",
    siteId: site,
  });
  const gone = await person("Gone sample");
  // A live person of the company, not linked to the item.
  const unlinked = await person("Unlinked sample");
  const owners = { missing: randomUUID(), foreign, gone, unlinked, text: "not-an-id" } as const;
  for (const [key, stranger] of Object.entries(owners)) {
    const subject = await person(`Unknown ${key}`);
    const list = await data(
      plugin,
      subject,
      "list",
      {
        readings: [
          { person: subject, value: 1 },
          { person: stranger, value: 2 },
        ],
        model: "L",
      },
      { subjects: [subject] },
    );
    const nested = await data(
      plugin,
      subject,
      "nested",
      { left: { person: stranger, weight: 3 }, model: "N" },
      { subjects: [subject] },
    );
    const whole = await data(
      plugin,
      subject,
      "whole",
      { person: stranger, text: "kept" },
      { resource: NOTES, subjects: [subject] },
    );
    const paper = await sheet(plugin, subject, {
      leftPerson: stranger,
      leftWeight: 4,
      rightPerson: subject,
      rightWeight: 5,
    });
    if (key === "gone") {
      // Once a subject of each item, then erased.
      for (const record of [list, nested, whole]) await link(record, [gone]);
      await link(paper, [gone]);
      await admin.query("update weft.contacts set erased_at=clock_timestamp() where id=$1", [gone]);
    }
    await withdraw(await evidence(card.id, subject, key));
    await drain();
    expect(await erasure(subject, plugin)).toMatchObject({ status: "review" });
    const outcome = await items(subject, plugin);
    const reviewed = outcome.filter((item) => item.outcome === "review");
    expect(reviewed.filter((item) => item.kind === "record")).toHaveLength(3);
    expect(reviewed.filter((item) => item.kind === "sheet")).toHaveLength(1);
    const heldValues = async (record: string) =>
      (
        await admin.query<{ value: unknown }>(
          "select value from weft.purpose_holds where record_id=$1 order by path",
          [record],
        )
      ).rows.map((row) => row.value);
    if (key === "text") {
      // No ID at all: the whole value waits, out of the item, for the owner.
      expect(reviewed.every((item) => item.reason === "value")).toBe(true);
      for (const record of [list, nested, whole]) expect(await value(record)).toEqual({});
      expect(await heldValues(list)).toEqual([
        {
          readings: [
            { person: subject, value: 1 },
            { person: stranger, value: 2 },
          ],
          model: "L",
        },
      ]);
      expect(await heldValues(whole)).toEqual([{ person: stranger, text: "kept" }]);
      continue;
    }
    expect(reviewed.every((item) => item.reason === "shared")).toBe(true);
    // The person's own part goes; the stranger's waits out of the record.
    expect(await value(list)).toEqual({
      readings: [{ person: subject }, { person: stranger }],
      model: "L",
    });
    expect(await heldValues(list)).toEqual([2]);
    expect(await value(nested)).toEqual({ left: { person: stranger }, model: "N" });
    expect(await heldValues(nested)).toEqual([3]);
    expect(await heldValues(whole)).toEqual([{ person: stranger, text: "kept" }]);
    expect((await sheetValues(paper))?.values).toEqual({
      leftPerson: stranger,
      rightPerson: subject,
    });
    expect(await heldValues(paper)).toEqual([{ value: 4, decision: null }]);
  }
});

// A state made before the one-person rule, bound to two people.
async function legacyState(proof: Awaited<ReturnType<typeof evidence>>, others: string[]) {
  const state = (
    await admin.query<{ id: string }>(
      `select r.id from weft.plugin_company_records r join weft.plugins p on p.id=r.plugin
       where p.plugin_id=$1 and r.resource=$2 and r.record_key=$3`,
      [proof.context.pluginId, STATE, `decision-${proof.key}`],
    )
  ).rows[0]!.id;
  await admin.query("alter table weft.record_subjects disable trigger consent_state_one_subject");
  try {
    await link(state, others);
  } finally {
    await admin.query("alter table weft.record_subjects enable trigger consent_state_one_subject");
  }
  return state;
}

async function journal(subject: string, operation: number) {
  return (
    await admin.query(
      "select from weft.person_rights where company_id=$1 and subject_id=$2 and operation=$3",
      [company, subject, operation],
    )
  ).rowCount;
}

it("erases only the person whose withdrawal was recorded on a state bound to two people", {
  timeout: 60000,
}, async () => {
  const { card, plugin } = await install(archiveCard("com.example.withdrawer"));
  const first = await person("Withdrawer sample");
  const second = await person("Withdrawer partner");
  const mine = await data(plugin, first, "b1", { weight: 80, model: "R" });
  const theirs = await data(plugin, second, "b1", { weight: 60, model: "R" });
  const proof = await evidence(card.id, first);
  const state = await legacyState(proof, [second]);
  const before = await status(second, plugin);
  // The plugin writes the withdrawal for the first person.
  await withdraw(proof);
  await drain();
  expect(await value(mine)).toEqual({ model: "R" });
  expect(await erasure(first, plugin)).toMatchObject({ status: "done" });
  expect(await status(first, plugin)).toBe("revoked");
  expect(await journal(first, 8)).toBe(1);
  // The second person's data, consent and history stay as they were.
  expect(await value(theirs)).toEqual({ weight: 60, model: "R" });
  expect(await erasure(second, plugin)).toBeUndefined();
  expect(await status(second, plugin)).toBe(before);
  expect(await journal(second, 8)).toBe(0);
  expect(
    (
      await admin.query("select subject_id from weft.consent_withdrawers where state_id=$1", [
        state,
      ])
    ).rows,
  ).toEqual([{ subject_id: first }]);
});

it("erases nobody by guess when the withdrawer is unknown and stops use until the owner decides", {
  timeout: 60000,
}, async () => {
  const { card, plugin } = await install(archiveCard("com.example.unknownwithdrawer"));
  const first = await person("Unnamed sample");
  const second = await person("Unnamed partner");
  const mine = await data(plugin, first, "b1", { weight: 80, model: "R" });
  const theirs = await data(plugin, second, "b1", { weight: 60, model: "R" });
  const proof = await evidence(card.id, first);
  const partner = await evidence(card.id, second, "partner");
  const state = await legacyState(proof, [second]);
  // A change of the state that names no person.
  await admin.query(
    `update weft.plugin_company_records set value=value||'{"withdrawn":true}'::jsonb,version=version+1
     where id=$1`,
    [state],
  );
  await drain();
  for (const subject of [first, second])
    expect(await erasure(subject, plugin)).toMatchObject({
      status: "review",
      reason: "withdrawer_unknown",
    });
  expect(await value(mine)).toEqual({ weight: 80, model: "R" });
  expect(await value(theirs)).toEqual({ weight: 60, model: "R" });
  // Use of the data for the purpose stops for both.
  for (const who of [proof, partner])
    expect(
      await readPluginRecord(business, who.context, who.bearer, BODY, "b1", ["value"]),
    ).toMatchObject({ status: "denied" });
  const decide = async (subject: string, decision: "erase" | "keep", note: string | null) =>
    decidePurposeErasure(
      business,
      company,
      owner,
      (await erasure(subject, plugin))!.id,
      decision,
      note,
    );
  expect(await decide(first, "erase", null)).toBe(true);
  // The journal names who withdrew, so that a restore erases only that person.
  expect(await journal(first, 8)).toBe(1);
  expect(await journal(second, 8)).toBe(0);
  await drain();
  expect(await value(mine)).toEqual({ model: "R" });
  expect(await erasure(first, plugin)).toMatchObject({ status: "done" });
  expect(await status(first, plugin)).toBe("revoked");
  expect(await decide(second, "keep", " ")).toBe(false);
  expect(await decide(second, "keep", "The partner did not withdraw")).toBe(true);
  expect(await value(theirs)).toEqual({ weight: 60, model: "R" });
  expect(await status(second, plugin)).not.toBe("revoked");
  expect(
    await readPluginRecord(business, partner.context, partner.bearer, BODY, "b1", ["value"]),
  ).toMatchObject({
    status: "ok",
  });
});

it("binds a new consent state to exactly one person", { timeout: 60000 }, async () => {
  const { card } = await install(archiveCard("com.example.onestate"));
  const first = await person("One state sample");
  const second = await person("One state partner");
  const context = target(card.id, first);
  const bearer = await issuePluginContext(business, context);
  if (!bearer) throw Error("missing context");
  const state = { use: "archive", ref: "document-x", withdrawn: false, when: null, note: "" };
  expect(
    await writePluginRecord(business, context, bearer, {
      op: "create",
      resource: STATE,
      recordKey: "decision-two",
      fields: { label: "Two", value: state },
      policy: { subjects: [first, second] },
    }),
  ).toMatchObject({ status: "denied" });
  expect(
    await writePluginRecord(business, context, bearer, {
      op: "create",
      resource: STATE,
      recordKey: "decision-one",
      fields: { label: "One", value: state },
      policy: { subjects: [first] },
    }),
  ).toMatchObject({ status: "saved" });
  expect(
    await writePluginRecord(business, context, bearer, {
      op: "link",
      resource: STATE,
      recordKey: "decision-one",
      expectedVersion: 1,
      fields: { subject: second },
    }),
  ).toMatchObject({ status: "denied" });
  const id = (
    await admin.query<{ id: string }>(
      `select r.id from weft.plugin_company_records r join weft.plugins p on p.id=r.plugin
       where p.plugin_id=$1 and r.resource=$2 and r.record_key='decision-one'`,
      [card.id, STATE],
    )
  ).rows[0]!.id;
  await expect(link(id, [second])).rejects.toThrow(/one person/);
  expect(
    (await admin.query("select subject_id from weft.record_subjects where record_id=$1", [id]))
      .rows,
  ).toEqual([{ subject_id: first }]);
  // A proof may still name several people.
  expect(
    await writePluginRecord(business, context, bearer, {
      op: "create",
      resource: PROOF,
      recordKey: "document-two",
      fields: { label: "Two", value: "signed sheet" },
      policy: { subjects: [first, second] },
    }),
  ).toMatchObject({ status: "saved" });
});

// Two erasures on one record: the second waits for the first's held part,
// never holds the record twice, and each one clears its person's values from
// history. A read after the review never returns a held part.
it("lets a second erasure of one record wait for the first and redacts history for each", {
  timeout: 60000,
}, async () => {
  const { card, plugin } = await install(archiveCard("com.example.twice"));
  const first = await person("Twice first");
  const second = await person("Twice second");
  const holder = await person("Twice holder");
  const owned = await evidence(card.id, holder, "holder");
  expect(
    await writePluginRecord(business, owned.context, owned.bearer, {
      op: "create",
      resource: BODY,
      recordKey: "bed",
      fields: { label: "Bed", value: { model: "Duo" } },
    }),
  ).toMatchObject({ status: "saved" });
  const bed = (
    await admin.query<{ id: string }>(
      "select id from weft.plugin_data where plugin=$1 and record_key='bed'",
      [plugin],
    )
  ).rows[0]!.id;
  await link(bed, [first, second]);
  expect(
    await writePluginRecord(business, owned.context, owned.bearer, {
      op: "update",
      resource: BODY,
      recordKey: "bed",
      expectedVersion: 1,
      fields: {
        value: {
          readings: [
            { person: first, value: 81 },
            { person: second, value: 61 },
          ],
          weight: 142,
          model: "Duo",
        },
      },
    }),
  ).toMatchObject({ status: "saved" });
  expect(
    await writePluginRecord(business, owned.context, owned.bearer, {
      op: "update",
      resource: BODY,
      recordKey: "bed",
      expectedVersion: 2,
      fields: {
        value: {
          readings: [
            { person: first, value: 80 },
            { person: second, value: 60 },
          ],
          weight: 140,
          model: "Duo",
        },
      },
    }),
  ).toMatchObject({ status: "saved" });
  const history = async () =>
    JSON.stringify(
      (
        await admin.query(
          `select ac.body from weft.audit_content ac
           join weft.audit_facts f on f.company_id=ac.company_id and f.id=ac.fact_id
           where f.action_id like 'core.plugin.record.%' and ac.body->>'record_key'='bed'
             and ac.body->>'installation'=$1`,
          [plugin],
        )
      ).rows,
    );
  const holds = async () =>
    (
      await admin.query<{ path: string[]; value: unknown }>(
        "select path, value from weft.purpose_holds where record_id=$1 order by item_id",
        [bed],
      )
    ).rows;
  expect(await history()).toMatch(/81/);
  await withdraw(await evidence(card.id, first, "first"));
  await drain();
  expect(await value(bed)).toEqual({
    readings: [{ person: first }, { person: second, value: 60 }],
    model: "Duo",
  });
  expect(await history()).not.toMatch(/"value": ?8[01]\b/);
  expect(await history()).toMatch(/"value": ?61\b/);
  // A read after the review returns the record without the held part.
  const read = await readPluginRecord(business, owned.context, owned.bearer, BODY, "bed", [
    "value",
  ]);
  expect(read).toMatchObject({ status: "ok" });
  expect(JSON.stringify(read)).not.toMatch(/140|"value": ?80\b/);
  // The second erasure waits for the first's held part and holds nothing.
  await withdraw(await evidence(card.id, second, "second"));
  await drain();
  expect(await holds()).toEqual([{ path: ["weight"], value: 140 }]);
  const waiting = (await items(second, plugin)).find(
    (item) => item.kind === "record" && item.outcome === "review",
  );
  if (!waiting) throw Error("missing waiting item");
  expect(waiting.reason).toBe("shared");
  expect(await erasure(second, plugin)).toMatchObject({ status: "review" });
  // Its owner's decision waits for the first one.
  expect(await decidePurposeItem(business, company, owner, waiting.id, "erase", null)).toBe(false);
  const held = (await items(first, plugin)).find(
    (item) => item.kind === "record" && item.outcome === "review",
  );
  if (!held) throw Error("missing held item");
  expect(
    await decidePurposeItem(business, company, owner, held.id, "keep", "Both still use the bed"),
  ).toBe(true);
  expect(await value(bed)).toMatchObject({ weight: 140 });
  // Now the second runs again on the record as it is: its reading goes, and
  // the weight that cannot be told apart waits once more, for this person.
  expect(await decidePurposeItem(business, company, owner, waiting.id, "erase", null)).toBe(true);
  expect(await value(bed)).toEqual({
    readings: [{ person: first }, { person: second }],
    model: "Duo",
  });
  expect(await holds()).toEqual([{ path: ["weight"], value: 140 }]);
  expect(await erasure(second, plugin)).toMatchObject({ status: "review" });
  expect(await decidePurposeItem(business, company, owner, waiting.id, "erase", null)).toBe(true);
  expect(await holds()).toEqual([]);
  expect(await value(bed)).toEqual({
    readings: [{ person: first }, { person: second }],
    model: "Duo",
  });
  expect(await history()).not.toMatch(/"value": ?6[01]\b|"value": ?8[01]\b/);
  expect(await history()).toMatch(/Duo/);
  expect(await erasure(second, plugin)).toMatchObject({ status: "done" });
  expect(await erasure(first, plugin)).toMatchObject({ status: "done" });
});

// A whole record held by one erasure is never held again, empty, by another:
// putting that empty copy back would wipe the record.
it("never holds a whole record twice, so keeping it brings the value back", {
  timeout: 60000,
}, async () => {
  const records = COMPLETE.map((record) =>
    record.resource === NOTES
      ? { resource: NOTES, purpose: "archive", erase: "record" as const, owner: "person" }
      : record,
  );
  const { card, plugin } = await install(archiveCard("com.example.wholetwice", { records }));
  const first = await person("Whole twice first");
  const second = await person("Whole twice second");
  const holder = await person("Whole twice holder");
  const note = await data(
    plugin,
    holder,
    "n1",
    { text: "nobody named" },
    { resource: NOTES, subjects: [first, second] },
  );
  await withdraw(await evidence(card.id, first, "first"));
  await drain();
  await withdraw(await evidence(card.id, second, "second"));
  await drain();
  const holds = async () =>
    (
      await admin.query<{ path: string[]; value: unknown }>(
        "select path, value from weft.purpose_holds where record_id=$1",
        [note],
      )
    ).rows;
  expect(await holds()).toEqual([{ path: [], value: { text: "nobody named" } }]);
  const pending = async (subject: string) => {
    const item = (await items(subject, plugin)).find(
      (row) => row.kind === "record" && row.outcome === "review",
    );
    if (!item) throw Error("missing review item");
    return item.id;
  };
  const waiting = await pending(second);
  expect(
    await decidePurposeItem(business, company, owner, await pending(first), "keep", "Still used"),
  ).toBe(true);
  expect(await value(note)).toEqual({ text: "nobody named" });
  expect(await decidePurposeItem(business, company, owner, waiting, "keep", "Still used")).toBe(
    true,
  );
  expect(await value(note)).toEqual({ text: "nobody named" });
  expect(await holds()).toEqual([]);
  expect(await erasure(second, plugin)).toMatchObject({ status: "done" });
  // The same for a consent proof both people signed.
  const third = await person("Whole twice third");
  const fourth = await person("Whole twice fourth");
  const signed = await evidence(card.id, third, "signed", [third, fourth]);
  const proof = (
    await admin.query<{ id: string; value: unknown }>(
      `select r.id, r.value from weft.plugin_company_records r
       where r.plugin=$1 and r.resource=$2 and r.record_key='document-signed'`,
      [plugin, PROOF],
    )
  ).rows[0]!;
  await withdraw(signed);
  await drain();
  await withdraw(await evidence(card.id, fourth, "fourth"));
  await drain();
  const proofHolds = async () =>
    (await admin.query("select path, value from weft.purpose_holds where record_id=$1", [proof.id]))
      .rows;
  expect(await proofHolds()).toEqual([{ path: [], value: proof.value }]);
  const proofItem = async (subject: string) => {
    const found = (
      await admin.query<{ id: string }>(
        `select i.id from weft.purpose_erasure_items i join weft.purpose_erasures e on e.id=i.erasure_id
         where e.subject_id=$1 and i.record_id=$2 and i.outcome='review'`,
        [subject, proof.id],
      )
    ).rows[0];
    if (!found) throw Error("missing proof item");
    return found.id;
  };
  const later = await proofItem(fourth);
  expect(
    await decidePurposeItem(business, company, owner, await proofItem(third), "keep", "Signed"),
  ).toBe(true);
  expect(await decidePurposeItem(business, company, owner, later, "keep", "Signed")).toBe(true);
  expect(
    (await admin.query("select value from weft.plugin_company_records where id=$1", [proof.id]))
      .rows,
  ).toEqual([{ value: proof.value }]);
});

// A file erasure that fails, here for lack of space, sends that item alone
// to review with nothing lost; the owner's erase tries it again.
it("sends a file erasure that runs out of space to review and erases it on the owner's word", {
  timeout: 60000,
}, async () => {
  const { card, plugin } = await install(archiveCard("com.example.nospace"));
  const subject = await person("No space sample");
  const digest = createHash("sha256").update("full-disk.pdf").digest();
  const scan = (
    await admin.query<{ id: string }>(
      `insert into weft.files(company_id,contact_id,sha256,byte_size,media_type,display_name,added_by)
       values ($1,$2,$3,10,'application/pdf','full-disk.pdf',$4) returning id`,
      [company, subject, digest, owner.id],
    )
  ).rows[0]!.id;
  const body = await data(plugin, subject, "scan", { scan, weight: 80, model: "R" });
  const plain = await data(plugin, subject, "other", { weight: 70, model: "S" });
  await admin.query(`create function pg_temp.no_space() returns trigger language plpgsql as $$
    begin raise exception 'could not extend file' using errcode='53100'; end $$`);
  await admin.query(
    `create trigger purpose_no_space before delete on weft.files for each row
     when (old.id = '${scan}'::uuid) execute function pg_temp.no_space()`,
  );
  try {
    await withdraw(await evidence(card.id, subject));
    await drain();
  } finally {
    await admin.query("drop trigger purpose_no_space on weft.files");
  }
  // The record waits whole, out of use, and the file is still there.
  expect(await value(body)).toEqual({});
  expect(
    (await admin.query("select path, value from weft.purpose_holds where record_id=$1", [body]))
      .rows,
  ).toEqual([{ path: [], value: { scan, weight: 80, model: "R" } }]);
  expect((await admin.query("select from weft.files where id=$1", [scan])).rowCount).toBe(1);
  expect(await value(plain)).toEqual({ model: "S" });
  const failed = (await items(subject, plugin)).find((item) => item.outcome === "review");
  expect(failed).toMatchObject({ kind: "record", reason: "failed" });
  expect(await erasure(subject, plugin)).toMatchObject({ status: "review" });
  expect(await decidePurposeItem(business, company, owner, failed!.id, "erase", null)).toBe(true);
  expect(await value(body)).toEqual({ model: "R" });
  expect((await admin.query("select from weft.files where id=$1", [scan])).rowCount).toBe(0);
  expect(
    (await admin.query("select from weft.file_byte_drops where sha256=$1", [digest])).rowCount,
  ).toBe(1);
  expect(await erasure(subject, plugin)).toMatchObject({ status: "done" });
});

// An older copy of one plugin's data, to open after the rights replica.
async function oldCopy(plugin: string) {
  const ordinal = (
    await admin.query<{ n: number }>(
      "select coalesce(max(ordinal),0)::int as n from weft.person_rights where company_id=$1",
      [company],
    )
  ).rows[0]!.n;
  const records = (
    await admin.query(
      "select id,resource,record_key,label,value,version from weft.plugin_company_records where plugin=$1",
      [plugin],
    )
  ).rows;
  const ids = records.map((row) => row.id);
  const links = (
    await admin.query(
      `select kind,record_id,subject_id,origin,label,restricted from weft.record_subjects
       where record_id=any($1::uuid[])`,
      [ids],
    )
  ).rows;
  const rows = (
    await admin.query<{ id: string; value: unknown }>(
      "select id,value from weft.plugin_data where plugin=$1",
      [plugin],
    )
  ).rows;
  return async () => {
    await admin.query("delete from weft.purpose_erasures where plugin=$1", [plugin]);
    await admin.query("delete from weft.person_rights where company_id=$1 and ordinal>$2", [
      company,
      ordinal,
    ]);
    await admin.query(
      `delete from weft.purpose_declarations d where company_id=$1
       and not exists(select from weft.purpose_erasures e where e.declaration_id=d.id)`,
      [company],
    );
    await admin.query("delete from weft.consent_withdrawers where state_id=any($1::uuid[])", [ids]);
    await admin.query("delete from weft.record_subjects where record_id=any($1::uuid[])", [ids]);
    await admin.query("delete from weft.plugin_company_records where plugin=$1", [plugin]);
    for (const row of records)
      await admin.query(
        `insert into weft.plugin_company_records(company_id,id,plugin,resource,record_key,label,value,version)
         values ($1,$2,$3,$4,$5,$6,$7::jsonb,$8)`,
        [
          company,
          row.id,
          plugin,
          row.resource,
          row.record_key,
          row.label,
          JSON.stringify(row.value),
          row.version,
        ],
      );
    await admin.query("alter table weft.record_subjects disable trigger consent_state_one_subject");
    try {
      for (const row of links)
        await admin.query(
          `insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
           values ($1,$2,$3,$4,$5,$6,$7)`,
          [company, row.kind, row.record_id, row.subject_id, row.origin, row.label, row.restricted],
        );
    } finally {
      await admin.query(
        "alter table weft.record_subjects enable trigger consent_state_one_subject",
      );
    }
    for (const row of rows)
      await admin.query("update weft.plugin_data set value=$2::jsonb where id=$1", [
        row.id,
        JSON.stringify(row.value),
      ]);
  };
}

async function rightsReplica() {
  const migrator = db.pool(MIGRATOR_ROLE);
  type Copy = {
    entries: Parameters<RightsReplica["replicate"]>[1];
    head: number;
    declarations: readonly PurposeDeclaration[];
  };
  const copy: Copy = { entries: [], head: 0, declarations: [] };
  const replica: RightsReplica = {
    async replicate(_, entries, declarations) {
      copy.entries = entries;
      copy.head = entries.length;
      copy.declarations = declarations;
    },
    async verifiedSnapshot() {
      return copy;
    },
  };
  await replicateRights(migrator, company, replica);
  return () => replayRights(migrator, company, replica, coreStores, new Map());
}

const WEAKER = COMPLETE.map((record) =>
  record.resource === BODY
    ? { resource: BODY, purpose: "archive", erase: "none" as const }
    : record,
);

it("replays with the recorded declaration whatever changed between the copy and the restore", {
  timeout: 120000,
}, async () => {
  const update = (plugin: string) =>
    weaken(
      "update weft.plugins set manifest=jsonb_set(manifest,'{data,purposeErasure,records}',$2::jsonb) where id=$1",
      [plugin, JSON.stringify(WEAKER)],
    );
  // Withdrawal, erasure, rights copy, then an update, or an uninstall, that
  // erases less; the older copy opens after it.
  for (const change of ["update", "uninstall"] as const) {
    const { card, plugin } = await install(archiveCard(`com.example.order.${change}`));
    const subject = await person(`Order ${change}`);
    const body = await data(plugin, subject, "b1", { weight: 70, model: "R" });
    const proof = await evidence(card.id, subject);
    const restore = await oldCopy(plugin);
    await withdraw(proof);
    await drain();
    const recorded = (await erasure(subject, plugin))?.declaration_id;
    const replay = await rightsReplica();
    if (change === "update") await update(plugin);
    else
      expect(await changePlugin(business, company, owner, "uninstall", card.id)).toEqual({
        answer: "uninstalled",
      });
    await restore();
    expect(await value(body)).toEqual({ weight: 70, model: "R" });
    await replay();
    await drain();
    expect(await value(body)).toEqual({ model: "R" });
    expect(await erasure(subject, plugin)).toMatchObject({
      status: "done",
      declaration_id: recorded,
    });
  }
  // Withdrawal, rights copy while the erasure still waits, then an update:
  // the waiting erasure keeps the declaration of its withdrawal.
  {
    const { card, plugin } = await install(archiveCard("com.example.order.queued"));
    const subject = await person("Order queued");
    const body = await data(plugin, subject, "b1", { weight: 70, model: "R" });
    const proof = await evidence(card.id, subject);
    const restore = await oldCopy(plugin);
    await withdraw(proof);
    const recorded = (await erasure(subject, plugin))?.declaration_id;
    const replay = await rightsReplica();
    await update(plugin);
    await restore();
    await replay();
    await drain();
    expect(await value(body)).toEqual({ model: "R" });
    expect(await erasure(subject, plugin)).toMatchObject({
      status: "done",
      declaration_id: recorded,
    });
  }
  // A state bound to two people: the replay erases only the person whose
  // withdrawal the journal names.
  {
    const { card, plugin } = await install(archiveCard("com.example.order.named"));
    const first = await person("Order named");
    const second = await person("Order partner");
    const mine = await data(plugin, first, "b1", { weight: 70, model: "R" });
    const theirs = await data(plugin, second, "b1", { weight: 60, model: "R" });
    const proof = await evidence(card.id, first);
    const state = await legacyState(proof, [second]);
    const restore = await oldCopy(plugin);
    await withdraw(proof);
    await drain();
    const replay = await rightsReplica();
    await restore();
    expect(await value(mine)).toEqual({ weight: 70, model: "R" });
    await replay();
    await drain();
    expect(await value(mine)).toEqual({ model: "R" });
    expect(await value(theirs)).toEqual({ weight: 60, model: "R" });
    expect(await erasure(second, plugin)).toBeUndefined();
    expect(
      (
        await admin.query("select subject_id from weft.consent_withdrawers where state_id=$1", [
          state,
        ])
      ).rows,
    ).toEqual([{ subject_id: first }]);
  }
  // Without a named person the replay erases nobody: both wait for the owner.
  // The owner's erase names the person, and a later replay erases that
  // person again.
  {
    const { card, plugin } = await install(archiveCard("com.example.order.unnamed"));
    const first = await person("Order unnamed");
    const second = await person("Order unnamed partner");
    const mine = await data(plugin, first, "b1", { weight: 70, model: "R" });
    const theirs = await data(plugin, second, "b1", { weight: 60, model: "R" });
    const proof = await evidence(card.id, first);
    const state = await legacyState(proof, [second]);
    const restore = await oldCopy(plugin);
    await admin.query(
      `update weft.plugin_company_records set value=value||'{"withdrawn":true}'::jsonb,version=version+1
       where id=$1`,
      [state],
    );
    await drain();
    const replay = await rightsReplica();
    await restore();
    await replay();
    await drain();
    expect(await value(mine)).toEqual({ weight: 70, model: "R" });
    for (const subject of [first, second])
      expect(await erasure(subject, plugin)).toMatchObject({
        status: "review",
        reason: "withdrawer_unknown",
      });
    const decided = await oldCopy(plugin);
    expect(
      await decidePurposeErasure(
        business,
        company,
        owner,
        (await erasure(first, plugin))!.id,
        "erase",
        null,
      ),
    ).toBe(true);
    await drain();
    expect(await value(mine)).toEqual({ model: "R" });
    const again = await rightsReplica();
    await decided();
    await admin.query("update weft.plugin_data set value=$2::jsonb where id=$1", [
      mine,
      JSON.stringify({ weight: 70, model: "R" }),
    ]);
    await again();
    await drain();
    expect(await value(mine)).toEqual({ model: "R" });
    expect(await value(theirs)).toEqual({ weight: 60, model: "R" });
    expect(await erasure(first, plugin)).toMatchObject({ status: "done" });
  }
});

// Any write of the stored card, even straight in SQL, that erases less waits
// for the owner; one that erases more goes through.
it("refuses every change of the stored card that erases less without the owner", {
  timeout: 60000,
}, async () => {
  const { plugin } = await install(archiveCard("com.example.weaker"));
  const set = (records: unknown) =>
    admin.query(
      "update weft.plugins set manifest=jsonb_set(manifest,'{data,purposeErasure,records}',$2::jsonb) where id=$1",
      [plugin, JSON.stringify(records)],
    );
  const change = (
    resource: string,
    edit: (record: ErasureRecord) => Record<string, unknown>,
  ): Record<string, unknown>[] =>
    COMPLETE.map((record) => (record.resource === resource ? edit(record) : record));
  const body = COMPLETE.find((record) => record.resource === BODY)!;
  const weaker = {
    gone: COMPLETE.filter((record) => record.resource !== PROOF),
    recordToParts: change(PROOF, (record) => ({
      ...record,
      erase: "parts",
      parts: [{ path: "x" }],
    })),
    partsToNone: change(BODY, (record) => ({
      resource: record.resource,
      purpose: "archive",
      erase: "none",
    })),
    partGone: change(BODY, (record) => ({ ...record, parts: body.parts?.slice(1) })),
    partOwner: change(BODY, (record) => ({
      ...record,
      parts: body.parts?.map((part) =>
        part.path === "weight" ? { ...part, owner: "readings[].person" } : part,
      ),
    })),
    recordOwner: change(PROOF, (record) => ({ ...record, owner: "person" })),
    otherPurpose: change(PROOF, (record) => ({ ...record, purpose: "marketing" })),
  };
  for (const [name, records] of Object.entries(weaker))
    await expect(set(records), name).rejects.toThrow(/erasure_review/);
  await expect(
    admin.query(
      "update weft.plugins set manifest=manifest #- '{data,purposeErasure}' where id=$1",
      [plugin],
    ),
  ).rejects.toThrow(/erasure_review/);
  // Erasing more needs nobody.
  const notes = change(NOTES, (record) => ({ ...record, erase: "record" }));
  await set(notes);
  await set(
    notes.map((record) =>
      record.resource === BODY
        ? { ...record, parts: [...(body.parts ?? []), { path: "extra" }] }
        : record,
    ),
  );
});

// A record of nobody, with no contact and no subject, is found when its value
// names the person; only a part that the person's ID owns is erased.
it("finds a record of nobody that names the person and erases only the parts it owns", {
  timeout: 60000,
}, async () => {
  const { card, plugin } = await install(archiveCard("com.example.orphan"));
  const subject = await person("Orphan sample");
  const stranger = await person("Orphan stranger");
  const orphan = async (key: string, value: unknown) =>
    (
      await admin.query<{ id: string }>(
        `insert into weft.plugin_data(company_id,plugin,resource,record_key,label,value)
         values ($1,$2,$3,$4,'Sample',$5::jsonb) returning id`,
        [company, plugin, BODY, key, JSON.stringify(value)],
      )
    ).rows[0]!.id;
  const named = await orphan("named", {
    readings: [
      { person: subject, value: 1 },
      { person: stranger, value: 2 },
    ],
    weight: 5,
    model: "G",
  });
  const elsewhere = await orphan("elsewhere", {
    readings: [{ person: stranger, value: 3 }],
    weight: 6,
  });
  await withdraw(await evidence(card.id, subject));
  await drain();
  expect(await value(named)).toEqual({
    readings: [{ person: subject }, { person: stranger }],
    model: "G",
  });
  expect(
    (
      await admin.query("select value from weft.purpose_holds where record_id=$1 order by path", [
        named,
      ])
    ).rows.map((row) => row.value),
  ).toEqual([2, 5]);
  expect(await value(elsewhere)).toEqual({ readings: [{ person: stranger, value: 3 }], weight: 6 });
  expect(await items(subject, plugin)).toContainEqual(
    expect.objectContaining({ kind: "record", outcome: "review", reason: "shared" }),
  );
});

// Sheets of the flow structure: each protected value has an owner row with its
// person and purpose, also a value copied from an earlier sheet of another
// subject. The saved output may repeat any value.
it("erases only the person's values in a sheet of several people, in copied values and in the output", {
  timeout: 60000,
}, async () => {
  // The declaration names no owner: only the owner rows tell the people apart.
  const { card, plugin } = await install(
    archiveCard("com.example.owners", {
      records: COMPLETE.map((record) =>
        record.resource === SHEET
          ? { ...record, parts: [{ path: "leftWeight" }, { path: "rightWeight" }] }
          : record,
      ),
    }),
  );
  const first = await person("Owner left sample");
  const second = await person("Owner right sample");
  const structured = async (
    subject: string,
    values: Record<string, unknown>,
    owners: [string, string, string[]][],
    options: { subjects?: string[]; purpose?: string | null } = {},
  ) => {
    const id = await sheet(plugin, subject, values, {
      ...(options.purpose === null ? {} : { purpose: options.purpose ?? "archive" }),
      subjects: options.subjects ?? [],
    });
    const map = Object.fromEntries(
      owners.flatMap(([who, purpose, fields]) =>
        fields.map((field) => [field, { subject: who, purpose }]),
      ),
    );
    await admin.query(
      `update weft.plugin_sheets set payload=payload||jsonb_build_object('owners',$2::jsonb,
         'output',jsonb_build_object('summary',$3::jsonb,'rows','[]'::jsonb)) where id=$1`,
      [id, JSON.stringify(map), JSON.stringify(Object.values(values).map(String))],
    );
    for (const [who, purpose, fields] of owners)
      await admin.query(
        `insert into weft.plugin_sheet_owners(company_id,sheet,subject_id,purpose,fields)
         values ($1,$2,$3,$4,$5)`,
        [company, id, who, purpose, fields],
      );
    return id;
  };
  const payloadText = async (id: string) =>
    (
      await admin.query<{ text: string }>(
        "select payload::text as text from weft.plugin_sheets where id=$1",
        [id],
      )
    ).rows[0]!.text;
  const ownerRows = async (id: string) =>
    (
      await admin.query<{ subject_id: string; removed: boolean }>(
        `select subject_id, removed_at is not null as removed from weft.plugin_sheet_owners
         where sheet=$1 order by subject_id=$2 desc`,
        [id, first],
      )
    ).rows;
  // Both people on one sheet of the first person; no part names its owner, so
  // without the owner rows nothing could be told apart.
  const pair = await structured(
    first,
    { leftWeight: "left-marker-1", rightWeight: "right-marker-1", model: "Duo" },
    [
      [first, "archive", ["leftWeight"]],
      [second, "archive", ["rightWeight"]],
    ],
    { subjects: [second] },
  );
  // A later sheet of the second person with the first person's value copied
  // in, not linked to the first person.
  const copied = await structured(
    second,
    { leftWeight: "left-marker-2", rightWeight: "right-marker-2" },
    [
      [first, "archive", ["leftWeight"]],
      [second, "archive", ["rightWeight"]],
    ],
  );
  // The first person's values of another purpose stay, also in a sheet
  // without a purpose that the erasure reads.
  const marketing = await structured(
    first,
    { leftWeight: "left-marker-3" },
    [[first, "marketing", ["leftWeight"]]],
    { purpose: null },
  );
  // A value without an owner row, in a sheet that holds another person only
  // through that person's row, waits for the owner.
  const partial = await structured(
    first,
    { leftWeight: "left-marker-5", rightWeight: "right-marker-5" },
    [[second, "archive", ["rightWeight"]]],
  );
  // One value claimed by both people cannot be told apart.
  const claimed = await structured(
    first,
    { leftWeight: "left-marker-4", rightWeight: "right-marker-4" },
    [
      [first, "archive", ["leftWeight"]],
      [second, "archive", ["leftWeight", "rightWeight"]],
    ],
    { subjects: [second] },
  );
  await withdraw(await evidence(card.id, first, "owners-left"));
  await drain();
  expect(await sheetValues(pair)).toEqual({
    values: { rightWeight: "right-marker-1", model: "Duo" },
    removed: ["leftWeight"],
  });
  expect(await sheetValues(copied)).toEqual({
    values: { rightWeight: "right-marker-2" },
    removed: ["leftWeight"],
  });
  for (const id of [pair, copied]) {
    const text = await payloadText(id);
    expect(text).not.toContain("left-marker");
    expect(JSON.parse(text).output).toEqual({ summary: [], rows: [] });
  }
  expect(await ownerRows(pair)).toEqual([
    { subject_id: first, removed: true },
    { subject_id: second, removed: false },
  ]);
  expect((await sheetValues(marketing))?.values).toEqual({ leftWeight: "left-marker-3" });
  expect((await sheetValues(claimed))?.values).toEqual({ rightWeight: "right-marker-4" });
  expect((await sheetValues(partial))?.values).toEqual({ rightWeight: "right-marker-5" });
  expect(
    (
      await admin.query("select value from weft.purpose_holds where record_id=$1", [claimed])
    ).rows.map((row) => row.value.value),
  ).toEqual(["left-marker-4"]);
  expect(
    (
      await admin.query("select value from weft.purpose_holds where record_id=$1", [partial])
    ).rows.map((row) => row.value.value),
  ).toEqual(["left-marker-5"]);
  expect(
    (
      await admin.query(
        `select i.record_id, i.outcome, i.reason from weft.purpose_erasure_items i
         join weft.purpose_erasures e on e.id=i.erasure_id
         where e.subject_id=$1 and i.kind='sheet' order by i.outcome`,
        [first],
      )
    ).rows,
  ).toEqual(
    expect.arrayContaining([
      { record_id: pair, outcome: "erased", reason: null },
      { record_id: copied, outcome: "erased", reason: null },
      { record_id: claimed, outcome: "review", reason: "shared" },
      { record_id: partial, outcome: "review", reason: "shared" },
    ]),
  );
  // The second person's own erasure takes only the second person's values.
  await withdraw(await evidence(card.id, second, "owners-right"));
  await drain();
  expect((await sheetValues(pair))?.values).toEqual({ model: "Duo" });
  expect((await sheetValues(copied))?.values).toEqual({});
  expect((await sheetValues(marketing))?.values).toEqual({ leftWeight: "left-marker-3" });
});
