// SPDX-License-Identifier: AGPL-3.0-only

// A discount in the currency of the quote, on a line and on the document, and a rounding (migration
// quote_discounts): the quotes and orders that exist keep every amount, one rule splits an amount
// over the tax rates, every place gives the same total, and nothing stays in silence after a change.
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
  type Discount,
  decideShareText,
  discountQuote,
  discountQuoteLine,
  installOfficialPlugin,
  issueInstallCode,
  listPrices,
  listShareFreeTexts,
  MIGRATOR_ROLE,
  performAction,
  personRights,
  postPayment,
  priceQuoteLine,
  type QuoteLineInput,
  QuoteLineRefusedError,
  type QuoteRule,
  RUNTIME_ROLE,
  readOrder,
  readPayments,
  readQuoteDocument,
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
import { DISCOUNT_MUTANTS } from "./quote-discounts.mutants.ts";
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
/** A price with tax inside and one without. */
let gross: string;
let net: string;
let barrier: { mockRestore(): void } | undefined;
/** The documents of the quotes that existed before the migration, as they were then. */
const before = new Map<string, unknown>();
/** What a discount in the currency met before the migration. */
const early: unknown[] = [];

const hash = async () => "hash-of-a-fixture-password";
const signedIn = async (id: string): Promise<WebActor> => ({
  kind: "user",
  id,
  credential: { kind: "web", session: await openFullSession(database, id) },
});
const sql = async <Row extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await admin.query<Row>(text, values)).rows;
/** "done", or the problem of the refusal, or the name of the error. */
const outcome = (call: Promise<unknown>) =>
  call.then(
    () => "done",
    (error: unknown) =>
      error instanceof QuoteLineRefusedError ? error.problem : (error as Error).name,
  );
const collect = async (quote: string) => {
  const page = await readReceivables(business, COMPANY, giulia, { shop: null, after: null });
  return page.rows.find((row) => row.item === quote)?.total;
};
const balance = async (quote: string) => {
  const view = await readPayments(business, COMPANY, giulia, quote);
  return { total: view?.total, net: view?.net };
};
const pay = (quote: string, data: Parameters<typeof postPayment>[5]) =>
  postPayment(business, COMPANY, giulia, quote, randomUUID(), data);
const received = (revision: string, amount: string) =>
  ({
    kind: "receipt",
    account: null,
    revision,
    amount,
    means: "cash",
    paidOn: "2026-07-01",
    confirmed: true,
  }) as const;
/** All that the staff reads of a quote and of its order, with every amount. */
const everything = async (quote: string) => ({
  lines: await stored(quote),
  shown: await document(quote),
  text: await said("quote_document_for", quote),
  orders: await sql(
    "select id,document from weft.order_revisions where quote_id=$1 order by revision",
    [quote],
  ),
  order: await readOrder(business, COMPANY, giulia, quote),
  balance: await balance(quote),
  collect: await collect(quote),
  print: await said("quote_print_source", quote),
});
const stored = async (quote: string) =>
  (
    await sql(
      `select to_jsonb(l)-'{discount_minor,base_minor,surcharge_bps,surcharge_group,custom_size}'::text[] as line from weft.quote_lines l where quote_id=$1 order by position`,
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
type Set = Discount & { pay?: bigint; zeroConfirmed?: boolean; seen?: bigint };
/** The discount of the document and the amount to pay, over the total that the page shows. */
const whole = async (quote: string, { pay, seen, ...set }: Set, person = giulia) =>
  discountQuote(business, COMPANY, person, quote, {
    ...set,
    payMinor: pay,
    seenMinor: String(seen ?? (await document(quote)).totals.payableMinor),
  });
/** The discount of one line, over the one that the page shows. */
async function ofLine(
  quote: string,
  id: string,
  set: Discount & { zeroConfirmed?: boolean },
  person = giulia,
) {
  const money = (await document(quote)).lines.find((one) => one.id === id)?.money;
  const seen = { bps: money?.discountBps, minor: money?.discountMinor ?? null };
  return discountQuoteLine(business, COMPANY, person, quote, { id, seen, ...set });
}
const history = async (quote: string) =>
  (await readRecordHistory(business, COMPANY, giulia, "quote", quote, null))?.rows ?? [];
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
      shipped.findIndex((item) => item.name.endsWith("_quote_discounts")),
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
  files = await mkdtemp(path.join(tmpdir(), "weft-quote-discounts-"));
  const product = await createProduct(business, COMPANY, owner, "Sedia");
  const variant = await createVariant(business, COMPANY, owner, product, "Rovere");
  const inside = await createPriceList(business, COMPANY, owner, "Privati", "EUR", true);
  const outside = await createPriceList(business, COMPANY, owner, "Aziende", "EUR", false);
  await setPrice(business, COMPANY, owner, inside, variant, 10_001n);
  await setPrice(business, COMPANY, owner, outside, variant, 8_333n);
  const prices = await listPrices(business, COMPANY, owner);
  gross = prices.find((row) => row.priceListId === inside)?.id as string;
  net = prices.find((row) => row.priceListId === outside)?.id as string;
  anna = await createContact(business, COMPANY, giulia, {
    kind: "person",
    name: "Anna Bianchi",
    siteId: milano,
  });
  for (const rule of ["none", "before_tax", "after_tax"] as const) {
    await changeQuoteRule(business, COMPANY, owner, rule);
    const old = async () => {
      const quote = await draft(rule === "none" ? 0 : 725);
      await add(quote, line({ quantity: 3, discountBps: 1_333 }));
      await add(quote, line({ priceId: net, category: "reduced", quantity: 7 }));
      await add(quote, line({ priceId: net, category: "super_reduced", discountBps: 50 }));
      await add(quote, freeLine(4_999n));
      await add(quote, line({ kind: NOTE, priceId: null, category: null, body: "Solo testo" }));
      return quote;
    };
    const quotes = {
      draft: await old(),
      plan: await old(),
      amended: await old(),
      paid: await old(),
    };
    const planned = { kind: "plan", count: 3, firstDue: null, confirmed: true } as const;
    await pay(quotes.plan, { ...planned, revision: await ordered(quotes.plan) });
    const order = await ordered(quotes.amended);
    const [first] = (await document(quotes.amended)).lines;
    const second = await reviseOrder(business, COMPANY, giulia, quotes.amended, order, {
      remove: first?.id ?? "",
    });
    await reviseOrder(
      business,
      COMPANY,
      giulia,
      quotes.amended,
      second,
      line({ discountBps: 777 }),
    );
    const settled = await ordered(quotes.paid);
    await pay(quotes.paid, received(settled, "10001"));
    if (rule === "after_tax") {
      // A new process on a database that is not migrated yet.
      const less = line({ discountMinor: 1_00n });
      const latest = (await readOrder(business, COMPANY, giulia, quotes.paid))?.id ?? "";
      const count = async () =>
        (await sql("select from weft.order_revisions where quote_id=$1", [quotes.paid])).length;
      early.push(
        await outcome(add(quotes.draft, less)),
        await outcome(reviseOrder(business, COMPANY, giulia, quotes.paid, latest, less)),
        await outcome(whole(quotes.draft, { minor: 1_00n })),
        await outcome(
          ofLine(quotes.draft, (await document(quotes.draft)).lines[0]?.id ?? "", { minor: 1n }),
        ),
        await count(),
      );
    }
    for (const quote of Object.values(quotes)) before.set(quote, await everything(quote));
  }
  await changeQuoteRule(business, COMPANY, owner, "none");
  await migrate(migrator, shipped);
  await applyMutant(admin, DISCOUNT_MUTANTS, process.env.WEFT_RECORD_MUTANT);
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

/** Half a cent goes up. */
const half = (a: bigint, b: bigint) => (2n * a + b) / (2n * b);
const sum = (values: readonly bigint[]) => values.reduce((a, b) => a + b, 0n);
/** The rule of the split, written again here: `order` says who wins between equal remainders. */
function split(amount: bigint, weights: readonly bigint[], order: readonly number[]) {
  const total = sum(weights) || 1n;
  const parts = weights.map((weight) => (weight * amount) / total);
  let left = amount - sum(parts);
  const rest = (n: number) => ((weights[n] ?? 0n) * amount) % total;
  for (const n of [...order].sort((a, b) => Number(rest(b) - rest(a)))) {
    if (left-- <= 0n) break;
    parts[n] = (parts[n] ?? 0n) + 1n;
  }
  return parts;
}
interface Sold {
  unit: bigint;
  quantity: number;
  included: boolean;
  rate: number;
  bps?: number;
  minor?: bigint;
}
type Off = { bps?: number; minor?: bigint; rounding?: bigint };
const taxed = (amount: bigint, { included, rate }: Pick<Sold, "included" | "rate">) => {
  const base = included ? half(amount * 10_000n, BigInt(10_000 + rate)) : amount;
  return { net: base, vat: included ? amount - base : half(amount * BigInt(rate), 10_000n) };
};
/** The totals worked out here, with whole numbers. */
function worked(
  rule: QuoteRule,
  lines: readonly Sold[],
  { bps = 0, minor = 0n, rounding = 0n }: Off,
) {
  let amounts = lines.map(
    (one) =>
      half(one.unit * BigInt(one.quantity) * BigInt(10_000 - (one.bps ?? 0)), 10_000n) -
      (one.minor ?? 0n),
  );
  if (rule === "before_tax") {
    const order = lines
      .map((one, n) => ({ n, rate: one.rate, amount: amounts[n] ?? 0n }))
      .sort((a, b) => a.rate - b.rate || Number(b.amount - a.amount) || a.n - b.n)
      .map(({ n }) => n);
    const parts = split(minor, amounts, order);
    amounts = amounts.map((amount, n) =>
      half((amount - (parts[n] ?? 0n)) * BigInt(10_000 - bps), 10_000n),
    );
  }
  const rates = [...new Set(lines.map((one) => one.rate))].sort((a, b) => a - b);
  const groups = rates.map((rate) => {
    const mine = lines.flatMap((one, n) =>
      one.rate === rate ? [taxed(amounts[n] ?? 0n, one)] : [],
    );
    return { rate, net: sum(mine.map((one) => one.net)), vat: sum(mine.map((one) => one.vat)) };
  });
  const lower = (cut: bigint, always: boolean) => {
    const gross = groups.map((group) => group.net + group.vat);
    split(cut, gross, [...gross.keys()]).forEach((part, n) => {
      const group = groups[n];
      if (group && (part || always))
        Object.assign(group, taxed((gross[n] ?? 0n) - part, { included: true, rate: group.rate }));
    });
  };
  const gross = sum(groups.map((group) => group.net + group.vat));
  if (rule === "after_tax" && (bps || minor))
    lower(bps ? gross - half(gross * BigInt(10_000 - bps), 10_000n) : minor, true);
  lower(rounding, false);
  const [netMinor, vatMinor] = [sum(groups.map((g) => g.net)), sum(groups.map((g) => g.vat))];
  return { netMinor, vatMinor, grossMinor: gross, payableMinor: netMinor + vatMinor };
}
const four = ({
  netMinor,
  vatMinor,
  grossMinor,
  payableMinor,
}: Awaited<ReturnType<typeof document>>["totals"]) => ({
  netMinor,
  vatMinor,
  grossMinor,
  payableMinor,
});

it("keeps every amount of the quotes, orders, plans and payments that existed", async () => {
  expect(before.size).toBe(12);
  for (const [quote, old] of before) expect(await everything(quote), "same").toEqual(old);
  // The next change of an old order is worked out as before, with nothing new in its document.
  const [quote] = [...before.keys()].slice(-1);
  const order = await readOrder(business, COMPANY, giulia, quote ?? "");
  await reviseOrder(business, COMPANY, giulia, quote ?? "", order?.id ?? "", line({}));
  const [last] = await sql<{ document: object }>(
    "select document from weft.order_revisions where quote_id=$1 order by revision desc limit 1",
    [quote],
  );
  expect(Object.keys(last?.document ?? {}).sort(), "document").toEqual([
    "discountBps",
    "lines",
    "tax",
  ]);
});

it("saves nothing of a new discount on a database that is not migrated", () => {
  expect(early).toHaveLength(5);
  expect(early.slice(0, 4), "refused").not.toContain("done");
  expect(early[4], "revisions of the order").toBe(1);
});

/** A document as the database keeps it, from lines of this test. */
const paper = (rule: QuoteRule, lines: readonly Sold[], off: Off) => ({
  tax: { rule, rounding: "half_up" },
  discountBps: off.bps ?? 0,
  ...(off.minor ? { discountMinor: String(off.minor) } : {}),
  ...(off.rounding ? { roundingMinor: String(off.rounding) } : {}),
  lines: lines.map((one) => {
    let amount =
      half(one.unit * BigInt(one.quantity) * BigInt(10_000 - (one.bps ?? 0)), 10_000n) -
      (one.minor ?? 0n);
    if (rule === "before_tax" && off.bps) amount = half(amount * BigInt(10_000 - off.bps), 10_000n);
    const { net: netMinor, vat } = taxed(amount, one);
    return {
      quantity: one.quantity,
      money: {
        unitMinor: String(one.unit),
        vatIncluded: one.included,
        rateBps: one.rate,
        discountBps: one.bps ?? 0,
        ...(one.minor ? { discountMinor: String(one.minor) } : {}),
        netMinor: String(netMinor),
        vatMinor: String(vat),
        grossMinor: String(netMinor + vat),
      },
    };
  }),
});
type Amounts = Record<"netMinor" | "vatMinor" | "grossMinor", string>;
type Paper = {
  totals: Amounts & { payableMinor: string; rates: (Amounts & { rateBps: number })[] };
  lines: { money: Amounts }[];
};
const amountsOf = async (doc: object) =>
  (await sql<{ doc: Paper }>("select weft.document_amounts($1) as doc", [doc]))[0]?.doc as Paper;

it("splits the example of the wiki to the cent", async () => {
  const at = (unit: bigint, rate: number): Sold => ({ unit, quantity: 1, included: true, rate });
  const lines = [at(122_000n, 2_200), at(55_000n, 1_000), at(10_400n, 400)];
  const { totals } = await amountsOf(paper("after_tax", lines, { rounding: 400n }));
  expect(totals).toMatchObject({ netMinor: "159659", vatMinor: "27341", payableMinor: "187000" });
  expect(totals.rates.map((rate) => rate.grossMinor)).toEqual(["10378", "54883", "121739"]);
});

it("loses and makes no cent, whatever the amounts and the order of the lines", async () => {
  let seed = 7;
  const next = (below: number) => {
    seed = (seed * 48_271) % 2_147_483_647;
    return seed % below;
  };
  for (let round = 0; round < 240; round++) {
    const rule = round % 2 ? "before_tax" : "after_tax";
    const included = next(2) === 0;
    const lines = Array.from({ length: 1 + next(7) }, (): Sold => {
      // Few values, so that equal lines and equal remainders are common.
      const unit = BigInt([0, 1, 3, 100, 3_333, 99_999][next(6)] ?? 0);
      const quantity = 1 + next(3);
      const cut = next(4);
      return {
        unit,
        quantity,
        included: rule === "after_tax" ? next(2) === 0 : included,
        rate: [0, 400, 1_000, 2_200][next(4)] ?? 0,
        ...(cut === 0 ? { bps: 1_250 } : cut === 1 && unit > 1n ? { minor: unit / 2n } : {}),
      };
    });
    const bare = worked(rule, lines, {});
    // What the discount is taken from: the total with tax, or the prices as the list has them.
    const from =
      rule === "after_tax"
        ? bare.grossMinor
        : sum(
            lines.map(
              (one) =>
                half(one.unit * BigInt(one.quantity) * BigInt(10_000 - (one.bps ?? 0)), 10_000n) -
                (one.minor ?? 0n),
            ),
          );
    if (from < 2n) continue;
    // All of it, all but one cent, or a part.
    const minor = [from, from - 1n, 1n, BigInt(1 + next(Number(from)))][next(4)] as bigint;
    const off: Off = next(5) === 0 ? { bps: next(10_001) } : { minor };
    const due = worked(rule, lines, off).payableMinor;
    off.rounding =
      next(3) === 0
        ? 0n
        : ([due, due > 0n ? due - 1n : 0n, BigInt(next(Number(due) + 1))][next(3)] as bigint);
    if (!off.minor && !off.rounding) continue;
    const name = JSON.stringify([rule, lines, off], (_, v) => (typeof v === "bigint" ? `${v}` : v));
    const found = await amountsOf(paper(rule, lines, off));
    const { rates, ...totals } = found.totals;
    const expected = worked(rule, lines, off);
    expect(totals, `totals: ${name}`).toMatchObject(
      Object.fromEntries(Object.entries(expected).map(([key, value]) => [key, String(value)])),
    );
    expect(expected.payableMinor, name).toBe(due - off.rounding);
    if (off.minor && rule === "after_tax") expect(due, name).toBe(from - off.minor);
    for (const part of ["netMinor", "vatMinor"] as const)
      expect(sum(rates.map((rate) => BigInt(rate[part]))), name).toBe(BigInt(totals[part]));
    for (const money of [...rates, ...found.lines.map((one) => one.money)])
      for (const part of ["netMinor", "vatMinor", "grossMinor"] as const)
        expect(BigInt(money[part]), `${name} below zero`).toBeGreaterThanOrEqual(0n);
    for (const other of [[...lines].reverse(), [...lines.slice(1), ...lines.slice(0, 1)]])
      expect((await amountsOf(paper(rule, other, off))).totals, `order: ${name}`).toEqual(
        found.totals,
      );
  }
});

it("gives the last cent to one of two equal lines by their place, and the same totals", async () => {
  const equal: Sold = { unit: 1_000n, quantity: 1, included: false, rate: 2_200 };
  const { lines, totals } = await amountsOf(paper("before_tax", [equal, equal], { minor: 1n }));
  expect(lines.map((one) => one.money.netMinor)).toEqual(["999", "1000"]);
  expect(totals.netMinor).toBe("1999");
});

const RATES = {
  it: [
    ["standard", 2_200],
    ["reduced", 1_000],
    ["super_reduced", 400],
  ],
  sm: [["ordinary", 1_700]],
} as const;
it.each([
  ["it", "none", "gross", {}, {}],
  ["it", "before_tax", "gross", { minor: 3_333n }, { discountMinor: 3_333n }],
  ["it", "before_tax", "net", { minor: 3_333n, rounding: 77n }, { discountMinor: 3_333n }],
  ["it", "before_tax", "mixed", { bps: 725, rounding: 501n }, { discountBps: 725 }],
  ["it", "after_tax", "mixed", { minor: 10_001n, rounding: 238n }, { discountMinor: 10_001n }],
  ["it", "after_tax", "mixed", { bps: 725, rounding: 99n }, { discountBps: 725 }],
  ["it", "after_tax", "mixed", { rounding: 1n }, {}],
  ["sm", "before_tax", "gross", { minor: 777n, rounding: 1n }, { discountMinor: 777n }],
  ["sm", "after_tax", "mixed", { minor: 777n, rounding: 13n }, { discountMinor: 777n }],
] as const)(
  "gives one amount everywhere: %s %s %s %o",
  async (regime, rule, prices, off: Off, shownOff) => {
    await selectRegime(business, COMPANY, owner, regime);
    if (regime === "sm") await checkRegime(business, COMPANY, owner, "com.weft.tax-sm");
    await changeQuoteRule(business, COMPANY, owner, rule);
    const rate = (n: number) =>
      RATES[regime][n % RATES[regime].length] as readonly [string, number];
    const inside = (n: number) => (prices === "mixed" ? n % 2 === 0 : prices === "gross");
    const quote = await draft();
    const sold: Sold[] = [];
    const put = async (n: number, one: Omit<Sold, "included" | "rate">, listed = false) => {
      const [category, bps] = rate(n);
      const included = inside(n);
      const less = {
        ...(one.bps ? { discountBps: one.bps } : {}),
        ...(one.minor ? { discountMinor: one.minor } : {}),
      };
      sold.push({ ...one, included, rate: bps });
      const input = listed
        ? line({ priceId: included ? gross : net, category, quantity: one.quantity, ...less })
        : freeLine(one.unit, {
            own: { minor: one.unit, zeroConfirmed: true },
            category,
            quantity: one.quantity,
            vatIncluded: included,
            ...less,
          });
      return add(quote, input);
    };
    const listed = (n: number) => (inside(n) ? 10_001n : 8_333n);
    await put(0, { unit: listed(0), quantity: 3, minor: 1_234n }, true);
    await put(1, { unit: listed(1), quantity: 7, bps: 1_333 }, true);
    await put(2, { unit: 4_999n, quantity: 2 });
    await put(3, { unit: 0n, quantity: 1 });
    await put(4, { unit: listed(4), quantity: 2, minor: 1n }, true);
    await add(quote, line({ kind: NOTE, priceId: null, category: null, body: "Solo testo" }));
    const { rounding: _, ...discounts } = off;
    const target = worked(rule, sold, discounts).payableMinor - (off.rounding ?? 0n);
    if (rule !== "none")
      await whole(quote, { ...discounts, ...(off.rounding ? { pay: target } : {}) });
    const expected = worked(rule, sold, off);
    const shown = await document(quote);
    expect(four(shown.totals), "screen").toEqual(expected);
    expect(shown.totals.payableMinor, "what the person wrote").toBe(target);
    expect(shown.totals.roundingMinor ?? 0n, "rounding").toBe(off.rounding ?? 0n);
    expect(shown, "discount").toMatchObject(shownOff);
    // The page of the print, which the file and the documents of a plugin read too.
    const printed = printInputOf(await said("quote_print_source", quote), "it");
    const page = printContent(await loadPrintTemplate(), printed);
    const cents = (text: string | null | undefined) => BigInt((text ?? "").replace(/[^\d-]/g, ""));
    const row = (label: string) => page.sums?.rows.find((one) => one.label.startsWith(label));
    expect(cents(page.sums?.rows.at(-1)?.value), "print").toBe(target);
    expect(page.sums?.rows.at(-1)?.bold, "the amount to pay stands out").toBe(true);
    expect(cents(row("Arrotondamento")?.value ?? "0"), "rounding on paper").toBe(
      -(off.rounding ?? 0n),
    );
    if (rule === "after_tax" && (off.minor || off.bps))
      expect(cents(row("Sconto finale")?.value), "discount on paper").toBe(
        expected.payableMinor + (off.rounding ?? 0n) - expected.grossMinor,
      );
    expect(
      sum(
        (page.sums?.rows ?? [])
          .filter((one) => /^Impo(nibile|sta) /.test(one.label))
          .map((one) => cents(one.value)),
      ),
      "rates on paper",
    ).toBe(target);
    if (off.minor) expect(page.notes.join(" "), "note").toContain(`${off.minor / 100n},`);
    expect(page.lines[0]?.discount, "discount of a line on paper").toContain("12,34");
    const file = await renderQuotePdf(await loadPrintTemplate(), await loadPrintFonts(), printed);
    expect(file.bytes.length, "file").toBeGreaterThan(1_000);
    const texts = (await listShareFreeTexts(business, COMPANY, giulia, quote))?.texts ?? [];
    for (const { hash: digest } of texts)
      await decideShareText(business, COMPANY, giulia, quote, { hash: digest, choice: "include" });
    const shared = JSON.stringify(await said("quote_share_source", quote));
    // The public page has no amount at all: the customer reads them in the file.
    expect(shared, "public page").not.toMatch(/minor|discount|rounding|bps/i);
    const next = await reviseQuote(business, COMPANY, giulia, quote);
    const revised = await document(next);
    expect(revised.totals, "revision").toEqual(shown.totals);
    expect(revised.roundingRemoved, "nothing removed").toBeUndefined();
    const order = await ordered(next);
    const signed = (await readOrder(business, COMPANY, giulia, next))?.document;
    expect(signed?.totals, "order").toEqual(shown.totals);
    expect((await balance(next)).total, "balance").toBe(String(target));
    expect(await collect(next), "to collect").toBe(String(target));
    await pay(next, { kind: "plan", revision: order, count: 3, firstDue: null, confirmed: true });
    const plan = (await readPayments(business, COMPANY, giulia, next))?.events.find(
      (one) => one.kind === "plan",
    );
    expect(plan?.amount, "instalments").toBe(String(target));
    // Text moves no amount, so the rounding stays.
    const note = line({ kind: NOTE, priceId: null, category: null, body: "Piano terra" });
    const second = await reviseOrder(business, COMPANY, giulia, next, order, note);
    expect((await readOrder(business, COMPANY, giulia, next))?.document?.totals, "a note").toEqual(
      shown.totals,
    );
    // A new line: the discount stays as it was signed, and the rounding goes.
    const [category, bps] = rate(1);
    const extra = { unit: 2_345n, quantity: 3, included: inside(1), rate: bps, minor: 35n };
    const added = line({
      priceId: extra.included ? gross : net,
      category,
      quantity: 3,
      own: { minor: extra.unit },
      discountMinor: 35n,
    });
    const third = await reviseOrder(business, COMPANY, giulia, next, second, added);
    const changed = (await readOrder(business, COMPANY, giulia, next))?.document;
    const without = worked(rule, [...sold, extra], discounts);
    expect(changed?.totals && four(changed.totals), "changed order").toEqual(without);
    expect(changed?.roundingRemoved ?? false, "the page says it").toBe(Boolean(off.rounding));
    expect(changed, "discount of the order").toMatchObject(shownOff);
    expect((await balance(next)).total, "new balance").toBe(String(without.payableMinor));
    expect(await collect(next), "new amount to collect").toBe(String(without.payableMinor));
    await reviseOrder(business, COMPANY, giulia, next, third, {
      remove: changed?.lines.at(-1)?.id ?? "",
    });
    const back = (await readOrder(business, COMPANY, giulia, next))?.document;
    expect(back?.totals && four(back.totals), "line removed").toEqual(
      worked(rule, sold, discounts),
    );
    expect(back?.roundingRemoved, "said once").toBeUndefined();
  },
);

it("removes the rounding when an amount changes, and says so until a person closes it", async () => {
  await changeQuoteRule(business, COMPANY, owner, "after_tax");
  const quote = await draft();
  const id = await add(quote, line({ quantity: 2 }));
  const round = () => whole(quote, { minor: 100n, pay: 19_000n });
  const removed = async (name: string, change: () => Promise<unknown>) => {
    await round();
    expect((await document(quote)).totals.payableMinor, name).toBe(19_000n);
    await change();
    const now = await document(quote);
    expect(now.totals.roundingMinor, name).toBeUndefined();
    expect(now.roundingRemoved, name).toBe(true);
    expect(now.discountMinor, `${name}: the discount stays`).toBe(100n);
    return now;
  };
  let extra = "";
  const more = await removed("line added", async () => {
    extra = await add(quote, freeLine(5_000n));
  });
  expect(more.totals.payableMinor).toBe(24_902n);
  await removed("line removed", () => removeQuoteLine(business, COMPANY, giulia, quote, extra));
  await removed("line discount", () => ofLine(quote, id, { minor: 2n }));
  await removed("price", () =>
    priceQuoteLine(business, COMPANY, giulia, quote, {
      id,
      seenMinor: "10001",
      own: { minor: 10_002n },
    }),
  );
  // A line without an amount leaves the rounding.
  await round();
  await add(quote, line({ kind: NOTE, priceId: null, category: null, body: "Solo testo" }));
  await add(quote, freeLine(0n, { own: { minor: 0n, zeroConfirmed: true } }));
  expect((await document(quote)).totals.payableMinor, "text and zero").toBe(19_000n);
  await add(quote, freeLine(1n));
  // Saved without a rounding, the notice closes.
  await whole(quote, { minor: 100n });
  const closed = await document(quote);
  expect(closed.roundingRemoved, "closed").toBeUndefined();
  expect(closed.totals.payableMinor).toBe(19_903n);
});

it("keeps a rounding in a revision only for the same total", async () => {
  await changeQuoteRule(business, COMPANY, owner, "after_tax");
  const quote = await draft();
  await add(quote, line({ priceId: net }));
  await whole(quote, { minor: 100n, pay: 10_000n });
  // The rule of the company is another one now: the discount is taken before the tax.
  await changeQuoteRule(business, COMPANY, owner, "before_tax");
  const next = await reviseQuote(business, COMPANY, giulia, quote);
  const moved = await document(next);
  expect(moved.discountMinor).toBe(100n);
  expect(moved.totals.payableMinor, "another rule").toBe(10_044n);
  expect(moved.roundingRemoved, "removed").toBe(true);
  await changeQuoteRule(business, COMPANY, owner, "none");
  const last = await document(await reviseQuote(business, COMPANY, giulia, next));
  expect(last.discountMinor, "line discounts only").toBeUndefined();
  expect(last.totals.payableMinor).toBe(10_166n);
});

it("goes on without a document discount that no longer fits a new revision, and says so", async () => {
  // What the next revision finds: another rule for discounts.
  const cases: [string, Parameters<typeof line>[0][], Set, QuoteRule, bigint, bigint][] = [
    [
      "prices of two kinds",
      [{}, { priceId: net }],
      { minor: 1_000n },
      "before_tax",
      19_167n,
      20_167n,
    ],
    ["more than the prices", [{ priceId: net }], { minor: 9_000n }, "before_tax", 1_166n, 10_166n],
    ["all of the prices", [{ priceId: net }], { minor: 8_333n }, "before_tax", 1_833n, 10_166n],
    [
      "with a rounding",
      [{ priceId: net }],
      { minor: 9_000n, pay: 1_000n },
      "before_tax",
      1_000n,
      10_166n,
    ],
    ["no rule", [{}], { minor: 1_000n }, "none", 9_001n, 10_001n],
    ["no rule, in percent", [{}], { bps: 1_000 }, "none", 9_001n, 10_001n],
    ["no rule, only rounded", [{}], { pay: 9_000n }, "none", 9_000n, 10_001n],
  ];
  for (const [name, lines, set, rule, was, now] of cases) {
    await changeQuoteRule(business, COMPANY, owner, "after_tax");
    const quote = await draft();
    for (const one of lines) await add(quote, line(one));
    await whole(quote, set);
    expect((await document(quote)).totals.payableMinor, name).toBe(was);
    await changeQuoteRule(business, COMPANY, owner, rule);
    const next = await reviseQuote(business, COMPANY, giulia, quote);
    const found = await document(next);
    expect(found.totals.payableMinor, `${name}: readable`).toBe(now);
    expect(found, `${name}: said`).toMatchObject({ discountBps: 0, discountRemoved: true });
    expect(found.discountMinor, name).toBeUndefined();
    expect(found.roundingRemoved, `${name}: one notice`).toBeUndefined();
    expect((await history(quote))[0], `${name}: history`).toMatchObject({
      action: "core.quote.revised",
      canUndo: false,
      discount: {
        from: {
          minor: set.minor ? String(set.minor) : null,
          bps: set.bps ?? 0,
          total: String(was),
        },
        to: { bps: 0, minor: null, rounding: null, total: String(now) },
      },
    });
    // The revision after it lost nothing, and the notice is not about it.
    const last = await reviseQuote(business, COMPANY, giulia, next);
    expect((await document(last)).discountRemoved, `${name}: once`).toBeUndefined();
    expect((await history(next))[0], `${name}: once`).not.toHaveProperty("discount");
  }
  // A person closes the notice, and an order does not take it along.
  await changeQuoteRule(business, COMPANY, owner, "after_tax");
  const quote = await draft();
  await add(quote, line({ priceId: net }));
  await whole(quote, { minor: 9_000n });
  await changeQuoteRule(business, COMPANY, owner, "before_tax");
  const next = await reviseQuote(business, COMPANY, giulia, quote);
  await ordered(next);
  const sold = await readOrder(business, COMPANY, giulia, next);
  expect(sold?.document?.lines, "order").toHaveLength(1);
  expect(sold?.document, "order").not.toHaveProperty("discountRemoved");
  await changeQuoteRule(business, COMPANY, owner, "after_tax");
  const again = await draft();
  await add(again, line({ priceId: net }));
  await whole(again, { minor: 9_000n });
  await changeQuoteRule(business, COMPANY, owner, "before_tax");
  const open = await reviseQuote(business, COMPANY, giulia, again);
  await whole(open, {});
  expect((await document(open)).discountRemoved, "closed").toBeUndefined();
  expect(await outcome(whole(open, {})), "nothing new").toBe("QuoteInputError");
});

it("keeps in a revision every discount that fits", async () => {
  for (const set of [{ minor: 100n }, { bps: 10_000, zeroConfirmed: true }]) {
    await changeQuoteRule(business, COMPANY, owner, "after_tax");
    const from = await draft();
    await add(from, line({ priceId: net, discountMinor: 8_332n }));
    await add(from, line({ priceId: net, discountBps: 5_000 }));
    await whole(from, set);
    await changeQuoteRule(business, COMPANY, owner, "before_tax");
    const next = await document(await reviseQuote(business, COMPANY, giulia, from));
    expect(next.discountRemoved, "kept").toBeUndefined();
    expect(next.lines.map(({ money }) => [money?.discountMinor, money?.discountBps])).toEqual([
      ["8332", 0],
      [undefined, 5_000],
    ]);
    expect([next.discountMinor, next.discountBps]).toEqual([set.minor, set.bps ?? 0]);
    expect((await history(from))[0], "nothing to tell").not.toHaveProperty("discount");
  }
});

it("asks to confirm a price that brings the total to zero", async () => {
  await changeQuoteRule(business, COMPANY, owner, "after_tax");
  const quote = await draft();
  const id = await add(quote, line({ discountMinor: 5_000n }));
  const price = (minor: bigint | null, seenMinor: string, zeroConfirmed = false) =>
    priceQuoteLine(business, COMPANY, giulia, quote, {
      id,
      seenMinor,
      own: minor === null ? null : { minor, zeroConfirmed },
    });
  expect(await outcome(price(5_000n, "10001")), "price to zero").toBe("total_zero");
  expect((await document(quote)).totals.payableMinor, "nothing saved").toBe(5_001n);
  await price(5_000n, "10001", true);
  expect((await document(quote)).totals.payableMinor, "wanted").toBe(0n);
  await price(null, "5000");
  // The undo goes back to an amount that a person confirmed before.
  const [back] = await history(quote);
  await undoHistory(business, COMPANY, giulia, "quote", quote, back?.id ?? "");
  expect((await document(quote)).totals.payableMinor, "undone").toBe(0n);
  await price(null, "5000");
  // The same with the discount of the document, and when a line goes.
  const other = await add(quote, freeLine(1_000n));
  await whole(quote, { minor: 1_000n });
  expect(await outcome(price(5_000n, "10001")), "price, document").toBe("total_zero");
  expect(await outcome(removeQuoteLine(business, COMPANY, giulia, quote, id)), "line removed").toBe(
    "discount_whole",
  );
  expect((await document(quote)).totals.payableMinor, "nothing removed").toBe(5_001n);
  await whole(quote, {});
  for (const one of [id, other]) await removeQuoteLine(business, COMPANY, giulia, quote, one);
  expect((await document(quote)).totals.payableMinor, "an empty quote").toBe(0n);
  // On a total of zero that a person wants, a new line is not one more zero.
  const free = await draft();
  await add(free, line({}));
  await whole(free, { bps: 10_000, zeroConfirmed: true });
  await add(free, line({ discountMinor: 1n }));
  expect((await document(free)).totals.payableMinor).toBe(0n);
});

it("refuses a discount that does not fit, and a rounding upward", async () => {
  await changeQuoteRule(business, COMPANY, owner, "after_tax");
  const quote = await draft();
  const id = await add(quote, line({}));
  const other = await add(quote, freeLine(5_000n));
  const start = await document(quote);
  for (const [name, call, why] of [
    ["document", () => whole(quote, { minor: 15_002n }), "discount_over"],
    ["rounding upward", () => whole(quote, { pay: 15_002n }), "rounding_over"],
    [
      "rounding over the discounted total",
      () => whole(quote, { bps: 1_000, pay: 13_502n }),
      "rounding_over",
    ],
    ["line", () => ofLine(quote, id, { minor: 10_002n }), "line_discount_over"],
    ["new line", () => add(quote, line({ discountMinor: 10_002n })), "line_discount_over"],
    ["both on the document", () => whole(quote, { bps: 1, minor: 1n }), "QuoteInputError"],
    ["both on a line", () => ofLine(quote, id, { bps: 1, minor: 1n }), "QuoteInputError"],
    ["negative", () => whole(quote, { minor: -1n }), "QuoteInputError"],
    ["negative to pay", () => whole(quote, { pay: -1n }), "QuoteInputError"],
    ["zero of a document", () => whole(quote, { minor: 15_001n }), "total_zero"],
    ["zero to pay", () => whole(quote, { pay: 0n }), "total_zero"],
    ["all in percent", () => whole(quote, { bps: 10_000 }), "total_zero"],
    ["another total on the page", () => whole(quote, { minor: 1n, seen: 1n }), "quote_changed"],
    [
      "another discount on the page",
      () =>
        discountQuoteLine(business, COMPANY, giulia, quote, {
          id,
          seen: { bps: 5, minor: null },
          minor: 1n,
        }),
      "quote_changed",
    ],
    ["nothing new", () => whole(quote, {}), "QuoteInputError"],
  ] as const)
    expect(await outcome(call()), name).toBe(why);
  expect(await document(quote), "nothing saved").toEqual(start);
  // The discount stays when a line goes, so it must still fit.
  await whole(quote, { minor: 12_000n });
  expect(await outcome(removeQuoteLine(business, COMPANY, giulia, quote, id)), "line removed").toBe(
    "discount_over",
  );
  expect(await outcome(ofLine(quote, id, { bps: 9_000 })), "line lowered").toBe("discount_over");
  expect(
    await outcome(
      priceQuoteLine(business, COMPANY, giulia, quote, {
        id,
        seenMinor: "10001",
        own: { minor: 1n },
      }),
    ),
    "price lowered",
  ).toBe("discount_over");
  const order = await ordered(quote);
  const signed = (await document(quote)).lines.find((one) => one.id === id)?.id ?? "";
  expect(
    await outcome(reviseOrder(business, COMPANY, giulia, quote, order, { remove: signed })),
    "order",
  ).toBe("discount_over");
  expect(
    await outcome(reviseOrder(business, COMPANY, giulia, quote, order, { remove: other })),
    "it fits: more than what is left",
  ).toBe("discount_over");
  // A line whose discount would be larger than its new price.
  const small = await draft();
  const cut = await add(small, line({ discountMinor: 5_000n }));
  expect(
    await outcome(
      priceQuoteLine(business, COMPANY, giulia, small, {
        id: cut,
        seenMinor: "10001",
        own: { minor: 4_999n },
      }),
    ),
    "price below the discount",
  ).toBe("line_discount_over");
  // A total of zero that a person confirms.
  await ofLine(small, cut, { minor: 10_001n, zeroConfirmed: true });
  expect((await document(small)).totals.payableMinor).toBe(0n);
  await ofLine(small, cut, {});
  expect(await outcome(ofLine(small, cut, { minor: 10_001n })), "line to zero").toBe("total_zero");
  await whole(small, { pay: 0n, zeroConfirmed: true });
  expect((await document(small)).totals, "all rounded away").toMatchObject({
    netMinor: 0n,
    vatMinor: 0n,
    payableMinor: 0n,
  });
  expect(
    await outcome(add(await draft(), line({ discountMinor: 10_001n }))),
    "new line to zero",
  ).toBe("total_zero");
});

it("keeps a discount in the currency off a free line", async () => {
  const quote = await draft();
  const free = await add(quote, freeLine(5_000n));
  await add(quote, line({}));
  expect(await outcome(ofLine(quote, free, { minor: 1n })), "saved line").toBe("QuoteInputError");
  expect(await outcome(ofLine(quote, free, { bps: 1 })), "in percent").toBe("QuoteInputError");
  const less = freeLine(5_000n, { discountMinor: 1n });
  expect(await outcome(add(quote, less)), "core").toBe("QuoteInputError");
  // The database refuses it too, whoever calls it.
  const raw = (action: string, input: object) =>
    outcome(
      performAction(business, {
        companyId: COMPANY,
        actor: giulia,
        via: "web",
        action,
        target: { kind: "quote", id: quote },
        input,
      } as Parameters<typeof performAction>[1]),
    );
  const change = {
    kind: NOTE,
    priceId: null,
    body: "Consegna",
    quantity: 1,
    category: "standard",
    discountBps: 0,
    discountMinor: "1",
    unitMinor: "5000",
    vatIncluded: true,
  };
  const added = { lineId: randomUUID(), ...change };
  expect(await raw("core.quote_line.added@1", added), "new line").toBe("ActionFailedError");
  const previous = await ordered(quote);
  expect(await raw("core.order.revised@1", { previous, change }), "order").toBe(
    "ActionFailedError",
  );
});

it("stops where a rule for discounts does not say it", async () => {
  const quote = await draft();
  const id = await add(quote, line({}));
  for (const set of [{ bps: 1 }, { minor: 1n }, { pay: 1n }])
    expect(await outcome(whole(quote, set)), "line discounts only").toBe("discount_rule");
  await ofLine(quote, id, { minor: 1n });
  expect((await document(quote)).totals.payableMinor, "a line takes it").toBe(10_000n);
  await changeQuoteRule(business, COMPANY, owner, "before_tax");
  const mixed = await draft();
  await add(mixed, line({}));
  await whole(mixed, { minor: 1n });
  expect(await outcome(add(mixed, line({ priceId: net }))), "the other kind of price").toBe(
    "discount_mixed",
  );
  await whole(mixed, {});
  await add(mixed, line({ priceId: net }));
  expect(await outcome(whole(mixed, { minor: 1n })), "both kinds").toBe("discount_mixed");
  await whole(mixed, { bps: 1_000, pay: 18_000n });
  expect((await document(mixed)).totals.payableMinor, "the two ways left").toBe(18_000n);
});

it("tells who changed a discount, from what to what, and takes it back", async () => {
  await changeQuoteRule(business, COMPANY, owner, "after_tax");
  const quote = await draft(1_000);
  const id = await add(quote, line({ quantity: 2, discountBps: 500 }));
  const start = await document(quote);
  await ofLine(quote, id, { minor: 1_500n });
  const [lowered, added] = await history(quote);
  expect(lowered, "line").toMatchObject({
    action: "core.quote_line.discounted",
    actorName: "Giulia",
    canUndo: true,
    discount: {
      text: "Sedia",
      currency: "EUR",
      from: { bps: 500, minor: null },
      to: { bps: 0, minor: "1500" },
    },
  });
  expect(added?.canUndo, "the line is another one now").toBe(false);
  await undoHistory(business, COMPANY, giulia, "quote", quote, lowered?.id ?? "");
  expect(await document(quote), "line undone").toEqual(start);
  await ofLine(quote, id, { minor: 1n });
  await ofLine(quote, id, { minor: 2n });
  const [newest, older] = await history(quote);
  expect(older?.canUndo, "only the last of the line").toBe(false);
  await undoHistory(business, COMPANY, giulia, "quote", quote, newest?.id ?? "");
  await ofLine(quote, id, { bps: 500 });
  await whole(quote, { minor: 500n, pay: 18_000n });
  await whole(quote, { minor: 600n });
  const [last, first] = await history(quote);
  expect(first?.discount, "document").toEqual({
    text: null,
    currency: "EUR",
    from: { bps: 1_000, minor: null, rounding: null, total: "17102" },
    to: { bps: 0, minor: "500", rounding: "502", total: "18000" },
  });
  expect(first?.canUndo, "only the last of the document").toBe(false);
  await undoHistory(business, COMPANY, giulia, "quote", quote, last?.id ?? "");
  expect((await document(quote)).totals, "rounding back").toMatchObject({
    roundingMinor: 502n,
    payableMinor: 18_000n,
  });
  await undoHistory(business, COMPANY, giulia, "quote", quote, first?.id ?? "");
  expect(await document(quote), "document undone").toEqual(start);
  // A rounding does not come back to another total.
  await whole(quote, { pay: 17_000n });
  await whole(quote, { bps: 1_000 });
  await add(quote, freeLine(1_000n));
  const [, gone] = await history(quote);
  expect(gone?.discount?.from.rounding).toBe("2002");
  expect(gone?.canUndo, "another total").toBe(false);
});

it("offers no undo for the closed notice of a removed rounding", async () => {
  await changeQuoteRule(business, COMPANY, owner, "after_tax");
  const quote = await draft();
  await add(quote, line({}));
  await whole(quote, { minor: 1_000n, pay: 8_800n });
  await add(quote, line({}));
  expect((await document(quote)).roundingRemoved).toBe(true);
  await whole(quote, { minor: 1_000n });
  const [closed] = await history(quote);
  expect(closed?.action).toBe("core.quote.discounted");
  expect(closed?.canUndo, "closed notice").toBe(false);
  // A change made from the same notice still goes back.
  await whole(quote, { minor: 1_001n });
  const [changed] = await history(quote);
  await undoHistory(business, COMPANY, giulia, "quote", quote, changed?.id ?? "");
  expect((await document(quote)).discountMinor).toBe(1_000n);
});

it("lets only who may write the lines give a discount, and keeps it from a quote that is out", async () => {
  await changeQuoteRule(business, COMPANY, owner, "after_tax");
  const quote = await draft();
  const id = await add(quote, line({}));
  const seenMinor = "10001";
  const line_ = line({});
  for (const person of [rita, luca]) {
    const cut = { id, seen: { bps: 0, minor: null }, minor: 1n };
    expect(await outcome(discountQuoteLine(business, COMPANY, person, quote, cut)), "line").toBe(
      "QuoteDeniedError",
    );
    expect(
      await outcome(discountQuote(business, COMPANY, person, quote, { minor: 1n, seenMinor })),
      "document",
    ).toBe("QuoteDeniedError");
    expect(await outcome(add(quote, { ...line_, discountMinor: 1n }, person)), "new line").toBe(
      "QuoteDeniedError",
    );
  }
  const three = async (name: string, target: string, own: string) => {
    expect(await outcome(whole(target, { minor: 1n })), `${name}: document`).toBe("QuoteHeldError");
    expect(await outcome(whole(target, { pay: 1n })), `${name}: rounding`).toBe("QuoteHeldError");
    expect(await outcome(ofLine(target, own, { minor: 1n })), `${name}: line`).toBe(
      "QuoteHeldError",
    );
  };
  const letter = `insert into weft.quote_letters(company_id,quote_id,revision,body,body_hash,send_state,approved_at,approved_hash,approved_revision)
     values ($1,$2,1,'Buongiorno',sha256('a'),$3,now(),sha256('a'),1)`;
  // An approved letter that is not sent has another total now, so it is read again.
  await sql(letter, [COMPANY, quote, "approved"]);
  await whole(quote, { minor: 1n });
  const state = "select send_state from weft.quote_letters where quote_id=$1";
  expect((await sql(state, [quote]))[0]?.send_state, "approved again").toBe("draft");
  await sql("update weft.quote_letters set send_state='sent' where quote_id=$1", [quote]);
  await three("sent", quote, id);
  expect(await outcome(add(quote, line({ discountMinor: 1n }))), "sent: new line").toBe(
    "QuoteHeldError",
  );
  const next = await reviseQuote(business, COMPANY, giulia, quote);
  expect(await outcome(whole(quote, { minor: 2n })), "an old revision").not.toBe("done");
  await ordered(next);
  await three("accepted", next, (await document(next)).lines[0]?.id ?? "");
});

it("leaves a credit when a change moves the order below what was paid", async () => {
  await changeQuoteRule(business, COMPANY, owner, "after_tax");
  for (const off of [{ bps: 1_000 }, { minor: 1_500n }]) {
    const quote = await draft();
    await add(quote, line({}));
    const extra = await add(quote, freeLine(5_000n));
    await whole(quote, off);
    const order = await ordered(quote);
    const { total } = await balance(quote);
    await pay(quote, received(order, total ?? ""));
    await reviseOrder(business, COMPANY, giulia, quote, order, { remove: extra });
    const left = await balance(quote);
    expect(BigInt(left.total ?? 0), "saved, with a credit").toBeLessThan(BigInt(left.net ?? 0));
    expect(await collect(quote), "nothing to collect").toBeUndefined();
  }
});

it("exports each discount for the person", async () => {
  await changeQuoteRule(business, COMPANY, owner, "after_tax");
  const bruno = await createContact(business, COMPANY, owner, {
    kind: "person",
    name: "Bruno Rossi",
    siteId: milano,
  });
  const quote = await createQuote(business, COMPANY, owner, bruno, "Sedie");
  await add(quote, line({ discountMinor: 123n }), owner);
  await whole(quote, { minor: 456n, pay: 9_000n, seen: 9_878n }, owner);
  const exported = JSON.stringify(await personRights(business, COMPANY, owner, bruno, "export"));
  expect(exported).toMatch(/"discount_minor":\s*"?123/);
  expect(exported, "discount of the document").toMatch(/"discountMinor":\s*"456"/);
  expect(exported).toMatch(/"roundingMinor":\s*"422"/);
});

it("keeps impossible discounts out of the tables", async () => {
  const quote = await draft();
  await add(quote, line({ discountMinor: 1n }));
  await add(quote, line({ kind: NOTE, priceId: null, category: null, body: "Solo testo" }));
  const refused = (set: string, position: number) =>
    outcome(
      sql(`update weft.quote_lines set ${set} where quote_id=$1 and position=$2`, [
        quote,
        position,
      ]),
    );
  expect(await refused("discount_bps=1", 1), "both").toBe("error");
  expect(await refused("discount_minor=10002", 1), "above the line").toBe("error");
  expect(await refused("discount_minor=0", 1), "zero").toBe("error");
  expect(await refused("discount_minor=1", 2), "text").toBe("error");
  for (const set of ["discount_minor=1,discount_bps=1", "discount_minor=0", "rounding_minor=-1"])
    expect(await outcome(sql(`update weft.quotes set ${set} where id=$1`, [quote])), set).toBe(
      "error",
    );
});
