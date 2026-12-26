// SPDX-License-Identifier: AGPL-3.0-only
// Products, variants and price lists, and the company's one selected regime.
// Amounts are integer minor units. The database checks the same limits again.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { ActionDeniedError, ActionFailedError } from "./audit.ts";
import {
  PRICE_LINKED_REF,
  PRICE_LIST_CREATED_REF,
  PRICE_SET_REF,
  PRICE_WITHDRAWN_REF,
  PRODUCT_CREATED_REF,
  REGIME_CHECKED_REF,
  REGIME_SELECTED_REF,
  type SeenInput,
  SURCHARGE_SET,
  VARIANT_CREATED_REF,
} from "./catalog-actions.ts";
import { asViewer } from "./contacts.ts";
import { performAction } from "./core-actions.ts";
import { QuoteSalesOffError, salesBarrierReady } from "./quote-gate.ts";
import { type LineLabel, lineRefusal } from "./quotes.ts";
import { MONEY_CAP } from "./tax.ts";
import { requireSeen, type UnseenField } from "./unseen.ts";

// biome-ignore lint/suspicious/noControlCharactersInRegex: names must not contain controls.
const NAME = /^[^\u0000-\u001F\u007F]{1,80}$/;

export class CatalogInputError extends Error {
  readonly code = "invalid" as const;

  constructor(message: string) {
    super(message);
    this.name = "CatalogInputError";
  }
}

export class CatalogDeniedError extends Error {
  readonly code = "denied" as const;

  constructor() {
    super("the catalog change is not allowed");
    this.name = "CatalogDeniedError";
  }
}

function nameOf(value: unknown, field: UnseenField): string {
  const name = typeof value === "string" && NAME.test(value) ? requireSeen(value, field) : "";
  if (name.trim() === "") {
    throw new CatalogInputError("a catalog name is 1 to 80 characters without controls");
  }
  return name;
}

function amountOf(value: unknown): string {
  if (typeof value !== "bigint" || value < 0n || value > MONEY_CAP) {
    throw new CatalogInputError("an amount is a non-negative minor-unit integer within the limit");
  }
  return value.toString();
}

/**
 * What a person saw of a price before they changed it. The change is refused with the problem
 * "price_changed" when the price is another one by the time of the save.
 */
export type SeenPrice = Pick<CatalogPrice, "amountMinor" | "withdrawn" | "line">;

function seenOf(seen: SeenPrice | null): SeenInput {
  if (seen === null) return null;
  const { amountMinor, withdrawn, line } = seen;
  const kind = line?.kind ?? null;
  if (typeof withdrawn !== "boolean" || (kind !== null && typeof kind !== "string"))
    throw new CatalogInputError("a price is seen with its amount and its state");
  return { amountMinor: amountOf(amountMinor), withdrawn, kind };
}

/** Says why the database refused a change of the catalogue. */
export function catalogRefusal(error: unknown): never {
  const cause = error instanceof ActionFailedError ? error.cause : error;
  const line = lineRefusal(cause);
  if (line) throw line;
  const code =
    typeof cause === "object" && cause !== null && "code" in cause ? cause.code : undefined;
  if (code === "55000" || cause instanceof QuoteSalesOffError) throw new QuoteSalesOffError();
  if (code === "42501" || error instanceof ActionDeniedError) throw new CatalogDeniedError();
  if (code === "22023" || error instanceof CatalogInputError) {
    throw new CatalogInputError("the catalog change was refused");
  }
  throw error;
}

async function change(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  action: string,
  targetId: string,
  input: unknown,
): Promise<boolean> {
  try {
    const output = await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action,
      target: { kind: "catalog", id: targetId },
      input,
    });
    return output !== "unchanged";
  } catch (error) {
    catalogRefusal(error);
  }
}

export async function catalogWritesOpen(pool: pg.Pool, companyId: string, actor: PersonActor) {
  return (
    (await salesBarrierReady()) &&
    asViewer(
      pool,
      companyId,
      actor,
      async (client) =>
        (
          await client.query<{ ready: boolean }>(
            "select weft.sales_available('sales.products') as ready",
          )
        ).rows[0]?.ready === true,
    )
  );
}

export async function createProduct(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  name: unknown,
): Promise<string> {
  const id = randomUUID();
  await change(pool, companyId, actor, PRODUCT_CREATED_REF, id, {
    id,
    name: nameOf(name, "product"),
  });
  return id;
}

export async function createVariant(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  productId: unknown,
  name: unknown,
): Promise<string> {
  if (typeof productId !== "string" || productId === "") {
    throw new CatalogInputError("a variant needs a product");
  }
  const id = randomUUID();
  await change(pool, companyId, actor, VARIANT_CREATED_REF, id, {
    id,
    productId,
    name: nameOf(name, "variant"),
  });
  return id;
}

export async function createPriceList(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  name: unknown,
  currency: unknown,
  vatIncluded: unknown,
): Promise<string> {
  if (currency !== "EUR") throw new CatalogInputError("a price list is EUR");
  if (typeof vatIncluded !== "boolean") {
    throw new CatalogInputError("a price list says whether VAT is included");
  }
  const id = randomUUID();
  await change(pool, companyId, actor, PRICE_LIST_CREATED_REF, id, {
    id,
    name: nameOf(name, "list"),
    currency,
    vatIncluded,
  });
  return id;
}

/**
 * Sets the amount of a variant in a list. `seen` is the price that the person saw. Without it this is
 * the first price of the variant there. A price seen as withdrawn goes back on sale. False when the
 * price was already so: then nothing is saved, and the history gets no fact.
 */
export async function setPrice(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  listId: unknown,
  variantId: unknown,
  amountMinor: unknown,
  seen: SeenPrice | null = null,
): Promise<boolean> {
  if (
    typeof listId !== "string" ||
    listId === "" ||
    typeof variantId !== "string" ||
    variantId === ""
  ) {
    throw new CatalogInputError("a price needs a list and a variant");
  }
  return change(pool, companyId, actor, PRICE_SET_REF, variantId, {
    listId,
    variantId,
    amountMinor: amountOf(amountMinor),
    seen: seenOf(seen),
  });
}

/** Says which article of a checked line kind a price is for. A price is linked once. */
export async function linkPrice(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  priceId: string,
  kind: string,
  item: LineItem,
  seen: SeenPrice,
): Promise<void> {
  await change(pool, companyId, actor, PRICE_LINKED_REF, priceId, {
    kind,
    item: JSON.stringify(item),
    seen: seenOf(seen),
  });
}

/** Takes a price off sale. Quotes that hold it keep it; setPrice puts it back on sale
 * for a person who saw it withdrawn. False when it was withdrawn already. */
export async function withdrawPrice(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  priceId: string,
  seen: SeenPrice,
): Promise<boolean> {
  return change(pool, companyId, actor, PRICE_WITHDRAWN_REF, priceId, { seen: seenOf(seen) });
}

/** The owner selects exactly one enabled regime. Nothing is chosen automatically. */
export async function selectRegime(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  regimeId: unknown,
): Promise<void> {
  if (typeof regimeId !== "string" || !/^[a-z][a-z0-9]{0,15}$/.test(regimeId)) {
    throw new CatalogInputError("a regime id is required");
  }
  await change(pool, companyId, actor, REGIME_SELECTED_REF, companyId, { regimeId });
}

/** The owner records that an accountant checked an unverified pack. */
export async function checkRegime(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  pluginId: unknown,
): Promise<void> {
  if (typeof pluginId !== "string" || pluginId === "" || pluginId.length > 120) {
    throw new CatalogInputError("a plugin id is required");
  }
  await change(pool, companyId, actor, REGIME_CHECKED_REF, companyId, { pluginId });
}

export interface CatalogProduct {
  readonly id: string;
  readonly name: string;
}

export interface CatalogVariant {
  readonly id: string;
  readonly productId: string;
  readonly name: string;
}

export interface CatalogPriceList {
  readonly id: string;
  readonly name: string;
  readonly currency: string;
  readonly vatIncluded: boolean;
}

/** An article of a checked line kind: the fields that name it and their values. */
export type LineItem = Readonly<Record<string, string | number>>;

export interface CatalogPrice {
  readonly id: string;
  readonly priceListId: string;
  readonly variantId: string;
  readonly amountMinor: bigint;
  readonly withdrawn: boolean;
  /** The article this price is for, when a plugin declares it. Such a price has no other use. */
  readonly line: { readonly kind: string; readonly item: LineItem } | null;
}

export interface TaxRegimeRow {
  readonly mode?: "split" | "included_only";
  readonly regimeId: string;
  readonly pluginId: string;
  readonly mark: string;
  readonly state: string;
  readonly verified: boolean;
  readonly selected: boolean;
}

export interface TaxLineView {
  readonly code: string;
  readonly netMinor: bigint | null;
  readonly vatMinor: bigint | null;
  readonly grossMinor: bigint | null;
}

function minor(value: unknown): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value === "string" && /^-?\d+$/.test(value)) return BigInt(value);
  return null;
}

export async function listProducts(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
): Promise<readonly CatalogProduct[]> {
  return asViewer(pool, companyId, actor, async (client) => {
    const result = await client.query<{ id: string; name: string }>(
      "select id, name from weft.catalog_products()",
    );
    return result.rows.map((row) => ({ id: row.id, name: row.name }));
  });
}

export async function listVariants(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
): Promise<readonly CatalogVariant[]> {
  return asViewer(pool, companyId, actor, async (client) => {
    const result = await client.query<{ id: string; product_id: string; name: string }>(
      "select id, product_id, name from weft.catalog_variants()",
    );
    return result.rows.map((row) => ({ id: row.id, productId: row.product_id, name: row.name }));
  });
}

export async function listPriceLists(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
): Promise<readonly CatalogPriceList[]> {
  return asViewer(pool, companyId, actor, async (client) => {
    const result = await client.query<{
      id: string;
      name: string;
      currency: string;
      vat_included: boolean;
    }>("select id, name, currency, vat_included from weft.catalog_price_lists()");
    return result.rows.map((row) => ({
      id: row.id,
      name: row.name,
      currency: row.currency,
      vatIncluded: row.vat_included,
    }));
  });
}

export interface CatalogSurcharge {
  readonly priceListId: string;
  readonly group: string;
  readonly name: string;
  readonly bps: number;
}

export async function listSurcharges(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
): Promise<readonly CatalogSurcharge[]> {
  return asViewer(
    pool,
    companyId,
    actor,
    async (client) =>
      (
        await client.query<CatalogSurcharge>(
          'select price_list_id as "priceListId",group_code as "group",name,surcharge_bps as bps from weft.catalog_surcharges()',
        )
      ).rows,
  );
}

export async function setSurcharge(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  rule: CatalogSurcharge,
) {
  const { priceListId, group, name, bps } = rule;
  if (
    !/^[a-z][a-z0-9_]{0,31}$/.test(group) ||
    !Number.isInteger(bps) ||
    bps < 0 ||
    bps > 2147483647 ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(priceListId)
  )
    throw new CatalogInputError("invalid surcharge");
  await change(pool, companyId, actor, `${SURCHARGE_SET}@1`, priceListId, {
    group,
    name: nameOf(name, "list"),
    bps,
  });
}

export async function listPrices(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
): Promise<readonly CatalogPrice[]> {
  return asViewer(pool, companyId, actor, async (client) => {
    const result = await client.query<{
      id: string;
      price_list_id: string;
      variant_id: string;
      amount_minor: string;
      withdrawn: boolean;
      line_kind: string | null;
      line_item: LineItem | null;
    }>(
      "select id, price_list_id, variant_id, amount_minor, withdrawn, line_kind, line_item from weft.catalog_prices()",
    );
    return result.rows.flatMap((row) => {
      const amount = minor(row.amount_minor);
      if (amount === null) return [];
      return [
        {
          id: row.id,
          priceListId: row.price_list_id,
          variantId: row.variant_id,
          amountMinor: amount,
          withdrawn: row.withdrawn,
          line:
            row.line_kind !== null && row.line_item !== null
              ? { kind: row.line_kind, item: row.line_item }
              : null,
        },
      ];
    });
  });
}

export async function listTaxRegimes(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
): Promise<readonly TaxRegimeRow[]> {
  return asViewer(pool, companyId, actor, async (client) => {
    const result = await client.query<{
      regime_id: string;
      mode: "split" | "included_only";
      plugin_id: string;
      mark: string;
      state: string;
      verified: boolean;
      selected: boolean;
    }>(
      "select regime_id, plugin_id, mark, state, verified, selected, coalesce(to_jsonb(r)->>'mode','split') as mode from weft.tax_regimes() r",
    );
    return result.rows.map((row) => ({
      regimeId: row.regime_id,
      ...(row.mode === "included_only" ? { mode: row.mode } : {}),
      pluginId: row.plugin_id,
      mark: row.mark,
      state: row.state,
      verified: row.verified,
      selected: row.selected,
    }));
  });
}

export async function readTaxReadiness(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
): Promise<string> {
  return asViewer(pool, companyId, actor, async (client) => {
    const result = await client.query<{ code: string }>("select weft.tax_readiness() as code");
    return result.rows[0]?.code ?? "missing";
  });
}

/** A field that names an article, with its closed list or its range of whole numbers. */
export interface PricedField {
  readonly key: string;
  readonly name: LineLabel;
  readonly values?: Readonly<Record<string, LineLabel>>;
  readonly min?: number;
  readonly max?: number;
  readonly ranges?: readonly { readonly min: number; readonly max: number }[];
}
export interface PricedKind {
  readonly key: string;
  /** Null when the plugin of the kind is off or damaged. */
  readonly name: LineLabel | null;
  readonly item: readonly PricedField[] | null;
}

/** The kinds of line whose price names an article, in the words of their signed cards. */
export async function listPricedKinds(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
): Promise<readonly PricedKind[]> {
  try {
    return await asViewer(pool, companyId, actor, async (client) => {
      const sql = "select weft.catalog_line_kinds() as kinds";
      return (await client.query<{ kinds: readonly PricedKind[] }>(sql)).rows[0]?.kinds ?? [];
    });
  } catch (error) {
    // The database is older than this process: the prices are there without their articles.
    if ((error as { code?: string } | null)?.code === "42883") return [];
    throw error;
  }
}

/** The line the selected pack computes. The database clock chooses the rate. */
export async function readTaxLine(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  amountMinor: bigint,
  vatIncluded: boolean,
  category?: string,
): Promise<TaxLineView> {
  const amounts = [{ amountMinor, vatIncluded }];
  const [line] = await readTaxLines(pool, companyId, actor, amounts, category);
  return line ?? { code: "invalid", netMinor: null, vatMinor: null, grossMinor: null };
}

/** The same for many amounts, in their order and with one question. */
export async function readTaxLines(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  amounts: readonly { readonly amountMinor: bigint; readonly vatIncluded: boolean }[],
  category?: string,
): Promise<readonly TaxLineView[]> {
  return asViewer(pool, companyId, actor, async (client) => {
    const result = await client.query<{
      code: string;
      net_minor: string | null;
      vat_minor: string | null;
      gross_minor: string | null;
    }>(
      `select l.code, l.net_minor, l.vat_minor, l.gross_minor
         from unnest($1::bigint[], $2::boolean[]) with ordinality a(amount, vat_included, n)
         cross join lateral weft.tax_line(a.amount, a.vat_included, $3) l order by a.n`,
      [
        amounts.map(({ amountMinor }) => amountMinor.toString()),
        amounts.map(({ vatIncluded }) => vatIncluded),
        category,
      ],
    );
    return result.rows.map((row) => ({
      code: row.code,
      netMinor: minor(row.net_minor),
      vatMinor: minor(row.vat_minor),
      grossMinor: minor(row.gross_minor),
    }));
  });
}
