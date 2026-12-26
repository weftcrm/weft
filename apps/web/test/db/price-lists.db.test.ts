// SPDX-License-Identifier: AGPL-3.0-only
// The page of the price lists and the action behind it, with a real signed card, rights and prices.
import { createHmac, generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUSINESS_ROLE,
  type CatalogPrice,
  checkRegime,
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
  importPrices,
  inspectPrivatePluginPackage,
  installOfficialPlugin,
  installPrivatePlugin,
  issueInstallCode,
  JOBS_ROLE,
  type LineItem,
  linkPrice,
  listPriceLists,
  listPrices,
  listProducts,
  listVariants,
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
import { NextRequest } from "next/server";
import type pg from "pg";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { workshopFiles } from "../../../../examples/workshop/package";
import * as contacts from "../../../../packages/core/src/contacts";
import * as gate from "../../../../packages/core/src/plugin-runner/gate";
import {
  changePriceAction,
  createPriceListAction,
  type PriceChange,
  setPriceAction,
} from "../../app/vendite/price-lists/actions";
import { POST } from "../../app/vendite/price-lists/import/route";
import PriceListsPage from "../../app/vendite/price-lists/page";
import ProductsPage from "../../app/vendite/products/page";
import TaxPage from "../../app/vendite/tax/page";
import {
  businessPool,
  closeBusinessPool,
  closePluginHostPool,
  closeRuntimePool,
} from "../../lib/database";
import { fakeRequest, resetFakeRequest } from "../fake-request";
import { withShelfLines } from "../shelf-lines";

vi.mock("next/headers", () => import("../fake-request"));
vi.mock("next/navigation", async (original) => ({
  ...(await original<typeof import("next/navigation")>()),
  useRouter: () => ({ refresh: vi.fn() }),
}));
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
let admin: pg.Client;
let folder: string;
let owner: PersonActor;
let seller: PersonActor;
let salesRole: string;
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
  admin = await db.connect("admin");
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
  salesRole = sales?.id as string;
  seller = await person("Giulia", salesRole);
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
  const product = (await listProducts(business, company, owner)).find(
    (one) => one.name === "Shelf",
  );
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

it("requires the accountant check and refuses an excluded price file under included prices", async () => {
  as(owner);
  const settings = () => TaxPage({}).then((page) => renderToStaticMarkup(page));
  expect(await settings()).toContain("Prices with taxes included (no breakdown)");
  expect(
    await installOfficialPlugin(business, company, owner, "com.weft.tax-included"),
  ).toMatchObject({ answer: "installed" });
  await selectRegime(business, company, owner, "included");
  try {
    expect(await settings()).toContain("Confirm with your accountant");
    await checkRegime(business, company, owner, "com.weft.tax-included");
    expect(await settings()).toContain("The regime is ready");
    const page = await priceLists(owner, { category: "standard" });
    expect(page).toContain("EUR · Taxes included");
    expect(page).not.toMatch(/name="category"|VAT 22|type="checkbox" name="vatIncluded"/);
    const before = await held();
    const forged = new FormData();
    forged.set("name", "Without tax");
    forged.set("currency", "EUR");
    await expect(createPriceListAction(forged)).rejects.toMatchObject({
      digest: expect.stringContaining("/vendite/price-lists?code=tax_included"),
    });
    expect(
      await send(file([{ product: "Bench", variant: "Oak", cents: 100 }], "Without tax", false)),
    ).toMatchObject({
      status: "refused",
      findings: { refused: [{ field: "list", code: "tax_included", rows: [] }] },
    });
    expect(await held()).toEqual(before);
  } finally {
    await selectRegime(business, company, owner, "it");
  }
});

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

it("says beside the name that it has a character that nobody sees", async () => {
  const products = async (query: Record<string, string>) =>
    renderToStaticMarkup(await ProductsPage({ searchParams: Promise.resolve(query) }));
  const marked =
    /<input(?=[^>]* name="name")[^>]*aria-invalid="true"[^>]*><p class="form__error"[^>]*>It has a character/g;
  for (const [read, code] of [
    [products, "invisible_product"],
    [products, "invisible_variant"],
    [(query: Record<string, string>) => priceLists(owner, query), "invisible_list"],
  ] as const) {
    as(owner);
    const page = await read({ code });
    expect(page.match(marked), code).toHaveLength(1);
    expect(page).toContain("Nothing was saved.");
    if (code === "invisible_list") expect(page, "the form is open").toContain("<details open");
    as(owner);
    expect(await read({}), code).not.toMatch(marked);
  }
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

const shelf = (width: number, model = "pine") => ({ kind: KIND, item: { model, width } });
const file = (rows: readonly unknown[], name = "Showroom prices", vatIncluded = true) =>
  JSON.stringify({ list: { name, currency: "EUR", vatIncluded }, rows });
/** The answer of the import to a person, and its exam when `digest` is absent. */
async function send(text: string, digest?: string, person = owner, more = {}) {
  const body = new FormData();
  body.set("file", new File([text], "private-name.json"));
  if (digest !== undefined) body.set("digest", digest);
  const headers = { cookie: cookieOf(person), origin: BASE, ...more };
  const url = `${BASE}/vendite/price-lists/import`;
  const response = await POST(new NextRequest(url, { method: "POST", headers, body }));
  const said = await response.text();
  return { code: response.status, said, ...(said ? JSON.parse(said) : {}) };
}
/** What Sales and its history hold. */
async function held() {
  const read = [listPriceLists, listProducts, listVariants, listPrices] as const;
  const counts: number[] = [];
  for (const list of read) counts.push((await list(business, company, owner)).length);
  const { rows } = await admin.query(
    "select count(*)::int n from weft.audit_facts where company_id = $1",
    [company],
  );
  return [...counts, rows[0].n];
}
const more = (before: number[], ...added: number[]) =>
  before.map((count, index) => count + (added[index] ?? 0));
/** How many calls wait for the lock of the catalogue. */
async function waitingNow(): Promise<number> {
  const { rows } = await admin.query(
    "select count(*)::int n from pg_locks where locktype='advisory' and not granted and database=(select oid from pg_database where datname=current_database())",
  );
  return rows[0].n;
}
/** Does `work` while another save holds the catalogue, until `waiting` calls wait for it. */
async function during<T>(
  waiting: number,
  work: () => Promise<T>,
  change?: (other: pg.Client) => Promise<unknown>,
): Promise<T> {
  const other = await db.connect("admin");
  try {
    await other.query("begin");
    await other.query("select weft.lock_team($1)", [company]);
    await change?.(other);
    const answer = work();
    await expect.poll(waitingNow).toBe(waiting);
    await other.query("commit");
    return await answer;
  } finally {
    await other.end();
  }
}

it("explains a file of prices, imports it whole, and writes nothing the second time", async () => {
  const text = file(
    [
      { product: "Shelf", variant: "Pine 60", cents: 8_123, article: shelf(60) },
      { product: "Bench", variant: "Short", cents: 5_123 },
      { product: "Bench", variant: "Long", cents: 7_123, article: null },
    ],
    "Winter",
  );
  let before = await held();
  const exam = await send(text);
  expect(exam).toMatchObject({
    code: 200,
    status: "examined",
    rows: 3,
    findings: {
      new: [
        { field: "list", rows: [] },
        { field: "article", rows: [1] },
        { field: "price", rows: [1, 2, 3] },
        { field: "variant", rows: [1, 2, 3] },
        { field: "product", rows: [2] },
      ],
      equal: [],
      refused: [],
    },
  });
  // The digest may hold "123" by chance.
  expect(exam.digest).toMatch(/^[0-9a-f]{64}$/);
  expect(exam.said.replaceAll(exam.digest, "")).not.toMatch(/Winter|Bench|Pine|123|private-name/);
  expect(await held()).toEqual(before);

  const barrier = vi.mocked(gate.targetBarrierStatus);
  // The barrier report goes away before the save, during the wait on the lock, or before the end.
  for (const ready of [2, 3, 4]) {
    for (let count = 0; count < ready; count++) barrier.mockResolvedValueOnce("barrier_ready");
    barrier.mockResolvedValueOnce("barrier_report_missing");
    expect(await send(text, exam.digest), `${ready}`).toMatchObject({ status: "catalog_off" });
    before = more(before, 0, 0, 0, 0, 1);
    expect(await held()).toEqual(before);
  }
  barrier.mockClear();
  expect(await send(text, exam.digest)).toMatchObject({ code: 200, status: "imported", rows: 3 });
  // Twice before the save and three times in it, and not again for each row.
  expect(barrier).toHaveBeenCalledTimes(5);
  // One list, one product, three variants and three prices, each with its line of history, and a link.
  const after = more(before, 1, 1, 3, 3, 9);
  expect(await held()).toEqual(after);
  const winter = (await listPriceLists(business, company, owner)).find(
    ({ name }) => name === "Winter",
  );
  expect(winter).toMatchObject({ vatIncluded: true });
  const saved = (await listPrices(business, company, owner)).filter(
    ({ priceListId }) => priceListId === winter?.id,
  );
  expect(saved.map(({ amountMinor, line }) => [amountMinor, line?.item ?? null])).toEqual(
    expect.arrayContaining([
      [8_123n, { model: "pine", width: 60 }],
      [5_123n, null],
      [7_123n, null],
    ]),
  );
  // The answer to the confirmation was lost, or the person begins again.
  for (const digest of [exam.digest, undefined])
    expect(await send(text, digest)).toMatchObject({ status: "already_imported" });
  expect(await held()).toEqual(after);
});

it("refuses the whole file for one row that differs from Sales, and changes no price", async () => {
  const { now, at } = await newPrice("Oak 120", 10_000n);
  await change({ do: "withdraw", ...(await at()) });
  const rows = [
    { product: "Shelf", variant: "Oak 120", cents: 10_000 },
    { product: "Shelf", variant: "New 1", cents: 4_321 },
  ];
  const before = await held();
  for (const [row, finding] of [
    [
      { product: "Shelf", variant: "Oak 80", cents: 12_201, article: shelf(80, "oak") },
      { field: "price", code: "amount", rows: [3] },
    ],
    [
      { product: "Shelf", variant: "New 2", cents: 1, article: shelf(121) },
      { field: "article", code: "unknown_article", rows: [3] },
    ],
    [
      { product: "Shelf", variant: "New 2", cents: 1, article: shelf(80, "oak") },
      { field: "article", code: "article_taken", rows: [3] },
    ],
  ] as const) {
    const answer = await send(file([...rows, row]), "0".repeat(64));
    expect(answer).toMatchObject({ status: "refused", findings: { refused: [finding] } });
  }
  expect(await send(file(rows, "Showroom prices", false))).toMatchObject({
    findings: { refused: [{ field: "list", code: "vat", rows: [] }] },
  });
  expect(await held()).toEqual(before);

  // A withdrawn price with the same amount stays withdrawn.
  const text = file(rows);
  const exam = await send(text);
  expect(exam.findings.equal).toEqual([
    { field: "price", rows: [1] },
    { field: "withdrawn", rows: [1] },
  ]);
  expect(await send(text, exam.digest)).toMatchObject({ status: "imported" });
  expect(await now()).toMatchObject({ amountMinor: 10_000n, withdrawn: true });
  expect(await held()).toEqual(more(before, 0, 0, 1, 1, 2));
});

it("imports once for two confirmations, and asks for a new exam after a change", async () => {
  const text = file([{ product: "Table", variant: "Round", cents: 30_000 }], "Spring");
  const { digest } = await send(text);
  const before = await held();
  const answers = await during(2, () => Promise.all([send(text, digest), send(text, digest)]));
  expect(answers.map(({ status }) => status).sort()).toEqual(["already_imported", "imported"]);
  const once = more(before, 1, 1, 1, 1, 4);
  expect(await held()).toEqual(once);

  // Another file, or another Sales, than the one of the exam.
  const next = (cents: number) => file([{ product: "Table", variant: "Square", cents }], "Spring");
  const exam = await send(next(31_000));
  expect(await send(next(31_001), exam.digest)).toMatchObject({ status: "exam_again" });
  // The other person saves first, while the confirmation waits.
  const add = `insert into weft.product_variants (company_id, product_id, name)
    select company_id, id, 'Square' from weft.products where name = 'Table'`;
  expect(
    await during(
      1,
      () => send(next(31_000), exam.digest),
      (other) => other.query(add),
    ),
  ).toMatchObject({
    status: "exam_again",
  });
  // The history has a line for the attempt that was refused under the lock.
  expect(await held()).toEqual(more(once, 0, 0, 1, 0, 1));
});

it("saves nothing of a file whose last row fails, and logs no value of it", async () => {
  await admin.query(
    "alter table weft.prices add constraint test_last check (amount_minor <> 66601)",
  );
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const text = file(
      [
        { product: "Lamp", variant: "Small", cents: 66_600 },
        { product: "Lamp", variant: "Large", cents: 66_601 },
      ],
      "Autumn",
    );
    const { digest } = await send(text);
    const before = await held();
    const failed = await send(text, digest);
    expect(failed).toMatchObject({ code: 500, said: '{"status":"unavailable"}' });
    // The history says that an attempt failed, and nothing else.
    expect(await held()).toEqual(more(before, 0, 0, 0, 0, 1));
    expect(log).toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/6660|Lamp|Autumn/);
  } finally {
    log.mockRestore();
    await admin.query("alter table weft.prices drop constraint test_last");
  }
});

/** A body of this many KiB, and how many of them the route read. */
async function stream(size: number, person: PersonActor, origin = BASE) {
  const sent = { size: 0 };
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (sent.size === size) return controller.close();
        sent.size++;
        controller.enqueue(new Uint8Array(1024));
      },
    },
    { highWaterMark: 0 },
  );
  const type = "multipart/form-data; boundary=----weft";
  const headers = { cookie: cookieOf(person), origin, "content-type": type };
  const init = { method: "POST", headers, body, duplex: "half" };
  const response = await POST(new NextRequest(`${BASE}/`, init as never));
  return [response.status, await response.text(), sent.size];
}

it("reads no file without the right or a verified tax regime, and says which", async () => {
  // The ready role of Giulia adds prices and does not tie them to an article. Luca reads.
  const plain = { product: "Shelf", variant: "Ash", cents: 900 };
  expect(await send(file([plain]), undefined, seller)).toMatchObject({ status: "examined" });
  expect(await send(file([{ ...plain, article: shelf(99) }]), undefined, seller)).toMatchObject({
    findings: { refused: [{ field: "article", code: "article_right", rows: [1] }] },
  });
  expect(await stream(9, reader)).toEqual([403, "", 0]);
  expect(await stream(9, owner, "https://other.example")).toEqual([403, "", 0]);
  const [code, said, size] = await stream(1000, owner);
  expect([code, said]).toEqual([413, '{"status":"file_too_large"}']);
  expect(size).toBeLessThanOrEqual(74);
  expect(await stream(1, owner)).toEqual([400, '{"status":"file_invalid"}', 1]);
  expect(await send("{}")).toMatchObject({ code: 200, said: '{"status":"file_invalid"}' });
  expect(await priceLists(seller)).toContain("Import prices");
  expect(await priceLists(reader)).not.toContain("Import prices");

  await admin.query("select set_config('weft.company_id',$1,false)", [company]);
  // The plugins that need Sales go off with it, so all of them come back together.
  const turn = (state: string) => admin.query("update weft.plugins set state = $1", [state]);
  await turn("disabled");
  try {
    expect(await stream(9, owner)).toEqual([200, '{"status":"catalog_off"}', 0]);
  } finally {
    await turn("enabled");
  }

  await installOfficialPlugin(business, company, owner, "com.weft.tax-sm");
  await selectRegime(business, company, owner, "sm");
  try {
    expect(await stream(9, owner)).toEqual([200, '{"status":"regime_unverified"}', 0]);
    const page = await priceLists(owner);
    expect(page).toContain("chosen but not verified yet");
    expect(page).toMatch(/href="\/vendite\/tax">Record the accountant/);
    expect(page).not.toContain('type="file"');
  } finally {
    await selectRegime(business, company, owner, "it");
  }
  expect(await priceLists(owner)).toContain('type="file"');
});

it("answers 403 without a word, and saves nothing, when the person loses the session or a right", async () => {
  const reads = (await readRoles(business, company, owner)).find(({ name }) => name === "Showroom");
  // The ready role of Sales, without the right to read the catalogue.
  const writes = await createCustomRole(business, company, owner, {
    name: "Loader",
    required: false,
    bundles: [
      { operation: "create", fields: ["name", "currency", "vat_included"] },
      { operation: "update", fields: ["amount"] },
    ].map((bundle) => ({ ...bundle, resource: "catalog", scope: "all" })),
  } as never);
  const gone = { code: 403, said: "" };
  const { id } = seller;
  // The session of another person.
  const mixed = { ...owner, id } as PersonActor;
  expect(await importPrices(business, company, mixed, new Uint8Array())).toBeNull();
  const role = (one: unknown) => `update weft.user_roles set role_id = '${one}' where user_id = $1`;
  const losses = {
    "revoked session": ["delete from weft_auth.sessions where user_id = $1"],
    "expired session": [
      "update weft_auth.sessions set expires_at = now() - interval '1 second' where user_id = $1",
    ],
    "lost second factor": [
      "delete from weft_auth.two_factors where user_id = $1",
      "update weft_auth.users set two_factor_enabled = false where id = $1",
    ],
    "no right to write": [role(reads?.id)],
    "no right to read": [role(writes)],
  };
  // The second factor counts only for a role that asks for it.
  const required = (on: boolean) =>
    admin.query("update weft.roles set second_factor_required = $2 where id = $1", [salesRole, on]);
  await admin.query("select set_config('weft.company_id',$1,false)", [company]);
  expect((await required(true)).rowCount).toBe(1);
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const { asViewer } = contacts;
  const proofs = vi.spyOn(contacts, "asViewer");
  const lose = async (client: pg.Client, loss: readonly string[]) => {
    await client.query("select set_config('weft.company_id',$1,false)", [company]);
    for (const sql of loss) expect((await client.query(sql, [id])).rowCount).toBeGreaterThan(0);
  };
  const again = async (): Promise<PersonActor> => {
    await lose(admin, [role(salesRole)]);
    return {
      kind: "user",
      id,
      credential: { kind: "web", session: await openFullSession(db, id) },
    };
  };
  try {
    for (const [what, loss] of Object.entries(losses)) {
      // The names are new, so Sales looks the same to who may not read it.
      const text = file([{ product: "Stool", variant: what, cents: 700 }], what);
      const { digest } = await send(text, undefined, await again());
      expect(digest, what).toBeDefined();
      const first = await held();
      // After the questions before the file, before the exam, and between the exam and the answer.
      for (const asked of [1, 2, 3])
        for (const sent of [undefined, digest]) {
          const person = await again();
          let count = 0;
          proofs.mockImplementation(async (...asks) => {
            const answer = await asViewer(...asks);
            if (++count === asked) await lose(admin, loss);
            return answer;
          });
          const answer = await send(text, sent, person);
          proofs.mockImplementation(asViewer);
          expect(answer, `${what}, ${asked}`).toEqual(gone);
        }
      // Who may still write begins the save, and the history says that it failed.
      const before = await held();
      expect(before.slice(0, 4), what).toEqual(first.slice(0, 4));
      // While the confirmation waits for another save.
      const person = await again();
      const answer = await during(
        1,
        () => send(text, digest, person),
        (other) => lose(other, loss),
      );
      expect(answer, what).toEqual(gone);
      expect(await held(), what).toEqual(more(before, 0, 0, 0, 0, 1));
    }
    expect(log).not.toHaveBeenCalled();
  } finally {
    proofs.mockRestore();
    log.mockRestore();
    seller = await again();
    await required(false);
  }
});

it("says that the server is busy after a long wait, and saves nothing", async () => {
  const text = file([{ product: "Rack", variant: "Low", cents: 4_400 }], "Late");
  const { digest } = await send(text);
  const before = await held();
  const busy = { code: 200, said: '{"status":"busy"}' };
  const taken: pg.PoolClient[] = [];
  const other = await db.connect("admin");
  try {
    await other.query("begin");
    await other.query("select weft.lock_team($1)", [company]);
    const waits = send(text, digest);
    await expect.poll(waitingNow).toBe(1);
    // The other connections are taken too, so an exam does not even begin.
    const pool = businessPool();
    if (!pool) throw new Error("no pool");
    while (taken.length < 8) taken.push(await pool.connect());
    expect(await send(text)).toMatchObject(busy);
    for (const client of taken.splice(0)) client.release();
    expect(await waits).toMatchObject(busy);
    await other.query("rollback");
  } finally {
    for (const client of taken) client.release();
    await other.end();
  }
  expect(await held()).toEqual(more(before, 0, 0, 0, 0, 1));
  expect(await send(text, digest)).toMatchObject({ status: "imported" });
}, 40_000);

it("refuses a number that it would round, and a name with a hidden character", async () => {
  const before = await held();
  const text = file([{ product: "Shelf", variant: "Beech", cents: 111, article: shelf(222) }]);
  for (const [from, to] of [
    ["111", "1e-400"],
    ["111", "1000.00000000000000000001"],
    ["222", "80.00000000000000001"],
  ] as const) {
    const said = await send(text.replace(from, to));
    expect(said, to).toMatchObject({ code: 200, said: '{"status":"number_inexact","line":1}' });
  }
  const hidden = file([{ product: "Shelf", variant: "Oak\u200b 80", cents: 1 }]);
  expect(await send(hidden)).toMatchObject({
    findings: { refused: [{ field: "variant", code: "invisible", rows: [1] }] },
  });
  expect(await held()).toEqual(before);
});
