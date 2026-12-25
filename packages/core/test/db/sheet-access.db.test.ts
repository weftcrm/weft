// SPDX-License-Identifier: AGPL-3.0-only
// What was made from a confirmed sheet asks for the access of that sheet: the
// supplier PDF, its history, the document list, another flow and a repeated
// confirmation. The database decides on every path. Synthetic data only.
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { asViewer } from "../../src/contacts.ts";
import { listContactPrivateAssets } from "../../src/files.ts";
import {
  addQuoteLine,
  BUSINESS_ROLE,
  createContact,
  createCustomRole,
  createOwner,
  createPerson,
  createPriceList,
  createPrivatePluginPackage,
  createProduct,
  createQuote,
  createSite,
  createVariant,
  encodePrivateTrustConfig,
  inspectPrivatePluginPackage,
  installOfficialPlugin,
  installPrivatePlugin,
  issueInstallCode,
  JOBS_ROLE,
  listPrices,
  loadPrivatePlugin,
  MIGRATOR_ROLE,
  parsePrivateTrustConfig,
  personRights,
  RUNTIME_ROLE,
  readContactRelations,
  readQuoteShare,
  readRecordHistory,
  readRoles,
  selectRegime,
  setContactRelation,
  setPersonRoles,
  setPersonSites,
  setPrice,
  VENDITE_ID,
  withCompany,
} from "../../src/index.ts";
import * as docs from "../../src/plugin-documents.ts";
import { pluginFlow } from "../../src/plugin-runner/flow.ts";
import * as gate from "../../src/plugin-runner/gate.ts";
import * as runner from "../../src/plugin-runner/index.ts";
import * as plugins from "../../src/plugins.ts";
import { applyState, currentState } from "../../src/recovery-state.ts";
import type { WebActor } from "../../src/testing.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";
import { applyMutant } from "./record-permission.mutants.ts";
import { SHEET_MUTANTS } from "./sheet-access.mutants.ts";

const company = randomUUID();
const hash = async () => "hash-of-the-fixture-password";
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
let business: pg.Pool;
let jobs: pg.Pool;
let admin: pg.Pool;
let owner: WebActor;
/** Works on their own contacts and quotes. */
let seller: WebActor;
/** May read and write every quote of the site, but no contact is assigned to them. */
let clerk: WebActor;
let site: string;
let priceId: string;

async function actor(id: string): Promise<WebActor> {
  return {
    kind: "user",
    id,
    credential: { kind: "web" as const, session: await openFullSession(db, id) },
  };
}

async function member(name: string, role: string) {
  const id = await createPerson(
    business,
    company,
    owner,
    { name, email: `${name.toLowerCase()}@example.test` },
    hash,
  );
  await setPersonRoles(business, company, owner, id, [role]);
  await setPersonSites(business, company, owner, id, [site]);
  return actor(id);
}

beforeAll(async () => {
  db = await createTestDatabase();
  const runtime = db.pool(RUNTIME_ROLE);
  business = db.pool(BUSINESS_ROLE);
  jobs = db.pool(JOBS_ROLE);
  admin = new pg.Pool({ connectionString: db.adminUrl });
  vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  await withCompany(runtime, company, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega')", [company]),
  );
  const code = await issueInstallCode(runtime, company);
  owner = await actor(
    await createOwner(runtime, company, { code, name: "Marco", email: "marco@example.test" }, hash),
  );
  const base = [business, company, owner] as const;
  site = await createSite(...base, "Laboratorio");
  await setPersonSites(...base, owner.id, [site]);
  const ready = (await readRoles(...base)).find((r) => r.readyKey === "sales");
  if (!ready) throw Error("missing sales role");
  seller = await member("Paolo", ready.id);
  clerk = await member(
    "Rita",
    await createCustomRole(...base, {
      name: "Preventivi",
      required: false,
      bundles: [
        { resource: "quote", operation: "read", fields: ["title", "lines"], scope: "all" },
        { resource: "quote", operation: "update", fields: ["lines"], scope: "all" },
        { resource: "contact", operation: "read", fields: ["name", "files"], scope: "all" },
      ],
    }),
  );
  await installOfficialPlugin(...base, "com.weft.tax-it");
  await installOfficialPlugin(...base, VENDITE_ID);
  await selectRegime(...base, "it");
  const variant = await createVariant(...base, await createProduct(...base, "Board"), "Oak");
  await setPrice(...base, await createPriceList(...base, "Prices", "EUR", true), variant, 12_000n);
  const price = (await listPrices(...base)).find((row) => row.variantId === variant);
  if (!price) throw Error("missing price");
  priceId = price.id;
  await applyMutant(admin, SHEET_MUTANTS, process.env.WEFT_RECORD_MUTANT);
}, 120_000);

afterEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
});

afterAll(async () => {
  vi.restoreAllMocks();
  await admin?.end();
  await db?.drop();
});

/** Runs SQL as the admin inside the company, with the triggers on or off. */
async function fixture(sql: string, args: unknown[], triggers = true) {
  const client = await admin.connect();
  try {
    await client.query("begin");
    await client.query("select set_config('weft.company_id',$1,true)", [company]);
    if (!triggers) await client.query("set local session_replication_role=replica");
    const done = await client.query(sql, args);
    expect(done.rowCount, sql).toBeGreaterThan(0);
    await client.query("commit");
    return done.rows;
  } finally {
    await client.query("rollback");
    client.release();
  }
}

const assign = (contact: string, person: WebActor, triggers = true) =>
  fixture("update weft.contacts set assignee=$2 where id=$1", [contact, person.id], triggers);
const person = (name: string, who = owner) =>
  createContact(business, company, who, { kind: "person", name, siteId: site });

const relate = (one: string, two: string) =>
  fixture(
    "insert into weft.contact_relations(company_id,first_id,second_id,type) values($1,least($2::uuid,$3::uuid),greatest($2::uuid,$3::uuid),'family')",
    [company, one, two],
  );

async function quoted(contact: string, who = owner) {
  const quote = await createQuote(business, company, who, contact, "Panels");
  const line = await addQuoteLine(business, company, who, quote, {
    kind: "vendite.product",
    priceId,
    category: "standard",
    body: "Board",
    quantity: 1,
  });
  return { quote, line };
}

/** Actions of the history that a person reads on a contact or a quote. */
async function history(who: WebActor, kind: "contact" | "quote", record: string) {
  const view = await readRecordHistory(business, company, who, kind, record);
  return (view?.rows ?? []).map((row) => row.action);
}

// ---- Supplier documents ----------------------------------------------------

const manifest = structuredClone(example);
manifest.id = "com.example.documents";
manifest.actions.push({ id: "workshop.supplier", version: 1, risk: "read", effects: [] });
manifest.documents = {
  supplierDocument: "workshop.supplier@1",
  purchaseFields: ["finish"],
  supplierRows: ["Oak"],
};
const blocks = [
  { component: "choice", name: "finish", options: ["Oak"] },
  { component: "person", name: "second" },
];
const generation = randomUUID();
const installation = randomUUID();

/** A confirmed sheet of a line. A later one replaces the earlier as the line's current sheet. */
async function confirmed(
  made: { quote: string; line: string; people: string[] },
  access?: "owner",
  version = 1,
  release = generation,
) {
  const sheet = randomUUID();
  await fixture(
    `insert into weft.plugin_sheets(company_id,plugin,plugin_name,generation,id,subject_id,resource,target,version,request_id,fingerprint,actor,serial,payload)
      select company_id,$2,$3,$4,$5,contact_id,'workshop.sheet',
        jsonb_build_object('slot','sales.quote.line','quote',id,'line',$6::text,'revision',revision,'access',$7::text),
        $10::int,gen_random_uuid(),'fixture',$8,$10::int,$9 from weft.quotes where id=$1`,
    [
      made.quote,
      installation,
      manifest.id,
      release,
      sheet,
      made.line,
      access ?? null,
      owner.id,
      { template: { blocks }, values: { finish: "Oak", second: made.people[1] } },
      version,
    ],
  );
  await fixture(
    "insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted) select $1,'plugin',$2,x,'plugin','restricted',true from unnest($3::uuid[]) x",
    [company, sheet, made.people],
  );
  return sheet;
}

/** An accepted quote with one confirmed sheet, on a flow of the given access. */
async function production(options: {
  access?: "owner";
  second?: boolean;
  who?: WebActor;
  draft?: (made: { quote: string; line: string }) => Promise<unknown>;
}) {
  const who = options.who ?? owner;
  const contact = await person("First " + randomUUID().slice(0, 4), who);
  const { quote, line } = await quoted(contact, who);
  await options.draft?.({ quote, line });
  const people = [contact];
  if (options.second) {
    const second = await person("Second", who);
    people.push(second);
    await relate(contact, second);
  }
  const known = await admin.query("select from weft.plugins where id=$1", [installation]);
  if (!known.rowCount) {
    await fixture(
      "insert into weft.plugins(company_id,id,plugin_id,manifest,state,context_revision) values($1,$2,$3,$4,'enabled',$5)",
      [
        company,
        installation,
        manifest.id,
        {
          ...manifest,
          ui: [
            { slot: "sales.quote.line", content: { flow: { resource: "workshop.sheet", blocks } } },
          ],
        },
        generation,
      ],
    );
    await docs.saveDocumentSettings(
      { pool: business, companyId: company, actor: owner },
      { plugin: manifest.id, generation, suppliers: ["Joinery"] },
    );
  }
  const sheet = await confirmed({ quote, line, people }, options.access);
  await fixture(
    `update weft.quotes set status='accepted',accepted_by=$2,accepted_at=now(),signed_upload=gen_random_uuid(),
      signed_sha256=sha256('fixture'),signed_size=1,signed_type='application/pdf' where id=$1`,
    [quote, who.id],
    false,
  );
  return { contact, quote, line, sheet, people };
}

/** Prepares the supplier PDF as the page does, with a plugin that answers one row. */
async function preview(who: WebActor, quote: string, line: string) {
  vi.spyOn(plugins, "loadPrivatePlugin").mockResolvedValue({
    answer: "verified",
    manifest,
    revision: generation,
    digest: "code",
    publisherKey: "key",
    packageDigest: "package",
  });
  vi.spyOn(runner, "runHostedPlugin").mockImplementation(async (_pool, _jobs, work) => {
    if ("interaction" in work) work.interaction?.result({ pages: [["Oak"]] });
    return "complete";
  });
  const client = { pool: business, companyId: company, actor: who };
  return docs.previewPluginDocument(client, business, quote, "en", { line, supplier: "Joinery" });
}

/** Issues the link of the supplier PDF and returns the file. */
async function issue(who: WebActor, quote: string, line: string) {
  const { id } = await preview(who, quote, line);
  const client = { pool: business, companyId: company, actor: who };
  const issued = await docs.confirmPluginDocument(client, quote, id, true);
  const asset = new URL("https://x" + ("url" in issued ? issued.url : "")).searchParams.get("file");
  if (!asset) throw Error("missing file");
  return asset;
}

const list = (who: WebActor, quote: string) =>
  docs.documentList({ pool: business, companyId: company, actor: who }, quote);

/** The two ways to a contact's file: its list and its bytes. */
async function files(who: WebActor, contact: string, asset: string) {
  const listed = await listContactPrivateAssets(business, company, who, contact);
  const read = await asViewer(business, company, who, (client) =>
    client.query("select from weft.asset_view_chunk($1,$2,0)", [asset, contact]),
  );
  return { listed: listed.map((row) => row.id).includes(asset), read: read.rowCount === 1 };
}

it("keeps the supplier PDF of an owner flow out of the contact's files", async () => {
  const made = await production({ access: "owner" });
  const asset = await issue(owner, made.quote, made.line);
  expect(await files(owner, made.contact, asset), "owner files").toEqual({
    listed: true,
    read: true,
  });
  await assign(made.contact, seller);
  expect(await files(seller, made.contact, asset), "seller files").toEqual({
    listed: false,
    read: false,
  });
  // An open sheet on the same line later does not open the PDF of the earlier one.
  await confirmed(made, undefined, 2);
  expect(await files(seller, made.contact, asset), "replaced sheet").toEqual({
    listed: false,
    read: false,
  });
});

it("leaves the supplier PDF of an open flow to whoever may open its sheet", async () => {
  const made = await production({ who: seller });
  const asset = await issue(seller, made.quote, made.line);
  expect(await files(seller, made.contact, asset), "open files").toEqual({
    listed: true,
    read: true,
  });
  expect(await history(seller, "contact", made.contact), "open contact").toContain(
    "core.asset.linked",
  );
  expect(await history(seller, "quote", made.quote), "open quote").toContain(
    "core.quote.share_issued",
  );
  expect(await list(seller, made.quote), "open list").toMatchObject({
    bound: true,
    lines: [made.line],
    links: [{ line: made.line, recipient: "Joinery" }],
  });
  await assign(made.contact, owner);
  await assign(made.contact, seller);
  expect(await files(seller, made.contact, asset), "open files later").toMatchObject({
    read: true,
  });
  // As for the original: a line that belongs to the owner now closes its earlier PDF too.
  await confirmed(made, "owner", 2, randomUUID());
  expect(await files(seller, made.contact, asset), "reserved later").toMatchObject({ read: false });
  // Without any sheet nothing says who may open the file.
  await fixture("delete from weft.plugin_sheets where target->>'quote'=$1", [made.quote], false);
  expect(await files(seller, made.contact, asset), "no sheet").toMatchObject({ read: false });
});

it("asks for the access of the sheet in the history of its PDF", async () => {
  const made = await production({ access: "owner" });
  await issue(owner, made.quote, made.line);
  await docs.documentList({ pool: business, companyId: company, actor: owner }, made.quote);
  const { revokeQuoteShare } = await import("../../src/index.ts");
  await revokeQuoteShare(business, company, owner, made.quote);
  await assign(made.contact, seller);
  const contact = await history(seller, "contact", made.contact);
  expect(contact, "seller contact").not.toContain("core.asset.linked");
  const quote = await history(clerk, "quote", made.quote);
  expect(quote).toContain("core.quote.created");
  expect(quote, "clerk issued").not.toContain("core.quote.share_issued");
  expect(quote, "clerk revoked").not.toContain("core.quote.share_revoked");
  await assign(made.contact, owner);
  expect(await history(owner, "quote", made.quote), "owner quote").toEqual(
    expect.arrayContaining(["core.quote.share_issued", "core.quote.share_revoked"]),
  );
  expect(await history(owner, "contact", made.contact), "owner contact").toContain(
    "core.asset.linked",
  );
});

it("closes the history of a document for two people to whoever lost one of them", async () => {
  const made = await production({ second: true });
  await issue(owner, made.quote, made.line);
  expect(await history(owner, "contact", made.contact), "both people").toContain(
    "core.asset.linked",
  );
  await assign(made.people[1] ?? "", seller);
  const contact = await history(owner, "contact", made.contact);
  expect(contact).toContain("core.contact.created");
  expect(contact, "owner without the second").not.toContain("core.asset.linked");
  const quote = await history(owner, "quote", made.quote);
  expect(quote).toContain("core.quote.created");
  expect(quote, "owner without the second").not.toContain("core.quote.share_issued");
});

it("exports the links of the documents that the reader may open", async () => {
  const made = await production({ second: true });
  const [first = "", second = ""] = made.people;
  await issue(owner, made.quote, made.line);
  const exported = async () => {
    const result = await personRights(business, company, owner, made.contact, "export");
    if (!result || !("data" in result)) throw Error("missing export");
    const data = result.data as { documentShares: object[]; quotes: { shares: object[] }[] };
    return {
      links: data.documentShares.length,
      quote: data.quotes[0]?.shares.length,
      omitted: "omitted" in result && result.omitted,
      review: result.review,
    };
  };
  const whole = await exported();
  expect(whole, "whole export").toMatchObject({ links: 1, quote: 1, omitted: false });
  const partial = { links: 0, quote: 0, omitted: true, review: true };
  await assign(second, seller);
  expect(await exported(), "without the second").toEqual(partial);
  await assign(second, owner);

  // The two steps that the notice names, with the actions behind the pages.
  const base = [business, company, owner] as const;
  const elsewhere = await createSite(...base, "Magazzino");
  await fixture("update weft.contacts set site_id=$2 where id=$1", [second, elsewhere]);
  await setPersonSites(...base, owner.id, [site]);
  expect(await exported(), "without the site").toEqual(partial);
  await setPersonSites(...base, owner.id, [site, elsewhere]);
  expect(await exported(), "with the site again").toEqual(whole);
  const link = (await readContactRelations(...base, first))?.relations[0];
  if (!link) throw Error("missing relation");
  await setContactRelation(...base, first, {
    relatedId: second,
    expectedRevision: link.revision,
    type: null,
    direction: null,
  });
  expect(await exported(), "without the relation").toEqual(partial);
  await setContactRelation(...base, first, {
    relatedId: second,
    expectedRevision: null,
    type: "family",
    direction: null,
  });
  expect(await exported(), "with the relation again").toEqual(whole);
});

it("reads the role once, before it looks for the source of old facts", async () => {
  const contact = await person("Old files", seller);
  await fixture(
    `insert into weft.audit_facts(company_id,id,occurred_at,outcome,actor_kind,actor_name,via,action_id,
        action_version,target_kind,target_id)
      select company_id,gen_random_uuid(),occurred_at,outcome,actor_kind,actor_name,via,'core.asset.linked',1,
        target_kind,target_id from weft.audit_facts, generate_series(1,60)
        where target_id=$1 and action_id='core.contact.created'`,
    [contact],
    false,
  );
  const client = await admin.connect();
  try {
    await client.query("begin");
    await client.query("set local track_functions='all'");
    await client.query("select set_config('weft.company_id',$1,true)", [company]);
    await client.query("select weft.prove_session($1)", [seller.credential.session]);
    const read = await client.query("select weft.record_history_for('contact',$1,null) view", [
      contact,
    ]);
    const shown = read.rows[0].view.rows.map((row: { action: string }) => row.action);
    expect(shown).toContain("core.contact.created");
    expect(shown).not.toContain("core.asset.linked");
    const calls = await client.query(
      "select coalesce(pg_stat_get_xact_function_calls('weft.record_web_owner(uuid)'::regprocedure),0)::int n",
    );
    expect(calls.rows[0].n, "role reads").toBe(1);
    // The same rule where a single fact is read, as for the start of a page.
    const one = await client.query(
      `select weft.fact_source_open($2,f) readable from weft.audit_facts f
        where f.target_id=$1 and f.action_id='core.asset.linked' limit 1`,
      [contact, seller.id],
    );
    expect(one.rows[0].readable, "one old fact").toBe(false);
  } finally {
    await client.query("rollback");
    client.release();
  }
});

it("shows a fact written without the id of its file to the owner only", async () => {
  const made = await production({ who: seller });
  await issue(seller, made.quote, made.line);
  expect(await history(seller, "contact", made.contact)).toContain("core.asset.linked");
  await fixture(
    `delete from weft.audit_content a using weft.audit_facts f where f.id=a.fact_id
      and f.target_id=any($1::uuid[]) and f.action_id in ('core.asset.linked','core.quote.share_issued')`,
    [[made.contact, made.quote]],
    false,
  );
  expect(await history(seller, "contact", made.contact), "old file").not.toContain(
    "core.asset.linked",
  );
  expect(await history(seller, "quote", made.quote), "old link").not.toContain(
    "core.quote.share_issued",
  );
  await assign(made.contact, owner);
  expect(await history(owner, "contact", made.contact), "old for the owner").toContain(
    "core.asset.linked",
  );
});

it("lists the documents of a quote with the access of the reader", async () => {
  const hidden = { bound: false, lines: [], links: [] };
  const reserved = await production({ access: "owner" });
  await issue(owner, reserved.quote, reserved.line);
  expect(await list(owner, reserved.quote), "owner list").toMatchObject({
    bound: true,
    lines: [reserved.line],
    links: [{ line: reserved.line, recipient: "Joinery" }],
  });
  expect(await list(clerk, reserved.quote), "reserved list").toMatchObject(hidden);
  expect(
    await readQuoteShare(business, company, clerk, reserved.quote),
    "ordinary link",
  ).toMatchObject({ live: false, opensUsed: 0 });

  // The buyer is assigned to the reader, the second person is not.
  const pair = await production({ second: true });
  await issue(owner, pair.quote, pair.line);
  await fixture(
    "update weft.contacts set assignee=$2 where id=$1",
    [pair.contact, clerk.id],
    false,
  );
  await fixture(
    `insert into weft.role_grants(company_id,role_id,resource,operation,fields,scope)
      select company_id,role_id,'contact','read',array['notes'],'all' from weft.user_roles where user_id=$1`,
    [clerk.id],
    false,
  );
  expect(await list(clerk, pair.quote), "pair list").toMatchObject(hidden);
  await fixture(
    "update weft.contacts set assignee=$2 where id=$1",
    [pair.people[1], clerk.id],
    false,
  );
  expect(await list(clerk, pair.quote), "whole pair").toMatchObject({
    bound: true,
    lines: [pair.line],
  });
});

it("tells an open page when what it listed may no longer be opened", async () => {
  const made = await production({ who: seller, second: true });
  const held = { ...(await list(seller, made.quote)), writes: true };
  expect(held.lines).toEqual([made.line]);
  const check = (who: WebActor, more: object = {}) =>
    docs.documentsStillOpen({ pool: business, companyId: company, actor: who }, made.quote, {
      ...held,
      ...more,
    });
  expect(await check(seller), "own page").toBe(true);
  // An issue uses up the preview. The page may still show the link.
  await issue(seller, made.quote, made.line);
  expect(await check(seller), "after the issue").toBe(true);
  expect(await check(seller, { originals: [randomUUID()] }), "lost original").toBe(false);
  const events = await admin.query(
    "select from weft.plugin_document_events where quote_id=$1 and decision not in ('preview')",
    [made.quote],
  );
  expect(events.rowCount).toBe(0);
  // The seller keeps the buyer and the quote, but not the second person of the sheet.
  await assign(made.people[1] ?? "", owner, false);
  expect(await check(seller), "without the second person").toBe(false);
  await assign(made.contact, owner, false);
  expect(await check(seller), "without the quote").toBe(false);
});

it("prepares no supplier PDF of a line with an open part, and closes the page that shows one", async () => {
  const made = await production({ who: seller });
  const held = await list(seller, made.quote);
  expect(held.lines, "nothing waits").toEqual([made.line]);
  const client = { pool: business, companyId: company, actor: seller };
  const { id } = await preview(seller, made.quote, made.line);
  await fixture(
    `update weft.quote_lines set waiting='[{"part":"left","name":{"it":"Sinistra","en":"Left"},"text":{"it":"a","en":"a"}}]' where id=$1`,
    [made.line],
    false,
  );
  expect((await list(seller, made.quote)).lines, "list").toEqual([]);
  expect(
    await docs.documentsStillOpen(client, made.quote, { ...held, writes: true }),
    "open page",
  ).toBe(false);
  const refusal = (work: Promise<unknown>) =>
    work.then(
      () => "made",
      (error: Error) => String(error.cause ?? error),
    );
  const again = await refusal(preview(seller, made.quote, made.line));
  expect(again, "prepare").toContain("quote line refused");
  const link = await refusal(docs.confirmPluginDocument(client, made.quote, id, true));
  expect(link, "issue").not.toBe("made");
  for (const text of [again, link]) expect(text, "nobody is named").not.toContain("First");
});

// ---- Flows -----------------------------------------------------------------

/** A signed package: a survey of the contact, and an open line that can read it. */
async function install(
  pluginId: string,
  access?: "owner",
  stock?: "owner",
  change?: (line: { access?: string; blocks: { name?: string; component: string }[] }) => void,
) {
  const card = structuredClone(example);
  // This package has flows alone, without the files of the sample's screen.
  delete card.screens;
  card.id = pluginId;
  change?.(card.ui[1].content.flow);
  if (access) card.ui[0].content.flow.access = access;
  if (stock) card.data.companySchemas["workshop.stock"].access = stock;
  const raw = JSON.stringify(
    createPrivatePluginPackage({
      companyId: company,
      files: { "manifest.json": JSON.stringify(card) },
      publisherPrivateKey: publisher.privateKey,
      reviewerPrivateKey: reviewer.privateKey,
    }),
  );
  const seen = inspectPrivatePluginPackage(raw, company, trust, "en");
  if (!seen.ok) throw Error(JSON.stringify(seen));
  const base = [business, company, owner] as const;
  expect(
    await installPrivatePlugin(...base, raw, seen.preview.consentDigest, { trust }),
  ).toMatchObject({ answer: "installed" });
  const loaded = await loadPrivatePlugin(jobs, company, pluginId, null, { trust });
  if (loaded?.answer !== "verified") throw Error("unverified");
  const call = (who: WebActor, target: object, data: object = {}) =>
    pluginFlow(
      business,
      jobs,
      company,
      who,
      pluginId,
      { generation: loaded.revision, target, phase: "open", ...data },
      { trust },
    );
  const open = async (who: WebActor, target: object) => {
    const state = await call(who, target);
    if (state.status !== "ok") throw Error("open " + JSON.stringify(state));
    return { stamp: state.stamp, mode: state.mode };
  };
  const survey = async (who: WebActor, contact: string, request: string = randomUUID()) => {
    const target = { slot: "contact.detail.tab", contact };
    const saved = await call(who, target, {
      ...(await open(who, target)),
      phase: "confirm",
      values: { width: 42, finish: "oak", code: "S" },
      decisions: { code: { action: "include" } },
      request,
    });
    if (!saved.saved) throw Error("survey " + JSON.stringify(saved));
    return saved.saved.id;
  };
  return { call, open, survey };
}

const typed = { origin: "typed", width: 42, finish: "oak", layout: "single", piece: "P" };
const row = (made: { quote: string; line: string }) => ({
  slot: "sales.quote.line",
  quote: made.quote,
  line: made.line,
  revision: 1,
});

type Flow = Awaited<ReturnType<typeof install>>;

/** Confirms the sheet of a line, with an id that may belong to another sheet. */
async function confirmLine(
  flow: Flow,
  who: WebActor,
  made: { quote: string; line: string },
  request: string,
) {
  const target = row(made);
  const values = { ...typed };
  const opened = await flow.open(who, target);
  const { basis } = await flow.call(who, target, { ...opened, phase: "check", values });
  return flow.call(who, target, {
    ...opened,
    phase: "confirm",
    values,
    decisions: { piece: { action: "include" } },
    request,
    basis,
  });
}

it("refuses the sheet of an owner flow to an open flow, also for the owner", async () => {
  const flow = await install("com.example.reserved", "owner");
  const contact = await person("Reserved survey");
  const survey = await flow.survey(owner, contact);
  const target = row(await quoted(contact));
  const opened = await flow.open(owner, target);
  const values = { ...typed, origin: "survey", survey };
  expect(
    await flow.call(owner, target, { ...opened, phase: "calculate", values, decisions: {} }),
    "owner sheet",
  ).toEqual({ status: "source_unavailable" });
  expect(
    await flow.call(owner, target, {
      ...opened,
      phase: "list",
      values: { origin: "survey" },
      list: { field: "survey", query: "", page: 0 },
    }),
    "owner options",
  ).toMatchObject({ status: "ok", options: { items: [] } });
});

it("hides the confirmation of an owner sheet in the contact's history", async () => {
  const flow = await install("com.example.history", "owner");
  const contact = await person("Survey history");
  await flow.survey(owner, contact);
  const both = ["core.plugin.number.assigned", "core.plugin.record.created"];
  expect(await history(owner, "contact", contact), "owner survey").toEqual(
    expect.arrayContaining(both),
  );
  await assign(contact, seller);
  const seen = await history(seller, "contact", contact);
  expect(seen).toContain("core.contact.created");
  expect(
    seen.filter((action) => both.includes(action)),
    "seller survey",
  ).toEqual([]);
});

it("refuses an owner-only record type to an open flow, also for the owner", async () => {
  const flow = await install("com.example.catalog", undefined, "owner");
  const target = row(await quoted(await person("Reserved catalogue")));
  expect(await flow.call(owner, target), "owner catalogue").toEqual({
    status: "source_unavailable",
  });
});

it("keeps the older rows of the owner out of an open flow", async () => {
  // A record type that was owner-only and is declared open later keeps such rows.
  const add = (plugin: string, key: string, kept: boolean) =>
    fixture(
      `insert into weft.plugin_company_records(company_id,plugin,resource,record_key,label,value,company_scoped,owner_only)
        select company_id,id,'workshop.stock',$2,$2,jsonb_build_object('name',$2::text,'depth',18),true,$3
          from weft.plugins where plugin_id=$1`,
      [plugin, key, kept],
      false,
    );
  /** What the owner reads of a kept row: the version of all rows, one page, one pick. */
  const read = async (plugin: string, flow: Flow) => {
    await add(plugin, "FREE", false);
    const target = row(await quoted(await person("Kept rows")));
    const before = await flow.open(owner, target);
    await add(plugin, "KEPT", true);
    const after = await flow.open(owner, target);
    const listed = await flow.call(owner, target, {
      ...after,
      phase: "list",
      values: { ...typed },
      list: { field: "stock", query: "", page: 0 },
    });
    const picked = await flow.call(owner, target, {
      ...after,
      phase: "check",
      values: { ...typed, stock: "KEPT" },
    });
    return {
      unchanged: before.stamp === after.stamp,
      page: (listed.options?.items ?? []).map((item: { id: string }) => item.id),
      pick: picked.status,
    };
  };
  const open = await read("com.example.kept", await install("com.example.kept"));
  expect(open.unchanged, "kept version").toBe(true);
  expect(open.page, "kept page").toEqual(["FREE"]);
  expect(open.pick, "kept pick").toBe("source_unavailable");
  const reserved = await install("com.example.keeper", undefined, undefined, (line) => {
    line.access = "owner";
  });
  expect(await read("com.example.keeper", reserved), "owner flow").toEqual({
    unchanged: false,
    page: ["FREE", "KEPT"],
    pick: "ok",
  });
  // A flow without a pick reads the whole catalogue.
  const whole = await install("com.example.whole", undefined, undefined, (line) => {
    line.blocks = line.blocks.filter((b) => b.component !== "pick" && b.name !== "depth");
  });
  expect((await read("com.example.whole", whole)).unchanged, "kept catalogue").toBe(true);
});

it("asks for every person of a sheet in the history of its confirmation", async () => {
  const flow = await install("com.example.pair");
  const contact = await person("Pair survey", seller);
  const second = await person("Pair second", seller);
  await relate(contact, second);
  const survey = await flow.survey(seller, contact);
  await fixture(
    "insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted) values($1,'plugin',$2,$3,'plugin','restricted',true)",
    [company, survey, second],
  );
  const both = ["core.plugin.number.assigned", "core.plugin.record.created"];
  expect(await history(seller, "contact", contact), "whole pair").toEqual(
    expect.arrayContaining(both),
  );
  await assign(second, owner);
  const seen = await history(seller, "contact", contact);
  expect(seen).toContain("core.contact.created");
  expect(
    seen.filter((action) => both.includes(action)),
    "lost second",
  ).toEqual([]);
});

it("keeps an open flow, its sources and its history as they were", async () => {
  const flow = await install("com.example.open");
  const contact = await person("Open survey", seller);
  const survey = await flow.survey(seller, contact);
  const target = row(await quoted(contact, seller));
  const opened = await flow.open(seller, target);
  const values = { ...typed, origin: "survey", survey };
  const calculated = await flow.call(seller, target, {
    ...opened,
    phase: "calculate",
    values,
    decisions: {},
  });
  expect(calculated, "open sheet").toMatchObject({ status: "ok" });
  expect(await history(seller, "contact", contact), "open survey").toEqual(
    expect.arrayContaining(["core.plugin.number.assigned", "core.plugin.record.created"]),
  );
  // An open page checks the sheets and the records it shows, not only the people.
  const check = (shown: object) =>
    flow.call(seller, target, { ...opened, phase: "check", values: shown });
  expect(await check(values), "live check").toMatchObject({ status: "ok" });
  expect(await check({ ...typed, stock: "missing" }), "record check").toEqual({
    status: "source_unavailable",
  });
  await fixture(
    `update weft.plugin_sheets set target=target||'{"access":"owner"}' where id=$1`,
    [survey],
    false,
  );
  expect(await check(values), "sheet check").toEqual({ status: "source_unavailable" });
  expect(await check(typed), "other check").toMatchObject({ status: "ok" });
});

it("answers a repeated id of a hidden sheet as an unknown one", async () => {
  const flow = await install("com.example.repeated", "owner");
  const request = randomUUID();
  const hidden = await flow.survey(owner, await person("Hidden survey"), request);
  const contact = await person("Own quote", seller);
  const target = row(await quoted(contact, seller));
  const opened = await flow.open(seller, target);
  const values = { ...typed };
  const read = await flow.call(seller, target, { ...opened, phase: "check", values });
  const confirm = () =>
    flow.call(seller, target, {
      ...opened,
      phase: "confirm",
      values,
      decisions: { piece: { action: "include" } },
      request,
      basis: read.basis,
    });
  const first = await confirm();
  expect(first, "hidden id").toMatchObject({ status: "ok" });
  expect(first.saved?.id).not.toBe(hidden);
  // A lost answer is still resolved by the same request, without a second sheet.
  const again = await confirm();
  expect(again.saved?.id, "same receipt").toBe(first.saved?.id);
  // An id of a sheet that the person can read is still a conflict.
  const other = row(await quoted(contact, seller));
  const elsewhere = await flow.open(seller, other);
  const own = randomUUID();
  const again2 = { phase: "confirm", values, decisions: { piece: { action: "include" } } };
  const basis = (await flow.call(seller, other, { ...elsewhere, phase: "check", values })).basis;
  expect(
    await flow.call(seller, other, { ...elsewhere, ...again2, request: own, basis }),
  ).toMatchObject({ status: "ok" });
  const third = row(await quoted(contact, seller));
  expect(
    await flow.call(seller, third, {
      ...(await flow.open(seller, third)),
      ...again2,
      request: own,
      basis,
    }),
    "own id",
  ).toEqual({ status: "version_changed" });
});

it("answers the author of a sheet that they can no longer open as anybody else", async () => {
  const flow = await install("com.example.author");
  const confirm = async (contact: string, request: string, on?: { quote: string; line: string }) =>
    confirmLine(flow, seller, on ?? (await quoted(contact, seller)), request);
  const own = await person("Own next", seller);
  const taken = async (contact: string) => {
    const request = randomUUID();
    const made = await quoted(contact, seller);
    const saved = await confirm(contact, request, made);
    if (!saved.saved) throw Error("confirm " + JSON.stringify(saved));
    expect(await confirm(own, request), "readable sheet").toEqual({ status: "version_changed" });
    return { ...made, request, id: saved.saved.id };
  };

  const moved = await person("Moved away", seller);
  const first = await taken(moved);
  await assign(moved, owner);
  expect(await confirm(own, first.request), "lost contact").toMatchObject({ status: "ok" });

  const kept = await person("Kept", seller);
  const second = await person("Lost second", seller);
  await relate(kept, second);
  const pair = await taken(kept);
  await fixture(
    "insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted) values($1,'plugin',$2,$3,'plugin','restricted',true)",
    [company, pair.id, second],
  );
  await assign(second, owner);
  expect(await confirm(own, pair.request), "lost second").toMatchObject({ status: "ok" });

  // The contact stays readable, the quote of the sheet does not.
  const third = await taken(await person("Lost quote", seller));
  await fixture(
    "update weft.plugin_sheets set target=target||$2 where id=$1",
    [third.id, { quote: first.quote }],
    false,
  );
  expect(await confirm(own, third.request), "lost quote").toMatchObject({ status: "ok" });

  // A second loss does not tell more than the first.
  const again = await confirm(own, first.request);
  expect(again, "own derived sheet").toEqual({ status: "version_changed" });
  await assign(own, owner);
  const next = await person("Later", seller);
  expect(await confirm(next, first.request), "lost twice").toMatchObject({ status: "ok" });
});

// ---- One rule --------------------------------------------------------------

/** A person of their own role, with the grants of a salesperson. */
async function salesperson(name: string) {
  const role = randomUUID();
  await fixture("insert into weft.roles(company_id,id,name) values($1,$2,$3)", [
    company,
    role,
    name,
  ]);
  await fixture(
    `insert into weft.role_grants(company_id,role_id,resource,operation,fields,scope)
      select g.company_id,$1,g.resource,g.operation,g.fields,g.scope from weft.role_grants g
        join weft.roles r on r.id=g.role_id where r.ready_key='sales'`,
    [role],
    false,
  );
  return member(name, role);
}

it("gives the same answer in every reader for each right that is taken away", async () => {
  const flow = await install("com.example.table");
  const table: Record<string, unknown> = {};
  const expected: Record<string, unknown> = {};
  const clerk = await salesperson("Table");
  const cases = [clerk, owner].flatMap((who) => [
    { who, old: false },
    { who, old: true },
  ]);
  for (const { who, old } of cases) {
    const other = who === owner ? seller : owner;
    let confirmation = "";
    const made = await production({
      who,
      second: true,
      draft: async (line) => {
        const saved = await confirmLine(flow, who, line, randomUUID());
        if (!saved.saved) throw Error("confirm " + JSON.stringify(saved));
        confirmation = saved.saved.id;
      },
    });
    const [contact = "", second = ""] = made.people;
    await fixture(
      "insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted) values($1,'plugin',$2,$3,'plugin','restricted',true)",
      [company, confirmation, second],
    );
    const asset = await issue(who, made.quote, made.line);
    const held = { ...(await list(who, made.quote)), writes: true };
    vi.restoreAllMocks();
    vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
    const own = await person("Table own", who);
    const sheets = [made.sheet, confirmation];
    // An older sheet has its people in its links only, not in the row.
    if (old)
      await fixture(
        "update weft.plugin_sheets set purchase_people=null where id=any($1::uuid[])",
        [sheets],
        false,
      );

    const readers = async () => {
      // Each round asks with an id that was never refused before.
      const request = randomUUID();
      await fixture(
        "update weft.plugin_sheets set request_id=$2 where id=$1",
        [confirmation, request],
        false,
      );
      const facts = await history(who, "contact", contact);
      const file = await files(who, contact, asset).catch(() => ({ listed: false, read: false }));
      const listed = await list(who, made.quote).catch(() => ({
        lines: [] as string[],
        bound: false,
      }));
      const target = { slot: "contact.detail.tab", contact: own };
      const repeated = await flow.call(who, target, {
        ...(await flow.open(who, target)),
        phase: "confirm",
        values: { width: 42, finish: "oak", code: "S" },
        decisions: { code: { action: "include" } },
        request,
      });
      const archived = await asViewer(business, company, who, (client) =>
        client.query("select weft.sheet_archive($1,null) items", [contact]),
      );
      const ids = (archived.rows[0].items as { id: string }[]).map((item) => item.id);
      const answers: Record<string, boolean> = {
        list: listed.lines.includes(made.line),
        bound: listed.bound,
        file: file.listed,
        bytes: file.read,
        confirmation: facts.includes("core.plugin.record.created"),
        number: facts.includes("core.plugin.number.assigned"),
        pdf: facts.includes("core.asset.linked"),
        link: (await history(who, "quote", made.quote)).includes("core.quote.share_issued"),
        page: await docs.documentsStillOpen(
          { pool: business, companyId: company, actor: who },
          made.quote,
          held,
        ),
        // The id of a sheet that the person can open is taken. Any other id is free.
        replay: repeated.status === "version_changed",
        archive: sheets.every((id) => ids.includes(id)),
      };
      if (who === owner) {
        const result = await personRights(business, company, who, contact, "export");
        const data = result && "data" in result ? result.data : {};
        answers.export = (data as { documentShares?: object[] }).documentShares?.length === 1;
      }
      return answers;
    };
    const grant = (change: string, field: string) =>
      fixture(
        `update weft.role_grants set fields=${change} where resource='quote' and operation='read'
          and role_id in (select role_id from weft.user_roles where user_id=$1)`,
        [who.id, field],
        false,
      );
    const quoteRight = (field: string) => ({
      take: () => grant("array_remove(fields,$2)", field),
      give: () => grant("fields||$2::text", field),
    });
    const personRight = (id: string) => ({
      take: () => assign(id, other, false),
      give: () => assign(id, who, false),
    });
    const access = (value: string | null) =>
      fixture(
        "update weft.plugin_sheets set target=target||jsonb_build_object('access',$2::text) where id=any($1::uuid[])",
        [sheets, value],
        false,
      );
    const rights = {
      contact: personRight(contact),
      second: personRight(second),
      title: quoteRight("title"),
      lines: quoteRight("lines"),
      sheet: { take: () => access("owner"), give: () => access(null) },
    };
    const name = (who === owner ? "owner" : "salesperson") + (old ? ", older sheet" : "");
    const all = (open: boolean, seen: object) =>
      Object.fromEntries(Object.keys(seen).map((reader) => [reader, open]));
    const whole = await readers();
    table[`${name}, every right`] = whole;
    expected[`${name}, every right`] = all(true, whole);
    for (const [right, { take, give }] of Object.entries(rights)) {
      await take();
      try {
        const seen = await readers();
        table[`${name} without ${right}`] = seen;
        expected[`${name} without ${right}`] = {
          ...all(who === owner && right === "sheet", seen),
          // The archive keeps the sheet of its own contact and closes the values of a person
          // that the reader may not open. A copy cannot be closed in part.
          ...(right === "second" ? { archive: true } : {}),
        };
      } finally {
        await give();
      }
    }
  }
  expect(table, "readers").toEqual(expected);
}, 120_000);

// ---- Locks -----------------------------------------------------------------

it("takes the team lock before it writes the acceptance of a weaker erasure", async () => {
  const begin = async (client: pg.PoolClient) => {
    await client.query("begin");
    await client.query("select set_config('weft.company_id',$1,true)", [company]);
    await client.query("select weft.prove_session($1)", [owner.credential.session]);
  };
  const accept = "select weft.accept_weaker_erasure('com.example.weaker')";
  const team = "select weft.lock_team($1)";
  const [one, two] = [await admin.connect(), await admin.connect()];
  try {
    // An acceptance that nobody used stays: the next one removes it.
    await begin(one);
    await one.query(accept);
    await one.query("commit");
    await begin(one);
    await one.query(accept);
    await begin(two);
    const pid = (await two.query("select pg_backend_pid() pid")).rows[0].pid;
    const second = (async () => {
      await two.query(team, [company]);
      await two.query(accept);
      await two.query("commit");
      return "done";
    })().catch((error: { code?: string }) => error.code);
    await vi.waitFor(async () => {
      const waiting = await admin.query(
        "select from pg_stat_activity where pid=$1 and wait_event_type='Lock'",
        [pid],
      );
      expect(waiting.rowCount).toBe(1);
    }, 10_000);
    const first = await one
      .query(team, [company])
      .then(() => one.query("commit"))
      .then(
        () => "done",
        (error: { code?: string }) => error.code,
      );
    if (first !== "done") await one.query("rollback");
    expect([first, await second], "lock order").toEqual(["done", "done"]);
  } finally {
    await one.query("rollback");
    await two.query("rollback");
    one.release();
    two.release();
  }
});

// ---- A restored copy -------------------------------------------------------

// The last test: it leaves the database as a restore does.
it("asks for the present access in the history of a restored copy", async () => {
  const made = await production({ who: seller, second: true });
  const [contact = "", second = ""] = made.people;
  const asset = await issue(seller, made.quote, made.line);
  // The copy knows the holder of the contact, and nobody for the second person.
  const custody = Buffer.from(second.replaceAll("-", ""), "hex");
  const migrator = db.pool(MIGRATOR_ROLE);
  await withCompany(migrator, company, async (client) => {
    const state = await currentState(client);
    const held = state.held as Record<string, Record<string, string>>;
    for (const [holder, ids] of Object.entries(held["contacts.assignee"] ?? {})) {
      const packed = Buffer.from(ids, "base64").toString("hex").match(/.{32}/g) ?? [];
      const known = packed.filter((id) => id !== custody.toString("hex"));
      (held["contacts.assignee"] ?? {})[holder] = Buffer.from(known.join(""), "hex").toString(
        "base64",
      );
    }
    await applyState(client, state);
  });
  const admit = async (who: WebActor) => {
    await admin.query("update weft_auth.users set deactivated_at=null where id=$1", [who.id]);
    return actor(who.id);
  };
  const [back, chief] = [await admit(seller), await admit(owner)];
  const seen = async () => ({
    pdf: (await history(back, "contact", contact)).includes("core.asset.linked"),
    link: (await history(back, "quote", made.quote)).includes("core.quote.share_issued"),
    ...(await files(back, contact, asset)),
  });
  expect(await history(back, "contact", contact)).toContain("core.contact.created");
  expect(await seen(), "second in custody").toEqual({
    pdf: false,
    link: false,
    listed: false,
    read: false,
  });
  expect(await history(chief, "quote", made.quote), "the owner").not.toContain(
    "core.quote.share_issued",
  );
  // Given back to its holder, the history opens. The links stay closed.
  await assign(second, back);
  expect(await seen(), "second given back").toEqual({
    pdf: true,
    link: true,
    listed: true,
    read: true,
  });
  expect((await list(back, made.quote)).links, "closed links").toEqual([]);
  // A document that the copy lost leaves a fact without a source: it is the owner's.
  await fixture("delete from weft.quote_shares where quote_id=$1", [made.quote], false);
  expect(await seen(), "lost document").toMatchObject({ pdf: false, link: false });
});
