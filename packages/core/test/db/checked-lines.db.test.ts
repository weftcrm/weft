// SPDX-License-Identifier: AGPL-3.0-only
// Quote lines of a kind whose rules a plugin declares in its signed card. The database
// checks them for every writer. Synthetic data only.
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { checkManifestJson, lineText } from "@weft/plugin-manifest";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it, type MockInstance, vi } from "vitest";
import { asViewer } from "../../src/contacts.ts";
import {
  addQuoteLine,
  BUSINESS_ROLE,
  type CatalogPrice,
  type CheckedLineInput,
  cancelQuote,
  changeDeliveryDays,
  changePlugin,
  changeQuoteEditions,
  changeQuoteRule,
  checkRegime,
  completeOrderPart,
  completeQuoteLinePart,
  confirmSignature,
  createContact,
  createCustomRole,
  createOrder,
  createOwner,
  createPerson,
  createPriceList,
  createPrivatePluginPackage,
  createProduct,
  createQuote,
  createQuoteWithLines,
  createSite,
  createVariant,
  decideShareText,
  deliveryDays,
  discountQuote,
  discountQuoteLine,
  encodePrivateTrustConfig,
  handOverContact,
  inspectPrivatePluginPackage,
  installOfficialPlugin,
  installPrivatePlugin,
  issueInstallCode,
  issueQuoteShare,
  type LineSummary,
  linkPrice,
  listPlugins,
  listPricedKinds,
  listPrices,
  listQuoteLineKinds,
  listShareFreeTexts,
  listSurcharges,
  MIGRATOR_ROLE,
  mergeContacts,
  openShareDownload,
  openSignature,
  parsePrivateTrustConfig,
  parseProposal,
  personRights,
  previewCheckedQuoteLine,
  previewQuoteProposal,
  previewQuoteShareDocument,
  priceQuoteLine,
  printQuote,
  proposalOfKey,
  proposalPlace,
  QuoteLineRefusedError,
  QuoteTextsMissingError,
  RUNTIME_ROLE,
  readOrder,
  readOrderProduction,
  readQuoteDocument,
  readQuoteLinePrices,
  readRecordHistory,
  readRoles,
  removeQuoteLine,
  restorePlugin,
  reviseOrder,
  reviseQuote,
  revokeQuoteShare,
  type SeenTotal,
  SMS_ID,
  saveSmsSettings,
  saveSmsTemplate,
  seenTotal,
  selectRegime,
  sendSignatureCode,
  setPersonRoles,
  setPersonSites,
  setPrice,
  setSurcharge,
  signatureOptions,
  startQuoteSignature,
  takesProposalKeys,
  undoHistory,
  VENDITE_ID,
  withCompany,
  withdrawPrice,
} from "../../src/index.ts";
import * as gate from "../../src/plugin-runner/gate.ts";
import type { WebActor } from "../../src/testing.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";
import { acceptQuoteFixture } from "../paper-fixture.ts";
import { LINE_MUTANTS } from "./checked-lines.mutants.ts";
import { installIncluded } from "./included-pack.ts";
import { applyMutant } from "./record-permission.mutants.ts";

const company = randomUUID();
const hash = async () => "hash-of-the-fixture-password";
const KIND = "carpentry.shelf";
const PLUGIN = "com.example.shelves";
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
let seller: WebActor;
let contact: string;
let root: string;
let list: string;
let product: string;
let barrier: MockInstance<typeof gate.targetBarrierStatus>;
/** Prices by article: "oak 80" and so on. */
const prices = new Map<string, { id: string; variant: string }>();
let common: string;

async function actor(personId: string): Promise<WebActor> {
  return {
    kind: "user",
    id: personId,
    credential: { kind: "web" as const, session: await openFullSession(db, personId) },
  };
}

const both = (it: string, en = it) => ({ it, en });

/** One shelf up to 90 cm, two halves above. Paint needs a colour; "to choose" stays open. */
const RULES = {
  name: both("Mensola", "Shelf"),
  text: both("Mensola {model} {width} cm", "Shelf {model} {width} cm"),
  fields: [
    {
      key: "model",
      name: both("Modello", "Model"),
      values: { oak: both("Rovere", "Oak"), pine: both("Pino", "Pine") },
    },
    { key: "width", name: both("Larghezza", "Width"), min: 60, max: 120 },
  ],
  item: ["model", "width"],
  parts: {
    names: {
      whole: both("Intera", "Whole"),
      left: both("Sinistra", "Left"),
      right: both("Destra", "Right"),
    },
    fields: [
      {
        key: "finish",
        name: both("Finitura", "Finish"),
        values: {
          raw: both("Grezza", "Raw"),
          oil: both("Olio", "Oil"),
          paint: both("Vernice", "Paint"),
          later: both("Da scegliere", "To choose"),
        },
      },
      {
        key: "colour",
        name: both("Colore", "Colour"),
        values: { white: both("Bianco", "White"), red: both("Rosso", "Red") },
      },
    ],
    layouts: [
      { parts: ["whole"], when: { width: { min: 60, max: 90 } } },
      { parts: ["left", "right"], when: { width: { min: 91, max: 120 } } },
    ],
  },
  rows: [
    { when: { finish: { in: ["raw"] } } },
    { when: { finish: { in: ["oil"] }, model: { in: ["oak"] } } },
    { when: { finish: { in: ["paint"] }, colour: { in: ["white", "red"] } } },
    { when: { finish: { in: ["later"] } }, is: "open" },
    { when: { colour: { in: ["red"] }, model: { in: ["pine"] } }, is: "withdrawn" },
  ],
};
type Rules = typeof RULES;

/** `check`: null for no line kind, false for a kind without rules. */
function card(version: string, check: unknown = RULES, id = PLUGIN, key = KIND) {
  return {
    format: 2,
    id,
    version,
    publisher: "bottega",
    engines: { weft: ">=0.1.1 <1.0.0" },
    requiresCapabilities: { "sales.quotes": "1.0.0" },
    providesCapabilities: {},
    data: {
      adds: {
        recordTypes: [],
        lineKinds:
          check === null
            ? []
            : [
                {
                  key,
                  schema: "./schemas/shelf.json",
                  capability: "sales.quotes",
                  version: "1.0.0",
                  printable: true,
                  itemRef: "price",
                  ...(check === false ? {} : { check }),
                },
              ],
      },
      grants: [],
      export: false,
      search: [],
    },
    actions: [],
    events: { emits: [], subscribes: [] },
    ui: [],
  };
}

async function install(manifest: ReturnType<typeof card>) {
  const checked = checkManifestJson(JSON.stringify(manifest));
  if (!checked.ok) throw Error(JSON.stringify(checked.issues));
  const raw = JSON.stringify(
    createPrivatePluginPackage({
      companyId: company,
      files: { "manifest.json": JSON.stringify(manifest), "schemas/shelf.json": "{}" },
      publisherPrivateKey: publisher.privateKey,
      reviewerPrivateKey: reviewer.privateKey,
    }),
  );
  const seen = inspectPrivatePluginPackage(raw, company, trust, "en");
  if (!seen.ok) throw Error(JSON.stringify(seen));
  return installPrivatePlugin(business, company, owner, raw, seen.preview.consentDigest, { trust });
}

const changed = (change: (rules: Rules) => void) => {
  const rules = structuredClone(RULES);
  change(rules);
  return rules;
};

async function priced(
  name: string,
  amount: bigint,
  item?: Record<string, string | number>,
  on = list,
) {
  const variant = await createVariant(business, company, owner, product, name);
  await setPrice(business, company, owner, on, variant, amount);
  const found = (await listPrices(business, company, owner)).find((p) => p.variantId === variant);
  if (!found) throw Error("missing price");
  if (item) await linkPrice(business, company, owner, found.id, KIND, item, found);
  prices.set(name, { id: found.id, variant });
  return found.id;
}
/** A price as a person sees it now. */
async function seen(id: string): Promise<CatalogPrice> {
  const found = (await listPrices(business, company, owner)).find((p) => p.id === id);
  if (!found) throw Error("missing price");
  return found;
}
const price = (name: string) => {
  const found = prices.get(name);
  if (!found) throw Error(`no price ${name}`);
  return found;
};

beforeAll(async () => {
  db = await createTestDatabase();
  runtime = db.pool(RUNTIME_ROLE);
  business = db.pool(BUSINESS_ROLE);
  admin = await db.connect("admin");
  root = await mkdtemp(path.join(tmpdir(), "weft-lines-"));
  barrier = vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  await admin.query("select set_config('weft.company_id',$1,false)", [company]);
  await withCompany(runtime, company, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega')", [company]),
  );
  const code = await issueInstallCode(runtime, company);
  owner = await actor(
    await createOwner(runtime, company, { code, name: "Marta", email: "marta@example.test" }, hash),
  );
  const site = await createSite(business, company, owner, "Laboratorio");
  await setPersonSites(business, company, owner, owner.id, [site]);
  await installOfficialPlugin(business, company, owner, "com.weft.tax-it");
  await installOfficialPlugin(business, company, owner, VENDITE_ID);
  await selectRegime(business, company, owner, "it");
  const sales = (await readRoles(business, company, owner)).find((r) => r.readyKey === "sales");
  if (!sales) throw Error("missing sales role");
  const id = await createPerson(
    business,
    company,
    owner,
    { name: "Giulia", email: "giulia@example.test" },
    hash,
  );
  await setPersonRoles(business, company, owner, id, [sales.id]);
  await setPersonSites(business, company, owner, id, [site]);
  seller = await actor(id);
  contact = await createContact(business, company, seller, {
    kind: "person",
    name: "Anna Bianchi",
    siteId: site,
  });
  expect(await install(card("1.0.0"))).toEqual({ answer: "installed" });
  product = await createProduct(business, company, owner, "Mensola");
  list = await createPriceList(business, company, owner, "Listino", "EUR", true);
  common = await priced("Consegna", 3_000n);
  for (const model of ["oak", "pine"])
    for (const width of [80, 100])
      await priced(`${model} ${width}`, model === "oak" ? 20_000n : 10_000n, { model, width });
  await applyMutant(admin, LINE_MUTANTS, process.env.WEFT_RECORD_MUTANT);
}, 120_000);

afterAll(async () => {
  barrier?.mockRestore();
  await db?.drop();
  if (root) await rm(root, { recursive: true, force: true });
});

// Every test starts with the plugin on, intact and with the first rules.
beforeEach(async () => {
  await admin.query("begin");
  const rules = JSON.stringify(card("1.0.0"));
  await admin.query(
    "update weft.plugins set state='enabled',integrity_failed=false,retain_until=null,manifest=$2 where plugin_id=$1",
    [PLUGIN, rules],
  );
  await admin.query("update weft.private_plugin_packages set manifest=$2 where plugin_id=$1", [
    PLUGIN,
    rules,
  ]);
  await admin.query("commit");
});

/** Changes the rules as a signed update leaves them: the same card in both tables. */
async function rules(check: unknown) {
  const manifest = JSON.stringify(card("1.0.1", check));
  for (const table of ["private_plugin_packages", "plugins"])
    await admin.query(`update weft.${table} set manifest=$2 where plugin_id=$1`, [
      PLUGIN,
      manifest,
    ]);
}

type Part = Record<string, unknown>;
const whole = (finish: string, more: Part = {}) => [{ part: "whole", finish, ...more }];
const shelf = (model: string, width: number, parts: Part[]) => ({ model, width, parts });

type More = Partial<CheckedLineInput> & { seen?: LineSummary; change?: Partial<LineSummary> };
const line = (data: unknown, more: Partial<CheckedLineInput> = {}): CheckedLineInput => ({
  kind: KIND,
  data,
  quantity: 1,
  category: "standard",
  language: "it",
  ...more,
});
const preview = (quote: string, data: unknown, more: Partial<CheckedLineInput> = {}, by = seller) =>
  previewCheckedQuoteLine(business, company, by, quote, line(data, more));

const draft = (title = "Mensole", discountBps = 0) =>
  createQuote(business, company, seller, contact, title, null, discountBps);
/** Sends back the summary the server made. When there is none the save must refuse by itself. */
async function add(quote: string, data: unknown, more: More = {}, person = seller) {
  const { change, seen, ...rest } = more;
  const shown = seen ?? (await preview(quote, data, rest, person).catch(() => null));
  return addQuoteLine(business, company, person, quote, {
    ...line(data, rest),
    seen: (shown && { ...shown, ...change }) as LineSummary,
  });
}
const plain = (quote: string, priceId: string | null = common, kind = "vendite.product") =>
  addQuoteLine(business, company, seller, quote, {
    kind,
    priceId,
    category: priceId ? "standard" : null,
    body: "Consegna",
    quantity: 1,
  });
const text = async (quote: string) =>
  (await readQuoteDocument(business, company, seller, quote))?.lines.map((line) => line.body);
const stored = async (quote: string) =>
  (
    await admin.query(
      "select id,kind,checked,body,data,unit_minor::int unit,price_id from weft.quote_lines where quote_id=$1 order by position",
      [quote],
    )
  ).rows;
const status = async (quote: string) =>
  (await admin.query("select status from weft.quotes where id=$1", [quote])).rows[0]?.status;

/** The refusal in short: "problem line part field", or "saved". */
async function outcome(work: Promise<unknown>): Promise<string> {
  try {
    await work;
    return "saved";
  } catch (error) {
    if (error instanceof QuoteLineRefusedError)
      return [error.problem, error.line, error.part?.en, error.field?.en]
        .filter((item) => item !== null && item !== undefined)
        .join(" ");
    return (error as Error).name;
  }
}

/** A new revision, or a failed assertion with this name. */
async function revise(quote: string, name: string): Promise<string> {
  let next = "";
  const work = reviseQuote(business, company, seller, quote).then((id) => {
    next = id;
  });
  expect(await outcome(work), name).toBe("saved");
  return next;
}

const SHEET = Buffer.concat([
  Buffer.from(
    '--sheet\r\nContent-Disposition: form-data; name="file"; filename="signed.pdf"\r\nContent-Type: application/pdf\r\n\r\n',
  ),
  Buffer.from("%PDF-1.4\n%%EOF"),
  Buffer.from("\r\n--sheet--\r\n"),
]);
const accept = (quote: string, by = seller) =>
  acceptQuoteFixture(
    runtime,
    business,
    company,
    by,
    quote,
    (async function* () {
      yield SHEET;
    })(),
    "multipart/form-data; boundary=sheet",
    root,
  );

/** One statement of the migrator inside a transaction that ends as the app's would. */
async function direct(sql: string, values: unknown[]): Promise<string> {
  await admin.query("begin");
  try {
    await admin.query(sql, values);
    await admin.query("set constraints all immediate");
    return "saved";
  } catch (error) {
    const found = error as pg.DatabaseError;
    return found.code === "P3941" ? JSON.parse(found.detail ?? "{}").problem : `${found.code}`;
  } finally {
    await admin.query("rollback");
  }
}

it("prices a custom size from the signed card and the same list only", async () => {
  const size = {
    ranges: [
      { min: 60, max: 80 },
      { min: 90, max: 120 },
    ],
    ceil: [80, 100],
    cap: 100,
  };
  await rules({ ...RULES, customSize: { group: "shelves", baseItem: { width: size } } });
  const quote = await draft();
  const data = shelf("oak", 77, whole("raw"));
  expect(
    (await listPricedKinds(business, company, seller)).find((k) => k.key === KIND)?.item,
  ).toContainEqual(expect.objectContaining({ key: "width", ranges: size.ranges }));
  expect(await outcome(priced("Shelf 85", 10000n, { model: "oak", width: 85 }))).toBe(
    "size_outside",
  );
  const rule = { priceListId: list, group: "shelves", name: "Shelves", bps: 2000 };
  // Test the database grant independently of action admission, which also refuses the seller.
  const reason = await asViewer(business, company, seller, (client) =>
    client.query(
      "select weft.catalog_surcharge_set(gen_random_uuid(),$1,'shelves','Shelves',2000)",
      [list],
    ),
  ).then(
    () => "saved",
    (error: Error) => error.message,
  );
  expect(reason, "only the owner").toBe("Sales rules required");
  expect(await outcome(setSurcharge(business, company, seller, rule)), "action").toBe(
    "CatalogDeniedError",
  );
  const other = await createPriceList(business, company, owner, "Tables", "EUR", true);
  await setSurcharge(business, company, owner, { ...rule, priceListId: other, bps: 4000 });
  expect(await outcome(preview(quote, data)), "same list").toBe("surcharge_missing");
  for (const width of [59, 85, 121])
    expect(await outcome(preview(quote, shelf("oak", width, whole("raw"))))).toBe("size_outside");
  expect(await preview(quote, shelf("oak", 80, whole("raw")))).toMatchObject({
    amountMinor: "20000",
  });
  await setSurcharge(business, company, owner, rule);
  expect(await listSurcharges(business, company, seller)).toContainEqual(rule);
  const shown = await preview(quote, data);
  expect(shown, "custom unit").toMatchObject({
    priceId: price("oak 80").id,
    amountMinor: "24000",
    text: expect.stringContaining("misura fuori serie 77"),
    baseMinor: "20000",
    surchargeBps: 2000,
  });
  expect(await outcome(add(quote, data, { change: { amountMinor: "20000" } }))).toBe(
    "summary_changed",
  );
  const id = await add(quote, data);
  const large = shelf("pine", 111, [
    { part: "left", finish: "raw" },
    { part: "right", finish: "raw" },
  ]);
  expect(await preview(quote, large, { language: "en" }), "cap").toMatchObject({
    priceId: price("pine 100").id,
    amountMinor: "12000",
    text: expect.stringContaining("custom size 111"),
  });
  await rules({
    ...RULES,
    customSize: { group: "shelves", baseItem: { width: { ...size, ceil: [80, 110], cap: 110 } } },
  });
  expect(await outcome(preview(quote, large))).toBe("standard_missing");
  expect(await direct("update weft.quote_lines set unit_minor=1 where id=$1", [id])).not.toBe(
    "saved",
  );
  expect(
    await direct("update weft.quote_lines set surcharge_bps=0,unit_minor=base_minor where id=$1", [
      id,
    ]),
    "frozen rate",
  ).toBe("altered");
  await setSurcharge(business, company, owner, { ...rule, bps: 3000 });
  const audit = await admin.query(
    `select c.body from weft.audit_facts f
      join weft.audit_content c on c.company_id=f.company_id and c.fact_id=f.id
      where f.company_id=$1 and f.target_id=$2 and f.action_id='core.catalog.surcharge_set'
        and f.outcome='succeeded'`,
    [company, list],
  );
  expect(audit.rows).toContainEqual({
    body: { previous: ["shelves", "Shelves", "2000", "Shelves", "3000"] },
  });
  expect(await outcome(add(quote, data, { seen: shown }))).toBe("summary_changed");
  await discountQuoteLine(business, company, seller, quote, {
    id,
    seen: { bps: 0, minor: null },
    minor: 500n,
  });
  expect(await readQuoteLinePrices(business, company, seller, quote)).toMatchObject({
    [id]: { surchargeBps: 2000, currentBps: 3000 },
  });
  const copy = await revise(quote, "copy");
  expect(await stored(copy)).toMatchObject([{ unit: 24000, data }]);
  await accept(copy);
  await createOrder(business, company, seller, copy);
  for (const item of (await listShareFreeTexts(business, company, owner, copy))?.texts ?? [])
    await decideShareText(business, company, owner, copy, { hash: item.hash, choice: "include" });
  const shared = await previewQuoteShareDocument(business, company, owner, copy);
  expect(JSON.stringify(shared)).toContain("misura fuori serie 77");
  expect((await readOrder(business, company, seller, copy))?.document?.lines[0]?.body).toContain(
    "misura fuori serie 77",
  );
});

it("rounds a custom size once before discounts and keeps the actual size on the order", async () => {
  const rule = { priceListId: list, group: "tables", name: "Tables", bps: 5000 };
  await setSurcharge(business, company, owner, rule);
  const quote = await draft();
  const priceId = await priced("Table", 10001n);
  const custom = { group: "tables", size: "93 × 72 cm", language: "en" } as const;
  const input = {
    kind: "vendite.product",
    priceId,
    body: "Table",
    quantity: 2,
    category: "standard",
    custom,
  };
  const save = (size: string) =>
    addQuoteLine(business, company, seller, quote, { ...input, custom: { ...custom, size } });
  for (const size of ["", "  ", "\u200b"]) expect(await outcome(save(size))).toBe("size_required");
  const tooMuch = await priced("Large table", 999_999_999_999n);
  expect(
    await outcome(
      addQuoteLine(business, company, seller, quote, {
        ...input,
        priceId: tooMuch,
        quantity: 1,
      }),
    ),
  ).toBe("price_overflow");
  const id = await addQuoteLine(business, company, seller, quote, { ...input, discountBps: 1000 });
  const body = "Table · custom size 93 × 72 cm";
  expect(await stored(quote), "half cent").toMatchObject([{ unit: 15002, body }]);
  expect((await readQuoteDocument(business, company, seller, quote))?.totals?.payableMinor).toBe(
    27004n,
  );
  await priceQuoteLine(business, company, seller, quote, {
    id,
    seenMinor: "15002",
    own: { minor: 100n },
  });
  await setSurcharge(business, company, owner, { ...rule, bps: 2000 });
  const last = (await readRecordHistory(business, company, seller, "quote", quote, null))?.rows[0];
  expect(last?.canUndo).toBe(true);
  await undoHistory(business, company, seller, "quote", quote, last?.id ?? "");
  expect(await stored(quote)).toMatchObject([{ unit: 15002, body }]);
  await accept(quote);
  const order = await createOrder(business, company, seller, quote);
  const next = await reviseOrder(business, company, seller, quote, order, {
    ...input,
    discountMinor: 100n,
  });
  const document = (await readOrder(business, company, seller, quote, next))?.document;
  expect(document?.lines).toMatchObject([
    { body, money: { unitMinor: "15002" } },
    { body, money: { unitMinor: "12001", grossMinor: "23902" } },
  ]);
  expect(JSON.stringify(document?.lines)).not.toMatch(/surcharge|baseMinor/i);
});

it("saves a checked line with the text of the card and the price of the list", async () => {
  const quote = await draft();
  await add(quote, shelf("oak", 80, whole("oil")));
  await add(
    quote,
    shelf("pine", 100, [
      { part: "right", finish: "raw" },
      { part: "left", finish: "paint", colour: "white" },
    ]),
    { language: "en", quantity: 2 },
  );
  await plain(quote);
  const [first, second, third] = await stored(quote);
  expect(first).toMatchObject({
    body: "Mensola Rovere 80 cm; Intera: Olio",
    unit: 20_000,
    price_id: price("oak 80").id,
    data: shelf("oak", 80, whole("oil")),
  });
  // The parts follow the card, whatever the order of the proposal.
  expect(second).toMatchObject({
    body: "Shelf Pine 100 cm; Left: Paint · White; Right: Raw",
    unit: 10_000,
  });
  expect(third).toMatchObject({ body: "Consegna", data: null });
  expect(await outcome(accept(quote))).toBe("saved");
  expect(await status(quote)).toBe("accepted");
});

it("keeps the list price on a line that a plugin checks", async () => {
  const quote = await draft();
  const id = await add(quote, shelf("oak", 80, whole("raw")));
  const own = { minor: 15_000n };
  const set = (line: string, seenMinor: string) =>
    priceQuoteLine(business, company, seller, quote, { id: line, seenMinor, own });
  expect(await outcome(set(id, "20000")), "checked").toBe("list_price 1");
  expect(await readQuoteLinePrices(business, company, seller, quote), "the page says why").toEqual({
    [id]: { list: null, own: false, checked: true },
  });
  // The table keeps it too, whoever writes there.
  expect(
    await outcome(admin.query("update weft.quote_lines set list_minor=1 where id=$1", [id])),
    "table",
  ).toBe("error");
  // An ordinary line of the same quote takes a price.
  const delivery = await plain(quote);
  expect(await outcome(set(delivery, "3000")), "ordinary").toBe("saved");
});

it("takes a discount in the currency on a checked line, and checks the line again", async () => {
  const quote = await draft();
  const id = await add(quote, shelf("oak", 80, whole("raw")));
  const less = (minor: bigint, was: string | null = null) =>
    discountQuoteLine(business, company, seller, quote, {
      id,
      seen: { bps: 0, minor: was },
      minor,
    });
  expect(await outcome(less(5_000n)), "discount").toBe("saved");
  expect(await stored(quote), "the price and the text stay").toMatchObject([
    { unit: 20_000, price_id: price("oak 80").id, body: "Mensola Rovere 80 cm; Intera: Grezza" },
  ]);
  const paid = async () =>
    (await readQuoteDocument(business, company, seller, quote))?.totals?.payableMinor;
  expect(await paid()).toBe(15_000n);
  // The card changed after the line was written: the same guard answers here.
  const gone = { when: { finish: { in: ["raw"] } }, is: "withdrawn" };
  await rules(changed((r) => void r.rows.push(gone as Rules["rows"][number])));
  try {
    expect(await outcome(less(6_000n, "5000")), "withdrawn").toBe("withdrawn 1 Whole");
  } finally {
    await rules(RULES);
  }
  expect(await paid(), "nothing saved").toBe(15_000n);
  expect(await outcome(less(6_000n, "5000")), "allowed again").toBe("saved");
  // The row guard leaves the exact copies of a revision alone: a new discount checks them too.
  const next = await revise(quote, "revision");
  const copy = (await stored(next))[0]?.id;
  const again = () =>
    discountQuoteLine(business, company, seller, next, {
      id: copy,
      seen: { bps: 0, minor: "6000" },
      minor: 7_000n,
    });
  await rules(changed((r) => void r.rows.push(gone as Rules["rows"][number])));
  try {
    expect(await outcome(again()), "copy").toBe("withdrawn 1 Whole");
  } finally {
    await rules(RULES);
  }
  expect(await outcome(again()), "copy allowed again").toBe("saved");
});

it("refuses a line that is not allowed and says why", async () => {
  const quote = await draft();
  const halves = (left: Part, right: Part = { finish: "raw" }) => [
    { part: "left", ...left },
    { part: "right", ...right },
  ];
  const cases: [string, unknown][] = [
    ["combination Whole", shelf("pine", 80, whole("oil"))],
    ["combination Right", shelf("pine", 100, halves({ finish: "raw" }, { finish: "oil" }))],
    ["combination Whole", shelf("oak", 80, whole("raw", { colour: "white" }))],
    ["withdrawn Whole", shelf("pine", 80, whole("paint", { colour: "red" }))],
    ["withdrawn Whole", shelf("pine", 80, whole("raw", { colour: "red" }))],
    ["incomplete Whole Colour", shelf("oak", 80, whole("paint"))],
    ["incomplete Whole Finish", shelf("oak", 80, [{ part: "whole" }])],
    ["incomplete Width", { model: "oak", parts: whole("raw") }],
    ["value Model", shelf("ash", 80, whole("raw"))],
    ["value Width", shelf("oak", 121, whole("raw"))],
    ["value Width", { ...shelf("oak", 80, whole("raw")), width: "80" }],
    ["value Width", shelf("oak", 80.5, whole("raw"))],
    ["value Whole Finish", shelf("oak", 80, whole("gold"))],
    ["parts", shelf("oak", 80, halves({ finish: "raw" }))],
    ["parts", shelf("oak", 100, whole("raw"))],
    [
      "parts",
      shelf("oak", 100, [
        { part: "left", finish: "raw" },
        { part: "left", finish: "raw" },
      ]),
    ],
    ["parts", shelf("oak", 80, [...whole("raw"), ...whole("raw")])],
    ["parts", { ...shelf("oak", 80, []), parts: "whole" }],
    ["parts", { ...shelf("oak", 80, []), parts: ["whole"] }],
    ["field", { model: "oak", width: 80 }],
    ["field", { ...shelf("oak", 80, whole("raw")), price: 100 }],
    ["field", { ...shelf("oak", 80, whole("raw")), discount: 10 }],
    ["field Whole", shelf("oak", 80, whole("raw", { note: "free text" }))],
    ["price_missing", shelf("oak", 81, whole("raw"))],
  ];
  for (const [why, data] of cases)
    expect(await outcome(add(quote, data)), JSON.stringify(data)).toBe(why);
  expect(
    await outcome(add(quote, shelf("oak", 80, whole("raw")), { change: { amountMinor: "19999" } })),
    "another price",
  ).toBe("summary_changed");
  expect(await stored(quote)).toEqual([]);
});

it("keeps an open line in a draft that nobody can accept, sign or send", async () => {
  const quote = await draft();
  await plain(quote);
  const line = await add(quote, shelf("oak", 80, whole("later")));
  expect((await text(quote))?.[1]).toBe("Mensola Rovere 80 cm; Intera: Da scegliere");
  expect(await outcome(accept(quote)), "accept").toBe("open 2 Whole");
  const early = asViewer(business, company, seller, (client) =>
    client.query("select weft.quote_can_accept($1)", [quote]),
  ).then(
    () => "may accept",
    (error: pg.DatabaseError) => error.code,
  );
  expect(await early, "before the upload").toBe("P3941");
  expect((await signatureOptions(business, company, seller, quote))?.problem, "sign").toBe("lines");
  const share = () =>
    asViewer(business, company, seller, async (client) => {
      await client.query("select weft.quote_share_source($1)", [quote]);
    }).then(
      () => "sent",
      (error: pg.DatabaseError) => error.detail,
    );
  expect(await share(), "send").toContain('"problem": "open"');
  // Whatever function moves the quote, the row itself refuses.
  expect(
    await direct("update weft.quotes set status='accepted' where id=$1", [quote]),
    "status",
  ).toBe("open");
  // The open line can be copied, and it still blocks the revision.
  const next = await reviseQuote(business, company, seller, quote);
  expect(await outcome(accept(next)), "revision").toBe("open 2 Whole");
  const copied = (await stored(next))[1];
  await removeQuoteLine(business, company, seller, next, copied?.id);
  expect(line).not.toBe(copied?.id);
  expect(await outcome(accept(next)), "removed").toBe("saved");
});

/** A quote for the supplier with one checked line, and what its page needs to send it. */
async function supplierQuote(data: unknown, signed = false) {
  const quote = await createQuote(business, company, owner, contact, "Fornitore");
  await add(quote, data, {}, owner);
  if (signed) await accept(quote, owner);
  for (const item of (await listShareFreeTexts(business, company, owner, quote))?.texts ?? [])
    await decideShareText(business, company, owner, quote, { hash: item.hash, choice: "include" });
  const { revision, hash: shown } = await previewQuoteShareDocument(
    business,
    company,
    owner,
    quote,
  );
  const issue = () => issueQuoteShare(business, company, owner, quote, { revision, hash: shown });
  const opens = async (link: string) => {
    const url = new URL(link, "https://weft.example.test");
    const file = url.searchParams.get("file") ?? "";
    return (
      (await openShareDownload(business, company, file, url.hash.slice(1), randomUUID())) !==
      undefined
    );
  };
  return { quote, issue, opens };
}

it("closes the supplier link of a draft whose line is no longer allowed", async () => {
  const { quote, issue, opens } = await supplierQuote(shelf("oak", 80, whole("oil")));
  const { url } = await issue();
  expect(await opens(url), "allowed").toBe(true);
  await rules(changed((r) => r.rows.splice(1, 1)));
  expect(await opens(url), "link").toBe(false);
  const raw = asViewer(business, company, owner, (client) =>
    client.query("select weft.quote_share_source($1)", [quote]),
  ).then(
    () => "sent",
    (error: pg.DatabaseError) => error.code,
  );
  expect(await raw, "source").toBe("P3941");
  expect(await outcome(issue()), "issue").toBe("combination 1 Whole");
});

it("keeps the old supplier link when the plugin stops while the new file is made", async () => {
  const { quote, issue, opens } = await supplierQuote(shelf("oak", 80, whole("oil")));
  const { url } = await issue();
  const links = async () =>
    (
      await admin.query(
        "select s.id,s.revoked_at,s.expires_at,a.link_hash from weft.quote_shares s join weft.private_assets a on a.id=s.asset_id where s.quote_id=$1",
        [quote],
      )
    ).rows;
  const before = await links();
  // The last question to the barrier comes after the file is made and before the link is issued.
  let asked = 0;
  barrier.mockImplementation(async () => {
    asked++;
    if (asked === 2)
      await admin.query("update weft.plugins set state='disabled' where plugin_id=$1", [PLUGIN]);
    return "barrier_ready";
  });
  const answer = await outcome(issue());
  barrier.mockResolvedValue("barrier_ready");
  expect(answer, "issued").toBe("plugin_off 1");
  expect(await links(), "links").toEqual(before);
  await admin.query("update weft.plugins set state='enabled' where plugin_id=$1", [PLUGIN]);
  expect(await opens(url), "old link").toBe(true);
});

it("says that the plugin is off, damaged or changed, and never blocks other quotes", async () => {
  const mixed = await draft();
  await add(mixed, shelf("oak", 80, whole("raw")));
  const other = await draft("Altro");
  await plain(other);
  const states: [string, string][] = [
    ["plugin_off", "state='disabled'"],
    ["plugin_off", "state='uninstalled_retained',retain_until=now()+interval '9 days'"],
    ["plugin_damaged", "integrity_failed=true"],
    ["plugin_damaged", 'manifest=manifest||\'{"version":"9.0.0"}\''],
  ];
  for (const [why, change] of states) {
    await admin.query(`update weft.plugins set ${change} where plugin_id=$1`, [PLUGIN]);
    expect(await outcome(add(mixed, shelf("oak", 80, whole("raw")))), change).toBe(why);
    expect(await outcome(accept(mixed)), `accept ${change}`).toBe(`${why} 1`);
    expect(await outcome(reviseQuote(business, company, seller, mixed)), `revise ${change}`).toBe(
      `${why} 1`,
    );
    // A quote without checked lines goes through every step.
    const quote = await draft(change.slice(0, 40));
    await plain(quote);
    await plain(quote, null, "vendite.note");
    const next = await revise(quote, `other ${change}`);
    expect(await outcome(accept(next)), `other ${change}`).toBe("saved");
    // Removing the line and cancelling the quote are always possible.
    const held = await draft("Da togliere");
    await admin.query(
      "update weft.plugins set state='enabled',integrity_failed=false,retain_until=null,manifest=$2 where plugin_id=$1",
      [PLUGIN, JSON.stringify(card("1.0.0"))],
    );
    const line = await add(held, shelf("oak", 80, whole("raw")));
    const cancelled = await draft("Da annullare");
    await add(cancelled, shelf("oak", 80, whole("raw")));
    await admin.query(`update weft.plugins set ${change} where plugin_id=$1`, [PLUGIN]);
    expect(
      await outcome(removeQuoteLine(business, company, seller, held, line)),
      `remove ${change}`,
    ).toBe("saved");
    expect(
      await outcome(cancelQuote(business, company, seller, cancelled)),
      `cancel ${change}`,
    ).toBe("saved");
    await admin.query(
      "update weft.plugins set state='enabled',integrity_failed=false,retain_until=null,manifest=$2 where plugin_id=$1",
      [PLUGIN, JSON.stringify(card("1.0.0"))],
    );
  }
  await rules(null);
  expect(await outcome(accept(mixed)), "kind gone").toBe("plugin_changed 1");
  expect(await outcome(accept(other)), "other quote").toBe("saved");
});

it("lets no other writer save a checked line or use its price", async () => {
  const quote = await draft();
  await add(quote, shelf("oak", 80, whole("raw")));
  const [line] = await stored(quote);
  const oak = price("oak 80").id;
  // The form for a line written by hand, with the kind, with the price and with both.
  expect(await outcome(plain(quote, oak, KIND)), "hand kind").toBe("proposal 2");
  expect(await outcome(plain(quote, oak)), "hand price").toBe("proposal 2");
  expect(await outcome(plain(quote, common, KIND)), "hand other price").toBe("proposal 2");
  const kinds = await listQuoteLineKinds(business, company, seller);
  expect(
    kinds?.map((kind) => kind.key),
    "form",
  ).not.toContain(KIND);
  // An order amended by hand.
  const accepted = await draft("Ordine");
  await add(accepted, shelf("oak", 80, whole("raw")));
  await accept(accepted);
  const order = await createOrder(business, company, seller, accepted);
  const amend = (kind: string, priceId: string) =>
    outcome(
      reviseOrder(business, company, seller, accepted, order, {
        kind,
        priceId,
        category: "standard",
        body: "Mensola",
        quantity: 1,
      }),
    );
  expect(await amend(KIND, common), "order kind").toBe("order");
  expect(await amend("vendite.product", oak), "order price").toBe("order");
  expect(await amend("vendite.product", common), "order other").toBe("saved");
  // Direct SQL with the role of the app reaches no table and no inner function.
  for (const sql of [
    "update weft.quote_lines set body='x'",
    "insert into weft.quote_lines(company_id) values (gen_random_uuid())",
    "update weft.prices set withdrawn_at=null",
    "update weft.quote_line_kinds set checked=false",
    `select weft.quote_line_add_base(gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),'${KIND}',null,'x',1,null,0)`,
    `select weft.line_check('{}','{}')`,
    "update weft.quote_lines set checked=false",
  ])
    expect(
      await asViewer(business, company, seller, (client) => client.query(sql)).then(
        () => "done",
        (error: pg.DatabaseError) => error.code,
      ),
      sql,
    ).toBe("42501");
  // The owner of the tables meets the same rule at the end of the transaction.
  const change = (set: string, ...values: unknown[]) =>
    direct(`update weft.quote_lines set ${set} where id=$1`, [line?.id, ...values]);
  expect(await change("body='Mensola Rovere 80 cm; Intera: Olio'"), "text").toBe("altered");
  expect(await change("unit_minor=1"), "amount").toBe("altered");
  expect(await change("price_id=$2", price("oak 100").id), "price").toBe("article");
  expect(await change("data=null"), "no data").toBe("proposal");
  expect(await change("data=null,checked=false"), "no class").toBe("proposal");
  expect(await change("checked=false"), "class").toBe("saved");
  expect(await change("kind='vendite.product',data=null"), "kind").toBe("proposal");
  expect(await change("data=jsonb_set(data,'{parts,0,finish}','\"oil\"')"), "data").toBe("altered");
  expect(await change("data=jsonb_set(data,'{parts,0,finish}','\"gold\"')"), "value").toBe("value");
  expect(await change("quantity=2"), "allowed").toBe("saved");
  // A session with no company, or with another one, meets the rule of the company of the line.
  const late = (kind: string) =>
    direct(
      `insert into weft.quote_lines(company_id,id,quote_id,position,kind,body,quantity)
      select company_id,gen_random_uuid(),quote_id,90,$2,'Tardi',1 from weft.quote_lines where id=$1`,
      [line?.id, kind],
    );
  try {
    for (const session of ["", randomUUID()]) {
      await admin.query("select set_config('weft.company_id',$1,false)", [session]);
      expect(await late(KIND), "outside").toBe("proposal");
      expect(await late("vendite.note"), "outside plain").toBe("saved");
    }
  } finally {
    await admin.query("select set_config('weft.company_id',$1,false)", [company]);
  }
});

it("saves only a line equal in every part to the summary made before the save", async () => {
  const data = shelf("oak", 75, whole("raw"));
  const two = { quantity: 2, discountBps: 1_000 };
  const amounts = async (quote: string) =>
    (
      await admin.query(
        `select unit_minor::int unit,vat_included,category,rate_bps rate,quantity,discount_bps discount,
            net_minor::int net,vat_minor::int vat,gross_minor::int gross
          from weft.quote_lines where quote_id=$1 order by position`,
        [quote],
      )
    ).rows;
  const id = await priced("oak 75", 20_000n, { model: "oak", width: 75 });
  const same = await priced("oak 75 plain", 20_000n);
  const quote = await draft("Riassunto");
  const shown = await preview(quote, data, two);
  expect(shown).toEqual({
    priceId: id,
    listId: list,
    amountMinor: "20000",
    currency: "EUR",
    vatIncluded: true,
    category: "standard",
    rateBps: 2_200,
    quantity: 2,
    discountBps: 1_000,
    quoteDiscountBps: 0,
    text: "Mensola Rovere 75 cm; Intera: Grezza",
    netMinor: "29508",
    vatMinor: "6492",
    grossMinor: "36000",
  });
  expect(await stored(quote), "a summary saves nothing").toEqual([]);
  const refused = async (work: Promise<unknown>) => {
    const error = await work.then(
      () => "saved",
      (caught: unknown) => caught,
    );
    return error instanceof QuoteLineRefusedError ? [error.problem, error.summary] : error;
  };
  // Any part that is not the one of now stops the save, and so does a part missing or added.
  const other: LineSummary = {
    priceId: price("oak 80").id,
    listId: randomUUID(),
    amountMinor: "19999",
    currency: "USD",
    vatIncluded: false,
    category: "reduced",
    rateBps: 1_000,
    quantity: 3,
    discountBps: 0,
    quoteDiscountBps: 500,
    text: "Mensola Rovere 75 cm; Intera: Olio",
    netMinor: "29509",
    vatMinor: "6491",
    grossMinor: "36001",
  };
  expect(Object.keys(other).sort()).toEqual(Object.keys(shown).sort());
  for (const key of Object.keys(other) as (keyof LineSummary)[]) {
    const { [key]: _, ...missing } = shown;
    for (const seen of [{ ...shown, [key]: other[key] }, missing as LineSummary])
      expect(await refused(add(quote, data, { ...two, seen })), key).toEqual([
        "summary_changed",
        shown,
      ]);
  }
  const more = { ...shown, note: "x" } as LineSummary;
  expect(await refused(add(quote, data, { ...two, seen: more })), "added").toEqual([
    "summary_changed",
    shown,
  ]);
  // The same summary with another request: each part of the request is in the summary.
  const lower = (
    await admin.query<{ id: string; rate: number }>(
      `select c->>'id' id,(c->>'rate_bps')::int rate from weft.quotes q, jsonb_array_elements(q.tax_snapshot->'categories') c
        where q.id=$1 and c->>'rate_bps'<>'2200' limit 1`,
      [quote],
    )
  ).rows[0]!;
  const requests: [string, Partial<CheckedLineInput>, Partial<LineSummary>][] = [
    ["pieces", { quantity: 3 }, { quantity: 3, grossMinor: "54000" }],
    ["line discount", { discountBps: 0 }, { discountBps: 0, grossMinor: "40000" }],
    ["both", { quantity: 3, discountBps: 0 }, { quantity: 3, grossMinor: "60000" }],
    ["tax", { category: lower.id }, { category: lower.id, rateBps: lower.rate }],
    ["language", { language: "en" }, { text: "Shelf Oak 75 cm; Whole: Raw" }],
  ];
  for (const [name, change, now] of requests)
    expect(await refused(add(quote, data, { ...two, ...change, seen: shown })), name).toMatchObject(
      ["summary_changed", now],
    );
  expect(
    await refused(add(quote, shelf("oak", 75, whole("oil")), { ...two, seen: shown })),
    "article",
  ).toMatchObject(["summary_changed", { text: other.text }]);
  expect(await stored(quote), "nothing saved").toEqual([]);
  // The line holds the amounts of the summary, and they are those of an ordinary line.
  const ordinary = (target: string) =>
    addQuoteLine(business, company, seller, target, {
      kind: "vendite.product",
      priceId: same,
      category: "standard",
      body: "Uguale",
      ...two,
    });
  await add(quote, data, { ...two, seen: shown });
  await ordinary(quote);
  const line = {
    unit: 20_000,
    vat_included: true,
    category: "standard",
    rate: 2_200,
    quantity: 2,
    discount: 1_000,
    net: 29_508,
    vat: 6_492,
    gross: 36_000,
  };
  expect(await amounts(quote), "saved").toEqual([line, line]);
  // A saved line is not edited. Another quantity is a new line, with a summary of its own.
  const [first] = await stored(quote);
  await removeQuoteLine(business, company, seller, quote, first.id);
  expect(await refused(add(quote, data, { ...two, quantity: 3, seen: shown })), "again").toEqual([
    "summary_changed",
    await preview(quote, data, { ...two, quantity: 3 }),
  ]);
  // The discount of the quote is in the line, or under the other rule only in the summary.
  await changeQuoteRule(business, company, owner, "after_tax");
  const after = await draft("Sconto dopo", 500);
  await changeQuoteRule(business, company, owner, "before_tax");
  expect(await preview(after, data, two), "after tax").toEqual({ ...shown, quoteDiscountBps: 500 });
  const reduced = await draft("Sconto", 500);
  const less = await preview(reduced, data, two);
  expect(less, "before tax").toMatchObject({
    quoteDiscountBps: 500,
    netMinor: "28033",
    grossMinor: "34200",
  });
  expect(await refused(add(reduced, data, { ...two, seen: shown })), "quote discount").toEqual([
    "summary_changed",
    less,
  ]);
  await add(reduced, data, { ...two, seen: less });
  await ordinary(reduced);
  const [checked, plainLine] = await amounts(reduced);
  expect(checked, "with a quote discount").toEqual(plainLine);
  // The same amount on a list without VAT is another total: it needs a new summary.
  await withdrawPrice(business, company, owner, id, await seen(id));
  const listId = await createPriceList(business, company, owner, "Netto", "EUR", false);
  const priceId = await priced("oak 75 net", 20_000n, { model: "oak", width: 75 }, listId);
  const net = {
    ...shown,
    listId,
    priceId,
    vatIncluded: false,
    netMinor: "36000",
    vatMinor: "7920",
    grossMinor: "43920",
  };
  const later = await draft("Da rivedere");
  expect(await refused(add(later, data, { ...two, seen: shown })), "net list").toEqual([
    "summary_changed",
    net,
  ]);
  expect(await stored(later), "nothing saved").toEqual([]);
  await add(later, data, { ...two, seen: net });
  expect(await amounts(later)).toMatchObject([{ net: 36_000, vat: 7_920, gross: 43_920 }]);
});

it("shows a summary only to a person who may add the line", async () => {
  const quote = await draft("Riservato");
  const data = shelf("oak", 80, whole("raw"));
  const clerk = await createPerson(
    business,
    company,
    owner,
    { name: "Piero", email: "piero@example.test" },
    hash,
  );
  expect(await outcome(preview(quote, data, {}, await actor(clerk))), "no role").toBe(
    "QuoteDeniedError",
  );
  expect(await outcome(preview(randomUUID(), data)), "no quote").toBe("QuoteDeniedError");
  expect(await outcome(preview(quote, data, { category: "none" })), "category").toBe(
    "QuoteInputError",
  );
  expect(await outcome(preview(quote, shelf("pine", 80, whole("oil")))), "rules").toBe(
    "combination Whole",
  );
});

it("gives one answer on every way when the plugin changes the article of a draft", async () => {
  const vault = process.env.WEFT_VAULT_KEY;
  process.env.WEFT_VAULT_KEY = randomBytes(32).toString("hex");
  try {
    const settings = { business, companyId: company, actor: owner };
    expect((await installOfficialPlugin(business, company, owner, SMS_ID)).answer).toBe(
      "installed",
    );
    await saveSmsSettings(settings, {
      provider: "seven",
      apiKey: "simulated-api-key-123456",
      webhookSecret: "simulated-webhook-secret-123456",
      allowedCountries: ["IT"],
      dailySpendCapCents: 10_000,
      estimatedCostCents: 10,
      maxPerActorHour: 200,
      maxPerPhoneHour: 20,
      maxPerPhoneDay: 50,
      maxPerActorDay: 500,
      maxPerSiteHour: 200,
      maxPerCompanyHour: 200,
      phoneCooldownSeconds: 0,
      codeTtlSeconds: 300,
      maxCodeAttempts: 3,
    });
    await saveSmsTemplate(settings, {
      key: "quote_signature",
      kind: "verification_code",
      body: "Codice per firmare il preventivo: {{code}}.",
    });
    const channel = (
      await admin.query(
        "insert into weft.contact_channels(company_id,contact_id,kind,value) values ($1,$2,'phone','+39 340 111 2233') returning id",
        [company, contact],
      )
    ).rows[0].id;
    let code = "";
    const transport = async (request: { body: string }) => {
      code = JSON.parse(request.body).text.match(/\b([0-9]{6})\b/)[1];
      return {
        status: 200,
        body: JSON.stringify({
          success: "100",
          total_price: 0.08,
          messages: [{ id: `sim-${randomUUID()}`, parts: 1, price: 0.08, success: true }],
        }),
      };
    };
    const start = (quote: string) =>
      startQuoteSignature(business, company, seller, {
        quote,
        signer: contact,
        phone: channel,
        locale: "it",
        adultConfirmed: true,
      });
    const quote = await draft("Articolo");
    await add(quote, shelf("oak", 80, whole("raw")));
    const same = await draft("Stesso articolo");
    await add(same, shelf("oak", 80, whole("raw")));
    const { token } = await start(quote);
    expect(await openSignature(business, company, token), "tablet").toMatchObject({
      state: "open",
    });
    await sendSignatureCode(business, company, token, transport as never);
    // The order of the fields is not the article. Another set of fields is another article.
    await rules(changed((r) => r.item.reverse()));
    await revise(same, "same article");
    await rules(changed((r) => (r.item = ["model"])));
    const next = async (work: Promise<unknown>) => (await outcome(work)).replace(/ 1$/, "");
    expect(await next(reviseQuote(business, company, seller, quote)), "revision").toBe("article");
    expect(await next(accept(quote)), "paper").toBe("article");
    expect((await signatureOptions(business, company, seller, quote))?.problem, "options").toBe(
      "lines",
    );
    expect(await next(start(quote)), "start").toBe("SignatureUnavailableError");
    const verified = await confirmSignature(business, company, token, code);
    expect(verified, "code").toMatchObject({ ok: false, reason: "lines" });
    expect(await openSignature(business, company, token), "screen").not.toMatchObject({
      state: "open",
    });
    expect(
      await direct("update weft.quotes set status='accepted' where id=$1", [quote]),
      "row",
    ).toBe("article");
    expect(await status(quote)).toBe("draft");
    // Back to the article of the line: the same draft goes through, at its saved amount.
    await rules(RULES);
    expect(await outcome(accept(quote)), "allowed again").toBe("saved");
  } finally {
    if (vault === undefined) delete process.env.WEFT_VAULT_KEY;
    else process.env.WEFT_VAULT_KEY = vault;
  }
  // Only paper and the code accept a quote, and no assistant holds a way to do it or to revise.
  const { rows } = await admin.query(
    `select p.proname,has_function_privilege('weft_assistant',p.oid,'execute') assistant from pg_proc p
      where p.pronamespace='weft'::regnamespace and (p.proname='quote_revise'
        or p.prosrc ~* 'update\\s+weft\\.quotes\\M[^;]*status\\s*=\\s*''accepted''') order by 1`,
  );
  expect(rows).toEqual(
    ["quote_accept", "quote_revise", "quote_sign"].map((proname) => ({
      proname,
      assistant: false,
    })),
  );
});

it("never judges a free line by a kind that is declared later", async () => {
  const old = "carpentry.later";
  const id = "com.example.later";
  // One draft for each state of the plugin, written before the kind exists.
  const drafts = new Map<string, string>();
  for (const state of ["enabled", "disabled"]) {
    const quote = await draft(state);
    await plain(quote, null, old);
    await plain(quote);
    drafts.set(state, quote);
  }
  expect(await install(card("1.0.0", RULES, id, old))).toEqual({ answer: "installed" });
  for (const [state, quote] of drafts) {
    await admin.query("update weft.plugins set state=$2 where plugin_id=$1", [id, state]);
    const next = await revise(quote, `copy ${state}`);
    const [copy, second] = await stored(next);
    expect(copy, state).toMatchObject({ kind: old, checked: false, data: null });
    // No new free line of that kind: by hand, in the place of the old one, or by direct SQL.
    const hand = (priceId: string | null) => outcome(plain(next, priceId, old));
    expect(await hand(common), `price ${state}`).toBe("proposal 3");
    expect(await hand(null), `text ${state}`).toBe("QuoteInputError");
    const set = "update weft.quote_lines set kind=$2,price_id=null where id=$1";
    const other = await draft("Altro tipo");
    await plain(other, null, "carpentry.other");
    const [free] = await stored(other);
    expect(await direct(set, [free.id, old]), `kind ${state}`).toBe("proposal");
    const insert = `insert into weft.quote_lines(company_id,id,quote_id,position,kind,body,quantity,checked)
      values ($1,gen_random_uuid(),$2,9,$3,'Libera',1,false)`;
    expect(await direct(insert, [company, next, old]), `insert ${state}`).toBe("proposal");
    // Nothing else changes for the quote that holds the old line.
    await removeQuoteLine(business, company, seller, next, second.id);
    expect(await outcome(plain(next)), `ordinary ${state}`).toBe("saved");
    expect(await outcome(accept(next)), `accept ${state}`).toBe("saved");
  }
});

it("writes, saves and compares a text in one form", async () => {
  for (const text of ["a", " a", "a ", "  a  b  ", "\u00a0a\u00a0", "a\u3000"])
    expect(
      (await admin.query("select weft.quote_line_text($1) t", [text])).rows[0].t,
      JSON.stringify(text),
    ).toBe(lineText(text));
  await rules(
    changed((r) => {
      r.text = both("  Mensola {model} {width} cm", " Shelf {model} {width} cm ");
      r.parts.fields[0]!.values.raw = both(" Grezza ", "Raw  ");
    }),
  );
  const quote = await draft("Spazi");
  expect(await outcome(add(quote, shelf("pine", 80, whole("raw")))), "it").toBe("saved");
  expect(await outcome(add(quote, shelf("pine", 80, whole("raw")), { language: "en" })), "en").toBe(
    "saved",
  );
  expect(await text(quote)).toEqual([
    "Mensola Pino 80 cm; Intera:  Grezza",
    "Shelf Pine 80 cm ; Whole: Raw",
  ]);
  expect(await outcome(accept(await revise(quote, "copy"))), "accept").toBe("saved");
});

it("saves the longest text a signed card can write and refuses a card that writes a longer one", async () => {
  const names = (text: string) => both(text.repeat(40));
  /** Three parts with the longest names: the whole text has 500 characters, plus `extra`. */
  const sized = (extra: number, before = "", after = "") =>
    changed((r) => {
      const head = `🪵${"T".repeat(72 + extra - after.length)}`;
      r.text = both(`${before}${head}{model} {width} cm${after}`);
      r.fields[0]!.values!.oak = names("M");
      r.fields[1]!.max = 99;
      r.parts.names = { whole: names("W"), left: names("L"), right: names("R") };
      r.parts.fields[0]!.values.paint = names("F");
      r.parts.fields[1]!.values.white = names("C");
      r.parts.layouts = [
        { parts: ["whole", "left", "right"], when: { width: { min: 60, max: 99 } } },
      ];
    });
  const inspected = (check: unknown) => {
    const files = {
      "manifest.json": JSON.stringify(card("1.0.1", check)),
      "schemas/shelf.json": "{}",
    };
    const keys = {
      publisherPrivateKey: publisher.privateKey,
      reviewerPrivateKey: reviewer.privateKey,
    };
    try {
      const signed = createPrivatePluginPackage({ companyId: company, files, ...keys });
      return inspectPrivatePluginPackage(JSON.stringify(signed), company, trust, "en").ok;
    } catch {
      return false;
    }
  };
  const longest = shelf(
    "oak",
    80,
    ["whole", "left", "right"].map((part) => ({ part, finish: "paint", colour: "white" })),
  );
  // Spaces at the two ends are not saved. Spaces before the first part are in the text.
  for (const [before, after] of [
    ["", ""],
    ["   ", ""],
    ["", "   "],
  ] as const) {
    const name = JSON.stringify([before, after]);
    expect(inspected(sized(0, before, after)), `500 ${name}`).toBe(true);
    expect(inspected(sized(1, before, after)), `501 ${name}`).toBe(false);
    await rules(sized(0, before, after));
    const quote = await draft("Lungo");
    expect(await outcome(add(quote, longest)), `save ${name}`).toBe("saved");
    const { rows } = await admin.query(
      "select char_length(body) n from weft.quote_lines where quote_id=$1",
      [quote],
    );
    expect(rows, name).toEqual([{ n: 500 }]);
  }
});

it("reads the card once for a quote, and never for ordinary lines", async () => {
  const ordinary = await draft("Ordinario");
  const checked = await draft("Controllato");
  for (let n = 0; n < 3; n++) {
    await plain(ordinary);
    await add(checked, shelf("oak", 80, whole("raw")));
  }
  /** Calls of the inner functions while this statement runs and its triggers fire. */
  const calls = async (sql: string, values: unknown[]) => {
    await admin.query("begin");
    try {
      await admin.query("set local track_functions='all'");
      await admin.query(sql, values);
      await admin.query("set constraints all immediate");
      const { rows } = await admin.query(
        `select f.name,coalesce(calls,0)::int n from unnest(array['line_rules','quote_line_class','quote_line_guard']) f(name)
          left join pg_stat_xact_user_functions s on s.schemaname='weft' and s.funcname=f.name`,
      );
      return Object.fromEntries(rows.map((row) => [row.name, row.n]));
    } finally {
      await admin.query("rollback");
    }
  };
  const copy = `insert into weft.quote_lines(company_id,id,quote_id,position,kind,price_id,body,quantity,unit_minor,
      vat_included,category,rate_bps,discount_bps,net_minor,vat_minor,gross_minor,data)
    select company_id,gen_random_uuid(),quote_id,position+10,kind,price_id,body,quantity,unit_minor,
      vat_included,category,rate_bps,discount_bps,net_minor,vat_minor,gross_minor,data
    from weft.quote_lines where quote_id=$1`;
  const judge = "select weft.quote_lines_problem($1)";
  expect(await calls(copy, [ordinary]), "ordinary lines").toEqual({
    line_rules: 0,
    quote_line_class: 3,
    quote_line_guard: 0,
  });
  expect(await calls(judge, [ordinary]), "ordinary quote").toMatchObject({ line_rules: 0 });
  expect(await calls(judge, [checked]), "checked quote").toMatchObject({ line_rules: 1 });
});

it("copies a line into a revision and checks it with the rules of that day", async () => {
  const quote = await draft();
  await add(quote, shelf("oak", 80, whole("oil")));
  await setPrice(
    business,
    company,
    owner,
    list,
    price("oak 80").variant,
    25_000n,
    await seen(price("oak 80").id),
  );
  const second = await revise(quote, "new price");
  expect(await stored(second), "copy").toMatchObject([
    { unit: 20_000, data: shelf("oak", 80, whole("oil")) },
  ]);
  // Labels may change: the text that was offered stays.
  await rules(
    changed((r) => {
      r.fields[0]!.values!.oak = both("Quercia", "Oak wood");
    }),
  );
  const third = await revise(second, "new labels");
  expect(await text(third), "text").toEqual(["Mensola Rovere 80 cm; Intera: Olio"]);
  await rules(changed((r) => r.rows.splice(1, 1)));
  expect(await outcome(reviseQuote(business, company, seller, third)), "revise").toBe(
    "combination 1 Whole",
  );
  expect(await outcome(accept(third)), "accept").toBe("combination 1 Whole");
  await setPrice(
    business,
    company,
    owner,
    list,
    price("oak 80").variant,
    20_000n,
    await seen(price("oak 80").id),
  );
});

it("withdraws a price without touching the quotes that hold it", async () => {
  await priced("oak 90", 20_000n, { model: "oak", width: 90 });
  const { id, variant } = price("oak 90");
  const data = shelf("oak", 90, whole("raw"));
  const [held, sold] = [await draft("Bozza"), await draft("Venduto")];
  await add(held, data);
  await add(sold, data);
  await accept(sold);
  expect(
    await outcome(withdrawPrice(business, company, seller, id, await seen(id))),
    "seller",
  ).toBe("CatalogDeniedError");
  await withdrawPrice(business, company, owner, id, await seen(id));
  expect((await listPrices(business, company, seller)).find((p) => p.id === id)).toMatchObject({
    withdrawn: true,
    line: { kind: KIND, item: { model: "oak", width: 90 } },
  });
  expect(await outcome(add(held, data)), "new line").toBe("price_withdrawn");
  const next = await revise(held, "withdrawn copy");
  expect(await outcome(accept(next)), "draft").toBe("saved");
  expect(await stored(next)).toMatchObject([{ unit: 20_000 }]);
  expect(await status(sold)).toBe("accepted");
  expect(
    (await readOrder(business, company, seller, sold))?.document ??
      (await createOrder(business, company, seller, sold)),
  ).toBeTruthy();
  // A withdrawn price of any other product takes no new line either.
  const ordinary = await draft("Ordinaria");
  await plain(ordinary);
  await withdrawPrice(business, company, owner, common, await seen(common));
  expect(await outcome(accept(await revise(ordinary, "ordinary copy"))), "ordinary").toBe("saved");
  const quote = await draft();
  expect(await outcome(plain(quote)), "other product").toBe("price_withdrawn 1");
  // Only who may withdraw puts it back on sale: a person who sets prices does not.
  const catalog = (operation: "read" | "update") =>
    ({ resource: "catalog", operation, fields: ["amount"], scope: "all" }) as const;
  const clerk = await createPerson(
    business,
    company,
    owner,
    { name: "Paolo", email: "paolo@example.test" },
    hash,
  );
  await setPersonRoles(business, company, owner, clerk, [
    await createCustomRole(business, company, owner, {
      name: "Listini",
      required: false,
      bundles: [catalog("update")],
    }),
  ]);
  const sets = async (name: string, amount: bigint) =>
    outcome(
      setPrice(
        business,
        company,
        await actor(clerk),
        list,
        price(name).variant,
        amount,
        await seen(price(name).id),
      ),
    );
  expect(await sets("pine 100", 10_000n), "clerk sets").toBe("saved");
  expect(await sets("Consegna", 3_000n), "clerk back").toBe("CatalogDeniedError");
  await setPrice(
    business,
    company,
    owner,
    list,
    price("Consegna").variant,
    3_000n,
    await seen(price("Consegna").id),
  );
  expect(await outcome(plain(quote)), "back").toBe("saved");
  await setPrice(business, company, owner, list, variant, 21_000n, await seen(id));
  expect(await outcome(add(quote, data)), "back on sale").toBe("saved");
  expect(await stored(quote)).toMatchObject([{ unit: 3_000 }, { unit: 21_000 }]);
});

it("links a price to one article once", async () => {
  const id = await priced("oak 70", 100n);
  const link = async (priceId: string, item: Record<string, string | number>, person = owner) =>
    outcome(linkPrice(business, company, person, priceId, KIND, item, await seen(priceId)));
  expect(await link(id, { model: "oak", width: 70 }, seller), "seller").toBe("CatalogDeniedError");
  for (const item of [
    { model: "oak" },
    { model: "oak", width: 500 },
    { model: "ash", width: 70 },
    { model: "oak", width: 70, finish: "raw" },
  ])
    expect(await link(id, item as never), JSON.stringify(item)).toBe("CatalogInputError");
  expect(await link(id, { model: "oak", width: 80 }), "taken").toBe("price_taken");
  expect(await link(id, { model: "oak", width: 70 })).toBe("saved");
  expect(await link(id, { model: "oak", width: 71 }), "again").toBe("CatalogInputError");
  // The withdrawn price of an article that has another one stays withdrawn.
  await withdrawPrice(business, company, owner, id, await seen(id));
  await priced("oak 70 bis", 200n, { model: "oak", width: 70 });
  expect(
    await outcome(
      setPrice(business, company, owner, list, price("oak 70").variant, 100n, await seen(id)),
    ),
    "two on sale",
  ).toBe("price_taken");
});

it("changes a price only while it is the one that the person saw", async () => {
  let made = 0;
  /** A change that waits for another one, which has already begun and is saved first. */
  const race = async (
    first: string,
    change: (id: string, variant: string, seen: CatalogPrice) => Promise<unknown>,
    start = "",
  ) => {
    const name = `race ${++made}`;
    const id = await priced(name, 10_000n);
    if (start) await admin.query(start, [id]);
    const before = await seen(id);
    const other = await db.connect("admin");
    try {
      await other.query("begin");
      await other.query("select weft.lock_team($1)", [company]);
      await other.query(first, [id]);
      const answer = outcome(change(id, price(name).variant, before));
      await expect
        .poll(async () => {
          const { rows } = await admin.query(
            "select count(*)::int n from pg_locks where locktype='advisory' and not granted and database=(select oid from pg_database where datname=current_database())",
          );
          return rows[0].n;
        })
        .toBe(1);
      await other.query("commit");
      return [await answer, await seen(id)] as const;
    } finally {
      await other.end();
    }
  };
  const dearer = "update weft.prices set amount_minor=12000 where id=$1";
  const gone = "update weft.prices set withdrawn_at=now() where id=$1";
  const back = "update weft.prices set withdrawn_at=null,amount_minor=12000 where id=$1";
  const tied = `update weft.prices set line_kind='${KIND}',line_item='{"model":"oak","width":61}' where id=$1`;
  const set = (amount: bigint) => (_: string, variant: string, before: CatalogPrice) =>
    setPrice(business, company, owner, list, variant, amount, before);
  const withdraw = (id: string, _: string, before: CatalogPrice) =>
    withdrawPrice(business, company, owner, id, before);
  const link = (id: string, _: string, before: CatalogPrice) =>
    linkPrice(business, company, owner, id, KIND, { model: "oak", width: 62 }, before);

  for (const [what, first, change, now, start] of [
    ["amount after amount", dearer, set(9_000n), { amountMinor: 12_000n }],
    ["amount after withdrawal", gone, set(9_000n), { amountMinor: 10_000n, withdrawn: true }],
    ["amount after link", tied, set(9_000n), { amountMinor: 10_000n }],
    ["withdrawal after amount", dearer, withdraw, { amountMinor: 12_000n, withdrawn: false }],
    ["link after amount", dearer, link, { amountMinor: 12_000n, line: null }],
    ["link after withdrawal", gone, link, { withdrawn: true, line: null }],
    ["return after return", back, set(10_000n), { amountMinor: 12_000n, withdrawn: false }, gone],
  ] as const) {
    const [answer, after] = await race(first, change, start);
    expect(answer, what).toBe("price_changed");
    expect(after, what).toMatchObject(now);
  }

  // Two first prices of one variant: the second is no longer the first.
  const variant = await createVariant(business, company, owner, product, "race of two");
  const two = [7_000n, 8_000n].map((amount) =>
    outcome(setPrice(business, company, owner, list, variant, amount)),
  );
  expect((await Promise.all(two)).sort(), "first prices").toEqual(["price_changed", "saved"]);
  // Nobody asks without a session of their own.
  const nobody = withCompany(business, company, (client) =>
    client.query("select weft.price_seen(null,null,$1,$2,null,null,null,null,null)", [
      list,
      variant,
    ]),
  ).then(
    () => "answered",
    (error: { code?: string }) => error.code,
  );
  expect(await nobody, "no person").toBe("42501");
});

it("leaves no trace of a change that finds the price as it asks", async () => {
  const id = await priced("the same", 10_000n);
  const { variant } = price("the same");
  const calls = async () =>
    (
      await admin.query(
        `select (select count(*) from weft.audit_facts)::int facts,
          (select count(*) from weft.action_attempts)::int attempts`,
      )
    ).rows[0];
  const set = (amount: bigint, before: CatalogPrice) =>
    setPrice(business, company, owner, list, variant, amount, before);
  const withdraw = (before: CatalogPrice) => withdrawPrice(business, company, owner, id, before);
  const first = await seen(id);
  /** Two people press at the same moment: `saved` of them change the price. */
  const both = async (what: string, press: () => Promise<boolean>, saved: number) => {
    const { facts, attempts } = await calls();
    const answers = await Promise.all([press(), press()]);
    expect(answers.filter(Boolean).length, what).toBe(saved);
    expect(await calls(), what).toEqual({ facts: facts + saved, attempts: attempts + saved });
  };
  await both("same amount", () => set(10_000n, first), 0);
  await both("new amount", () => set(12_000n, first), 1);
  const second = await seen(id);
  await both("withdrawal", () => withdraw(second), 1);
  await both("second withdrawal", () => withdraw(second), 0);
  const third = await seen(id);
  expect(third).toMatchObject({ amountMinor: 12_000n, withdrawn: true });
  await both("return", () => set(12_000n, third), 1);
  await both("second return", () => set(12_000n, third), 0);
  expect(await seen(id)).toMatchObject({ amountMinor: 12_000n, withdrawn: false });
  // The amount of a withdrawn price is not the one of a price on sale.
  await withdraw(await seen(id));
  expect(await outcome(set(12_000n, second)), "withdrawn").toBe("price_changed");
  // Nobody removes the call of another person.
  const theirs = randomUUID();
  await asViewer(business, company, seller, (client) =>
    client.query(
      "select weft.open_person_attempt($1,'web','core.catalog.price_set',1,'catalog',$2,'test',60)",
      [theirs, variant],
    ),
  );
  const asked = asViewer(business, company, owner, (client) =>
    client.query("select weft.price_seen($1,$2,null,null,null,null,null,12000,true)", [theirs, id]),
  ).then(
    () => "removed",
    (error: { code?: string }) => error.code,
  );
  expect(await asked, "another person").toBe("42501");
  await admin.query("delete from weft.action_attempts where id=$1", [theirs]);
});

it("follows a signed update and refuses to add or drop the check of a kind", async () => {
  const id = "com.example.update";
  const kind = "carpentry.table";
  const version = (number: string, check: unknown) => card(number, check, id, kind);
  expect(await install(version("1.0.0", RULES))).toEqual({ answer: "installed" });
  const verdict = async (finish: string) =>
    (
      await admin.query("select weft.line_check(weft.line_rules($1),$2) v", [
        kind,
        JSON.stringify(shelf("pine", 80, whole(finish))),
      ])
    ).rows[0].v.problem ?? "allowed";
  expect(await verdict("oil")).toBe("combination");
  const wider = changed((r) => {
    r.rows[1] = { when: { finish: { in: ["oil"] }, model: { in: ["oak", "pine"] } } };
  });
  expect(await install(version("1.1.0", wider)), "new rules").toEqual({ answer: "upgraded" });
  expect(await verdict("oil"), "updated").toBe("allowed");
  const digest = (await listPlugins(business, company, owner))?.find((p) => p.plugin_id === id)
    ?.privatePackage?.package_digest;
  expect(
    await restorePlugin(business, company, owner, id, digest ?? "", { trust }),
    "previous version",
  ).toEqual({ answer: "restored" });
  expect(await verdict("oil"), "restored").toBe("combination");
  expect(await install(version("1.2.0", false)), "dropped").toEqual({
    answer: "migration_invalid",
  });
  // Removed with its data: the kind stays closed, and only a checked kind takes it back.
  await changePlugin(business, company, owner, "uninstall", id);
  expect(await verdict("raw"), "removed").toBe("plugin_off");
  expect(await install(version("1.3.0", RULES)), "back").toEqual({ answer: "restored" });
  await changePlugin(business, company, owner, "uninstall", id);
  await admin.query(
    "update weft.plugins set retain_until=now()-interval '1 day' where plugin_id=$1",
    [id],
  );
  await admin.query("select weft.plugin_purge(p,null) from weft.plugins p where plugin_id=$1", [
    id,
  ]);
  expect(await verdict("raw"), "purged").toBe("plugin_off");
  const bare = card("2.0.0", false, id, kind);
  expect(
    await install({
      ...bare,
      requiresCapabilities: {} as never,
      providesCapabilities: { "sales.quotes": "1.0.0" },
    } as never),
    "other card",
  ).toEqual({ answer: "line_check_fixed" });
  expect(await verdict("raw"), "still closed").toBe("plugin_off");
  expect(await install(version("2.0.0", RULES)), "installed again").toEqual({
    answer: "installed",
  });
  expect(await verdict("raw"), "open again").toBe("allowed");
});

it("saves nothing when the function of the save has no grant or does not exist", async () => {
  const quote = await draft("Senza funzione");
  await plain(quote);
  const data = shelf("oak", 80, whole("raw"));
  const seen = await preview(quote, data);
  const add10 =
    "weft.quote_line_add_checked(uuid,uuid,uuid,text,jsonb,integer,text,integer,text,jsonb)";
  const written = async () =>
    (
      await admin.query(
        `select (select count(*)::int from weft.quote_lines) lines,(select count(*)::int from weft.quote_line_facts) facts,
          (select count(*)::int from weft.team_effects) effects`,
      )
    ).rows[0];
  const before = await written();
  for (const [name, take, give] of [
    [
      "no grant",
      `revoke execute on function ${add10} from weft_business`,
      `grant execute on function ${add10} to weft_business`,
    ],
    [
      "no function",
      `alter function ${add10} rename to quote_line_add_away`,
      `alter function ${add10.replace("add_checked", "add_away")} rename to quote_line_add_checked`,
    ],
  ] as const) {
    await admin.query(take);
    try {
      expect(await outcome(add(quote, data, { seen })), name).not.toBe("saved");
      expect(await written(), name).toEqual(before);
      // Every other save keeps working.
      expect(await outcome(plain(await draft("Altro"))), name).toBe("saved");
      Object.assign(before, await written());
    } finally {
      await admin.query(give);
    }
  }
  expect(await outcome(add(quote, data, { seen })), "back").toBe("saved");
});

it("knows every function that writes a line, a price or a line kind", async () => {
  const { rows } = await admin.query(
    `select p.proname from pg_proc p where p.pronamespace='weft'::regnamespace
        and p.prosrc ~* '(insert into|update|delete from)\\s+(weft\\.)?(quote_lines|prices|quote_line_kinds)\\M'
      order by 1`,
  );
  // Each writer of lines meets the guard; a new one is reviewed before it enters this list.
  expect(rows.map((row) => row.proname)).toEqual([
    "catalog_price_set",
    "destroy_sale",
    "erase_unaccepted_sales",
    "price_link",
    "price_withdraw",
    "quote_line_add_base",
    "quote_line_add_checked",
    "quote_line_complete",
    "quote_line_discount",
    "quote_line_insert",
    "quote_line_kinds_seed",
    "quote_line_price",
    "quote_line_remove",
    "quote_lines_percent",
    "quote_revise",
  ]);
  const { rows: grants } = await admin.query(
    `select r.rolname,c.relname from pg_class c cross join pg_roles r
        cross join unnest(array['insert','update','delete','truncate']) p
      where c.oid=any(array['weft.quote_lines','weft.prices','weft.quote_line_kinds']::regclass[])
        and r.rolname like 'weft\\_%' and r.rolname<>'weft_migrator' and has_table_privilege(r.oid,c.oid,p)`,
  );
  expect(grants).toEqual([]);
});

it("keeps the inner functions away from every runtime role", async () => {
  const { rows } = await admin.query(
    `select p.proname,r.rolname from pg_proc p cross join pg_roles r
      where p.pronamespace='weft'::regnamespace and r.rolname like 'weft\\_%' and r.rolname<>'weft_migrator'
        and has_function_privilege(r.oid,p.oid,'execute') and p.proname=any($1) order by 1,2`,
    [
      [
        "line_check",
        "line_match",
        "line_refuse",
        "line_rules",
        "line_value",
        "price_link",
        "price_owned",
        "price_withdraw",
        "quote_accept_guard",
        "quote_line_add_base",
        "quote_line_add_checked",
        "quote_line_class",
        "quote_line_guard",
        "quote_line_insert",
        "quote_line_offer",
        "quote_line_text",
        "quote_lines_percent",
        "quote_lines_problem",
        "quote_lines_ready",
      ],
    ],
  );
  expect(rows).toEqual(
    ["price_link", "price_withdraw", "quote_line_add_checked", "quote_line_offer"].map(
      (proname) => ({ proname, rolname: "weft_business" }),
    ),
  );
});

// ---- Lines that a plugin screen proposes, before a quote exists (0138) ----

const box = (lines: CheckedLineInput[], more: object = {}, by = seller) =>
  previewQuoteProposal(business, company, by, { contactId: contact, ...more }, lines);
/** Saves the lines with the summaries that the box shows now. */
async function keep(id: string, lines: CheckedLineInput[], more: object = {}, by = seller) {
  const shown = await box(lines, more, by);
  return createQuoteWithLines(
    business,
    company,
    by,
    { id, contactId: contact, title: "Proposta", total: seenTotal(shown.totals), ...more },
    lines.map((one, n) => ({ ...one, seen: shown.lines[n]?.summary as LineSummary })),
  );
}
const halves = (left: string, right: string) => [
  { part: "left", finish: left },
  { part: "right", finish: right },
];
const PAIR = [
  line(shelf("oak", 100, halves("oil", "later")), { quantity: 2 }),
  line(shelf("pine", 80, whole("raw")), { discountBps: 1_000 }),
];
const count = async (table: string, where = "true", values: unknown[] = []) =>
  Number(
    (await admin.query(`select count(*) from weft.${table} where ${where}`, values)).rows[0]?.count,
  );

it("shows a proposal without a quote exactly as the save then writes it", async () => {
  const before = [await count("quotes"), await count("action_attempts")];
  const shown = await box(PAIR);
  expect([await count("quotes"), await count("action_attempts")], "saves nothing").toEqual(before);
  expect(shown.lines[0]).toMatchObject({
    name: { it: "Mensola", en: "Shelf" },
    list: "Listino",
    open: true,
    summary: { text: "Mensola Rovere 100 cm; Sinistra: Olio; Destra: Da scegliere" },
  });
  expect(shown.lines[1]?.open).toBe(false);
  expect(
    shown.lines[0]?.choices.map(({ part, name, value }) => [part?.en, name.en, value.en]),
  ).toEqual([
    [undefined, "Model", "Oak"],
    [undefined, "Width", "100"],
    ["Left", "Finish", "Oil"],
    ["Right", "Finish", "To choose"],
  ]);
  expect(shown.totals.payableMinor).toBe(49_000n);
  const id = randomUUID();
  expect(await keep(id, PAIR)).toEqual({ quoteId: id });
  const doc = await readQuoteDocument(business, company, seller, id);
  expect(doc?.totals, "the same total").toEqual(shown.totals);
  expect(doc?.lines.map((one) => one.body)).toEqual(shown.lines.map((one) => one.summary?.text));
  // A category that this quote does not have gives the first one, and the box shows it.
  const other = await box([{ ...(PAIR[1] as CheckedLineInput), category: "none" }]);
  expect(other.lines[0]?.summary?.category, "category").toBe("standard");
  // A line can still be taken back by itself, as any other line.
  await removeQuoteLine(business, company, seller, id, doc?.lines[0]?.id);
  expect(await text(id)).toHaveLength(1);
});

it("makes one quote of one proposal, whoever taps twice", async () => {
  const id = randomUUID();
  const before = await count("document_numbers");
  const both = await Promise.all([keep(id, PAIR), keep(id, PAIR), keep(id, PAIR)]);
  expect(
    both.filter((one) => "quoteId" in one),
    "one save",
  ).toEqual([{ quoteId: id }]);
  const place = { used: { quote: expect.objectContaining({ id, title: "Proposta" }) } };
  expect(
    both.filter((one) => "used" in one),
    "the others",
  ).toEqual([place, place]);
  expect(await keep(id, PAIR), "later").toEqual(place);
  expect(await text(id), "the lines once").toHaveLength(2);
  expect(await count("document_numbers"), "one number").toBe(before + 1);
  // The same id is spent for every contact.
  const { rows } = await admin.query("select site_id from weft.contacts where id=$1", [contact]);
  const other = await createContact(business, company, seller, {
    kind: "person",
    name: "Bruno Verdi",
    siteId: rows[0]?.site_id,
  });
  expect(await keep(id, PAIR, { contactId: other }), "another contact").toEqual(place);
});

it("saves all the lines of a proposal or none", async () => {
  const shown = await box(PAIR);
  const seen = shown.lines.map((one) => one.summary as LineSummary);
  const save = (id: string, summaries: LineSummary[], lines = PAIR) =>
    createQuoteWithLines(
      business,
      company,
      seller,
      { id, contactId: contact, title: "Tutto o niente", total: seenTotal(shown.totals) },
      lines.map((one, n) => ({ ...one, seen: summaries[n] as LineSummary })),
    );
  const numbers = await count("document_numbers");
  const id = randomUUID();
  const [first, second] = seen as [LineSummary, LineSummary];
  const error = await save(id, [first, { ...second, grossMinor: "1" }]).catch((caught) => caught);
  expect(error, "changed").toMatchObject({ problem: "summary_changed", summary: second });
  const bad = line(shelf("pine", 80, whole("oil")));
  expect(await outcome(save(id, seen, [PAIR[0] as CheckedLineInput, bad])), "refused").toBe(
    "combination Whole",
  );
  expect(await count("quotes", "id=$1", [id]), "no quote").toBe(0);
  expect(await count("document_numbers"), "no number").toBe(numbers);
  expect(await outcome(save(id, seen)), "the same proposal").toBe("saved");
});

it("adds a proposal to a draft of the same contact, once", async () => {
  const quote = await draft("Aperto");
  await plain(quote);
  const id = randomUUID();
  expect(await keep(id, PAIR, { quoteId: quote })).toEqual({ quoteId: quote });
  const place = { used: { quote: expect.objectContaining({ id: quote, title: "Aperto" }) } };
  expect(await keep(id, PAIR, { quoteId: quote }), "again").toEqual(place);
  expect(await text(quote)).toHaveLength(3);
  const { rows } = await admin.query("select site_id from weft.contacts where id=$1", [contact]);
  const other = await createContact(business, company, seller, {
    kind: "person",
    name: "Carla Neri",
    siteId: rows[0]?.site_id,
  });
  const target = { contactId: other, quoteId: quote };
  expect(await outcome(box(PAIR, target)), "shown to another contact").toBe("QuoteDeniedError");
  const shown = await box(PAIR);
  const seen = shown.lines.map((one) => one.summary as LineSummary);
  const save = (more: object) =>
    createQuoteWithLines(
      business,
      company,
      seller,
      { id: randomUUID(), contactId: contact, total: seenTotal(shown.totals), ...more },
      PAIR.map((one, n) => ({ ...one, seen: seen[n] as LineSummary })),
    );
  expect(await outcome(save(target)), "saved to another contact").toBe("QuoteDeniedError");
  await cancelQuote(business, company, seller, quote);
  expect(await outcome(box(PAIR, { quoteId: quote })), "cancelled").toBe("QuoteDeniedError");
  expect(await outcome(save({ quoteId: quote })), "cancelled save").not.toBe("saved");
});

it("saves a proposal in one place of the company, also when its lines are deleted", async () => {
  const id = randomUUID();
  const [first, second] = [await draft("Primo"), await draft("Secondo")];
  // Three tabs with the same proposal, each with another destination.
  const tabs = await Promise.all([
    keep(id, PAIR, { quoteId: first }),
    keep(id, PAIR, { quoteId: second }),
    keep(id, PAIR),
  ]);
  const [won, ...more] = tabs.flatMap((one) => ("quoteId" in one ? [one.quoteId] : []));
  expect([typeof won, more], "one place").toEqual(["string", []]);
  const home = won as string;
  const lines = async () =>
    (await Promise.all([first, second, id].map(text))).map((all) => all?.length ?? 0);
  expect(
    (await lines()).reduce((sum, n) => sum + n),
    "the lines once",
  ).toBe(2);
  const place = { used: { quote: expect.objectContaining({ id: home }) } };
  const elsewhere = { quoteId: home === first ? second : first };
  expect(await keep(id, PAIR, elsewhere), "another draft").toEqual(place);
  for (const { id: one } of await stored(home))
    await removeQuoteLine(business, company, seller, home, one);
  expect(await keep(id, PAIR, elsewhere), "deleted").toEqual(place);
  expect(await lines(), "nothing written").toEqual([0, 0, 0]);
  // The same identifier in capital letters is the same proposal.
  expect(await keep(id.toUpperCase(), PAIR, elsewhere), "other letters").toEqual(place);
  expect(await proposalPlace(business, company, seller, id.toUpperCase()), "its place").toEqual(
    place.used,
  );
  // A person who may not read that quote learns that the proposal is spent, and not where.
  const stranger = await actor(
    await createPerson(
      business,
      company,
      owner,
      { name: "Elena", email: "elena@example.test" },
      hash,
    ),
  );
  expect(await proposalPlace(business, company, stranger, id), "hidden").toEqual({ quote: null });
  expect(await proposalPlace(business, company, seller, randomUUID()), "not saved").toBeNull();
});

it("finds a proposal that was saved and deleted while the second save waited", async () => {
  const id = randomUUID();
  const quote = await draft("Attesa");
  await keep(id, PAIR, { quoteId: quote });
  const saved = await stored(quote);
  for (const one of saved) await removeQuoteLine(business, company, seller, quote, one.id);
  const ids = saved.map((one) => one.id as string);
  const swap = (from: string[], to: string[]) =>
    admin.query(
      "update weft.quote_line_facts f set line_id=t.b from unnest($1::uuid[],$2::uuid[]) t(a,b) where f.line_id=t.a",
      [from, to],
    );
  // The first save is not there yet when the second one looks, and is there when it has the lock.
  const others = ids.map(() => randomUUID());
  await swap(ids, others);
  await admin.query("begin");
  let second: Promise<unknown>;
  try {
    await admin.query("select weft.lock_team($1)", [company]);
    await swap(others, ids);
    second = keep(id, PAIR);
    await vi.waitFor(
      async () => {
        const { rows } = await admin.query(
          "select from pg_locks where locktype='advisory' and not granted and database=(select oid from pg_database where datname=current_database())",
        );
        expect(rows).toHaveLength(1);
      },
      { timeout: 10_000 },
    );
  } finally {
    await admin.query("commit");
  }
  expect(await second, "under the lock").toEqual({
    used: { quote: expect.objectContaining({ id: quote }) },
  });
  expect(await count("quotes", "id=$1", [id])).toBe(0);
});

it("finds a proposal after the history has forgotten its lines", async () => {
  // What the retention does after a year, for these quotes alone.
  const forget = (quote: string) =>
    admin.query("delete from weft.quote_line_facts where quote_id=$1", [quote]);
  // The page asks first. The save looks again on its own, and makes no second quote.
  const found = async (id: string, quote: string, name: string) => {
    const place = { quote: expect.objectContaining({ id: quote }) };
    expect(await proposalPlace(business, company, seller, id), name).toEqual(place);
    expect(await keep(id, PAIR), `${name}, saved again`).toEqual({ used: place });
  };
  const quote = await draft("Un anno dopo");
  const added = randomUUID();
  await keep(added, PAIR, { quoteId: quote });
  await forget(quote);
  await found(added, quote, "the lines are there");
  // The first line went away, and the second one still says where the proposal is.
  const [first] = await stored(quote);
  await removeQuoteLine(business, company, seller, quote, first?.id);
  await forget(quote);
  await found(added, quote, "one line is there");
  const own = randomUUID();
  await keep(own, PAIR);
  for (const { id } of await stored(own)) await removeQuoteLine(business, company, seller, own, id);
  await forget(own);
  await found(own, own, "the quote is there");
});

// ---- A proposal with a key of its screen (0152) ----

const asData = (lines: readonly CheckedLineInput[]) =>
  lines.map(({ kind, data }) => ({ kind, data }) as { kind: string; data: Part });
const ask = (key: string, lines = PAIR, { by = seller, on = contact, plugin = PLUGIN } = {}) =>
  proposalOfKey(business, company, by, { pluginId: plugin, key, contactId: on }, asData(lines));
/** The proposal that this key opens now. */
async function free(key: string, name: string, more: Parameters<typeof ask>[2] = {}) {
  const found = await ask(key, PAIR, more);
  expect(found, name).toEqual({ status: "free", id: expect.any(String) });
  return (found as { id: string }).id;
}
const homeSite = async () =>
  (await admin.query("select site_id from weft.contacts where id=$1", [contact])).rows[0]
    ?.site_id as string;
const person = (name: string, siteId: string) =>
  createContact(business, company, seller, { kind: "person", name, siteId });

it("gives one proposal to a key, on every device, until it is saved", async () => {
  const key = randomUUID();
  const id = await free(key, "new");
  expect(await free(key, "again")).toBe(id);
  expect(await free(key.toUpperCase(), "other letters")).toBe(id);
  expect(await free(key, "another person", { by: owner })).toBe(id);
  expect(await free(randomUUID(), "another key")).not.toBe(id);
  expect(await free(key, "another plugin", { plugin: "com.example.other" })).not.toBe(id);
  // Two tablets open the page of the same proposal, and one of them saves.
  const saves = await Promise.all([keep(id, PAIR), keep(id, PAIR)]);
  expect(saves).toContainEqual({ quoteId: id });
  expect(saves).toContainEqual({ used: { quote: expect.objectContaining({ id }) } });
  expect(await ask(key), "saved").toMatchObject({ status: "same", quote: { id } });
});

it("compares the lines of a key with the last revision of its quote", async () => {
  const key = randomUUID();
  const first = await free(key, "new");
  await keep(first, PAIR);
  const [wide, narrow] = PAIR as [CheckedLineInput, CheckedLineInput];
  const turned = line(shelf("oak", 100, halves("oil", "later").reverse()));
  expect(await ask(key, [narrow, turned]), "another order").toMatchObject({ status: "same" });
  const other = line(shelf("oak", 100, halves("oil", "raw")));
  for (const [name, lines] of Object.entries({
    "another part": [other, narrow],
    "a line less": [wide],
    "a line more": [wide, narrow, narrow],
    "the same line twice": [wide, wide],
  }))
    expect(await ask(key, lines), name).toMatchObject({
      status: "different",
      quote: { id: first },
    });
  // What a person adds by hand is not a line of the proposal.
  await plain(first);
  await add(first, shelf("pine", 80, whole("raw")));
  expect(await ask(key), "lines by hand").toMatchObject({ status: "same", quote: { id: first } });
  const second = await revise(first, "revision");
  expect(await ask(key), "revised").toEqual({
    status: "same",
    quote: expect.objectContaining({ id: second, revision: 2 }),
  });
  // One line goes away in the revision. The proposal of the other one alone is what is left.
  const [gone] = await stored(second);
  await removeQuoteLine(business, company, seller, second, gone?.id);
  expect(await ask(key), "a line deleted").toMatchObject({
    status: "different",
    quote: { id: second },
  });
  expect(await ask(key, [narrow]), "what is left").toMatchObject({ status: "same" });
  await accept(second);
  expect(await ask(key, [narrow]), "accepted").toMatchObject({ status: "same" });

  // The place of the last line is free again, and a line by hand takes it.
  const again = randomUUID();
  await keep(await free(again, "second key"), PAIR);
  const { quote } = (await ask(again)) as { quote: { id: string } };
  const last = await revise(quote.id, "second revision");
  await removeQuoteLine(business, company, seller, last, (await stored(last))[1]?.id);
  await add(last, shelf("oak", 80, whole("raw")));
  expect(await ask(again, [wide]), "a place used again").toMatchObject({ status: "same" });
});

it("frees a key only when its quote is cancelled", async () => {
  const key = randomUUID();
  const first = await free(key, "new");
  await keep(first, PAIR);
  const second = await revise(first, "revision");
  expect(await ask(key), "superseded").toMatchObject({ status: "same", quote: { id: second } });
  await cancelQuote(business, company, seller, second);
  const next = await free(key, "cancelled");
  expect(next).not.toBe(first);
  expect(await free(key, "cancelled, again")).toBe(next);
  // This time in a draft with other lines, which are deleted there later.
  const quote = await draft("Aperto");
  await plain(quote);
  await keep(next, PAIR, { quoteId: quote });
  expect(await ask(key), "in a draft").toMatchObject({ status: "same", quote: { id: quote } });
  for (const { id, checked } of await stored(quote))
    if (checked) await removeQuoteLine(business, company, seller, quote, id);
  expect(await ask(key), "deleted in the draft").toMatchObject({
    status: "different",
    quote: { id: quote },
  });
  await cancelQuote(business, company, seller, quote);
  expect([first, next]).not.toContain(await free(key, "cancelled twice"));
});

it("says only that a key exists to who may not read its quote", async () => {
  const site = await homeSite();
  const key = randomUUID();
  const id = await free(key, "new");
  await keep(id, PAIR);
  const exists = { status: "exists" };
  const clerk = await actor(
    await createPerson(business, company, owner, { name: "Tea", email: "tea@example.test" }, hash),
  );
  await setPersonSites(business, company, owner, clerk.id, [site]);
  const reads = async (name: string, fields: string[]) => {
    const role = await createCustomRole(business, company, owner, {
      name,
      required: false,
      bundles: [
        { resource: "contact", operation: "read", fields: ["name"], scope: "site" },
        ...(fields.length ? [{ resource: "quote", operation: "read", fields, scope: "site" }] : []),
      ],
    } as never);
    await setPersonRoles(business, company, owner, clerk.id, [role]);
  };
  await reads("Senza preventivi", []);
  expect(await ask(key, PAIR, { by: clerk }), "no quotes").toEqual(exists);
  await reads("Solo titoli", ["title"]);
  expect(await ask(key, PAIR, { by: clerk }), "no lines").toEqual(exists);
  await reads("Righe lette", ["title", "lines"]);
  expect(await ask(key, PAIR, { by: clerk }), "reads").toMatchObject({ status: "same" });
  const other = await person("Dario Blu", site);
  expect(await ask(key, PAIR, { on: other }), "another contact").toEqual(exists);
  await cancelQuote(business, company, seller, id);
  await reads("Senza preventivi 2", []);
  expect(await ask(key, PAIR, { by: clerk }), "cancelled").toEqual(exists);
  expect(await ask(key, PAIR, { on: other }), "cancelled, another contact").toEqual(exists);
});

it("follows the quote of a key when its contact is merged or passes to a colleague", async () => {
  const site = await homeSite();
  const [kept, absorbed] = [await person("Rosa Viola", site), await person("Rosa Viola", site)];
  const key = randomUUID();
  const id = await free(key, "new", { on: absorbed });
  await keep(id, PAIR, { contactId: absorbed });
  await mergeContacts(business, company, owner, kept, absorbed);
  const same = { status: "same", quote: { id } };
  expect(await ask(key, PAIR, { on: kept }), "merged").toMatchObject(same);

  const sales = (await readRoles(business, company, owner)).find((r) => r.readyKey === "sales");
  const colleague = await actor(
    await createPerson(business, company, owner, { name: "Ugo", email: "ugo@example.test" }, hash),
  );
  await setPersonRoles(business, company, owner, colleague.id, [sales?.id as string]);
  await setPersonSites(business, company, owner, colleague.id, [site]);
  const { rows } = await admin.query("select assignee from weft.contacts where id=$1", [kept]);
  await handOverContact(business, company, owner, kept, {
    from: rows[0]?.assignee,
    to: colleague.id,
    reason: "given",
  });
  expect(await ask(key, PAIR, { on: kept, by: colleague }), "given").toMatchObject(same);
});

it("answers nothing about a key without its function, and saves proposals as before", async () => {
  expect(await takesProposalKeys(business), "with it").toBe(true);
  const name = "weft.quote_proposal_key(uuid,uuid,uuid[],jsonb)";
  await admin.query(`alter function ${name} rename to quote_proposal_away`);
  try {
    expect(await takesProposalKeys(business), "without it").toBe(false);
    await expect(ask(randomUUID())).rejects.toMatchObject({ code: "42883" });
    const id = randomUUID();
    expect(await keep(id, PAIR)).toEqual({ quoteId: id });
    expect(await keep(id, PAIR)).toMatchObject({ used: { quote: { id } } });
  } finally {
    await admin.query(
      `alter function ${name.replace("proposal_key", "proposal_away")} rename to quote_proposal_key`,
    );
  }
  await admin.query(`revoke execute on function ${name} from weft_business`);
  try {
    expect(await takesProposalKeys(business), "without its grant").toBe(false);
  } finally {
    await admin.query(`grant execute on function ${name} to weft_business`);
  }
});

it("adds no proposal to a quote that the customer already has", async () => {
  const { quote, issue, opens } = await supplierQuote(shelf("oak", 80, whole("oil")));
  const target = { quoteId: quote };
  const early = await box(PAIR, target, owner);
  expect(early.drafts, "offered").toContain(quote);
  const { url } = await issue();
  expect(await opens(url)).toBe(true);
  const id = randomUUID();
  const save = () =>
    createQuoteWithLines(
      business,
      company,
      owner,
      { id, contactId: contact, total: seenTotal(early.totals), ...target },
      PAIR.map((one, n) => ({ ...one, seen: early.lines[n]?.summary as LineSummary })),
    );
  // The page was open before the link: only the check under the lock can stop this one.
  expect(await outcome(save()), "save").toBe("QuoteHeldError");
  expect(await outcome(box(PAIR, target, owner)), "shown").toBe("QuoteHeldError");
  expect((await box(PAIR, {}, owner)).drafts, "not offered").not.toContain(quote);
  expect(await text(quote), "the lines").toHaveLength(1);
  expect(await opens(url), "the link").toBe(true);
  // When the link is closed the same proposal can go in.
  await revokeQuoteShare(business, company, owner, quote);
  expect((await box(PAIR, {}, owner)).drafts, "offered again").toContain(quote);
  expect(await outcome(save()), "after the link").toBe("saved");
  // A letter counts from the moment it leaves, also when nobody knows whether it arrived.
  const letter = await draft("Lettera");
  const written = { quoteId: letter };
  const open = await box(PAIR, written);
  for (const state of ["approved", "sending", "uncertain", "sent"]) {
    await admin.query(
      `insert into weft.quote_letters(company_id,quote_id,revision,body,body_hash,send_state)
       values ($1,$2,1,'Buongiorno',sha256('a'),$3)
       on conflict (company_id,quote_id) do update set send_state=excluded.send_state`,
      [company, letter, state],
    );
    const left = state !== "approved";
    expect((await box(PAIR)).drafts.includes(letter), `letter ${state}`).toBe(!left);
    expect(await outcome(box(PAIR, written)), `letter ${state} shown`).toBe(
      left ? "QuoteHeldError" : "saved",
    );
  }
  const late = createQuoteWithLines(
    business,
    company,
    seller,
    { id: randomUUID(), contactId: contact, total: seenTotal(open.totals), ...written },
    PAIR.map((one, n) => ({ ...one, seen: open.lines[n]?.summary as LineSummary })),
  );
  expect(await outcome(late), "letter save").toBe("QuoteHeldError");
  expect(await text(letter), "no line after the letter").toEqual([]);
  // An open request to sign, and then an order.
  const signed = await draft("Firma");
  await add(signed, shelf("oak", 80, whole("raw")));
  await admin.query("begin");
  try {
    await admin.query(
      `insert into weft.quote_signing_requests(company_id,id,quote_id,revision,number,document,document_digest,
         locale,consent_text,text_digest,signer_id,signer_name,adult_confirmed_by,channel_id,phone_key,
         phone_country,phone_last4,salesperson,token_hash,expires_at)
       values ($1,gen_random_uuid(),$2,1,'1','{}',sha256('a'),'it','a',sha256('a'),$3,'Anna',$4,gen_random_uuid(),
         sha256('a'),'IT','2233',$4,sha256('b'),clock_timestamp()+interval '1 minute')`,
      [company, signed, contact, seller.id],
    );
    const held = await admin.query(
      "select weft.quote_with_customer(q) as held from weft.quotes q where id=$1",
      [signed],
    );
    expect(held.rows[0]?.held, "signature").toBe(true);
  } finally {
    await admin.query("rollback");
  }
  expect(await outcome(accept(signed))).toBe("saved");
  expect(await outcome(box(PAIR, { quoteId: signed })), "accepted").toBe("QuoteHeldError");
});

it("shows the total that the whole quote has after the save", async () => {
  // Always the same quotes: a small generator with a fixed start.
  let state = 7;
  const pick = <T>(from: readonly T[]): T => {
    state = (state * 48_271) % 2_147_483_647;
    return from[state % from.length] as T;
  };
  const articles = [65, 66, 67].map((width) => ({ model: "oak", width }));
  for (const [n, item] of articles.entries())
    await priced(`oak ${item.width}`, [1n, 3n, 9_999n][n] as bigint, item);
  const cent = await priced("Un centesimo", 1n);
  const discounts = [0, 1, 333, 1_250, 5_000, 9_999];
  let moved = 0;
  try {
    for (const rule of ["after_tax", "before_tax", "none"] as const) {
      await changeQuoteRule(business, company, owner, rule);
      for (let round = 0; round < 8; round++) {
        const quote = await draft("Totale", rule === "none" ? 0 : pick(discounts.slice(1)));
        const { categories = [] } =
          (await readQuoteDocument(business, company, seller, quote))?.tax ?? {};
        expect(new Set(categories.map((one) => one.rate_bps)).size, "rates").toBeGreaterThan(1);
        const category = () => pick(categories).id;
        const amounts = () => ({
          category: category(),
          quantity: pick([1, 2, 7]),
          discountBps: pick(discounts),
        });
        for (let i = pick([0, 1, 2, 3]); i > 0; i--)
          await addQuoteLine(business, company, seller, quote, {
            kind: "vendite.product",
            priceId: pick([cent, common]),
            body: "Riga",
            ...amounts(),
          });
        const lines = Array.from({ length: pick([1, 2, 3]) }, () =>
          line({ ...pick(articles), parts: whole("raw") }, amounts()),
        );
        const name = `${rule} ${round}`;
        const before = (await readQuoteDocument(business, company, seller, quote))?.totals;
        const shown = await box(lines, { quoteId: quote });
        expect(shown.before, "the total before").toEqual(before);
        expect(await outcome(keep(randomUUID(), lines, { quoteId: quote })), name).toBe("saved");
        const after = (await readQuoteDocument(business, company, seller, quote))?.totals;
        expect(shown.totals, "the total of the saved quote").toEqual(after);
        const alone = shown.lines.reduce(
          (sum, one) => sum + BigInt(one.summary?.grossMinor ?? 0),
          0n,
        );
        if (after?.payableMinor !== (before?.payableMinor ?? 0n) + alone) moved++;
      }
    }
  } finally {
    await changeQuoteRule(business, company, owner, "none");
  }
  expect(moved, "quotes where the sum of the parts is another number").toBeGreaterThan(3);
}, 30_000);

it("shows the total of a draft with a discount in the currency or a rounding", async () => {
  try {
    for (const rule of ["after_tax", "before_tax"] as const) {
      await changeQuoteRule(business, company, owner, rule);
      for (const set of [{ minor: 777n }, { payMinor: 2_900n }, { minor: 5n, payMinor: 2_001n }]) {
        const quote = await draft("Sconto in euro");
        await plain(quote);
        const read = () => readQuoteDocument(business, company, seller, quote);
        const seenMinor = String((await read())?.totals?.payableMinor);
        await discountQuote(business, company, seller, quote, { ...set, seenMinor });
        const before = (await read())?.totals;
        const shown = await box(PAIR, { quoteId: quote });
        const name = `${rule} ${Object.keys(set)}`;
        expect(shown.before, `${name}: before`).toEqual(before);
        expect(await outcome(keep(randomUUID(), PAIR, { quoteId: quote })), name).toBe("saved");
        const after = await read();
        expect(shown.totals, `${name}: after`).toEqual(after?.totals);
        expect(after?.discountMinor, `${name}: it stays`).toBe(
          "minor" in set ? set.minor : undefined,
        );
        expect(after?.roundingRemoved ?? false, `${name}: rounding`).toBe("payMinor" in set);
      }
    }
  } finally {
    await changeQuoteRule(business, company, owner, "none");
  }
});

it("saves nothing when the total of the draft is not the one that was shown", async () => {
  const quote = await draft("Due persone");
  const shown = await box(PAIR, { quoteId: quote });
  expect([shown.before?.payableMinor, shown.totals.payableMinor]).toEqual([0n, 49_000n]);
  await plain(quote);
  const save = (total: SeenTotal) =>
    createQuoteWithLines(
      business,
      company,
      seller,
      { id: randomUUID(), contactId: contact, quoteId: quote, total },
      PAIR.map((one, n) => ({ ...one, seen: shown.lines[n]?.summary as LineSummary })),
    );
  expect(await outcome(save(seenTotal(shown.totals))), "another total").toBe("QuoteTotalError");
  expect(await text(quote), "nothing added").toHaveLength(1);
  const now = await box(PAIR, { quoteId: quote });
  expect([now.before?.payableMinor, now.totals.payableMinor]).toEqual([3_000n, 52_000n]);
  expect(await outcome(save(seenTotal(now.totals))), "read again").toBe("saved");
});

it("says why a proposed line cannot be saved and never repeats its text", async () => {
  const word = "Anna Bianchi";
  const missing = line(shelf("oak", 63, whole("raw")));
  const lines = [
    line({ ...shelf("oak", 80, whole("raw")), note: word }),
    line(shelf(word, 80, whole(word))),
    line({ model: "oak", width: 80, parts: word }),
    line(shelf("pine", 80, whole("oil"))),
    missing,
    line(shelf("oak", 80, whole("raw")), { kind: "unknown.kind" }),
  ];
  const shown = await box(lines);
  expect(shown.lines.map((one) => one.refusal?.problem)).toEqual([
    "field",
    "value",
    "parts",
    "combination",
    "price_missing",
    "plugin_off",
  ]);
  expect(JSON.stringify(shown.lines), "no text of the proposal").not.toContain(word);
  expect(shown.totals.payableMinor).toBe(0n);
  await priced("oak 63", 5_000n, { model: "oak", width: 63 });
  expect((await box([missing])).lines[0]?.summary?.amountMinor, "with a price").toBe("5000");
  await withdrawPrice(business, company, owner, price("oak 63").id, await seen(price("oak 63").id));
  expect((await box([missing])).lines[0]?.refusal?.problem, "withdrawn").toBe("price_withdrawn");
  await admin.query("update weft.plugins set state='disabled' where plugin_id=$1", [PLUGIN]);
  expect((await box(PAIR)).lines.map((one) => one.refusal?.problem)).toEqual([
    "plugin_off",
    "plugin_off",
  ]);
});

it("shows and saves a proposal only for a person who may quote for the contact", async () => {
  const clerk = await actor(
    await createPerson(
      business,
      company,
      owner,
      { name: "Sandro", email: "sandro@example.test" },
      hash,
    ),
  );
  expect(await outcome(box(PAIR, {}, clerk)), "no role").toBe("QuoteDeniedError");
  // This person may create quotes and read the catalogue, and not change the lines of a quote.
  const site = (await admin.query("select site_id from weft.contacts where id=$1", [contact]))
    .rows[0]?.site_id;
  await setPersonSites(business, company, owner, clerk.id, [site]);
  const read = { fields: ["title", "lines"], scope: "site" as const };
  const may = async (name: string, more: object[]) => {
    const role = await createCustomRole(business, company, owner, {
      name,
      required: false,
      bundles: [
        { resource: "contact", operation: "read", fields: ["name"], scope: "site" },
        { resource: "quote", operation: "read", ...read },
        ...more,
      ],
    } as never);
    await setPersonRoles(business, company, owner, clerk.id, [role]);
  };
  const catalog = {
    resource: "catalog",
    operation: "read",
    fields: ["name", "amount", "currency", "vat_included", "regime"],
    scope: "all",
  };
  const create = { resource: "quote", operation: "create", fields: ["title"], scope: "site" };
  const change = { resource: "quote", operation: "update", fields: ["lines"], scope: "site" };
  await may("Titoli", [catalog, create]);
  expect(await outcome(box(PAIR, {}, clerk)), "no lines").toBe("QuoteDeniedError");
  await may("Righe", [catalog, change]);
  expect(await outcome(box(PAIR, {}, clerk)), "no quotes").toBe("QuoteDeniedError");
  await may("Senza listino", [create, change]);
  expect(await outcome(box(PAIR, {}, clerk)), "no prices").toBe("QuoteDeniedError");
  await may("Tutto", [catalog, create, change]);
  expect(await outcome(box(PAIR, {}, clerk)), "all").toBe("saved");
  const far = await createSite(business, company, owner, "Altra sede");
  await setPersonSites(business, company, owner, clerk.id, [far]);
  expect(await outcome(box(PAIR, {}, clerk)), "another branch").toBe("QuoteDeniedError");
  expect(await outcome(box(PAIR, { contactId: randomUUID() })), "no contact").toBe(
    "QuoteDeniedError",
  );
});

it("applies the discount of a new quote by the rule of the company", async () => {
  const one = [line(shelf("oak", 80, whole("raw")))];
  await changeQuoteRule(business, company, owner, "none");
  expect(await outcome(box(one, { discountBps: 1_000 })), "no discount rule").toBe(
    "QuoteInputError",
  );
  await changeQuoteRule(business, company, owner, "before_tax");
  try {
    const shown = await box(one, { discountBps: 1_000 });
    expect(shown.lines[0]?.summary).toMatchObject({ grossMinor: "18000", quoteDiscountBps: 1_000 });
    const id = randomUUID();
    await keep(id, one, { discountBps: 1_000 });
    const doc = await readQuoteDocument(business, company, seller, id);
    expect(doc?.totals?.payableMinor).toBe(18_000n);
    expect(await outcome(box(one, { discountBps: 10_001 })), "over the limit").toBe(
      "QuoteInputError",
    );
  } finally {
    await changeQuoteRule(business, company, owner, "none");
  }
});

it("reads a proposal only in its one form", () => {
  const one = { kind: KIND, data: { model: "oak" } };
  const read = (value: unknown) => parseProposal(JSON.stringify(value));
  expect(read([one])).toEqual([one]);
  expect(read(Array(8).fill(one))).toHaveLength(8);
  for (const bad of [
    [],
    Array(9).fill(one),
    one,
    [null],
    [[one]],
    [{ kind: KIND }],
    [{ ...one, price: 1 }],
    [{ kind: 1, data: {} }],
    [{ kind: KIND, data: [] }],
    [{ kind: KIND, data: "x" }],
  ])
    expect(read(bad), JSON.stringify(bad)).toBeNull();
  expect(parseProposal("{")).toBeNull();
  expect(parseProposal(undefined)).toBeNull();
  const long = [{ kind: KIND, data: { model: "x".repeat(4_000) } }];
  expect(read(long), "too long").toBeNull();
});

it("names the articles of a price in the words of the card, to who may read prices", async () => {
  const kinds = (person = seller) => listPricedKinds(business, company, person);
  const shown = (await kinds()).find(({ key }) => key === KIND);
  const { name, fields } = RULES;
  expect(shown).toEqual({ key: KIND, name, item: fields });
  // With an article named by the model alone, the width is not a question about a price.
  await rules({ ...RULES, item: ["model"] });
  expect(
    (await kinds()).find(({ key }) => key === KIND)?.item,
    "only the fields of the article",
  ).toEqual([fields[0]]);
  const clerk = await actor(
    await createPerson(
      business,
      company,
      owner,
      { name: "Piera", email: "piera@example.test" },
      hash,
    ),
  );
  expect(await kinds(clerk), "no role").toEqual([]);
  await admin.query("update weft.plugins set state='disabled' where plugin_id=$1", [PLUGIN]);
  expect((await kinds()).find(({ key }) => key === KIND)).toEqual({
    key: KIND,
    name: null,
    item: null,
  });
});

// ---- A part open for production, completed on the order (0153) ----

/** The card says that "to choose" is open for production only. */
const TO_DO = changed((r) => {
  const row = r.rows[3];
  if (row) row.is = "production";
});
const LATER = shelf("oak", 100, halves("oil", "later"));
const production = (quote: string, by = seller) =>
  readOrderProduction(business, company, by, quote);
type Made = { quote: string; order: string; line: string };
/** An order whose signed line still has open parts. */
async function sold(data: unknown = LATER, by = seller): Promise<Made> {
  await rules(TO_DO);
  const quote = await createQuote(business, company, by, contact, "Produzione");
  await add(quote, data, {}, by);
  await accept(quote, by);
  const order = await createOrder(business, company, by, quote);
  return { quote, order, line: (await stored(quote))[0]?.id as string };
}
const today = async (quote: string) => (await production(quote))?.window?.to as string;
const complete = async (made: Made, change: object = {}, by = seller) =>
  completeOrderPart(business, company, by, {
    ...made,
    part: "right",
    values: { finish: "raw" },
    confirmedBy: "Zelda Conferma",
    via: "phone",
    on: await today(made.quote),
    ...change,
  });
const orderText = async (quote: string, by = seller) =>
  (await readOrder(business, company, by, quote))?.document?.lines.map((one) => one.body);
const waits = async (quote: string) =>
  (await admin.query("select weft.production_waits($1) as waits", [quote])).rows[0]?.waits;
/** The step that every supplier document starts with. */
const source = (quote: string, by = seller) =>
  asViewer(business, company, by, (client) =>
    client.query("select weft.quote_share_source($1)", [quote]),
  ).then(
    () => "given",
    (error: pg.DatabaseError) =>
      error.code === "P3941" ? JSON.parse(error.detail ?? "{}").problem : error.code,
  );

/** Marks the line of a signed quote by hand, as no function does. */
async function mark(quote: string) {
  await admin.query("begin");
  await admin.query("set local session_replication_role=replica");
  await admin.query("update weft.quote_lines set waiting=$2 where quote_id=$1 and position=1", [
    quote,
    JSON.stringify([{ part: "whole", name: both("Intera", "Whole"), text: both("Olio") }]),
  ]);
  await admin.query("commit");
}

it("starts delivery only on the last completion and keeps each revision and its original days", async () => {
  const set = (days: number | null) => changeDeliveryDays(business, company, owner, days);
  const view = async (quote: string, revision?: string) =>
    (await readOrder(business, company, seller, quote, revision))?.delivery;
  expect(await deliveryDays(business, company, owner)).toEqual({ days: null });
  expect(await deliveryDays(business, company, seller)).toBeNull();
  await expect(changeDeliveryDays(business, company, seller, 7)).rejects.toThrow();
  for (const days of [0, -1, 366, 1.5, Number.NaN]) await expect(set(days)).rejects.toThrow();
  const off = await sold();
  expect(await view(off.quote)).toBeUndefined();
  await set(365);
  try {
    expect(await deliveryDays(business, company, owner)).toEqual({ days: 365 });
    expect(
      (
        await admin.query(`select c.body from weft.audit_content c join weft.audit_facts f
      on f.company_id=c.company_id and f.id=c.fact_id where f.action_id='core.catalog.delivery_days_changed'
      and f.outcome='succeeded'`)
      ).rows,
    ).toContainEqual({ body: { previous: ["", "365"] } });
    await complete(off);
    expect(await view(off.quote)).toBeUndefined();
    const made = await sold(shelf("oak", 100, halves("later", "later")));
    const pending = { days: 365, readyOn: null, dueOn: null };
    expect(await view(made.quote)).toEqual(pending);
    await set(1);
    const ready = await sold(shelf("oak", 100, halves("oil", "raw")));
    const expected = async (id: string, days: number) =>
      (
        await admin.query(
          `select weft.tax_company_date(created_at)::text as "readyOn",
        (weft.tax_company_date(created_at)+$2::int)::text as "dueOn", $2::int as days
        from weft.order_revisions where id=$1`,
          [id, days],
        )
      ).rows[0];
    expect(await view(ready.quote)).toEqual(await expected(ready.order, 1));
    await set(null);
    const race = await Promise.all([outcome(complete(made)), outcome(complete(made))]);
    expect(race.sort()).toEqual(["order_changed", "saved"]);
    expect(await view(made.quote)).toEqual(pending);
    const order = (await production(made.quote))?.order as string;
    const done = await complete({ ...made, order }, { part: "left" });
    expect(await view(made.quote)).toEqual(await expected(done, 365));
    expect(await view(made.quote, order)).toEqual(pending);
    expect(await view(made.quote, made.order)).toEqual(pending);
    expect(await outcome(complete({ ...made, order }, { part: "left" }))).toBe("order_changed");
    expect(await count("order_delivery", "revision_id=$1", [done])).toBe(1);
    expect(await direct("delete from weft.order_delivery", [])).toBe("42501");
  } finally {
    await set(null);
  }
});

it("keeps local delivery days through midnight and restarts only after a reopened part closes", async () => {
  await changeDeliveryDays(business, company, owner, 2);
  const clock = (instant: string) =>
    admin.query(
      `alter table weft.order_revisions alter column created_at set default '${instant}'::timestamptz`,
    );
  try {
    // Rome is past midnight already. The clocks go forward on 29 March.
    await clock("2026-03-28 23:30:00+00");
    const made = await sold(shelf("oak", 100, halves("oil", "raw")));
    const delivery = async () => (await readOrder(business, company, seller, made.quote))?.delivery;
    const first = { days: 2, readyOn: "2026-03-29", dueOn: "2026-03-31" };
    expect(await delivery()).toEqual(first);
    const addLine = (id: string) =>
      reviseOrder(business, company, seller, made.quote, id, {
        kind: "vendite.product",
        priceId: common,
        category: "standard",
        body: "Consegna",
        quantity: 1,
      });
    await clock("2026-04-04 22:30:00+00");
    const next = await addLine(made.order);
    expect(await delivery()).toEqual(first);
    // There is no reopen command. Model the mark on a retained line.
    await mark(made.quote);
    const waiting = await addLine(next);
    expect(await delivery()).toEqual({ days: 2, readyOn: null, dueOn: null });
    await reviseOrder(business, company, seller, made.quote, waiting, { remove: made.line });
    expect(await delivery()).toEqual({ days: 2, readyOn: "2026-04-05", dueOn: "2026-04-07" });
    expect((await readOrder(business, company, seller, made.quote, next))?.delivery).toEqual(first);
    await withCompany(db.pool(MIGRATOR_ROLE), randomUUID(), async (client) => {
      expect((await client.query("select from weft.order_delivery")).rows).toEqual([]);
    });
  } finally {
    await admin.query(
      "alter table weft.order_revisions alter column created_at set default clock_timestamp()",
    );
    await changeDeliveryDays(business, company, owner, null);
  }
});

it("lets a customer sign with a part open for production, and says it in the text", async () => {
  await rules(TO_DO);
  const quote = await draft("Da completare");
  expect(await outcome(add(quote, LATER)), "add").toBe("saved");
  await add(quote, LATER, { language: "en" });
  expect(await text(quote), "text").toEqual([
    "Mensola Rovere 100 cm; Sinistra: Olio; Destra: Da scegliere · da completare",
    "Shelf Oak 100 cm; Left: Oil; Right: To choose · to complete",
  ]);
  expect((await signatureOptions(business, company, seller, quote))?.problem, "sign").not.toBe(
    "lines",
  );
  expect((await production(quote))?.waiting.map((one) => one.name.en)).toEqual(["Right", "Right"]);
  const next = await revise(quote, "revision");
  expect(await waits(next), "a copy waits too").toBe(true);
  expect(await outcome(accept(next)), "accept").toBe("saved");
  const shown = await box([line(LATER)]);
  expect(shown.lines[0]).toMatchObject({ open: false, waiting: [{ part: "right" }] });
});

it("puts a withdrawn row and an open row before one that is open for production", async () => {
  const state = async (name: string, is: string | undefined, saved: string, accepted: string) => {
    const extra = { when: { finish: { in: ["later"] } }, ...(is && { is }) };
    // The same row in both places: the order of the rows decides nothing.
    for (const rows of [
      [extra, ...TO_DO.rows],
      [...TO_DO.rows, extra],
    ]) {
      await rules({ ...TO_DO, rows });
      const quote = await draft(name);
      expect(await outcome(add(quote, shelf("oak", 80, whole("later")))), name).toBe(saved);
      if (saved === "saved") expect(await outcome(accept(quote)), name).toBe(accepted);
      if (saved === "saved") expect(await waits(quote), `${name} waits`).toBe(accepted === "saved");
    }
  };
  await state("withdrawn", "withdrawn", "withdrawn Whole", "");
  await state("open", "open", "saved", "open 1 Whole");
  await state("allowed", undefined, "saved", "saved");
  // A field that the row does not name makes another row, as for the other states.
  await rules(TO_DO);
  const more = add(
    await draft("Campo in più"),
    shelf("oak", 80, whole("later", { colour: "white" })),
  );
  expect(await outcome(more), "one field more").toMatch(/^combination/);
});

it("refuses a text that says another thing than the card of today", async () => {
  await rules(TO_DO);
  const quote = await draft("Carta cambiata");
  await add(quote, shelf("oak", 80, whole("later")));
  const allowed = changed((r) => {
    r.rows[3] = { when: { finish: { in: ["later"] } } } as (typeof r.rows)[number];
  });
  await rules(allowed);
  expect(await outcome(accept(quote)), "now allowed").toBe("altered 1");
  expect((await signatureOptions(business, company, seller, quote))?.problem).toBe("lines");
  const other = await draft("Carta cambiata 2");
  await add(other, shelf("oak", 80, whole("later")));
  await rules(TO_DO);
  expect(await outcome(accept(other)), "now waiting").toBe("altered 1");
  // The copy of a line takes the mark of today with the text of before.
  const copy = reviseQuote(business, company, seller, other).then((id) => accept(id));
  expect(await outcome(copy), "a copy").toBe("altered 1");
  // The mark is right, and the text was made with other words.
  const words = await draft("Parole");
  await add(words, shelf("oak", 80, whole("later")));
  await rules({
    ...TO_DO,
    parts: { ...TO_DO.parts, names: { ...TO_DO.parts.names, whole: both("Unica", "Single") } },
  });
  expect(await outcome(accept(words)), "other words").toBe("altered 1");
  await rules(TO_DO);
  expect(await outcome(accept(words)), "the first words").toBe("saved");
});

it("keeps the supplier document closed until the last part is completed", async () => {
  await rules(TO_DO);
  const early = await createQuote(business, company, owner, contact, "Fornitore");
  await add(early, LATER, {}, owner);
  expect(await source(early, owner), "draft").toBe("production");
  // A link that is already out stops when its line starts to wait.
  const sent = await supplierQuote(shelf("oak", 80, whole("oil")), true);
  const { url } = await sent.issue();
  expect(await sent.opens(url), "open").toBe(true);
  await mark(sent.quote);
  expect(await sent.opens(url), "waiting").toBe(false);

  const made = await sold(shelf("oak", 100, halves("later", "later")));
  expect(await source(made.quote), "signed").toBe("production");
  const order = await complete(made);
  expect(await waits(made.quote), "one left").toBe(true);
  expect((await production(made.quote))?.waiting.map((one) => one.part)).toEqual(["left"]);
  expect(await source(made.quote), "one is not enough").toBe("production");
  await complete({ ...made, order }, { part: "left", values: { finish: "oil" } });
  expect(await waits(made.quote), "none left").toBe(false);
  expect(await source(made.quote), "ready").not.toBe("production");
  expect(await orderText(made.quote), "both").toEqual([
    "Mensola Rovere 100 cm; Sinistra: Olio; Destra: Grezza",
  ]);
});

it("issues no supplier link when a part starts to wait while the file is made", async () => {
  const { quote, issue } = await supplierQuote(shelf("oak", 80, whole("oil")), true);
  let asked = 0;
  barrier.mockImplementation(async () => {
    asked++;
    if (asked === 2) await mark(quote);
    return "barrier_ready";
  });
  const answer = await outcome(issue());
  barrier.mockResolvedValue("barrier_ready");
  expect(answer, "issued").toBe("production 1");
});

it("sends the supplier the words of the completed part", async () => {
  const made = await sold(LATER, owner);
  await complete(made);
  const texts = await listShareFreeTexts(business, company, owner, made.quote);
  expect(texts?.texts.map((one) => one.original)).toContain(
    "Mensola Rovere 100 cm; Sinistra: Olio; Destra: Grezza",
  );
  for (const one of texts?.texts ?? [])
    await decideShareText(business, company, owner, made.quote, {
      hash: one.hash,
      choice: "include",
    });
  const shown = await previewQuoteShareDocument(business, company, owner, made.quote);
  expect(JSON.stringify(shown), "document").toContain("Destra: Grezza");
  expect(JSON.stringify(shown), "no old words").not.toContain("da completare");
});

it("adds a completion with its own date and changes nothing that was signed", async () => {
  const made = await sold();
  const signed = async () => [
    (await admin.query("select to_jsonb(q) q from weft.quotes q where id=$1", [made.quote])).rows,
    (
      await admin.query("select to_jsonb(l) l from weft.quote_lines l where quote_id=$1", [
        made.quote,
      ])
    ).rows,
    (
      await admin.query("select to_jsonb(r) r from weft.order_revisions r where id=$1", [
        made.order,
      ])
    ).rows,
  ];
  const before = await signed();
  const next = await complete(made);
  expect(await signed(), "signed").toEqual(before);
  const after = await readOrder(business, company, seller, made.quote);
  expect(after).toMatchObject({ id: next, revision: 2 });
  const body = "Mensola Rovere 100 cm; Sinistra: Olio; Destra: Grezza";
  // One line has other words. Its price, its discount, its tax and the totals are the signed ones.
  const words = "Destra: Da scegliere · da completare";
  const [first, second] = (
    await admin.query(
      "select document::text from weft.order_revisions where quote_id=$1 order by revision",
      [made.quote],
    )
  ).rows.map((row) => row.document as string);
  expect(first, "the words that were signed").toContain(words);
  expect(second, "only the words").toBe(first?.replaceAll(words, "Destra: Grezza"));
  expect((await orderText(made.quote))?.[0]).toBe(body);
  const now = await production(made.quote);
  expect(now?.waiting).toEqual([]);
  expect(now?.filled).toEqual([
    {
      revision: 2,
      position: 1,
      name: both("Destra", "Right"),
      text: both("; Destra: Grezza", "; Right: Raw"),
      by: "Zelda Conferma",
      via: "phone",
      on: now?.window?.to,
      at: expect.any(String),
      writer: "Giulia",
    },
  ]);
  // The history says that a part was completed, and never by whose word.
  const { rows } = await admin.query(
    "select f.*,b.* from weft.audit_facts f join weft.audit_content b on b.fact_id=f.id where f.action_id='core.order.completed'",
  );
  expect(rows.length).toBeGreaterThan(0);
  expect(JSON.stringify(rows), "no name").not.toContain("Zelda");
  // A later change of the order keeps the completed words.
  await reviseOrder(business, company, seller, made.quote, next, {
    kind: "vendite.product",
    priceId: common,
    category: "standard",
    body: "Consegna",
    quantity: 1,
  });
  expect((await orderText(made.quote))?.[0], "kept").toBe(body);
  // Nobody can rewrite the note, not even with direct SQL.
  for (const sql of [
    "update weft.order_completions set confirmed_by='X'",
    "delete from weft.order_completions",
  ])
    expect(await direct(sql, []), sql).toBe("42501");
});

it("takes one completion for each part, and says that the order changed to the second person", async () => {
  const made = await sold(shelf("oak", 100, halves("later", "later")));
  const both = await Promise.all([
    outcome(complete(made)),
    outcome(complete(made, { values: { finish: "oil" } })),
  ]);
  expect(both.sort(), "together").toEqual(["order_changed", "saved"]);
  expect(await outcome(complete(made, { part: "left" })), "old page").toBe("order_changed");
  const order = (await production(made.quote))?.order as string;
  expect(await outcome(complete({ ...made, order })), "again").toBe("QuoteInputError");
  expect(await outcome(complete({ ...made, order }, { part: "left" })), "the other").toBe("saved");
});

it("refuses a completion that the card or the note does not allow", async () => {
  const made = await sold();
  const tries = async (change: object) => outcome(complete(made, change));
  expect(await tries({ values: { finish: "later" } }), "still open").toBe("incomplete 1 Right");
  expect(await tries({ values: {} }), "nothing").toBe("incomplete 1 Right Finish");
  expect(await tries({ values: { finish: "paint" } }), "no colour").toBe(
    "incomplete 1 Right Colour",
  );
  expect(await tries({ values: { finish: "raw", part: "left" } }), "another part").toBe(
    "QuoteInputError",
  );
  expect(await tries({ part: "left" }), "a signed part").toBe("QuoteInputError");
  expect(await tries({ part: "none" }), "no part").toBe("QuoteInputError");
  for (const on of ["2020-01-01", "2199-01-01"])
    expect(await tries({ on }), on).toBe("confirmation_date");
  for (const change of [
    { confirmedBy: " " },
    { confirmedBy: "x".repeat(121) },
    { confirmedBy: "a\nb" },
    { via: "guess" },
    { on: "2026-02-30" },
  ])
    expect(await tries(change), JSON.stringify(change)).toBe("QuoteInputError");
  const withdrawn = changed((r) => {
    Object.assign(r.rows[3] as object, { is: "production" });
    r.rows.push({ when: { finish: { in: ["raw"] } }, is: "withdrawn" });
  });
  await rules(withdrawn);
  expect(await tries({}), "withdrawn since").toBe("withdrawn 1 Right");
  const offered = (await production(made.quote))?.waiting[0]?.fields?.[0];
  expect(offered, "choices").toMatchObject({ key: "finish", required: true });
  expect(
    Object.keys((offered as unknown as { values: object }).values),
    "only allowed choices",
  ).toEqual(["oil", "paint"]);
  await admin.query("update weft.plugins set state='disabled' where plugin_id=$1", [PLUGIN]);
  expect(await tries({}), "plugin off").toMatch(/^plugin_off/);
  expect((await production(made.quote))?.waiting[0], "page").toMatchObject({
    problem: "plugin_off",
  });
  expect(await source(made.quote), "still closed").not.toBe("given");
  expect(await waits(made.quote), "still waits").toBe(true);
  await admin.query("update weft.plugins set state='enabled' where plugin_id=$1", [PLUGIN]);
  await rules(TO_DO);
  expect(await tries({}), "allowed").toBe("saved");
});

it("lets only who may work on the order complete it", async () => {
  await changeDeliveryDays(business, company, owner, 5);
  const made = await sold();
  await changeDeliveryDays(business, company, owner, null);
  const site = await homeSite();
  const clerk = await actor(
    await createPerson(business, company, owner, { name: "Lia", email: "lia@example.test" }, hash),
  );
  await setPersonSites(business, company, owner, clerk.id, [site]);
  const role = async (name: string, fields: string[], operation = "read") => {
    const id = await createCustomRole(business, company, owner, {
      name,
      required: false,
      bundles: [
        { resource: "contact", operation: "read", fields: ["name"], scope: "site" },
        { resource: "quote", operation: "read", fields, scope: "site" },
        ...(operation === "read"
          ? []
          : [{ resource: "quote", operation, fields: ["lines"], scope: "site" }]),
      ],
    } as never);
    await setPersonRoles(business, company, owner, clerk.id, [id]);
  };
  await role("Titoli", ["title"]);
  expect(await production(made.quote, clerk), "titles").toBeNull();
  expect(await readOrder(business, company, clerk, made.quote)).toBeNull();
  await role("Letture", ["title", "lines"]);
  const read = await production(made.quote, clerk);
  expect(read, "reader").toMatchObject({ canComplete: false, waiting: [{ fields: null }] });
  expect((await readOrder(business, company, clerk, made.quote))?.delivery?.days).toBe(5);
  expect(await outcome(complete(made, {}, clerk)), "reader saves").toBe("QuoteDeniedError");
  expect(await waits(made.quote)).toBe(true);
});

it("waits for no line that the order lost, and gives the notes in the export of a person", async () => {
  const site = await homeSite();
  const buyer = await createContact(business, company, owner, {
    kind: "person",
    name: "Nives Rosa",
    siteId: site,
  });
  await rules(TO_DO);
  const quote = await createQuote(business, company, owner, buyer, "Esportazione");
  await add(quote, LATER, {}, owner);
  await add(quote, LATER, {}, owner);
  await accept(quote, owner);
  await changeDeliveryDays(business, company, owner, 10);
  const order = await createOrder(business, company, owner, quote);
  await changeDeliveryDays(business, company, owner, null);
  const [first, second] = await stored(quote);
  const on = (await production(quote, owner))?.window?.to as string;
  const next = await complete({ quote, order, line: first?.id }, { on }, owner);
  expect(await orderText(quote, owner), "one line").toEqual([
    "Mensola Rovere 100 cm; Sinistra: Olio; Destra: Grezza",
    "Mensola Rovere 100 cm; Sinistra: Olio; Destra: Da scegliere · da completare",
  ]);
  expect(await waits(quote), "the second line").toBe(true);
  await reviseOrder(business, company, owner, quote, next, { remove: second?.id });
  expect(await waits(quote), "removed").toBe(false);
  expect((await readOrder(business, company, owner, quote, next))?.delivery?.dueOn).toBeNull();
  expect((await readOrder(business, company, owner, quote))?.delivery?.dueOn).toEqual(
    expect.any(String),
  );
  // The note of another person is not in this export.
  await complete(await sold(), { confirmedBy: "Un Altro" });
  const confirmations = async (person: string) => {
    const exported = await personRights(business, company, owner, person, "export");
    return (exported as { data: Record<string, unknown> }).data.orderConfirmations;
  };
  const note = {
    order: expect.any(String),
    revision: 2,
    line: "Mensola Rovere 100 cm; Sinistra: Olio; Destra: Grezza",
    confirmedBy: "Zelda Conferma",
    way: "phone",
    date: on,
    written: expect.any(String),
  };
  expect(await confirmations(buyer), "export").toEqual([note]);

  // A contact with an order is never absorbed, so it is the one that stays. The order stops the
  // erasure of the whole person, with the other contact, before anything goes.
  const absorbed = await createContact(business, company, owner, {
    kind: "person",
    name: "Nives R.",
    siteId: site,
  });
  await mergeContacts(business, company, owner, buyer, absorbed);
  expect(await confirmations(buyer), "merged").toEqual([note]);
  expect(await personRights(business, company, owner, buyer, "erase", 2), "erasure").toMatchObject({
    review: true,
  });
  const { rows } = await admin.query(
    `select (select count(*)::int from weft.contacts where id in ($1,$2) and erased_at is null) people,
       (select array_agg(confirmed_by) from weft.order_completions where quote_id=$3) notes`,
    [buyer, absorbed, quote],
  );
  expect(rows, "nothing went").toEqual([{ people: 2, notes: ["Zelda Conferma"] }]);
});

/** A proposal of one plank with these two parts, for this key. */
const plank = (key: string, left: string, right: string, more: Parameters<typeof ask>[2] = {}) =>
  ask(key, [line(shelf("oak", 100, halves(left, right)))], more);
const fill = (quote: string, choice: object, by = seller) =>
  completeQuoteLinePart(business, company, by, { quote, ...choice } as never);

it("opens the completion of a draft for a key that fills only its open parts", async () => {
  await rules(TO_DO);
  const key = randomUUID();
  const quote = await free(key, "new");
  await keep(quote, [line(shelf("oak", 100, halves("later", "later")), { quantity: 2 })]);
  const [saved] = await stored(quote);
  const written = [await count("quote_lines"), await count("action_attempts")];
  const one = { line: saved.id, part: "right", values: { finish: "raw" } };
  const opened = await plank(key, "later", "raw");
  expect(opened, "one part").toEqual({
    status: "fill",
    quote: expect.objectContaining({ id: quote }),
    order: null,
    fill: [one],
  });
  expect(await plank(key, "later", "raw"), "a second press").toEqual(opened);
  expect(await plank(key, "oil", "raw"), "two parts").toMatchObject({
    fill: [{ ...one, part: "left", values: { finish: "oil" } }, one],
  });
  expect((await plank(key, "later", "later")).status, "nothing new").toBe("same");
  expect(
    [await count("quote_lines"), await count("action_attempts")],
    "nothing is written",
  ).toEqual(written);
  // A choice that the card refuses opens nothing.
  expect(await outcome(plank(key, "later", "paint")), "refused").toBe("incomplete 1 Right Colour");
  expect((await production(quote))?.canComplete, "draft").toBe(true);

  // Nothing changes in a draft that the customer has, for example in a letter.
  await admin.query(
    `insert into weft.quote_letters(company_id,quote_id,revision,body,body_hash,send_state)
       values ($1,$2,1,'Buongiorno',sha256('a'),'sent')`,
    [company, quote],
  );
  expect(await outcome(plank(key, "later", "raw")), "held").toBe("QuoteHeldError");
  expect(await outcome(fill(quote, one)), "held save").toBe("QuoteHeldError");
  expect((await stored(quote))[0], "held line").toEqual(saved);
  await admin.query("update weft.quote_letters set send_state='approved' where quote_id=$1", [
    quote,
  ]);

  // The price of the list is another one now. The line keeps the one that it was saved with.
  const amount = async () =>
    (
      await admin.query(
        "select unit_minor,quantity,net_minor,vat_minor,gross_minor from weft.quote_lines where quote_id=$1",
        [quote],
      )
    ).rows;
  const before = await amount();
  const listed = price("oak 100");
  await admin.query("update weft.prices set amount_minor=amount_minor+100 where id=$1", [
    listed.id,
  ]);
  try {
    expect(await outcome(fill(quote, one)), "price kept").toBe("saved");
  } finally {
    await admin.query("update weft.prices set amount_minor=amount_minor-100 where id=$1", [
      listed.id,
    ]);
  }
  expect(await amount(), "the amounts").toEqual(before);
  const [now] = await stored(quote);
  expect(now, "the line").toMatchObject({ id: saved.id, price_id: saved.price_id });
  expect(now.data.parts).toEqual(halves("later", "raw"));
  expect(now.body).toBe(
    "Mensola Rovere 100 cm; Sinistra: Da scegliere · da completare; Destra: Grezza",
  );
  // The part is closed now: the second tablet and another value change nothing.
  expect(await outcome(fill(quote, one)), "twice").toBe("quote_changed");
  expect((await plank(key, "later", "oil")).status, "a closed part").toBe("different");
  expect((await plank(key, "later", "raw")).status, "the same").toBe("same");
  expect((await plank(key, "oil", "raw")).status, "the other part").toBe("fill");
  // The next revision of the quote is still the one of the key.
  const revised = await reviseQuote(business, company, seller, quote);
  expect(await plank(key, "oil", "raw"), "revised").toMatchObject({
    status: "fill",
    quote: { id: revised },
  });
  const [copy] = await stored(revised);
  const left = { line: copy.id, part: "left", values: { finish: "oil" } };
  expect(await outcome(fill(quote, { ...left, line: now.id })), "old").toBe("quote_changed");
  expect(await outcome(fill(revised, { ...left, values: { finish: "later" } })), "still open").toBe(
    "incomplete 1 Left",
  );
  await fill(revised, left);
  expect((await production(revised))?.waiting, "complete").toEqual([]);
  expect((await plank(key, "oil", "raw")).status, "still the key").toBe("same");
  await accept(revised);
  expect(await outcome(fill(revised, left)), "signed").toBe("quote_changed");
});

it("opens the completion of an order for a key, and only for who may complete it", async () => {
  await rules(TO_DO);
  const key = randomUUID();
  const quote = await free(key, "new");
  await keep(quote, [line(shelf("oak", 100, halves("later", "later")))]);
  await accept(quote);
  expect((await plank(key, "later", "raw")).status, "no order yet").toBe("same");
  const order = await createOrder(business, company, seller, quote);
  const id = (await stored(quote))[0]?.id;
  const one = { line: id, part: "right", values: { finish: "raw" } };
  expect(await plank(key, "later", "raw"), "order").toMatchObject({
    status: "fill",
    order,
    fill: [one],
  });
  const clerk = await actor(
    await createPerson(
      business,
      company,
      owner,
      { name: "Rita", email: "rita@example.test" },
      hash,
    ),
  );
  await setPersonSites(business, company, owner, clerk.id, [await homeSite()]);
  const reads = await createCustomRole(business, company, owner, {
    name: "Solo lettura",
    required: false,
    bundles: [
      { resource: "contact", operation: "read", fields: ["name"], scope: "site" },
      { resource: "quote", operation: "read", fields: ["title", "lines"], scope: "site" },
    ],
  } as never);
  await setPersonRoles(business, company, owner, clerk.id, [reads]);
  expect(await plank(key, "later", "raw", { by: clerk }), "a reader").toEqual({ status: "exists" });
  expect((await plank(key, "later", "later", { by: clerk })).status, "reads").toBe("same");
  expect(await outcome(fill(quote, one, clerk)), "a reader fills").not.toBe("saved");
  // The other tablet fills one part. The next press has the order of now, and only the other part.
  const next = await complete({ quote, order, line: id });
  expect(await plank(key, "oil", "raw"), "one left").toMatchObject({
    status: "fill",
    order: next,
    fill: [{ line: id, part: "left", values: { finish: "oil" } }],
  });
  expect((await plank(key, "later", "oil")).status, "a completed part").toBe("same");
});

it("gives each saved line the proposed line that changes it least", async () => {
  await rules(TO_DO);
  const key = randomUUID();
  const quote = await free(key, "new");
  await keep(quote, [line(LATER), line(LATER)]);
  await accept(quote);
  const order = await createOrder(business, company, seller, quote);
  const [first, second] = await stored(quote);
  await complete({ quote, order, line: first.id });
  const both = (...rights: string[]) =>
    ask(
      key,
      rights.map((right) => line(shelf("oak", 100, halves("oil", right)))),
    );
  const other = [{ line: second.id, part: "right", values: { finish: "oil" } }];
  expect(await both("raw", "oil"), "in order").toMatchObject({ status: "fill", fill: other });
  expect(await both("oil", "raw"), "turned").toMatchObject({ status: "fill", fill: other });
  expect((await both("later", "raw")).status, "nothing for the open one").toBe("same");
  // Another value that the card leaves for production is no choice.
  await rules(
    changed((r) => {
      const row = r.rows[3];
      if (row) row.is = "production";
      r.rows.push({ when: { finish: { in: ["oil"] } }, is: "production" });
    }),
  );
  expect((await both("raw", "oil")).status, "another open value").toBe("same");
});

it("lets only who may write the quote fill a part of a draft", async () => {
  await rules(TO_DO);
  const quote = await draft("Bozza");
  await add(quote, LATER);
  const [saved] = await stored(quote);
  const choice = { line: saved.id, part: "right", values: { finish: "raw" } };
  const clerk = await actor(
    await createPerson(
      business,
      company,
      owner,
      { name: "Ada", email: "drafts.elsewhere@example.test" },
      hash,
    ),
  );
  await setPersonSites(business, company, owner, clerk.id, [
    await createSite(business, company, owner, "Altrove"),
  ]);
  const sales = (await readRoles(business, company, owner)).find((r) => r.readyKey === "sales");
  await setPersonRoles(business, company, owner, clerk.id, [sales?.id as string]);
  expect(await outcome(fill(quote, choice, clerk)), "another site").toBe("QuoteDeniedError");
  const extra = { ...choice, values: { finish: "raw", part: "left" } };
  expect(await outcome(fill(quote, extra)), "another part").not.toBe("saved");
  expect(await outcome(fill(quote, { ...choice, part: "left" })), "a closed part").toBe(
    "quote_changed",
  );
  expect((await stored(quote))[0], "unchanged").toEqual(saved);
  await fill(quote, choice);
  expect((await stored(quote))[0].data.parts).toEqual(halves("oil", "raw"));
});

it("finds the quote of a key whatever completed its open part", async () => {
  await rules(TO_DO);
  const key = randomUUID();
  const open = [line(LATER), line(shelf("pine", 80, whole("raw")))];
  const id = await free(key, "new");
  await keep(id, open);
  await accept(id);
  const order = await createOrder(business, company, seller, id);
  await complete({ quote: id, order, line: (await stored(id))[0]?.id });
  const asks = async (left: string, right: string) =>
    (await ask(key, [line(shelf("oak", 100, halves(left, right))), open[1] as CheckedLineInput]))
      .status;
  for (const right of ["later", "raw", "oil"]) expect(await asks("oil", right), right).toBe("same");
  expect(await asks("raw", "raw"), "a signed part").toBe("different");
  // Two lines that differ only in the open part of one: each finds its own.
  const twin = randomUUID();
  const lines = [line(LATER), line(shelf("oak", 100, halves("oil", "raw")))];
  await keep(await free(twin, "twins"), lines);
  const pair = (one: string, two: string) =>
    ask(
      twin,
      [one, two].map((right) => line(shelf("oak", 100, halves("oil", right)))),
    );
  expect((await pair("oil", "raw")).status, "in order").toBe("fill");
  expect((await pair("raw", "oil")).status, "turned").toBe("fill");
  expect((await pair("oil", "oil")).status, "none for the closed line").toBe("different");
  const double = randomUUID();
  await keep(await free(double, "double"), [line(LATER), line(LATER)]);
  const twice = [halves("oil", "raw"), halves("raw", "raw")].map((x) => line(shelf("oak", 100, x)));
  expect((await ask(double, twice)).status, "one line for two").toBe("different");
});

it("shows no open parts on a database without the function", async () => {
  const name = "weft.order_production(uuid)";
  await admin.query(`alter function ${name} rename to order_production_away`);
  try {
    expect(await production(randomUUID())).toBeNull();
  } finally {
    await admin.query("alter function weft.order_production_away(uuid) rename to order_production");
  }
});

it("ignores the proposed category on included prices in the preview, save and facts", async () => {
  await installIncluded(business, company, owner);
  await selectRegime(business, company, owner, "fy");
  try {
    await checkRegime(business, company, owner, "com.example.tax-fy");
    const proposed = PAIR.map((one) => ({ ...one, category: "standard" }));
    const shown = await box(proposed);
    expect(seenTotal(shown.totals)).toEqual({ payableMinor: "49000" });
    expect(JSON.stringify(shown.lines)).not.toMatch(/category|netMinor|vatMinor|rateBps/);
    const id = randomUUID();
    expect(await keep(id, proposed)).toEqual({ quoteId: id });
    expect((await readQuoteDocument(business, company, seller, id))?.totals).toEqual(shown.totals);
    expect(await count("quote_line_facts", "quote_id=$1 and category is not null", [id])).toBe(0);
  } finally {
    await selectRegime(business, company, owner, "it");
  }
});

it("protects the entire mixed quote in either order even after the kind provider stops", async () => {
  const mixed = [await draft(), await draft()];
  for (const [i, q] of mixed.entries()) {
    if (i === 0) await plain(q);
    await add(q, shelf("oak", 80, whole("raw")));
    if (i === 1) await plain(q);
  }
  const ordinary = await draft();
  await plain(ordinary);
  await changeQuoteEditions(business, company, owner, {
    operation: "scope",
    counter: 0,
    kinds: [KIND],
  });
  const print = (id: string) => printQuote(business, company, seller, id, "it", root);
  for (const q of mixed) await expect(print(q)).rejects.toBeInstanceOf(QuoteTextsMissingError);
  await admin.query("update weft.plugins set state='disabled' where plugin_id=$1", [PLUGIN]);
  for (const q of mixed) await expect(print(q)).rejects.toBeInstanceOf(QuoteTextsMissingError);
  expect((await print(ordinary)).id).toBeTruthy();
}, 30000);
