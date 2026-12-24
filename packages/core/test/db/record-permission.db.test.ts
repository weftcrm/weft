// SPDX-License-Identifier: AGPL-3.0-only
// A company record type of a plugin that only people with a permission read.
// The database decides on every path. Synthetic data only.
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { checkManifestJson } from "@weft/plugin-manifest";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { asViewer } from "../../src/contacts.ts";
import type { PluginContextTarget } from "../../src/index.ts";
import {
  BUSINESS_ROLE,
  changePlugin,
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
  listPluginRecords,
  listPlugins,
  MIGRATOR_ROLE,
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

type Access = "owner" | "plugin.reserved" | undefined;

/** A card with the stock at one level and the tools open. No stock type without `stock`. */
function card(pluginId: string, version: string, stock: { access?: Access } | null = {}) {
  const manifest = structuredClone(example);
  // This package has a card alone, without the files of the sample's screen.
  delete manifest.screens;
  const [survey] = manifest.ui;
  const types = stock === null ? [TOOLS] : [STOCK, TOOLS];
  manifest.data.adds.companyRecordTypes = types;
  manifest.data.companySchemas = {
    ...(stock === null ? {} : { [STOCK]: { scope: "company", ...stock } }),
    [TOOLS]: { scope: "company" },
  };
  // The type with people, and the action that names it, are not part of these tests.
  manifest.actions = manifest.actions.filter(({ id }: { id: string }) => id !== "workshop.fit");
  const all = ["record_key", "label", "value"];
  manifest.data.grants = [
    ...manifest.data.grants.filter(
      ({ resource }: { resource: string }) => resource !== STOCK && resource !== "workshop.fitting",
    ),
    ...types.flatMap((resource) => [
      { resource, op: "read", fields: [...all, "version"] },
      { resource, op: "create", fields: all },
      { resource, op: "update", fields: ["label", "value"] },
    ]),
  ];
  return { ...manifest, id: pluginId, version, ui: [survey] };
}

/** Installs a signed package, as the owner does from the settings page. */
async function install(manifest: ReturnType<typeof card>) {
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
  return installPrivatePlugin(business, company, owner, raw, seen.preview.consentDigest, { trust });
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

/** What the rule answers for one type of an installed plugin, inside a proof. */
const open = async (pluginId: string, person: WebActor, resource = STOCK) =>
  (
    await admin.query(
      "select weft.record_type_open($1,p,$3) open from weft.plugins p where p.plugin_id=$2",
      [person.id, pluginId, resource],
    )
  ).rows[0].open;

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
  expect(await templates(owner), "owner template").toEqual([
    { resource: "plugin", operation: "read", fields: ["reserved"] },
  ]);
  expect(await templates(maker)).toEqual([]);
});

it("reads a reserved type directly and answers everybody else as for a missing record", async () => {
  const id = "com.example.reads";
  expect(await install(card(id, "1.0.0", { access: RESERVED }))).toEqual({ answer: "installed" });
  const mine = await context(id, owner);
  expect(await mine.create("glue")).toMatchObject({ status: "saved" });
  expect(await mine.create("saw", TOOLS, "open")).toMatchObject({ status: "saved" });

  const held = await context(id, maker);
  expect(await held.read("glue"), "maker reads").toEqual({
    status: "ok",
    record: { value: "secret glue" },
  });
  expect(await held.list(), "maker lists").toMatchObject({
    status: "ok",
    items: [{ record_key: "glue" }],
  });
  expect(await held.read("missing")).toEqual(DENIED);

  const without = await context(id, seller);
  expect(await without.read("saw", TOOLS)).toMatchObject({ status: "ok" });
  expect(await without.list(), "seller lists").toEqual(DENIED);
  for (const key of ["glue", "missing"]) {
    expect(await without.read(key), "seller reads").toEqual(DENIED);
    expect(await without.create(key)).toEqual(DENIED);
    expect(await without.update(key, 1)).toEqual(DENIED);
    expect(await without.number(key)).toEqual(DENIED);
    // The permission only reads: writing stays with the owner, and says nothing more.
    expect(await held.create(key), "maker writes").toEqual(DENIED);
    expect(await held.update(key, 1), "maker writes").toEqual(DENIED);
    expect(await held.update(key, 9), "maker writes").toEqual(DENIED);
    expect(await held.number(key)).toEqual(DENIED);
  }
  expect(await held.update("saw", 1, TOOLS), "maker writes an open type").toMatchObject({
    status: "saved",
  });
  expect(await mine.update("glue", 1)).toMatchObject({ status: "saved", version: 2 });

  // For every reader that is not the direct one, the record is one of the owner's.
  expect(
    (
      await admin.query(
        "select resource,owner_only,reserved from weft.plugin_company_records order by resource",
      )
    ).rows,
    "marks",
  ).toEqual([
    { resource: STOCK, owner_only: true, reserved: true },
    { resource: TOOLS, owner_only: false, reserved: false },
  ]);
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
  expect(await visible(maker)).toEqual([false, false]);
});

it("gives a context only to people who can read at least one company type", async () => {
  const id = "com.example.context";
  const reserved = card(id, "1.0.0", { access: RESERVED });
  reserved.data.companySchemas[TOOLS].access = "owner";
  expect(await install(reserved)).toEqual({ answer: "installed" });
  expect(await issuePluginContext(business, target(id, seller)), "seller context").toBeNull();
  const held = await context(id, maker);
  expect(await held.list(TOOLS), "maker and the owner's type").toEqual(DENIED);
  expect(await held.list()).toMatchObject({ status: "ok" });
});

it("refuses the next call of an open context when the permission, the role or the person goes", async () => {
  const id = "com.example.closing";
  await install(card(id, "1.0.0", { access: RESERVED }));
  await (await context(id, owner)).create("glue");
  const page = async () => {
    const opened = await context(id, maker);
    expect(await opened.read("glue")).toMatchObject({ status: "ok" });
    return opened;
  };
  const role = await page();
  await setPersonRoles(business, company, owner, maker.id, [salesRole]);
  expect(await role.read("glue"), "role gone").toEqual(DENIED);
  expect(await role.list()).toEqual(DENIED);
  await setPersonRoles(business, company, owner, maker.id, [salesRole, makerRole]);

  const grant = await page();
  await admin.query("delete from weft.role_grants where role_id=$1", [makerRole]);
  expect(await grant.read("glue"), "grant gone").toEqual(DENIED);
  // Only the whole company opens it: a record of the company has no site and no assignee.
  const give = (scope: string) =>
    admin.query(
      `insert into weft.role_grants(company_id,role_id,resource,operation,fields,scope)
        values($1,$2,'plugin','read','{reserved}',$3)`,
      [company, makerRole, scope],
    );
  await give("site");
  expect(await (await context(id, maker)).read("glue"), "site grant").toEqual(DENIED);
  await admin.query("delete from weft.role_grants where role_id=$1", [makerRole]);
  await give("all");
  await page();

  // A deactivated person with a proof that is still open, and one without a role.
  for (const [name, change] of [
    ["deactivated", "update weft_auth.users set deactivated_at=now() where id=$1"],
    ["no role", "delete from weft.user_roles where user_id=$1"],
  ] as const)
    await asProof(maker, async () => {
      // The permission is of the company: a person keeps it without a site.
      await admin.query("delete from weft.user_sites where user_id=$1", [maker.id]);
      expect(await open(id, maker)).toBe(true);
      await admin.query(change, [maker.id]);
      expect(await open(id, maker), name).toBe(false);
    });
});

it("gives the permission nothing in a transaction that keeps its first snapshot", async () => {
  const id = "com.example.snapshot";
  await install(card(id, "1.0.0", { access: RESERVED }));
  for (const isolation of ["repeatable read", "serializable"])
    await asProof(
      maker,
      async () => {
        expect(await open(id, maker), "kept snapshot").toBe(false);
        expect(await open(id, maker, TOOLS)).toBe(true);
      },
      `begin isolation level ${isolation}`,
    );
});

it("keeps assistants out, whatever the person holds", async () => {
  const id = "com.example.assistant";
  await install(card(id, "1.0.0", { access: RESERVED }));
  await asProof(maker, async () => {
    expect(await open(id, maker)).toBe(true);
    // Another person's session proves nothing about the owner or the maker.
    expect(await open(id, owner), "other session").toBe(false);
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
      expect(await open(id, maker), "assistant").toBe(false);
    }
  });
  await asProof(owner, async () => {
    // The maker holds the permission, but this session is the owner's.
    expect(await open(id, maker), "other session").toBe(false);
  });
});

it("refuses a card that names a reserved type anywhere but in its declaration", async () => {
  const shape = async (manifest: unknown) =>
    (await admin.query("select weft.plugin_card_shape($1) ok", [JSON.stringify(manifest)])).rows[0]
      .ok;
  // The whole example: a survey, a line flow with a catalogue and a menu page.
  const whole = (access: Access) => {
    const manifest = card("com.example.shape", "1.0.0");
    const checked = checkManifestJson(JSON.stringify({ ...manifest, ui: example.ui }));
    if (!checked.ok) throw Error(JSON.stringify(checked.issues));
    const stored = structuredClone(checked.manifest) as unknown as ReturnType<typeof card>;
    if (access) stored.data.companySchemas[STOCK].access = access;
    return stored;
  };
  const without = (access: Access) => {
    const manifest = whole(access);
    for (const view of manifest.ui) if (view.content.flow) delete view.content.flow.catalog;
    return manifest;
  };
  expect(await shape(whole(undefined))).toBe(true);
  expect(await shape(whole("owner"))).toBe(true);
  expect(await shape(without(RESERVED))).toBe(true);
  const erasure = without(RESERVED);
  erasure.data.purposeErasure = {
    version: 1,
    records: [{ resource: STOCK, purpose: "care", erase: "none" }],
  };
  expect(await shape(erasure)).toBe(true);
  // A flow for the owner alone is refused too.
  expect(await shape(whole(RESERVED)), "catalogue").toBe(false);
  const ownerFlow = whole(RESERVED);
  for (const view of ownerFlow.ui) if (view.content.flow) view.content.flow.access = "owner";
  expect(await shape(ownerFlow), "owner flow").toBe(false);
  const uses: [string, (m: ReturnType<typeof without>) => void][] = [
    ["search", (m) => m.data.search.push(STOCK)],
    ["record type", (m) => m.data.adds.recordTypes.push(STOCK)],
    [
      "action",
      (m) => {
        m.actions[0].record = { resource: STOCK, op: "read", key: "id" };
      },
    ],
    [
      "source",
      (m) => {
        m.ui[0].content.flow.source = STOCK;
      },
    ],
    [
      "document",
      (m) => {
        m.documents = { technicalKinds: [STOCK] };
      },
    ],
    [
      "event",
      (m) => {
        m.events.emits.push({ id: STOCK, version: 1, fields: ["value"] });
      },
    ],
  ];
  for (const [name, use] of uses) {
    const manifest = without(RESERVED);
    use(manifest);
    expect(await shape(manifest), name).toBe(false);
  }

  for (const access of [null, true, 1, {}, "", "all", "contact.name", "plugin.read", STOCK]) {
    const manifest = without(undefined);
    manifest.data.companySchemas[STOCK].access = access;
    expect(await shape(manifest), "other level").toBe(false);
  }
  const subject = without(RESERVED);
  delete subject.data.companySchemas[STOCK].scope;
  expect(await shape(subject), "subject type").toBe(false);
});

it("fixes a reserved type when it is declared", async () => {
  const change = (id: string, manifest: object) =>
    admin.query("update weft.plugins set manifest=$2 where plugin_id=$1", [id, manifest]);
  const refusal = (id: string, manifest: object) =>
    change(id, manifest).then(
      () => "accepted",
      (error: pg.DatabaseError) => `${error.code} ${error.message}`,
    );
  const fixed = "23514 reserved record access is fixed";
  const moves: [Access, Access][] = [
    [undefined, RESERVED],
    ["owner", RESERVED],
    [RESERVED, undefined],
    [RESERVED, "owner"],
  ];
  for (const [index, [from, to]] of moves.entries()) {
    const id = `com.example.fixed${index}`;
    const level = (access: Access) => (access ? { access } : {});
    const name = `${from} to ${to}`;
    expect(await install(card(id, "1.0.0", level(from)))).toEqual({ answer: "installed" });
    // Without a record, while the type is declared.
    expect(await install(card(id, "1.1.0", level(to)))).toEqual({ answer: "migration_invalid" });
    expect(await refusal(id, card(id, "1.1.0", level(to))), `declared: ${name}`).toBe(fixed);
    // With a record, also after a card without the type, and over retained data.
    await (await context(id, owner)).create("glue");
    await change(id, card(id, "1.2.0", null));
    expect(await refusal(id, card(id, "1.3.0", level(to))), `kept: ${name}`).toBe(fixed);
    await change(id, card(id, "1.0.0", level(from)));
    expect(await (await context(id, owner)).read("glue")).toMatchObject({ status: "ok" });
  }

  // A new installation over the kept data gets an answer, not an error.
  const id = "com.example.retained";
  const plain = (access: Access) => JSON.stringify({ ...card(id, "1.0.0", { access }), ui: [] });
  expect(await installPlugin(business, company, owner, plain(RESERVED))).toEqual({
    answer: "installed",
  });
  await changePlugin(business, company, owner, "uninstall", id);
  expect(await installPlugin(business, company, owner, plain("owner")), "retained").toEqual({
    answer: "record_access_fixed",
  });
  expect(await installPlugin(business, company, owner, plain(RESERVED))).toEqual({
    answer: "restored",
  });
});

it("goes back to the version before a reserved type and forward again without opening it", async () => {
  const id = "com.example.rollback";
  await install(card(id, "1.0.0", null));
  const next = card(id, "1.1.0", { access: RESERVED });
  expect(await install(next)).toEqual({ answer: "upgraded" });
  await (await context(id, owner)).create("glue");
  const digest = (await installed(id))?.privatePackage?.package_digest;
  if (!digest) throw Error("missing digest");
  expect(await restorePlugin(business, company, owner, id, digest, { trust })).toEqual({
    answer: "restored",
  });
  expect(await (await context(id, maker)).read("glue")).toEqual(DENIED);
  expect(await install(next)).toEqual({ answer: "upgraded" });
  expect(await (await context(id, maker)).read("glue")).toMatchObject({ status: "ok" });
  expect(await (await context(id, seller)).read("glue")).toEqual(DENIED);
  // Back at the version without the type, another level meets the kept record.
  expect(await restorePlugin(business, company, owner, id, digest, { trust })).toEqual({
    answer: "restored",
  });
  expect(await install(card(id, "1.2.0", { access: "owner" })), "kept record").toEqual({
    answer: "record_access_fixed",
  });
});

it("closes a reserved type to everybody while its plugin is off, damaged or removed", async () => {
  const id = "com.example.stopped";
  await install(card(id, "1.0.0", { access: RESERVED }));
  await (await context(id, owner)).create("glue");
  const page = await context(id, maker);
  const mine = await context(id, owner);
  for (const opened of [page, mine])
    expect(await opened.read("glue")).toMatchObject({ status: "ok" });
  // The owner keeps the history of the records, whatever the state of the plugin.
  const history = () =>
    asProof(
      owner,
      async () =>
        (
          await admin.query(
            `select weft.history_fact_visible($1,'user',f.target_id,array['name'],f,true) visible
               from weft.audit_facts f join weft.audit_content a on a.fact_id=f.id
               join weft.plugin_company_records d on d.id::text=a.body->>'record_id'
               join weft.plugins p on p.id=d.plugin
              where p.plugin_id=$2 and f.action_id like 'core.plugin.company_record.%'`,
            [owner.id, id],
          )
        ).rows,
    );
  const states = {
    off: "state='disabled'",
    damaged: "integrity_failed=true",
    removed: "state='uninstalled_retained',retain_until=now()+interval '9 days'",
  };
  for (const [name, change] of Object.entries(states)) {
    await admin.query(`update weft.plugins set ${change} where plugin_id=$1`, [id]);
    expect(await page.read("glue"), name).toEqual(DENIED);
    expect(await page.list(), name).toEqual(DENIED);
    expect(await mine.read("glue"), `owner ${name}`).toEqual(DENIED);
    expect(await mine.list(), `owner ${name}`).toEqual(DENIED);
    await asProof(maker, async () => expect(await open(id, maker), `rule ${name}`).toBe(false));
    await asProof(owner, async () => {
      expect(await open(id, owner), `owner rule ${name}`).toBe(false);
      expect(await open(id, owner, TOOLS)).toBe(true);
    });
    expect(await history(), `history ${name}`).toEqual([{ visible: true }]);
    await admin.query(
      "update weft.plugins set state='enabled',integrity_failed=false,retain_until=null where plugin_id=$1",
      [id],
    );
    for (const person of [maker, owner])
      expect(await (await context(id, person)).read("glue"), name).toMatchObject({ status: "ok" });
  }
});

it("keeps the functions of the rule away from every runtime role", async () => {
  const names = [
    "company_access",
    "company_record_before_purpose",
    "keep_record_access",
    "owner_record",
    "pin_record_access",
    "plugin_card_before_purpose",
    "plugin_context_rights",
    "record_type_open",
    "reserved_record",
  ];
  const { rows } = await admin.query(
    `select p.proname,r.rolname from pg_proc p cross join pg_roles r
      where p.pronamespace='weft'::regnamespace and p.proname=any($1) and r.rolname like 'weft\\_%'
        and r.rolname<>$2 and has_function_privilege(r.oid,p.oid,'execute')`,
    [names, MIGRATOR_ROLE],
  );
  expect(rows).toEqual([]);
});
