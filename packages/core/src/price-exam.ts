// SPDX-License-Identifier: AGPL-3.0-only
// The exam of a file of prices: what it holds, compared with what Sales holds. It reads no database
// and writes nothing. An import runs it twice: to explain the file to the person, and again under the
// lock of the company, in the transaction that saves.
import { createHash } from "node:crypto";
import { parseBoundedJson } from "@weft/plugin-manifest";
import type { LineItem, PricedKind } from "./catalog.ts";
import { inexactLine } from "./exact-number.ts";
import { MONEY_CAP } from "./tax.ts";
import { seenText } from "./unseen.ts";

export const MAX_PRICE_FILE_BYTES = 64 * 1024;
/** A save holds the lock of the company, and the others wait for it ten seconds at most. */
export const MAX_PRICE_FILE_ROWS = 100;

interface Article {
  readonly kind: string;
  readonly item: LineItem;
}
/** The rows are unknown until the exam looks at each one, so it can say which are wrong. */
export interface PriceFile {
  readonly list: { readonly name: string; readonly vatIncluded: boolean };
  readonly rows: readonly unknown[];
}
/** What Sales holds now, from the statement SALES_PRICES. */
export interface SalesPrices {
  readonly includedOnly?: boolean;
  readonly lists: readonly { id: string; name: string; vat_included: boolean }[];
  readonly products: readonly { id: string; name: string }[];
  readonly variants: readonly { id: string; product_id: string; name: string }[];
  readonly prices: readonly {
    id: string;
    price_list_id: string;
    variant_id: string;
    amount_minor: number;
    withdrawn: boolean;
    line_kind: string | null;
    line_item: LineItem | null;
  }[];
  readonly kinds: readonly PricedKind[];
}
/** The statement refuses a lost session by itself (42501). The rights are those of the grants of now. */
const RIGHTS = `with held as materialized (
    select operation, fields from weft.my_bundles() where resource = 'catalog' and scope = 'all'
  ), rights as materialized (
    select exists (select from held where operation = 'read'
        and fields @> '{name,amount,currency,vat_included,regime}')
      and exists (select from held where operation = 'create'
        and fields @> '{name,currency,vat_included}')
      and exists (select from held where operation = 'update' and fields @> '{amount}') as may,
      exists (select from held where operation = 'delete' and fields @> '{amount}') as link
  )`;
/** Whether the person may import, and what else an import needs. */
export const PRICE_GATE = `${RIGHTS} select may, may and weft.sales_available('sales.products') as on,
  case when may then weft.tax_readiness() end as regime from rights`;
/**
 * One question, so the rights and every part of the answer are of the same moment. The functions give
 * nothing, and no error, to a person who may not read: that is not a Sales without prices.
 */
export const SALES_PRICES = `${RIGHTS} select link, case when may then jsonb_build_object(
  'includedOnly', exists(select from weft.tax_regimes() r where r.selected and to_jsonb(r)->>'mode'='included_only'),
  'lists', (select coalesce(jsonb_agg(l), '[]') from weft.catalog_price_lists() l),
  'products', (select coalesce(jsonb_agg(p), '[]') from weft.catalog_products() p),
  'variants', (select coalesce(jsonb_agg(v), '[]') from weft.catalog_variants() v),
  'prices', (select coalesce(jsonb_agg(p), '[]') from weft.catalog_prices() p),
  'kinds', weft.catalog_line_kinds()) end as sales from rights`;
/** The row of SALES_PRICES. */
export interface SalesAnswer {
  /** Whether the person may tie a price to an article. The database asks again. */
  readonly link: boolean;
  /** Null for a person who may not import. */
  readonly sales: SalesPrices | null;
}
/** The person lost a right that the import needs, with the code that the database gives it. */
export class PriceImportDeniedError extends Error {
  readonly code = "42501";
}

export type PriceImportField =
  "list" | "row" | "product" | "variant" | "price" | "article" | "withdrawn";
export type PriceImportCode =
  /** Not a value of this field, or a field that the file cannot have. */
  | "invalid"
  /** A name has a character that a person cannot see. */
  | "invisible"
  /** The file names the same thing twice. */
  | "repeated"
  /** Sales has more than one with this name. */
  | "ambiguous"
  | "tax_included"
  | "vat"
  | "amount"
  /** Sales has this price for another article, or for none. */
  | "other_article"
  | "unknown_article"
  | "plugin_off"
  | "article_taken"
  | "article_withdrawn"
  | "article_right";
/** A line of the explanation: a field and the numbers of its rows, never a value of the file. */
export interface PriceImportFinding {
  readonly field: PriceImportField;
  readonly code?: PriceImportCode;
  readonly rows: readonly number[];
}
export interface PriceImportFindings {
  readonly new: readonly PriceImportFinding[];
  readonly equal: readonly PriceImportFinding[];
  readonly refused: readonly PriceImportFinding[];
}

// The length of a name in the database, and no half of a character, which it would save as another one.
const NAME = /^[^\p{Cs}]{1,80}$/u;
const isName = (value: unknown): value is string =>
  typeof value === "string" && NAME.test(value) && seenText(value)?.trim() !== "";
function closed(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).every((key) => keys.includes(key))
  );
}

/** The file, or why it is not one. No error leaves here: that of JSON.parse quotes the file. */
export function readPriceFile(
  bytes: Uint8Array,
): PriceFile | { readonly inexact: number } | "file_invalid" | "file_too_large" | "too_many_rows" {
  if (bytes.byteLength > MAX_PRICE_FILE_BYTES) return "file_too_large";
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const parsed = parseBoundedJson(text);
    if (!("value" in parsed)) return "file_invalid";
    const inexact = inexactLine(text);
    if (inexact !== undefined) return { inexact };
    const file = closed(parsed.value, ["list", "rows"]) && parsed.value;
    if (!file || !closed(file.list, ["name", "currency", "vatIncluded"])) return "file_invalid";
    const { name, currency, vatIncluded } = file.list;
    if (!isName(name) || currency !== "EUR" || typeof vatIncluded !== "boolean")
      return "file_invalid";
    if (!Array.isArray(file.rows) || file.rows.length === 0) return "file_invalid";
    if (file.rows.length > MAX_PRICE_FILE_ROWS) return "too_many_rows";
    return { list: { name: seenText(name) ?? name, vatIncluded }, rows: file.rows };
  } catch {
    return "file_invalid";
  }
}

const articleKey = ({ kind, item }: Article) =>
  JSON.stringify([kind, ...Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1))]);

/** The question that the database asks again when it links a price. */
function articleProblem({ kind, item }: Article, kinds: readonly PricedKind[]) {
  const known = kinds.find(({ key }) => key === kind);
  if (!known) return "unknown_article";
  if (!known.item) return "plugin_off";
  const fits = known.item.every(({ key, values, min = 0, max = -1, ranges }) => {
    const value = Object.hasOwn(item, key) ? item[key] : undefined;
    return values
      ? typeof value === "string" && Object.hasOwn(values, value)
      : typeof value === "number" &&
          Number.isInteger(value) &&
          value >= min &&
          value <= max &&
          (!ranges || ranges.some((range) => value >= range.min && value <= range.max));
  });
  return fits && Object.keys(item).length === known.item.length ? undefined : "unknown_article";
}

/** What the import does for one row. The ids are those of Sales, and null for what is not there. */
export interface PricePlanRow {
  readonly product: string;
  readonly variant: string;
  readonly cents: number;
  readonly article: Article | null;
  readonly productId: string | null;
  readonly variantId: string | null;
  /** The price that Sales already has, with the same amount. */
  readonly priceId: string | null;
}
export interface PriceExam {
  readonly findings: PriceImportFindings;
  readonly listId: string | null;
  /** Only the rows with something to write. */
  readonly plan: readonly PricePlanRow[];
  /** A price that Sales already has, when it has all of them: the file was imported before. */
  readonly imported: { id: string; amountMinor: string; withdrawn: boolean } | null;
  /** Says whether a second exam found the same file, the same answer and the same rows of Sales. */
  readonly digest: string;
}

export function examinePrices(
  { list, rows }: PriceFile,
  answer: SalesAnswer | undefined,
): PriceExam {
  if (!answer?.sales) throw new PriceImportDeniedError("the person may not import prices");
  const { sales, link: mayLink } = answer;
  const found = { new: new Map(), equal: new Map(), refused: new Map() } as Record<
    keyof PriceImportFindings,
    Map<string, { field: PriceImportField; code?: PriceImportCode; rows: number[] }>
  >;
  const say = (
    where: keyof PriceImportFindings,
    row: number | null,
    field: PriceImportField,
    code?: PriceImportCode,
  ) => {
    const key = `${field} ${code}`;
    const finding = found[where].get(key) ?? { field, ...(code && { code }), rows: [] };
    if (row !== null) finding.rows.push(row);
    found[where].set(key, finding);
  };

  if (seenText(list.name) === undefined) say("refused", null, "list", "invisible");
  const lists = sales.lists.filter(({ name }) => name === list.name);
  const [known] = lists;
  if (sales.includedOnly && !list.vatIncluded) say("refused", null, "list", "tax_included");
  else if (lists.length > 1) say("refused", null, "list", "ambiguous");
  else if (!known) say("new", null, "list");
  else if (known.vat_included !== list.vatIncluded) say("refused", null, "list", "vat");

  const plan: PricePlanRow[] = [];
  let there: PriceExam["imported"] = null;
  const seen = new Set<string>();
  const articles = new Set<string>();
  const added = new Set<string>();
  /** Looks at one row, and gives what refuses it. */
  const look = (raw: unknown, row: number): [PriceImportField, PriceImportCode] | undefined => {
    if (!closed(raw, ["product", "variant", "cents", "article"])) return ["row", "invalid"];
    const { cents, article = null } = raw;
    if (!isName(raw.product)) return ["product", "invalid"];
    if (!isName(raw.variant)) return ["variant", "invalid"];
    const product = seenText(raw.product);
    const variant = seenText(raw.variant);
    if (product === undefined) return ["product", "invisible"];
    if (variant === undefined) return ["variant", "invisible"];
    if (!Number.isSafeInteger(cents) || (cents as number) < 0 || (cents as number) > MONEY_CAP)
      return ["price", "invalid"];
    if (
      article !== null &&
      !(
        closed(article, ["kind", "item"]) &&
        typeof article.kind === "string" &&
        closed(article.item, Object.keys(article.item ?? {}))
      )
    )
      return ["article", "invalid"];
    const item = article as Article | null;

    const name = JSON.stringify([product, variant]);
    if (seen.has(name)) return ["row", "repeated"];
    seen.add(name);
    const products = sales.products.filter((one) => one.name === product);
    if (products.length > 1) return ["product", "ambiguous"];
    const productId = products[0]?.id ?? null;
    const variants = sales.variants.filter(
      (one) => one.product_id === productId && one.name === variant,
    );
    if (variants.length > 1) return ["variant", "ambiguous"];
    const variantId = variants[0]?.id ?? null;
    const price = sales.prices.find(
      (one) => one.price_list_id === known?.id && one.variant_id === variantId,
    );
    if (price && price.amount_minor !== cents) return ["price", "amount"];
    const current =
      price?.line_kind && price.line_item
        ? articleKey({ kind: price.line_kind, item: price.line_item })
        : null;
    const wanted = item && articleKey(item);
    if (current !== null && current !== wanted) return ["article", "other_article"];
    if (wanted !== null && articles.has(wanted)) return ["article", "repeated"];
    if (wanted !== null) articles.add(wanted);
    if (price && current === wanted) {
      say("equal", row, "price");
      if (price.withdrawn) say("equal", row, "withdrawn");
      const { id, withdrawn } = price;
      there ??= { id, amountMinor: String(cents), withdrawn };
      return undefined;
    }
    if (item && wanted !== null) {
      const problem = articleProblem(item, sales.kinds);
      if (problem) return ["article", problem];
      if (price?.withdrawn) return ["article", "article_withdrawn"];
      const taken = sales.prices.some(
        ({ withdrawn, line_kind, line_item }) =>
          !withdrawn &&
          line_kind &&
          line_item &&
          articleKey({ kind: line_kind, item: line_item }) === wanted,
      );
      if (taken) return ["article", "article_taken"];
      if (!mayLink) return ["article", "article_right"];
      say("new", row, "article");
    }
    if (!price) say("new", row, "price");
    if (!variantId) say("new", row, "variant");
    if (!productId && !added.has(product)) say("new", row, "product");
    added.add(product);
    plan.push({
      product,
      variant,
      cents: cents as number,
      article: item,
      productId,
      variantId,
      priceId: price?.id ?? null,
    });
    return undefined;
  };
  for (const [index, raw] of rows.entries()) {
    const refused = look(raw, index + 1);
    if (refused) say("refused", index + 1, ...refused);
  }

  const findings = {
    new: [...found.new.values()],
    equal: [...found.equal.values()],
    refused: [...found.refused.values()],
  };
  const listId = known?.id ?? null;
  const digest = createHash("sha256")
    .update(JSON.stringify([list, rows, findings, listId, plan]))
    .digest("hex");
  const imported = plan.length || findings.refused.length ? null : there;
  return { findings, listId, plan, imported, digest };
}
