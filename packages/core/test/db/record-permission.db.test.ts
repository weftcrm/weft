// SPDX-License-Identifier: AGPL-3.0-only
// A company record type of a plugin that only people with a permission read.
// The database decides on every path. Synthetic data only.
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { asViewer } from "../../src/contacts.ts";
import type {
  PluginContextTarget,
  PluginInstallResult,
  RecordAccessReview,
} from "../../src/index.ts";
import {
  BUSINESS_ROLE,
  changePlugin,
  createContact,
  createCustomRole,
  createOwner,
  createPerson,
  createPrivatePluginPackage,
  createSite,
  encodePrivateTrustConfig,
  inspectPrivatePluginPackage,
  installPlugin,
  installPrivatePlugin,
  issueInstallCode,
  issuePluginContext,
  JOBS_ROLE,
  listPluginRecords,
  listPlugins,
  loadPrivatePlugin,
  parsePrivateTrustConfig,
  pluginNumber,
  RUNTIME_ROLE,
  readPluginRecord,
  readRoles,
  restorePlugin,
  setPersonRoles,
  setPersonSites,
  withCompany,
  writePluginRecord,
} from "../../src/index.ts";
import { pluginFlow } from "../../src/plugin-runner/flow.ts";
import type { WebActor } from "../../src/testing.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";
import { applyRecordMutant } from "./record-permission.mutants.ts";

const company = randomUUID();
const hash = async () => "hash-of-the-fixture-password";
const STOCK = "workshop.stock";
const TOOLS = "workshop.tools";
const RESERVED = "plugin.reserved";
const example = JSON.parse(
  readFileSync(new URL("../../../../examples/workshop/manifest.json", import.meta.url), "utf8"),
);
const publisher = generateKeyPairSync("ed25519");
const reviewer = generateKeyPairSync("ed25519");
const trust = parsePrivateTrustConfig(
  encodePrivateTrustConfig({
    reviewerActive: reviewer.publicKey,
    publishers: { bottega: [publisher.publicKey] },
  }),
);

let db: TestDatabase;
let runtime: pg.Pool;
let business: pg.Pool;
let jobs: pg.Pool;
let admin: pg.Client;
let owner: WebActor;
/** Works in the workshop: sales, plus a custom role with the permission. */
let maker: WebActor;
/** The same sales role, without the permission. */
let seller: WebActor;
let site: string;
let salesRole: string;
let makerRole: string;

async function actor(personId: string): Promise<WebActor> {
  return {
    kind: "user",
    id: personId,
    credential: { kind: "web" as const, session: await openFullSession(db, personId) },
  };
}

async function member(name: string, roles: string[]) {
  const id = await createPerson(
    business,
    company,
    owner,
    { name, email: `${name.toLowerCase()}@example.test` },
    hash,
  );
  await setPersonRoles(business, company, owner, id, roles);
  await setPersonSites(business, company, owner, id, [site]);
  return actor(id);
}

beforeAll(async () => {
  db = await createTestDatabase();
  runtime = db.pool(RUNTIME_ROLE);
  business = db.pool(BUSINESS_ROLE);
  jobs = db.pool(JOBS_ROLE);
  admin = await db.connect("admin");
  await admin.query("select set_config('weft.company_id',$1,false)", [company]);
  await withCompany(runtime, company, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega')", [company]),
  );
  const code = await issueInstallCode(runtime, company);
  owner = await actor(
    await createOwner(runtime, company, { code, name: "Marco", email: "marco@example.test" }, hash),
  );
  site = await createSite(business, company, owner, "Laboratorio");
  await setPersonSites(business, company, owner, owner.id, [site]);
  const ready = (await readRoles(business, company, owner)).find((r) => r.readyKey === "sales");
  if (!ready) throw Error("missing sales role");
  salesRole = ready.id;
  makerRole = await createCustomRole(business, company, owner, {
    name: "Laboratorio",
    required: false,
    bundles: [{ resource: "plugin", operation: "read", fields: ["reserved"], scope: "all" }],
  });
  maker = await member("Giulia", [salesRole, makerRole]);
  seller = await member("Paolo", [salesRole]);
  await applyRecordMutant(admin, process.env.WEFT_RECORD_MUTANT);
}, 60_000);

afterAll(async () => {
  await db?.drop();
});

interface CardOptions {
  /** The level of the stock type; undefined leaves it open. */
  readonly access?: string | undefined;
  readonly schemas?: Record<string, unknown>;
  /** The survey reads the stock as its catalogue. */
  readonly catalog?: boolean;
  /** A line flow that reads the sheets of the survey. */
  readonly line?: boolean;
  readonly flowAccess?: string;
  /** Another package with the same version and the same levels. */
  readonly description?: string;
}

function card(pluginId: string, version: string, options: CardOptions = {}) {
  const manifest = structuredClone(example);
  const [survey, line, menu] = manifest.ui;
  if (options.catalog !== false) survey.content.flow.catalog = STOCK;
  if (options.flowAccess) survey.content.flow.access = options.flowAccess;
  manifest.data.adds.companyRecordTypes = [STOCK, TOOLS];
  manifest.data.companySchemas = options.schemas ?? {
    [STOCK]: { scope: "company", ...(options.access ? { access: options.access } : {}) },
    [TOOLS]: { scope: "company" },
  };
  const all = ["record_key", "label", "value"];
  manifest.data.grants = [
    ...manifest.data.grants.filter((g: { resource: string }) => g.resource !== STOCK),
    ...[STOCK, TOOLS].flatMap((resource) => [
      { resource, op: "read", fields: [...all, "version"] },
      { resource, op: "create", fields: all },
      { resource, op: "update", fields: ["label", "value"] },
    ]),
  ];
  if (options.description) survey.content.title.en = options.description;
  return { ...manifest, id: pluginId, version, ui: options.line ? [survey, line, menu] : [survey] };
}

/** Installs a signed package, as the owner does from the settings page. */
async function install(
  manifest: ReturnType<typeof card>,
  accept?: RecordAccessReview,
  person: WebActor = owner,
) {
  const raw = JSON.stringify(
    createPrivatePluginPackage({
      companyId: company,
      files: { "manifest.json": JSON.stringify(manifest) },
      publisherPrivateKey: publisher.privateKey,
      reviewerPrivateKey: reviewer.privateKey,
    }),
  );
  const seen = inspectPrivatePluginPackage(raw, company, trust, "en");
  if (!seen.ok) throw Error(JSON.stringify(seen));
  return installPrivatePlugin(business, company, person, raw, seen.preview.consentDigest, {
    trust,
    ...(accept ? { acceptRecordAccess: accept } : {}),
  });
}

function target(pluginId: string, person: WebActor): PluginContextTarget {
  return {
    companyId: company,
    actor: person,
    pluginId,
    publisher: "bottega",
    operation: "core.plugin.records@1",
    targetId: company,
  };
}

async function context(pluginId: string, person: WebActor) {
  const where = target(pluginId, person);
  const token = await issuePluginContext(business, where);
  if (!token) throw Error("missing context");
  return {
    read: (key: string, resource = STOCK) =>
      readPluginRecord(business, where, token, resource, key, ["value"]),
    list: (resource = STOCK) =>
      listPluginRecords(business, where, token, { resource, fields: ["record_key", "value"] }),
    create: (key: string, resource = STOCK, value: unknown = "secret glue") =>
      writePluginRecord(business, where, token, {
        op: "create",
        resource,
        recordKey: key,
        fields: { label: "Glue", value },
      }),
    update: (key: string, version: number, resource = STOCK) =>
      writePluginRecord(business, where, token, {
        op: "update",
        resource,
        recordKey: key,
        expectedVersion: version,
        fields: { value: "changed" },
      }),
    number: (key: string) =>
      pluginNumber(business, where, token, true, {
        series: "workshop",
        resource: STOCK,
        recordId: key,
        idempotencyKey: randomUUID(),
      }),
  };
}

const DENIED = { status: "denied" };
const installed = async (pluginId: string) =>
  (await listPlugins(business, company, owner))?.find((p) => p.plugin_id === pluginId);
const levels = async (pluginId: string) =>
  Object.fromEntries(
    (
      await admin.query<{ resource: string; level: string }>(
        `select l.resource,l.level from weft.plugin_record_levels l join weft.plugins p on p.id=l.plugin
          where p.plugin_id=$1`,
        [pluginId],
      )
    ).rows.map((row) => [row.resource, row.level]),
  );

/** The review the database asks for. It names one installed revision and one package. */
function asked(result: PluginInstallResult): RecordAccessReview {
  if (result.answer !== "access_review" || !("review" in result) || !result.review)
    throw Error(`no review: ${JSON.stringify(result)}`);
  return result.review;
}

/** Runs SQL as the admin with the proof of one person. */
async function asProof<T>(person: WebActor, work: () => Promise<T>, begin = "begin"): Promise<T> {
  await admin.query(begin);
  try {
    await admin.query("select set_config('weft.company_id',$1,true)", [company]);
    await admin.query("select weft.prove_session($1)", [person.credential.session]);
    return await work();
  } finally {
    await admin.query("rollback");
  }
}

it("gives the permission to the owner and offers it for a custom role only", async () => {
  const bundles = await admin.query(
    `select r.ready_key,r.name,g.scope from weft.role_grants g join weft.roles r on r.id=g.role_id
      where g.resource='plugin' and g.fields='{reserved}' and g.operation='read' order by r.name`,
  );
  expect(bundles.rows).toEqual([
    expect.objectContaining({ ready_key: null, name: "Laboratorio", scope: "all" }),
    expect.objectContaining({ ready_key: "owner", scope: "all" }),
  ]);
  const templates = (person: WebActor) =>
    asViewer(business, company, person, async (client) =>
      (await client.query("select * from weft.team_templates()")).rows.filter(
        (row) => row.resource === "plugin",
      ),
    );
  expect(await templates(owner)).toEqual([
    { resource: "plugin", operation: "read", fields: ["reserved"] },
  ]);
  expect(await templates(maker)).toEqual([]);
});

it("reads a reserved type with the permission and answers everybody else as for a missing record", async () => {
  const id = "com.example.reads";
  expect(await install(card(id, "1.0.0", { access: RESERVED }))).toEqual({ answer: "installed" });
  const mine = await context(id, owner);
  expect(await mine.create("glue")).toMatchObject({ status: "saved" });
  expect(await mine.create("saw", TOOLS, "open")).toMatchObject({ status: "saved" });

  const held = await context(id, maker);
  expect(await held.read("glue")).toEqual({ status: "ok", record: { value: "secret glue" } });
  expect(await held.list()).toMatchObject({ status: "ok", items: [{ record_key: "glue" }] });
  expect(await held.read("missing")).toEqual(DENIED);

  const without = await context(id, seller);
  expect(await without.read("saw", TOOLS)).toMatchObject({ status: "ok" });
  for (const key of ["glue", "missing"]) {
    expect(await without.read(key)).toEqual(DENIED);
    expect(await without.create(key)).toEqual(DENIED);
    expect(await without.update(key, 1)).toEqual(DENIED);
    expect(await without.number(key)).toEqual(DENIED);
  }
  expect(await without.list()).toEqual(DENIED);

  // The permission only reads: writing stays with the owner, and says nothing more.
  for (const key of ["glue", "missing"]) {
    expect(await held.create(key)).toEqual(DENIED);
    expect(await held.update(key, 1)).toEqual(DENIED);
    expect(await held.update(key, 9)).toEqual(DENIED);
  }
  expect(await held.update("saw", 1, TOOLS)).toMatchObject({ status: "saved" });
  expect(await mine.update("glue", 1)).toMatchObject({ status: "saved", version: 2 });

  // The history of the record follows the record.
  const facts = (
    await admin.query<{ id: string }>(
      `select f.id from weft.audit_facts f join weft.audit_content a on a.fact_id=f.id
         join weft.plugin_company_records d on d.id::text=a.body->>'record_id'
        where f.company_id=$1 and d.resource=$2 and f.action_id like 'core.plugin.company_record.%'`,
      [company, STOCK],
    )
  ).rows.map((row) => row.id);
  expect(facts).toHaveLength(2);
  const visible = (person: WebActor) =>
    asProof(person, async () =>
      (
        await admin.query(
          `select weft.history_fact_visible($1,'user',f.target_id,array['name'],f,true) visible
             from weft.audit_facts f where f.id=any($2::uuid[])`,
          [person.id, facts],
        )
      ).rows.map((row) => row.visible),
    );
  expect(await visible(owner)).toEqual([true, true]);
  expect(await visible(maker)).toEqual([true, true]);
  expect(await visible(seller)).toEqual([false, false]);
});

it("gives a context only to people who can read at least one company type", async () => {
  const id = "com.example.context";
  expect(
    await install(
      card(id, "1.0.0", {
        schemas: {
          [STOCK]: { scope: "company", access: RESERVED },
          [TOOLS]: { scope: "company", access: "owner" },
        },
      }),
    ),
  ).toEqual({ answer: "installed" });
  expect(await issuePluginContext(business, target(id, seller))).toBeNull();
  const held = await context(id, maker);
  expect(await held.list(TOOLS)).toEqual(DENIED);
  expect(await held.list()).toMatchObject({ status: "ok" });
});

it("refuses the next call of an open context when the permission, the role or the person goes", async () => {
  const id = "com.example.closing";
  await install(card(id, "1.0.0", { access: RESERVED }));
  await (await context(id, owner)).create("glue");
  const open = async (person: WebActor) => {
    const page = await context(id, person);
    expect(await page.read("glue")).toMatchObject({ status: "ok" });
    return page;
  };
  const role = await open(maker);
  await setPersonRoles(business, company, owner, maker.id, [salesRole]);
  expect(await role.read("glue")).toEqual(DENIED);
  expect(await role.list()).toEqual(DENIED);
  await setPersonRoles(business, company, owner, maker.id, [salesRole, makerRole]);

  const grant = await open(maker);
  const removed = (
    await admin.query(
      "delete from weft.role_grants where role_id=$1 returning company_id,role_id,resource,operation,fields,scope",
      [makerRole],
    )
  ).rows[0];
  expect(await grant.read("glue")).toEqual(DENIED);
  // Only the whole company opens it: a record of the company has no site and no assignee.
  const give = (scope: string) =>
    admin.query(
      `insert into weft.role_grants(company_id,role_id,resource,operation,fields,scope)
        values($1,$2,'plugin','read','{reserved}',$3)`,
      [company, removed.role_id, scope],
    );
  await give("site");
  expect(await (await context(id, maker)).read("glue")).toEqual(DENIED);
  await admin.query("delete from weft.role_grants where role_id=$1", [makerRole]);
  await give("all");
  await open(maker);

  // A deactivated person with a proof that is still open.
  await asProof(maker, async () => {
    const level = async () =>
      (await admin.query("select weft.level_open($1,$2) open", [maker.id, RESERVED])).rows[0].open;
    expect(await level()).toBe(true);
    await admin.query("update weft_auth.users set deactivated_at=now() where id=$1", [maker.id]);
    expect(await level()).toBe(false);
  });
  // The permission is of the company: a person without a site keeps it, one without a role
  // has nothing.
  await asProof(maker, async () => {
    const level = async () =>
      (await admin.query("select weft.level_open($1,$2) open", [maker.id, RESERVED])).rows[0].open;
    await admin.query("delete from weft.user_sites where user_id=$1", [maker.id]);
    expect(await level()).toBe(true);
    await admin.query("delete from weft.user_roles where user_id=$1", [maker.id]);
    expect(await level()).toBe(false);
  });
});

it("reads nothing with a level in a transaction that keeps its first snapshot", async () => {
  for (const isolation of ["repeatable read", "serializable"])
    await asProof(
      maker,
      async () => {
        const open = async (level: string | null) =>
          (await admin.query("select weft.level_open($1,$2) open", [maker.id, level])).rows[0].open;
        expect(await open(RESERVED), isolation).toBe(false);
        expect(await open(null), isolation).toBe(true);
      },
      `begin isolation level ${isolation}`,
    );
});

it("keeps assistants out, whatever the person holds", async () => {
  await asProof(maker, async () => {
    const open = async (person: WebActor, level: string | null) =>
      (await admin.query("select weft.level_open($1,$2) open", [person.id, level])).rows[0].open;
    expect(await open(maker, RESERVED)).toBe(true);
    expect(await open(maker, "owner")).toBe(false);
    expect(await open(maker, null)).toBe(true);
    // Another person's session proves nothing about the maker.
    expect(await open(owner, RESERVED)).toBe(false);
    for (const credential of ["assistant", "assistant_confirmed"]) {
      const confirmed = credential === "assistant_confirmed";
      await admin.query(
        `update weft.session_proofs set credential=$2,connection=gen_random_uuid(),
            confirmation=case when $3 then gen_random_uuid() end,
            session_id=case when $3 then gen_random_uuid() end,
            token_id=case when $3 then null else gen_random_uuid() end
          where company_id=$1 and xact=pg_current_xact_id()`,
        [company, credential, confirmed],
      );
      expect(await open(maker, RESERVED), credential).toBe(false);
      expect(await open(maker, null), credential).toBe(true);
    }
  });
});

it("accepts no level but the owner and the permission", async () => {
  const id = "com.example.unknown";
  for (const access of ["contact.name", "plugin.read", "workshop.stock", "nothing.reserved"])
    expect(
      await installPlugin(business, company, owner, JSON.stringify(card(id, "1.0.0", { access }))),
    ).toMatchObject({ answer: "manifest" });
  expect(await installed(id)).toBeUndefined();
  // The stored card is checked by the database too, not only by the validator.
  await install(card("com.example.shape", "1.0.0", { access: RESERVED }));
  const shape = async (access: unknown, scoped = true) =>
    (
      await admin.query(
        `select weft.plugin_card_shape(jsonb_set(manifest,array['data','companySchemas',$1],$2)) ok
           from weft.plugins where plugin_id='com.example.shape'`,
        [STOCK, JSON.stringify({ ...(scoped ? { scope: "company" } : {}), access })],
      )
    ).rows[0].ok;
  expect(await shape(RESERVED)).toBe(true);
  expect(await shape("owner")).toBe(true);
  for (const bad of [
    "contact.name",
    "plugin.read",
    "Owner",
    "plugin",
    "plugin.",
    "plugin.reserved.more",
    "",
    1,
    null,
    ["owner"],
  ])
    expect(await shape(bad), JSON.stringify(bad)).toBe(false);
  expect(await shape(RESERVED, false)).toBe(false);
});

it("tightens without asking and never drops a level", async () => {
  const id = "com.example.tighten";
  expect(await install(card(id, "1.0.0"))).toEqual({ answer: "installed" });
  await (await context(id, owner)).create("glue");
  expect(await (await context(id, seller)).read("glue")).toMatchObject({ status: "ok" });
  expect(await levels(id)).toEqual({});

  expect(await install(card(id, "1.1.0", { access: RESERVED }))).toEqual({ answer: "upgraded" });
  expect(await levels(id)).toEqual({ [STOCK]: RESERVED });
  expect(await (await context(id, seller)).read("glue")).toEqual(DENIED);
  expect(await (await context(id, maker)).read("glue")).toMatchObject({ status: "ok" });
  // Back to open: refused before it reaches the database, and by the database.
  expect(await install(card(id, "1.2.0"))).toEqual({ answer: "migration_invalid" });
  const reopen = () =>
    admin.query("update weft.plugins set manifest=$2 where plugin_id=$1", [id, card(id, "1.2.0")]);
  await expect(reopen()).rejects.toMatchObject({
    code: "23514",
    message: "record access cannot widen",
  });

  expect(await install(card(id, "1.3.0", { access: "owner" }))).toEqual({ answer: "upgraded" });
  expect(await levels(id)).toEqual({ [STOCK]: "owner" });
  expect(await (await context(id, maker)).read("glue")).toEqual(DENIED);
  expect(
    (
      await admin.query(
        "select owner_only from weft.plugin_company_records where record_key='glue' and resource=$1 and plugin=(select id from weft.plugins where plugin_id=$2)",
        [STOCK, id],
      )
    ).rows,
  ).toEqual([{ owner_only: true }]);

  // A version without the type and without rows does not forget the level.
  await admin.query(
    "delete from weft.plugin_company_records where plugin=(select id from weft.plugins where plugin_id=$1)",
    [id],
  );
  const without = card(id, "1.4.0", { catalog: false, schemas: { [TOOLS]: { scope: "company" } } });
  without.data.adds.companyRecordTypes = [TOOLS];
  await admin.query("update weft.plugins set manifest=$2 where plugin_id=$1", [id, without]);
  await expect(reopen()).rejects.toMatchObject({ message: "record access cannot widen" });
});

it("asks the owner before the owner's data opens to a permission, and only once", async () => {
  const id = "com.example.loosen";
  expect(await install(card(id, "1.0.0", { access: "owner" }))).toEqual({ answer: "installed" });
  await (await context(id, owner)).create("glue");
  expect(await (await context(id, maker)).read("glue")).toEqual(DENIED);

  const next = card(id, "1.1.0", { access: RESERVED });
  const review = asked(await install(next));
  const { rows } = await admin.query(
    "select id,context_revision from weft.plugins where plugin_id=$1",
    [id],
  );
  expect(review).toEqual({
    plugin: id,
    installation: rows[0].id,
    revision: rows[0].context_revision,
    digest: expect.stringMatching(/^[0-9a-f]{64}$/),
    operation: "update",
    types: { [STOCK]: { from: "owner", to: RESERVED } },
  });
  expect((await installed(id))?.version).toBe("1.0.0");
  // An approval of anything else approves nothing, and the same question comes back.
  for (const other of [
    { plugin: "com.example.other" },
    { installation: randomUUID() },
    { revision: randomUUID() },
    { digest: "0".repeat(64) },
    { operation: "restore" },
    { types: {} },
    { types: { [TOOLS]: { from: "owner", to: RESERVED } } },
    { types: { ...review.types, [TOOLS]: { from: "owner", to: RESERVED } } },
  ])
    expect(
      asked(await install(next, { ...review, ...other } as RecordAccessReview)),
      JSON.stringify(other),
    ).toEqual(review);
  // Another package with the same version, types and levels is another question.
  const twin = card(id, "1.1.0", { access: RESERVED, description: "Another survey" });
  const second = asked(await install(twin, review));
  expect(second).toEqual({ ...review, digest: second.digest });
  expect(second.digest).not.toBe(review.digest);
  expect(await install(next, review, maker)).toEqual({ answer: "denied" });
  await expect(
    asViewer(
      business,
      company,
      maker,
      async (client) =>
        (await client.query("select weft.accept_record_access($1) ok", [review])).rows[0],
    ),
  ).resolves.toEqual({ ok: false });
  expect(await (await context(id, maker)).read("glue")).toEqual(DENIED);

  // Any change of the installation makes the form that is already open old.
  await changePlugin(business, company, owner, "disable", id);
  const changed = asked(await install(next, review));
  expect(changed).toEqual({ ...review, revision: changed.revision });
  expect(changed.revision).not.toBe(review.revision);
  await changePlugin(business, company, owner, "enable", id, { trust });
  expect(asked(await install(next, changed)).revision).not.toBe(changed.revision);

  expect(await install(next, asked(await install(next)))).toEqual({ answer: "upgraded" });
  expect(await levels(id)).toEqual({ [STOCK]: RESERVED });
  // The records already saved open with it.
  expect(await (await context(id, maker)).read("glue")).toMatchObject({ status: "ok" });
  expect(await (await context(id, seller)).read("glue")).toEqual(DENIED);
  expect((await admin.query("select from weft.record_access_accepts")).rowCount).toBe(0);

  // What is written from now on follows the same level.
  expect(await (await context(id, owner)).create("varnish")).toMatchObject({ status: "saved" });
  expect(await (await context(id, maker)).read("varnish")).toMatchObject({ status: "ok" });
  expect(await (await context(id, seller)).read("varnish")).toEqual(DENIED);

  // History says who opened which type of which plugin, once and only for the approved update.
  const facts = await admin.query(
    `select f.actor_name,f.outcome,c.body->'previous' as opened from weft.audit_facts f
      join weft.plugins p on p.id=f.target_id join weft.audit_content c on c.fact_id=f.id
      where p.plugin_id=$1 and f.action_id='core.plugin.access_opened'`,
    [id],
  );
  expect(facts.rows).toEqual([
    { actor_name: owner.id, outcome: "succeeded", opened: [id, "1.1.0", "bottega", STOCK] },
  ]);
});

/** The update as the database runs it: the installed card with the next version and level. */
const upgrade = async (pluginId: string, version: string, digest: string) =>
  (
    await admin.query(
      `select weft.plugin_upgrade(k.plugin_id,k.package_digest,to_jsonb(k)-'previous_package'||
          jsonb_build_object('version',$2::text,'package_digest',$3::text,'manifest',
            jsonb_set(jsonb_set(k.manifest,'{version}',to_jsonb($2::text)),
              array['data','companySchemas',$4,'access'],to_jsonb($5::text)))) answer
         from weft.private_plugin_packages k where k.plugin_id=$1`,
      [pluginId, version, digest, STOCK, RESERVED],
    )
  ).rows[0].answer;

it("counts an approval once, for its person and its transaction", async () => {
  const id = "com.example.spent";
  await install(card(id, "1.0.0", { access: "owner" }));
  await (await context(id, owner)).create("glue");
  const next = card(id, "1.1.0", { access: RESERVED });
  const review = asked(await install(next));
  // An approval of an earlier transaction is spent.
  await admin.query(
    "insert into weft.record_access_accepts(company_id,person,xact,review) values($1,$2,'3',$3)",
    [company, owner.id, review],
  );
  expect(asked(await install(next))).toEqual(review);
  // Nor does the approval of another person count, in the same transaction.
  const given = (person: WebActor) =>
    asProof(owner, async () => {
      await admin.query(
        `insert into weft.record_access_accepts(company_id,person,xact,review)
          values($1,$2,pg_current_xact_id(),$3)`,
        [company, person.id, review],
      );
      const answer = await upgrade(id, next.version, review.digest).catch((error) => error.message);
      if (answer !== "upgraded") return answer;
      return (
        await admin.query("select from weft.record_access_accepts where xact=pg_current_xact_id()")
      ).rowCount;
    });
  expect(await given(maker)).toBe("access_review");
  expect(await given(owner)).toBe(0);
  // Nothing changed: the version, the level, the records and the history.
  expect((await installed(id))?.version).toBe("1.0.0");
  expect(await levels(id)).toEqual({ [STOCK]: "owner" });
  expect(await (await context(id, maker)).read("glue")).toEqual(DENIED);
  expect(
    (
      await admin.query(
        `select from weft.audit_facts f join weft.plugins p on p.id=f.target_id
          where p.plugin_id=$1 and f.action_id='core.plugin.access_opened'`,
        [id],
      )
    ).rowCount,
  ).toBe(0);
  expect(await install(next, review)).toEqual({ answer: "upgraded" });
  expect((await admin.query("select from weft.record_access_accepts")).rowCount).toBe(0);
});

it("takes the team lock before it approves, and decides after it", async () => {
  const id = "com.example.locks";
  await install(card(id, "1.0.0", { access: "owner" }));
  await install(card(id, "1.0.1", { access: "owner" }));
  const next = card(id, "1.1.0", { access: RESERVED });
  const review = asked(await install(next));
  const digest = (await installed(id))?.privatePackage?.package_digest;
  const ownerRole = (await readRoles(business, company, owner)).find((r) => r.readyKey === "owner");
  if (!ownerRole || !digest) throw Error("missing fixture");
  const other = await member("Luisa", [ownerRole.id]);
  const plain = JSON.stringify({
    ...card("com.example.plain", "1.0.0", { catalog: false }),
    publisher: "bottega",
    ui: [],
  });
  const direct = (sql: string, value: unknown) => () =>
    asViewer(
      business,
      company,
      other,
      async (client) => (await client.query(sql, [value])).rows[0],
    );
  const paths: [string, () => Promise<unknown>, unknown][] = [
    ["approval", direct("select weft.accept_record_access($1) ok", review), { ok: false }],
    ["erasure", direct("select weft.accept_weaker_erasure($1) ok", id), { ok: false }],
    ["update", () => install(next, review, other), { answer: "denied" }],
    [
      "restore",
      () =>
        restorePlugin(business, company, other, id, digest, { trust, acceptWeakerErasure: true }),
      { answer: "denied" },
    ],
    [
      "manifest",
      () => installPlugin(business, company, other, plain, { acceptWeakerErasure: true }),
      { answer: "denied" },
    ],
  ];
  const holder = await db.connect("admin");
  await holder.query("select set_config('weft.company_id',$1,false)", [company]);
  for (const [name, run, denied] of paths) {
    await setPersonRoles(business, company, owner, other.id, [ownerRole.id]);
    await holder.query("begin");
    await holder.query("select weft.lock_team($1)", [company]);
    const result = run();
    result.catch(() => {});
    const waiting = async () =>
      (
        await admin.query<{ pid: number }>(
          `select l.pid from pg_locks l where l.locktype='advisory' and not l.granted
             and l.database=(select oid from pg_database where datname=current_database())`,
        )
      ).rows[0]?.pid;
    let pid: number | undefined;
    for (let i = 0; i < 400 && pid === undefined; i += 1) {
      pid = await waiting();
      if (pid === undefined) await new Promise((done) => setTimeout(done, 25));
    }
    expect(pid, name).toBeDefined();
    // It waits for the team before it wrote or locked a row of the change.
    expect(
      (
        await admin.query(
          `select relation::regclass::text as name,mode from pg_locks where pid=$1 and granted
             and mode<>'AccessShareLock' and relation=any(array['weft.plugins','weft.private_plugin_packages',
               'weft.record_access_accepts','weft.purpose_weaker_accepts']::regclass[])`,
          [pid],
        )
      ).rows,
      name,
    ).toEqual([]);
    // The other owner loses the role while the approval waits.
    await holder.query("delete from weft.user_roles where user_id=$1", [other.id]);
    await holder.query("commit");
    expect(await result, name).toEqual(denied);
  }
  await holder.end();
  expect((await installed(id))?.version).toBe("1.0.1");
  expect(await levels(id)).toEqual({ [STOCK]: "owner" });
});

it("never opens reserved data by restoring the previous version", async () => {
  const id = "com.example.restore";
  await install(card(id, "1.0.0", { access: RESERVED }));
  await (await context(id, owner)).create("glue");
  const { rows } = await admin.query(
    "select package_digest from weft.private_plugin_packages where plugin_id=$1",
    [id],
  );
  await install(card(id, "1.1.0", { access: "owner" }));
  const digest = (await installed(id))?.privatePackage?.package_digest;
  if (!digest) throw Error("missing digest");
  expect(await restorePlugin(business, company, owner, id, digest, { trust })).toEqual({
    answer: "restore_would_widen_access",
  });
  // The database refuses it with every approval that could be written for it.
  for (const operation of ["restore", "update"])
    await asProof(owner, async () => {
      await admin.query(
        `select weft.accept_record_access(jsonb_build_object('plugin',plugin_id,'installation',id,
            'revision',context_revision,'digest',$2::text,'operation',$3::text,'types',$4::jsonb))
           from weft.plugins where plugin_id=$1`,
        [id, rows[0].package_digest, operation, { [STOCK]: { from: "owner", to: RESERVED } }],
      );
      await expect(
        admin.query("select weft.plugin_upgrade($1,$2,null)", [id, digest]),
      ).rejects.toMatchObject({ code: "23514", message: "record access cannot widen" });
    });
  expect(await installed(id)).toMatchObject({ version: "1.1.0", state: "enabled" });
  expect(await (await context(id, maker)).read("glue")).toEqual(DENIED);
});

it("never opens the retained data of the owner by installing again", async () => {
  const id = "com.example.retained";
  const next = card(id, "1.1.0", { access: RESERVED });
  await install(card(id, "1.0.0", { access: "owner" }));
  await changePlugin(business, company, owner, "uninstall", id);
  expect(await install(next)).toEqual({ answer: "restore_would_widen_access" });
  // The way to do it: install the same version again, then approve the update.
  expect(await install(card(id, "1.0.0", { access: "owner" }))).toEqual({ answer: "restored" });
  expect(await install(next, asked(await install(next)))).toEqual({ answer: "upgraded" });
  // Nor does any other change of the card, outside the update of a package.
  await install(card(id, "1.2.0", { access: "owner" }));
  await expect(
    admin.query("update weft.plugins set manifest=$2 where plugin_id=$1", [id, next]),
  ).rejects.toMatchObject({ code: "23514", message: "record access cannot widen" });
});

// Flows, sheets and prepared documents.

async function survey(pluginId: string, person: WebActor, contact: string) {
  await admin.query("update weft.contacts set assignee=$2 where id=$1", [contact, person.id]);
  const verified = await loadPrivatePlugin(jobs, company, pluginId, null, { trust });
  if (verified?.answer !== "verified") throw Error(`unverified ${verified?.answer}`);
  const call = (data: object = {}, where: object = { slot: "contact.detail.tab", contact }) =>
    pluginFlow(
      business,
      jobs,
      company,
      person,
      pluginId,
      { generation: verified.revision, target: where, phase: "open", ...data },
      { trust },
    );
  return {
    call,
    async confirm() {
      const state = await call();
      if (!("stamp" in state)) throw Error(`no stamp: ${JSON.stringify(state)}`);
      return call({
        phase: "confirm",
        stamp: state.stamp,
        mode: state.mode,
        ...("basis" in state ? { basis: state.basis } : {}),
        values: { width: 42, finish: "oak", code: "A" },
        decisions: { code: { action: "include" } },
        request: randomUUID(),
      });
    },
  };
}

const archive = (person: WebActor, contact: string, sheet: string | null = null) =>
  asViewer(
    business,
    company,
    person,
    async (client) =>
      (await client.query("select weft.sheet_archive($1,$2) items", [contact, sheet])).rows[0]
        .items,
  );

it("keeps the requirement on the flow, its sheets, their archive and what reads them", async () => {
  const id = "com.example.sheets";
  await install(card(id, "1.0.0", { access: RESERVED, line: true }));
  await (await context(id, owner)).create("glue");
  const contact = await createContact(business, company, owner, {
    kind: "person",
    name: "Anna",
    siteId: site,
  });
  // Without the permission the flow answers the same before and after a sheet exists.
  const closed = await (await survey(id, seller, contact)).call();
  expect(closed).toEqual({ status: "permission_lost" });
  const saved = await (await survey(id, maker, contact)).confirm();
  expect(saved).toMatchObject({ status: "ok", saved: { number: 1 } });
  const sheet = (saved as { saved: { id: string } }).saved.id;
  expect(await (await survey(id, seller, contact)).call()).toEqual(closed);
  expect(
    (await admin.query("select company_types from weft.plugin_sheets where id=$1", [sheet])).rows,
  ).toEqual([{ company_types: [STOCK] }]);

  const readable = async (person: WebActor) => {
    await admin.query("update weft.contacts set assignee=$2 where id=$1", [contact, person.id]);
    return {
      list: (await archive(person, contact)).length,
      one: (await archive(person, contact, sheet)).status,
      source: await asProof(person, async () => {
        const block = {
          component: "sheet",
          name: "survey",
          from: { slot: "contact.detail.tab" },
          fields: ["width"],
        };
        return (
          await admin.query(
            `select weft.flow_source($1,p,$2,$3,$4) is not null found from weft.plugins p where p.plugin_id=$5`,
            [person.id, contact, block, sheet, id],
          )
        ).rows[0].found;
      }),
      // The history of the contact names the sheet that was confirmed.
      fact: await asProof(
        person,
        async () =>
          (
            await admin.query(
              `select weft.history_fact_visible($1,'contact',f.target_id,array['name','notes'],f) visible
                 from weft.audit_facts f join weft.audit_content a on a.fact_id=f.id
                where f.action_id='core.plugin.record.created' and a.body->>'record_id'=$2`,
              [person.id, sheet],
            )
          ).rows[0].visible,
      ),
    };
  };
  const open = { list: 1, one: "ok", source: true, fact: true };
  const shut = { list: 0, one: undefined, source: false, fact: false };
  expect(await readable(owner)).toEqual(open);
  expect(await readable(maker)).toEqual(open);
  expect(await readable(seller)).toEqual(shut);

  // The line flow reads the sheets of the survey, so it is reserved with it.
  const reserved = async (slot: string) =>
    (
      await admin.query(
        `select weft.flow_types(manifest,$2,'workshop.sheet') types from weft.plugins where plugin_id=$1`,
        [id, slot],
      )
    ).rows[0].types;
  expect(await reserved("contact.detail.tab")).toEqual([STOCK]);
  expect(await reserved("sales.quote.line")).toEqual([STOCK]);
  // Also when the line flow has no catalogue of its own.
  expect(
    (
      await admin.query(
        `select weft.flow_types(manifest #- '{ui,1,content,flow,catalog}','sales.quote.line','workshop.sheet') types
           from weft.plugins where plugin_id=$1`,
        [id],
      )
    ).rows[0].types,
  ).toEqual([STOCK]);

  // The line flow is closed before the state of the quote can be told apart.
  await admin.query("update weft.contacts set assignee=$2 where id=$1", [contact, seller.id]);
  const quote = randomUUID();
  // Written past the triggers: this company has no sales plugin.
  await admin.query("set session_replication_role=replica");
  await admin.query(
    "insert into weft.quotes(company_id,id,number,number_year,number_seq,lineage,contact_id,title) values($1,$2,1,2026,1,$2,$3,'Pannelli')",
    [company, quote, contact],
  );
  await admin.query("reset session_replication_role");
  const stale = { slot: "sales.quote.line", quote, line: randomUUID(), revision: 999 };
  expect(await (await survey(id, seller, contact)).call({}, stale)).toEqual(closed);
  expect(await (await survey(id, maker, contact)).call({}, stale)).toEqual({
    status: "version_changed",
  });

  // A version whose survey no longer reads the stock keeps the old sheets closed.
  await install(card(id, "1.1.0", { access: RESERVED, catalog: false }));
  expect(await reserved("contact.detail.tab")).toEqual([]);
  expect(await readable(maker)).toEqual(open);
  expect(await readable(seller)).toEqual(shut);
  // The flow itself is open again, but not on the sheet it would show.
  expect(await (await survey(id, seller, contact)).call()).toEqual({ status: "permission_lost" });
  const fresh = await createContact(business, company, owner, {
    kind: "person",
    name: "Bruno",
    siteId: site,
  });
  expect(await (await survey(id, seller, fresh)).call()).toMatchObject({ status: "ok" });

  // Tightened to the owner, the sheets follow.
  await install(card(id, "1.2.0", { access: "owner", catalog: false }));
  expect(await readable(maker)).toEqual(shut);
  expect(await readable(owner)).toEqual(open);

  // After the plugin is purged only the owner reads what was reserved.
  await admin.query("delete from weft.plugins where plugin_id=$1", [id]);
  await admin.query("update weft.contacts set assignee=$2 where id=$1", [contact, maker.id]);
  expect(await archive(maker, contact)).toEqual([]);
  await admin.query("update weft.contacts set assignee=$2 where id=$1", [contact, owner.id]);
  expect(await archive(owner, contact)).toHaveLength(1);
});

it("closes the sheets already confirmed when their open catalogue gets a permission", async () => {
  const id = "com.example.later";
  await install(card(id, "1.0.0"));
  await (await context(id, owner)).create("glue");
  const contact = await createContact(business, company, owner, {
    kind: "person",
    name: "Carla",
    siteId: site,
  });
  expect(await (await survey(id, seller, contact)).confirm()).toMatchObject({ status: "ok" });
  expect(await archive(seller, contact)).toHaveLength(1);
  await install(card(id, "1.1.0", { access: RESERVED }));
  expect(await archive(seller, contact)).toEqual([]);
  await admin.query("update weft.contacts set assignee=$2 where id=$1", [contact, maker.id]);
  expect(await archive(maker, contact)).toHaveLength(1);

  // A version that drops the relation, and with it every trace in the card, opens nothing.
  await install(card(id, "1.2.0", { access: RESERVED, catalog: false }));
  await admin.query("update weft.contacts set assignee=$2 where id=$1", [contact, seller.id]);
  expect(await archive(seller, contact)).toEqual([]);

  // A sheet made from that one takes its types: the next version of it, and one that reads it.
  const copies = await admin.query(
    `insert into weft.plugin_sheets(company_id,plugin,plugin_name,generation,subject_id,resource,target,
        version,request_id,fingerprint,actor,serial,payload)
      select company_id,plugin,plugin_name,generation,subject_id,resource,x.target,x.version,gen_random_uuid(),
          fingerprint,actor,serial+x.version,x.payload
        from weft.plugin_sheets s cross join lateral (values
          (s.target,2,s.payload),
          (s.target||'{"slot":"sales.quote.line"}',3,jsonb_build_object('values',jsonb_build_object('from',s.id),
            'template','{"blocks":[{"component":"sheet","name":"from"}]}'::jsonb)),
          (s.target||'{"slot":"other"}',4,'{}')) x(target,version,payload)
        where s.plugin_name=$1 returning version,company_types`,
    [id],
  );
  expect(copies.rows).toEqual([
    { version: 2, company_types: [STOCK] },
    { version: 3, company_types: [STOCK] },
    { version: 4, company_types: [] },
  ]);

  // Types that nobody knows: only the owner reads.
  const unknown = async (person: WebActor) => {
    await admin.query("update weft.contacts set assignee=$2 where id=$1", [contact, person.id]);
    return (await archive(person, contact)).length;
  };
  await admin.query("update weft.plugin_sheets set company_types=null where plugin_name=$1", [id]);
  expect(await unknown(maker)).toBe(0);
  expect(await unknown(owner)).toBeGreaterThan(0);
  const heir = await admin.query(
    `insert into weft.plugin_sheets(company_id,plugin,plugin_name,generation,subject_id,resource,target,
        version,request_id,fingerprint,actor,serial,payload)
      select company_id,plugin,plugin_name,generation,subject_id,resource,target,9,gen_random_uuid(),
        fingerprint,actor,serial+9,payload from weft.plugin_sheets where plugin_name=$1 and version=2
      returning company_types`,
    [id],
  );
  expect(heir.rows).toEqual([{ company_types: null }]);
});

it("leaves only the owner reading reserved data of a plugin that is off, damaged or removed", async () => {
  const id = "com.example.stopped";
  await install(card(id, "1.0.0", { access: RESERVED }));
  await (await context(id, owner)).create("glue");
  await (await context(id, owner)).create("saw", TOOLS, "open");
  const contact = await createContact(business, company, owner, {
    kind: "person",
    name: "Elio",
    siteId: site,
  });
  expect(await (await survey(id, maker, contact)).confirm()).toMatchObject({ status: "ok" });
  const plugin = (await admin.query("select id from weft.plugins where plugin_id=$1", [id])).rows[0]
    .id;
  const reads = async (person: WebActor) => {
    await admin.query("update weft.contacts set assignee=$2 where id=$1", [contact, person.id]);
    return {
      sheets: (await archive(person, contact)).length,
      ...(await asProof(person, async () => {
        const facts = await admin.query(
          `select d.resource,bool_and(weft.history_fact_visible($1,'user',f.target_id,array['name'],f,true)) visible
             from weft.audit_facts f join weft.audit_content a on a.fact_id=f.id
             join weft.plugin_company_records d on d.id::text=a.body->>'record_id'
            where d.plugin=$2 and f.action_id like 'core.plugin.company_record.%' group by 1`,
          [person.id, plugin],
        );
        return Object.fromEntries(facts.rows.map((row) => [row.resource, row.visible]));
      })),
      record: (
        await asProof(person, () =>
          admin.query("select weft.company_access($1,$2,$3) open", [person.id, id, STOCK]),
        )
      ).rows[0].open,
    };
  };
  const all = { sheets: 1, [STOCK]: true, [TOOLS]: true, record: true };
  expect(await reads(maker)).toEqual(all);
  expect(await reads(owner)).toEqual(all);
  const states = {
    off: "state='disabled'",
    damaged: "integrity_failed=true",
    removed: "state='uninstalled_retained',retain_until=now()+interval '9 days'",
  };
  for (const [name, change] of Object.entries(states)) {
    await admin.query(`update weft.plugins set ${change} where id=$1`, [plugin]);
    // The open type stays open: only reserved data closes. No plugin runs in the meantime.
    const record = name === "damaged";
    expect(await reads(maker), name).toEqual({
      sheets: 0,
      [STOCK]: false,
      [TOOLS]: true,
      record: false,
    });
    expect(await reads(owner), name).toEqual({ ...all, record });
    await admin.query(
      "update weft.plugins set state='enabled',integrity_failed=false,retain_until=null where id=$1",
      [plugin],
    );
    expect(await reads(maker), name).toEqual(all);
  }
});

it("leaves the owner rule of old cards as it was", async () => {
  const id = "com.example.owners";
  await install(card(id, "1.0.0", { access: "owner", flowAccess: "owner" }));
  await (await context(id, owner)).create("glue");
  const contact = await createContact(business, company, owner, {
    kind: "person",
    name: "Dario",
    siteId: site,
  });
  expect(await (await survey(id, maker, contact)).call()).toEqual({ status: "permission_lost" });
  expect(await (await survey(id, owner, contact)).confirm()).toMatchObject({ status: "ok" });
  expect(await archive(owner, contact)).toHaveLength(1);
  await admin.query("update weft.contacts set assignee=$2 where id=$1", [contact, maker.id]);
  expect(await archive(maker, contact)).toEqual([]);
  // A type that was always the owner's adds nothing to the sheets that name it: the access
  // of the flow decides.
  expect(
    (await admin.query("select company_types from weft.plugin_sheets where plugin_name=$1", [id]))
      .rows,
  ).toEqual([{ company_types: [STOCK] }]);
  await admin.query("update weft.plugin_sheets set target=target-'access' where plugin_name=$1", [
    id,
  ]);
  expect(await archive(maker, contact)).toHaveLength(1);
});

it("keeps the new tables and functions away from every runtime role", async () => {
  const routines = await admin.query(
    `select p.proname,has_function_privilege('weft_business',p.oid,'execute') allowed,
        exists(select from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
          where grantee=0 and privilege_type='EXECUTE') public
      from pg_proc p where p.pronamespace='weft'::regnamespace and p.proname=any($1::text[]) order by 1`,
    [
      [
        "record_level",
        "holds_level",
        "level_open",
        "stored_level",
        "store_record_levels",
        "accept_record_access",
        "record_access_spend",
        "keep_record_access",
        "flow_types",
        "pin_sheet_types",
        "type_open",
        "types_open",
        "types_permitted",
        "sheet_open",
        "share_open",
        "pin_document_types",
        "pin_share_types",
        "company_access",
        "plugin_context_rights",
        "company_record_before_purpose",
        "history_fact_visible",
        "document_readable",
      ],
    ],
  );
  expect(routines.rows).toHaveLength(22);
  for (const row of routines.rows)
    expect(row, row.proname).toMatchObject({
      allowed: row.proname === "accept_record_access",
      public: false,
    });
  for (const table of ["plugin_record_levels", "record_access_accepts"])
    await expect(
      withCompany(business, company, (client) => client.query(`select from weft.${table}`)),
    ).rejects.toMatchObject({ code: "42501" });
});
