// SPDX-License-Identifier: AGPL-3.0-only
// The page of the price lists and the action behind it, with a real signed card, rights and prices.
import { createHmac, generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUSINESS_ROLE,
  type CatalogPrice,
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
  type LineItem,
  linkPrice,
  listPrices,
  listProducts,
  type PersonActor,
  parsePrivateTrustConfig,
  previewCheckedQuoteLine,
  RUNTIME_ROLE,
  readRoles,
  selectRegime,
  setPersonRoles,
  setPersonSites,
  setPrice,
  VENDITE_ID,
  withCompany,
} from "@weft/core";
import { createTestDatabase, openFullSession, type TestDatabase } from "@weft/core/testing";
import type pg from "pg";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { workshopFiles } from "../../../../examples/workshop/package";
import * as gate from "../../../../packages/core/src/plugin-runner/gate";
import {
  changePriceAction,
  type PriceChange,
  setPriceAction,
} from "../../app/vendite/price-lists/actions";
import PriceListsPage from "../../app/vendite/price-lists/page";
import { closeBusinessPool, closePluginHostPool, closeRuntimePool } from "../../lib/database";
import { fakeRequest, resetFakeRequest } from "../fake-request";
import { withShelfLines } from "../shelf-lines";

vi.mock("next/headers", () => import("../fake-request"));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const BASE = "http://127.0.0.1:3100";
const SECRET = randomUUID() + randomUUID();
const WORKSHOP = join(import.meta.dirname, "../../../../examples/workshop");
const KIND = "workshop.shelf";
const company = randomUUID();
const publisher = generateKeyPairSync("ed25519");
const reviewer = generateKeyPairSync("ed25519");
const trustText = encodePrivateTrustConfig({
  reviewerActive: reviewer.publicKey,
  publishers: { bottega: [publisher.publicKey] },
});
let db: TestDatabase;
let business: pg.Pool;
let folder: string;
let owner: PersonActor;
let seller: PersonActor;
/** Reads prices, and changes none. */
let reader: PersonActor;
let contact: string;
let list: string;
let oak: string;

const cookieOf = (person: PersonActor) => {
  const token = (person.credential as { session: string }).session;
  const signed = createHmac("sha256", SECRET).update(token).digest("base64");
  return `weft.session_token=${encodeURIComponent(`${token}.${signed}`)}`;
};
const as = (person: PersonActor) => {
  resetFakeRequest({ cookie: "en" });
  fakeRequest.headers.set("cookie", `${cookieOf(person)}; weft_locale=en`);
};
beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "weft-prices-"));
  await writeFile(join(folder, "trust.json"), trustText);
  db = await createTestDatabase();
  business = db.pool(BUSINESS_ROLE);
  const runtime = db.pool(RUNTIME_ROLE);
  await Promise.all([closeRuntimePool(), closeBusinessPool(), closePluginHostPool()]);
  for (const [name, value] of Object.entries({
    WEFT_DATABASE_URL: db.urlFor(RUNTIME_ROLE),
    WEFT_BUSINESS_DATABASE_URL: db.urlFor(BUSINESS_ROLE),
    WEFT_JOBS_DATABASE_URL: db.urlFor(JOBS_ROLE),
    WEFT_COMPANY_ID: company,
    WEFT_AUTH_SECRET: SECRET,
    WEFT_BASE_URL: BASE,
    WEFT_PRIVATE_PLUGIN_KEYS: join(folder, "trust.json"),
    WEFT_PLUGIN_ARTEFACT_STORE: folder,
  }))
    vi.stubEnv(name, value);
  vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  const hash = async () => "hash-of-the-fixture-password";
  const actor = async (id: string): Promise<PersonActor> => ({
    kind: "user",
    id,
    credential: { kind: "web", session: await openFullSession(db, id) },
  });
  await withCompany(runtime, company, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega')", [company]),
  );
  const code = await issueInstallCode(runtime, company);
  owner = await actor(
    await createOwner(runtime, company, { code, name: "Marco", email: "marco@example.test" }, hash),
  );
  const site = await createSite(business, company, owner, "Bottega");
  await setPersonSites(business, company, owner, owner.id, [site]);
  for (const id of ["com.weft.tax-it", VENDITE_ID])
    await installOfficialPlugin(business, company, owner, id);
  await selectRegime(business, company, owner, "it");
  const person = async (name: string, role: string) => {
    const email = `${name.toLowerCase()}@example.test`;
    const id = await createPerson(business, company, owner, { name, email }, hash);
    await setPersonRoles(business, company, owner, id, [role]);
    await setPersonSites(business, company, owner, id, [site]);
    return actor(id);
  };
  const sales = (await readRoles(business, company, owner)).find((r) => r.readyKey === "sales");
  seller = await person("Giulia", sales?.id as string);
  const reads = await createCustomRole(business, company, owner, {
    name: "Showroom",
    required: false,
    bundles: [
      { resource: "contact", operation: "read", fields: ["name"], scope: "site" },
      { resource: "quote", operation: "read", fields: ["title"], scope: "site" },
      {
        resource: "catalog",
        operation: "read",
        fields: ["name", "amount", "currency", "vat_included", "regime"],
        scope: "all",
      },
    ],
  } as never);
  reader = await person("Luca", reads);
  contact = await createContact(business, company, seller, {
    kind: "person",
    name: "Anna Bianchi",
    siteId: site,
    source: "walk_in",
  });

  const raw = JSON.stringify(
    createPrivatePluginPackage({
      companyId: company,
      files: withShelfLines(workshopFiles(WORKSHOP)),
      publisherPrivateKey: publisher.privateKey,
      reviewerPrivateKey: reviewer.privateKey,
    }),
  );
  const trust = parsePrivateTrustConfig(trustText);
  const preview = inspectPrivatePluginPackage(raw, company, trust, "en");
  if (!preview.ok) throw new Error(preview.answer);
  expect(
    await installPrivatePlugin(business, company, owner, raw, preview.preview.consentDigest, {
      store: folder,
      trust,
    }),
  ).toEqual({ answer: "installed" });

  const product = await createProduct(business, company, owner, "Shelf");
  list = await createPriceList(business, company, owner, "Showroom prices", "EUR", true);
  oak = await createVariant(business, company, owner, product, "Oak 80");
  await setPrice(business, company, owner, list, oak, 12_200n);
  const [price] = await listPrices(business, company, owner);
  await linkPrice(
    business,
    company,
    owner,
    (price as CatalogPrice).id,
    KIND,
    { model: "oak", width: 80 },
    price as CatalogPrice,
  );
}, 120_000);

afterAll(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all([closeRuntimePool(), closeBusinessPool(), closePluginHostPool()]);
  await db?.drop();
  if (folder) await rm(folder, { recursive: true, force: true });
});

/** A new price of the list, and what the page of the price lists knows about it. */
async function newPrice(name: string, amount: bigint) {
  const [product] = await listProducts(business, company, owner);
  const variant = await createVariant(business, company, owner, product?.id, name);
  await setPrice(business, company, owner, list, variant, amount);
  const now = async () =>
    (await listPrices(business, company, owner)).find(({ variantId }) => variantId === variant);
  const { id = "" } = (await now()) ?? {};
  /** What the page sends with a change of this price. */
  const at = async () => ({ id, list, variant, seen: (await now()) as CatalogPrice });
  return { id, now, at };
}
async function change(asked: PriceChange, person = owner) {
  as(person);
  return changePriceAction(asked);
}
async function priceLists(person: PersonActor, query: Record<string, string> = {}) {
  as(person);
  return renderToStaticMarkup(await PriceListsPage({ searchParams: Promise.resolve(query) }));
}

it("shows each price with its article, and the controls only to a person who may use them", async () => {
  await newPrice("Fitting", 9_000n);
  const page = await priceLists(owner, { category: "standard" });
  for (const text of [
    "Showroom prices",
    "EUR · VAT included",
    "Oak 80",
    "Model Oak · Width (cm) 80",
    "Net 100.00 · VAT 22.00",
    ">Quotes<",
    "Change: Shelf, Oak 80",
    "Withdraw: Shelf, Oak 80",
    "Link: Shelf, Fitting",
  ])
    expect(page, text).toContain(text);
  expect(page).not.toContain("Link: Shelf, Oak 80");
  // The ready role of Giulia sets prices and does not withdraw or link them. Luca reads.
  const sets = await priceLists(seller);
  expect(sets).toContain("Change: Shelf, Oak 80");
  for (const text of ["Withdraw:", "Link:"]) expect(sets, text).not.toContain(text);
  const read = await priceLists(reader);
  expect(read).toContain("Model Oak · Width (cm) 80");
  for (const text of ["Change:", "Withdraw:", "Link:", "<details open"])
    expect(read, text).not.toContain(text);
});

it("changes a price from the amount on the page, withdraws it and puts it back", async () => {
  const { now, at } = await newPrice("Oak 100", 10_000n);
  const first = await at();
  const amount = async (value: string, page = first): Promise<PriceChange> => ({
    do: "amount",
    ...page,
    amount: value,
  });
  expect(await change(await amount("120,50"))).toEqual({ code: "price_set", done: true });
  // A second page still shows the first amount.
  const changed = { code: "price_changed", done: false };
  expect(await change(await amount("99"))).toEqual(changed);
  expect(await change({ do: "withdraw", ...first })).toEqual(changed);
  const second = await at();
  for (const value of ["", "-1", "1.234", "twelve"])
    expect(await change(await amount(value, second)), value).toEqual({
      code: "invalid",
      done: false,
    });
  expect(await change({ do: "withdraw", ...first, seen: { amountMinor: "x" } } as never)).toEqual({
    code: "invalid",
    done: false,
  });
  expect(await now()).toMatchObject({ amountMinor: 12_050n, withdrawn: false });

  const denied = { code: "denied", done: false };
  const link = { kind: KIND, item: { model: "oak", width: 100 } } as const;
  expect(await change(await amount("1", second), reader)).toEqual(denied);
  expect(await change({ do: "withdraw", ...second }, reader)).toEqual(denied);
  expect(await change({ do: "link", ...second, ...link }, reader)).toEqual(denied);
  expect(await change({ do: "delete", ...second } as never)).toEqual({
    code: "invalid",
    done: false,
  });
  expect(await change({ do: "withdraw", ...second, id: randomUUID() })).toEqual(changed);

  expect(await change({ do: "withdraw", ...second }, seller)).toEqual(denied);
  expect(await change({ do: "withdraw", ...second })).toEqual({
    code: "price_withdrawn",
    done: true,
  });
  // An amount never puts the price back on sale: not from an old page, nor from the present one.
  const third = await at();
  for (const page of [second, third])
    expect(await change(await amount("1", page))).toEqual(changed);
  expect(await change({ do: "link", ...second, ...link })).toEqual(changed);
  expect(await now()).toMatchObject({ amountMinor: 12_050n, withdrawn: true, line: null });
  const page = await priceLists(owner);
  expect(page).toContain("Put back on sale: Shelf, Oak 100");
  expect(page).not.toContain("Change: Shelf, Oak 100");
  expect(await change({ do: "restore", ...third }, seller)).toEqual(denied);
  expect(await change({ do: "restore", ...third })).toEqual({ code: "price_restored", done: true });
  // A second press finds the price as it asks, and saves nothing.
  const same = { code: "price_same", done: true };
  const fourth = await at();
  expect(await change({ do: "restore", ...third })).toEqual(same);
  expect(await change(await amount("120,50", fourth))).toEqual(same);
  expect(await now()).toMatchObject({ amountMinor: 12_050n, withdrawn: false });
});

it("adds only the first price of a variant in a list with the form", async () => {
  const { now, at } = await newPrice("Oak 110", 10_000n);
  const form = async (amount: string, code = "price_exists") => {
    as(owner);
    const data = new FormData();
    const { variant } = await at();
    for (const [name, value] of Object.entries({ list, variant, amount })) data.set(name, value);
    await expect(setPriceAction(data)).rejects.toMatchObject({
      digest: expect.stringContaining(`/vendite/price-lists?code=${code}`),
    });
  };
  await form("50");
  await form("100", "price_same");
  expect(await change({ do: "withdraw", ...(await at()) })).toMatchObject({ done: true });
  expect(await change({ do: "withdraw", ...(await at()) })).toEqual({
    code: "price_same",
    done: true,
  });
  await form("50");
  expect(await now()).toMatchObject({ amountMinor: 10_000n, withdrawn: true });
  expect(await priceLists(owner, { code: "price_exists" })).toContain("already has a price");
});

it("links a price to an article once, and the article can be sold from then on", async () => {
  const quote = await createQuote(business, company, seller, contact, "Hall");
  const sold = () =>
    previewCheckedQuoteLine(business, company, seller, quote, {
      kind: KIND,
      data: { model: "pine", width: 70 },
      quantity: 1,
      category: "standard",
      language: "en",
    });
  await expect(sold()).rejects.toMatchObject({ problem: "price_missing" });
  const { now, at } = await newPrice("Pine 70", 8_000n);
  const page = await at();
  const link = (item: LineItem): PriceChange => ({ do: "link", ...page, kind: KIND, item });
  for (const item of [
    {},
    { model: "pine" },
    { model: "pine", width: 59 },
    { model: "x", width: 70 },
  ])
    expect(await change(link(item as LineItem)), JSON.stringify(item)).toEqual({
      code: "invalid",
      done: false,
    });
  expect(await change(link({ model: "oak", width: 80 }))).toEqual({
    code: "price_taken",
    done: false,
  });
  expect(await change(link({ model: "pine", width: 70 }))).toEqual({
    code: "price_linked",
    done: true,
  });
  expect(await now()).toMatchObject({ line: { kind: KIND, item: { model: "pine", width: 70 } } });
  expect(await change(link({ model: "pine", width: 71 }))).toEqual({
    code: "price_changed",
    done: false,
  });
  expect(await sold()).toMatchObject({ text: "Shelf Pine 70 cm", amountMinor: "8000" });
});
