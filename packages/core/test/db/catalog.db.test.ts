// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { admitContentValue } from "@weft/license-check";
import { checkManifestJson } from "@weft/plugin-manifest";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { asViewer } from "../../src/contacts.ts";
import {
  BUSINESS_ROLE,
  CatalogInputError,
  checkRegime,
  createOwner,
  createPriceList,
  createProduct,
  createVariant,
  ensureVendite,
  installOfficialPlugin,
  installPlugin,
  issueInstallCode,
  listPlugins,
  MONEY_CAP,
  type PersonActor,
  RUNTIME_ROLE,
  readTaxLine,
  readTaxReadiness,
  selectRegime,
  setPrice,
  withCompany,
} from "../../src/index.ts";
import { repositoryRoot } from "../../src/repository-root.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";

const hash = async () => "hash-of-the-fixture-password";

let db: TestDatabase;
let runtime: pg.Pool;
let business: pg.Pool;

async function actor(personId: string): Promise<PersonActor> {
  return { kind: "user", id: personId, session: await openFullSession(db, personId) };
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

beforeAll(async () => {
  db = await createTestDatabase();
  runtime = db.pool(RUNTIME_ROLE);
  business = db.pool(BUSINESS_ROLE);
  const admin = await db.connect("admin");
  await admin.query("drop index weft.companies_one_company");
  await admin.end();
});

afterAll(async () => {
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
  await setPrice(business, id, person, included, variant, MONEY_CAP);
  await expect(
    setPrice(business, id, person, included, variant, MONEY_CAP + 1n),
  ).rejects.toBeInstanceOf(CatalogInputError);
  await expect(
    createPriceList(business, id, person, "Dollari", "USD", true),
  ).rejects.toBeInstanceOf(CatalogInputError);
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
      "select (timezone('UTC', pg_catalog.statement_timestamp())::date + 1)::text as day",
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
