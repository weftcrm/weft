// SPDX-License-Identifier: AGPL-3.0-only
// records.series: every record of one contact under one prefix, in one snapshot, with the
// highest number ever used. The rules are the ones of records.read. Synthetic data only.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { asViewer } from "../../src/contacts.ts";
import type { PluginContextTarget } from "../../src/index.ts";
import {
  ASSISTANT_ROLE,
  BUSINESS_ROLE,
  changePlugin,
  createContact,
  createCustomRole,
  createOwner,
  createPerson,
  createSite,
  INDEXER_ROLE,
  installPlugin,
  issueInstallCode,
  issuePluginContext,
  JOBS_ROLE,
  MIGRATOR_ROLE,
  mergeContacts,
  personRights,
  RUNTIME_ROLE,
  readPluginRecord,
  readPluginSeries,
  setPersonRoles,
  setPersonSites,
  sweepPurposeErasures,
  withCompany,
  writePluginRecord,
} from "../../src/index.ts";
import type { WebActor } from "../../src/testing.ts";
import {
  createTestDatabase,
  openFullSession,
  sampleConsentCard,
  type TestDatabase,
} from "../../src/testing.ts";
import { applyMutant } from "./record-permission.mutants.ts";
import { RECORD_MUTANTS } from "./record-series.mutants.ts";

const company = randomUUID();
const hash = async () => "hash-of-the-fixture-password";
/** Of one contact: it has no series. */
const NOTES = "course.notes";
const STEPS = "course.steps";
const JOINT = "course.joint";
const PROOF = "course.proof";
const STATE = "course.state";
/** Of the company, without a person. */
const ROOMS = "course.rooms";
const RUN = "lesson-1_left_";
const ALL = ["record_key", "label", "value", "version"] as const;
const DENIED = { status: "denied" };
const EMPTY = { status: "ok", items: [], highest: null };

let db: TestDatabase;
let runtime: pg.Pool;
let business: pg.Pool;
let jobs: pg.Pool;
let admin: pg.Client;
let owner: WebActor;
/** Reads the contacts of the site, and restricted records only when assigned. */
let seller: WebActor;
let site: string;
let away: string;

async function actor(personId: string): Promise<WebActor> {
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
  jobs = db.pool(JOBS_ROLE);
  admin = await db.connect("admin");
  await admin.query("select set_config('weft.company_id',$1,false)", [company]);
  await withCompany(runtime, company, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'School')", [company]),
  );
  const code = await issueInstallCode(runtime, company);
  owner = await actor(
    await createOwner(runtime, company, { code, name: "Marco", email: "marco@example.test" }, hash),
  );
  site = await createSite(business, company, owner, "Main");
  away = await createSite(business, company, owner, "Away");
  await setPersonSites(business, company, owner, owner.id, [site]);
  const reader = await createCustomRole(business, company, owner, {
    name: "Reader",
    required: false,
    bundles: [{ resource: "contact", operation: "read", fields: ["name", "notes"], scope: "site" }],
  });
  const id = await createPerson(
    business,
    company,
    owner,
    { name: "Giulia", email: "giulia@example.test" },
    hash,
  );
  await setPersonRoles(business, company, owner, id, [reader]);
  await setPersonSites(business, company, owner, id, [site]);
  seller = await actor(id);
  await applyMutant(admin, RECORD_MUTANTS, process.env.WEFT_RECORD_MUTANT);
}, 60_000);

// Each test starts with no live plugin context: a person may hold only a few.
beforeEach(closeContexts);

afterAll(async () => {
  await admin?.end();
  await db?.drop();
});

async function closeContexts() {
  await admin.query(
    "update weft.plugin_contexts set expires_at=clock_timestamp() where expires_at>clock_timestamp()",
  );
}

type Fields = readonly string[];

function card(id: string, steps: Fields = ALL) {
  const sample = sampleConsentCard();
  const grants = (resource: string, read: Fields, subjects: boolean) => [
    { resource, op: "create", fields: ["record_key", "label", "value"] },
    { resource, op: "read", fields: [...read] },
    { resource, op: "update", fields: ["label", "value"] },
    ...(subjects ? [{ resource, op: "link", fields: ["subject"] }] : []),
  ];
  return {
    ...sample,
    id,
    data: {
      ...sample.data,
      adds: { recordTypes: [NOTES], companyRecordTypes: [STEPS, JOINT, PROOF, STATE, ROOMS] },
      grants: [
        ...grants(NOTES, ALL, false),
        ...grants(STEPS, steps, true),
        ...grants(JOINT, ALL, true),
        ...grants(STATE, ALL, true),
        ...grants(ROOMS, ALL, false),
        ...grants(PROOF, ALL, true).map((g) =>
          g.op === "update" ? { ...g, fields: ["label"] } : g,
        ),
      ],
      companySchemas: {
        [JOINT]: { visibility: "all" },
        [ROOMS]: { scope: "company" },
        [PROOF]: { immutable: true },
        [STATE]: {
          publicFields: { use: "text", ref: "text", withdrawn: "boolean", when: "timestamp" },
        },
      },
      consentEvidence: {
        proof: PROOF,
        state: STATE,
        purposes: ["suggestions"],
        healthPurposes: ["suggestions"],
        fields: { purpose: "use", proofRef: "ref", revoked: "withdrawn", revokedAt: "when" },
      },
      purposeErasure: {
        version: 1 as const,
        records: [NOTES, STEPS, JOINT, PROOF, STATE, ROOMS].map((resource) => ({
          resource,
          purpose: "suggestions",
          erase: resource === ROOMS ? ("none" as const) : ("record" as const),
        })),
      },
    },
  };
}

async function install(manifest: ReturnType<typeof card>) {
  expect(await installPlugin(business, company, owner, JSON.stringify(manifest))).toEqual({
    answer: "installed",
  });
  const found = await admin.query<{ id: string }>(
    "select id from weft.plugins where plugin_id=$1",
    [manifest.id],
  );
  if (!found.rows[0]) throw Error("missing plugin");
  return { name: manifest.id, id: found.rows[0].id };
}
type Installed = Awaited<ReturnType<typeof install>>;

const person = (name: string, siteId = site) =>
  createContact(business, company, owner, { kind: "person", name, siteId });

/** One open job of one contact. `both` proves that read and series answer alike. */
async function job(plugin: Installed, subject: string, viewer = owner) {
  await closeContexts();
  const where: PluginContextTarget = {
    companyId: company,
    actor: viewer,
    pluginId: plugin.name,
    publisher: "example",
    operation: "core.plugin.records@1",
    targetId: subject,
  };
  const token = await issuePluginContext(business, where);
  if (!token) throw Error("missing context");
  const read = (resource: string, key: string, fields: Fields = ALL) =>
    readPluginRecord(business, where, token, resource, key, fields);
  const series = (resource: string, prefix = RUN) =>
    readPluginSeries(business, where, token, resource, prefix);
  return {
    where,
    token,
    read,
    series,
    create: (resource: string, recordKey: string, value: unknown, subjects?: string[]) =>
      writePluginRecord(business, where, token, {
        op: "create",
        resource,
        recordKey,
        fields: { label: "Step", value },
        ...(subjects ? { policy: { subjects } } : {}),
      }),
    async both(resource: string, keys: string[]) {
      const one = [];
      for (const key of keys) {
        const found = await read(resource, `${RUN}${key}`);
        if (found.status === "ok") one.push(found.record);
      }
      const many = await series(resource);
      return { one, many: many.status === "ok" ? many.items : [] };
    },
  };
}

/** Writes records as the database keeps them, with their triggers. */
async function records(
  plugin: Installed,
  resource: string,
  subjects: string[],
  keys: string[],
  options: { restricted?: boolean; value?: unknown } = {},
) {
  const value = JSON.stringify(options.value ?? "kept");
  await admin.query(
    `with made as (insert into weft.plugin_company_records(company_id,plugin,resource,record_key,label,value)
         select $1,$2,$3,k,'Step',$4::jsonb from unnest($5::text[]) k returning id)
     insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
       select $1,'plugin',id,s,'plugin','Step',$7 from made, unnest($6::uuid[]) s`,
    [company, plugin.id, resource, value, keys, subjects, options.restricted === true],
  );
}

const lose = (plugin: Installed, resource: string, key: string) =>
  admin.query(
    `delete from weft.plugin_company_records
      where plugin=$1 and resource=$2 and record_key=$3`,
    [plugin.id, resource, key],
  );

const numbers = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => `${RUN}${String(from + i).padStart(3, "0")}`);

const keysOf = (answer: Awaited<ReturnType<typeof readPluginSeries>>) =>
  answer.status === "ok" ? answer.items.map((item) => item.record_key) : answer.status;

const highest = (answer: Awaited<ReturnType<typeof readPluginSeries>>) =>
  answer.status === "ok" ? answer.highest : answer.status;

const runs = async (plugin: Installed) =>
  (
    await admin.query<{ resource: string; run: string; last: string; live: number }>(
      "select resource,run,last,live from weft.plugin_record_runs where plugin=$1 order by resource,run",
      [plugin.id],
    )
  ).rows;

async function sweep() {
  for (let pass = 0; pass < 50; pass++)
    if ((await sweepPurposeErasures(jobs, company)) === 0) return;
  throw Error("purpose erasure did not settle");
}

const queue = (plugin: Installed, subject: string) =>
  admin.query(
    "select weft.enqueue_purpose_erasure($1,$2,'suggestions','owner',null,weft.purpose_snapshot($2,'suggestions'))",
    [subject, plugin.id],
  );

/** Many records at once: the links are written without the triggers of a person's own save. */
async function crowd(plugin: Installed, resource: string, subjects: string[], keys: string[]) {
  await records(plugin, resource, [], keys);
  await admin.query("set session_replication_role=replica");
  try {
    await admin.query(
      `insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
         select $1,'plugin',d.id,s,'plugin','Step',false from weft.plugin_company_records d, unnest($4::uuid[]) s
          where d.plugin=$2 and d.resource=$3 and d.record_key=any($5)`,
      [company, plugin.id, resource, subjects, keys],
    );
  } finally {
    await admin.query("reset session_replication_role");
  }
}

/** The answer of one call and the pages that PostgreSQL touched for it, nested functions included. */
async function work(plugin: Installed, subject: string, resource: string) {
  const open = await job(plugin, subject);
  const values = [
    createHash("sha256").update(open.token, "ascii").digest(),
    plugin.name,
    subject,
    resource,
    RUN,
  ];
  return asViewer(business, company, owner, async (client) => {
    const call = "select weft.plugin_record_series($1,$2,$3,$4,$5) answer";
    // The first calls fill the caches of the session.
    let answer: unknown;
    for (let warm = 0; warm < 6; warm++)
      answer = (await client.query<{ answer: unknown }>(call, values)).rows[0]?.answer;
    // An autovacuum may empty those caches before one of the measures: the smallest is the work.
    const pages: number[] = [];
    for (let measure = 0; measure < 3; measure++) {
      const plan = (await client.query(`explain (analyze, buffers, format json) ${call}`, values))
        .rows[0]["QUERY PLAN"][0].Plan;
      pages.push(plan["Shared Hit Blocks"] + plan["Shared Read Blocks"]);
    }
    return { answer, pages: Math.min(...pages) };
  });
}

it("gives the records of the prefix in the order of the key, and only them", async () => {
  const plugin = await install(card("com.example.order"));
  const subject = await person("Order sample");
  const other = await person("Other order sample");
  let open = await job(plugin, subject);
  for (const key of ["010", "002", "001"])
    expect(await open.create(STEPS, RUN + key, { step: key }, [subject])).toMatchObject({
      status: "saved",
    });
  const near = ["lesson-1_right_001", "lesson-10_left_001", "lesson-1_left-001"];
  await records(plugin, STEPS, [subject], near);
  await records(plugin, STEPS, [other], ["lesson-1_left_777"]);
  open = await job(plugin, subject);
  expect(await open.series(STEPS), "records").toEqual({
    status: "ok",
    items: ["001", "002", "010"].map((key) => ({
      record_key: RUN + key,
      label: "Step",
      value: { step: key },
      version: 1,
    })),
    // The numbering is of the company, so the number of the other contact counts.
    highest: "lesson-1_left_777",
  });
  // A wider prefix reads more than one numbering, so it has no highest number.
  const wide = await open.series(STEPS, "lesson-1_");
  expect(keysOf(wide), "wide prefix").toEqual([
    "lesson-1_left-001",
    ...["001", "002", "010"].map((key) => RUN + key),
    "lesson-1_right_001",
  ]);
  expect(highest(wide)).toBeNull();
  expect(await open.series(STEPS, "lesson-2_")).toEqual(EMPTY);
});

/** Calls a function of the series in the database, as the job of this contact does. */
const direct = (plugin: Installed, token: string, subject: string, fn: string) =>
  asViewer(business, company, owner, async (client) => {
    const hash = createHash("sha256").update(token, "ascii").digest();
    const values = [hash, plugin.name, subject, STEPS, RUN];
    return (await client.query(`select weft.${fn}($1,$2,$3,$4,$5) answer`, values)).rows[0].answer;
  });

it("keeps the IDs of the records inside the database", async () => {
  const plugin = await install(card("com.example.ids"));
  const subject = await person("IDs sample");
  await records(plugin, STEPS, [subject], numbers(1, 3).reverse());
  const ids = (
    await admin.query<{ id: string }>(
      "select id from weft.plugin_company_records where plugin=$1 order by record_key",
      [plugin.id],
    )
  ).rows.map((row) => row.id);
  const { token } = await job(plugin, subject);
  const answer = await direct(plugin, token, subject, "plugin_record_series");
  expect(Object.keys(answer).sort(), "public answer").toEqual(["highest", "items", "status"]);
  for (const item of answer.items) expect(Object.keys(item).sort()).toEqual([...ALL].sort());
  for (const id of ids) expect(JSON.stringify(answer)).not.toContain(id);
  // Another function of the database gets the same answer and the IDs, in the same order.
  const signature = "weft.sample_series(bytea,text,uuid,text,text)";
  await admin.query(`create function ${signature} returns jsonb language sql security definer
    set search_path='' as 'select weft.record_series($1,$2,$3,$4,$5)'`);
  try {
    await admin.query(`alter function ${signature} owner to ${MIGRATOR_ROLE}`);
    await admin.query(`grant execute on function ${signature} to ${BUSINESS_ROLE}`);
    expect(await direct(plugin, token, subject, "sample_series")).toEqual({ ...answer, ids });
  } finally {
    await admin.query(`drop function ${signature}`);
  }
});

it("refuses the function with the IDs to every role of the application", async () => {
  const may = await admin.query<{ role: string; inner: boolean; outer: boolean }>(
    `select rolname role,
        has_function_privilege(oid,'weft.record_series(bytea,text,uuid,text,text)','execute') inner,
        has_function_privilege(oid,'weft.plugin_record_series(bytea,text,uuid,text,text)','execute') outer
      from pg_roles where rolname like 'weft\\_%' and rolname<>$1`,
    [MIGRATOR_ROLE],
  );
  const roles = (key: "inner" | "outer") =>
    may.rows.filter((row) => row[key]).map((row) => row.role);
  expect(may.rows.map((row) => row.role)).toEqual(
    expect.arrayContaining([RUNTIME_ROLE, BUSINESS_ROLE, JOBS_ROLE, ASSISTANT_ROLE, INDEXER_ROLE]),
  );
  expect(roles("inner"), "internal function").toEqual([]);
  expect(roles("outer")).toEqual([BUSINESS_ROLE]);
  const plugin = await install(card("com.example.internal"));
  const subject = await person("Internal sample");
  const { token } = await job(plugin, subject);
  await expect(direct(plugin, token, subject, "record_series")).rejects.toMatchObject({
    code: "42501",
  });
});

it("refuses above 99 records and never cuts the list", async () => {
  const plugin = await install(card("com.example.limit"));
  const subject = await person("Limit sample");
  const hidden = await person("Hidden limit sample", away);
  await records(plugin, STEPS, [subject], numbers(1, 99));
  await records(plugin, STEPS, [subject, hidden], numbers(200, 210));
  const full = await (await job(plugin, subject)).series(STEPS);
  expect(keysOf(full), "99 records").toEqual(numbers(1, 99));
  await records(plugin, STEPS, [subject], numbers(100, 100));
  expect(await (await job(plugin, subject)).series(STEPS), "100 records").toEqual({
    status: "too_many_records",
  });
});

it("refuses a prefix that is not the start of a numbering", async () => {
  const plugin = await install(card("com.example.prefix"));
  const subject = await person("Prefix sample");
  const open = await job(plugin, subject);
  for (const prefix of ["", "_", "lesson", "Lesson_", "lesson:", "%_", `a${"b".repeat(61)}_`]) {
    expect(await open.series(STEPS, prefix)).toEqual({ status: "invalid" });
    const direct = await asViewer(business, company, owner, (client) =>
      client.query("select weft.plugin_record_series($1,$2,$3,$4,$5) answer", [
        createHash("sha256").update(open.token, "ascii").digest(),
        plugin.name,
        subject,
        STEPS,
        prefix,
      ]),
    );
    expect(direct.rows[0].answer, "database prefix").toEqual({ status: "invalid" });
  }
  expect(await open.series(STEPS, `a${"b".repeat(60)}_`)).toEqual(EMPTY);
  // A refused prefix costs no call.
  expect(
    (
      await admin.query(
        "select calls_used from weft.plugin_contexts where expires_at>clock_timestamp()",
      )
    ).rows,
  ).toEqual([{ calls_used: 1 }]);
});

it("gives only the fields that the card may read together with the key", async () => {
  const subject = await person("Fields sample");
  const plugin = await install(card("com.example.fields", ["record_key", "version"]));
  await records(plugin, STEPS, [subject], numbers(1, 1));
  expect(await (await job(plugin, subject)).series(STEPS), "fields").toEqual({
    status: "ok",
    items: [{ record_key: `${RUN}001`, version: 1 }],
    highest: `${RUN}001`,
  });
  // Without the right to read keys there is no series.
  const keyless = await install(card("com.example.keyless", ["label", "value"]));
  await records(keyless, STEPS, [subject], numbers(1, 1));
  const open = await job(keyless, subject);
  expect(await open.read(STEPS, `${RUN}001`, ["label"])).toMatchObject({ status: "ok" });
  expect(await open.series(STEPS), "no key").toEqual(DENIED);
  expect(await open.series("course.unknown")).toEqual(DENIED);
});

it("refuses a type of one contact with its own reason, and keeps no number for it", async () => {
  const plugin = await install(card("com.example.anchored"));
  const open = await job(plugin, await person("Anchored sample"));
  expect(await open.create(NOTES, `${RUN}001`, "kept")).toMatchObject({ status: "saved" });
  expect(await open.read(NOTES, `${RUN}001`)).toMatchObject({ status: "ok" });
  expect(await open.series(NOTES), "contact type").toEqual({ status: "unsupported_type" });
  expect(await runs(plugin)).toEqual([]);
});

it("reads exactly what records.read gives, for each viewer and each state of the people", async () => {
  const plugin = await install(card("com.example.parity"));
  const subject = await person("Parity sample");
  const colleague = await person("Parity colleague");
  const far = await person("Parity far", away);
  const assigned = await person("Parity assigned");
  await admin.query("update weft.contacts set assignee=$2 where id=$1", [assigned, seller.id]);
  await records(plugin, STEPS, [subject], numbers(1, 1));
  await records(plugin, STEPS, [subject, colleague], numbers(2, 2));
  await records(plugin, STEPS, [subject, far], numbers(3, 3));
  await records(plugin, STEPS, [subject], numbers(4, 4), { restricted: true });
  await records(plugin, STEPS, [subject, assigned], numbers(5, 5), { restricted: true });
  await records(plugin, JOINT, [subject], numbers(1, 1));
  await records(plugin, JOINT, [subject, colleague], numbers(2, 2));
  await records(plugin, JOINT, [subject, assigned], numbers(3, 3), { restricted: true });
  const keys = ["001", "002", "003", "004", "005"];
  const seen: Record<string, string[]> = {};
  const compare = async (name: string, viewer = owner) => {
    for (const type of [STEPS, JOINT]) {
      const { one, many } = await (await job(plugin, subject, viewer)).both(type, keys);
      expect(many, `parity ${name} ${type}`).toEqual(one);
      seen[`${name} ${type}`] = many.map((item) => String(item.record_key).slice(-3));
    }
  };
  await compare("owner");
  await compare("seller", seller);
  await admin.query("update weft.contacts set assignee=$2 where id=$1", [subject, seller.id]);
  await compare("not assigned");
  await compare("assigned", seller);
  // Each kind of hidden record was really there, so equal lists are not two empty lists.
  expect(seen).toEqual({
    [`owner ${STEPS}`]: ["001", "002", "004", "005"],
    [`owner ${JOINT}`]: ["001", "002"],
    [`seller ${STEPS}`]: ["001", "002", "005"],
    [`seller ${JOINT}`]: ["001", "002"],
    [`not assigned ${STEPS}`]: ["001", "002"],
    [`not assigned ${JOINT}`]: ["001", "002"],
    [`assigned ${STEPS}`]: ["001", "002", "004", "005"],
    [`assigned ${JOINT}`]: ["001", "002", "003"],
  });
});

it("gives only records in which the contact of the job is a subject, also after a merge", async () => {
  const plugin = await install(card("com.example.subject"));
  const [left, right, absorbed] = [
    await person("Left sample"),
    await person("Right sample"),
    await person("Absorbed sample"),
  ];
  await records(plugin, STEPS, [left], numbers(1, 1));
  await records(plugin, STEPS, [right], numbers(2, 2));
  await records(plugin, STEPS, [left, right], numbers(3, 3));
  await records(plugin, STEPS, [absorbed], numbers(4, 4));
  // A record of a pair is in the job of each of the two; the others need their own job.
  expect(keysOf(await (await job(plugin, left)).series(STEPS)), "left").toEqual([
    `${RUN}001`,
    `${RUN}003`,
  ]);
  expect(keysOf(await (await job(plugin, right)).series(STEPS))).toEqual(numbers(2, 3));
  await admin.query(
    "update weft.record_subjects set ended_at=clock_timestamp() where subject_id=$1 and record_id=(select id from weft.plugin_company_records where plugin=$2 and record_key=$3)",
    [right, plugin.id, `${RUN}003`],
  );
  expect(keysOf(await (await job(plugin, right)).series(STEPS)), "ended link").toEqual(
    numbers(2, 2),
  );
  await mergeContacts(business, company, owner, left, absorbed);
  expect(keysOf(await (await job(plugin, left)).series(STEPS)), "merged").toEqual([
    `${RUN}001`,
    `${RUN}003`,
    `${RUN}004`,
  ]);
});

it("refuses with records.read when the job, the plugin or the person no longer allows it", async () => {
  const subject = await person("Closing sample");
  const elsewhere = await person("Closing elsewhere");
  const situations: [string, (plugin: Installed) => Promise<unknown>][] = [
    ["plugin off", (p) => changePlugin(business, company, owner, "disable", p.name)],
    ["expired", closeContexts],
    [
      "other site",
      () => admin.query("update weft.contacts set site_id=$2 where id=$1", [subject, away]),
    ],
  ];
  for (const [index, [name, change]] of situations.entries()) {
    const plugin = await install(card(`com.example.closing${index}`));
    await records(plugin, STEPS, [subject], numbers(1, 1));
    const open = await job(plugin, subject);
    expect(await open.series(STEPS)).toMatchObject({ status: "ok", highest: `${RUN}001` });
    await change(plugin);
    expect(await open.read(STEPS, `${RUN}001`), `read ${name}`).toEqual(DENIED);
    expect(await open.series(STEPS), `series ${name}`).toEqual(DENIED);
  }
  await admin.query("update weft.contacts set site_id=$2 where id=$1", [subject, site]);
  const plugin = await install(card("com.example.token"));
  await records(plugin, STEPS, [elsewhere], numbers(1, 1));
  const open = await job(plugin, subject);
  // The token of one contact opens neither another contact nor the company.
  for (const targetId of [elsewhere, company])
    expect(
      await readPluginSeries(business, { ...open.where, targetId }, open.token, STEPS, RUN),
      "other target",
    ).toEqual(DENIED);
  expect(
    await readPluginSeries(business, open.where, "0".repeat(64), STEPS, RUN),
    "false token",
  ).toEqual(DENIED);
  expect(
    await readPluginSeries(business, { ...open.where, actor: seller }, open.token, STEPS, RUN),
    "other person",
  ).toEqual(DENIED);
  // A type of the company has no series, and the job of the company has none.
  expect(await open.series(ROOMS), "company type").toEqual(DENIED);
  const rooms = await job(plugin, company);
  expect(await rooms.read(ROOMS, `${RUN}001`)).toEqual(DENIED);
  for (const type of [STEPS, ROOMS])
    expect(await rooms.series(type), "company job").toEqual(DENIED);
  const last = await job(plugin, subject);
  for (let call = 0; call < 16; call++) await last.series(STEPS);
  expect(await last.series(STEPS), "budget").toEqual({ status: "budget_exceeded" });
  expect(await last.read(STEPS, `${RUN}001`)).toEqual({ status: "budget_exceeded" });
});

it("asks the same functions as records.read: when one refuses, both refuse", async () => {
  const plugin = await install(card("com.example.wiring"));
  const subject = await person("Wiring sample");
  await records(plugin, STEPS, [subject], numbers(1, 1));
  const shared: [string, string][] = [
    ["weft.plugin_context_for(bytea,uuid,text,text,uuid,timestamptz)", "null"],
    ["weft.company_access(uuid,text,text)", "false"],
    ["weft.company_only(jsonb,text)", "true"],
    ["weft.company_declared(jsonb,text,text,text[])", "false"],
    ["weft.company_link(uuid,uuid,boolean)", "null"],
    ["weft.purpose_stopped(uuid,text,uuid[])", "true"],
  ];
  for (const [fn, refusal] of shared) {
    const open = await job(plugin, subject);
    expect(await open.series(STEPS)).toMatchObject({ highest: `${RUN}001` });
    const {
      def,
      kind,
      type: gives,
    } = (
      await admin.query<{ def: string; kind: string; type: string }>(
        `select pg_get_functiondef(p.oid) def,l.lanname kind,pg_get_function_result(p.oid) type from pg_proc p join pg_language l
           on l.oid=p.prolang where p.oid=to_regprocedure($1)`,
        [fn],
      )
    ).rows[0]!;
    const body =
      kind === "sql" ? `select ${refusal}::${gives}` : `begin return ${refusal}::${gives}; end`;
    await admin.query(
      def.replace(/AS \$function\$[\s\S]*\$function\$/, () => `AS $function$${body}$function$`),
    );
    try {
      const one = await open.read(STEPS, `${RUN}001`);
      expect(one.status, `read without ${fn}`).not.toBe("ok");
      const many = await open.series(STEPS);
      expect(
        many.status === "ok" ? [many.items, many.highest] : [[], null],
        `series ${fn}`,
      ).toEqual([[], null]);
    } finally {
      await admin.query(def);
    }
  }
});

it("keeps the highest number after a record is lost, and says it only to who reads the numbering", async () => {
  const plugin = await install(card("com.example.highest"));
  const subject = await person("Highest sample");
  const other = await person("Highest other");
  const hidden = await person("Highest hidden", away);
  await records(plugin, STEPS, [subject], numbers(1, 5));
  await lose(plugin, STEPS, `${RUN}005`);
  let open = await job(plugin, subject);
  expect(await open.series(STEPS), "lost").toMatchObject({ highest: `${RUN}005` });
  expect(keysOf(await open.series(STEPS))).toEqual(numbers(1, 4));
  // The next number starts after the lost one; a lower one changes nothing.
  await records(plugin, STEPS, [subject], numbers(6, 6));
  await lose(plugin, STEPS, `${RUN}002`);
  await records(plugin, STEPS, [subject], numbers(2, 2));
  expect(highest(await open.series(STEPS)), "lower").toBe(`${RUN}006`);
  // Numbers are compared as numbers, whatever the zeros in front.
  await records(plugin, STEPS, [subject], ["lesson-3_9", "lesson-3_10", "lesson-3_0007"]);
  expect(highest(await open.series(STEPS, "lesson-3_")), "numeric").toBe("lesson-3_10");
  // Hidden records and records of others count, without a name, a content or how many.
  await records(plugin, STEPS, [subject, hidden], numbers(8, 8));
  await records(plugin, STEPS, [other], numbers(9, 9));
  open = await job(plugin, subject);
  const answer = await open.series(STEPS);
  expect(answer, "hidden").toMatchObject({ highest: `${RUN}009` });
  expect(Object.keys(answer).sort()).toEqual(["highest", "items", "status"]);
  expect(keysOf(answer)).toEqual([...numbers(1, 4), `${RUN}006`]);
  // A contact with no record that the viewer reads in the numbering learns nothing.
  await records(plugin, STEPS, [subject, hidden], ["lesson-4_001"]);
  await records(plugin, STEPS, [other], ["lesson-5_001"]);
  await records(plugin, STEPS, [subject], ["lesson-5_-_1", "lesson-5_end"]);
  for (const prefix of ["lesson-4_", "lesson-6_"])
    expect(await open.series(STEPS, prefix), "nothing to say").toEqual(EMPTY);
  expect(await open.series(STEPS, "lesson-5_"), "other numbering").toMatchObject({
    items: [{ record_key: "lesson-5_-_1" }, { record_key: "lesson-5_end" }],
    highest: null,
  });
  // Another type and another plugin have their own numbers.
  await records(plugin, JOINT, [subject], numbers(1, 1));
  expect(await open.series(JOINT), "other type").toMatchObject({ highest: `${RUN}001` });
  const second = await install(card("com.example.highest2"));
  await records(second, STEPS, [subject], numbers(1, 1));
  expect(await (await job(second, subject)).series(STEPS)).toMatchObject({
    highest: `${RUN}001`,
  });
});

it("stops at once when consent is withdrawn, then keeps no number of the erased records", async () => {
  const plugin = await install(card("com.example.withdrawn"));
  const subject = await person("Withdrawn sample");
  const other = await person("Withdrawn other");
  const open = await job(plugin, subject);
  const state = { use: "suggestions", ref: "document", withdrawn: false, when: null };
  expect(await open.create(PROOF, "document", "signed", [subject])).toMatchObject({
    status: "saved",
  });
  expect(await open.create(STATE, "decision", state, [subject])).toMatchObject({ status: "saved" });
  await records(plugin, STEPS, [other], numbers(1, 1));
  await records(plugin, STEPS, [subject], numbers(2, 7));
  await records(plugin, STEPS, [subject], ["lesson-9_001"]);
  expect(highest(await (await job(plugin, other)).series(STEPS))).toBe(`${RUN}007`);
  const again = await job(plugin, subject);
  expect(
    await writePluginRecord(business, again.where, again.token, {
      op: "update",
      resource: STATE,
      recordKey: "decision",
      expectedVersion: 1,
      fields: { value: { ...state, withdrawn: true, when: new Date().toISOString() } },
    }),
  ).toMatchObject({ status: "saved" });
  // Before the sweep the records are still there, and nobody reads them any more.
  expect(await runs(plugin)).toHaveLength(2);
  expect(await again.read(STEPS, `${RUN}002`)).toEqual(DENIED);
  expect(await again.series(STEPS), "waiting").toEqual(DENIED);
  await sweep();
  // The number goes back to the record of the other person, and the other rows are gone.
  expect(await runs(plugin), "after the sweep").toEqual([
    { resource: STEPS, run: RUN, last: "001", live: 1 },
  ]);
  expect(await (await job(plugin, other)).series(STEPS)).toMatchObject({ highest: `${RUN}001` });
});

it("hides a shared record while the erasure of its other person waits", async () => {
  const plugin = await install(card("com.example.shared"));
  const subject = await person("Shared sample");
  const other = await person("Shared other");
  await records(plugin, STEPS, [other], numbers(1, 1));
  await records(plugin, STEPS, [other, subject], numbers(2, 2));
  await queue(plugin, subject);
  const { one, many } = await (await job(plugin, other)).both(STEPS, ["001", "002"]);
  expect(many, "shared").toEqual(one);
  expect(many).toHaveLength(1);
  await sweep();
});

it("leaves nothing of an erased person, and exports no number", async () => {
  const plugin = await install(card("com.example.erased"));
  const subject = await person("Erased sample");
  const other = await person("Erased other");
  await records(plugin, STEPS, [other], numbers(1, 1));
  await records(plugin, STEPS, [subject], numbers(2, 4));
  await records(plugin, STEPS, [subject], ["lesson-8_001"]);
  await lose(plugin, STEPS, `${RUN}004`);
  // The export names the plugin as a place to look at, as before: no key and no number.
  const exported = await personRights(business, company, owner, subject, "export");
  expect(JSON.stringify(exported)).not.toContain("lesson-");
  // Records of a plugin hold the erasure of the person until the owner erases them, so a
  // number never stays behind its records.
  expect(await personRights(business, company, owner, subject, "erase")).toMatchObject({
    review: true,
  });
  expect(await runs(plugin)).toHaveLength(2);
  await queue(plugin, subject);
  await sweep();
  expect(await personRights(business, company, owner, subject, "resolve")).toMatchObject({
    review: false,
  });
  expect(await runs(plugin), "erased").toEqual([
    { resource: STEPS, run: RUN, last: "001", live: 1 },
  ]);
});

it("follows the plugin when it goes, and starts from the records that a migration finds", async () => {
  const plugin = await install(card("com.example.backfill"));
  const subject = await person("Backfill sample");
  const other = await person("Backfill other");
  await records(plugin, STEPS, [subject], [...numbers(1, 3), "plain"]);
  await records(plugin, STEPS, [other], ["lesson-3_10", "lesson-3_9"]);
  const all = () =>
    admin.query(
      `select company_id,plugin,resource,run,last,live from weft.plugin_record_runs
        order by plugin,resource,run`,
    );
  // The fill of the migration, from its own file, gives what the triggers kept.
  const file = readFileSync(
    new URL("../../migrations/0133_record_series.sql", import.meta.url),
    "utf8",
  );
  const fill = /insert into weft\.plugin_record_runs\(company_id[\s\S]*?group by [^;]*;/.exec(file);
  if (!fill) throw Error("missing fill");
  await admin.query("begin");
  try {
    // Numbers of records that other tests lost are not in the records any more.
    await admin.query("delete from weft.plugin_record_runs where plugin<>$1", [plugin.id]);
    const kept = (await all()).rows;
    expect(kept).toHaveLength(2);
    await admin.query("delete from weft.plugin_record_runs");
    await admin.query(fill[0]);
    await admin.query("delete from weft.plugin_record_runs where plugin<>$1", [plugin.id]);
    expect((await all()).rows, "fill").toEqual(kept);
  } finally {
    await admin.query("rollback");
  }
  await admin.query("delete from weft.plugins where id=$1", [plugin.id]);
  expect(await runs(plugin), "uninstalled").toEqual([]);
});

it("reads the records and the number of one moment while two sessions write", async () => {
  const plugin = await install(card("com.example.moment"));
  const subject = await person("Moment sample");
  await records(plugin, STEPS, [subject], numbers(1, 3));
  const open = await job(plugin, subject);
  const writers = [await db.connect("admin"), await db.connect("admin")];
  const link = "weft.company_link(uuid,uuid,boolean)";
  const { def } = (
    await admin.query<{ def: string }>("select pg_get_functiondef(to_regprocedure($1)) def", [link])
  ).rows[0]!;
  // The read stops in the middle, on the visibility of its first record.
  await admin.query(def.replace("weft.company_link(", "weft.company_link_free("));
  await admin.query(
    `create or replace function weft.company_link(viewer uuid,item uuid,writing boolean) returns uuid
      language plpgsql stable set search_path='' as $$ begin
        perform pg_advisory_xact_lock_shared(130130); return weft.company_link_free(viewer,item,writing); end $$`,
  );
  try {
    await admin.query("select pg_advisory_lock(130130)");
    const reading = open.series(STEPS);
    await expect
      .poll(
        async () =>
          (
            await admin.query(
              `select from pg_locks where locktype='advisory' and objid=130130 and not granted
                and database=(select oid from pg_database where datname=current_database())`,
            )
          ).rowCount,
        { timeout: 10_000 },
      )
      .toBe(1);
    const [adds, changes] = writers as [pg.Client, pg.Client];
    for (const writer of writers)
      await writer.query("select set_config('weft.company_id',$1,false)", [company]);
    await Promise.all([
      adds.query(
        `with made as (insert into weft.plugin_company_records(company_id,plugin,resource,record_key,label,value)
             values($1,$2,$3,$4,'Step','"late"') returning id)
         insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
           select $1,'plugin',id,$5,'plugin','Step',false from made`,
        [company, plugin.id, STEPS, `${RUN}004`, subject],
      ),
      changes.query(
        "update weft.plugin_company_records set value='\"changed\"',version=2 where plugin=$1 and record_key=$2",
        [plugin.id, `${RUN}003`],
      ),
    ]);
    await admin.query("select pg_advisory_unlock(130130)");
    const before = await reading;
    expect(keysOf(before), "moment").toEqual(numbers(1, 3));
    expect(before, "moment").toMatchObject({ highest: `${RUN}003` });
    if (before.status !== "ok") throw Error("missing series");
    expect(before.items.map((item) => item.version)).toEqual([1, 1, 1]);
    const after = await open.series(STEPS);
    expect(after).toMatchObject({ highest: `${RUN}004` });
    if (after.status !== "ok") throw Error("missing series");
    expect(after.items.map((item) => item.version)).toEqual([1, 1, 2, 1]);
  } finally {
    await admin.query("select pg_advisory_unlock_all()");
    await admin.query(def);
    await admin.query("drop function weft.company_link_free(uuid,uuid,boolean)");
    for (const writer of writers) await writer.end();
  }
});

it("counts right when many sessions add and lose records of one numbering", async () => {
  const plugin = await install(card("com.example.writers"));
  const writers = await Promise.all(Array.from({ length: 4 }, () => db.connect("admin")));
  try {
    await Promise.all(
      writers.map(async (writer, w) => {
        await writer.query("select set_config('weft.company_id',$1,false)", [company]);
        for (let step = 1; step <= 10; step++) {
          const key = RUN + String(w * 10 + step).padStart(3, "0");
          await writer.query(
            `insert into weft.plugin_company_records(company_id,plugin,resource,record_key,label,value)
               values($1,$2,$3,$4,'Step','1')`,
            [company, plugin.id, STEPS, key],
          );
          if (step % 2 === 0)
            await writer.query(
              "delete from weft.plugin_company_records where plugin=$1 and record_key=$2",
              [plugin.id, key],
            );
        }
      }),
    );
  } finally {
    for (const writer of writers) await writer.end();
  }
  expect(await runs(plugin)).toEqual([{ resource: STEPS, run: RUN, last: "040", live: 20 }]);
});

it("reads 99 records well inside the time of one call", { timeout: 60_000 }, async () => {
  const plugin = await install(card("com.example.speed"));
  const subject = await person("Speed sample");
  const value = { note: "x".repeat(300) };
  await records(plugin, STEPS, [subject], numbers(1, 99), { value });
  // Other numberings around it. Records without a person are enough.
  await records(
    plugin,
    STEPS,
    [],
    Array.from({ length: 5000 }, (_, i) => `lesson-${2 + (i % 50)}_left_${i}`),
  );
  await admin.query("analyze weft.plugin_company_records, weft.record_subjects");
  const times: number[] = [];
  for (let round = 0; round < 12; round++) {
    const open = await job(plugin, subject);
    const started = performance.now();
    const answer = await readPluginSeries(business, open.where, open.token, STEPS, RUN, {
      statementTimeoutMs: 500,
    });
    times.push(performance.now() - started);
    expect(keysOf(answer), "speed").toHaveLength(99);
  }
  times.sort((a, b) => a - b);
  console.info(
    `records.series of 99 ${STEPS}: median ${times[6]!.toFixed(1)} ms, worst ${times[11]!.toFixed(1)} ms`,
  );
});

it("gives no record when the right goes away between the first check and the read", async () => {
  const subject = await person("Revoked sample");
  const second = await person("Revoked second");
  const changes: [string, (plugin: Installed) => Promise<unknown>, () => Promise<unknown>][] = [
    [
      "right taken away",
      () => admin.query("update weft.contacts set site_id=$2 where id=$1", [subject, away]),
      () => admin.query("update weft.contacts set site_id=$2 where id=$1", [subject, site]),
    ],
    ["consent withdrawn", (plugin) => queue(plugin, subject), sweep],
  ];
  const holder = await db.connect("admin");
  try {
    for (const [index, [name, change, after]] of changes.entries()) {
      const plugin = await install(card(`com.example.revoked${index}`));
      // The viewer reads the second person too, so the record alone would stay visible.
      await records(plugin, STEPS, [subject, second], numbers(1, 2));
      const open = await job(plugin, subject);
      expect(keysOf(await open.series(STEPS))).toEqual(numbers(1, 2));
      // Another session holds the row of the job, so the call waits after its first check.
      await holder.query("begin");
      await holder.query(
        "select from weft.plugin_contexts where expires_at>clock_timestamp() for update",
      );
      const { pid } = (await holder.query("select pg_backend_pid() pid")).rows[0];
      const reading = readPluginSeries(business, open.where, open.token, STEPS, RUN, {
        statementTimeoutMs: 10_000,
      });
      await expect
        .poll(
          async () =>
            (
              await admin.query(
                "select from pg_stat_activity where $1::int=any(pg_blocking_pids(pid))",
                [pid],
              )
            ).rowCount,
          { timeout: 8_000 },
        )
        .toBe(1);
      await change(plugin);
      await holder.query("commit");
      expect(await reading, name).toEqual(DENIED);
      await after();
    }
  } finally {
    await holder.query("rollback");
    await holder.end();
  }
});

it("does the same work whatever the number of hidden records", { timeout: 60_000 }, async () => {
  const plugin = await install(card("com.example.work"));
  const subject = await person("Work sample");
  const empty = await person("Work empty");
  const hidden = await person("Work hidden", away);
  await records(plugin, STEPS, [subject], numbers(1, 5));
  await records(plugin, STEPS, [hidden], [`${RUN}9999`]);
  const measure = async () => {
    // The crowd updates the row of its numbering 4,000 times. An open snapshot of autovacuum may
    // keep the old versions of that row, and each read would walk through them.
    await admin.query(
      "vacuum analyze weft.plugin_company_records, weft.record_subjects, weft.plugin_record_runs",
    );
    const seen = [];
    for (const who of [subject, empty]) seen.push(await work(plugin, who, STEPS));
    return seen;
  };
  const alone = await measure();
  for (let part = 0; part < 4; part++)
    await crowd(
      plugin,
      STEPS,
      [hidden],
      Array.from({ length: 1000 }, (_, i) => `${RUN}${1000 + part * 1000 + i}`),
    );
  const crowded = await measure();
  expect(crowded.map((one) => one.answer)).toEqual(alone.map((one) => one.answer));
  // A bigger index may be a level deeper; nothing else may grow.
  for (const [index, one] of crowded.entries())
    expect(one.pages - alone[index]!.pages, "pages of hidden records").toBeLessThan(60);
});

it("keeps no number of a lost record after its person is gone", async () => {
  const plugin = await install(card("com.example.residue"));
  const other = await person("Residue other");
  const third = await person("Residue third");
  await records(plugin, STEPS, [other], numbers(1, 1));
  const seen = async (prefix = RUN) =>
    highest(await (await job(plugin, other)).series(STEPS, prefix));
  // A withdrawal, with no record left to erase.
  const withdrawn = await person("Residue withdrawn");
  await records(plugin, STEPS, [withdrawn], numbers(9, 9));
  await lose(plugin, STEPS, `${RUN}009`);
  expect(await seen()).toBe(`${RUN}009`);
  await queue(plugin, withdrawn);
  await sweep();
  expect(await seen(), "withdrawn").toBe(`${RUN}001`);
  // The number of somebody else's lost record stays.
  const kept = "lesson-7_";
  await records(plugin, STEPS, [other], [`${kept}001`]);
  await records(plugin, STEPS, [withdrawn], [`${kept}005`]);
  await records(plugin, STEPS, [third], [`${kept}012`]);
  await lose(plugin, STEPS, `${kept}012`);
  await lose(plugin, STEPS, `${kept}005`);
  // The erasure of the whole person, who shared the record and had absorbed another card.
  const erased = await person("Residue erased");
  const absorbed = await person("Residue absorbed");
  await records(plugin, STEPS, [absorbed, third], numbers(8, 8));
  await lose(plugin, STEPS, `${RUN}008`);
  await records(plugin, STEPS, [erased], [`${kept}011`]);
  await lose(plugin, STEPS, `${kept}011`);
  await mergeContacts(business, company, owner, erased, absorbed);
  expect(await seen()).toBe(`${RUN}008`);
  // Until then the export of the person counts the number, without the key.
  expect(await personRights(business, company, owner, erased, "export"), "exported").toMatchObject({
    data: { recordSeries: [{ plugin: plugin.name, type: STEPS, numbers: 1 }] },
  });
  await admin.query("update weft.contacts set erased_at=clock_timestamp() where id=$1", [erased]);
  expect(await seen(), "erased").toBe(`${RUN}001`);
  expect(await seen(kept), "of another person").toBe(`${kept}012`);
});

it("erases with the person the number of a record that was lost before", async () => {
  const plugin = await install(card("com.example.leaving"));
  const other = await person("Leaving other");
  const subject = await person("Leaving sample");
  await records(plugin, STEPS, [other], numbers(1, 1));
  await records(plugin, STEPS, [subject], numbers(9, 9));
  await lose(plugin, STEPS, `${RUN}009`);
  // No record is left, so nothing holds the erasure for a review.
  expect(await personRights(business, company, owner, subject, "erase")).toEqual({ review: false });
  expect(await runs(plugin), "leaving").toEqual([
    { resource: STEPS, run: RUN, last: "001", live: 1 },
  ]);
  // A kept record goes with the person after its links, so an erasure needs no link.
  await records(plugin, STEPS, [], numbers(9, 9));
  await admin.query("begin");
  await admin.query("select weft.purpose_engine_begin()");
  await lose(plugin, STEPS, `${RUN}009`);
  await admin.query("select weft.purpose_engine_end(true)");
  await admin.query("commit");
  expect(await runs(plugin), "erased without a link").toEqual([
    { resource: STEPS, run: RUN, last: "001", live: 1 },
  ]);
});
