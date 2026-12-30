// SPDX-License-Identifier: AGPL-3.0-only
// Erasure of one purpose: each stored item of one person ends erased, kept
// with the owner's written reason, or in review. Synthetic data only.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { consentOptions } from "../../src/consent.ts";
import { asViewer } from "../../src/contacts.ts";
import { hashImportToken } from "../../src/import/session.ts";
import type { OpenedImportSession, PluginContextTarget } from "../../src/index.ts";
import {
  answerConsent,
  BUSINESS_ROLE,
  changePlugin,
  closeImportSession,
  createContact,
  createOwner,
  createPerson,
  createSite,
  decidePurposeErasure,
  decidePurposeItem,
  declareHistoricalConsent,
  importAsset,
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
  openRights,
  personRights,
  RUNTIME_ROLE,
  readContactTake,
  readPluginRecord,
  readRoles,
  runOnce,
  setPersonRoles,
  setPersonSites,
  sweepPlugins,
  sweepPurposeErasures,
  takeContact,
  takeMarks,
  undoPluginRecord,
  unmergeContacts,
  withCompany,
  writePluginRecord,
} from "../../src/index.ts";
import { openReviews } from "../../src/recovery-state.ts";
import {
  type PurposeDeclaration,
  PurposeRestoreClosed,
  type RightsReplica,
  replayRights,
  replicateRights,
} from "../../src/restore.ts";
import { coreStores, purposeErasureReasons, purposeItemReasons } from "../../src/rights.ts";
import type { WebActor } from "../../src/testing.ts";
import {
  createTestDatabase,
  openFullSession,
  sampleConsentCard,
  type TestDatabase,
} from "../../src/testing.ts";
import { archive } from "./archive.ts";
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
async function evidence(
  pluginId: string,
  subject: string,
  key = "one",
  subjects = [subject],
  label = "Signed by a sample signer",
) {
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
        fields: { label, value },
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
  options: { purpose?: string; subjects?: string[]; target?: Record<string, unknown> } = {},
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
          ...options.target,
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
      sourceKey: `history-${historical.size + 1}`,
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
  const untouched = await data(plugin, second, "untouched", { weight: 60 });
  // The receipts of three imported records: a withdrawal clears the digest of what it cuts.
  await admin.query(
    `insert into weft.import_records(company_id,session_id,source,source_table,source_key,transform_version,
        fingerprint,target_kind,target_id,outcome)
       select r.company_id,r.session_id,r.source,'body',t.id::text,1,sha256('row'),'plugin',t.id,'applied'
         from unnest($2::uuid[]) as t(id) cross join (select * from weft.import_records where company_id=$1 limit 1) r`,
    [company, [shared, own, untouched]],
  );
  await withdraw(await evidence(card.id, first));
  await drain();
  expect(
    (
      await admin.query(
        `select target_id from weft.import_records where target_id=any($1)
          and fingerprint<>decode(repeat('00',32),'hex')`,
        [[shared, own, untouched]],
      )
    ).rows,
  ).toEqual([{ target_id: untouched }]);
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
  expect(JSON.stringify(outcome)).not.toMatch(/\b140\b|Duo|signed sheet/);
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
  // The reason says who wrote it and when. A decision of an older release has no time.
  const decided = async () =>
    (await openPurposeErasures(business, company, owner)).find((row) => row.id === outcome.id)
      ?.decided;
  expect(outcome.decided).toBeNull();
  const written = await decided();
  expect(written?.by).toBe("Marco");
  expect(Math.abs(Date.now() - Date.parse(written?.at ?? ""))).toBeLessThan(60_000);
  await admin.query("update weft.purpose_erasures set decided_at=null where id=$1", [outcome.id]);
  expect(await decided()).toEqual({ by: "Marco", at: null });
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

it("holds host proofs collected through a second purpose's state", async () => {
  const card = archiveCard("com.example.twopurposes", {
    records: COMPLETE.map((r) => (r.resource === PROOF ? { ...r, owner: "person" } : r)),
  });
  card.data.consentEvidence.purposes.push("marketing");
  Object.assign(card.data, { consentRequests: { marketing: card.data.consentRequests.archive } });
  const { plugin } = await install(card);
  const subject = await person("Two purposes");
  const ticket = await issueConsent(business, company, owner, {
    plugin,
    subject,
    purpose: "marketing",
    channel: "link",
    role: "self",
    review: false,
  });
  if (!ticket?.token) throw Error("missing marketing ticket");
  expect(await answerConsent(business, company, ticket.token, { choice: "yes" })).toBeTruthy();
  const { proof } = (
    await admin.query("select proof from weft.consent_receipts where subject=$1", [subject])
  ).rows[0];
  const state = randomUUID();
  await admin.query(
    `insert into weft.plugin_company_records(company_id,id,plugin,resource,record_key,label,value)
 values($1,$2,$3,$4,'archive-state','Archive',$5)`,
    [company, state, plugin, STATE, { use: "archive", ref: proof, withdrawn: false, when: null }],
  );
  await link(state, [subject]);
  await queue(subject, plugin);
  await drain();
  expect(
    (
      await admin.query(
        "select outcome,reason from weft.purpose_erasure_items where record_id=$1",
        [proof],
      )
    ).rows,
  ).toEqual([{ outcome: "review", reason: "shared" }]);
  expect(
    (await admin.query("select from weft.consent_receipts where proof=$1", [proof])).rowCount,
  ).toBe(1);
});

it("checks each receipt owner against the proof, installation, digest and declared person", async () => {
  const { card, plugin } = await install(
    archiveCard("com.example.forged", {
      records: COMPLETE.map((r) => (r.resource === PROOF ? { ...r, owner: "person" } : r)),
    }),
  );
  const first = await person("First proof");
  const second = await person("Second proof");
  for (const subject of [first, second]) expect(await ask(plugin, subject, "yes")).toBeTruthy();
  const { proof, value } = (
    await admin.query(
      "select proof,value from weft.consent_receipts r join weft.plugin_company_records p on p.id=r.proof where subject=$1",
      [first],
    )
  ).rows[0];
  const spec = card.data.consentEvidence;
  const cut = async (
    change: Record<string, unknown>,
    tree = first,
    entry: object = { erase: "record", owner: "person" },
    evidence: object = spec,
  ) =>
    (
      await admin.query(
        `select weft.receipt_cut(jsonb_populate_record(p,$2::jsonb),$4,array[$3::uuid],$5,'archive')->>'whole' result
       from weft.plugin_company_records p where id=$1`,
        [proof, JSON.stringify(change), tree, entry, evidence],
      )
    ).rows[0].result;
  expect(await cut({})).toBe("erase");
  expect(await cut({}, second)).toBe("hold");
  expect(await cut({}, first, { erase: "parts", parts: [{ path: "sha256" }] })).toBeNull();
  expect(await cut({}, first, undefined, { ...spec, state: "other.state" })).toBe("hold");
  expect(await cut({ record_key: randomUUID() })).toBe("hold");
  const state = (
    await admin.query("select state from weft.consent_receipts where proof=$1", [proof])
  ).rows[0].state;
  // Vary one field at a time, keeping both digests consistent.
  for (const field of ["purpose", "session", "subject", "responder"]) {
    await admin.query("begin");
    try {
      const digest = (
        await admin.query(
          `with changed as (select id,convert_to(jsonb_set(convert_from(body,'UTF8')::jsonb,array[$2::text],to_jsonb($3::text))::text,'UTF8') bytes from weft.consent_receipts where proof=$1)
      update weft.consent_receipts r set body=bytes,digest=sha256(bytes) from changed where r.id=changed.id returning encode(digest,'hex') hash`,
          [proof, field, field === "purpose" ? "marketing" : second],
        )
      ).rows[0].hash;
      expect(await cut({ value: { ...value, sha256: digest } }), field).toBe("hold");
    } finally {
      await admin.query("rollback");
    }
  }
  for (const id of [proof, state]) {
    await admin.query("begin");
    try {
      await admin.query("delete from weft.record_subjects where record_id=$1", [id]);
      expect(await cut({})).toBe("hold");
    } finally {
      await admin.query("rollback");
    }
  }
  await admin.query("begin");
  try {
    // A compatible sibling state must never stand in for the receipt's own state.
    const sibling = randomUUID();
    await admin.query(
      `insert into weft.plugin_company_records(company_id,id,plugin,resource,record_key,label,value)
       select company_id,$2::uuid,plugin,resource,($2::uuid)::text,label,value
       from weft.plugin_company_records where id=$1`,
      [state, sibling],
    );
    await link(sibling, [first]);
    await admin.query(
      `update weft.plugin_company_records set value=jsonb_set(value,'{use}','"marketing"') where id=$1`,
      [state],
    );
    expect(await cut({})).toBe("hold");
  } finally {
    await admin.query("rollback");
  }
  expect(await cut({ value: { ...value, person: first } })).toBe("erase");
  for (const change of [
    { company_id: other },
    { plugin: randomUUID() },
    // This ID also links to the subject. Only the receipt’s proof ID rules it out.
    { id: state },
    { value: { ...value, receipt: randomUUID() } },
    { value: { ...value, sha256: "0".repeat(64) } },
    { value: { ...value, format: "text/plain" } },
    { value: { ...value, person: second } },
  ])
    expect(await cut(change)).toBe("hold");
  // A copied receipt cannot authenticate a plugin proof, even with an explicit owner.
  await evidence(card.id, first, "copy");
  await evidence(card.id, first, "unknown");
  await admin.query(
    "update weft.plugin_company_records set value=$2 where plugin=$1 and record_key='document-copy'",
    [plugin, { ...value, person: first }],
  );
  await queue(first, plugin);
  await drain();
  expect(
    (
      await admin.query(
        "select record_key from weft.purpose_erasure_items where resource=$1 and outcome='review' and erasure_id=$2 order by record_key",
        [PROOF, (await erasure(first, plugin))?.id],
      )
    ).rows,
  ).toEqual([{ record_key: "document-copy" }, { record_key: "document-unknown" }]);
  expect(
    (await admin.query("select subject from weft.consent_receipts where subject=$1", [second]))
      .rowCount,
  ).toBe(1);
});

it("closes a merged family's supplier link, preview and uncertain original together", async () => {
  const { card, plugin } = await install(archiveCard("com.example.familydocs"));
  const survivor = await person("Buyer");
  const child = await person("Absorbed");
  await mergeContacts(business, company, owner, survivor, child);
  const proof = await evidence(card.id, survivor);
  const id = randomUUID();
  const quote = randomUUID();
  const asset = randomUUID();
  // Model pre-upgrade supplier copies naming only the absorbed contact.
  await admin.query("set session_replication_role = replica");
  try {
    await admin.query(
      `insert into weft.quotes(company_id,id,contact_id,title,number,number_year,number_seq,revision,lineage)
       values ($1,$2,$3,'Order','Q-201',2026,201,1,$2)`,
      [company, quote, survivor],
    );
  } finally {
    await admin.query("set session_replication_role = origin");
  }
  await admin.query(
    `insert into weft.private_assets(company_id,id,purpose,media_type,display_name,original,fingerprint,consent_purpose,history_plugin,owner_uncertain,link_hash,expires_at)
     values ($1,$2,'consent','application/pdf','original.pdf','scan',sha256('scan'),'archive',$3,true,sha256('link'),now()+interval '1 hour'),
            ($1,$4,'operational','application/pdf','supplier.pdf','copy',sha256('copy'),null,null,false,sha256('supplier'),now()+interval '1 hour')`,
    [company, id, plugin, asset],
  );
  await link(id, [survivor], "asset");
  await admin.query(
    `insert into weft.plugin_documents(company_id,quote_id,actor,participants,owner_only,options,evidence,context_hash,original)
     values($1,$2,$3,array[$4::uuid],true,'{}','{}',sha256('preview'),'preview')`,
    [company, quote, owner.id, child],
  );
  await admin.query(
    `insert into weft.quote_shares(company_id,quote_id,asset_id,issuer,revision,seconds,max_opens,fields,source_hash,line_id,participants,expires_at)
     values($1,$2,$3,$4,1,600,1,'{}',sha256('copy'),gen_random_uuid(),array[$5::uuid],now()+interval '10 minutes')`,
    [company, quote, asset, owner.id, child],
  );
  const access = async () =>
    (
      await admin.query(
        `select link_hash is not null linked,exists(select from weft.plugin_documents where quote_id=$2) preview,
       exists(select from weft.quote_shares where asset_id=$3) shared,
       exists(select from weft.private_assets where id=$3) copied
     from weft.private_assets where id=$1`,
        [id, quote, asset],
      )
    ).rows[0];
  const visible = () =>
    asViewer(
      business,
      company,
      owner,
      async (c) =>
        (await c.query("select from weft.contact_private_assets($1) where id=$2", [survivor, id]))
          .rowCount,
    );
  expect(await visible()).toBe(1);
  expect(await access()).toEqual({ linked: true, preview: true, shared: true, copied: true });
  await withdraw(proof);
  const closed = { linked: false, preview: false, shared: false, copied: false };
  expect(await access()).toEqual(closed);
  expect(await visible()).toBe(0);
  await drain();
  expect(await visible()).toBe(0);
  const item = (await items(survivor, plugin)).find((i) => i.kind === "original");
  if (!item) throw Error("missing original review");
  expect(
    await decidePurposeItem(business, company, owner, item.id, "keep", "Checked manually"),
  ).toBe(true);
  expect(await visible()).toBe(1);
  expect(await access()).toEqual(closed);
});

it("respects merge, objection, hold and whole-person erasure for an uncertain owner", async () => {
  const { plugin } = await install(archiveCard("com.example.ownerrights"));
  const subject = await person("Subject with original");
  const survivor = await person("Other contact");
  expect(await ask(plugin, subject, "yes")).toBeTruthy();
  const id = randomUUID();
  await admin.query(
    `insert into weft.private_assets(company_id,id,purpose,media_type,display_name,original,fingerprint,consent_purpose,history_plugin,owner_uncertain)
 values($1,$2,'consent','application/pdf','original.pdf',$3,sha256($3),'archive',$4,true)`,
    [company, id, Buffer.from(id), plugin],
  );
  await link(id, [subject], "asset");
  const visible = () =>
    asViewer(
      business,
      company,
      owner,
      async (c) =>
        (await c.query("select from weft.contact_private_assets($1) where id=$2", [subject, id]))
          .rowCount,
    );
  // An unrelated erasure cannot block a live original.
  const { plugin: otherPlugin } = await install(archiveCard("com.example.separate"));
  await admin.query("begin");
  try {
    await queue(subject, otherPlugin);
    await admin.query(
      "select weft.enqueue_purpose_erasure($1,$2,'marketing','owner',null,weft.purpose_snapshot($2,'marketing'))",
      [subject, plugin],
    );
    expect(
      (await admin.query("select weft.original_waits($1) waiting", [id])).rows[0].waiting,
    ).toBe(false);
  } finally {
    await admin.query("rollback");
  }
  await queue(survivor, plugin);
  await drain();
  expect(await visible()).toBe(1);
  const address = randomUUID() + "@example.test";
  await admin.query(
    "insert into weft.contact_channels(company_id,contact_id,kind,value) values($1,$2,'email',$3)",
    [company, subject, address],
  );
  await admin.query(
    "insert into weft.mail_oppositions(company_id,address) values($1,weft.mail_suppression_key($1,$2))",
    [company, address],
  );
  expect(await visible()).toBe(1);
  await mergeContacts(business, company, owner, survivor, subject);
  expect(await visible()).toBe(0);
  await queue(survivor, plugin);
  await drain();
  expect(await items(survivor, plugin)).toContainEqual(
    expect.objectContaining({ kind: "original", reason: "owner_unknown" }),
  );
  await unmergeContacts(business, company, owner, survivor, subject);
  await admin.query("select weft.hold_subject($1)", [subject]);
  const item = (await items(survivor, plugin)).find((i) => i.kind === "original")!;
  expect(await decidePurposeItem(business, company, owner, item.id, "keep", "Checked")).toBe(true);
  expect(await visible()).toBe(0);
  await queue(subject, plugin);
  await drain();
  expect(await personRights(business, company, owner, subject, "erase")).toMatchObject({
    review: false,
  });
  expect((await admin.query("select from weft.private_assets where id=$1", [id])).rowCount).toBe(0);
  expect(
    (await admin.query("select from weft.record_subjects where record_id=$1", [id])).rowCount,
  ).toBe(0);
});

it("uses the receipt subject for host proofs with a declared owner", {
  timeout: 90000,
}, async () => {
  const records = COMPLETE.map((r) =>
    r.resource === PROOF || r.resource === STATE ? { ...r, owner: "person" } : r,
  );
  const { plugin } = await install(archiveCard("com.example.receiptowner", { records }));
  const responder = await person("Representative");
  for (const role of ["self", "parent", "guardian"] as const) {
    const subject = await person("Proof " + role);
    if (role === "self") expect(await ask(plugin, subject, "yes")).toBeTruthy();
    else {
      await relate(subject, responder);
      const ticket = await issueConsent(business, company, owner, {
        plugin,
        subject,
        purpose: "archive",
        role,
        birth: new Date().getFullYear() - 10 + "-02-01",
        channel: "link",
        responder,
        review: false,
      });
      if (!ticket?.token) throw Error("missing family ticket");
      expect(await answerConsent(business, company, ticket.token, { choice: "yes" })).toBeTruthy();
    }
    const { proof, state } = (
      await admin.query("select proof,state from weft.consent_receipts where subject=$1", [subject])
    ).rows[0];
    await queue(subject, plugin);
    await drain();
    expect(
      (await admin.query("select from weft.plugin_company_records where id=$1", [proof])).rowCount,
    ).toBe(0);
    expect(
      (
        await admin.query("select reason from weft.purpose_erasure_items where record_id=$1", [
          state,
        ])
      ).rows,
    ).toEqual([{ reason: "withdrawal" }]);
    expect(await personRights(business, company, owner, subject, "erase")).toMatchObject({
      review: false,
    });
  }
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
  // A review stops nothing outside its items: the person can be merged and
  // separated again.
  const extra = await person("Closed merge partner");
  await mergeContacts(business, company, owner, subject, extra);
  await unmergeContacts(business, company, owner, subject, extra);
  if (!review) throw Error("missing review");
  expect(await decidePurposeErasure(business, other, otherOwner, review.id, "erase", null)).toBe(
    false,
  );
  expect(await decidePurposeErasure(business, company, owner, review.id, "erase", null)).toBe(true);
  // Journalled like a declared No, with the declaration it erases by. The names of the contacts
  // follow at once, for the erasure and for the shared documents, and the end adds nothing.
  const last = async (entries: number) =>
    (
      await admin.query(
        "select operation from weft.person_rights where company_id=$1 order by ordinal desc limit $2",
        [company, entries],
      )
    ).rows.map((row) => row.operation);
  expect(await last(6)).toEqual([11, 10, 11, 10, 7, 6]);
  await drain();
  expect(await last(6)).toEqual([11, 10, 11, 10, 7, 6]);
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
  // A whole-machine recovery keeps it held for the owner, as a live
  // installation does. The value stays out of the record until a decision.
  await replayRights(migrator, company, replica, coreStores, new Map(), { keepReviews: true });
  expect(await value(body)).not.toMatchObject({ weight: 70 });
  expect(await erasure(subject, plugin)).toMatchObject({ status: "review" });
  expect(await withCompany(migrator, company, openReviews)).toBeGreaterThan(0);
  // A declaration that is missing still closes it.
  await restore({ weight: 70, model: "R" });
  copy.declarations = [];
  await expect(
    replayRights(migrator, company, replica, coreStores, new Map(), { keepReviews: true }),
  ).rejects.toBeInstanceOf(PurposeRestoreClosed);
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
       values ($1,gen_random_uuid(),$2,'receipt',$3,$3,100,'{"means":"cash","paidOn":"2026-01-05"}')`,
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

it("clears the receipt also when the card erases only parts of the proof", {
  timeout: 60000,
}, async () => {
  const { plugin } = await install(
    archiveCard("com.example.partproof", {
      records: COMPLETE.map((record) =>
        record.resource === PROOF
          ? { ...record, erase: "parts", parts: [{ path: "subject" }, { path: "sha256" }] }
          : record,
      ),
    }),
  );
  const subject = await person("Part proof sample");
  expect(await ask(plugin, subject, "yes")).toBeTruthy();
  const receipts = async () =>
    (await admin.query("select proof,state from weft.consent_receipts where subject=$1", [subject]))
      .rows;
  const [receipt] = await receipts();
  expect(receipt).toBeDefined();
  await queue(subject, plugin);
  await drain();
  // The proof and the state are still there, so no cascade takes the receipt with them.
  expect(
    (
      await admin.query("select from weft.plugin_company_records where id=any($1)", [
        [receipt.proof, receipt.state],
      ])
    ).rowCount,
  ).toBe(2);
  expect(await receipts()).toEqual([]);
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
  expect(JSON.stringify(read)).not.toMatch(/\b140\b|"value": ?80\b/);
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

// The same declaration with sheet parts that name no owner: only the owner
// rows of a sheet can tell its people apart.
const OWNERLESS: ErasureRecord[] = COMPLETE.map((record) =>
  record.resource === SHEET
    ? { ...record, parts: [{ path: "leftWeight" }, { path: "rightWeight" }] }
    : record,
);

type OwnerRow = {
  who: string;
  purpose: string;
  fields: string[];
  evidence?: string | null;
  removed?: boolean;
};

// A sheet as the flows of 0121 store it: owners in its payload and one owner
// row for each person and purpose. With `owners: false`, a sheet saved before.
async function ownedSheet(
  plugin: string,
  subject: string,
  values: Record<string, unknown>,
  rows: OwnerRow[],
  options: {
    subjects?: string[];
    purpose?: string | null;
    target?: Record<string, unknown>;
    owners?: boolean;
  } = {},
) {
  const id = await sheet(plugin, subject, values, {
    ...(options.purpose === null ? {} : { purpose: options.purpose ?? "archive" }),
    subjects: options.subjects ?? [],
    ...(options.target ? { target: options.target } : {}),
  });
  if (options.owners !== false)
    await admin.query(
      "update weft.plugin_sheets set payload=payload||jsonb_build_object('owners',$2::jsonb) where id=$1",
      [
        id,
        JSON.stringify(
          Object.fromEntries(
            rows.flatMap((row) =>
              row.fields.map((field) => [field, { subject: row.who, purpose: row.purpose }]),
            ),
          ),
        ),
      ],
    );
  for (const row of rows)
    await admin.query(
      `insert into weft.plugin_sheet_owners(company_id,sheet,subject_id,purpose,fields,evidence_id,removed_at)
       values ($1,$2,$3,$4,$5,$6,case when $7 then clock_timestamp() end)`,
      [company, id, row.who, row.purpose, row.fields, row.evidence ?? null, row.removed ?? false],
    );
  return id;
}

async function stateOf(proof: Awaited<ReturnType<typeof evidence>>) {
  return (
    await admin.query<{ id: string }>(
      `select r.id from weft.plugin_company_records r join weft.plugins p on p.id=r.plugin
       where p.plugin_id=$1 and r.resource=$2 and r.record_key=$3`,
      [proof.context.pluginId, STATE, `decision-${proof.key}`],
    )
  ).rows[0]!.id;
}

async function ownerRows(sheetId: string) {
  return (
    await admin.query<{
      subject_id: string;
      purpose: string;
      removed: boolean;
      evidence_id: string | null;
    }>(
      `select subject_id, purpose, removed_at is not null as removed, evidence_id
       from weft.plugin_sheet_owners where sheet=$1 order by subject_id, purpose`,
      [sheetId],
    )
  ).rows;
}

async function heldValues(record: string) {
  return (
    await admin.query<{ value: { value: unknown } }>(
      "select value from weft.purpose_holds where record_id=$1 order by position",
      [record],
    )
  ).rows.map((row) => row.value.value);
}

async function payloadOwners(sheetId: string) {
  return (
    await admin.query<{ owners: Record<string, unknown> | null }>(
      "select payload->'owners' as owners from weft.plugin_sheets where id=$1",
      [sheetId],
    )
  ).rows[0]?.owners;
}

async function sheetItems(subject: string) {
  return (
    await admin.query<{ record_id: string; outcome: string; reason: string | null }>(
      `select i.record_id, i.outcome, i.reason from weft.purpose_erasure_items i
       join weft.purpose_erasures e on e.id=i.erasure_id
       where e.subject_id=$1 and i.kind='sheet' order by i.record_id`,
      [subject],
    )
  ).rows;
}

async function withdrawUnnamed(state: string) {
  await admin.query(
    `update weft.plugin_company_records set value=value||'{"withdrawn":true}'::jsonb,version=version+1
     where id=$1`,
    [state],
  );
}

it("erases at once only the withdrawer's sheet values bound to the proof, and nothing when nobody knows who withdrew", {
  timeout: 120000,
}, async () => {
  const { card, plugin } = await install(archiveCard("com.example.atonce", { records: OWNERLESS }));
  const first = await person("At once sample");
  const second = await person("At once partner");
  const proof = await evidence(card.id, first, "atonce");
  const state = await legacyState(proof, [second]);
  const own = await ownedSheet(
    plugin,
    first,
    { leftWeight: "first-1", rightWeight: "second-1" },
    [
      { who: first, purpose: "archive", fields: ["leftWeight"], evidence: state },
      { who: second, purpose: "archive", fields: ["rightWeight"], evidence: state },
    ],
    { subjects: [second] },
  );
  // The sheet's own proof is the withdrawer's.
  await admin.query("update weft.plugin_sheets set evidence_id=$2 where id=$1", [own, state]);
  // Files bound to the proof: the withdrawer's goes, the partner's keeps its
  // link and bytes, a file of both loses its link.
  const asset = async (people: string[]) => {
    const id = randomUUID();
    await admin.query(
      `insert into weft.private_assets(company_id,id,purpose,media_type,display_name,original,
         fingerprint,link_hash,expires_at,bindings)
       values ($1,$2,'operational','application/pdf','proof.pdf',$3,sha256($3),sha256($3),
         clock_timestamp()+interval '1 day',jsonb_build_object('proof',jsonb_build_object('state',$4::text)))`,
      [company, id, Buffer.from(id), state],
    );
    await link(id, people, "asset");
    return id;
  };
  const mineFile = await asset([first]);
  const theirsFile = await asset([second]);
  const bothFile = await asset([first, second]);
  // One value claimed by both people, both bound to the same proof.
  const both = await ownedSheet(
    plugin,
    first,
    { leftWeight: "both-2", rightWeight: "second-2" },
    [
      { who: first, purpose: "archive", fields: ["leftWeight"], evidence: state },
      { who: second, purpose: "archive", fields: ["leftWeight", "rightWeight"], evidence: state },
    ],
    { subjects: [second] },
  );
  await withdraw(proof);
  // The plugin context names the withdrawer for this write only.
  expect((await admin.query("select from weft.purpose_writers")).rowCount).toBe(0);
  const files = (
    await admin.query<{ id: string; linked: boolean }>(
      "select id, link_hash is not null linked from weft.private_assets where id=any($1::uuid[]) order by id",
      [[mineFile, theirsFile, bothFile]],
    )
  ).rows;
  expect(files).toEqual(
    [
      { id: theirsFile, linked: true },
      { id: bothFile, linked: false },
    ].sort((a, b) => a.id.localeCompare(b.id)),
  );
  expect(
    (await admin.query("select evidence_id from weft.plugin_sheets where id=$1", [own])).rows,
  ).toEqual([{ evidence_id: null }]);
  // Before the worker runs: only the first person's own value is gone.
  expect(await sheetValues(own)).toEqual({
    values: { rightWeight: "second-1" },
    removed: ["leftWeight"],
  });
  expect(await payloadOwners(own)).toEqual({
    rightWeight: { subject: second, purpose: "archive" },
  });
  expect((await sheetValues(both))?.values).toEqual({
    leftWeight: "both-2",
    rightWeight: "second-2",
  });
  expect(await ownerRows(own)).toEqual(
    expect.arrayContaining([
      { subject_id: first, purpose: "archive", removed: true, evidence_id: null },
      { subject_id: second, purpose: "archive", removed: false, evidence_id: state },
    ]),
  );
  await drain();
  // The value of both waits for the owner; the second person's stay.
  expect((await sheetValues(both))?.values).toEqual({ rightWeight: "second-2" });
  expect(await heldValues(both)).toEqual(["both-2"]);
  expect((await sheetValues(own))?.values).toEqual({ rightWeight: "second-1" });
  expect(await erasure(first, plugin)).toMatchObject({ status: "review" });
  expect(await sheetItems(first)).toEqual(
    expect.arrayContaining([{ record_id: both, outcome: "review", reason: "shared" }]),
  );
  expect(await erasure(second, plugin)).toBeUndefined();

  // Nobody named: nothing is erased, at once or later, until the owner decides.
  const third = await person("At once unnamed");
  const fourth = await person("At once unnamed partner");
  const unnamed = await evidence(card.id, third, "atonce-unnamed");
  const shared = await legacyState(unnamed, [fourth]);
  const before = await status(fourth, plugin);
  const pair = await ownedSheet(
    plugin,
    third,
    { leftWeight: "third-3", rightWeight: "fourth-3" },
    [
      { who: third, purpose: "archive", fields: ["leftWeight"], evidence: shared },
      { who: fourth, purpose: "archive", fields: ["rightWeight"], evidence: shared },
    ],
    { subjects: [fourth] },
  );
  await withdrawUnnamed(shared);
  expect((await sheetValues(pair))?.values).toEqual({
    leftWeight: "third-3",
    rightWeight: "fourth-3",
  });
  await drain();
  expect((await sheetValues(pair))?.values).toEqual({
    leftWeight: "third-3",
    rightWeight: "fourth-3",
  });
  for (const subject of [third, fourth])
    expect(await erasure(subject, plugin)).toMatchObject({
      status: "review",
      reason: "withdrawer_unknown",
    });
  const ask = (subject: string) =>
    issueConsent(business, company, owner, {
      plugin,
      subject,
      purpose: "archive",
      channel: "link",
      role: "self",
      review: true,
    });
  // While nobody knows who withdrew, a new question for that purpose waits.
  expect(await ask(third)).toBeNull();
  expect(
    await decidePurposeErasure(
      business,
      company,
      owner,
      (await erasure(third, plugin))!.id,
      "erase",
      null,
    ),
  ).toBe(true);
  // The partner's consent is the partner's again as soon as the owner names who withdrew.
  expect(await status(fourth, plugin)).toBe(before);
  await drain();
  expect((await sheetValues(pair))?.values).toEqual({ rightWeight: "fourth-3" });
  // The person erased may be asked again; the partner still waits for the owner.
  expect(await ask(third)).toHaveProperty("token");
  expect(await ask(fourth)).toBeNull();
  expect(await ownerRows(pair)).toEqual(
    expect.arrayContaining([
      { subject_id: third, purpose: "archive", removed: true, evidence_id: null },
      { subject_id: fourth, purpose: "archive", removed: false, evidence_id: shared },
    ]),
  );
});

it("holds the sheet values its owner rows cannot tell apart, whatever the declaration's owner says", {
  timeout: 120000,
}, async () => {
  // The declaration names an owner field for each sheet part.
  const { card, plugin } = await install(archiveCard("com.example.rowsdecide"));
  const first = await person("Rows decide sample");
  const second = await person("Rows decide partner");
  // Claimed by both people, while the owner field names the first; the
  // first person's other value goes.
  const twice = await ownedSheet(
    plugin,
    first,
    { leftWeight: "twice-1", rightWeight: "own-1", leftPerson: first, model: "X" },
    [
      { who: first, purpose: "archive", fields: ["leftWeight", "rightWeight"] },
      { who: second, purpose: "archive", fields: ["leftWeight"] },
    ],
  );
  // The second person left this value: only the open row counts.
  const taken = await ownedSheet(plugin, first, { leftWeight: "taken-5" }, [
    { who: second, purpose: "archive", fields: ["leftWeight"], removed: true },
    { who: first, purpose: "archive", fields: ["leftWeight"] },
  ]);
  // No row for one value, while the owner field names the first.
  const missing = await ownedSheet(
    plugin,
    first,
    { leftWeight: "own-2", rightWeight: "missing-2", rightPerson: first },
    [{ who: first, purpose: "archive", fields: ["leftWeight"] }],
  );
  // A value copied into another person's sheet without its owner field: the
  // row alone says whose it is.
  const copied = await ownedSheet(plugin, second, { leftWeight: "copied-3" }, [
    { who: first, purpose: "archive", fields: ["leftWeight"], evidence: randomUUID() },
  ]);
  // A sheet of another purpose that the erasure does not read: a value without
  // a row there still cannot be read.
  const elsewhere = await ownedSheet(
    plugin,
    first,
    { leftWeight: "marketing-4", rightWeight: "unowned-4" },
    [{ who: first, purpose: "marketing", fields: ["leftWeight"] }],
    { purpose: "marketing", target: { slot: "contact.detail.tab" } },
  );
  await withdraw(await evidence(card.id, first, "rowsdecide"));
  await drain();
  expect((await sheetValues(twice))?.values).toEqual({ leftPerson: first, model: "X" });
  expect(await heldValues(twice)).toEqual(["twice-1"]);
  expect((await sheetValues(missing))?.values).toEqual({ rightPerson: first });
  expect(await heldValues(missing)).toEqual(["missing-2"]);
  expect(await sheetValues(copied)).toEqual({ values: {}, removed: ["leftWeight"] });
  expect((await sheetValues(taken))?.values).toEqual({});
  expect(await ownerRows(copied)).toEqual([
    { subject_id: first, purpose: "archive", removed: true, evidence_id: null },
  ]);
  // Keys of erased values leave the payload; a held value keeps its key.
  expect(await payloadOwners(copied)).toEqual({});
  expect(await payloadOwners(missing)).toEqual({});
  expect(await payloadOwners(twice)).toEqual({
    leftWeight: { subject: second, purpose: "archive" },
  });
  expect(await sheetItems(first)).toEqual(
    expect.arrayContaining([
      { record_id: twice, outcome: "review", reason: "shared" },
      { record_id: missing, outcome: "review", reason: "shared" },
      { record_id: copied, outcome: "erased", reason: null },
      { record_id: taken, outcome: "erased", reason: null },
    ]),
  );
  // Never done while a value waits.
  expect(await erasure(first, plugin)).toMatchObject({ status: "review" });
  expect((await sheetValues(elsewhere))?.values).toEqual({
    leftWeight: "marketing-4",
    rightWeight: "unowned-4",
  });
  const archived = await asViewer(
    business,
    company,
    owner,
    async (client) =>
      (await client.query("select weft.sheet_archive($1,$2) sheet", [first, elsewhere])).rows[0]
        ?.sheet,
  );
  expect(archived.saved.values).toEqual({ leftWeight: "marketing-4" });
  expect(archived.saved.closed).toContain("rightWeight");
  expect(archived.saved.output).toEqual({ summary: [], rows: [] });
});

it("never lets another flow read a sheet value its owner rows cannot tell apart", {
  timeout: 60000,
}, async () => {
  const { plugin } = await install(archiveCard("com.example.flowsource"));
  const first = await person("Flow source sample");
  const source = await ownedSheet(
    plugin,
    first,
    { leftWeight: "source-1", rightWeight: "unowned-1" },
    [{ who: first, purpose: "archive", fields: ["leftWeight"] }],
    { target: { slot: "contact.detail.tab", manual: true } },
  );
  const read = (
    await admin.query<{ r: { values: Record<string, unknown>; owners: Record<string, unknown> } }>(
      `select weft.flow_source(null, jsonb_populate_record(p, jsonb_build_object('manifest',
         jsonb_set(p.manifest, '{ui}', $3::jsonb))), $2, $4::jsonb, $5) r
       from weft.plugins p where p.id=$1`,
      [
        plugin,
        first,
        JSON.stringify([{ slot: "contact.detail.tab", content: { flow: { resource: SHEET } } }]),
        JSON.stringify({
          fields: ["leftWeight", "rightWeight"],
          from: { slot: "contact.detail.tab" },
        }),
        source,
      ],
    )
  ).rows[0]!.r;
  expect(read.values).toEqual({ leftWeight: "source-1" });
  expect(Object.keys(read.owners)).toEqual(["leftWeight"]);
});

it("collects a sheet of another purpose or person through an owner row of the erased purpose", {
  timeout: 120000,
}, async () => {
  const { card, plugin } = await install(
    archiveCard("com.example.crosscollect", { records: OWNERLESS }),
  );
  const first = await person("Cross sample");
  const second = await person("Cross partner");
  const cross = await ownedSheet(
    plugin,
    second,
    { leftWeight: "first-1", rightWeight: "second-1" },
    [
      { who: first, purpose: "archive", fields: ["leftWeight"] },
      { who: second, purpose: "archive", fields: ["rightWeight"] },
    ],
    { purpose: "marketing" },
  );
  // The first person's value of another purpose in a sheet of this purpose.
  const away = await ownedSheet(plugin, second, { leftWeight: "away-2" }, [
    { who: first, purpose: "marketing", fields: ["leftWeight"] },
  ]);
  // Queued automation of the person: of a declared type, and of a type the
  // declaration does not name.
  const rule = async (resource: string) =>
    (
      await admin.query<{ id: string }>(
        `insert into weft.automation_rules(company_id,name,created_by,author,contact_id,installation,
           plugin_revision,action_ref,resource,label,value,trigger_ref,next_due)
         values ($1,'Sample rule',$2,$2,$3,$4,gen_random_uuid(),'sample.action',$5,'Sample','{}'::jsonb,
           'every5m',clock_timestamp()+interval '1 day') returning id`,
        [company, owner.id, first, plugin, resource],
      )
    ).rows[0]!.id;
  const declared = await rule(BODY);
  const undeclared = await rule("archive.other");
  await withdraw(await evidence(card.id, first, "crosscollect"));
  await drain();
  expect((await sheetValues(cross))?.values).toEqual({ rightWeight: "second-1" });
  expect((await sheetValues(away))?.values).toEqual({ leftWeight: "away-2" });
  expect(
    (await admin.query("select from weft.automation_rules where id=$1", [declared])).rowCount,
  ).toBe(0);
  expect(
    (await admin.query("select paused from weft.automation_rules where id=$1", [undeclared])).rows,
  ).toEqual([{ paused: true }]);
  expect(await items(first, plugin)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: "automation", outcome: "review", reason: "undeclared" }),
    ]),
  );
  // Kept by the owner: the automation runs again.
  const kept = (await items(first, plugin)).find(
    (item) => item.kind === "automation" && item.outcome === "review",
  )!;
  expect(await decidePurposeItem(business, company, owner, kept.id, "keep", "Still needed")).toBe(
    true,
  );
  expect(
    (await admin.query("select paused from weft.automation_rules where id=$1", [undeclared])).rows,
  ).toEqual([{ paused: false }]);
});

it("checks its own result and never says done while an owner row of the person is left", {
  timeout: 60000,
}, async () => {
  const { card, plugin } = await install(
    archiveCard("com.example.residue", { records: OWNERLESS }),
  );
  const first = await person("Residue sample");
  // An owner row names a value that the sheet does not mark as protected.
  const odd = await ownedSheet(plugin, first, { model: "Solo" }, [
    { who: first, purpose: "archive", fields: ["model"] },
  ]);
  await withdraw(await evidence(card.id, first, "residue"));
  await drain();
  expect(await erasure(first, plugin)).toMatchObject({ status: "review" });
  const left = (await items(first, plugin)).find((item) => item.reason === "residue");
  expect(left).toMatchObject({ kind: "sheet", outcome: "review" });
  expect(await sheetItems(first)).toEqual([
    { record_id: odd, outcome: "review", reason: "residue" },
  ]);
  expect(
    await decidePurposeItem(business, company, owner, left!.id, "keep", "Not health data"),
  ).toBe(true);
  expect(await erasure(first, plugin)).toMatchObject({ status: "done" });
});

it("lets other plugins, other purposes, the archive and the manual mode go on before the worker runs", {
  timeout: 120000,
}, async () => {
  const { card, plugin } = await install(archiveCard("com.example.window"));
  const { plugin: elsewhere } = await install(archiveCard("com.example.window.other"));
  const first = await person("Window sample");
  await sheet(
    plugin,
    first,
    { leftWeight: 1, leftPerson: first },
    {
      purpose: "archive",
      target: { slot: "contact.detail.tab" },
    },
  );
  await withdraw(await evidence(card.id, first, "window"));
  expect(await erasure(first, plugin)).toMatchObject({ status: "queued" });
  const question = (installation: string, review: boolean) =>
    issueConsent(business, company, owner, {
      plugin: installation,
      subject: first,
      purpose: "archive",
      channel: "link",
      role: "self",
      review,
    });
  // The same person, plugin and purpose wait for the worker.
  expect(await question(plugin, true)).toBeNull();
  await expect(
    sheet(plugin, first, { leftWeight: 2 }, { purpose: "archive" }),
  ).rejects.toMatchObject({ code: "42501" });
  // A sheet of another purpose that holds a value of this purpose stops too.
  const copied = await ownedSheet(
    plugin,
    first,
    { leftWeight: 5 },
    [{ who: first, purpose: "archive", fields: ["leftWeight"] }],
    { purpose: "marketing" },
  );
  await expect(
    admin.query("update weft.plugin_sheets set fingerprint='changed' where id=$1", [copied]),
  ).rejects.toMatchObject({ code: "42501" });
  // Another plugin, another purpose and the manual mode go on.
  expect(await question(elsewhere, false)).toHaveProperty("token");
  await sheet(plugin, first, { leftWeight: 3 }, { purpose: "marketing" });
  await sheet(
    plugin,
    first,
    { leftWeight: 4, leftPerson: first },
    {
      purpose: "archive",
      target: { manual: true },
    },
  );
  // The archive still lists the person's sheets.
  const archive = await asViewer(
    business,
    company,
    owner,
    async (client) =>
      (await client.query("select weft.sheet_archive($1,null) items", [first])).rows[0]?.items,
  );
  expect(archive.length).toBeGreaterThan(0);
  await drain();
  expect(await erasure(first, plugin)).toMatchObject({ status: "done" });
  expect(await question(plugin, true)).toHaveProperty("token");
});

it("has a text in both languages for every reason the database can return", async () => {
  const reasons = async (table: string) =>
    (
      await admin.query<{ definition: string }>(
        `select pg_get_constraintdef(c.oid) as definition from pg_constraint c
         join pg_class t on t.oid=c.conrelid join pg_namespace n on n.oid=t.relnamespace
         where n.nspname='weft' and t.relname=$1 and c.contype='c'
           and pg_get_constraintdef(c.oid) like '%reason%'`,
        [table],
      )
    ).rows.flatMap((row) => [...row.definition.matchAll(/'([a-z_]+)'::text/g)].map((m) => m[1]));
  expect(await reasons("purpose_erasures")).toEqual([...purposeErasureReasons]);
  expect(await reasons("purpose_erasure_items")).toEqual([...purposeItemReasons]);
  for (const language of ["it", "en"]) {
    const messages = JSON.parse(
      readFileSync(
        new URL(`../../../../apps/web/i18n/messages/${language}.json`, import.meta.url),
        "utf8",
      ),
    ) as Record<string, string>;
    for (const reason of purposeErasureReasons)
      expect(messages[`rights.purposeReason.${reason}`], `${language} ${reason}`).toBeTruthy();
    for (const reason of purposeItemReasons)
      expect(messages[`rights.purposeItemReason.${reason}`], `${language} ${reason}`).toBeTruthy();
  }
});

it("refuses a card that stops erasing a part as a stored file, and spends the owner's acceptance", {
  timeout: 60000,
}, async () => {
  const { plugin } = await install(archiveCard("com.example.weakerfile"));
  const lessFile = COMPLETE.map((record) =>
    record.resource === BODY
      ? {
          ...record,
          parts: record.parts!.map((part) => (part.path === "scan" ? { path: "scan" } : part)),
        }
      : record,
  );
  const sql =
    "update weft.plugins set manifest=jsonb_set(manifest,'{data,purposeErasure,records}',$2::jsonb) where id=$1";
  await expect(admin.query(sql, [plugin, JSON.stringify(lessFile)])).rejects.toMatchObject({
    code: "WPE01",
  });
  await weaken(sql, [plugin, JSON.stringify(lessFile)]);
  // The acceptance is gone once used.
  expect((await admin.query("select from weft.purpose_weaker_accepts")).rowCount).toBe(0);
  // An acceptance left unused by an earlier transaction goes with the next one.
  await admin.query(
    `insert into weft.purpose_weaker_accepts(company_id,plugin_id,xact)
     values ($1,'com.example.weakerfile',pg_current_xact_id())`,
    [company],
  );
  expect(
    await asViewer(
      business,
      company,
      owner,
      async (client) =>
        (await client.query("select weft.accept_weaker_erasure('com.example.weakerfile') ok"))
          .rows[0]?.ok,
    ),
  ).toBe(true);
  expect((await admin.query("select from weft.purpose_weaker_accepts")).rowCount).toBe(1);
  await admin.query("delete from weft.purpose_weaker_accepts where company_id=$1", [company]);
});

it("erases an orphan company record of the plugin that names the person", {
  timeout: 60000,
}, async () => {
  const { card, plugin } = await install(archiveCard("com.example.orphanstate"));
  const first = await person("Orphan company sample");
  const orphan = (
    await admin.query<{ id: string }>(
      `insert into weft.plugin_company_records(company_id,plugin,resource,record_key,label,value)
       values ($1,$2,$3,'decision-lost','Sample',$4::jsonb) returning id`,
      [
        company,
        plugin,
        STATE,
        JSON.stringify({
          use: "archive",
          ref: "document-lost",
          withdrawn: false,
          when: null,
          note: `About ${first}`,
        }),
      ],
    )
  ).rows[0]!.id;
  await withdraw(await evidence(card.id, first, "orphan"));
  await drain();
  expect(
    (await admin.query("select value from weft.plugin_company_records where id=$1", [orphan]))
      .rows[0]?.value,
  ).not.toHaveProperty("note");
});

it("replays the withdrawal of a state of two people on a sheet of both for real", {
  timeout: 180000,
}, async () => {
  const { card, plugin } = await install(
    archiveCard("com.example.order.sheet", { records: OWNERLESS }),
  );
  const first = await person("Replay sheet sample");
  const second = await person("Replay sheet partner");
  const proof = await evidence(card.id, first, "replay-sheet");
  const state = await legacyState(proof, [second]);
  const both = await ownedSheet(
    plugin,
    first,
    { leftWeight: "first-1", rightWeight: "second-1" },
    [
      { who: first, purpose: "archive", fields: ["leftWeight"], evidence: state },
      { who: second, purpose: "archive", fields: ["rightWeight"], evidence: state },
    ],
    { subjects: [second] },
  );
  await admin.query("update weft.plugin_sheets set evidence_id=$2 where id=$1", [both, state]);
  const saved = (
    await admin.query<{ payload: unknown; evidence_id: string | null }>(
      "select payload, evidence_id from weft.plugin_sheets where id=$1",
      [both],
    )
  ).rows[0]!;
  const restore = await oldCopy(plugin);
  await withdraw(proof);
  await drain();
  expect((await sheetValues(both))?.values).toEqual({ rightWeight: "second-1" });
  const replay = await rightsReplica();
  // The older copy: the state, its people and the sheet as before the withdrawal.
  await restore();
  await admin.query("update weft.plugin_sheets set payload=$2::jsonb, evidence_id=$3 where id=$1", [
    both,
    JSON.stringify(saved.payload),
    saved.evidence_id,
  ]);
  await admin.query(
    "update weft.plugin_sheet_owners set removed_at=null, evidence_id=$2 where sheet=$1",
    [both, state],
  );
  // The copy is older than the withdrawal: nobody was recorded as withdrawer yet.
  await admin.query("delete from weft.consent_withdrawers where state_id=$1", [state]);
  expect((await sheetValues(both))?.values).toEqual({
    leftWeight: "first-1",
    rightWeight: "second-1",
  });
  await replay();
  await drain();
  expect((await sheetValues(both))?.values).toEqual({ rightWeight: "second-1" });
  // Operation 8 erased at once what was the withdrawer's, as the withdrawal did.
  expect(
    (await admin.query("select evidence_id from weft.plugin_sheets where id=$1", [both])).rows,
  ).toEqual([{ evidence_id: null }]);
  expect(await ownerRows(both)).toEqual(
    expect.arrayContaining([
      { subject_id: first, purpose: "archive", removed: true, evidence_id: null },
      { subject_id: second, purpose: "archive", removed: false, evidence_id: state },
    ]),
  );
  expect(await erasure(first, plugin)).toMatchObject({ status: "done" });
  expect(await erasure(second, plugin)).toBeUndefined();
});

// A small generator with a fixed seed, so that a failure repeats.
type Saved = { values: Record<string, unknown>; closed?: string[]; output: unknown };

// The sheet as the internal archive shows it to the owner.
async function archived(contact: string, sheetId: string) {
  return (
    await asViewer(
      business,
      company,
      owner,
      async (client) =>
        (
          await client.query("select weft.sheet_archive($1,$2) sheet", [contact, sheetId])
        ).rows[0]?.sheet,
    )
  )?.saved as Saved;
}

// The sheet as a flow shows it at opening, or in print.
async function opened(contact: string, sheetId: string, print: boolean) {
  return (
    await admin.query<{ r: Saved }>(
      `select weft.sheet_open_payload($1,$2,s,p,$4) r
       from weft.plugin_sheets s join weft.plugins p on p.id=s.plugin where s.id=$3`,
      [owner.id, contact, sheetId, print],
    )
  ).rows[0]!.r;
}

// The values another flow reads from this sheet as its source.
async function sourced(plugin: string, contact: string, sheetId: string) {
  return (
    await admin.query<{ r: { values: Record<string, unknown> } | null }>(
      `select weft.flow_source(null, jsonb_populate_record(p, jsonb_build_object('manifest',
         jsonb_set(p.manifest, '{ui}', $3::jsonb))), $2, $4::jsonb, $5) r
       from weft.plugins p where p.id=$1`,
      [
        plugin,
        contact,
        JSON.stringify([{ slot: "contact.detail.tab", content: { flow: { resource: SHEET } } }]),
        JSON.stringify({
          fields: ["leftWeight", "rightWeight"],
          from: { slot: "contact.detail.tab" },
        }),
        sheetId,
      ],
    )
  ).rows[0]!.r?.values;
}

// Two people the flows may read together.
async function relate(a: string, b: string) {
  await admin.query(
    "insert into weft.contact_relations(company_id,first_id,second_id,type) values($1,least($2::uuid,$3::uuid),greatest($2,$3),'family')",
    [company, a, b],
  );
}

it("closes the sheet values of every person of the state while nobody knows who withdrew, and opens the partner's again on the owner's word", {
  timeout: 120000,
}, async () => {
  const { card, plugin } = await install(archiveCard("com.example.unknownread"));
  const first = await person("Unknown read sample");
  const second = await person("Unknown read partner");
  await relate(first, second);
  const proof = await evidence(card.id, first, "unknownread");
  const state = await legacyState(proof, [second]);
  const tab = { slot: "contact.detail.tab", manual: true };
  const shared = await ownedSheet(
    plugin,
    first,
    { leftWeight: "BLOCKED-UNTIL-OWNER-DECIDES", rightWeight: "partner-1", model: "X" },
    [
      { who: first, purpose: "archive", fields: ["leftWeight"], evidence: state },
      { who: second, purpose: "archive", fields: ["rightWeight"], evidence: state },
    ],
    { target: tab },
  );
  await admin.query(
    `update weft.plugin_sheets set payload=jsonb_set(payload,'{decisions}','{"leftWeight":"secret","model":"visible"}') where id=$1`,
    [shared],
  );
  expect(await archived(first, shared)).toMatchObject({
    decisions: { leftWeight: "secret", model: "visible" },
  });
  // The partner's own sheet, with a value of a purpose nobody erases.
  const partners = await ownedSheet(
    plugin,
    second,
    { leftWeight: "partner-2", rightWeight: "marketing-2" },
    [
      { who: second, purpose: "archive", fields: ["leftWeight"] },
      { who: second, purpose: "marketing", fields: ["rightWeight"] },
    ],
    { target: tab },
  );
  expect((await archived(first, shared)).values).toEqual({
    leftWeight: "BLOCKED-UNTIL-OWNER-DECIDES",
    rightWeight: "partner-1",
    model: "X",
  });
  expect(await sourced(plugin, second, partners)).toEqual({
    leftWeight: "partner-2",
    rightWeight: "marketing-2",
  });
  await withdrawUnnamed(state);
  await drain();
  for (const subject of [first, second])
    expect(await erasure(subject, plugin)).toMatchObject({
      status: "review",
      reason: "withdrawer_unknown",
    });
  // Nothing is erased, and nothing of either person can be read for the purpose.
  expect((await sheetValues(shared))?.values).toMatchObject({
    leftWeight: "BLOCKED-UNTIL-OWNER-DECIDES",
  });
  const blocked = await archived(first, shared);
  expect(blocked.values).toEqual({ model: "X" });
  expect(blocked).toHaveProperty("decisions", { model: "visible" });
  expect(blocked.closed).toEqual(expect.arrayContaining(["leftWeight", "rightWeight"]));
  expect(blocked.output).toEqual({ summary: [], rows: [] });
  for (const print of [false, true])
    expect((await opened(first, shared, print)).values).toEqual({ model: "X" });
  expect((await archived(second, partners)).values).toEqual({ rightWeight: "marketing-2" });
  expect(await sourced(plugin, second, partners)).toEqual({ rightWeight: "marketing-2" });
  const decide = async (subject: string, decision: "erase" | "keep", note: string | null) =>
    decidePurposeErasure(
      business,
      company,
      owner,
      (await erasure(subject, plugin))!.id,
      decision,
      note,
    );
  // The owner says the first person withdrew and the partner did not.
  expect(await decide(first, "erase", null)).toBe(true);
  expect(await decide(second, "keep", "The partner did not withdraw")).toBe(true);
  expect((await archived(second, partners)).values).toEqual({
    leftWeight: "partner-2",
    rightWeight: "marketing-2",
  });
  expect(await sourced(plugin, second, partners)).toEqual({
    leftWeight: "partner-2",
    rightWeight: "marketing-2",
  });
  // The first person's value stays closed until the erasure has run.
  expect((await archived(first, shared)).values).toEqual({ rightWeight: "partner-1", model: "X" });
  await drain();
  expect(await erasure(first, plugin)).toMatchObject({ status: "done" });
  expect((await sheetValues(shared))?.values).toEqual({ rightWeight: "partner-1", model: "X" });
  expect((await archived(first, shared)).values).toEqual({ rightWeight: "partner-1", model: "X" });
});

it("closes a sheet saved before 0121 from the withdrawal until the sweep erases it", {
  timeout: 120000,
}, async () => {
  const { card, plugin } = await install(archiveCard("com.example.legacyread"));
  const first = await person("Legacy read sample");
  const second = await person("Legacy read other");
  const proof = await evidence(card.id, first, "legacyread");
  const tab = { target: { slot: "contact.detail.tab" }, owners: false };
  const old = await ownedSheet(
    plugin,
    first,
    { leftWeight: "PRE-0121-VISIBLE-BEFORE-SWEEP", leftPerson: first, model: "Y" },
    [],
    tab,
  );
  await admin.query("update weft.plugin_sheets set evidence_id=$2 where id=$1", [
    old,
    await stateOf(proof),
  ]);
  // Another person's sheet, the same sheet with the person linked, and one of
  // another purpose.
  const others = await ownedSheet(
    plugin,
    second,
    { leftWeight: "OTHER-PERSON", model: "Z" },
    [],
    tab,
  );
  const linked = await ownedSheet(
    plugin,
    second,
    { leftWeight: "LINKED-OLD", leftPerson: first },
    [],
    { ...tab, subjects: [first] },
  );
  const marketing = await ownedSheet(plugin, first, { leftWeight: "MARKETING-OLD" }, [], {
    ...tab,
    purpose: "marketing",
  });
  expect((await archived(first, old)).values).toMatchObject({
    leftWeight: "PRE-0121-VISIBLE-BEFORE-SWEEP",
  });
  await withdraw(proof);
  expect(await erasure(first, plugin)).toMatchObject({ status: "queued" });
  // Still stored until the sweep, but no longer shown.
  expect((await sheetValues(old))?.values).toMatchObject({
    leftWeight: "PRE-0121-VISIBLE-BEFORE-SWEEP",
  });
  const window = await archived(first, old);
  expect(window.values).toEqual({ leftPerson: first, model: "Y" });
  expect(window.closed).toContain("leftWeight");
  expect(window.output).toEqual({ summary: [], rows: [] });
  for (const print of [false, true])
    expect((await opened(first, old, print)).values).toEqual({ leftPerson: first, model: "Y" });
  expect((await archived(second, linked)).values).toEqual({ leftPerson: first });
  expect((await archived(second, others)).values).toEqual({
    leftWeight: "OTHER-PERSON",
    model: "Z",
  });
  expect((await archived(first, marketing)).values).toEqual({ leftWeight: "MARKETING-OLD" });
  await drain();
  expect(await erasure(first, plugin)).toMatchObject({ status: "done" });
  expect((await sheetValues(old))?.values).toEqual({ leftPerson: first, model: "Y" });
  expect((await archived(first, old)).values).toEqual({ leftPerson: first, model: "Y" });
  expect((await archived(second, linked)).values).toEqual({ leftPerson: first });
  expect((await archived(second, others)).values).toEqual({
    leftWeight: "OTHER-PERSON",
    model: "Z",
  });
});

it("reads the people of a state bound to nobody from its owner rows and sheets", {
  timeout: 60000,
}, async () => {
  const { card, plugin } = await install(archiveCard("com.example.orphanpeople"));
  const first = await person("Orphan people sample");
  const second = await person("Orphan people partner");
  const third = await person("Orphan people holder");
  const proof = await evidence(card.id, first, "orphanpeople");
  const state = await stateOf(proof);
  await admin.query("delete from weft.record_subjects where record_id=$1", [state]);
  await ownedSheet(plugin, third, { leftWeight: "orphan-1", rightWeight: "orphan-2" }, [
    { who: first, purpose: "archive", fields: ["leftWeight"], evidence: state },
    { who: second, purpose: "archive", fields: ["rightWeight"], evidence: state },
  ]);
  const bound = await ownedSheet(plugin, third, { model: "Q" }, []);
  await admin.query("update weft.plugin_sheets set evidence_id=$2 where id=$1", [bound, state]);
  const people = async () =>
    (
      await admin.query<{ people: string[] }>(
        "select array_to_json(weft.purpose_state_people($1)) people",
        [state],
      )
    ).rows[0]!.people;
  expect(await people()).toEqual([first, second, third].sort());
});

it("erases through the 0121 helper only the values the person alone owns", {
  timeout: 60000,
}, async () => {
  const { plugin } = await install(archiveCard("com.example.helpermine"));
  const first = await person("Helper mine sample");
  const second = await person("Helper mine partner");
  const id = await ownedSheet(
    plugin,
    first,
    { leftWeight: "both-1", rightWeight: "mine-1", model: "M" },
    [
      { who: first, purpose: "archive", fields: ["leftWeight", "rightWeight"] },
      { who: second, purpose: "archive", fields: ["leftWeight"] },
    ],
  );
  expect(
    (
      await admin.query<{ n: number }>("select weft.erase_sheet_values($1,$2,'archive') n", [
        first,
        plugin,
      ])
    ).rows[0]!.n,
  ).toBe(1);
  expect((await sheetValues(id))?.values).toEqual({ leftWeight: "both-1", model: "M" });
  // The person's row stays open while the shared value is there.
  expect((await ownerRows(id)).map((row) => [row.subject_id, row.removed])).toEqual(
    expect.arrayContaining([
      [first, false],
      [second, false],
    ]),
  );
});

// An erasure the owner queued (as for a merge close), before the worker runs.
async function queue(subject: string, plugin: string) {
  await admin.query(
    "select weft.enqueue_purpose_erasure($1,$2,'archive','owner',null,weft.purpose_snapshot($2,'archive'))",
    [subject, plugin],
  );
  expect(await erasure(subject, plugin)).toMatchObject({ status: "queued" });
}

it("refuses an answer to a link issued before the erasure was queued until it has run", {
  timeout: 60000,
}, async () => {
  const { plugin } = await install(archiveCard("com.example.answerwait"));
  const subject = await person("Answer wait sample");
  const issued = await issueConsent(business, company, owner, {
    plugin,
    subject,
    purpose: "archive",
    channel: "link",
    role: "self",
    review: false,
  });
  if (!issued?.token) throw Error("missing request");
  await queue(subject, plugin);
  expect(await answerConsent(business, company, issued.token, { choice: "yes" })).toBeNull();
  await drain();
  expect(await answerConsent(business, company, issued.token, { choice: "yes" })).toBeTruthy();
  expect(await status(subject, plugin)).toBe("yes");
});

it("refuses a historical declaration while the erasure of that purpose is queued", {
  timeout: 60000,
}, async () => {
  const { plugin } = await install(archiveCard("com.example.declarewait"));
  const subject = historical.get("Closed sample")!;
  if (!history) throw Error("missing import session");
  await queue(subject, plugin);
  expect(
    await declareHistoricalConsent(
      business,
      company,
      owner,
      { plugin, purpose: "archive", subject },
      "Historical record",
      history,
    ),
  ).toBeFalsy();
  await drain();
  await imported("Closed sample", plugin);
});

it("checks for a value left over when the owner settles the last item", {
  timeout: 60000,
}, async () => {
  const { card, plugin } = await install(archiveCard("com.example.settleresidue"));
  const first = await person("Settle residue sample");
  const second = await person("Settle residue partner");
  await ownedSheet(plugin, first, { leftWeight: "twice-9" }, [
    { who: first, purpose: "archive", fields: ["leftWeight"] },
    { who: second, purpose: "archive", fields: ["leftWeight"] },
  ]);
  await withdraw(await evidence(card.id, first, "settleresidue"));
  await drain();
  expect(await erasure(first, plugin)).toMatchObject({ status: "review" });
  const waiting = (await items(first, plugin)).filter((item) => item.outcome === "review");
  expect(waiting.map((item) => [item.kind, item.reason])).toEqual([["sheet", "shared"]]);
  // A value of the person comes back by another path while the review waits.
  const late = await ownedSheet(plugin, second, { rightWeight: "late-9" }, [
    { who: first, purpose: "archive", fields: ["rightWeight"] },
  ]);
  expect(
    await decidePurposeItem(
      business,
      company,
      owner,
      waiting[0]!.id,
      "keep",
      "The partner keeps it",
    ),
  ).toBe(true);
  expect(await erasure(first, plugin)).toMatchObject({ status: "review" });
  expect(await sheetItems(first)).toEqual(
    expect.arrayContaining([{ record_id: late, outcome: "review", reason: "residue" }]),
  );
});

function generator(seed: number) {
  let t = seed >>> 0;
  const next = () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
  return {
    pick: <T>(list: readonly T[]) => list[Math.floor(next() * list.length)]!,
    chance: (p: number) => next() < p,
  };
}

// Sheets with random people, purposes, copied values and owner rows, before
// and after 0121, against a model written here: only the person's values go,
// a value nobody can tell apart is held for review, and done leaves nothing.
// The model also says which values the archive shows: never one nobody can
// tell apart, and never one of a person whose erasure of the purpose waits.
// WEFT_PURPOSE_SEED and WEFT_PURPOSE_RUNS repeat or lengthen a run.
it("matches a simple model of whose each sheet value is on generated sheets", {
  timeout: 600000,
}, async () => {
  const random = generator(Number(process.env.WEFT_PURPOSE_SEED ?? 20261223));
  const runs = Number(process.env.WEFT_PURPOSE_RUNS ?? 6);
  // The declaration names owner fields: a sheet before 0121 follows them.
  const { card, plugin } = await install(archiveCard("com.example.model"));
  const fields = ["leftWeight", "rightWeight"] as const;
  const ownerField = { leftWeight: "leftPerson", rightWeight: "rightPerson" } as const;
  type Who = "A" | "B";
  type Claim = { who: Who; purpose: "archive" | "marketing" };
  const canon = (value: unknown) =>
    JSON.stringify(Object.fromEntries(Object.entries(value ?? {}).sort()));
  const problems: string[] = [];
  for (let run = 0; run < runs; run++) {
    await admin.query(
      "update weft.plugin_contexts set expires_at=clock_timestamp() where company_id=$1 and expires_at>clock_timestamp()",
      [company],
    );
    const kind = (["single", "named", "unknown"] as const)[run % 3]!;
    const people = {
      A: await person(`Model ${run} first`),
      B: await person(`Model ${run} second`),
    };
    // Related, so that the flows may show one person's values on the other's sheet.
    await relate(people.A, people.B);
    const proof = await evidence(card.id, people.A, `model-${run}`);
    const state = kind === "single" ? await stateOf(proof) : await legacyState(proof, [people.B]);
    const built: {
      id: string;
      subject: Who;
      closed: (blocked: Set<Who>) => Set<string>;
      label: string;
      values: Record<string, string>;
      expected: Record<string, string>;
      soon: Record<string, string>;
      held: string[];
      closes: boolean | null;
    }[] = [];
    const copies: string[] = [];
    for (let n = 0; n < 10; n++) {
      const legacy = random.chance(0.25);
      const subject = random.pick(["A", "B"] as const);
      const purpose = random.pick(["archive", "archive", "marketing", null] as const);
      const linked: Who | null = random.chance(0.3) ? (subject === "A" ? "B" : "A") : null;
      const values: Record<string, string> = {};
      const claims: Record<string, Claim[]> = {};
      for (const field of fields) {
        if (random.chance(0.2)) continue;
        values[field] =
          copies.length > 0 && random.chance(0.3) ? random.pick(copies) : `v-${run}-${n}-${field}`;
        copies.push(values[field]!);
        if (random.chance(0.6))
          values[ownerField[field]] = people[random.pick(["A", "B"] as const)];
        if (legacy) continue;
        const count = random.pick([0, 1, 1, 1, 2]);
        const list: Claim[] = [];
        while (list.length < count) {
          const claim: Claim = {
            who: random.pick(["A", "B"] as const),
            purpose: random.chance(0.8) ? "archive" : "marketing",
          };
          if (!list.some((c) => c.who === claim.who && c.purpose === claim.purpose))
            list.push(claim);
        }
        claims[field] = list;
      }
      // One owner row for each person and purpose, bound or not to the proof.
      const groups = new Map<string, OwnerRow & { bound: boolean; claim: Claim }>();
      for (const [field, list] of Object.entries(claims))
        for (const claim of list) {
          const key = `${claim.who}:${claim.purpose}`;
          const bound =
            claim.purpose === "archive" &&
            (claim.who === "A" || kind !== "single") &&
            random.chance(0.5);
          const group = groups.get(key) ?? {
            who: people[claim.who],
            purpose: claim.purpose,
            fields: [],
            evidence: bound ? state : null,
            bound,
            claim,
          };
          group.fields.push(field);
          groups.set(key, group);
        }
      const id = await ownedSheet(
        plugin,
        people[subject],
        values,
        [...groups.values()].map(({ who, purpose: p, fields: f, evidence: e }) => ({
          who,
          purpose: p,
          fields: f,
          evidence: e ?? null,
        })),
        {
          purpose,
          subjects: linked ? [people[linked]] : [],
          owners: !legacy,
          target: { slot: "contact.detail.tab" },
        },
      );
      // The model.
      const mineRow = groups.get("A:archive");
      const collected =
        ((purpose === "archive" || purpose === null) && (subject === "A" || linked === "A")) ||
        mineRow !== undefined;
      const expected = { ...values };
      const soon = { ...values };
      const heldFields: string[] = [];
      for (const field of fields) {
        if (!(field in values)) continue;
        if (kind === "unknown") continue;
        let whose: "mine" | "other" | "unknown";
        if (legacy) {
          const named = values[ownerField[field]];
          const known = [people[subject], ...(linked ? [people[linked]] : [])];
          whose =
            named === people.A
              ? "mine"
              : named !== undefined && known.includes(named)
                ? "other"
                : "unknown";
          if (!collected) whose = "other";
        } else {
          const list = claims[field] ?? [];
          whose =
            list.length === 1
              ? list[0]!.who === "A" && list[0]!.purpose === "archive"
                ? "mine"
                : "other"
              : list.length > 1 && !list.some((c) => c.who === "A")
                ? "other"
                : collected
                  ? "unknown"
                  : "other";
          if (whose === "mine" && mineRow?.bound) delete soon[field];
        }
        if (whose === "mine") delete expected[field];
        if (whose === "unknown") {
          delete expected[field];
          heldFields.push(field);
        }
      }
      const closes =
        mineRow === undefined || kind === "unknown"
          ? null
          : mineRow.fields.every((field) => !(field in expected) && !heldFields.includes(field));
      // Closed to every reader while these people's erasures of archive wait.
      const closed = (blocked: Set<Who>) =>
        new Set(
          fields.filter((field) => {
            if (legacy)
              return (
                (purpose === "archive" || purpose === null) &&
                (blocked.has(subject) || (linked !== null && blocked.has(linked)))
              );
            const list = claims[field] ?? [];
            return (
              list.length !== 1 || (list[0]!.purpose === "archive" && blocked.has(list[0]!.who))
            );
          }),
        );
      built.push({
        id,
        subject,
        closed,
        label: `${kind} run ${run} sheet ${n} (${legacy ? "before 0121" : "owner rows"}, purpose ${purpose}, subject ${subject}, linked ${linked}, claims ${JSON.stringify(claims)}, values ${JSON.stringify(values)})`,
        values,
        expected,
        soon,
        held: heldFields.map((field) => values[field]!),
        closes,
      });
    }
    // What the archive shows of a sheet whose stored values are `stored`.
    const shown = async (
      sheetRow: (typeof built)[number],
      stored: Record<string, string>,
      blocked: Set<Who>,
      when: string,
    ) => {
      const closed = sheetRow.closed(blocked);
      const want = Object.fromEntries(Object.entries(stored).filter(([f]) => !closed.has(f)));
      const saved = await archived(people[sheetRow.subject], sheetRow.id);
      if (canon(saved?.values) !== canon(want))
        problems.push(
          `${sheetRow.label}: shown ${when} ${JSON.stringify(saved?.values)}, model ${JSON.stringify(want)}`,
        );
      const emptied = Object.keys(stored).some((f) => closed.has(f));
      // A closed value takes the output with it (a removal empties it too).
      if (emptied && canon(saved?.output) !== canon({ summary: [], rows: [] }))
        problems.push(`${sheetRow.label}: output ${when} ${JSON.stringify(saved?.output)}`);
    };
    if (kind === "unknown") await withdrawUnnamed(state);
    else await withdraw(proof);
    const waiting = new Set<Who>(kind === "unknown" ? ["A", "B"] : ["A"]);
    for (const sheetRow of built) {
      const now = (await sheetValues(sheetRow.id))?.values;
      const want = kind === "unknown" ? sheetRow.values : sheetRow.soon;
      if (canon(now) !== canon(want))
        problems.push(
          `${sheetRow.label}: at once ${JSON.stringify(now)}, model ${JSON.stringify(want)}`,
        );
      await shown(sheetRow, want, waiting, "before the sweep");
    }
    await drain();
    for (const sheetRow of built) {
      const now = (await sheetValues(sheetRow.id))?.values;
      if (canon(now) !== canon(sheetRow.expected))
        problems.push(
          `${sheetRow.label}: after ${JSON.stringify(now)}, model ${JSON.stringify(sheetRow.expected)}`,
        );
      const held = await heldValues(sheetRow.id);
      if (JSON.stringify([...held].sort()) !== JSON.stringify([...sheetRow.held].sort()))
        problems.push(
          `${sheetRow.label}: held ${JSON.stringify(held)}, model ${JSON.stringify(sheetRow.held)}`,
        );
      if (sheetRow.closes !== null) {
        const row = (await ownerRows(sheetRow.id)).find(
          (r) => r.subject_id === people.A && r.purpose === "archive",
        );
        if (row?.removed !== sheetRow.closes || (row.removed && row.evidence_id !== null))
          problems.push(
            `${sheetRow.label}: row ${JSON.stringify(row)}, model closes ${sheetRow.closes}`,
          );
      }
    }
    const outcome = await erasure(people.A, plugin);
    if (kind === "unknown") {
      for (const who of ["A", "B"] as const)
        if ((await erasure(people[who], plugin))?.reason !== "withdrawer_unknown")
          problems.push(`${kind} run ${run}: ${who} not waiting for the owner`);
      for (const sheetRow of built)
        await shown(sheetRow, sheetRow.values, waiting, "while the owner decides");
      // The owner says B did not withdraw: B's values are shown again, A's wait.
      const kept = await decidePurposeErasure(
        business,
        company,
        owner,
        (await erasure(people.B, plugin))!.id,
        "keep",
        "B did not withdraw",
      );
      if (!kept) problems.push(`${kind} run ${run}: the owner could not keep B`);
      for (const sheetRow of built)
        await shown(sheetRow, sheetRow.values, new Set(["A"]), "after the owner kept B");
    } else {
      for (const sheetRow of built)
        await shown(sheetRow, sheetRow.expected, new Set(), "after the sweep");
      const review = built.some((sheetRow) => sheetRow.held.length > 0);
      if (outcome?.status !== (review ? "review" : "done"))
        problems.push(
          `${kind} run ${run}: status ${outcome?.status}, model ${review ? "review" : "done"}`,
        );
      if (await erasure(people.B, plugin)) problems.push(`${kind} run ${run}: an erasure of B`);
      // Done never leaves an owner row of the person and purpose open.
      if (outcome?.status === "done") {
        const open = (
          await admin.query(
            `select from weft.plugin_sheet_owners o join weft.plugin_sheets s on s.id=o.sheet
             where s.plugin=$1 and o.subject_id=$2 and o.purpose='archive' and o.removed_at is null`,
            [plugin, people.A],
          )
        ).rowCount;
        if (open !== 0) problems.push(`${kind} run ${run}: done with ${open} open owner rows`);
      }
    }
  }
  expect(problems).toEqual([]);
});

it("reviews uncertain originals from both consent forms through keep, replay and erase", {
  timeout: 90000,
}, async () => {
  const { plugin } = await install(
    archiveCard("com.example.uncertain", {
      records: COMPLETE.map((r) => (r.resource === PROOF ? { ...r, owner: "person" } : r)),
    }),
  );
  const subject = await person("Original bearer");
  expect(await ask(plugin, subject, "yes")).toBeTruthy();
  const receipt = (
    await admin.query("select * from weft.consent_receipts where subject=$1", [subject])
  ).rows[0];
  if (history) await closeImportSession(business, company, owner, history, "completed");
  history = undefined;
  const files = await openImportSession(business, company, owner, {
    source: "originals",
    adapterKind: "private_assets",
    batchKey: "batch",
  });
  if (!files) throw Error("missing import session");
  const bytes = Buffer.from("v 0 0 0\nv 2 0 0\nv 0 2 0\nf 1 2 3\n" + "# padding\n".repeat(7000));
  const row = {
    sourceTable: "originals",
    sourceKey: randomUUID(),
    authorId: owner.id,
    createdAt: "2026-12-20T10:00:00Z",
    subjects: [subject],
    purpose: "consent" as const,
    displayName: "uncertain.obj",
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes,
    consent: { purpose: "archive", historyPlugin: plugin },
  };
  const write = (input: Parameters<typeof importAsset>[4]) =>
    importAsset(business, company, owner, files, input);
  // Nobody recorded who produced the file: every gate below holds in the same way.
  const { authorId: _author, ...unsigned } = row;
  const uncertain = { ...unsigned, authorNotRecorded: true as const, ownerUncertain: true };
  const applied = await write(uncertain);
  expect(applied).toMatchObject({ outcome: "applied", ownerUncertain: true });
  if (applied.outcome !== "applied") throw Error("missing original");
  const id = applied.targetId;
  expect(await write(uncertain)).toEqual({ ...applied, outcome: "skipped" });
  expect(await write({ ...row, ownerUncertain: false })).toEqual({ outcome: "conflict" });
  expect(await write(row)).toEqual({ outcome: "conflict" });
  const bound = await write({
    ...uncertain,
    sourceKey: randomUUID(),
    consent: {
      purpose: "archive",
      state: receipt.state,
      proof: receipt.proof,
      version: 1,
      proofVersion: 1,
    },
  });
  if (bound.outcome !== "applied") throw Error("missing bound original");
  const ids = [id, bound.targetId];
  const legacy = await write({ ...row, displayName: "legacy.obj", sourceKey: randomUUID() });
  if (legacy.outcome !== "applied") throw Error("missing legacy original");
  expect(legacy).not.toHaveProperty("ownerUncertain");
  const { consent: _evidence, ...ordinary } = uncertain;
  await expect(
    write({ ...ordinary, purpose: "operational", sourceKey: randomUUID() }),
  ).rejects.toThrow();
  await expect(write({ ...ordinary, sourceKey: randomUUID() })).rejects.toThrow();
  for (const [adapter, input] of [
    ["conversations", { ...row, ownerUncertain: true }],
    ["private_assets", { ...uncertain, purpose: "operational" }],
    ...["true", 1, null, {}].map(
      (ownerUncertain) => ["private_assets", { ...row, ownerUncertain }] as const,
    ),
  ] as const) {
    await expect(
      asViewer(business, company, owner, (client) =>
        client.query(
          adapter === "conversations"
            ? "select weft.import_conversation_attachment($1,$2,$3,$4,$5,$6,$7)"
            : "select weft.import_asset($1,$2,$3,$4,$5,$6,$7)",
          [
            files.sessionId,
            hashImportToken(files.token),
            files.batchKey,
            row.sourceTable,
            row.sourceKey,
            JSON.stringify({ ...input, bytes: undefined }),
            bytes,
          ],
        ),
      ),
    ).rejects.toMatchObject({ code: "22023" });
  }
  await closeImportSession(business, company, owner, files, "completed");
  const card = (await consentOptions(business, company, owner, subject)).find(
    (option) => option.plugin === plugin,
  );
  expect(card?.originals).toHaveLength(2);
  expect(card?.originals).toEqual(
    expect.arrayContaining([
      { id, name: "uncertain.obj", authorNotRecorded: true },
      { id: legacy.targetId, name: "legacy.obj" },
    ]),
  );
  for (const asset of [...ids, legacy.targetId])
    await expect(
      admin.query(
        "update weft.private_assets set owner_uncertain=not owner_uncertain where id=$1",
        [asset],
      ),
    ).rejects.toThrow("immutable original");
  const token = createHash("sha256").update(randomUUID()).digest();
  const read = async (asset: string) =>
    asViewer(
      business,
      company,
      owner,
      async (client) =>
        (
          await client.query(
            `select exists(select from weft.contact_private_assets($1) where id=$2) listed,
      exists(select from weft.asset_view_chunk($2,$1,null)) viewed,
      exists(select from weft.asset_view_chunk($2,$1,65536)) continued,
      exists(select from weft.asset_chunk($2,$3,65536)) downloaded`,
            [subject, asset, token],
          )
        ).rows[0],
    );
  const issue = (asset: string) =>
    asViewer(
      business,
      company,
      owner,
      async (client) =>
        (await client.query("select weft.asset_link($1,$2,60) ok", [asset, token])).rows[0].ok,
    );
  const closed = { listed: false, viewed: false, continued: false, downloaded: false };
  for (const asset of ids) {
    expect(await issue(asset)).toBe(true);
    expect(await read(asset)).toEqual({
      listed: true,
      viewed: true,
      continued: true,
      downloaded: true,
    });
  }
  const { plugin: otherPlugin } = await install(archiveCard("com.example.unrelatedowner"));
  // A whole review applies only to matching uncertain originals and ends
  // with the written decision, even if an individual item still needs work.
  await admin.query("begin");
  try {
    const waits = async (asset: string) =>
      (await admin.query("select weft.original_waits($1) waiting", [asset])).rows[0].waiting;
    await admin.query("select weft.open_merge_close_review($1,$2,'marketing')", [subject, plugin]);
    await admin.query("select weft.open_merge_close_review($1,$2,'archive')", [
      subject,
      otherPlugin,
    ]);
    expect(await waits(id)).toBe(false);
    await admin.query("select weft.open_merge_close_review($1,$2,'archive')", [subject, plugin]);
    expect(await waits(id)).toBe(true);
    expect(await waits(legacy.targetId)).toBe(false);
    const update =
      "update weft.purpose_erasures set note=$3,reason=$4 where subject_id=$1 and plugin=$2 and purpose='archive'";
    await admin.query(update, [subject, plugin, "Checked", "merge_close"]);
    expect(await waits(id)).toBe(false);
    await admin.query(update, [subject, plugin, null, null]);
    expect(await waits(id)).toBe(false);
  } finally {
    await admin.query("rollback");
  }
  // Check the external gate with valid proof, before withdrawal itself invalidates it.
  await admin.query("begin");
  try {
    await admin.query("select weft.prove_session($1)", [owner.credential.session]);
    const external = async () =>
      (await admin.query("select weft.asset_visible($1) ok", [bound.targetId])).rows[0].ok;
    expect(await external()).toBe(true);
    await queue(subject, otherPlugin);
    expect(await external()).toBe(true);
    await queue(subject, plugin);
    expect(await external()).toBe(false);
    // A keep never grants automatic access even with a still-valid binding.
    await admin.query("update weft.purpose_erasure_items set outcome='kept' where record_id=$1", [
      bound.targetId,
    ]);
    expect(await external()).toBe(false);
    await admin.query("select weft.purpose_sweep(100)");
    expect((await admin.query("select weft.internal_asset($1) ok", [id])).rows[0].ok).toBe(false);
  } finally {
    await admin.query("rollback");
  }
  await admin.query("select weft.purpose_drop_file($1,array[$2::uuid])", [id, subject]);
  const restore = await oldCopy(plugin);
  expect(await ask(plugin, subject, "no", true)).toBeTruthy();
  const traces = async () =>
    (
      await admin.query(
        "select from weft.audit_facts where target_id=$1 and action_id like 'core.asset.%'",
        [subject],
      )
    ).rowCount;
  const hidden = async () => {
    const before = await traces();
    for (const asset of ids) {
      expect(await read(asset)).toEqual(closed);
      expect(await issue(asset)).toBe(false);
    }
    expect(
      (
        await admin.query(
          "select id from weft.private_assets where id=any($1) and link_hash is null and revoked_at is null",
          [ids],
        )
      ).rowCount,
    ).toBe(2);
    expect(
      JSON.stringify(await personRights(business, company, owner, subject, "export")),
    ).not.toContain("uncertain.obj");
    // The ordinary history original remains exportable until its own sweep.
    const legacyReads = (
      await admin.query("select from weft.private_assets where id=$1", [legacy.targetId])
    ).rowCount;
    expect(await traces()).toBe(Number(before) + Number(legacyReads));
  };
  await hidden();
  await drain();
  await hidden();
  const reviews = async () =>
    (await items(subject, plugin)).filter((i) => i.kind === "original" && i.outcome === "review");
  expect((await reviews()).map((i) => i.reason)).toEqual(["owner_unknown", "owner_unknown"]);
  const replay = await rightsReplica();
  await restore();
  await admin.query(
    "insert into weft.consent_receipts select * from jsonb_populate_record(null::weft.consent_receipts,$1)",
    [
      JSON.stringify({
        ...receipt,
        body: "\\x" + receipt.body.toString("hex"),
        digest: "\\x" + receipt.digest.toString("hex"),
      }),
    ],
  );
  await replay();
  await drain();
  await hidden();
  expect(
    (await admin.query("select from weft.plugin_company_records where id=$1", [receipt.proof]))
      .rowCount,
  ).toBe(0);
  expect(await reviews()).toHaveLength(2);
  for (const item of await reviews()) {
    expect(await decidePurposeItem(business, company, owner, item.id, "keep", " ")).toBe(false);
    expect(
      await decidePurposeItem(business, company, owner, item.id, "keep", "Different owner"),
    ).toBe(true);
  }
  for (const asset of ids)
    expect(await read(asset)).toEqual({
      listed: true,
      viewed: true,
      continued: true,
      downloaded: false,
    });
  const privateExport = async () => {
    const before = await traces();
    const result = await personRights(business, company, owner, subject, "export");
    expect(result).toMatchObject({ review: true, data: { originals: [] } });
    expect(JSON.stringify(result)).not.toContain("uncertain.obj");
    expect(await traces()).toBe(before);
  };
  await privateExport();
  expect(await ask(plugin, subject, "yes", true)).toBeTruthy();
  await privateExport();
  for (const open of [
    "select weft.open_merge_close_review($1,$2,'archive')",
    "select weft.open_withdrawer_review($1,$2,'archive',null,weft.purpose_snapshot($2,'archive'))",
  ]) {
    for (const asset of ids) expect(await issue(asset)).toBe(true);
    await admin.query(open, [subject, plugin]);
    await hidden();
    const review = await erasure(subject, plugin);
    expect(
      await decidePurposeErasure(business, company, owner, review!.id, "keep", "Checked again"),
    ).toBe(true);
    for (const asset of ids) expect((await read(asset)).viewed).toBe(true);
  }
  for (const asset of ids) expect(await issue(asset)).toBe(true);
  expect(await ask(plugin, subject, "no", true)).toBeTruthy();
  await hidden();
  await drain();
  // Fresh consent for new records cannot disclose an original still in review.
  expect(await ask(plugin, subject, "yes", true)).toBeTruthy();
  expect(await status(subject, plugin)).toBe("yes");
  await hidden();
  expect(await reviews()).toHaveLength(2);
  for (const item of await reviews())
    expect(await decidePurposeItem(business, company, owner, item.id, "erase", null)).toBe(true);
  expect(
    (await admin.query("select from weft.private_assets where id=any($1)", [ids])).rowCount,
  ).toBe(0);
});

describe("a restore and the merges", () => {
  let series = 900;
  // What one contact holds for the purpose: a record that names a file, a private original and the
  // shared copy of a quote.
  async function holdings(plugin: string, contact: string) {
    const digest = createHash("sha256").update(contact).digest();
    const scan = (
      await admin.query<{ id: string }>(
        `insert into weft.files(company_id,contact_id,sha256,byte_size,media_type,display_name,added_by)
         values ($1,$2,$3,10,'image/png','scan.png',$4) returning id`,
        [company, contact, digest, owner.id],
      )
    ).rows[0]!.id;
    const body = await data(plugin, contact, contact, { weight: 90, model: "M", scan });
    const [asset, quote, shared] = [randomUUID(), randomUUID(), randomUUID()];
    // A contact with a quote of its own cannot be merged into another.
    const holder = await person("Quote holder");
    series += 1;
    await admin.query("set session_replication_role = replica");
    await admin.query(
      `insert into weft.quotes(company_id,id,contact_id,title,number,number_year,number_seq,revision,lineage)
       values ($1,$2,$3,'Order',$4,2026,$5,1,$2)`,
      [company, quote, holder, `Q-${series}`, series],
    );
    await admin.query("set session_replication_role = origin");
    await admin.query(
      `insert into weft.private_assets(company_id,id,purpose,media_type,display_name,original,fingerprint,consent_purpose,history_plugin,owner_uncertain)
       values ($1,$2,'consent','application/pdf','x.pdf',$5,sha256($5),'archive',$3,false),
              ($1,$4,'operational','application/pdf','y.pdf',$6,sha256($6),null,null,false)`,
      [company, asset, plugin, shared, Buffer.from(asset), Buffer.from(shared)],
    );
    await link(asset, [contact], "asset");
    return { contact, body, scan, asset, quote, shared };
  }
  type Holdings = Awaited<ReturnType<typeof holdings>>;
  // A merge or a separation closes the shared copies, so each test shares again after it.
  const share = (...all: Holdings[]) =>
    Promise.all(
      all.map(({ quote, shared, contact }) =>
        admin.query(
          `insert into weft.quote_shares(company_id,quote_id,asset_id,issuer,revision,seconds,max_opens,fields,source_hash,line_id,participants,expires_at)
           values($1,$2,$3,$4,1,600,1,'{}',sha256('copy'),gen_random_uuid(),array[$5::uuid],now()+interval '10 minutes')`,
          [company, quote, shared, owner.id, contact],
        ),
      ),
    );
  async function seen({ body, scan, asset, shared }: Holdings) {
    const count = async (table: string, id: string) =>
      (await admin.query(`select from weft.${table} where id=$1`, [id])).rowCount;
    return {
      record: await value(body),
      file: await count("files", scan),
      original: await count("private_assets", asset),
      shared: await count("private_assets", shared),
    };
  }
  const GONE = { record: { model: "M" }, file: 0, original: 0, shared: 0 };
  const whole = ({ scan }: Holdings) => ({
    record: { weight: 90, model: "M", scan },
    file: 1,
    original: 1,
    shared: 1,
  });
  const merge = (survivor: string, absorbed: string) =>
    mergeContacts(business, company, owner, survivor, absorbed);
  const separate = (survivor: string, absorbed: string) =>
    unmergeContacts(business, company, owner, survivor, absorbed);
  const journal = async () =>
    (
      await admin.query<{ id: string; operation: number; subject: string }>(
        `select id,operation,subject_id as subject from weft.person_rights
         where company_id=$1 order by ordinal`,
        [company],
      )
    ).rows;
  // The names that the journal holds for the last erasure of this plugin.
  async function names(plugin: string) {
    const entries = await journal();
    const { rows } = await admin.query<{ id: string }>(
      `select j.id from weft.person_rights j join weft.purpose_declarations d
         on d.company_id=j.company_id and d.id=j.subject_id
       where j.company_id=$1 and j.operation=7 and d.body->>'plugin'=$2 order by j.ordinal desc limit 1`,
      [company, plugin],
    );
    const at = entries.findIndex(({ operation, subject }) =>
      operation === 10 ? subject === rows[0]!.id : false,
    );
    if (at < 0) return null;
    const rest = entries.slice(at + 1);
    const end = rest.findIndex(({ operation }) => operation !== 11);
    return (end < 0 ? rest : rest.slice(0, end)).map(({ subject }) => subject);
  }
  // Makes the journal and the erasures as a version without the names left them.
  async function older() {
    await admin.query("delete from weft.person_rights where company_id=$1 and operation>9", [
      company,
    ]);
    await admin.query("update weft.person_rights set ordinal=ordinal+1000000 where company_id=$1", [
      company,
    ]);
    await admin.query(
      `update weft.person_rights p set ordinal=n.at from (select id,row_number() over(order by ordinal) at
         from weft.person_rights where company_id=$1) n where p.id=n.id`,
      [company],
    );
    await admin.query("update weft.purpose_erasures set people=null where company_id=$1", [
      company,
    ]);
  }
  const blocked = async (plugin: string, contact: string) =>
    withCompany(db.pool(MIGRATOR_ROLE), company, async (client) => {
      const { rows } = await client.query<{ blocks: boolean; stops: boolean }>(
        `select weft.purpose_erasure_blocks($1,$2,'archive') as blocks,
                weft.purpose_stopped($2,$3,array[$1::uuid]) as stops`,
        [contact, plugin, BODY],
      );
      return rows[0];
    });

  it.each([false, true])(
    "erases the absorbed contact too, with a copy taken after the merge: %s",
    { timeout: 60000 },
    async (after) => {
      const { card, plugin } = await install(archiveCard(`com.example.tree${after ? "b" : "a"}`));
      const survivor = await person("Survivor sample");
      const absorbed = await holdings(plugin, await person("Absorbed sample"));
      if (after) await merge(survivor, absorbed.contact);
      await share(absorbed);
      const restore = await archive(admin);
      if (!after) await merge(survivor, absorbed.contact);
      await withdraw(await evidence(card.id, survivor));
      await drain();
      expect(await seen(absorbed)).toEqual(GONE);
      expect(await names(plugin)).toEqual([survivor, absorbed.contact].sort());
      const written = await journal();
      const replay = await rightsReplica();
      await restore();
      expect(await seen(absorbed)).toEqual(whole(absorbed));
      await replay();
      expect((await erasure(survivor, plugin))?.status).toBe("done");
      expect(await seen(absorbed)).toEqual(GONE);
      await drain();
      expect(await seen(absorbed)).toEqual(GONE);
      // The copy holds the same journal, with nothing of its own.
      expect(await journal()).toEqual(written);
    },
  );

  it("keeps the data and the proof of a person who had left the merge before the withdrawal", {
    timeout: 60000,
  }, async () => {
    const { card, plugin } = await install(archiveCard("com.example.left"));
    const survivor = await holdings(plugin, await person("Left survivor"));
    const separated = await holdings(plugin, await person("Left separated"));
    const mine = await evidence(card.id, survivor.contact, "mine");
    await evidence(card.id, separated.contact, "theirs");
    const proofs = async () =>
      (
        await admin.query<{ key: string }>(
          `select record_key as key from weft.plugin_company_records where plugin=$1 order by 1`,
          [plugin],
        )
      ).rows.map(({ key }) => key);
    await merge(survivor.contact, separated.contact);
    await share(survivor, separated);
    const restore = await archive(admin);
    await separate(survivor.contact, separated.contact);
    await withdraw(mine);
    await drain();
    expect(await names(plugin)).toEqual([survivor.contact]);
    const left = await proofs();
    expect(left).toContain("document-theirs");
    expect(left).not.toContain("document-mine");
    const replay = await rightsReplica();
    await restore();
    await replay();
    for (const at of ["replayed", "open again"]) {
      expect(await seen(survivor), at).toEqual(GONE);
      expect(await seen(separated), at).toEqual(whole(separated));
      expect(await proofs(), at).toEqual(left);
      expect((await erasure(survivor.contact, plugin))?.status, at).toBe("done");
      await drain();
    }
  });

  it("takes the shared documents of the whole person when an absorbed contact withdraws", {
    timeout: 60000,
  }, async () => {
    const { card, plugin } = await install(archiveCard("com.example.climb"));
    const survivor = await holdings(plugin, await person("Climb survivor"));
    const absorbed = await holdings(plugin, await person("Climb absorbed"));
    await evidence(card.id, absorbed.contact);
    const state = await admin.query<{ id: string }>(
      "select id from weft.plugin_company_records where plugin=$1 and resource=$2",
      [plugin, STATE],
    );
    const restore = await archive(admin);
    await merge(survivor.contact, absorbed.contact);
    await share(survivor, absorbed);
    await withdrawUnnamed(state.rows[0]!.id);
    await drain();
    const live = { ...whole(survivor), shared: 0 };
    expect(await seen(survivor)).toEqual(live);
    expect(await seen(absorbed)).toEqual(GONE);
    const replay = await rightsReplica();
    await restore();
    await share(survivor, absorbed);
    await replay();
    expect(await seen(survivor)).toEqual(live);
    expect(await seen(absorbed)).toEqual(GONE);
  });

  it("ends what the copy had queued with the merges of the copy", { timeout: 60000 }, async () => {
    const { card, plugin } = await install(archiveCard("com.example.queuedcopy"));
    const survivor = await person("Queued survivor");
    const absorbed = await holdings(plugin, await person("Queued absorbed"));
    const later = await holdings(plugin, await person("Queued later"));
    await merge(survivor, absorbed.contact);
    await withdraw(await evidence(card.id, survivor));
    expect(await erasure(survivor, plugin)).toMatchObject({ status: "queued" });
    await older();
    const restore = await archive(admin);
    await withdraw(await evidence(card.id, later.contact, "later"));
    await drain();
    await older();
    const replay = await rightsReplica();
    await restore();
    await replay();
    // The later erasure has no names. The queued one needs none: no merge can change meanwhile.
    expect(await erasure(later.contact, plugin)).toMatchObject({ reason: "merge_check" });
    expect(await erasure(survivor, plugin)).toMatchObject({ status: "done", reason: null });
    expect(await seen(absorbed)).toMatchObject({ record: GONE.record, file: 0, original: 0 });
  });

  it("names the contacts of a request that waits, for their shared documents", {
    timeout: 60000,
  }, async () => {
    const { plugin } = await install(archiveCard("com.example.waits"));
    const survivor = await person("Waits survivor");
    const absorbed = await holdings(plugin, await person("Waits absorbed"));
    const restore = await archive(admin);
    await merge(survivor, absorbed.contact);
    await share(absorbed);
    expect(await personRights(business, company, owner, survivor, "erase")).toMatchObject({
      review: true,
    });
    expect((await seen(absorbed)).shared).toBe(0);
    expect((await journal()).slice(-4).map(({ operation }) => operation)).toEqual([5, 10, 11, 11]);
    const replay = await rightsReplica();
    await restore();
    await share(absorbed);
    await replay();
    expect((await seen(absorbed)).shared).toBe(0);
  });

  it("gives an older journal the contacts that were merged when the erasure ended", {
    timeout: 60000,
  }, async () => {
    const { card, plugin } = await install(archiveCard("com.example.older"));
    const survivor = await person("Older survivor");
    const absorbed = await holdings(plugin, await person("Older absorbed"));
    await older();
    const restore = await archive(admin);
    await merge(survivor, absorbed.contact);
    await withdraw(await evidence(card.id, survivor));
    await drain();
    // The merges of today do not count.
    await separate(survivor, absorbed.contact);
    await older();
    expect(await names(plugin)).toBeNull();
    await drain();
    expect(await names(plugin)).toEqual([survivor, absorbed.contact].sort());
    const entries = (await journal()).length;
    await drain();
    expect((await journal()).length).toBe(entries);
    const replay = await rightsReplica();
    await restore();
    await replay();
    expect(await seen(absorbed)).toEqual({ ...GONE, shared: 1 });
    expect((await erasure(survivor, plugin))?.status).toBe("done");
  });

  it.each(["merge", "separation"] as const)(
    "does not name the contacts of an older erasure when a %s came between two of them",
    { timeout: 60000 },
    async (change) => {
      const { card, plugin } = await install(archiveCard(`com.example.between.${change}`));
      const survivor = await person("Between survivor");
      const absorbed = await holdings(plugin, await person("Between absorbed"));
      if (change === "separation") await merge(survivor, absorbed.contact);
      await withdraw(await evidence(card.id, survivor));
      await drain();
      if (change === "merge") await merge(survivor, absorbed.contact);
      else await separate(survivor, absorbed.contact);
      await withdraw(await evidence(card.id, survivor, "two"));
      await drain();
      expect(await names(plugin)).toEqual(
        change === "merge" ? [survivor, absorbed.contact].sort() : [survivor],
      );
      await older();
      await drain();
      expect(await names(plugin)).toBeNull();
    },
  );

  it.each(["erase", "keep"] as const)(
    "asks the owner to check the merges when an older journal names nobody: %s",
    { timeout: 60000 },
    async (decision) => {
      const { card, plugin } = await install(archiveCard(`com.example.check.${decision}`));
      const survivor = await holdings(plugin, await person("Check survivor"));
      const absorbed = await holdings(plugin, await person("Check absorbed"));
      await merge(survivor.contact, absorbed.contact);
      await share(survivor, absorbed);
      await older();
      const restore = await archive(admin);
      await withdraw(await evidence(card.id, survivor.contact));
      await drain();
      await older();
      const replay = await rightsReplica();
      await restore();
      await replay();
      await drain();
      expect(await seen(survivor)).toEqual(GONE);
      expect(await seen(absorbed)).toEqual(whole(absorbed));
      const waiting = (await erasure(survivor.contact, plugin))!;
      expect(waiting).toMatchObject({ status: "review", reason: "merge_check" });
      // Until the owner decides, nothing of the purpose opens for either contact.
      for (const contact of [survivor.contact, absorbed.contact])
        expect(await blocked(plugin, contact)).toEqual({ blocks: true, stops: true });
      expect(await names(plugin)).toBeNull();
      expect(
        (await openPurposeErasures(business, company, owner)).find(({ id }) => id === waiting.id),
      ).toMatchObject({ status: "review", reason: "merge_check" });
      // An update that erases less does not change what this erasure takes.
      await weaken(
        "update weft.plugins set manifest=jsonb_set(manifest,'{data,purposeErasure,records}',$2::jsonb) where id=$1",
        [plugin, JSON.stringify(WEAKER)],
      );
      expect(
        await decidePurposeErasure(business, company, owner, waiting.id, decision, "Not merged"),
      ).toBe(true);
      await drain();
      expect(await erasure(survivor.contact, plugin)).toMatchObject({ status: "done" });
      for (const contact of [survivor.contact, absorbed.contact])
        expect(await blocked(plugin, contact)).toEqual({ blocks: false, stops: false });
      if (decision === "keep") expect(await seen(absorbed)).toEqual(whole(absorbed));
      else {
        expect(await seen(absorbed)).toEqual(GONE);
        expect(await names(plugin)).toEqual([survivor.contact, absorbed.contact].sort());
      }
    },
  );
});

describe("the erasure of a whole person", () => {
  const STEPS = "archive.steps";
  // The card of the other tests, with a numbered series of the company type.
  function seriesCard(id: string) {
    const card = archiveCard(id, {
      records: [...COMPLETE, { resource: STEPS, purpose: "archive", erase: "record" }],
    });
    return {
      ...card,
      data: {
        ...card.data,
        adds: { ...card.data.adds, companyRecordTypes: [PROOF, STATE, STEPS] },
        grants: [
          ...card.data.grants,
          { resource: STEPS, op: "create", fields: ["record_key", "label", "value"] },
          { resource: STEPS, op: "read", fields: ["record_key", "label", "value", "version"] },
          { resource: STEPS, op: "link", fields: ["subject"] },
        ],
        companySchemas: { ...card.data.companySchemas, [STEPS]: { immutable: true } },
      },
    };
  }
  async function step(plugin: string, key: string, subjects: string[], value: unknown) {
    const id = (
      await admin.query<{ id: string }>(
        `insert into weft.plugin_company_records(company_id,plugin,resource,record_key,label,value)
         values ($1,$2,$3,$4,'Step',$5::jsonb) returning id`,
        [company, plugin, STEPS, key, JSON.stringify(value)],
      )
    ).rows[0]!.id;
    await link(id, subjects);
    return id;
  }
  // The tables with a row that holds one of these texts, also inside a file.
  async function traces(...texts: string[]) {
    const { rows: tables } = await admin.query<{ name: string }>(
      `select format('%I.%I',n.nspname,c.relname) as name from pg_class c
         join pg_namespace n on n.oid=c.relnamespace
        where c.relkind in ('r','m') and n.nspname like 'weft%' order by 1`,
    );
    expect(tables.length).toBeGreaterThan(100);
    const needles = texts.flatMap((text) => [
      text.toLowerCase(),
      Buffer.from(text).toString("hex"),
      Buffer.from(text.toLowerCase()).toString("hex"),
    ]);
    const found: string[] = [];
    for (const { name } of tables)
      if (
        (
          await admin.query(
            `select from ${name} t where exists(select from unnest($1::text[]) n
               where strpos(lower(to_jsonb(t)::text),n)>0) limit 1`,
            [needles],
          )
        ).rowCount
      )
        found.push(name);
    return found;
  }
  const erase = (subject: string, contacts?: number, operation: "erase" | "resolve" = "erase") =>
    personRights(business, company, owner, subject, operation, contacts);
  const reviews = async (subject: string) =>
    (await openPurposeErasures(business, company, owner))
      .filter((outcome) => outcome.subject_id === subject)
      .flatMap((outcome) => outcome.items.map((item) => ({ ...item, purpose: outcome.purpose })));
  const gone = async (subject: string) =>
    (
      await admin.query<{ gone: boolean }>(
        "select erased_at is not null as gone from weft.contacts where id=$1",
        [subject],
      )
    ).rows[0]?.gone;
  const operations = async (from: number) =>
    (
      await admin.query<{ operation: number }>(
        "select operation from weft.person_rights where company_id=$1 order by ordinal offset $2",
        [company, from],
      )
    ).rows.map(({ operation }) => operation);
  const journalLength = async () =>
    (await admin.query("select from weft.person_rights where company_id=$1", [company])).rowCount!;

  it("leaves nothing that identifies the person in any table, from the request to the closed answer", {
    timeout: 120000,
  }, async () => {
    const { card, plugin } = await install(seriesCard("com.example.wholecard"));
    const subject = await createContact(business, company, owner, {
      kind: "person",
      name: "Ermenegilda Quasimodo",
      siteId: await createSite(business, company, owner, "Site of the card"),
    });
    const partner = await person("Partner of the card");
    await relate(subject, partner);
    await admin.query(
      `insert into weft.contact_channels(company_id,contact_id,kind,value)
       values ($1,$2,'email','ermenegilda@quasimodo.test'),($1,$2,'phone','+390655501234')`,
      [company, subject],
    );
    expect(await ask(plugin, subject, "yes")).toBeTruthy();
    const mine = await evidence(
      card.id,
      subject,
      `whole-${subject}`,
      [subject],
      "Signed by the whole person",
    );
    // A personal document, of a purpose that the card does not name any more.
    await admin.query(
      `with t as (insert into weft.personal_document_templates(company_id,installation,body,digest)
         values ($1,$2,'style',sha256('style')) returning id)
       insert into weft.personal_documents(company_id,installation,contact,template,document,title,version,purpose,lang,content,person)
         select $1,$2,$3,id,'plan','{"en":"Plan"}','1.0.0','another','en','SECRET-DOCUMENT',$4 from t`,
      [company, plugin, subject, owner.id],
    );
    await data(plugin, subject, `visit-${subject}`, { weight: "SECRET-ALONE", model: "M" });
    const couple = await data(
      plugin,
      partner,
      "couple",
      {
        readings: [
          { person: subject, value: "SECRET-COUPLE" },
          { person: partner, value: "partner stays" },
        ],
      },
      { subjects: [subject, partner] },
    );
    await data(plugin, subject, "note", "SECRET-NOTE", { resource: NOTES });
    const both = await ownedSheet(
      plugin,
      subject,
      { leftWeight: "SECRET-SHEET", rightWeight: "partner sheet stays" },
      [
        { who: subject, purpose: "archive", fields: ["leftWeight"] },
        { who: partner, purpose: "archive", fields: ["rightWeight"] },
      ],
      { subjects: [subject, partner] },
    );
    await step(plugin, "lesson-1_001", [partner], "partner step stays");
    const second = await step(plugin, "lesson-1_002", [subject], "SECRET-STEP-002");
    await step(plugin, "lesson-1_003", [subject], "SECRET-STEP-003");
    const own = await step(plugin, `${subject}_001`, [subject], "SECRET-STEP-OWN");
    await admin.query(
      "insert into weft.plugin_counters(company_id,plugin_id,series,last_number) values ($1,$2,'steps',41)",
      [company, card.id],
    );
    await admin.query(
      `insert into weft.plugin_numbers(company_id,plugin_id,series,number,request_id,record_id,resource,record_key,actor)
       values ($1,$2,'steps',41,gen_random_uuid(),$3,$4,$5,$6),
         ($1,$2,'steps',40,gen_random_uuid(),$7,$4,'lesson-1_002',$6)`,
      [company, card.id, own, STEPS, `${subject}_001`, owner.id, second],
    );
    const joint = await step(plugin, "joint_001", [subject, partner], {
      text: "SECRET-JOINT",
      people: [subject, partner],
    });
    const texts = ["Quasimodo", "390655501234", "SECRET-", "Signed by the whole person"];
    expect((await traces(...texts)).length).toBeGreaterThan(5);
    expect(mine.key).toContain(subject);

    // The request: the card says enough for almost everything, and the rest waits for the owner.
    expect(await erase(subject)).toMatchObject({ review: true });
    expect(await gone(subject)).toBe(false);
    const waiting = await reviews(subject);
    expect(waiting.map(({ resource, reason }) => [resource, reason]).sort()).toEqual([
      [NOTES, "undeclared"],
      [STEPS, "shared"],
    ]);
    for (const { id } of waiting)
      expect(await decidePurposeItem(business, company, owner, id, "erase", null)).toBe(true);

    // The last decision closes the answer.
    expect(await gone(subject)).toBe(true);
    expect(await openPurposeErasures(business, company, owner)).not.toContainEqual(
      expect.objectContaining({ subject_id: subject }),
    );
    expect(await traces(...texts)).toEqual([]);
    // Only the ID that means nothing by itself: the empty contact, the rights journal, the audit,
    // which expires, the emptied relation and a context of a few minutes. No plugin data.
    expect(await traces(subject)).toEqual([
      "weft.action_attempts",
      "weft.audit_facts",
      "weft.contact_relations",
      "weft.contacts",
      "weft.person_rights",
      "weft.plugin_contexts",
      "weft.team_effects",
    ]);
    // The numbers stay used, without the key of the record.
    expect(
      (
        await admin.query(
          "select number::int as number,record_key from weft.plugin_numbers where record_id=any($1) order by 1",
          [[own, second]],
        )
      ).rows,
    ).toEqual([
      { number: 40, record_key: "—" },
      { number: 41, record_key: "—" },
    ]);
    // What belongs to the partner is still there.
    expect(await value(couple)).toMatchObject({
      readings: expect.arrayContaining([{ person: partner, value: "partner stays" }]),
    });
    expect((await sheetValues(both))?.values).toMatchObject({ rightWeight: "partner sheet stays" });
    expect(
      (
        await admin.query(
          "select record_key,value from weft.plugin_company_records where plugin=$1 and resource=$2",
          [plugin, STEPS],
        )
      ).rows,
    ).toEqual([{ record_key: "lesson-1_001", value: "partner step stays" }]);
    expect(joint).toBeTruthy();
  });

  it("closes the links of the documents with the person, and every link of a restored copy", {
    timeout: 60000,
  }, async () => {
    const { plugin } = await install(archiveCard("com.example.wholelink"));
    const [subject, other] = [await person("Link sample"), await person("Link other")];
    const documents: string[] = [];
    for (const who of [subject, other]) {
      const { rows } = await admin.query<{ id: string }>(
        `with t as (insert into weft.personal_document_templates(company_id,installation,body,digest)
           values ($1,$2,$3,sha256(convert_to($3,'UTF8'))) returning id)
         insert into weft.personal_documents(company_id,installation,contact,template,document,title,version,purpose,lang,content,person)
           select $1,$2,$4,id,'plan','{"en":"Plan"}','1.0.0','archive','en','text',$5 from t returning id`,
        [company, plugin, `style ${who}`, who, owner.id],
      );
      documents.push(rows[0]!.id);
      await admin.query(
        "insert into weft.personal_document_links(company_id,document,digest) values ($1,$2,sha256($3))",
        [company, rows[0]!.id, Buffer.from(who)],
      );
    }
    const left = async (table: string, column: string) =>
      (
        await admin.query<{ id: string }>(
          `select ${column} as id from weft.${table} where ${column}=any($1)`,
          [documents],
        )
      ).rows.map(({ id }) => id);
    const links = () => left("personal_document_links", "document");
    const restore = await archive(admin);
    expect(await erase(subject)).toMatchObject({ review: false });
    expect(await links()).toEqual([documents[1]]);
    const replay = await rightsReplica();
    await restore();
    expect(await links()).toHaveLength(2);
    await replay();
    // The other person keeps the document. Nobody knows whether that link was closed meanwhile.
    expect(await left("personal_documents", "id")).toEqual([documents[1]]);
    expect(await links()).toEqual([]);
  });

  it("takes the notices of a contact that a colleague took, also in a restored copy", {
    timeout: 60000,
  }, async () => {
    const siteId = await createSite(business, company, owner, "Site of the notices");
    const roles = await readRoles(business, company, owner);
    const team: WebActor[] = [];
    for (const [name, role] of [
      ["Giulia", "sales"],
      ["Paola", "owner"],
    ] as const) {
      const id = await createPerson(
        business,
        company,
        owner,
        { name, email: `${name.toLowerCase()}@notices.example.test` },
        async () => "hash-of-a-fixture-password",
      );
      await setPersonRoles(business, company, owner, id, [
        roles.find(({ readyKey }) => readyKey === role)!.id,
      ]);
      await setPersonSites(business, company, owner, id, [siteId]);
      team.push({
        kind: "user",
        id,
        credential: { kind: "web", session: await openFullSession(db, id) },
      });
    }
    const subject = await createContact(business, company, team[0]!, {
      kind: "person",
      name: "Notice sample",
      siteId,
    });
    await admin.query(
      "insert into weft.contact_channels(company_id,contact_id,kind,value) values ($1,$2,'phone','+390655507788')",
      [company, subject],
    );
    const probe = { name: "", phone: "+390655507788" };
    const offer = await readContactTake(business, company, owner, probe);
    if (offer?.state !== "ready") throw new Error("no offer");
    expect(
      await takeContact(business, company, owner, probe, { seen: takeMarks(offer), family: false }),
    ).toMatchObject({ state: "taken" });
    const notices = async () =>
      (
        await admin.query<{ kind: string }>(
          "select kind from weft.notifications where subject_id=$1 order by kind",
          [subject],
        )
      ).rows.map(({ kind }) => kind);
    expect(await notices()).toEqual(["contact_taken", "contact_taken_team"]);
    const restore = await archive(admin);
    expect(await erase(subject)).toMatchObject({ review: false });
    expect(await notices()).toEqual([]);
    const replay = await rightsReplica();
    await restore();
    expect(await notices()).toHaveLength(2);
    await replay();
    expect(await gone(subject)).toBe(true);
    expect(await notices()).toEqual([]);
  });

  it("erases the two people of a relation one after the other", { timeout: 60000 }, async () => {
    const { plugin } = await install(archiveCard("com.example.wholepair"));
    const pair = [await person("Pair first"), await person("Pair second")] as const;
    await relate(...pair);
    for (const who of pair) await data(plugin, who, `pair-${who}`, { weight: 1, model: "M" });
    for (const who of pair) {
      await erase(who);
      for (const { id } of await reviews(who))
        expect(await decidePurposeItem(business, company, owner, id, "erase", null)).toBe(true);
      expect(await gone(who)).toBe(true);
    }
  });

  it("erases every merged contact or none, when the owner has confirmed how many they are", {
    timeout: 60000,
  }, async () => {
    const { plugin } = await install(archiveCard("com.example.wholetree"));
    const survivor = await person("Whole survivor");
    const absorbed = await person("Whole absorbed");
    const older = await person("Whole older");
    const kept: string[] = [];
    for (const who of [survivor, absorbed, older])
      kept.push(await data(plugin, who, `tree-${who}`, { weight: 1 }));
    await mergeContacts(business, company, owner, absorbed, older);
    await mergeContacts(business, company, owner, survivor, absorbed);
    expect(await personRights(business, company, owner, survivor, "check")).toMatchObject({
      contacts: 3,
    });
    // One contact confirmed of three: the request is recorded, and nothing goes.
    expect(await erase(survivor)).toMatchObject({ review: true });
    expect(await openRights(business, company, owner)).toContainEqual(
      expect.objectContaining({ subject_id: survivor, contacts: 3 }),
    );
    for (const id of kept) expect(await value(id)).toEqual({ weight: 1 });
    const from = await journalLength();
    expect(await erase(survivor, 3, "resolve")).toMatchObject({ review: false });
    for (const who of [survivor, absorbed, older]) expect(await gone(who)).toBe(true);
    const names = [10, 11, 11, 11];
    expect(await operations(from)).toEqual([8, 7, ...names, 1, ...names, 1, ...names, 1, ...names]);
  });

  it("keeps what the owner keeps with a reason, and erases it later", {
    timeout: 120000,
  }, async () => {
    const { plugin } = await install(archiveCard("com.example.wholekept"));
    const subject = await person("Whole kept");
    const note = await data(plugin, subject, "kept", "KEPT-NOTE", { resource: NOTES });
    expect(await erase(subject)).toMatchObject({ review: true });
    const [item] = await reviews(subject);
    expect(await decidePurposeItem(business, company, owner, item!.id, "keep", null)).toBe(false);
    expect(
      await decidePurposeItem(business, company, owner, item!.id, "keep", "Law", "2030-01-31"),
    ).toBe(true);
    expect(await gone(subject)).toBe(true);
    expect(await value(note)).toBe("KEPT-NOTE");
    expect(await reviews(subject)).toEqual([
      expect.objectContaining({ outcome: "kept", note: "Law", remind: "2030-01-31" }),
    ]);
    // Who decided, and when. The name stays when that person is no longer active.
    expect(item!.decided).toBeNull();
    const [mine] = await reviews(subject);
    expect(mine?.decided?.by).toBe("Marco");
    expect(Math.abs(Date.now() - Date.parse(mine?.decided?.at ?? ""))).toBeLessThan(60_000);
    const left = await salesUser();
    await admin.query("update weft_auth.users set deactivated_at=now() where id=$1", [left]);
    await admin.query("update weft.purpose_erasure_items set decided_by=$2 where id=$1", [
      item!.id,
      left,
    ]);
    expect((await reviews(subject))[0]?.decided).toEqual({
      by: "Sales sample",
      at: mine?.decided?.at,
    });
    expect(await decidePurposeItem(business, company, owner, item!.id, "erase", null)).toBe(true);
    expect(await reviews(subject)).toEqual([]);
    expect(await traces("KEPT-NOTE")).toEqual([]);
  });

  it("saves the decision without the day on a database that has no function for it", {
    timeout: 60000,
  }, async () => {
    const { plugin } = await install(archiveCard("com.example.wholeundated"));
    const subject = await person("Whole undated");
    await data(plugin, subject, "undated", "UNDATED-NOTE", { resource: NOTES });
    expect(await erase(subject)).toMatchObject({ review: true });
    const [item] = await reviews(subject);
    const decide = (note: string | null) =>
      decidePurposeItem(business, company, owner, item!.id, "keep", note, "2030-01-31");
    await admin.query("alter function weft.remind_purpose_item(uuid,date) rename to remind_later");
    try {
      // A refused decision stays refused: only a saved one can lack its day.
      expect(await decide(null)).toBe(false);
      expect(await decide("Law")).toBe("undated");
    } finally {
      await admin.query(
        "alter function weft.remind_later(uuid,date) rename to remind_purpose_item",
      );
    }
    expect(await gone(subject)).toBe(true);
    expect(await reviews(subject)).toEqual([
      expect.objectContaining({ outcome: "kept", note: "Law", remind: null }),
    ]);
  });

  it("keeps the data of a removed plugin past its retention while one record waits", {
    timeout: 60000,
  }, async () => {
    const { card, plugin } = await install(archiveCard("com.example.wholegone"));
    const { card: free, plugin: expired } = await install(archiveCard("com.example.wholefree"));
    const subject = await person("Whole removed");
    const note = await data(plugin, subject, "waits", "WAITING-NOTE", { resource: NOTES });
    expect(await erase(subject)).toMatchObject({ review: true });
    for (const id of [card.id, free.id])
      expect(await changePlugin(business, company, owner, "uninstall", id)).toEqual({
        answer: "uninstalled",
      });
    await admin.query(
      "update weft.plugins set retain_until=statement_timestamp()-interval '1 second' where id=any($1)",
      [[plugin, expired]],
    );
    const left = async () =>
      (await admin.query("select id from weft.plugins where id=any($1)", [[plugin, expired]])).rows;
    // The one that waits does not stop the others.
    expect(await sweepPlugins(jobs, company)).toBe(1);
    expect(await left()).toEqual([{ id: plugin }]);
    expect(await value(note)).toBeDefined();
    const [item] = await reviews(subject);
    expect(await decidePurposeItem(business, company, owner, item!.id, "erase", null)).toBe(true);
    expect(await gone(subject)).toBe(true);
    expect(await sweepPlugins(jobs, company)).toBe(1);
    expect(await left()).toEqual([]);
  });

  it("lets the job end a request with many records", { timeout: 120000 }, async () => {
    const { plugin } = await install(archiveCard("com.example.wholemany"));
    const subject = await person("Whole many");
    await admin.query(
      `insert into weft.plugin_data(company_id,plugin,resource,record_key,label,value,contact_id)
       select $1,$2,$3,'many-'||n,'Sample','{"weight":1}',$4 from generate_series(1,150) n`,
      [company, plugin, BODY, subject],
    );
    expect(await erase(subject)).toMatchObject({ review: true, progress: true });
    expect(await gone(subject)).toBe(false);
    await drain();
    expect(await gone(subject)).toBe(true);
  });

  it("asks the owner first when a document of another kind holds the person", {
    timeout: 60000,
  }, async () => {
    const { plugin } = await install(archiveCard("com.example.wholeheld"));
    const subject = await person("Whole held");
    const body = await data(plugin, subject, "held", { weight: 1 });
    await admin.query("set session_replication_role = replica");
    await admin.query(
      `insert into weft.after_sales(company_id,id,site_id,contact_id,kind,detail,state,history)
       select $1,gen_random_uuid(),site_id,$2,'ticket','Open ticket','open','[]'::jsonb
       from weft.contacts where company_id=$1 and id=$2`,
      [company, subject],
    );
    await admin.query("set session_replication_role = origin");
    expect(await erase(subject)).toEqual({ review: true });
    expect(await value(body)).toEqual({ weight: 1 });
    expect(await reviews(subject)).toEqual([]);
  });

  it.each(["before the merge", "after the merge", "before a separation"] as const)(
    "replays the erasure of the person on a copy from %s",
    { timeout: 90000 },
    async (moment) => {
      const { plugin } = await install(
        archiveCard(`com.example.wholecopy.${moment.replaceAll(" ", "")}`),
      );
      const [survivor, absorbed, separated] = [
        await person("Copy survivor"),
        await person("Copy absorbed"),
        await person("Copy separated"),
      ];
      const ids = [
        await data(plugin, survivor, "one", { weight: 1 }),
        await data(plugin, absorbed, "two", { weight: 1 }),
      ];
      const theirs = await data(plugin, separated, "three", { weight: 1 });
      const merge = (who: string) => mergeContacts(business, company, owner, survivor, who);
      const separate = () => unmergeContacts(business, company, owner, survivor, separated);
      if (moment !== "before the merge") await merge(absorbed);
      if (moment === "before a separation") await merge(separated);
      const restore = await archive(admin);
      if (moment === "before the merge") await merge(absorbed);
      if (moment === "before a separation") await separate();
      expect(await erase(survivor, 2)).toMatchObject({ review: false });
      const replay = await rightsReplica();
      await restore();
      expect(await gone(survivor)).toBe(false);
      await replay();
      expect(await gone(absorbed)).toBe(true);
      for (const id of ids) expect(await value(id)).not.toMatchObject({ weight: 1 });
      if (moment === "before a separation") {
        // The copy still joins somebody whom the journal does not name: nobody disappears under
        // an erased contact. The owner separates them again, then completes the erasure.
        expect(await gone(survivor)).toBe(false);
        expect(await openRights(business, company, owner)).toContainEqual(
          expect.objectContaining({ subject_id: survivor, erasure: true }),
        );
        await separate();
        expect(await erase(survivor, 2, "resolve")).toMatchObject({ review: false });
      }
      expect(await gone(survivor)).toBe(true);
      expect(await gone(separated)).toBe(false);
      expect(await value(theirs)).toEqual({ weight: 1 });
    },
  );
});
