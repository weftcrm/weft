// SPDX-License-Identifier: AGPL-3.0-only
// "Import prices" (IMP2): one file of prices, with the products, variants, list and articles that it
// names. All of it is saved in one transaction by the actions that the forms of Sales use, or nothing.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { ActionFollow, PersonActor } from "./actions.ts";
import { ActionFailedError } from "./audit.ts";
import {
  CatalogDeniedError,
  catalogRefusal,
  catalogWritesOpen,
  readTaxReadiness,
} from "./catalog.ts";
import {
  type ImportInput,
  PRICE_LINKED_REF,
  PRICE_LIST_CREATED_REF,
  PRICE_SET_REF,
  PRODUCT_CREATED_REF,
  PriceImportChangedError,
  VARIANT_CREATED_REF,
} from "./catalog-actions.ts";
import { asViewer } from "./contacts.ts";
import { performAction } from "./core-actions.ts";
import {
  examinePrices,
  type PriceExam,
  type PriceFile,
  type PriceImportFindings,
  readPriceFile,
  SALES_PRICES,
  type SalesPrices,
} from "./price-exam.ts";
import { QuoteSalesOffError } from "./quote-gate.ts";
import { bundlesOffer, readBundles } from "./team.ts";

/** Why the page takes no file. The tax regime has one word for each state, as on its own page. */
export type PriceImportGate =
  "catalog_off" | "regime_missing" | "regime_disabled" | "regime_unverified";
export type PriceImportAnswer =
  | {
      readonly status: "examined";
      readonly digest: string;
      readonly rows: number;
      readonly findings: PriceImportFindings;
    }
  | {
      readonly status: "refused" | "already_imported";
      readonly rows: number;
      readonly findings: PriceImportFindings;
    }
  | { readonly status: "imported"; readonly rows: number }
  | {
      readonly status:
        | PriceImportGate
        | "file_invalid"
        | "file_too_large"
        | "too_many_rows"
        /** The file or Sales changed after the exam. */
        | "exam_again"
        | "unavailable";
    };

async function rightsOf(pool: pg.Pool, companyId: string, actor: PersonActor) {
  const bundles = (await readBundles(pool, companyId, actor)).filter(
    ({ scope }) => scope === "all",
  );
  const may = (operation: "create" | "update" | "delete", ...fields: string[]) =>
    bundlesOffer(bundles, "catalog", operation, fields);
  return {
    write: may("create", "name", "currency", "vat_included") && may("update", "amount"),
    link: may("delete", "amount"),
  };
}

/**
 * Ask this before reading a file: "open", why nobody can import now, or null for a person who may not
 * add products, lists and prices.
 */
export async function priceImportGate(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
): Promise<"open" | PriceImportGate | null> {
  if (!(await rightsOf(pool, companyId, actor)).write) return null;
  if (!(await catalogWritesOpen(pool, companyId, actor))) return "catalog_off";
  const regime = await readTaxReadiness(pool, companyId, actor);
  if (regime === "ready") return "open";
  return regime === "unverified" || regime === "disabled" ? `regime_${regime}` : "regime_missing";
}

/** The actions of an import, in their order. A new row of Sales gets its id here. */
function actionsOf({ list }: PriceFile, { listId, plan }: PriceExam): ActionFollow[] {
  const actions: ActionFollow[] = [];
  const add = (action: string, id: string, input: object) => {
    actions.push({ action, target: { kind: "catalog", id }, input });
    return id;
  };
  const create = (action: string, input: object) => {
    const id = randomUUID();
    return add(action, id, { id, ...input });
  };
  const into = listId ?? create(PRICE_LIST_CREATED_REF, { ...list, currency: "EUR" });
  const products = new Map<string, string>();
  for (const row of plan) {
    const link = row.article && {
      kind: row.article.kind,
      item: JSON.stringify(row.article.item),
    };
    const amountMinor = String(row.cents);
    if (row.priceId) {
      const seen = { amountMinor, withdrawn: false, kind: null };
      add(PRICE_LINKED_REF, row.priceId, { ...link, seen });
      continue;
    }
    const productId =
      row.productId ??
      products.get(row.product) ??
      create(PRODUCT_CREATED_REF, { name: row.product });
    products.set(row.product, productId);
    const variantId =
      row.variantId ?? create(VARIANT_CREATED_REF, { productId, name: row.variant });
    const price = { listId: into, variantId, amountMinor, seen: null, ...(link && { link }) };
    add(PRICE_SET_REF, variantId, price);
  }
  return actions;
}

async function examine(pool: pg.Pool, companyId: string, actor: PersonActor, file: PriceFile) {
  const mayLink = (await rightsOf(pool, companyId, actor)).link;
  const sales = await asViewer(pool, companyId, actor, async (client) => {
    const { rows } = await client.query<{ sales: SalesPrices }>(SALES_PRICES);
    return rows[0]?.sales;
  });
  if (!sales) throw new Error("Sales gave no prices");
  return { ...examinePrices(file, sales, mayLink), mayLink };
}

/**
 * Examines a file of prices, or imports it when `digest` is that of the exam that the person read.
 * Null for a person who may not import. No answer or error carries a value of the file.
 */
export async function importPrices(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  bytes: Uint8Array,
  digest?: string,
): Promise<PriceImportAnswer | null> {
  const gate = await priceImportGate(pool, companyId, actor);
  if (gate !== "open") return gate && { status: gate };
  const file = readPriceFile(bytes);
  if (typeof file === "string") return { status: file };
  const rows = file.rows.length;
  const exam = await examine(pool, companyId, actor, file);
  const { findings } = exam;
  if (findings.refused.length) return { status: "refused", rows, findings };
  // The same file again, also when the answer to the first confirmation was lost.
  const [first, ...then] = actionsOf(file, exam);
  if (!first) return { status: "already_imported", rows, findings };
  if (digest === undefined) return { status: "examined", digest: exam.digest, rows, findings };
  if (digest !== exam.digest) return { status: "exam_again" };
  try {
    const input: ImportInput = { ...(first.input as object), exam: { ...exam, file }, then };
    const done = await performAction(pool, { companyId, actor, via: "web", ...first, input });
    // Two confirmations at once: the second waited for the first, and found its rows.
    if (done === "unchanged") return importPrices(pool, companyId, actor, bytes);
    return { status: "imported", rows };
  } catch (error) {
    if (error instanceof ActionFailedError && error.cause instanceof PriceImportChangedError)
      return { status: "exam_again" };
    try {
      catalogRefusal(error);
    } catch (refusal) {
      if (refusal instanceof CatalogDeniedError) return null;
      if (refusal instanceof QuoteSalesOffError) return { status: "catalog_off" };
      throw refusal;
    }
  }
}
