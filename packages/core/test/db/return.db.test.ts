// SPDX-License-Identifier: AGPL-3.0-only
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { checksumOf, loadShippedMigrations, migrate } from "../../src/admin.ts";
import {
  ASSISTANT_ROLE,
  assertRuntimeConnection,
  BUSINESS_ROLE,
  createContact,
  createPool,
  INDEXER_ROLE,
  JOBS_ROLE,
  MIGRATOR_ROLE,
  RUNTIME_ROLE,
  readBundles,
  readContacts,
  setPersonRoles,
  withCompany,
} from "../../src/index.ts";
import { buildIndex, contactIndexName } from "../../src/index-build-worker.ts";
import { keyFingerprint, publicDer } from "../../src/plugin-runner/report-key.ts";
import { checkReturnStartup } from "../../src/pool.ts";
import { type ReturnApproval, returnApproval } from "../../src/return-approval.ts";
import * as catalog from "../../src/return-catalog.ts";
import { inventory } from "../../src/return-catalog.ts";
import { checkReturn, ISOLATION, isolationDigest } from "../../src/return-check.ts";
import { createTestDatabase } from "../../src/testing.ts";
import { interactiveTeam } from "./interactive-fixture.ts";

const from = "a".repeat(40);
const to = "b".repeat(40);
const roles = [RUNTIME_ROLE, BUSINESS_ROLE, JOBS_ROLE, ASSISTANT_ROLE, INDEXER_ROLE] as const;
const signature = "weft.future_feature()";
const extra = { role: BUSINESS_ROLE, grant: `function ${signature}: EXECUTE` };

async function fixture() {
  const db = await createTestDatabase();
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await db.drop();
  });
  const admin = await db.connect("admin");
  expect(await isolationDigest(admin, { added: [], functions: [], replaced: [] })).toBe(ISOLATION);
  const base = await inventory(admin);
  const shipped = await loadShippedMigrations();
  const next = shipped.length + 1;
  const extension = [
    {
      version: next,
      name: `${String(next).padStart(4, "0")}_feature`,
      sql: `
      alter table weft.companies add column future_value text;
      create function weft.future_feature() returns int language sql security definer set search_path='' as 'select 1';
      revoke all on function weft.future_feature() from public;
      grant execute on function weft.future_feature() to weft_business;`,
    },
    {
      version: next + 1,
      name: `${String(next + 1).padStart(4, "0")}_more`,
      sql: "alter table weft.companies add column more text",
    },
  ];
  const migrator = await db.connect(MIGRATOR_ROLE);
  vi.stubEnv("WEFT_VERSION", from);
  await migrate(migrator, [...shipped, ...extension]);
  vi.stubEnv("WEFT_VERSION", to);
  const definition = (
    await admin.query("select pg_get_functiondef('weft.future_feature()'::regprocedure) as body")
  ).rows[0].body;
  const added = (await inventory(admin))
    .filter(
      (o) =>
        o.kind === "column" &&
        ["weft.companies.more", "weft.companies.future_value"].includes(o.name),
    )
    .map(({ kind, name, checksum }) => ({ kind, name, checksum }));
  const approval: ReturnApproval = {
    issuedAt: new Date().toISOString(),
    added,
    replaced: [],
    schema: "weft.return.v1",
    from,
    to,
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
    journal: { state: 1, operations: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] },
    migrations: extension.map(({ version, name, sql }) => ({
      version,
      name,
      checksum: checksumOf(sql),
    })),
    functions: [{ signature, checksum: checksumOf(definition) }],
    grants: [extra],
  };
  const dir = await mkdtemp(join(tmpdir(), "weft-return-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "approval.json");
  const keys = join(dir, "keys.json");
  const signer = generateKeyPairSync("ed25519");
  const other = generateKeyPairSync("ed25519");
  const encode = (key: typeof signer) => publicDer(key.publicKey).toString("base64");
  await writeFile(keys, JSON.stringify({ active: encode(signer), retired: [encode(other)] }));
  const signed = (patch: Partial<ReturnApproval> = {}, key = signer) => {
    const value = { ...approval, ...patch };
    return {
      approval: value,
      reviewerKey: keyFingerprint(key.publicKey),
      signature: sign(null, Buffer.from(JSON.stringify(value)), key.privateKey).toString("base64"),
    };
  };
  const write = (value: unknown) => writeFile(path, JSON.stringify(value));
  await write(signed());
  function enable() {
    vi.stubEnv("WEFT_RETURN_KEYS", keys);
    vi.stubEnv("WEFT_RETURN_FROM", from);
    vi.stubEnv("WEFT_RETURN_APPROVAL", path);
  }
  async function connect(role: (typeof roles)[number] = RUNTIME_ROLE) {
    const pool = createPool(db.urlFor(role), { role });
    try {
      await pool.query("select 1");
    } finally {
      await pool.end();
    }
  }
  return {
    db,
    admin,
    migrator,
    shipped,
    approval,
    signed,
    write,
    other,
    enable,
    connect,
    next,
    base,
  };
}

it("starts all roles without undoing writes, revocation or company isolation", async () => {
  const { db, admin, migrator, shipped, enable, connect } = await fixture();
  const company = randomUUID(),
    other = randomUUID();
  const { business, owner, seller, site } = await interactiveTeam(db, company, "sample", "sample");
  await createContact(business, company, seller, {
    name: "Visitor",
    siteId: site,
    kind: "person",
    source: "walk_in",
  });
  expect(await readContacts(business, company, seller)).toHaveLength(1);
  await setPersonRoles(business, company, owner, seller.id, []);

  await admin.query("update weft.companies set future_value='kept' where id=$1", [company]);
  await expect(migrate(migrator, shipped)).rejects.toThrow(/newer/);
  await expect(connect(BUSINESS_ROLE)).rejects.toThrow(/future_feature/);
  await expect(connect(JOBS_ROLE)).rejects.toThrow(/needs a signed return approval/);
  enable();
  await expect(migrate(migrator, shipped)).rejects.toThrow(/startup only/);
  const pools = roles.map((role) => createPool(db.urlFor(role), { role }));
  const [runtime, web] = pools;
  if (!web || !runtime) throw new Error();
  try {
    await checkReturnStartup(...pools);
    expect(runtime.options.maxLifetimeSeconds).toBe(60);
    const pid = async () => (await runtime.query("select pg_backend_pid() as pid")).rows[0].pid;
    const initial = await pid();
    await withCompany(runtime, company, (c) => c.query("select pg_advisory_lock(42)"));
    expect(await pid()).not.toBe(initial);
    const clean = await pid();
    await withCompany(runtime, company, (c) => c.query("select 1"));
    expect(await pid()).toBe(clean);
    // Seed a second company only after startup, on this disposable database.
    // Already open sessions must still enforce company and person boundaries.
    await admin.query("drop index weft.companies_one_company");
    await admin.query("insert into weft.companies(id,name) values ($1,'Other')", [other]);
    expect(await readBundles(web, company, seller)).toEqual([]);
    expect(await readContacts(web, company, seller)).toEqual([]);
    expect(await readContacts(web, company, owner)).toHaveLength(1);
    expect(await readContacts(web, other, owner)).toEqual([]);
    for (const id of [company, other]) {
      const result = await withCompany(runtime, id, (c) =>
        c.query("select id,future_value from weft.companies"),
      );
      expect(result.rows).toEqual([{ id, future_value: id === company ? "kept" : null }]);
    }
    const now = vi.spyOn(performance, "now").mockReturnValue(performance.now() + 16_000);
    try {
      await expect(connect()).rejects.toThrow(/isolation/);
    } finally {
      now.mockRestore();
    }
  } finally {
    await Promise.all(pools.map((p) => p.end()));
  }
}, 60000);

it("accepts only the live authority, exact pair, sequence, grant and journal", async () => {
  const { approval, enable, write, signed, other, connect } = await fixture();
  enable();
  for (const envelope of [
    { approval },
    { ...signed(), approval: { ...approval, from: to } },
    signed({}, other),
    signed({}, generateKeyPairSync("ed25519")),
  ]) {
    await write(envelope);
    await expect(returnApproval()).rejects.toThrow(/signature/);
  }
  for (const [patch, problem] of [
    [{ to: from }, /pair/],
    [{ from: "c".repeat(40) }, /pair/],
    [{ to: "d".repeat(40) }, /pair/],
    [{ issuedAt: new Date(Date.now() + 300000).toISOString() }, /expired/],
    [{ expiresAt: new Date(Date.now() + 86401000).toISOString() }, /expired/],
    [{ added: [] }, /isolation/],
    [
      {
        added: [
          ...approval.added,
          { kind: "column", name: "weft.companies.absent", checksum: "0".repeat(64) },
        ],
      },
      /Missing declared/,
    ],
    [{ added: approval.added.map((a) => ({ ...a, kind: "policy" })) }, /object additions/],
    [{ added: approval.added.map((a) => ({ ...a, checksum: "0".repeat(64) })) }, /object checksum/],
    [{ expiresAt: new Date(0).toISOString() }, /expired/],
    [{ journal: { ...approval.journal, state: 2 } }, /journal/],
    [{ journal: { ...approval.journal, operations: [1] } }, /journal/],
    [{ migrations: [...approval.migrations].reverse() }, /sequence/],
    [{ migrations: approval.migrations.slice(1) }, /gap/],
    [{ migrations: approval.migrations.slice(0, 1) }, /missing return migration/],
    [
      { migrations: approval.migrations.map((m) => ({ ...m, checksum: "0".repeat(64) })) },
      /checksum mismatch/,
    ],
    [{ grants: [] }, /Unexpected return grant/],
    [{ grants: [extra, { ...extra, role: ASSISTANT_ROLE }] }, /Missing return grant/],
    [{ grants: [{ ...extra, role: "PUBLIC" }] }, /runtime role/],
    [{ grants: [{ ...extra, grant: "table weft.companies: TRUNCATE" }] }, /new function/],
    [{ functions: [], grants: [] }, /isolation mismatch/],
  ] as const) {
    await write(signed(patch as Partial<ReturnApproval>));
    await expect(connect()).rejects.toThrow(problem);
  }
}, 60000);

it("rechecks the live catalog and ledger before lending a connection", async () => {
  const { db, admin, enable, connect, next } = await fixture();
  enable();
  await connect();
  const elevated = createPool(db.adminUrl);
  try {
    await expect(elevated.query("select 1")).rejects.toThrow(/superuser/);
  } finally {
    await elevated.end();
  }
  await admin.query("select pg_advisory_lock(hashtextextended('weft.migrations', 0))");
  await expect(connect()).rejects.toThrow(/migrations are running/);
  await admin.query("select pg_advisory_unlock_all()");
  for (const [sql, undo, problem] of [
    [
      "grant execute on function weft.future_feature() to weft_business with grant option",
      "revoke grant option for execute on function weft.future_feature() from weft_business",
      /Unexpected return grant/,
    ],
    [
      "grant execute on function weft.future_feature() to public",
      "revoke execute on function weft.future_feature() from public",
      /PUBLIC/,
    ],
    [
      "grant execute on function weft.future_feature() to weft_jobs",
      "revoke execute on function weft.future_feature() from weft_jobs",
      /Unexpected return grant/,
    ],
    [
      "revoke execute on function weft.future_feature() from weft_business",
      "grant execute on function weft.future_feature() to weft_business",
      /Missing return grant/,
    ],
    [
      "revoke select on weft.companies from weft_jobs",
      "grant select on weft.companies to weft_jobs",
      /Missing return grant/,
    ],
    [
      "alter table weft.companies no force row level security",
      "alter table weft.companies force row level security",
      /RLS/,
    ],
    [
      "create policy extra on weft.companies using (true)",
      "drop policy extra on weft.companies",
      /isolation/,
    ],
    [
      "alter function weft.future_feature() owner to postgres",
      "alter function weft.future_feature() owner to weft_migrator",
      /owner/,
    ],
    [
      "alter function weft.future_feature() set search_path=public",
      "alter function weft.future_feature() set search_path='' ",
      /search_path/,
    ],
    [
      "alter function weft.my_bundles() cost 999",
      "alter function weft.my_bundles() cost 100",
      /isolation/,
    ],
    [
      `comment on view weft.migration_history is '${to}'`,
      `comment on view weft.migration_history is '${from}'`,
      /database release/,
    ],
    [
      `update weft_meta.schema_migrations set applied_at='epoch' where version=${next + 1}`,
      `update weft_meta.schema_migrations set applied_at=now() where version=${next + 1}`,
      /order/,
    ],
    [
      `update weft_meta.schema_migrations set version=${next + 3} where version=${next}`,
      `update weft_meta.schema_migrations set version=${next} where version=${next + 3}`,
      /order/,
    ],
  ] as const) {
    await admin.query(sql);
    await expect(connect(ASSISTANT_ROLE), sql).rejects.toThrow(problem);
    await admin.query(undo);
  }
  await connect(INDEXER_ROLE);
  const bad = createPool(`${db.urlFor(RUNTIME_ROLE)}?options=-csearch_path%3Dpublic`);
  try {
    await expect(bad.query("select 1")).rejects.toThrow(/search_path/);
  } finally {
    await bad.end();
  }
}, 60000);

it("refuses changes to enforcement, session defaults and external access", async () => {
  const { db, admin, approval } = await fixture();
  const external = admin.escapeIdentifier(`external_${randomUUID()}`);
  const database = admin.escapeIdentifier(db.name);
  for (const [sql, problem] of [
    ["set local session_replication_role=replica", /session_replication_role/],
    ["grant set on parameter session_replication_role to weft_runtime", /parameter privilege/],
    [
      `alter role weft_jobs in database ${database} set session_replication_role=replica`,
      /default setting/,
    ],
    ["alter role weft_assistant reset lock_timeout", /default setting/],
    ["grant execute on function pg_catalog.pg_read_file(text) to weft_business", /pg_catalog/],
    ["grant select on pg_catalog.pg_authid to weft_jobs", /pg_catalog/],
    ["revoke select on pg_catalog.pg_type from public", /pg_catalog/],
    [`create role ${external}; grant weft_business to ${external}`, /external role/],
    [`create role ${external}; grant select on weft.companies to ${external}`, /external grant/],
    ["grant select on weft.companies to pg_monitor", /external grant/],
    ["grant select(name) on weft.companies to pg_monitor", /external grant/],
    ["grant execute on function weft.my_bundles() to pg_monitor", /external grant/],
    [
      "create foreign data wrapper example; grant usage on foreign data wrapper example to pg_monitor",
      /foreign/,
    ],
    [
      "create foreign data wrapper example; create server remote foreign data wrapper example; grant usage on foreign server remote to weft_business",
      /foreign/,
    ],
    ["select lo_create(10001); grant select on large object 10001 to pg_monitor", /large object/],
    [`grant temporary on database ${database} to public`, /isolation/],
    ["grant usage on schema weft to public", /isolation/],
    ["alter table weft.personal_documents disable trigger rights_guard", /isolation/],
    ["alter table weft.payment_events disable trigger user", /isolation/],
    ["create rule skip_delete as on delete to weft.companies do instead nothing", /isolation/],
    [
      "alter table weft.sales_print_settings drop constraint sales_print_settings_terms",
      /isolation/,
    ],
    ["drop index weft.companies_one_company", /isolation/],
    ["alter table weft.companies alter column name set default 'bad'", /isolation/],
    ["alter view weft.migration_history set(security_barrier=true)", /isolation/],
    [
      "set local role weft_migrator; create view weft.extra as select 1 as id; reset role",
      /isolation/,
    ],
    [
      `create function public.event_handler() returns event_trigger language plpgsql as 'begin end';
    create event trigger extra on ddl_command_end execute function public.event_handler()`,
      /isolation/,
    ],
    [
      `create function public.external_default() returns text language sql as $$select 'bad'::text$$;
    alter table weft.companies alter column name set default public.external_default()`,
      /isolation/,
    ],
  ] as const) {
    await admin.query("begin");
    try {
      await admin.query(sql);
      await expect(checkReturn(admin, RUNTIME_ROLE, approval), sql).rejects.toThrow(problem);
    } finally {
      await admin.query("rollback");
    }
  }
}, 60000);

it("binds both sides of a replacement and preserves function attributes", async () => {
  const { admin, base, approval, enable, signed, write, connect } = await fixture();
  enable();
  const signature = "weft.my_bundles()";
  const old = base.find((o) => o.name === signature);
  if (!old) throw new Error("Missing test function");
  const body = (
    await admin.query("select pg_get_functiondef('weft.my_bundles()'::regprocedure) as body")
  ).rows[0].body;
  await admin.query(body.replace("begin", "begin /* revised */"));
  const replacement = async () => {
    const live = (await inventory(admin)).find((o) => o.name === signature);
    if (!live) throw new Error("Missing replacement");
    return { signature, from: old.checksum, to: live.checksum };
  };
  const change = await replacement();
  await expect(connect()).rejects.toThrow(/isolation/);
  await write(signed({ replaced: [change] }));
  await connect();
  await write(signed({ replaced: [{ ...change, from: "0".repeat(64) }] }));
  await expect(connect()).rejects.toThrow(/isolation/);
  await write(signed({ replaced: [{ ...change, to: "0".repeat(64) }] }));
  await expect(connect()).rejects.toThrow(/replacement checksum/);
  for (const [sql, problem] of [
    ["alter function weft.my_bundles() cost 999", /isolation/],
    ["alter function weft.my_bundles() security invoker", /isolation/],
    ["alter function weft.my_bundles() set search_path=public", /search_path/],
    ["alter function weft.my_bundles() owner to postgres", /owner/],
    ["revoke execute on function weft.my_bundles() from weft_migrator", /isolation/],
    [
      `set local role weft_migrator;
      drop function weft.my_bundles();
      create function weft.my_bundles()
      returns table(resource text, operation text, fields text[], scope text, extra text)
      language plpgsql stable security definer set search_path='' as 'begin return; end';
      revoke all on function weft.my_bundles() from public;
      grant execute on function weft.my_bundles() to weft_business; reset role`,
      /isolation/,
    ],
    [
      `create or replace function weft.my_bundles()
    returns table(resource text, operation text, fields text[], scope text)
    language sql stable security definer set search_path='' as
    'select null::text,null::text,null::text[],null::text'`,
      /isolation/,
    ],
  ] as const) {
    await admin.query("begin");
    try {
      await admin.query(sql);
      await write(signed({ replaced: [await replacement()] }));
      await expect(checkReturn(admin, RUNTIME_ROLE, await returnApproval()), sql).rejects.toThrow(
        problem,
      );
    } finally {
      await admin.query("rollback");
    }
  }
  await write(signed({ replaced: [change] }));
  await admin.query("revoke execute on function weft.my_bundles() from weft_business");
  await expect(connect()).rejects.toThrow(/Missing return grant/);
  await admin.query(`grant execute on function weft.my_bundles() to weft_business;
    set role weft_migrator;
    create function weft.my_bundles(integer) returns int language sql as 'select 1';
    revoke all on function weft.my_bundles(integer) from public;reset role`);
  const overload = (await inventory(admin)).find((o) => o.name === "weft.my_bundles(integer)");
  if (!overload) throw new Error("Missing overload");
  await write(
    signed({
      replaced: [change],
      functions: [...approval.functions, { signature: overload.name, checksum: overload.checksum }],
    }),
  );
  await expect(connect()).rejects.toThrow(/overload/);
}, 60000);

it("accepts only exact concurrent search and unique builds, even before validation", async () => {
  const { db, enable } = await fixture();
  enable();
  const pool = createPool(db.urlFor(INDEXER_ROLE), { role: INDEXER_ROLE });
  const id = randomUUID();
  const search = contactIndexName(id, false),
    unique = contactIndexName(id, true);
  try {
    await checkReturnStartup(pool);
    const client = await pool.connect();
    const verify = () => assertRuntimeConnection(client, INDEXER_ROLE);
    try {
      await buildIndex(client, id, false);
      await buildIndex(client, id, true);
      await verify();
      await client.query(`drop index concurrently weft_index.${search}`);
      await client.query(`drop index concurrently weft_index.${unique}`);
      await verify();
      await client.query(`create index ${search} on weft_index.keys(company_id,key,contact_id)
         where build_id='${randomUUID()}'::uuid and live`);
      await expect(verify()).rejects.toThrow(/isolation/);
      await client.query(`drop index weft_index.${search}`);
      await client.query(`create index ${search} on weft_index.keys(company_id,key)`);
      await expect(verify()).rejects.toThrow(/isolation/);
      await client.query(`drop index weft_index.${search}`);
      await client.query(
        `insert into weft_index.keys select $1,$2,gen_random_uuid(),'a',true from generate_series(1,2)`,
        [randomUUID(), id],
      );
      await expect(buildIndex(client, id, true)).rejects.toMatchObject({ code: "23505" });
      await verify();
      await client.query(`drop index concurrently weft_index.${unique}`);
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}, 60000);

it("requires a bridge release for a new foreign key even when the constraint is declared", async () => {
  const { admin, approval } = await fixture();
  await admin.query(
    "alter table weft.companies add constraint parent_company foreign key(id) references weft.companies(id)",
  );
  const entry = (await inventory(admin)).find(
    (o) => o.kind === "constraint" && o.name === "weft.companies.parent_company",
  );
  if (!entry) throw new Error("Missing test constraint");
  const { kind, name, checksum } = entry;
  await expect(
    checkReturn(admin, RUNTIME_ROLE, {
      ...approval,
      added: [...approval.added, { kind, name, checksum }],
    }),
  ).rejects.toThrow(/isolation/);
}, 60000);

it("shares one scan across roles and blocks all checkouts on stale or failed reviews", async () => {
  const { db, enable, admin, connect } = await fixture();
  enable();
  const pools = roles.map((role) => createPool(db.urlFor(role), { role }));
  const first = pools[0];
  if (!first) throw new Error();
  const scan = vi.spyOn(catalog, "inventory");
  const time = performance.now();
  const now = vi.spyOn(performance, "now").mockReturnValue(time);
  try {
    await Promise.all(pools.map((p) => p.query("select 1")));
    expect(scan).toHaveBeenCalledTimes(1);
    await checkReturnStartup(...pools);
    expect(scan).toHaveBeenCalledTimes(1);
    now.mockReturnValue(time + 15_000);
    scan.mockRejectedValueOnce(new Error("catalog read failed"));
    await expect(first.query("select 1")).rejects.toThrow(/catalog read failed/);
    expect(scan).toHaveBeenCalledTimes(2);
    await admin.query("alter table weft.payment_events disable trigger user");
    await expect(connect()).rejects.toThrow(/isolation/);
    await expect(pools[1]?.connect().then((c) => c.release())).rejects.toThrow(/isolation/);
    await admin.query("alter table weft.payment_events enable trigger user");
    await checkReturnStartup(...pools);
    expect(scan).toHaveBeenCalledTimes(5);
    const expired = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3_700_000);
    try {
      await expect(first.query("select 1")).rejects.toThrow(/Expired return/);
    } finally {
      expired.mockRestore();
    }
  } finally {
    now.mockRestore();
    scan.mockRestore();
    await Promise.all(pools.map((p) => p.end()));
  }
}, 60000);
