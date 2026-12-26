// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { admitContentValue, contentProblem } from "@weft/license-check";
import { checkManifestJson } from "@weft/plugin-manifest";
import type pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { asViewer } from "../../src/contacts.ts";
import {
  BUSINESS_ROLE,
  bindSalesProvider,
  CatalogDeniedError,
  CatalogInputError,
  catalogWritesOpen,
  changePlugin,
  checkRegime,
  createOwner,
  createPerson,
  createPriceList,
  createProduct,
  createVariant,
  ensureVendite,
  installOfficialPlugin,
  installPlugin,
  issueInstallCode,
  listPlugins,
  listPriceLists,
  listPrices,
  listProducts,
  listTaxRegimes,
  listVariants,
  MIGRATOR_ROLE,
  MONEY_CAP,
  type PersonActor,
  QuoteSalesOffError,
  RUNTIME_ROLE,
  readTaxLine,
  readTaxReadiness,
  selectRegime,
  setPrice,
  UnseenTextError,
  VENDITE_ID,
  withCompany,
} from "../../src/index.ts";
import * as gate from "../../src/plugin-runner/gate.ts";
import { repositoryRoot } from "../../src/repository-root.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";

const hash = async () => "hash-of-the-fixture-password";

let db: TestDatabase;
let runtime: pg.Pool;
let business: pg.Pool;

async function actor(personId: string): Promise<PersonActor> {
  return {
    kind: "user",
    id: personId,
    credential: { kind: "web" as const, session: await openFullSession(db, personId) },
  };
}

async function companyOf(name: string, email: string, companyName: string) {
  const id = randomUUID();
  await withCompany(runtime, id, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, $2)", [id, companyName]),
  );
  const code = await issueInstallCode(runtime, id);
  const person = await actor(await createOwner(runtime, id, { code, name, email }, hash));
  return { id, person };
}

function fyDocument(rate: number, validFrom: string) {
  return {
    schema: "tax.regime@1",
    purpose: "tax-regime",
    path: "regime.json",
    regime_id: "fy",
    mark: "none",
    currency: "EUR",
    rounding: "half_up",
    categories: [{ id: "ordinary", label: { en: "Ordinary", it: "Ordinaria" } }],
    rates: [{ category: "ordinary", rate_bps: rate, valid_from: validFrom, valid_to: null }],
    line_fields: [],
    document_fields: [],
    legal_notes: [{ en: "Fixture regime.", it: "Regime di prova." }],
  };
}

const FY_CARD = JSON.stringify({
  format: 2,
  id: "com.example.tax-fy",
  version: "0.1.0",
  publisher: "example",
  engines: { weft: ">=0.1.0 <1.0.0" },
  requiresCapabilities: {},
  providesCapabilities: { "tax.regime": "1" },
  data: { grants: [], export: false, search: [] },
  actions: [],
});

function sqlCard(id: string, extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    format: 2,
    id,
    version: "0.1.0",
    publisher: "example",
    engines: { weft: ">=0.1.0 <1.0.0" },
    requiresCapabilities: {},
    providesCapabilities: id.includes(".tax-") ? { "tax.regime": "1" } : {},
    events: { emits: [], subscribes: [] },
    data: { grants: [], export: false, search: [], adds: { recordTypes: [], lineKinds: [] } },
    actions: [],
    ui: [],
    jobs: [],
    connectors: [],
    ...extra,
  });
}

beforeAll(async () => {
  vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  db = await createTestDatabase();
  runtime = db.pool(RUNTIME_ROLE);
  business = db.pool(BUSINESS_ROLE);
  const admin = await db.connect("admin");
  await admin.query("drop index weft.companies_one_company");
  await admin.end();
});

afterAll(async () => {
  vi.restoreAllMocks();
  await db?.drop();
});

it("vendite installs only when a tax regime provider is present", async () => {
  const { id, person } = await companyOf("Ada", "ada-gate@example.test", "Bottega");
  expect(await ensureVendite(business, id, person)).toEqual({
    answer: "capability_missing",
    menu: false,
  });
  const raw = await readFile(
    join(repositoryRoot(), "plugins/vendite/release/manifest.json"),
    "utf8",
  );
  const checked = checkManifestJson(raw);
  expect(checked.ok).toBe(true);
  if (!checked.ok) return;
  const direct = await asViewer(business, id, person, (client) =>
    client.query<{ answer: string }>("select weft.plugin_install($1) as answer", [
      JSON.stringify(checked.manifest),
    ]),
  );
  expect(direct.rows[0]?.answer).toBe("capability_missing");
  expect(await installOfficialPlugin(business, id, person, "com.weft.tax-it")).toEqual({
    answer: "installed",
  });
  const opened = await ensureVendite(business, id, person);
  expect(opened.answer).not.toBe("capability_missing");
});

it("install refuses a tax document the licence gate also refuses", async () => {
  const { id, person } = await companyOf("Bea", "bea@example.test", "Officina");
  const root = await mkdtemp(join(tmpdir(), "weft-tax-bad-"));
  const previous = process.env.WEFT_OFFICIAL_PLUGIN_ROOT;
  try {
    await cp(join(repositoryRoot(), "plugins"), root, { recursive: true });
    const file = join(root, "tax-it", "content", "regime.json");
    const document = JSON.parse(await readFile(file, "utf8")) as { rates: { rate_bps: number }[] };
    const rate = document.rates[0];
    if (rate === undefined) throw new Error("missing rate");
    rate.rate_bps = 10001;
    await writeFile(file, JSON.stringify(document));
    expect(admitContentValue(document, "regime.json")).toBeDefined();
    process.env.WEFT_OFFICIAL_PLUGIN_ROOT = root;
    expect(await installOfficialPlugin(business, id, person, "com.weft.tax-it")).toEqual({
      answer: "content_refused",
    });
    expect(await listPlugins(business, id, person)).toEqual([]);
  } finally {
    if (previous === undefined) delete process.env.WEFT_OFFICIAL_PLUGIN_ROOT;
    else process.env.WEFT_OFFICIAL_PLUGIN_ROOT = previous;
    await rm(root, { recursive: true, force: true });
  }
});

it("catalog creates products, variants and price lists in minor units and refuses one past the cap", async () => {
  const { id, person } = await companyOf("Ada", "ada-catalog@example.test", "Bottega");
  await installOfficialPlugin(business, id, person, "com.weft.tax-it");
  await selectRegime(business, id, person, "it");
  await ensureVendite(business, id, person);
  const product = await createProduct(business, id, person, "Sedia in faggio");
  const variant = await createVariant(business, id, person, product, "Naturale");
  const included = await createPriceList(business, id, person, "Listino ivato", "EUR", true);
  const excluded = await createPriceList(business, id, person, "Listino netto", "EUR", false);
  await setPrice(business, id, person, included, variant, 12_000n);
  await setPrice(business, id, person, excluded, variant, 9_836n);
  const withVat = await readTaxLine(business, id, person, 12_000n, true, "standard");
  const plusVat = await readTaxLine(business, id, person, 9_836n, false, "standard");
  expect(withVat).toEqual({
    code: "ready",
    netMinor: 9_836n,
    vatMinor: 2_164n,
    grossMinor: 12_000n,
  });
  expect(plusVat).toEqual({
    code: "ready",
    netMinor: 9_836n,
    vatMinor: 2_164n,
    grossMinor: 12_000n,
  });
  const before =
    (await listPrices(business, id, person)).find((price) => price.priceListId === included) ??
    null;
  await setPrice(business, id, person, included, variant, MONEY_CAP, before);
  await expect(
    setPrice(business, id, person, included, variant, MONEY_CAP + 1n),
  ).rejects.toBeInstanceOf(CatalogInputError);
  await expect(
    createPriceList(business, id, person, "Dollari", "USD", true),
  ).rejects.toBeInstanceOf(CatalogInputError);
});

it("catalog refuses a new name with an invisible character and keeps a saved one in use", async () => {
  const { id, person } = await companyOf("Ada", "ada-unseen@example.test", "Bottega");
  await installOfficialPlugin(business, id, person, "com.weft.tax-it");
  await selectRegime(business, id, person, "it");
  await ensureVendite(business, id, person);
  const product = await createProduct(business, id, person, "Sedia");
  const variant = await createVariant(business, id, person, product, "Naturale");
  const list = await createPriceList(business, id, person, "Listino", "EUR", true);
  const unseen = "Se\u200bdia\u00a0alta";
  for (const [field, made] of [
    ["product", createProduct(business, id, person, unseen)],
    ["variant", createVariant(business, id, person, product, unseen)],
    ["list", createPriceList(business, id, person, unseen, "EUR", true)],
  ] as const) {
    const error = await made.catch((thrown) => thrown);
    expect(error, field).toBeInstanceOf(UnseenTextError);
    expect(error, field).toMatchObject({ field });
  }
  // Names from before this check: nobody types them again.
  const admin = await db.connect("admin");
  for (const [table, row] of Object.entries({
    products: product,
    product_variants: variant,
    price_lists: list,
  }))
    await admin.query(`update weft.${table} set name = $2 where id = $1`, [row, unseen]);
  expect((await listProducts(business, id, person)).map(({ name }) => name)).toEqual([unseen]);
  expect((await listVariants(business, id, person)).map(({ name }) => name)).toEqual([unseen]);
  expect((await listPriceLists(business, id, person)).map(({ name }) => name)).toEqual([unseen]);
  expect(await setPrice(business, id, person, list, variant, 12_000n)).toBe(true);
  // A space copied from a web page is saved as an ordinary one.
  await createVariant(business, id, person, product, "Noce\u00a0scuro");
  expect((await listVariants(business, id, person)).map(({ name }) => name)).toContain(
    "Noce scuro",
  );
});

it("tax readiness is missing, disabled, unverified and ready", async () => {
  const { id, person } = await companyOf("Ada", "ada-ready@example.test", "Bottega");
  expect(await readTaxReadiness(business, id, person)).toBe("missing");
  await installOfficialPlugin(business, id, person, "com.weft.tax-it");
  await installOfficialPlugin(business, id, person, "com.weft.tax-sm");
  expect(await readTaxReadiness(business, id, person)).toBe("missing");
  expect((await readTaxLine(business, id, person, 12_000n, true, "standard")).code).toBe("missing");
  await selectRegime(business, id, person, "it");
  expect(await readTaxReadiness(business, id, person)).toBe("ready");
  const { changePlugin } = await import("../../src/index.ts");
  expect(await changePlugin(business, id, person, "disable", "com.weft.tax-it")).toEqual({
    answer: "disabled",
  });
  expect(await readTaxReadiness(business, id, person)).toBe("disabled");
  expect(await changePlugin(business, id, person, "enable", "com.weft.tax-it")).toEqual({
    answer: "enabled",
  });
  await selectRegime(business, id, person, "sm");
  expect(await readTaxReadiness(business, id, person)).toBe("unverified");
  await checkRegime(business, id, person, "com.weft.tax-sm");
  expect(await readTaxReadiness(business, id, person)).toBe("ready");
  const ordinary = await readTaxLine(business, id, person, 10_000n, false, "ordinary");
  expect(ordinary).toEqual({
    code: "ready",
    netMinor: 10_000n,
    vatMinor: 1_700n,
    grossMinor: 11_700n,
  });
});

it("the owner selects one regime and a recorded check lifts the unverified mark", async () => {
  const { id, person } = await companyOf("Ada", "ada-check@example.test", "Bottega");
  await installOfficialPlugin(business, id, person, "com.weft.tax-sm");
  const before = await asViewer(business, id, person, (client) =>
    client.query<{ verified: boolean; mark: string }>(
      "select verified, mark from weft.tax_regimes()",
    ),
  );
  expect(before.rows[0]).toEqual({ verified: false, mark: "unverified" });
  await checkRegime(business, id, person, "com.weft.tax-sm");
  const after = await asViewer(business, id, person, (client) =>
    client.query<{ verified: boolean; mark: string }>(
      "select verified, mark from weft.tax_regimes()",
    ),
  );
  expect(after.rows[0]).toEqual({ verified: true, mark: "unverified" });
  await expect(selectRegime(business, id, person, "missing")).rejects.toBeInstanceOf(
    CatalogInputError,
  );
});

it("a third regime pack is admitted with no core change", async () => {
  const { id, person } = await companyOf("Ada", "ada-fy@example.test", "Bottega");
  expect(await installPlugin(business, id, person, FY_CARD)).toEqual({ answer: "installed" });
  const stored = await asViewer(business, id, person, (client) =>
    client.query<{ answer: string }>("select weft.tax_regime_store($1, $2::jsonb) as answer", [
      "com.example.tax-fy",
      JSON.stringify(fyDocument(500, "2011-01-01")),
    ]),
  );
  expect(stored.rows[0]?.answer).toBe("stored");
  const other = JSON.stringify({
    ...JSON.parse(FY_CARD),
    id: "com.example.tax-fy-b",
  });
  expect(await installPlugin(business, id, person, other)).toEqual({ answer: "installed" });
  const conflict = await asViewer(business, id, person, (client) =>
    client.query<{ answer: string }>("select weft.tax_regime_store($1, $2::jsonb) as answer", [
      "com.example.tax-fy-b",
      JSON.stringify(fyDocument(500, "2011-01-01")),
    ]),
  );
  expect(conflict.rows[0]?.answer).toBe("regime_conflict");
  await selectRegime(business, id, person, "fy");
  const line = await readTaxLine(business, id, person, 10_000n, false, "ordinary");
  expect(line).toEqual({ code: "ready", netMinor: 10_000n, vatMinor: 500n, grossMinor: 10_500n });
  await expect(selectRegime(business, id, person, "nope")).rejects.toBeInstanceOf(
    CatalogInputError,
  );
});

it("tax line ignores a caller clock and uses the statement date", async () => {
  const { id, person } = await companyOf("Ada", "ada-clock@example.test", "Bottega");
  expect(await installPlugin(business, id, person, FY_CARD)).toEqual({ answer: "installed" });
  const tomorrow = await asViewer(business, id, person, (client) =>
    client.query<{ day: string }>(
      "select (timezone('Europe/Rome', pg_catalog.statement_timestamp())::date + 1)::text as day",
    ),
  );
  const day = tomorrow.rows[0]?.day;
  if (day === undefined) throw new Error("no statement date");
  await asViewer(business, id, person, (client) =>
    client.query("select weft.tax_regime_store($1, $2::jsonb)", [
      "com.example.tax-fy",
      JSON.stringify(fyDocument(500, day)),
    ]),
  );
  await selectRegime(business, id, person, "fy");
  expect((await readTaxLine(business, id, person, 10_000n, false, "ordinary")).code).toBe(
    "invalid",
  );
  await asViewer(business, id, person, (client) =>
    client.query("select weft.tax_regime_store($1, $2::jsonb)", [
      "com.example.tax-fy",
      JSON.stringify(fyDocument(500, "2000-01-01")),
    ]),
  );
  expect(await readTaxLine(business, id, person, 10_000n, false, "ordinary")).toEqual({
    code: "ready",
    netMinor: 10_000n,
    vatMinor: 500n,
    grossMinor: 10_500n,
  });
});

it("a tax pack that declares an action is refused at install and in the database", async () => {
  const { id, person } = await companyOf("Ada", "ada-code@example.test", "Bottega");
  const withAction = JSON.stringify({
    ...JSON.parse(FY_CARD),
    actions: [{ id: "example.tax.preview", version: 1, risk: "read", effects: [] }],
  });
  expect(await installPlugin(business, id, person, withAction)).toEqual({
    answer: "content_refused",
  });
  const action = {
    id: "example.tax.preview",
    version: 1,
    risk: "read",
    effects: [],
    calls: [],
  };
  const job = { id: "sweep", schedule: "0 0 * * *", timezone: "UTC", misfire: "skip" };
  const refused = [
    ["com.example.tax-act", { actions: [action] }],
    ["com.example.tax-job", { jobs: [job] }],
    ["com.example.tax-con", { connectors: [{ id: "example" }] }],
  ] as const;
  for (const [pluginId, extra] of refused) {
    const stored = await asViewer(business, id, person, (client) =>
      client.query<{ answer: string }>("select weft.plugin_install($1, true) as answer", [
        sqlCard(pluginId, extra),
      ]),
    );
    expect(stored.rows[0]?.answer).toBe("content_refused");
  }
  const notes = await asViewer(business, id, person, (client) =>
    client.query<{ answer: string }>("select weft.plugin_install($1, true) as answer", [
      sqlCard("com.example.notes", { actions: [action] }),
    ]),
  );
  expect(notes.rows[0]?.answer).toBe("installed");
  const plugins = await listPlugins(business, id, person);
  expect(plugins?.map((plugin) => plugin.plugin_id).sort()).toEqual(["com.example.notes"]);
});

it("an official tax pack that ships plugin.mjs is refused", async () => {
  const { id, person } = await companyOf("Bea", "bea-mjs@example.test", "Officina");
  const root = await mkdtemp(join(tmpdir(), "weft-tax-mjs-"));
  const previous = process.env.WEFT_OFFICIAL_PLUGIN_ROOT;
  try {
    await cp(join(repositoryRoot(), "plugins"), root, { recursive: true });
    await writeFile(join(root, "tax-it", "release", "plugin.mjs"), "export {}\n");
    process.env.WEFT_OFFICIAL_PLUGIN_ROOT = root;
    expect(await installOfficialPlugin(business, id, person, "com.weft.tax-it")).toEqual({
      answer: "content_refused",
    });
    expect(await listPlugins(business, id, person)).toEqual([]);
  } finally {
    if (previous === undefined) delete process.env.WEFT_OFFICIAL_PLUGIN_ROOT;
    else process.env.WEFT_OFFICIAL_PLUGIN_ROOT = previous;
    await rm(root, { recursive: true, force: true });
  }
});

it("selecting and checking a regime records the previous value", async () => {
  const { id, person } = await companyOf("Ada", "ada-audit@example.test", "Bottega");
  await installOfficialPlugin(business, id, person, "com.weft.tax-it");
  await installOfficialPlugin(business, id, person, "com.weft.tax-sm");
  await selectRegime(business, id, person, "it");
  await checkRegime(business, id, person, "com.weft.tax-sm");
  const admin = await db.connect("admin");
  const facts = await admin.query<{ action_id: string; body: { previous: string[] } }>(
    `select f.action_id, c.body
       from weft.audit_facts f
       join weft.audit_content c on c.company_id = f.company_id and c.fact_id = f.id
      where f.company_id = $1
        and f.action_id in ('core.catalog.regime_selected', 'core.catalog.regime_checked')`,
    [id],
  );
  await admin.end();
  const selected = facts.rows.find((row) => row.action_id === "core.catalog.regime_selected");
  const checked = facts.rows.find((row) => row.action_id === "core.catalog.regime_checked");
  expect(selected?.body).toEqual({ previous: ["", "it"] });
  expect(checked?.body).toEqual({ previous: ["com.weft.tax-sm", "checked"] });
});

it("a person without a catalog grant cannot read or select a regime", async () => {
  const { id, person } = await companyOf("Ada", "ada-deny@example.test", "Bottega");
  const other = await actor(
    await createPerson(business, id, person, { name: "Bea", email: "bea-deny@example.test" }, hash),
  );
  await expect(readTaxReadiness(business, id, other)).rejects.toMatchObject({ code: "42501" });
  await expect(readTaxLine(business, id, other, 1n, false, "ordinary")).rejects.toMatchObject({
    code: "42501",
  });
  await expect(selectRegime(business, id, other, "it")).rejects.toBeInstanceOf(CatalogDeniedError);
});

it("tax provider presence requires a company and an open session", async () => {
  const { id } = await companyOf("Ada", "ada-present@example.test", "Bottega");
  await expect(business.query("select weft.tax_provider_present()")).rejects.toMatchObject({
    code: "42501",
  });
  await expect(
    withCompany(business, id, (client) => client.query("select weft.tax_provider_present()")),
  ).rejects.toMatchObject({ code: "42501" });
  const volatility = await business.query<{ provolatile: string }>(
    `select p.provolatile
       from pg_catalog.pg_proc p
       join pg_catalog.pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'weft' and p.proname = 'tax_capability_refusal'`,
  );
  expect(volatility.rows.map((row) => row.provolatile)).toEqual(["v"]);
});

it("one company cannot read another company's catalog rows", async () => {
  const first = await companyOf("Ada", "ada-iso@example.test", "Bottega");
  const second = await companyOf("Bea", "bea-iso@example.test", "Officina");
  await installOfficialPlugin(business, first.id, first.person, "com.weft.tax-it");
  await ensureVendite(business, first.id, first.person);
  const product = await createProduct(business, first.id, first.person, "Sedia");
  const variant = await createVariant(business, first.id, first.person, product, "Naturale");
  const list = await createPriceList(business, first.id, first.person, "Lista", "EUR", true);
  await setPrice(business, first.id, first.person, list, variant, 12_000n);
  await installOfficialPlugin(business, first.id, first.person, "com.weft.tax-it");
  await installOfficialPlugin(business, first.id, first.person, "com.weft.tax-sm");
  await selectRegime(business, first.id, first.person, "it");
  await checkRegime(business, first.id, first.person, "com.weft.tax-sm");
  expect(await listProducts(business, second.id, second.person)).toEqual([]);
  expect(await listVariants(business, second.id, second.person)).toEqual([]);
  expect(await listPriceLists(business, second.id, second.person)).toEqual([]);
  expect(await listPrices(business, second.id, second.person)).toEqual([]);
  expect(await listTaxRegimes(business, second.id, second.person)).toEqual([]);
  expect(await readTaxReadiness(business, second.id, second.person)).toBe("missing");
  expect(
    (await readTaxLine(business, second.id, second.person, 12_000n, true, "standard")).code,
  ).toBe("missing");
  const migrator = await db.connect(MIGRATOR_ROLE);
  const countOf = async (companyId: string) => {
    await migrator.query("select set_config('weft.company_id', $1, false)", [companyId]);
    const rows = await migrator.query<{ n: number }>(
      `select (
         (select count(*) from weft.products) +
         (select count(*) from weft.product_variants) +
         (select count(*) from weft.price_lists) +
         (select count(*) from weft.prices) +
         (select count(*) from weft.tax_regime_documents) +
         (select count(*) from weft.tax_regime_selection) +
         (select count(*) from weft.tax_regime_checks)
       )::int as n`,
    );
    return rows.rows[0]?.n ?? 0;
  };
  expect(await countOf(second.id)).toBe(0);
  expect(await countOf(first.id)).toBeGreaterThan(0);
  await migrator.end();
});

it("an uninstalled or purged pack is missing and leaves no regime conflict", async () => {
  const { id, person } = await companyOf("Ada", "ada-purge@example.test", "Bottega");
  await installOfficialPlugin(business, id, person, "com.weft.tax-it");
  await selectRegime(business, id, person, "it");
  expect(await changePlugin(business, id, person, "uninstall", "com.weft.tax-it")).toEqual({
    answer: "uninstalled",
  });
  expect(await readTaxReadiness(business, id, person)).toBe("missing");
  expect(await installPlugin(business, id, person, FY_CARD)).toEqual({ answer: "installed" });
  const taken = { ...fyDocument(2200, "2011-01-01"), regime_id: "it" };
  const conflict = await asViewer(business, id, person, (client) =>
    client.query<{ answer: string }>("select weft.tax_regime_store($1, $2::jsonb) as answer", [
      "com.example.tax-fy",
      JSON.stringify(taken),
    ]),
  );
  expect(conflict.rows[0]?.answer).toBe("regime_conflict");
  const admin = await db.connect("admin");
  await admin.query("select set_config('weft.company_id', $1, false)", [id]);
  await admin.query(
    `update weft.plugins
        set retain_until = pg_catalog.statement_timestamp() - interval '1 second'
      where company_id = $1 and plugin_id = 'com.weft.tax-it'`,
    [id],
  );
  await admin.query(
    `select weft.plugin_purge(p, null::uuid)
       from weft.plugins p
      where p.company_id = $1 and p.plugin_id = 'com.weft.tax-it'`,
    [id],
  );
  const gone = await admin.query<{ n: number }>(
    `select count(*)::int as n from weft.tax_regime_documents
      where company_id = $1 and plugin_id = 'com.weft.tax-it'`,
    [id],
  );
  expect(gone.rows[0]?.n).toBe(0);
  await admin.end();
  const stored = await asViewer(business, id, person, (client) =>
    client.query<{ answer: string }>("select weft.tax_regime_store($1, $2::jsonb) as answer", [
      "com.example.tax-fy",
      JSON.stringify(taken),
    ]),
  );
  expect(stored.rows[0]?.answer).toBe("stored");
  expect(await readTaxReadiness(business, id, person)).toBe("missing");
  await installOfficialPlugin(business, id, person, "com.weft.tax-sm");
  await checkRegime(business, id, person, "com.weft.tax-sm");
  expect(
    (await listTaxRegimes(business, id, person)).find((row) => row.regimeId === "sm")?.verified,
  ).toBe(true);
  expect(await changePlugin(business, id, person, "uninstall", "com.weft.tax-sm")).toEqual({
    answer: "uninstalled",
  });
  const purger = await db.connect("admin");
  await purger.query("select set_config('weft.company_id', $1, false)", [id]);
  await purger.query(
    `update weft.plugins
        set retain_until = pg_catalog.statement_timestamp() - interval '1 second'
      where company_id = $1 and plugin_id = 'com.weft.tax-sm'`,
    [id],
  );
  await purger.query(
    `select weft.plugin_purge(p, null::uuid)
       from weft.plugins p
      where p.company_id = $1 and p.plugin_id = 'com.weft.tax-sm'`,
    [id],
  );
  const checks = await purger.query<{ n: number }>(
    `select count(*)::int as n from weft.tax_regime_checks
      where company_id = $1 and plugin_id = 'com.weft.tax-sm'`,
    [id],
  );
  expect(checks.rows[0]?.n).toBe(0);
  await purger.end();
  await installOfficialPlugin(business, id, person, "com.weft.tax-sm");
  expect(
    (await listTaxRegimes(business, id, person)).find((row) => row.regimeId === "sm")?.verified,
  ).toBe(false);
});

it("negative money and a non-numeric rate are invalid", async () => {
  const { id, person } = await companyOf("Ada", "ada-neg@example.test", "Bottega");
  expect(await installPlugin(business, id, person, FY_CARD)).toEqual({ answer: "installed" });
  await asViewer(business, id, person, (client) =>
    client.query("select weft.tax_regime_store($1, $2::jsonb)", [
      "com.example.tax-fy",
      JSON.stringify(fyDocument(500, "2000-01-01")),
    ]),
  );
  await selectRegime(business, id, person, "fy");
  expect((await readTaxLine(business, id, person, -1n, false, "ordinary")).code).toBe("invalid");
  await ensureVendite(business, id, person);
  const product = await createProduct(business, id, person, "Sedia");
  const variant = await createVariant(business, id, person, product, "Naturale");
  const list = await createPriceList(business, id, person, "Lista", "EUR", true);
  await expect(setPrice(business, id, person, list, variant, -1n)).rejects.toBeInstanceOf(
    CatalogInputError,
  );
  for (const rate of [-1, "2200"]) {
    const document = fyDocument(500, "2000-01-01");
    const rateRow = document.rates[0];
    if (rateRow === undefined) throw new Error("missing rate");
    const broken = { ...document, rates: [{ ...rateRow, rate_bps: rate }] };
    const stored = await asViewer(business, id, person, (client) =>
      client.query<{ answer: string }>("select weft.tax_regime_store($1, $2::jsonb) as answer", [
        "com.example.tax-fy",
        JSON.stringify(broken),
      ]),
    );
    expect(stored.rows[0]?.answer).toBe("invalid");
  }
});

it("a document the licence gate admitted still stores after jsonb text expansion", async () => {
  const { id, person } = await companyOf("Ada", "ada-size@example.test", "Bottega");
  expect(await installPlugin(business, id, person, FY_CARD)).toEqual({ answer: "installed" });
  const categories = Array.from({ length: 32 }, (_, index) => ({
    id: `c${index}`,
    label: { en: "A".repeat(80), it: "A".repeat(80) },
  }));
  const rates = categories.flatMap((category) => [
    {
      category: category.id,
      rate_bps: 1000,
      valid_from: "2011-01-01",
      valid_to: "2011-06-30",
    },
    { category: category.id, rate_bps: 500, valid_from: "2011-07-01", valid_to: null },
  ]);
  let pad = 400;
  let source = "";
  let document: unknown;
  while (pad >= 1) {
    document = {
      ...fyDocument(500, "2000-01-01"),
      categories,
      rates,
      legal_notes: Array.from({ length: 8 }, () => ({ en: "A".repeat(pad), it: "A".repeat(pad) })),
    };
    source = JSON.stringify(document);
    if (Buffer.byteLength(source) <= 16384) break;
    pad -= 1;
  }
  if (document === undefined || Buffer.byteLength(source) > 16384) {
    throw new Error("could not fit a document the licence gate admits");
  }
  const root = await mkdtemp(join(tmpdir(), "weft-tax-size-"));
  const file = join(root, "regime.json");
  await writeFile(file, source);
  expect(contentProblem(file, 0o100644, "regime.json")).toBeUndefined();
  expect(admitContentValue(document, "regime.json")).toBeUndefined();
  const expanded = await asViewer(business, id, person, (client) =>
    client.query<{ n: number }>("select pg_catalog.octet_length($1::jsonb::text)::int as n", [
      source,
    ]),
  );
  const bytes = expanded.rows[0]?.n ?? 0;
  expect(bytes).toBeGreaterThan(16384);
  expect(bytes).toBeLessThanOrEqual(32768);
  const stored = await asViewer(business, id, person, (client) =>
    client.query<{ answer: string }>("select weft.tax_regime_store($1, $2::jsonb) as answer", [
      "com.example.tax-fy",
      source,
    ]),
  );
  expect(stored.rows[0]?.answer).toBe("stored");
  await rm(root, { recursive: true, force: true });
});

it("keeps the catalog readable and blocks every change without a products provider or ready barrier", async () => {
  const { id, person } = await companyOf("Shop", "shop@example.test", "Workshop");
  await installOfficialPlugin(business, id, person, "com.weft.tax-it");
  await ensureVendite(business, id, person);
  const product = await createProduct(business, id, person, "Chair");
  const variant = await createVariant(business, id, person, product, "Natural");
  const list = await createPriceList(business, id, person, "Retail", "EUR", true);
  await setPrice(business, id, person, list, variant, 100n);
  const [before] = await listPrices(business, id, person);
  const check = async () => {
    expect(await catalogWritesOpen(business, id, person)).toBe(false);
    await expect(createProduct(business, id, person, "Desk")).rejects.toBeInstanceOf(
      QuoteSalesOffError,
    );
    await expect(createVariant(business, id, person, product, "Red")).rejects.toBeInstanceOf(
      QuoteSalesOffError,
    );
    await expect(
      createPriceList(business, id, person, "Other", "EUR", true),
    ).rejects.toBeInstanceOf(QuoteSalesOffError);
    await expect(
      setPrice(business, id, person, list, variant, 200n, before),
    ).rejects.toBeInstanceOf(QuoteSalesOffError);
    expect((await listPrices(business, id, person))[0]?.amountMinor).toBe(100n);
  };
  vi.mocked(gate.targetBarrierStatus).mockResolvedValue("barrier_report_stale");
  try {
    await check();
  } finally {
    vi.mocked(gate.targetBarrierStatus).mockResolvedValue("barrier_ready");
  }
  await changePlugin(business, id, person, "disable", VENDITE_ID);
  await check();
  const plugin = "com.example.catalog";
  const manifest = JSON.stringify({
    format: 2,
    id: plugin,
    version: "1.0.0",
    publisher: "example",
    engines: { weft: ">=0.1.0 <1.0.0" },
    providesCapabilities: { "sales.products": "1" },
    requiresCapabilities: {},
    events: { emits: [], subscribes: [] },
    data: {
      grants: [{ resource: "sales.product", op: "read", fields: ["name"] }],
      export: false,
      search: [],
      adds: { recordTypes: ["sales.product"], lineKinds: [] },
    },
    actions: [],
  });
  expect(await installPlugin(business, id, person, manifest)).toEqual({ answer: "installed" });
  expect(await catalogWritesOpen(business, id, person)).toBe(false);
  expect(await bindSalesProvider(business, id, person, plugin, "sales.products")).toBe("bound");
  await setPrice(business, id, person, list, variant, 200n, before);
  expect((await listPrices(business, id, person))[0]?.amountMinor).toBe(200n);
});
