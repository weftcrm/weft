// SPDX-License-Identifier: AGPL-3.0-only
// The receipts of an erased person (0199). A receipt keeps a digest of the whole imported row: it
// goes with the person, the source key stays, and the same package imported again answers conflict.
//
// The database starts at 0198 with the package of eight people, three of them erased there, and is
// upgraded. Only invented people of "Bottega Esempio" appear, at example.test.
import { createHash, randomUUID } from "node:crypto";
import { inspect } from "node:util";
import type pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { loadShippedMigrations, migrate } from "../../src/admin.ts";
import {
  AFTER_SALES,
  BUSINESS_ROLE,
  changeContactPhone,
  closeImportSession,
  createOwner,
  createSite,
  decidePurposeItem,
  ImportInputError,
  ImportVersionError,
  importAfterSales,
  importAgenda,
  importAsset,
  importContact,
  importContactBatch,
  importConversation,
  importConversationSequence,
  importPayment,
  importSalesRevision,
  importStatusChange,
  importSubjectRecord,
  installOfficialPlugin,
  installPlugin,
  issueInstallCode,
  MIGRATOR_ROLE,
  openImportSession,
  personRights,
  RUNTIME_ROLE,
  readContactStatuses,
  readImportReceipt,
  readImportResumePoint,
  setPersonSites,
  VENDITE_ID,
  withCompany,
} from "../../src/index.ts";
import * as gate from "../../src/plugin-runner/gate.ts";
import { type RightsReplica, replayRights, replicateRights } from "../../src/restore.ts";
import { coreStores } from "../../src/rights.ts";
import {
  createTestDatabase,
  openFullSession,
  sampleConsentCard,
  sampleSalesRevision,
  type TestDatabase,
  type WebActor,
} from "../../src/testing.ts";

const COMPANY = randomUUID();
const NONE = "00".repeat(32);
let database: TestDatabase;
let business: pg.Pool;
let migrator: pg.Pool;
let admin: pg.Client;
let owner: WebActor;
let site = "";
let statuses: string[] = [];
let barrier: { mockRestore(): void } | undefined;
let open: { kind: string; session: Awaited<ReturnType<typeof openImportSession>> } | undefined;
let next = 0;

type Values = Record<string, unknown>;
interface Row {
  adapter: string;
  key: string;
  values: Values;
}
interface Person {
  id: string;
  rows: Row[];
}
/** Each person has one row of every kind. The early ones are erased before the update. */
const people: Record<
  "early" | "earlyKept" | "earlySold" | "late" | "lateKept" | "lateSold" | "restored" | "live",
  Person
> = {
  early: { id: "", rows: [] },
  earlyKept: { id: "", rows: [] },
  earlySold: { id: "", rows: [] },
  late: { id: "", rows: [] },
  lateKept: { id: "", rows: [] },
  lateSold: { id: "", rows: [] },
  restored: { id: "", rows: [] },
  live: { id: "", rows: [] },
};

const sql = async <R extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await admin.query<R>(text, values)).rows;

/** A company has one open import at a time, so another kind of rows closes the last one. */
async function session(kind: string) {
  if (open?.kind !== kind) {
    if (open) await closeImportSession(business, COMPANY, owner, open.session, "completed");
    const input = { source: "old", adapterKind: kind, batchKey: randomUUID() };
    open = { kind, session: await openImportSession(business, COMPANY, owner, input) };
  }
  return open.session;
}

async function bring({ adapter, key, values }: Row, changed: Values = {}) {
  const [kind = "", what] = adapter.split("/");
  const write = {
    contacts: importContact,
    subject_records: importSubjectRecord,
    timeline: what === "activity" ? importAgenda : importStatusChange,
    private_assets: importAsset,
    conversations: importConversation,
    conversation_sequences: importConversationSequence,
    sales: importSalesRevision,
    payments: importPayment,
    after_sales: importAfterSales,
  }[kind] as (...args: unknown[]) => Promise<{ outcome: string; targetId?: string }>;
  const row = { sourceTable: "rows", sourceKey: key, ...values, ...changed };
  return write(business, COMPANY, owner, await session(kind), row);
}

/** Imports one row of each kind for a person whose sale is an order, or a quote when it can go at once. */
async function load(person: Person, name: string, sale: "order" | "quote") {
  next += 1;
  const at = "2020-01-02T08:00:00.000Z";
  const add = async (adapter: string, values: Values) => {
    const row = { adapter, key: `${name}-${adapter}`, values };
    const answer = await bring(row);
    if (answer.outcome !== "applied") throw new Error(`${adapter}: ${answer.outcome}`);
    person.rows.push(row);
    return answer.targetId as string;
  };
  const by = { authorId: owner.id, createdAt: at };
  person.id = await add("contacts", {
    kind: "person",
    name,
    email: `${name.toLowerCase()}@example.test`,
    phone: `+39 02 0000 01${String(next).padStart(2, "0")}`,
    siteId: site,
    assigneeId: owner.id,
    createdById: owner.id,
    createdAt: at,
  });
  const contactId = person.id;
  const policy = (origin: string) => ({ subjects: [contactId], origin, label: "operational" });
  await add("subject_records", {
    ...by,
    kind: "note",
    contactId,
    body: `Note of ${name}`,
    policy: policy("note"),
  });
  await add("timeline/activity", {
    ...by,
    kind: "activity",
    contactId,
    activityKind: "task",
    title: `Task of ${name}`,
    assignee: owner.id,
    completed: true,
    startsAt: at,
    timeZone: "Europe/Rome",
    policy: policy("activity"),
  });
  await add("timeline/status", {
    ...by,
    kind: "status_change",
    contactId,
    fromStatus: statuses[0],
    toStatus: statuses[1],
  });
  const original = (text: string) => {
    const bytes = Buffer.from(text);
    return {
      ...by,
      subjects: [contactId],
      purpose: "operational",
      mediaType: "application/pdf",
      displayName: `${name}.pdf`,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      bytes,
    };
  };
  await add("private_assets", original(`Original of ${name}`));
  const message = {
    channelKind: "whatsapp_web",
    lineKey: "old_line",
    direction: "inbound",
    peerName: name,
    sentAt: at,
  };
  await add("conversations", {
    ...message,
    contactId,
    externalId: `m-${name}`,
    externalThreadId: `t-${name}`,
    body: `Message of ${name}`,
    attachments: [
      { sourceTable: "files", sourceKey: `${name}-file`, ...original(`File of ${name}`) },
    ],
  });
  await add("conversation_sequences", {
    sequenceSlug: "old-follow-up",
    sequenceName: "Old follow-up",
    channelKind: "whatsapp_web",
    lineKey: "old_line",
    steps: [{ stepOrder: 1, delayMinutes: 0, body: "Hello" }],
    contactId,
    authorId: owner.id,
    enrolledAt: at,
  });
  const base = sampleSalesRevision(owner.id, [contactId]);
  const revision = await add("sales", {
    ...base,
    kind: sale,
    sequence: next,
    document: { ...base.document, number: `OLD-${next}` },
  });
  if (sale === "order") {
    await add("payments", {
      ...by,
      kind: "receipt",
      revision,
      amount: "1102",
      means: "card",
      account: null,
      paidOn: "2020-01-02",
    });
    await add("after_sales", {
      site,
      contact: contactId,
      order: revision,
      kind: "ticket",
      detail: `Case of ${name}`,
      history: [{ author: owner.id, at, state: "resolved" }],
    });
  }
}

/** Erases a person. A closed order waits for a decision first: `keep` or `erase`. */
async function erase(person: Person, decision?: "keep" | "erase") {
  const answer = await personRights(business, COMPANY, owner, person.id, "erase");
  if (decision) {
    const [item] = await sql<{ id: string }>(
      `select i.id from weft.purpose_erasure_items i join weft.purpose_erasures e on e.id=i.erasure_id
        where e.subject_id=$1 and i.kind='imported_sale'`,
      [person.id],
    );
    const reason = decision === "keep" ? "Kept for the accounts" : null;
    const day = decision === "keep" ? "2036-12-31" : undefined;
    expect(
      await decidePurposeItem(business, COMPANY, owner, item?.id ?? "", decision, reason, day),
    ).toBe(true);
  } else expect(answer).toEqual({ review: false });
  expect(
    await sql("select name,erased_at is not null as erased from weft.contacts where id=$1", [
      person.id,
    ]),
  ).toEqual([{ name: "—", erased: true }]);
}

/** The kinds of the receipts of a person with a digest, and of those without. */
async function digests(person: Person) {
  const name = person.rows[0]?.key.split("-")[0];
  const rows = await sql<{ target_kind: string; hex: string }>(
    `select target_kind,encode(fingerprint,'hex') as hex from weft.import_records
      where source_key like $1||'-%' order by target_kind`,
    [name],
  );
  return {
    kept: rows.filter((row) => row.hex !== NONE).map((row) => row.target_kind),
    gone: rows.filter((row) => row.hex === NONE).map((row) => row.target_kind),
  };
}
const WITH_QUOTE = [
  "activity",
  "asset",
  "asset",
  "contact",
  "conversation_message",
  "conversation_sequence_enrollment",
  "note",
  "sales_revision",
  "status_change",
];
const WITH_ORDER = [...WITH_QUOTE, "after_sales", "payment_event"].sort();

const records = { untouched: "", changed: "", company: "", shared: "", unnamed: "" };
/** Imported messages whose whole text is the dash that an erasure leaves, and nobody erased them. */
const dashes: Row[] = [];
/** Imported messages that an erasure of one purpose emptied, or holds until the owner decides. */
const emptied = { erased: "", held: "" };
/** A message without a contact, as the package gives it. */
const unnamed: Row = {
  adapter: "conversations",
  key: "unnamed",
  values: {
    channelKind: "whatsapp_web",
    lineKey: "old_line",
    direction: "inbound",
    peerName: "Carla",
    externalId: "m-unnamed",
    externalThreadId: "t-unnamed",
    body: "It is Carla",
    sentAt: "2020-01-02T08:00:00.000Z",
  },
};
/** What an erasure of one purpose leaves on a message, as the version before wrote it. */
async function emptyForPurpose(id: string, outcome: "erased" | "review") {
  const item = randomUUID();
  await sql(
    `update weft.conversation_messages set body='—',external_id=case when $2 then external_id end where id=$1`,
    [id, outcome === "review"],
  );
  await sql(
    `insert into weft.purpose_erasure_items(company_id,id,erasure_id,kind,record_id,outcome)
       values($1,$2,$3,'message',$4,$5)`,
    [COMPANY, item, randomUUID(), id, outcome],
  );
  if (outcome === "review")
    await sql(
      `insert into weft.purpose_holds(company_id,item_id,record_id,position,path,value)
         values($1,$2,$3,1,'{body}','"Held text"')`,
      [COMPANY, item, id],
    );
}
/** An imported plugin record, of a living person or of the company, as the version before left it. */
async function pluginRecord(version: number, scoped: boolean) {
  const id = randomUUID();
  await sql(
    `insert into weft.import_records(company_id,session_id,source,source_table,source_key,transform_version,
        fingerprint,target_kind,target_id,outcome)
       select company_id,session_id,source,'plugin',$1::text,1,sha256('row'),'plugin',$1::text::uuid,'applied'
         from weft.import_records limit 1`,
    [id],
  );
  await sql(
    `insert into weft.plugin_company_records(company_id,id,plugin,resource,record_key,label,value,version,company_scoped)
       select $1,$2::text::uuid,id,'example.item',$2::text,'Example','{}',$3,$4 from weft.plugins where plugin_id=$5`,
    [COMPANY, id, version, scoped, VENDITE_ID],
  );
  if (!scoped)
    await sql(
      `insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
         values($1,'plugin',$2,$3,'plugin','operational',false)`,
      [COMPANY, id, people.live.id],
    );
  return id;
}
const forgotten = async (target: string) =>
  (
    await sql<{ gone: boolean }>(
      "select encode(fingerprint,'hex')=$2 as gone from weft.import_records where target_id=$1",
      [target, NONE],
    )
  )[0]?.gone;

const counts = () =>
  sql(`select (select count(*) from weft.contacts)::int contacts,
    (select count(*) from weft.contact_channels)::int channels,
    (select count(*) from weft.notes)::int notes,(select count(*) from weft.activities)::int activities,
    (select count(*) from weft.private_assets)::int originals,
    (select count(*) from weft.conversation_messages where body<>'—')::int messages,
    (select count(*) from weft.sales_revisions)::int sales,
    (select count(*) from weft.payment_events)::int payments,
    (select count(*) from weft.import_records)::int receipts`);
/** Imports the package of a person again. */
async function again(person: Person) {
  const before = await counts();
  const answers = new Set<string>();
  for (const row of person.rows) answers.add((await bring(row)).outcome);
  expect(await counts()).toEqual(before);
  return [...answers];
}

beforeAll(async () => {
  database = await createTestDatabase({ migrate: false });
  business = database.pool(BUSINESS_ROLE);
  migrator = database.pool(MIGRATOR_ROLE);
  admin = await database.connect("admin");
  await sql("select set_config('weft.company_id',$1,false)", [COMPANY]);
  const runtime = database.pool(RUNTIME_ROLE);
  const client = await database.connect(MIGRATOR_ROLE);
  const shipped = await loadShippedMigrations();
  await migrate(client, shipped, 198);
  await withCompany(runtime, COMPANY, (c) =>
    c.query("insert into weft.companies(id,name) values($1,'Bottega Esempio')", [COMPANY]),
  );
  const id = await createOwner(
    runtime,
    COMPANY,
    {
      code: await issueInstallCode(runtime, COMPANY),
      name: "Paolo",
      email: "paolo@example.test",
    },
    async () => "scrypt:test-only-hash",
  );
  const token = await openFullSession(database, id);
  owner = { kind: "user", id, credential: { kind: "web", session: token } };
  site = await createSite(business, COMPANY, owner, "Milano");
  await setPersonSites(business, COMPANY, owner, id, [site]);
  statuses = (await readContactStatuses(business, COMPANY, owner)).map((status) => status.id);
  barrier = vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  for (const plugin of ["com.weft.tax-it", VENDITE_ID, AFTER_SALES])
    await installOfficialPlugin(business, COMPANY, owner, plugin);
  await load(people.early, "Ada", "quote");
  await load(people.earlyKept, "Bruno", "order");
  await load(people.earlySold, "Gino", "order");
  await load(people.late, "Carla", "quote");
  await load(people.lateKept, "Dario", "order");
  await load(people.lateSold, "Ilaria", "order");
  await load(people.restored, "Elsa", "quote");
  await load(people.live, "Fabio", "order");

  records.unnamed = (await bring(unnamed)).targetId as string;
  const text = (key: string, values: Values): Row => ({
    adapter: "conversations",
    key,
    values: { ...unnamed.values, externalId: `m-${key}`, externalThreadId: `t-${key}`, ...values },
  });
  dashes.push(
    text("dash", { body: "—" }),
    text("dash-bare", { body: "—", externalId: undefined, externalThreadId: undefined }),
    text("dash-closed", { body: "—", externalId: undefined, threadState: "closed" }),
    text("dash-live", { body: "—", contactId: people.live.id }),
    text("dash-spared", { body: "—" }),
  );
  for (const row of dashes) expect((await bring(row)).outcome).toBe("applied");
  emptied.erased = (await bring(text("purpose-erased", {}))).targetId as string;
  emptied.held = (await bring(text("purpose-held", {}))).targetId as string;
  const base = sampleSalesRevision(owner.id, [people.live.id]);
  const shared = { ...base, sequence: 900, document: { ...base.document, number: "OLD-900" } };
  records.shared = (await bring({ adapter: "sales", key: "shared", values: { ...shared } }))
    .targetId as string;

  await erase(people.early);
  await erase(people.earlyKept, "keep");
  await erase(people.earlySold, "erase");
  // Before the update every digest stays, also of what is not there any more.
  expect((await digests(people.early)).kept).toEqual(WITH_QUOTE);
  expect((await digests(people.earlyKept)).kept).toEqual(WITH_ORDER);
  expect((await digests(people.earlySold)).kept).toEqual(WITH_ORDER);
  // Rows of the version before, written without its triggers, which ask who writes them.
  await sql("set session_replication_role=replica");
  // Somebody deleted the task of a living contact.
  await sql("delete from weft.activities where contact_id=$1", [people.live.id]);
  // The link of an erased person goes, and the document still names them.
  await sql(
    `update weft.sales_revisions set payload=jsonb_set(payload,'{subjects}',payload->'subjects'||to_jsonb($2::text))
      where id=$1`,
    [records.shared, people.early.id],
  );
  // An erasure leaves a message of somebody else as it is, also in the conversation of the person.
  await sql(
    `update weft.conversation_threads set contact_id=$1
      where id=(select thread_id from weft.conversation_messages where external_id='m-dash-spared')`,
    [people.early.id],
  );
  await emptyForPurpose(emptied.erased, "erased");
  await emptyForPurpose(emptied.held, "review");
  records.untouched = await pluginRecord(1, false);
  // The parts of an erased person can be gone from this one: only its version says that it changed.
  records.changed = await pluginRecord(2, false);
  records.company = await pluginRecord(2, true);
  await sql("set session_replication_role=origin");
  await migrate(client, shipped, 199);
}, 120_000);

afterAll(async () => {
  barrier?.mockRestore();
  await database?.drop();
});

it("clears the digests of who was erased before the update, and of nobody else", async () => {
  expect(await digests(people.early)).toEqual({ kept: [], gone: WITH_QUOTE });
  expect(await digests(people.earlyKept)).toEqual({ kept: [], gone: WITH_ORDER });
  expect(await digests(people.late)).toEqual({ kept: WITH_QUOTE, gone: [] });
  expect(await digests(people.live)).toEqual({ kept: WITH_ORDER, gone: [] });
  expect(await digests(people.earlySold)).toEqual({ kept: [], gone: WITH_ORDER });
  expect(await forgotten(records.untouched)).toBe(false);
  expect(await forgotten(records.changed)).toBe(true);
  expect(await forgotten(records.company)).toBe(false);
  expect(await forgotten(records.shared)).toBe(true);
  expect(await forgotten(records.unnamed)).toBe(false);
  for (const person of [people.early, people.earlyKept, people.earlySold])
    expect(await again(person)).toEqual(["conflict"]);
});

it("takes a message for an erased one only by what an erasure leaves, not by its text", async () => {
  for (const row of dashes)
    expect([row.key, (await bring(row)).outcome]).toEqual([row.key, "skipped"]);
  expect(await forgotten(emptied.erased)).toBe(true);
  expect(await forgotten(emptied.held)).toBe(true);
});

it("clears the digest of a plugin record that the erasure of a person inside its value cuts", async () => {
  const sample = sampleConsentCard();
  const [BODY, SHARED] = ["courses.body", "courses.shared"];
  const parts = [{ path: "readings[].value", owner: "readings[].person" }];
  const erasure = (resource: string) => ({
    resource,
    purpose: "suggestions",
    erase: "parts",
    parts,
  });
  const whole = (resource: string) => ({ resource, purpose: "suggestions", erase: "record" });
  const create = (resource: string) => ({
    resource,
    op: "create",
    fields: ["record_key", "label", "value"],
  });
  const card = {
    ...sample,
    data: {
      ...sample.data,
      adds: {
        recordTypes: [BODY],
        companyRecordTypes: [...sample.data.adds.companyRecordTypes, SHARED],
      },
      grants: [...sample.data.grants, create(BODY), create(SHARED)],
      purposeErasure: {
        version: 1,
        records: [whole("courses.proof"), whole("courses.state"), erasure(BODY), erasure(SHARED)],
      },
    },
  };
  expect(await installPlugin(business, COMPANY, owner, JSON.stringify(card))).toEqual({
    answer: "installed",
  });
  const contact = async (key: string) =>
    (
      await bring({
        adapter: "contacts",
        key,
        values: {
          kind: "person",
          name: `Lettura ${key}`,
          siteId: site,
          assigneeId: owner.id,
          createdById: owner.id,
        },
      })
    ).targetId as string;
  const [holder, inside] = [await contact("holder"), await contact("inside")];
  // Only the holder is linked. The other person is in the value alone.
  const row = (resource: string, key: string, person: string): Row => ({
    adapter: "subject_records",
    key,
    values: {
      kind: "plugin",
      pluginId: card.id,
      resource,
      recordKey: key,
      label: "Letture",
      value: {
        readings: [
          { person: holder, value: 60 },
          { person, value: 80 },
        ],
      },
      contactId: holder,
      policy: { subjects: [holder] },
      authorId: owner.id,
      createdAt: "2020-01-02T08:00:00.000Z",
    },
  });
  const cut = [row(BODY, "body", inside), row(SHARED, "shared-body", inside)];
  const other = row(BODY, "other", people.live.id);
  const targets: string[] = [];
  for (const item of [...cut, other]) targets.push((await bring(item)).targetId as string);
  expect(await personRights(business, COMPANY, owner, inside, "erase")).toEqual({ review: false });
  const values = await sql<{ value: unknown }>(
    `select value from weft.plugin_data where id=any($1) and record_key<>'other'
      union all select value from weft.plugin_company_records where id=any($1)`,
    [targets],
  );
  const gone = { person: "00000000-0000-0000-0000-000000000000" };
  const left = { value: { readings: [{ person: holder, value: 60 }, gone] } };
  expect(values).toEqual([left, left]);
  for (const item of cut)
    expect([item.key, (await bring(item)).outcome]).toEqual([item.key, "conflict"]);
  expect(await Promise.all(targets.map(forgotten))).toEqual([true, true, false]);
  expect((await bring(other)).outcome).toBe("skipped");
});

it("refuses a source key that says who the person is, and writes nothing", async () => {
  const before = await counts();
  const contact = {
    kind: "person",
    name: "Nino Prova",
    email: "nino@example.test",
    phone: "+39 02 0000 0177",
    siteId: site,
    assigneeId: owner.id,
    createdById: owner.id,
  };
  const { contactId: _, ...message } = { contactId: "", ...unnamed.values, externalId: "m-key" };
  const peer = { ...message, peerName: "Nino Prova", peerPhone: "+39 02 0000 0177" };
  const refused: Row[] = [
    ...[
      "nino@example.test",
      "row:Other@Example.test",
      "sonda@archivio.x",
      "0039 0200000177",
      "prova,  NINO",
    ].map((key) => ({ adapter: "contacts", key, values: contact })),
    ...["nino@example.test", "+390200000177", "nino prova"].map((key) => ({
      adapter: "conversations",
      key,
      values: peer,
    })),
    { adapter: "contacts", key: "24731", values: { ...contact, phone: "24 731" } },
    { adapter: "contacts", key: "0039 21", values: { ...contact, phone: "+39 21" } },
    { adapter: "conversations", key: "24731", values: { ...peer, peerPhone: "24 731" } },
  ];
  for (const row of refused) {
    const error = await bring(row).then(
      () => undefined,
      (caught: Error) => caught,
    );
    expect([row.key, error?.message]).toEqual([
      row.key,
      expect.stringMatching(/^invalid import input \(sourceKey\): /),
    ]);
    // The refusal goes to the log of a script: it does not say the value again.
    expect(error?.message).not.toContain(row.key);
  }
  expect(await counts()).toEqual(before);
});

it("names the table and the place of a refused row, keeps the rows before it and resumes", async () => {
  const batch = ["one", "two@example.test", "three", "four"].map((key, index) => ({
    sourceTable: "batch",
    sourceKey: key,
    kind: "person" as const,
    name: `Batch ${key.slice(0, 3)}`,
    email: `batch${index}@example.test`,
    siteId: site,
    assigneeId: owner.id,
    createdById: owner.id,
  }));
  const run = async (rows: typeof batch) =>
    importContactBatch(business, COMPANY, owner, await session("contacts"), rows);
  const keys = async () =>
    (
      await sql<{ source_key: string }>(
        "select source_key from weft.import_records where source_table='batch' order by source_key",
      )
    ).map((row) => row.source_key);
  const error = await run(batch).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(ImportInputError);
  expect(error).toMatchObject({ field: "sourceKey", row: { sourceTable: "batch", position: 2 } });
  expect(String(error)).toContain('row 2 of the batch, table "batch"');
  expect(String(error)).not.toContain("two@example.test");
  expect(await keys()).toEqual(["one"]);
  // The other fields say where they are too, and a table that is not one is not repeated.
  const [first] = batch as [(typeof batch)[number]];
  await expect(run([first, { ...first, sourceKey: "five", email: "no" }])).rejects.toMatchObject({
    field: "email",
    row: { sourceTable: "batch", position: 2 },
  });
  const table = await run([{ ...first, sourceTable: "Nino Prova" }]).catch(String);
  expect(table).toContain("row 1 of the batch");
  expect(table).not.toContain("Nino");
  // Whatever is wrong with the data of a row, the error has its place and none of its values.
  const secret = 8732410876;
  const wrong: [unknown, ErrorConstructor | typeof ImportInputError | typeof ImportVersionError][] =
    [
      [{ ...first, sourceKey: "five", transformVersion: secret }, ImportVersionError],
      [{ ...first, sourceKey: "five", batchKey: `${secret}\n` }, ImportInputError],
      [{ ...first, sourceKey: "five", createdAt: `-${secret}` }, ImportInputError],
      [{ ...first, sourceKey: "five", createdAt: "-004712-01-01T00:00:00Z" }, ImportInputError],
      [{ ...first, sourceKey: "five", siteId: "00000000-0000-4000-8000-008732410876" }, Error],
      [{ ...first, sourceKey: "five", statusId: "00000000-0000-4000-8000-008732410876" }, Error],
      [null, ImportInputError],
      [undefined, ImportInputError],
      [secret, ImportInputError],
      [String(secret), ImportInputError],
      [[secret], ImportInputError],
    ];
  for (const [row, type] of wrong) {
    const refused = await run([first, row] as typeof batch).catch((caught: unknown) => caught);
    const said = inspect(refused);
    expect(refused, said).toBeInstanceOf(type);
    expect(refused, said).toMatchObject({ row: { position: 2 } });
    expect(said).toContain("row 2 of the batch");
    expect(said).not.toMatch(/8732410876|004712/);
  }
  expect(await keys()).toEqual(["one"]);
  const fixed = batch.map((row, index) => (index === 1 ? { ...row, sourceKey: "two" } : row));
  const outcomes = async () => (await run(fixed)).results.map((row) => row.outcome);
  expect(await outcomes()).toEqual(["skipped", "applied", "applied", "applied"]);
  expect(await outcomes()).toEqual(["skipped", "skipped", "skipped", "skipped"]);
});

it("clears the digests with the erasure, also of a sale that a person keeps or deletes", async () => {
  // The import knew nobody in this message, and somebody gave its conversation to the contact.
  await sql(
    `update weft.conversation_threads set contact_id=$2
      where id=(select thread_id from weft.conversation_messages where id=$1)`,
    [records.unnamed, people.late.id],
  );
  await erase(people.late);
  expect(await forgotten(records.unnamed)).toBe(true);
  expect((await bring(unnamed)).outcome).toBe("conflict");
  expect(await digests(people.late)).toEqual({ kept: [], gone: WITH_QUOTE });
  await erase(people.lateKept, "keep");
  expect(await digests(people.lateKept)).toEqual({ kept: [], gone: WITH_ORDER });
  await erase(people.lateSold, "erase");
  expect(await digests(people.lateSold)).toEqual({ kept: [], gone: WITH_ORDER });
  // A record of several people goes on without the one who is erased.
  await sql("delete from weft.record_subjects where record_id=$1", [records.untouched]);
  expect(await forgotten(records.untouched)).toBe(true);
});

it("brings nobody back with the same package, and says conflict once in the history", async () => {
  const facts = () =>
    sql("select id from weft.audit_facts where target_id=$1 and action_id=$2", [
      people.late.id,
      "core.contact.import_conflict",
    ]);
  for (let run = 0; run < 2; run++) {
    expect(await again(people.late)).toEqual(["conflict"]);
    expect(await again(people.lateKept)).toEqual(["conflict"]);
    expect(await facts()).toHaveLength(1);
  }
  // A corrected row is no way back either.
  const [contact] = people.late.rows as [Row];
  expect((await bring(contact, { name: "Carla Corrected" })).outcome).toBe("conflict");
  expect(await digests(people.late)).toEqual({ kept: [], gone: WITH_QUOTE });
  expect(await sql("select name from weft.contacts where id=$1", [people.late.id])).toEqual([
    { name: "—" },
  ]);
});

it("still resumes, skips and corrects the package of who was not erased", async () => {
  expect(await again(people.live)).toEqual(["skipped"]);
  const [contact, note] = people.live.rows as [Row, Row];
  const current = await session("contacts");
  const receipt = await readImportReceipt(business, COMPANY, owner, current, "rows", contact.key);
  expect(receipt).toMatchObject({ outcome: "applied", targetId: people.live.id });
  expect(receipt?.fingerprintHex).not.toBe(NONE);
  expect(
    (await readImportResumePoint(business, COMPANY, owner, current, "rows")).lastReceipt,
  ).not.toBeNull();
  expect((await bring(contact, { name: "Fabio Corrected" })).outcome).toBe("updated");
  contact.values.name = "Fabio Corrected";
  expect((await bring(contact)).outcome).toBe("skipped");
  expect((await bring(note, { body: "Another text" })).outcome).toBe("conflict");
  expect((await bring(note)).outcome).toBe("skipped");
  const [phone] = await sql<{ id: string }>(
    "select id from weft.contact_channels where contact_id=$1 and kind='phone'",
    [people.live.id],
  );
  await changeContactPhone(
    business,
    COMPANY,
    owner,
    people.live.id,
    phone?.id ?? "",
    "+39 02 0000 0199",
  );
  expect((await bring(contact)).outcome).toBe("skipped");
  expect(await digests(people.live)).toEqual({ kept: WITH_ORDER, gone: [] });
});

it("clears them again when a restore replays the erasure, and the import does not stop there", async () => {
  let snapshot: Awaited<ReturnType<RightsReplica["verifiedSnapshot"]>> = null;
  const replica: RightsReplica = {
    replicate: async (_, entries) => {
      snapshot = { entries, head: entries.length };
    },
    verifiedSnapshot: async () => snapshot,
  };
  // The journal of the live database knows the erasure, and the copy does not.
  await replicateRights(migrator, COMPANY, replica);
  const known = snapshot as unknown as { entries: { ordinal: unknown }[]; head: number };
  const [last] = await sql<{ ordinal: string }>(
    "select coalesce(max(ordinal),0)::text as ordinal from weft.person_rights",
  );
  await erase(people.restored);
  await replicateRights(migrator, COMPANY, replica);
  expect((snapshot as unknown as typeof known).head).toBeGreaterThan(known.head);
  await sql("delete from weft.person_rights where ordinal>$1", [last?.ordinal]);
  // No trigger here: the log refuses a deletion, and an erased contact any change.
  await sql("set session_replication_role=replica");
  await sql("delete from weft.audit_facts where target_id=$1 and action_id<>$2", [
    people.restored.id,
    "core.contact.imported",
  ]);
  await sql("update weft.contacts set erased_at=null,name='Elsa' where id=$1", [
    people.restored.id,
  ]);
  await sql("set session_replication_role=origin");
  await sql(
    "update weft.import_records set fingerprint=sha256(id::text::bytea) where target_id=$1",
    [people.restored.id],
  );
  await replayRights(migrator, COMPANY, replica, coreStores, new Map());
  expect(await digests(people.restored)).toEqual({ kept: [], gone: WITH_QUOTE });
  expect(await again(people.restored)).toEqual(["conflict"]);
});
