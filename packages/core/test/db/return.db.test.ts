// SPDX-License-Identifier: AGPL-3.0-only
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { checksumOf, loadShippedMigrations, migrate } from "../../src/admin.ts";
import {
  ASSISTANT_ROLE,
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
import { keyFingerprint, publicDer } from "../../src/plugin-runner/report-key.ts";
import { checkReturnStartup } from "../../src/pool.ts";
import { type ReturnApproval, returnApproval } from "../../src/return-approval.ts";
import { ISOLATION, isolationDigest } from "../../src/return-check.ts";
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
  expect(await isolationDigest(admin, [])).toBe(ISOLATION);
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
  const approval: ReturnApproval = {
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
  return { db, admin, migrator, shipped, approval, signed, write, other, enable, connect, next };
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
  // This disposable database needs a second company to exercise forced RLS.
  await admin.query("drop index weft.companies_one_company");
  await admin.query("insert into weft.companies(id,name) values ($1,'Other')", [other]);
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
  } finally {
    await Promise.all(pools.map((p) => p.end()));
  }
}, 30000);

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
}, 30000);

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
}, 30000);
