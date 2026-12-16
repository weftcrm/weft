// SPDX-License-Identifier: AGPL-3.0-only
// An S34 server already runs Sales 0.1.0, enabled, with its settings. The
// upgrade applies 0043 over schema 0042. The stored card stays 0.1.0 and
// registers no line kind, so the settings page asks for the restore. The
// documented restore keeps the settings and registers both quote line kinds.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { checkManifestJson } from "@weft/plugin-manifest";
import type pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { loadShippedMigrations, migrate } from "../../src/admin.ts";
import { asViewer } from "../../src/contacts.ts";
import {
  addQuoteLine,
  BUSINESS_ROLE,
  changePlugin,
  createContact,
  createOwner,
  createPriceList,
  createProduct,
  createQuote,
  createSite,
  createVariant,
  installOfficialPlugin,
  issueInstallCode,
  listPlugins,
  listPrices,
  listQuoteLineKinds,
  listQuoteLines,
  listQuotes,
  MIGRATOR_ROLE,
  type PersonActor,
  pluginNeedsReleaseRestore,
  RUNTIME_ROLE,
  readQuoteDocument,
  salesOptions,
  selectRegime,
  setPrice,
  VENDITE_ID,
  withCompany,
} from "../../src/index.ts";
import * as gate from "../../src/plugin-runner/gate.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";

const company = randomUUID();
const hash = async () => "hash-of-the-fixture-password";

let db: TestDatabase;
let runtime: pg.Pool;
let business: pg.Pool;
let owner: PersonActor;

async function actor(personId: string): Promise<PersonActor> {
  return {
    kind: "user",
    id: personId,
    credential: { kind: "web" as const, session: await openFullSession(db, personId) },
  };
}

async function setting(key: string): Promise<unknown> {
  return asViewer(business, company, owner, async (client) => {
    const result = await client.query<{ value: unknown }>(
      "select weft.plugin_data_get($1, 'vendite.settings', $2) as value",
      [VENDITE_ID, key],
    );
    return result.rows[0]?.value;
  });
}

async function vendite() {
  const plugins = await listPlugins(business, company, owner);
  const found = plugins?.find((plugin) => plugin.plugin_id === VENDITE_ID);
  if (found === undefined) throw new Error("Sales is not installed");
  return found;
}

beforeAll(async () => {
  vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  db = await createTestDatabase({ migrate: false });
  const migrator = await db.connect(MIGRATOR_ROLE);
  const migrations = await loadShippedMigrations();
  const s34 = migrations.findIndex((migration) => migration.name === "0042_deals") + 1;
  expect(s34).toBe(42);
  await migrate(migrator, migrations, s34);
  runtime = db.pool(RUNTIME_ROLE);
  business = db.pool(BUSINESS_ROLE);
  await withCompany(runtime, company, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, $2)", [
      company,
      "Bottega Esempio",
    ]),
  );
  const code = await issueInstallCode(runtime, company);
  owner = await actor(
    await createOwner(runtime, company, { code, name: "Marco", email: "marco@example.test" }, hash),
  );
  expect(await installOfficialPlugin(business, company, owner, "com.weft.tax-it")).toEqual({
    answer: "installed",
  });
  // The card S34 shipped, installed and enabled as S34 installed it.
  const checked = checkManifestJson(
    await readFile(new URL("../fixtures/vendite-0.1.0.manifest.json", import.meta.url), "utf8"),
  );
  if (!checked.ok) throw new Error("the S34 card is not valid");
  const installed = await asViewer(business, company, owner, async (client) => {
    const result = await client.query<{ answer: string }>(
      "select weft.plugin_install($1, true) as answer",
      [JSON.stringify(checked.manifest)],
    );
    for (const [key, value] of [
      ["gate", "ready"],
      ["note", "kept"],
    ]) {
      await client.query("select weft.plugin_data_put($1, 'vendite.settings', $2, $3, $4::jsonb)", [
        VENDITE_ID,
        key,
        key,
        JSON.stringify(value),
      ]);
    }
    return result.rows[0]?.answer;
  });
  expect(installed).toBe("installed");
  await migrate(migrator, migrations, 43);
  const oldSite = await createSite(business, company, owner, "Firenze");
  const oldContact = await createContact(business, company, owner, {
    kind: "person",
    name: "Ada",
    siteId: oldSite,
  });
  const oldQuote = randomUUID();
  await withCompany(db.pool(MIGRATOR_ROLE), company, async (client) => {
    await client.query(
      "insert into weft.quotes(company_id,id,contact_id,title) values ($1,$2,$3,'Bozza')",
      [company, oldQuote, oldContact],
    );
    await client.query(
      "insert into weft.quote_lines(company_id,id,quote_id,position,kind,body,quantity) values ($1,$2,$3,1,'vendite.note','Nota',1)",
      [company, randomUUID(), oldQuote],
    );
  });
  await migrate(migrator, migrations);
  expect(
    (await salesOptions(business, company, owner)).find((row) => row.plugin === VENDITE_ID)?.bound,
  ).toEqual(["sales.products", "sales.deals", "sales.quotes", "sales.orders"]);
  expect(await readQuoteDocument(business, company, owner, oldQuote)).toMatchObject({
    tax: null,
    totals: null,
    lines: [{ text: "Nota", money: null }],
  });
  // 0045 numbers an existing draft in the default quote series.
  const numbered = (await listQuotes(business, company, owner, null)).find(
    (quote) => quote.id === oldQuote,
  );
  expect(numbered).toMatchObject({ revision: 1, revisionOf: null, status: "draft" });
  expect(numbered?.number).toMatch(/^PRV-\d{4}\/0001$/);
});

afterAll(async () => {
  vi.restoreAllMocks();
  await db?.drop();
});

it("upgrades an enabled S34 Sales and restores it with its settings and both quote line kinds", async () => {
  const before = await vendite();
  expect(before).toMatchObject({ version: "0.1.0", state: "enabled" });
  expect(pluginNeedsReleaseRestore(before)).toBe(true);
  expect(await listQuoteLineKinds(business, company, owner)).toEqual([]);
  // The stored card is not this release's: it is not enabled or replaced in place.
  expect(await installOfficialPlugin(business, company, owner, VENDITE_ID)).toEqual({
    answer: "release_mismatch",
  });

  // The documented restore: remove Sales, then restore it from this release.
  expect(await changePlugin(business, company, owner, "uninstall", VENDITE_ID)).toEqual({
    answer: "uninstalled",
  });
  expect(await installOfficialPlugin(business, company, owner, VENDITE_ID)).toEqual({
    answer: "restored",
  });
  const after = await vendite();
  expect(after).toMatchObject({ version: "0.2.0", state: "enabled" });
  expect(pluginNeedsReleaseRestore(after)).toBe(false);
  expect(await setting("gate")).toBe("ready");
  expect(await setting("note")).toBe("kept");
  const kinds = await listQuoteLineKinds(business, company, owner);
  expect(
    kinds?.map(({ key, provider, capability, capabilityVersion, itemRef }) => ({
      key,
      provider,
      capability,
      capabilityVersion,
      itemRef,
    })),
  ).toEqual([
    {
      key: "vendite.note",
      provider: VENDITE_ID,
      capability: "sales.quotes",
      capabilityVersion: "1",
      itemRef: "text",
    },
    {
      key: "vendite.product",
      provider: VENDITE_ID,
      capability: "sales.quotes",
      capabilityVersion: "1",
      itemRef: "price",
    },
  ]);

  // The price-backed line works on the upgraded server.
  const milano = await createSite(business, company, owner, "Milano");
  const anna = await createContact(business, company, owner, {
    kind: "person",
    name: "Anna Bianchi",
    siteId: milano,
  });
  await selectRegime(business, company, owner, "it");
  const product = await createProduct(business, company, owner, "Sedia in faggio");
  const variant = await createVariant(business, company, owner, product, "Naturale");
  const list = await createPriceList(business, company, owner, "Listino", "EUR", true);
  await setPrice(business, company, owner, list, variant, 12_000n);
  const price = (await listPrices(business, company, owner)).find(
    (row) => row.variantId === variant,
  );
  if (price === undefined) throw new Error("the chair has no price");
  const quote = await createQuote(business, company, owner, anna, "Due sedie");
  await addQuoteLine(business, company, owner, quote, {
    kind: "vendite.product",
    priceId: price.id,
    category: "standard",
    body: "Sedia in faggio",
    quantity: 2,
  });
  const lines = await listQuoteLines(business, company, owner, quote);
  expect(lines).toEqual([
    expect.objectContaining({ kind: "vendite.product", priceId: price.id, known: true }),
  ]);
});
