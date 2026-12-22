// SPDX-License-Identifier: AGPL-3.0-only

import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterEach, beforeEach, expect, it } from "vitest";
import { loadShippedMigrations, migrate, provisionRoles } from "../../src/admin.ts";
import {
  BUSINESS_ROLE,
  createContact,
  createOwner,
  createPerson,
  createPool,
  createSite,
  INDEXER_ROLE,
  issueInstallCode,
  JOBS_ROLE,
  MIGRATOR_ROLE,
  mergeContacts,
  publishContactFields,
  RUNTIME_ROLE,
  readContactCustomFields,
  readContactCustomSettings,
  readRecordHistory,
  readRoles,
  requestContactIndex,
  runOnce,
  searchContactIndex,
  setContactCustomValue,
  setPersonRoles,
  setPersonSites,
  undoHistory,
  withCompany,
} from "../../src/index.ts";
import { contactIndexName, copyContactIndexSnapshot } from "../../src/index-build-worker.ts";
import { sessionGrants } from "../../src/session.ts";
import type { WebActor } from "../../src/testing.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";

const company = randomUUID();
const properties = Object.fromEntries(
  Array.from({ length: 10 }, (_, n) => [`code${n}`, { type: "string", title: `Code ${n}` }]),
);
const schema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties: { ...properties, visits: { type: "integer" } },
  additionalProperties: false,
};

let db: TestDatabase;
let business: pg.Pool;
let jobs: pg.Pool;
let indexer: pg.Pool;
let admin: pg.Client;
let owner: WebActor;
let sales: WebActor;
let manager: WebActor;
let visible: string;
let hidden: string;
let west: string;
let east: string;
let fields: string[];
let migrateS22: () => Promise<void>;
let oldBusiness: pg.Client;
let originalGrants: Awaited<ReturnType<typeof sessionGrants>>;

beforeEach(async () => {
  db = await createTestDatabase({ migrate: false });
  const migrator = await db.connect(MIGRATOR_ROLE);
  const shipped = await loadShippedMigrations();
  await migrate(migrator, shipped.slice(0, 22));
  // S22 is 0023. Later migrations, including files, stay out of this grant snapshot.
  migrateS22 = async () => {
    await migrate(migrator, shipped.slice(0, 23));
  };
  admin = await db.connect("admin");
  oldBusiness = await db.connect(BUSINESS_ROLE);
  originalGrants = await sessionGrants(oldBusiness);
  business = createPool(db.urlFor(BUSINESS_ROLE), { role: BUSINESS_ROLE });
  indexer = createPool(db.urlFor(INDEXER_ROLE), { role: INDEXER_ROLE });
  jobs = createPool(db.urlFor(JOBS_ROLE), { role: JOBS_ROLE });
  const runtime = createPool(db.urlFor(RUNTIME_ROLE), { role: RUNTIME_ROLE });
  const hash = async () => "hash-of-fixture-password";
  const actor = async (id: string): Promise<WebActor> => ({
    kind: "user",
    id,
    credential: { kind: "web" as const, session: await openFullSession(db, id) },
  });
  try {
    await withCompany(runtime, company, (c) =>
      c.query("insert into weft.companies (id,name) values ($1,'Bottega Esempio')", [company]),
    );
    owner = await actor(
      await createOwner(
        runtime,
        company,
        {
          code: await issueInstallCode(runtime, company),
          name: "Ada",
          email: "ada@example.test",
        },
        hash,
      ),
    );
  } finally {
    await runtime.end();
  }
  west = await createSite(business, company, owner, "West");
  east = await createSite(business, company, owner, "East");
  const roles = await readRoles(business, company, owner);
  const personAt = async (name: string, key: "sales" | "site_manager") => {
    const role = roles.find((r) => r.readyKey === key);
    if (!role) throw new Error("Missing role");
    const id = await createPerson(
      business,
      company,
      owner,
      {
        name,
        email: `${name.toLowerCase()}@example.test`,
      },
      hash,
    );
    await setPersonRoles(business, company, owner, id, [role.id]);
    await setPersonSites(business, company, owner, id, [west]);
    return actor(id);
  };
  sales = await personAt("Nora", "sales");
  manager = await personAt("Lea", "site_manager");
  await publishContactFields(business, company, owner, JSON.stringify(schema), "team");
  visible = await createContact(business, company, sales, {
    kind: "person",
    name: "Lin",
    siteId: west,
  });
  hidden = await createContact(business, company, owner, {
    kind: "person",
    name: "Ari",
    siteId: east,
  });
  fields =
    (await readContactCustomFields(business, company, owner, visible))?.fields
      .filter((f) => f.key !== "visits")
      .map((f) => f.id) ?? [];
});

afterEach(async () => {
  await Promise.all([business?.end(), jobs?.end(), indexer?.end()]);
  await db?.drop();
});

function field(n = 0): string {
  const id = fields[n];
  if (id === undefined) throw new Error("Missing field");
  return id;
}

const request = (mode = "search", id = field(), actor = owner) =>
  requestContactIndex(business, company, actor, id, mode);
const set = (contact: string, value: string | null, actor = owner, id = field()) =>
  setContactCustomValue(
    business,
    company,
    actor,
    contact,
    id,
    "team",
    value === null ? value : JSON.stringify(value),
  );
const search = (value: string, actor = owner, id = field()) =>
  searchContactIndex(business, company, actor, id, JSON.stringify(value));
const work = (options?: Parameters<typeof runOnce>[2]) =>
  runOnce(jobs, company, { indexer, backoff: "0 seconds", ...options });
const status = async (id = field()) =>
  (await readContactCustomSettings(business, company, owner))?.indexes.find((f) => f.id === id);

async function catalog() {
  const rows = await admin.query<{ name: string; valid: boolean; unique: boolean }>(
    `select c.relname as name,i.indisvalid as valid,i.indisunique as unique
      from pg_catalog.pg_index i join pg_catalog.pg_class c on c.oid = i.indexrelid
      where i.indrelid = 'weft_index.keys'::regclass and c.relname like 'contact_index_%'
      order by c.relname`,
  );
  return rows.rows;
}

async function preparedJob() {
  const owner = "fixture-worker";
  const claim = await work({ owner, stopAfterClaim: true });
  if (claim.claimed === null) throw new Error("Missing job claim");
  const job = claim.claimed;
  const id = await withCompany(indexer, company, async (client) => {
    const result = await client.query<{ id: string }>(
      "select id from weft.contact_index_prepare($1,$2,1)",
      [job, owner],
    );
    const build = result.rows[0]?.id;
    if (build === undefined) throw new Error("Missing build");
    await copyContactIndexSnapshot(client, company, build, { id: job, owner, attempt: 1 });
    return build;
  });
  const expire = () =>
    admin.query("update weft.jobs set lease_expires_at = clock_timestamp() where id = $1", [job]);
  return { id, job, owner, expire };
}

it("builds a searchable index over S21 values without changing existing role grants or pinning", async () => {
  await set(visible, "C-01", sales);
  await publishContactFields(
    business,
    company,
    owner,
    JSON.stringify({
      ...schema,
      properties: { ...schema.properties, extra: { type: "boolean" } },
    }),
    "team",
  );
  await set(hidden, "C-01");
  const slots = () =>
    admin
      .query(
        "select contact_id,version_id,data from weft.contact_custom_values order by contact_id",
      )
      .then((result) => result.rows);
  const pinned = await slots();
  expect(pinned[0]?.version_id).not.toBe(pinned[1]?.version_id);
  await migrateS22();
  expect(await sessionGrants(oldBusiness)).toEqual(originalGrants);
  const list = await withCompany(business, company, async (client) => {
    await client.query("select weft.prove_session($1)", [sales.credential.session]);
    return client.query(
      "select id,name from weft.contacts_for(null,null,null,null,null,null,null,null,25)",
    );
  });
  expect(list.rows).toEqual([{ id: visible, name: "Lin" }]);
  expect(await search("C-01")).toEqual([]);
  await request();
  expect(await status()).toMatchObject({
    active: null,
    state: "queued",
    pending: "search",
    reason: null,
  });
  const result = await work();
  expect(result.finished).toBe(result.claimed);
  expect(await status()).toMatchObject({
    active: "search",
    state: "ready",
    pending: null,
    reason: null,
  });
  expect(await catalog()).toEqual([
    { name: expect.stringMatching(/^contact_index_[a-f0-9]{32}_s$/), valid: true, unique: false },
  ]);
  expect(await search("C-01")).toEqual(
    [
      { id: visible, name: "Lin" },
      { id: hidden, name: "Ari" },
    ].sort((a, b) => a.id.localeCompare(b.id)),
  );
  for (const actor of [sales, manager]) {
    expect(await search("C-01", actor)).toEqual([]);
    expect(await search("missing", actor)).toEqual([]);
    expect(await search("C-01", actor, randomUUID())).toEqual([]);
    await expect(request("unique", field(), actor)).rejects.toMatchObject({ reason: "database" });
  }
  expect(await slots()).toEqual(pinned);
  await set(visible, "C-02", sales);
  expect(await search("C-01")).toEqual([{ id: hidden, name: "Ari" }]);
  expect(await search("C-02")).toEqual([{ id: visible, name: "Lin" }]);
});

it("keeps the previous search index on a duplicate failure and safely enables uniqueness on retry", async () => {
  await migrateS22();
  await set(visible, "C-01", sales);
  await set(hidden, "C-01");
  await request();
  await work();
  const previous = await catalog();
  await request("unique");
  await work();
  expect(await catalog()).toEqual(previous);
  expect(await status()).toMatchObject({
    active: "search",
    state: "failed",
    pending: "unique",
    reason: "duplicates",
  });
  await set(hidden, "C-02");
  await request("unique");
  await work();
  expect(await status()).toMatchObject({ active: "unique", state: "ready", reason: null });
  expect((await catalog()).map(({ unique, valid }) => ({ unique, valid }))).toEqual([
    { unique: false, valid: true },
    { unique: true, valid: true },
  ]);
  await expect(set(visible, "C-02")).rejects.toMatchObject({ problem: "duplicate" });
  for (const value of ["C-02", "C-03", null]) {
    await expect(set(visible, value, sales)).rejects.toMatchObject({ reason: "database" });
  }
  const own = await readContactCustomFields(business, company, sales, visible);
  expect(own?.fields[0]).toMatchObject({ value: '"C-01"', edit: false });
  expect(await readContactCustomFields(business, company, sales, hidden)).toBeNull();
  expect(await search("C-01")).toEqual([{ id: visible, name: "Lin" }]);
});

it("resumes a leased build with an invalid index and removes invalid indexes after exhausted claims", async () => {
  await migrateS22();
  await set(visible, "C-01");
  await set(hidden, "C-01");
  await request("unique");
  const interrupted = await preparedJob();
  const connection = await indexer.connect();
  const invalid = contactIndexName(interrupted.id, true);
  try {
    await expect(
      connection.query(
        `create unique index concurrently ${invalid} on weft_index.keys (company_id,key)
        where build_id = '${interrupted.id}'::uuid`,
      ),
    ).rejects.toMatchObject({ code: "23505" });
  } finally {
    connection.release();
  }
  expect(await catalog()).toEqual([{ name: invalid, valid: false, unique: true }]);
  await interrupted.expire();
  await work();
  expect(await catalog()).toEqual([]);
  expect(await status()).toMatchObject({ active: null, state: "failed", reason: "duplicates" });
  await request("unique");
  const abandoned = await preparedJob();
  const leftover = contactIndexName(abandoned.id, true);
  const ddl = await indexer.connect();
  try {
    await expect(
      ddl.query(
        `create unique index concurrently ${leftover} on weft_index.keys (company_id,key)
        where build_id = '${abandoned.id}'::uuid`,
      ),
    ).rejects.toMatchObject({ code: "23505" });
  } finally {
    ddl.release();
  }
  await admin.query("update weft.jobs set attempts = 5 where id = $1", [abandoned.job]);
  await abandoned.expire();
  expect((await work()).claimed).toBeNull();
  expect(await catalog()).toEqual([]);
  expect(await status()).toMatchObject({ active: null, state: "failed", reason: "worker" });
});

it("supersedes a staged build after a value change or additive schema publication", async () => {
  await migrateS22();
  await set(visible, "C-01");
  await request();
  const staleValue = await preparedJob();
  await set(visible, "C-02");
  await staleValue.expire();
  await work();
  expect(await status()).toMatchObject({ state: "superseded", reason: "values_changed" });
  expect(await catalog()).toEqual([]);
  await request();
  const staleSchema = await preparedJob();
  await publishContactFields(
    business,
    company,
    owner,
    JSON.stringify({
      ...schema,
      properties: { ...schema.properties, extra: { type: "string" } },
    }),
    "team",
  );
  await staleSchema.expire();
  await work();
  expect(await status()).toMatchObject({ state: "superseded", reason: "version_changed" });
  expect(await catalog()).toEqual([]);
});

it("enforces field and in-flight limits at the boundary, with one build per field", async () => {
  await migrateS22();
  const limits = (await readContactCustomSettings(business, company, owner))?.indexLimits;
  expect(limits).toMatchObject({ fields: 8, inFlight: 2 });
  await request("search", field(0));
  await expect(request("unique", field(0))).rejects.toMatchObject({ problem: "limit" });
  await request("search", field(1));
  await expect(request("search", field(2))).rejects.toMatchObject({ problem: "limit" });
  await work();
  await work();
  for (let i = 2; i < 8; i++) {
    await request("search", field(i));
    await work();
  }
  expect((await catalog()).length).toBe(8);
  await expect(request("search", field(8))).rejects.toMatchObject({ problem: "limit" });
  await request("unique", field(0));
  await work();
  expect(await status()).toMatchObject({ state: "ready", active: "unique" });
  const visits = (await readContactCustomFields(business, company, owner, visible))?.fields.find(
    (f) => f.key === "visits",
  );
  await expect(request("search", visits?.id ?? "")).rejects.toMatchObject({ reason: "database" });
  const fact = await admin.query(
    "select count(*)::integer as n from weft.audit_facts where action_id = 'core.contact_custom_type.index_requested' and outcome = 'succeeded'",
  );
  expect(fact.rows).toEqual([{ n: 9 }]);
});

it("keeps reserved values and restores search visibility on the original contact after merge undo", async () => {
  await migrateS22();
  await set(visible, "C-01");
  await set(hidden, "C-02");
  await request("unique");
  await work();
  await mergeContacts(business, company, owner, visible, hidden);
  expect(await search("C-01")).toEqual([{ id: visible, name: "Lin" }]);
  expect(await search("C-02")).toEqual([]);
  await expect(set(visible, "C-02")).rejects.toMatchObject({ problem: "duplicate" });
  const merge = (await readRecordHistory(business, company, owner, "contact", visible))?.rows.find(
    (row) => row.action === "core.contact.merged",
  );
  if (merge === undefined) throw new Error("Missing merge fact");
  await undoHistory(business, company, owner, "contact", visible, merge.id);
  expect(await search("C-02")).toEqual([{ id: hidden, name: "Ari" }]);
});

it("keeps the DDL role isolated and can provision and migrate the installation again", async () => {
  await migrateS22();
  // Advisory locks belong to one database. createTestDatabase provisions on
  // DATABASE_URL, so this second provision must use that same database.
  // The throwaway admin connection takes a different lock, and ALTER ROLE
  // can then fail with "tuple concurrently updated".
  const rolesAdmin = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await rolesAdmin.connect();
  try {
    await provisionRoles(rolesAdmin);
  } finally {
    await rolesAdmin.end();
  }
  await migrateS22();
  await expect(
    withCompany(indexer, company, (client) => client.query("select name from weft.contacts")),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(business.query("select key from weft_index.keys")).rejects.toMatchObject({
    code: "42501",
  });
  await expect(jobs.query("select weft.contact_index_cleanup_candidate()")).rejects.toMatchObject({
    code: "42501",
  });

  const privileged = new pg.Pool({ connectionString: db.adminUrl });
  try {
    await expect(runOnce(jobs, company, { indexer: privileged })).rejects.toThrow(
      "index statements require the indexer login",
    );
  } finally {
    await privileged.end();
  }

  // Keep the unexpected ownership visible only to this provisioning check.
  await admin.query("begin");
  try {
    await admin.query(`create table weft_index.fixture_unexpected (id integer);
      alter table weft_index.fixture_unexpected owner to weft_indexer`);
    await expect(provisionRoles(admin)).rejects.toThrow("weft_indexer owns");
  } finally {
    await admin.query("rollback");
  }
});

it("refuses a unique value undo while the previous value is reserved and restores it once free", async () => {
  await migrateS22();
  await set(visible, "C-01");
  await request("unique");
  await work();
  await set(visible, "C-02");
  const changed = (
    await readRecordHistory(business, company, owner, "contact", visible)
  )?.rows.find(
    (row) => row.action === "core.contact.custom_value_changed" && row.custom?.value === '"C-02"',
  );
  if (changed === undefined) throw new Error("Missing custom value fact");
  const undo = () => undoHistory(business, company, owner, "contact", visible, changed.id);
  await set(hidden, "C-01");
  await expect(undo()).rejects.toMatchObject({ reason: "database" });
  expect(await search("C-02")).toEqual([{ id: visible, name: "Lin" }]);
  await set(hidden, null);
  await undo();
  expect(await search("C-01")).toEqual([{ id: visible, name: "Lin" }]);
});

it("limits exact search to fifty indexed candidates and returns identical empty results across sites", async () => {
  await migrateS22();
  await set(visible, "shared-code");
  await set(hidden, "east-code");
  await request();
  await work();
  expect(await search("east-code")).toEqual([{ id: hidden, name: "Ari" }]);
  expect(await search("east-code", sales)).toEqual(await search("unknown", sales));
  expect(await search("east-code", sales)).toEqual([]);

  const bulk = await admin.query<{ id: string; name: string }>(
    `insert into weft.contacts (id,company_id,kind,name,site_id,assignee,created_by,status_id)
     select gen_random_uuid(),$1,'person','Fixture ' || i,$2,$3,$3,c.status_id
     from generate_series(1,51) i cross join weft.contacts c where c.id = $4
     returning id,name`,
    [company, east, owner.id, visible],
  );
  // A privileged fixture writer uses the same value trigger, in tenant context.
  await admin.query("begin");
  try {
    await admin.query("select set_config('weft.company_id',$1,true)", [company]);
    await admin.query(
      `insert into weft.contact_custom_values (company_id,contact_id,field_id,version_id,data)
       select $1,c.id,$2,v.version_id,'"shared-code"'::jsonb
       from unnest($3::uuid[]) as c(id) cross join weft.contact_custom_values v
       where v.contact_id = $4 and v.field_id = $2`,
      [company, field(), bulk.rows.map((row) => row.id), visible],
    );
    await admin.query("commit");
  } catch (error) {
    await admin.query("rollback");
    throw error;
  }
  expect(await search("shared-code")).toEqual(
    [...bulk.rows, { id: visible, name: "Lin" }]
      .sort((a, b) => a.id.localeCompare(b.id))
      .slice(0, 50),
  );
  expect(await search("shared")).toEqual([]);
  expect(await search("shared-code", sales)).toEqual([]);
});

it("runs projection triggers under a restricted role and leaves contact protection intact", async () => {
  await migrateS22();
  await set(visible, "C-01");
  await request();
  await work();
  const ddl = await db.connect(INDEXER_ROLE);
  // These invoker functions check both entry paths into table-owned code.
  // The fixture owns them so the shared indexer login owns no extra objects.
  await admin.query(`
    create table weft_index.observed_access (path text, role_name text);
    grant insert on weft_index.observed_access to weft_indexer;

    create function weft_index.check_projection_access(p_path text) returns boolean
      language plpgsql set search_path = '' as $$
    begin
      if current_user <> 'weft_indexer' then
        raise exception 'unexpected projection accessor %', current_user;
      end if;
      begin
        alter function weft.contact_index_batch(uuid,text,integer,uuid) security invoker;
        raise exception 'projection accessor could change worker function security';
      exception when insufficient_privilege then
        insert into weft_index.observed_access values (p_path,current_user);
      end;
      return true;
    end
    $$;

    create function weft_index.check_projection_writer() returns trigger
      language plpgsql set search_path = '' as $$
    begin
      perform weft_index.check_projection_access('trigger');
      return null;
    end
    $$;

    revoke all on function weft_index.check_projection_access(text),
      weft_index.check_projection_writer() from public;
    grant execute on function weft_index.check_projection_access(text),
      weft_index.check_projection_writer() to weft_indexer
  `);
  await ddl.query(`
    create trigger check_projection_writer
      after insert or update or delete on weft_index.keys
      for each statement execute function weft_index.check_projection_writer();
    create policy check_projection_policy on weft_index.keys as restrictive to weft_indexer,weft_migrator
      using (weft_index.check_projection_access('policy'))
      with check (weft_index.check_projection_access('policy'));
    grant select,insert,update,delete on weft_index.keys to weft_migrator;
    create policy projection_fixture_owner on weft_index.keys to weft_migrator using (true) with check (true)
  `);
  const observed = async () =>
    (
      await admin.query(
        "select distinct path,role_name from weft_index.observed_access order by path",
      )
    ).rows;
  try {
    await set(visible, "C-02");
    expect(await search("C-02")).toEqual([{ id: visible, name: "Lin" }]);
    expect(await observed()).toEqual([]);

    // Prove both objects run during the actual worker copy and an indexer
    // read, and neither can change a trusted function's mode.
    await request("unique");
    await work();
    expect(await status()).toMatchObject({ state: "ready", active: "unique" });
    await ddl.query("select contact_id from weft_index.keys");
    expect(await observed()).toEqual([
      { path: "policy", role_name: "weft_indexer" },
      { path: "trigger", role_name: "weft_indexer" },
    ]);
    const workerFunction = await admin.query(
      `select prosecdef as definer,pg_get_userbyid(proowner) as owner from pg_catalog.pg_proc
       where oid = 'weft.contact_index_batch(uuid,text,integer,uuid)'::regprocedure`,
    );
    expect(workerFunction.rows).toEqual([{ definer: true, owner: MIGRATOR_ROLE }]);

    await admin.query("truncate weft_index.observed_access");
    // Simulate the changed mode explicitly with the fixture admin. Even then,
    // a live write and search never call the worker export or its DDL table.
    await admin.query(
      "alter function weft.contact_index_batch(uuid,text,integer,uuid) security invoker",
    );
    try {
      await set(visible, "C-03");
      expect(await search("C-03")).toEqual([{ id: visible, name: "Lin" }]);
      expect(await search("C-02")).toEqual([]);
      expect(await observed()).toEqual([]);
    } finally {
      await admin.query(
        "alter function weft.contact_index_batch(uuid,text,integer,uuid) security definer",
      );
    }
    for (const statement of [
      "select key from weft_index_data.keys",
      "update weft_index_data.keys set reserved = false",
      "select name from weft.contacts",
      "update weft.contacts set name = 'Fixture'",
      "alter table weft.contacts disable row level security",
    ]) {
      await expect(ddl.query(statement)).rejects.toMatchObject({ code: "42501" });
    }
    const flags = await admin.query(
      `select relrowsecurity as enabled,relforcerowsecurity as forced
       from pg_catalog.pg_class where oid = 'weft.contacts'::regclass`,
    );
    expect(flags.rows).toEqual([{ enabled: true, forced: true }]);
  } finally {
    await ddl.query(`drop trigger check_projection_writer on weft_index.keys;
      drop policy check_projection_policy on weft_index.keys;
      drop policy projection_fixture_owner on weft_index.keys;
      revoke all on weft_index.keys from weft_migrator`);
    await admin.query(`drop function weft_index.check_projection_writer();
      drop function weft_index.check_projection_access(text);
      drop table weft_index.observed_access`);
  }
});

it("rejects unique activation when the worker copy omits a duplicate", async () => {
  await migrateS22();
  await set(visible, "C-01");
  await set(hidden, "C-01");
  await request();
  await work();
  await request("unique");
  const pending = await preparedJob();
  const ddl = await db.connect(INDEXER_ROLE);
  await ddl.query("delete from weft_index.keys where build_id = $1 and contact_id = $2", [
    pending.id,
    hidden,
  ]);
  // The disposable indexes now look valid. Activation still checks the
  // protected snapshot and leaves the earlier search generation active.
  await ddl.query(`create unique index concurrently ${contactIndexName(pending.id, true)}
    on weft_index.keys (company_id,key) where build_id = '${pending.id}'::uuid`);
  await ddl.query(`create index concurrently ${contactIndexName(pending.id, false)}
    on weft_index.keys (company_id,key,contact_id) where build_id = '${pending.id}'::uuid and live`);
  await expect(
    withCompany(indexer, company, (client) =>
      client.query("select weft.contact_index_finish($1,$2,1,null)", [pending.job, pending.owner]),
    ),
  ).rejects.toMatchObject({ code: "23505" });
  expect(await status()).toMatchObject({ state: "building", active: "search", pending: "unique" });
  expect((await search("C-01")).map(({ name }) => name).sort()).toEqual(["Ari", "Lin"]);
  await pending.expire();
  await work();
  expect(await status()).toMatchObject({ state: "failed", active: "search", reason: "duplicates" });
});

it("retries after a concurrent index lock timeout and replaces the invalid index", async () => {
  await migrateS22();
  await set(visible, "C-01");
  await request();
  const snapshot = await db.connect("admin");
  await snapshot.query("begin isolation level repeatable read");
  try {
    await snapshot.query("select count(*) from weft.contacts");
    const result = await work();
    expect(result.claimed).not.toBeNull();
    expect(result.finished).toBeNull();
    expect(await status()).toMatchObject({ state: "building", active: null, reason: null });
    expect(await catalog()).toEqual([
      {
        name: expect.stringMatching(/^contact_index_[a-f0-9]{32}_s$/),
        valid: false,
        unique: false,
      },
    ]);
    const lease = await admin.query("select state,attempts from weft.jobs where id = $1", [
      result.claimed,
    ]);
    expect(lease.rows).toEqual([{ state: "leased", attempts: 1 }]);
    await admin.query("update weft.jobs set lease_expires_at = clock_timestamp() where id = $1", [
      result.claimed,
    ]);
  } finally {
    await snapshot.query("rollback");
  }
  const retried = await work();
  expect(retried.finished).toBe(retried.claimed);
  expect(await status()).toMatchObject({ state: "ready", active: "search", reason: null });
  expect(await search("C-01")).toEqual([{ id: visible, name: "Lin" }]);
  const attempts = await admin.query("select state,attempts from weft.jobs where id = $1", [
    retried.claimed,
  ]);
  expect(attempts.rows).toEqual([{ state: "succeeded", attempts: 2 }]);
});

it("leaves an index job unclaimed while the DDL lock is held and processes ordinary jobs", async () => {
  await migrateS22();
  await request();
  expect((await runOnce(jobs, company)).claimed).toBeNull();
  const holder = await db.connect(INDEXER_ROLE);
  await holder.query("select pg_advisory_lock(hashtextextended('weft.contact_index.ddl',0))");
  try {
    await admin.query(
      "insert into weft.jobs (company_id,kind,payload,state) values ($1,'core.ping','{}','queued')",
      [company],
    );
    const ping = await work();
    expect(ping.claimed).not.toBeNull();
    expect(ping.finished).toBe(ping.claimed);
    for (let n = 0; n < 6; n++) expect((await work()).claimed).toBeNull();
    const queued = await admin.query(
      "select state,attempts,lease_owner from weft.jobs where kind = 'core.index.build'",
    );
    expect(queued.rows).toEqual([{ state: "queued", attempts: 0, lease_owner: null }]);
  } finally {
    await holder.query("select pg_advisory_unlock(hashtextextended('weft.contact_index.ddl',0))");
  }
  const pass = await work();
  expect(pass.claimed).not.toBeNull();
  expect(pass.finished).toBe(pass.claimed);
  expect(await status()).toMatchObject({ state: "ready", active: "search" });
  const built = await admin.query("select state,attempts from weft.jobs where id = $1", [
    pass.claimed,
  ]);
  expect(built.rows).toEqual([{ state: "succeeded", attempts: 1 }]);
});
