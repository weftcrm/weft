// SPDX-License-Identifier: AGPL-3.0-only

// A free line and a price for this customer only, against a real database (migration line_price):
// the quotes that exist keep every amount, every place gives the same amount, the history says who
// set a price and takes it back, and the customer never meets the list price.
//
// Only invented people of "Bottega Esempio" appear, at example.test.
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { loadShippedMigrations, migrate } from "../../src/admin.ts";
import { asViewer } from "../../src/contacts.ts";
import {
  addQuoteLine,
  BUSINESS_ROLE,
  type CatalogPrice,
  changeQuoteRule,
  checkRegime,
  createContact,
  createOrder,
  createOwner,
  createPerson,
  createPriceList,
  createProduct,
  createQuote,
  createSite,
  createVariant,
  decideShareText,
  deliveryDays,
  installOfficialPlugin,
  issueInstallCode,
  listPrices,
  listShareFreeTexts,
  MIGRATOR_ROLE,
  performAction,
  personRights,
  priceQuoteLine,
  type QuoteLineInput,
  type QuoteRule,
  RUNTIME_ROLE,
  readOrder,
  readPayments,
  readQuoteDocument,
  readQuoteLinePrices,
  readReceivables,
  readRecordHistory,
  readRoles,
  removeQuoteLine,
  reviseOrder,
  reviseQuote,
  selectRegime,
  setPersonRoles,
  setPersonSites,
  setPrice,
  undoHistory,
  VENDITE_ID,
  withCompany,
} from "../../src/index.ts";
import * as gate from "../../src/plugin-runner/gate.ts";
import {
  loadPrintFonts,
  loadPrintTemplate,
  printContent,
  renderQuotePdf,
} from "../../src/print.ts";
import { printInputOf } from "../../src/quote-print.ts";
import {
  createTestDatabase,
  openFullSession,
  type TestDatabase,
  type WebActor,
} from "../../src/testing.ts";
import { acceptQuoteFixture } from "../paper-fixture.ts";
import { PRICE_MUTANTS } from "./line-price.mutants.ts";
import { containsCode } from "./plaintext.ts";
import { applyMutant } from "./record-permission.mutants.ts";

const COMPANY = randomUUID();
const PRODUCT = "vendite.product";
const NOTE = "vendite.note";
let database: TestDatabase;
let business: pg.Pool;
let runtime: pg.Pool;
let admin: pg.Client;
let files: string;
let owner: WebActor;
/** Giulia sells in Milano, Rita only reads there, Luca sells in Torino. */
let giulia: WebActor;
let rita: WebActor;
let luca: WebActor;
let anna: string;
let milano: string;
/** A price with tax inside, one without, and the variant and list of the first. */
let gross: string;
let net: string;
let sold: { list: string; variant: string };
let barrier: { mockRestore(): void } | undefined;
/** The documents of the quotes that existed before the migration, as they were then. */
const before = new Map<string, unknown>();
/** What a price that a person sets met before the migration. */
const early: unknown[] = [];

const hash = async () => "hash-of-a-fixture-password";
const signedIn = async (id: string): Promise<WebActor> => ({
  kind: "user",
  id,
  credential: { kind: "web", session: await openFullSession(database, id) },
});
const sql = async <Row extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await admin.query<Row>(text, values)).rows;
/** "done", or the name of the error. */
const outcome = (call: Promise<unknown>) =>
  call.then(
    () => "done",
    (error: unknown) => (error as Error).name,
  );
const stored = async (quote: string) =>
  (
    await sql(
      `select to_jsonb(l)-'{list_minor,discount_minor,base_minor,surcharge_bps,surcharge_group,custom_size}'::text[] as line from weft.quote_lines l where quote_id=$1 order by position`,
      [quote],
    )
  ).map((row) => row.line);
const document = async (quote: string, person = giulia) => {
  const found = await readQuoteDocument(business, COMPANY, person, quote);
  if (!found?.totals) throw new Error("no totals");
  return { ...found, totals: found.totals };
};
const line = (own: Partial<QuoteLineInput>): QuoteLineInput => ({
  kind: PRODUCT,
  priceId: gross,
  category: "standard",
  body: "Sedia",
  quantity: 1,
  ...own,
});
const freeLine = (minor: bigint, more: Partial<QuoteLineInput> = {}) =>
  line({ kind: NOTE, priceId: null, body: "Consegna", own: { minor }, vatIncluded: true, ...more });
const draft = (discount = 0) =>
  createQuote(business, COMPANY, giulia, anna, "Preventivo", null, discount);
const add = (quote: string, input: QuoteLineInput, person = giulia) =>
  addQuoteLine(business, COMPANY, person, quote, input);
const setTo = (quote: string, id: string, seen: bigint, minor: bigint | null, person = giulia) =>
  priceQuoteLine(business, COMPANY, person, quote, {
    id,
    seenMinor: seen.toString(),
    own: minor === null ? null : { minor },
  });
const beside = (quote: string, person = giulia) =>
  readQuoteLinePrices(business, COMPANY, person, quote);
const history = async (quote: string) =>
  (await readRecordHistory(business, COMPANY, giulia, "quote", quote, null))?.rows ?? [];
/** The price of the first list as a person sees it now. */
const listed = async () =>
  (await listPrices(business, COMPANY, owner)).find((row) => row.id === gross) as CatalogPrice;
/** What a function says to Giulia. */
const said = (name: string, quote: string) =>
  asViewer(business, COMPANY, giulia, async (client) => {
    const { rows } = await client.query(`select weft.${name}($1) as value`, [quote]);
    return rows[0]?.value;
  });
async function ordered(quote: string) {
  async function* upload() {
    yield Buffer.from(
      '--sheet\r\nContent-Disposition: form-data; name="file"; filename="signed.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.7\nsigned sheet\r\n--sheet--\r\n',
    );
  }
  const form = "multipart/form-data; boundary=sheet";
  await acceptQuoteFixture(runtime, business, COMPANY, giulia, quote, upload(), form, files, null);
  return createOrder(business, COMPANY, giulia, quote);
}

beforeAll(async () => {
  database = await createTestDatabase({ migrate: false });
  business = database.pool(BUSINESS_ROLE);
  runtime = database.pool(RUNTIME_ROLE);
  admin = await database.connect("admin");
  const migrator = await database.connect(MIGRATOR_ROLE);
  const shipped = await loadShippedMigrations();
  await migrate(
    migrator,
    shipped.slice(
      0,
      shipped.findIndex((item) => item.name.endsWith("_line_price")),
    ),
  );
  await withCompany(runtime, COMPANY, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [COMPANY]),
  );
  const code = await issueInstallCode(runtime, COMPANY);
  owner = await signedIn(
    await createOwner(runtime, COMPANY, { code, name: "Paolo", email: "paolo@example.test" }, hash),
  );
  milano = await createSite(business, COMPANY, owner, "Milano");
  const torino = await createSite(business, COMPANY, owner, "Torino");
  await setPersonSites(business, COMPANY, owner, owner.id, [milano, torino]);
  const roles = await readRoles(business, COMPANY, owner);
  const member = async (name: string, key: string, site: string) => {
    const email = `${name.toLowerCase()}@example.test`;
    const id = await createPerson(business, COMPANY, owner, { name, email }, hash);
    const role = roles.find((item) => item.readyKey === key)?.id as string;
    await setPersonRoles(business, COMPANY, owner, id, [role]);
    await setPersonSites(business, COMPANY, owner, id, [site]);
    return signedIn(id);
  };
  giulia = await member("Giulia", "sales", milano);
  rita = await member("Rita", "read_only", milano);
  luca = await member("Luca", "sales", torino);
  await installOfficialPlugin(business, COMPANY, owner, "com.weft.tax-it");
  await installOfficialPlugin(business, COMPANY, owner, "com.weft.tax-sm");
  barrier = vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  await installOfficialPlugin(business, COMPANY, owner, VENDITE_ID);
  await selectRegime(business, COMPANY, owner, "it");
  files = await mkdtemp(path.join(tmpdir(), "weft-line-price-"));
  const product = await createProduct(business, COMPANY, owner, "Sedia");
  const variant = await createVariant(business, COMPANY, owner, product, "Rovere");
  const inside = await createPriceList(business, COMPANY, owner, "Privati", "EUR", true);
  const outside = await createPriceList(business, COMPANY, owner, "Aziende", "EUR", false);
  await setPrice(business, COMPANY, owner, inside, variant, 10_001n);
  await setPrice(business, COMPANY, owner, outside, variant, 8_333n);
  const prices = await listPrices(business, COMPANY, owner);
  gross = prices.find((row) => row.priceListId === inside)?.id as string;
  net = prices.find((row) => row.priceListId === outside)?.id as string;
  sold = { list: inside, variant };
  anna = await createContact(business, COMPANY, giulia, {
    kind: "person",
    name: "Anna Bianchi",
    siteId: milano,
  });
  for (const rule of ["none", "before_tax", "after_tax"] as const) {
    await changeQuoteRule(business, COMPANY, owner, rule);
    const quote = await draft(rule === "none" ? 0 : 725);
    await add(quote, line({ quantity: 3, discountBps: 1_333 }));
    await add(quote, line({ priceId: net, category: "reduced", quantity: 7 }));
    await add(quote, line({ priceId: net, category: "super_reduced", discountBps: 50 }));
    await add(quote, line({ kind: NOTE, priceId: null, category: null, body: "Solo testo" }));
    if (rule === "after_tax") {
      const order = await ordered(quote);
      // A new process on a database that is not migrated yet.
      for (const own of [line({ own: { minor: 1n } }), freeLine(1n)])
        early.push(
          await outcome(reviseOrder(business, COMPANY, giulia, quote, order, own)),
          await outcome(add(await draft(), own)),
        );
      const saved = await sql("select from weft.order_revisions where quote_id=$1", [quote]);
      early.push(saved.length);
    }
    before.set(quote, { lines: await stored(quote), shown: await document(quote) });
  }
  await changeQuoteRule(business, COMPANY, owner, "none");
  await migrate(
    migrator,
    shipped.filter(({ version }) => version <= 182),
  );
  const pending = await draft();
  expect(await outcome(add(pending, freeLine(1n, { body: "Consegna ❤️" })))).toBe("QuotePriceError");
  await add(pending, freeLine(1n, { body: "Consegna" }));
  await migrate(
    migrator,
    shipped.filter(({ version }) => version <= 184),
  );
  expect(await deliveryDays(business, COMPANY, owner)).toBeNull();
  await ordered(pending);
  expect((await readOrder(business, COMPANY, giulia, pending))?.delivery).toBeUndefined();
  await migrate(migrator, shipped);
  await applyMutant(admin, PRICE_MUTANTS, process.env.WEFT_RECORD_MUTANT);
});

// A test may leave another country and another rule for discounts behind.
beforeEach(async () => {
  await selectRegime(business, COMPANY, owner, "it");
  await changeQuoteRule(business, COMPANY, owner, "none");
});

afterAll(async () => {
  barrier?.mockRestore();
  await database?.drop();
  if (files) await rm(files, { recursive: true });
});

/** The same line worked out here, with whole numbers: half a cent goes up. */
const half = (a: bigint, b: bigint) => (2n * a + b) / (2n * b);
function worked(
  unit: bigint,
  quantity: number,
  included: boolean,
  rate: number,
  cut: number,
  whole = 0,
) {
  let amount = half(unit * BigInt(quantity) * BigInt(10_000 - cut), 10_000n);
  if (whole) amount = half(amount * BigInt(10_000 - whole), 10_000n);
  const base = included ? half(amount * 10_000n, BigInt(10_000 + rate)) : amount;
  const vat = included ? amount - base : half(amount * BigInt(rate), 10_000n);
  return { net: base, vat, gross: base + vat };
}
const sum = (values: bigint[]) => values.reduce((a, b) => a + b, 0n);

it("keeps every amount of the quotes that existed", async () => {
  expect(before.size).toBe(3);
  for (const [quote, old] of before) {
    expect({ lines: await stored(quote), shown: await document(quote) }, "same").toEqual(old);
    expect(await beside(quote), "nothing beside").toEqual({});
  }
});

it("saves no price that a person set before the migration, instead of the list price", () => {
  expect(early).toHaveLength(5);
  expect(early.slice(0, 4), "refused").not.toContain("done");
  expect(early[4], "revisions of the order").toBe(1);
});

/** A line of the list, two for this customer, and three free ones, with every rate and both ways. */
async function everyLine(rule: QuoteRule, whole: number, rates: [string, number][]) {
  await changeQuoteRule(business, COMPANY, owner, rule);
  const quote = await draft(whole);
  const [a, b, c] = [0, 1, 2].map((n) => rates[n % rates.length] as [string, number]);
  if (!a || !b || !c) throw new Error("no rates");
  const cut = rule === "before_tax" ? whole : 0;
  const lines = [
    [line({ category: a[0], quantity: 3 }), worked(10_001n, 3, true, a[1], 0, cut)],
    [
      line({ category: a[0], quantity: 3, discountBps: 1_333, own: { minor: 9_377n } }),
      worked(9_377n, 3, true, a[1], 1_333, cut),
    ],
    [
      // Above the list price is allowed.
      line({ priceId: net, category: b[0], quantity: 7, own: { minor: 8_335n } }),
      worked(8_335n, 7, false, b[1], 0, cut),
    ],
    [freeLine(4_999n, { category: a[0] }), worked(4_999n, 1, true, a[1], 0, cut)],
    [
      freeLine(1_555n, { category: b[0], quantity: 3, vatIncluded: false }),
      worked(1_555n, 3, false, b[1], 0, cut),
    ],
    [freeLine(3_333n, { category: c[0], quantity: 2 }), worked(3_333n, 2, true, c[1], 0, cut)],
    [
      line({ kind: NOTE, priceId: null, category: null, body: "Solo testo" }),
      { net: 0n, vat: 0n, gross: 0n },
    ],
  ] as const;
  for (const [input] of lines) await add(quote, input);
  return { quote, parts: lines.map(([, part]) => part) };
}

it.each([
  ["it", "none", 0],
  ["it", "before_tax", 725],
  ["it", "after_tax", 725],
  ["sm", "before_tax", 725],
  ["sm", "after_tax", 333],
] as const)("gives one amount everywhere: %s %s", async (regime, rule, whole) => {
  await selectRegime(business, COMPANY, owner, regime);
  if (regime === "sm") await checkRegime(business, COMPANY, owner, "com.weft.tax-sm");
  const rates: [string, number][] =
    regime === "sm"
      ? [["ordinary", 1_700]]
      : [
          ["standard", 2_200],
          ["reduced", 1_000],
          ["super_reduced", 400],
        ];
  const { quote, parts } = await everyLine(rule, whole, rates);
  const shown = await document(quote);
  expect(shown.totals.grossMinor, "screen").toBe(sum(parts.map((part) => part.gross)));
  expect(
    shown.lines.map(({ money }) => ({
      net: BigInt(money?.netMinor ?? 0),
      vat: BigInt(money?.vatMinor ?? 0),
      gross: BigInt(money?.grossMinor ?? 0),
    })),
    "lines",
  ).toEqual(parts);
  const due = shown.totals.payableMinor;
  if (rule === "after_tax") expect(due).toBeLessThan(shown.totals.grossMinor);
  else expect(due).toBe(shown.totals.grossMinor);
  const next = await reviseQuote(business, COMPANY, giulia, quote);
  const revised = await document(next);
  expect(revised.totals, "revision").toEqual(shown.totals);
  expect(
    Object.values(await beside(next)).map((one) => one.list),
    "the list prices of the revision",
  ).toEqual(expect.arrayContaining(["10001", "8333"]));
  const printed = printInputOf(await said("quote_print_source", next), "it");
  expect(printed.money?.payableMinor, "print").toBe(due);
  expect(printed.lines.map((one) => one.text)).toContain("Consegna");
  // The page of the print, which the order document of a plugin reads too.
  const template = await loadPrintTemplate();
  const row = printContent(template, printed).lines.find((one) => one.text === "Consegna");
  for (const part of ["unit", "mode", "vat", "total"] as const)
    expect(row?.[part], `free line on paper: ${part}`).toBeTruthy();
  const file = await renderQuotePdf(template, await loadPrintFonts(), printed);
  expect(file.bytes.length, "file").toBeGreaterThan(1_000);
  const order = await ordered(next);
  const signed = await readOrder(business, COMPANY, giulia, next);
  expect(signed?.document?.totals?.payableMinor, "order").toBe(due);
  expect((await readPayments(business, COMPANY, giulia, next))?.total, "balance").toBe(
    due.toString(),
  );
  const collect = async () => {
    const page = await readReceivables(business, COMPANY, giulia, { shop: null, after: null });
    return page.rows.find((row) => row.number === signed?.number);
  };
  expect((await collect())?.total, "to collect").toBe(due.toString());
  // A change of the order: one more free line and one more price for this customer.
  const [first] = rates;
  if (!first) throw new Error("no rate");
  const second = await reviseOrder(
    business,
    COMPANY,
    giulia,
    next,
    order,
    freeLine(2_345n, { category: first[0], vatIncluded: false, quantity: 3 }),
  );
  const third = await reviseOrder(
    business,
    COMPANY,
    giulia,
    next,
    second,
    line({ category: first[0], quantity: 3, discountBps: 500, own: { minor: 7_777n } }),
  );
  const cut = rule === "before_tax" ? whole : 0;
  const more = [
    worked(2_345n, 3, false, first[1], 0, cut),
    worked(7_777n, 3, true, first[1], 500, cut),
  ];
  const amended = await readOrder(business, COMPANY, giulia, next, third);
  expect(amended?.document?.totals?.grossMinor, "changed order").toBe(
    shown.totals.grossMinor + sum(more.map((part) => part.gross)),
  );
  const after = amended?.document?.totals?.payableMinor.toString();
  expect((await readPayments(business, COMPANY, giulia, next))?.total, "new balance").toBe(after);
  expect((await collect())?.total, "new amount to collect").toBe(after);
  const added = amended?.document?.lines.at(-1)?.id as string;
  expect((await beside(next))[added]?.list, "list price of the order line").toBe("10001");
});

it("sets a price for one customer and leaves the list and the other quotes alone", async () => {
  const [quote, other] = [await draft(), await draft()];
  const id = await add(quote, line({ quantity: 2 }));
  await add(other, line({}));
  const untouched = {
    other: await document(other),
    prices: await listPrices(business, COMPANY, owner),
  };
  await setTo(quote, id, 10_001n, 7_500n);
  const [own] = (await document(quote)).lines;
  expect(own?.money, "price").toMatchObject({ unitMinor: "7500", grossMinor: "15000" });
  expect((await beside(quote))[id], "beside").toEqual({
    list: "10001",
    own: true,
    checked: false,
  });
  // A price that the list changes later moves neither the line nor what stands beside it.
  await setPrice(business, COMPANY, owner, sold.list, sold.variant, 12_345n, await listed());
  try {
    const next = await reviseQuote(business, COMPANY, giulia, quote);
    const [copied] = (await document(next)).lines;
    expect(copied?.money?.unitMinor, "revision").toBe("7500");
    expect((await beside(next))[copied?.id ?? ""]?.list, "list price of that day").toBe("10001");
    await ordered(next);
    const order = await readOrder(business, COMPANY, giulia, next);
    expect(order?.document?.lines[0]?.money?.unitMinor, "order").toBe("7500");
    expect((await beside(next))[order?.document?.lines[0]?.id ?? ""]?.list, "of the order").toBe(
      "10001",
    );
    expect(await document(other), "other quote").toEqual(untouched.other);
  } finally {
    await setPrice(business, COMPANY, owner, sold.list, sold.variant, 10_001n, await listed());
  }
});

it("goes back to the list price that the line keeps, and counts the discount on the new price", async () => {
  const quote = await draft();
  const id = await add(quote, line({ discountBps: 1_000 }));
  await setTo(quote, id, 10_001n, 20_000n);
  expect((await document(quote)).totals.grossMinor, "discount on the price").toBe(18_000n);
  await setTo(quote, id, 20_000n, null);
  expect((await document(quote)).lines[0]?.money?.unitMinor).toBe("10001");
  expect(await beside(quote), "no price beside").toEqual({});
  // The price of the list, typed by hand, is the list price.
  await setTo(quote, id, 10_001n, 1n);
  await setTo(quote, id, 1n, 10_001n);
  expect(await beside(quote), "the same as the list").toEqual({});
  expect(await outcome(setTo(quote, id, 10_001n, null)), "nothing to go back to").toBe(
    "QuoteInputError",
  );
});

it("says who set a price, from what to what, and undoes it to the same source", async () => {
  const quote = await draft();
  const id = await add(quote, line({}));
  const free = await add(quote, freeLine(3_000n));
  await setTo(quote, id, 10_001n, 9_000n);
  await setTo(quote, id, 9_000n, 8_000n);
  const [last, first, freed, plain] = await history(quote);
  expect(last, "second price").toMatchObject({
    action: "core.quote_line.priced",
    actorName: "Giulia",
    canUndo: true,
    price: {
      text: "Sedia",
      currency: "EUR",
      from: "9000",
      fromList: false,
      to: "8000",
      toList: false,
    },
  });
  expect(first?.price, "first price").toMatchObject({ from: "10001", fromList: true, to: "9000" });
  expect(first?.canUndo, "only the last").toBe(false);
  expect(freed?.price, "free line").toMatchObject({
    text: "Consegna",
    from: null,
    to: "3000",
    toList: false,
  });
  expect(plain?.price, "list price").toBeUndefined();
  expect(plain?.canUndo, "the line is another one now").toBe(false);
  await undoHistory(business, COMPANY, giulia, "quote", quote, last?.id ?? "");
  expect((await beside(quote))[id]?.list, "still for this customer").toBe("10001");
  expect((await document(quote)).lines[0]?.money?.unitMinor).toBe("9000");
  await undoHistory(business, COMPANY, giulia, "quote", quote, first?.id ?? "");
  expect((await document(quote)).lines[0]?.money?.unitMinor).toBe("10001");
  expect(await beside(quote), "the list again").toEqual({});
  const [back] = await history(quote);
  expect(back?.price, "undo").toMatchObject({ from: "9000", to: "10001", toList: true });
  await setTo(quote, free, 3_000n, 4_000n);
  const [raised] = await history(quote);
  await undoHistory(business, COMPANY, giulia, "quote", quote, raised?.id ?? "");
  expect((await document(quote)).lines[1]?.money?.unitMinor, "free line").toBe("3000");
  // The undo of an added line removes it, with its price.
  const extra = await add(quote, line({ own: { minor: 5_000n } }));
  const [added] = await history(quote);
  expect(added?.price, "added with a price").toMatchObject({
    from: "10001",
    fromList: true,
    to: "5000",
  });
  await undoHistory(business, COMPANY, giulia, "quote", quote, added?.id ?? "");
  expect((await document(quote)).lines.map((one) => one.id)).not.toContain(extra);
  await removeQuoteLine(business, COMPANY, giulia, quote, free);
  expect((await document(quote)).lines).toHaveLength(1);
});

it("never gives the list price to a person who may not read the price list", async () => {
  // The rights of Giulia for the whole shop, without the one to read the catalogue.
  const role = randomUUID();
  await sql("insert into weft.roles(company_id,id,name) values ($1,$2,'Senza listino')", [
    COMPANY,
    role,
  ]);
  await sql(
    `insert into weft.role_grants(company_id,role_id,resource,operation,fields,scope)
     select distinct g.company_id,$1::uuid,g.resource,g.operation,g.fields,'site' from weft.role_grants g
       join weft.roles r on r.id=g.role_id where r.ready_key='sales' and g.resource<>'catalog'`,
    [role],
  );
  const id = await createPerson(
    business,
    COMPANY,
    owner,
    { name: "Nora", email: "nora@example.test" },
    hash,
  );
  await setPersonRoles(business, COMPANY, owner, id, [role]);
  await setPersonSites(business, COMPANY, owner, id, [milano]);
  const nora = await signedIn(id);
  const set = (quote: string, line: string, seen: bigint, own: bigint | null) =>
    setTo(quote, line, seen, own, nora);
  const read = async (quote: string) => ({
    beside: await readQuoteLinePrices(business, COMPANY, nora, quote),
    history: (await readRecordHistory(business, COMPANY, nora, "quote", quote, null))?.rows ?? [],
  });
  const quote = await draft();
  const own = await add(quote, line({ own: { minor: 6_543n } }));
  const seen = await read(quote);
  expect(seen.beside, "beside").toEqual({ [own]: { list: null, own: true, checked: false } });
  expect(seen.history[0]?.price, "history").toMatchObject({
    from: null,
    fromList: true,
    to: "6543",
    toList: false,
  });
  expect((await history(quote))[0]?.price?.from, "who may read it").toBe("10001");
  // The way back needs the price list, and nothing of the refusal has the amount.
  expect(await outcome(set(quote, own, 6_543n, null)), "back to the list").toBe("QuoteDeniedError");
  expect((await document(quote)).lines[0]?.money?.unitMinor, "nothing saved").toBe("6543");
  // A price that happens to be the one of the list looks like any other price.
  await set(quote, own, 6_543n, 10_001n);
  const same = await read(quote);
  expect(same.beside, "the same as the list").toEqual({
    [own]: { list: null, own: true, checked: false },
  });
  expect(same.history[0]?.price, "in the history too").toMatchObject({
    to: "10001",
    toList: false,
  });
  // The undo brings back the price that was on the page, and never the one of the list.
  const undo = async (n = 0) =>
    undoHistory(business, COMPANY, nora, "quote", quote, (await read(quote)).history[n]?.id ?? "");
  expect(same.history[0]?.canUndo, "a price for this customer comes back").toBe(true);
  await undo();
  expect((await document(quote)).lines[0]?.money?.unitMinor).toBe("6543");
  await setTo(quote, own, 6_543n, null);
  const back = await read(quote);
  expect(back.history[0]?.price, "somebody went back").toMatchObject({
    from: "6543",
    to: null,
    toList: true,
  });
  await set(quote, own, 10_001n, 9_000n);
  const [last] = (await read(quote)).history;
  expect(last?.price, "from the list").toMatchObject({ from: null, fromList: true, to: "9000" });
  expect(last?.canUndo, "undo to the list").toBe(false);
  expect((await history(quote))[0]?.canUndo, "for who may read it").toBe(true);
  // An order says the same.
  const order = await ordered(quote);
  await reviseOrder(business, COMPANY, giulia, quote, order, line({ own: { minor: 6_000n } }));
  const after = await read(quote);
  expect(containsCode("beside", after.beside, "10001"), "order").toBe(false);
  expect(after.history[0]?.price, "history of the order").toMatchObject({ from: null, to: "6000" });
  // The person who may read the list goes back also from a price that is the same.
  const other = await draft();
  const equal = await add(other, line({ own: { minor: 1n } }));
  await set(other, equal, 1n, 10_001n);
  expect((await beside(other))[equal]?.list).toBe("10001");
  await setTo(other, equal, 10_001n, null);
  expect(await beside(other), "the list again").toEqual({});
});

it("keeps the discount of a line off a free line, on a quote and on an order", async () => {
  const quote = await draft();
  const less = freeLine(10_000n, { discountBps: 1_000 });
  expect(await outcome(add(quote, less)), "core").toBe("QuoteInputError");
  const raw = async (name: string, input: object) =>
    outcome(
      performAction(business, {
        companyId: COMPANY,
        actor: giulia,
        via: "web",
        action: name,
        target: { kind: "quote", id: quote },
        input,
      } as Parameters<typeof performAction>[1]),
    );
  const free = {
    kind: NOTE,
    priceId: null,
    body: "Consegna",
    quantity: 1,
    category: "standard",
    discountBps: 1_000,
    unitMinor: "10000",
    vatIncluded: true,
  };
  const added = { lineId: randomUUID(), ...free };
  expect(await raw("core.quote_line.added@1", added), "quote").toBe("ActionFailedError");
  await add(quote, line({}));
  const order = await ordered(quote);
  const revise = (change: object) => raw("core.order.revised@1", { previous: order, change });
  expect(await revise(free), "order").toBe("ActionFailedError");
  // A removal keeps no list price, whatever else the call says.
  const [kept] = (await document(quote)).lines;
  expect(
    await revise({ remove: kept?.id, priceId: gross, unitMinor: "1" }),
    "a removal saves",
  ).toBe("done");
  const [last] = await sql<{ list_minor: string | null }>(
    "select list_minor from weft.order_revisions where quote_id=$1 order by revision desc limit 1",
    [quote],
  );
  expect(last?.list_minor, "list price of a removal").toBeNull();
});

it("says in the history of an order the price that a change set", async () => {
  const quote = await draft();
  await add(quote, line({}));
  const order = await ordered(quote);
  const change = (input: QuoteLineInput, previous: string) =>
    reviseOrder(business, COMPANY, giulia, quote, previous, input);
  const second = await change(line({ own: { minor: 6_000n } }), order);
  expect(
    await outcome(
      performAction(business, {
        companyId: COMPANY,
        actor: giulia,
        via: "web",
        action: "core.order.revised@1",
        target: { kind: "quote", id: quote },
        input: {
          previous: second,
          change: {
            kind: NOTE,
            priceId: null,
            body: "Con\u200Bsegna",
            quantity: 1,
            category: "standard",
            discountBps: 0,
            unitMinor: "1",
            vatIncluded: true,
          },
        },
      }),
    ),
    "unseen in an order",
  ).toBe("ActionFailedError");
  const third = await change(freeLine(2_000n), second);
  await change(line({}), third);
  const [plain, free, own] = (await history(quote)).filter((row) => row.outcome === "succeeded");
  expect(plain?.price, "list price").toBeUndefined();
  expect(free?.price, "free line").toMatchObject({ text: "Consegna", from: null, to: "2000" });
  expect(own?.price, "own price").toMatchObject({
    from: "10001",
    fromList: true,
    to: "6000",
    toList: false,
  });
});

it("lets only who may write the lines set a price", async () => {
  const quote = await draft();
  const id = await add(quote, line({}));
  for (const person of [rita, luca]) {
    expect(await outcome(setTo(quote, id, 10_001n, 1n, person)), "set").toBe("QuoteDeniedError");
    expect(await outcome(add(quote, freeLine(1n), person)), "free").toBe("QuoteDeniedError");
  }
  await setTo(quote, id, 10_001n, 9_000n);
  expect((await beside(quote, rita))[id]?.list, "who reads the quote").toBe("10001");
  expect(await outcome(beside(quote, luca)), "another shop").toBe("error");
  expect((await document(quote)).lines[0]?.money?.unitMinor).toBe("9000");
});

it("refuses a negative price, a zero that nobody confirmed and text that nobody sees", async () => {
  const quote = await draft();
  const id = await add(quote, line({}));
  expect(await outcome(setTo(quote, id, 10_001n, -1n)), "negative").toBe("QuoteInputError");
  expect(await outcome(add(quote, freeLine(-1n))), "negative free").toBe("QuoteInputError");
  expect(await outcome(setTo(quote, id, 10_001n, 0n)), "zero").toBe("QuotePriceError");
  expect(await outcome(add(quote, freeLine(0n))), "zero free").toBe("QuotePriceError");
  const own = { minor: 0n, zeroConfirmed: true };
  await priceQuoteLine(business, COMPANY, giulia, quote, { id, seenMinor: "10001", own });
  await add(quote, freeLine(0n, { own }));
  expect((await document(quote)).totals.payableMinor, "confirmed").toBe(0n);
  expect(
    await outcome(add(quote, freeLine(1n, { vatIncluded: undefined }))),
    "with or without tax",
  ).toBe("QuoteInputError");
  for (const body of [
    "Con\u200Bsegna",
    "Con\u202Esegna",
    "Consegna\u2060",
    "\u{E0041}Consegna",
    "x\uFEFFx",
  ])
    expect(await outcome(add(quote, freeLine(1n, { body }))), "unseen").toBe("UnseenTextError");
  for (const body of [
    "Consegna ❤️",
    "👨‍👩‍👧‍👦",
    "🇮🇹",
    "👩🏽‍💻",
    "1️⃣",
    "🏴\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}",
  ]) {
    await add(quote, freeLine(1n, { body }));
    expect((await stored(quote)).at(-1)).toMatchObject({ body });
  }
  await add(quote, freeLine(1n, { body: "Consegna\u00A0😀" }));
  expect((await stored(quote)).at(-1), "simple emoji").toMatchObject({ body: "Consegna 😀" });
  // The database keeps the same rules for whoever calls it.
  const unseen = await sql<{ x: boolean }>(
    "select weft.line_unseen(x) as x from unnest($1::text[]) x",
    [
      [
        "\u200D",
        "a\u200Db",
        "1\uFE0F",
        "😀\u200D",
        "😀\u202E😀",
        "Con\u200Bsegna",
        "\u202E",
        "a\u00ADb",
        "\u{E0041}",
        "Consegna, 2° piano – così è 日本 😀",
      ],
    ],
  );
  expect(
    unseen.map((row) => row.x),
    "database",
  ).toEqual([true, true, true, true, true, true, true, true, true, false]);
  const direct = (action: string, input: unknown) =>
    outcome(
      performAction(business, {
        companyId: COMPANY,
        actor: giulia,
        via: "web",
        action,
        target: { kind: "quote", id: quote },
        input,
      }),
    );
  const hidden = {
    kind: NOTE,
    priceId: null,
    body: "Con\u200Bsegna",
    quantity: 1,
    category: "standard",
    discountBps: 0,
    unitMinor: "1",
    vatIncluded: true,
  };
  expect(
    await direct("core.quote_line.added@1", { lineId: randomUUID(), ...hidden }),
    "unseen in the database",
  ).toBe("ActionFailedError");
  await add(quote, freeLine(1n, { body: "<b>Ritiro</b> & 2° piano" }));
  expect((await document(quote)).lines.at(-1)?.text, "plain text").toBe("<b>Ritiro</b> & 2° piano");
});

it("changes no price of a quote that the customer has, or that changed meanwhile", async () => {
  const quote = await draft();
  const id = await add(quote, line({}));
  expect(await outcome(setTo(quote, id, 9_999n, 1n)), "another price on the page").toBe(
    "QuoteLineRefusedError",
  );
  await sql(
    `insert into weft.quote_letters(company_id,quote_id,revision,body,body_hash,send_state)
     values ($1,$2,1,'Buongiorno',sha256('a'),'sent')`,
    [COMPANY, quote],
  );
  expect(await outcome(setTo(quote, id, 10_001n, 1n)), "sent").toBe("QuoteHeldError");
  expect(await outcome(add(quote, freeLine(1n))), "sent, free line").toBe("QuoteHeldError");
  expect(await outcome(add(quote, line({ own: { minor: 1n } }))), "sent, own").toBe(
    "QuoteHeldError",
  );
  const next = await reviseQuote(business, COMPANY, giulia, quote);
  const [copied] = (await document(next)).lines;
  await setTo(next, copied?.id ?? "", 10_001n, 1n);
  expect((await document(quote)).lines[0]?.money?.unitMinor, "the old revision").toBe("10001");
  await ordered(next);
  expect(await outcome(setTo(next, copied?.id ?? "", 1n, 2n)), "accepted").toBe("QuoteHeldError");
});

it("never tells the customer the list price, nor that there was one", async () => {
  const quote = await draft();
  await add(quote, line({ body: "Sedia su misura", own: { minor: 6_543n } }));
  await add(quote, freeLine(2_000n));
  // The person reads each text before it goes on the public page: a free line is among them.
  const texts = (await listShareFreeTexts(business, COMPANY, giulia, quote))?.texts ?? [];
  expect(texts.map((text) => text.original)).toContain("Consegna");
  for (const { hash: digest } of texts)
    await decideShareText(business, COMPANY, giulia, quote, { hash: digest, choice: "include" });
  const shared = await said("quote_share_source", quote);
  expect(JSON.stringify(shared), "public page").toContain("Consegna");
  const order = await ordered(quote);
  await reviseOrder(business, COMPANY, giulia, quote, order, line({ own: { minor: 6_543n } }));
  const seen = {
    shared,
    print: await said("quote_print_source", quote),
    orders: await sql("select document from weft.order_revisions where quote_id=$1", [quote]),
  };
  for (const [where, value] of Object.entries(seen)) {
    expect(containsCode(where, value, "10001"), where).toBe(false);
    expect(JSON.stringify(value), where).not.toMatch(/list_?minor|list_?price/i);
  }
  expect(containsCode("print", seen.print, "6543"), "print").toBe(true);
  // The export for the person, who asks the owner that follows them.
  const bruno = await createContact(business, COMPANY, owner, {
    kind: "person",
    name: "Bruno Rossi",
    siteId: milano,
  });
  const asked = await createQuote(business, COMPANY, owner, bruno, "Su misura");
  await add(asked, line({ body: "Sedia su misura", own: { minor: 6_543n } }), owner);
  await add(asked, freeLine(2_000n), owner);
  const result = await personRights(business, COMPANY, owner, bruno, "export");
  expect(containsCode("export", result, "10001"), "export without the list price").toBe(false);
  const exported = JSON.stringify(result);
  expect(exported, "export").toContain("Sedia su misura");
  expect(exported, "export of a free line").toContain("Consegna");
  expect(exported, "export without the list price").not.toMatch(/list_?minor/i);
});

it("asks nothing of production for a free line", async () => {
  const quote = await draft();
  await add(quote, freeLine(2_000n));
  await ordered(quote);
  expect(await said("order_production", quote)).toMatchObject({ waiting: [], filled: [] });
  expect((await readOrder(business, COMPANY, giulia, quote))?.document?.lines).toMatchObject([
    { text: "Consegna", priceId: null, known: true },
  ]);
});

it("keeps impossible prices out of the table", async () => {
  const quote = await draft();
  await add(quote, freeLine(2_000n));
  await add(quote, line({}));
  const refused = async (set: string, position: number) => {
    const [text] = [`update weft.quote_lines set ${set} where quote_id=$1 and position=$2`];
    return outcome(sql(text, [quote, position]));
  };
  expect(await refused("list_minor=1", 1), "free line with a list price").toBe("error");
  expect(await refused("list_minor=-1", 2), "negative list price").toBe("error");
});
