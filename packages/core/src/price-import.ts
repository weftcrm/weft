// SPDX-License-Identifier: AGPL-3.0-only
// "Import prices" (IMP2): one file of prices, with the products, variants, list and articles that it
// names. All of it is saved in one transaction by the actions that the forms of Sales use, or nothing.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { ActionFollow, PersonActor } from "./actions.ts";
import { ActionFailedError } from "./audit.ts";
import { CatalogDeniedError, catalogRefusal } from "./catalog.ts";
import {
  type ImportInput,
  PRICE_LINKED_REF,
  PRICE_LIST_CREATED_REF,
  PRICE_SET_REF,
  PRODUCT_CREATED_REF,
  PriceImportChangedError,
  VARIANT_CREATED_REF,
} from "./catalog-actions.ts";
import { asViewer, ViewerMismatchError } from "./contacts.ts";
import { performAction } from "./core-actions.ts";
import {
  examinePrices,
  PRICE_GATE,
  type PriceExam,
  type PriceFile,
  PriceImportDeniedError,
  type PriceImportFindings,
  readPriceFile,
  SALES_PRICES,
  type SalesAnswer,
} from "./price-exam.ts";
import { QuoteSalesOffError, salesBarrierReady } from "./quote-gate.ts";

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
  /** The number on this line would be saved as another number. */
  | { readonly status: "number_inexact"; readonly line: number }
  | {
      readonly status:
        | PriceImportGate
        | Ending
        | "file_invalid"
        | "file_too_large"
        | "too_many_rows"
        | "unavailable";
    };
type Ending =
  | "catalog_off"
  /** The file or Sales changed after the exam. */
  | "exam_again"
  /** The wait for the lock of the company, or for a connection, was too long. Nothing is saved. */
  | "busy";

/** What a failure says to the person. Null when the session or a right is gone, also in the middle. */
function endingOf(error: unknown): Ending | null {
  const cause = error instanceof ActionFailedError ? error.cause : error;
  if (cause instanceof PriceImportChangedError) return "exam_again";
  if (cause instanceof ViewerMismatchError) return null;
  const { code, message } = (cause ?? {}) as { code?: unknown; message?: unknown };
  const waited =
    code === "57014" ||
    code === "55P03" ||
    // The pool gives this error no code.
    message === "timeout exceeded when trying to connect";
  // An action whose end is unknown may have saved, so nobody can say that nothing was.
  if (waited && !(error instanceof ActionFailedError && error.recorded === "unknown"))
    return "busy";
  try {
    catalogRefusal(error);
  } catch (refusal) {
    if (refusal instanceof CatalogDeniedError) return null;
    if (refusal instanceof QuoteSalesOffError) return "catalog_off";
    throw refusal;
  }
}

/** Proves the session and the rights in one statement, and says what else an import needs. */
async function prove(pool: pg.Pool, companyId: string, actor: PersonActor) {
  const { rows } = await asViewer(pool, companyId, actor, (client) =>
    client.query<{ may: boolean; on: boolean; regime: string | null }>(PRICE_GATE),
  );
  if (!rows[0]?.may) throw new PriceImportDeniedError("the person may not import prices");
  return rows[0];
}

async function gateOf(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
): Promise<"open" | PriceImportGate> {
  const { on, regime } = await prove(pool, companyId, actor);
  if (!on || !(await salesBarrierReady())) return "catalog_off";
  if (regime === "ready") return "open";
  return regime === "unverified" || regime === "disabled" ? `regime_${regime}` : "regime_missing";
}

/**
 * Ask this before reading a file: "open", why nobody can import now, or null for a person who may not
 * read and add products, lists and prices.
 */
export async function priceImportGate(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
): Promise<"open" | PriceImportGate | Ending | null> {
  try {
    return await gateOf(pool, companyId, actor);
  } catch (error) {
    return endingOf(error);
  }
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

async function answerOf(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  bytes: Uint8Array,
  digest?: string,
): Promise<PriceImportAnswer> {
  const gate = await gateOf(pool, companyId, actor);
  if (gate !== "open") return { status: gate };
  const file = readPriceFile(bytes);
  if (typeof file === "string") return { status: file };
  if ("inexact" in file) return { status: "number_inexact", line: file.inexact };
  const rows = file.rows.length;
  const answer = await asViewer(pool, companyId, actor, (client) =>
    client.query<SalesAnswer>(SALES_PRICES),
  );
  const exam = examinePrices(file, answer.rows[0]);
  const { findings } = exam;
  if (findings.refused.length) return { status: "refused", rows, findings };
  // The same file again, also when the answer to the first confirmation was lost.
  const [first, ...then] = actionsOf(file, exam);
  if (!first) return { status: "already_imported", rows, findings };
  if (digest === undefined) return { status: "examined", digest: exam.digest, rows, findings };
  if (digest !== exam.digest) return { status: "exam_again" };
  const input: ImportInput = { ...(first.input as object), exam: { file, digest }, then };
  const done = await performAction(pool, { companyId, actor, via: "web", ...first, input });
  // Two confirmations at once: the second waited for the first, and found its rows.
  return done === "unchanged"
    ? answerOf(pool, companyId, actor, bytes)
    : { status: "imported", rows };
}

/**
 * Examines a file of prices, or imports it when `digest` is that of the exam that the person read.
 * Null for a person who may not import, also when the session or a right goes away in the middle. No
 * answer or error carries a value of the file.
 */
export async function importPrices(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  bytes: Uint8Array,
  digest?: string,
): Promise<PriceImportAnswer | null> {
  try {
    const answer = await answerOf(pool, companyId, actor, bytes, digest);
    // What was saved is saved, and the answer has only the number of the rows. Every other answer
    // speaks of Sales, so the person is proved once more before it leaves.
    if (answer.status !== "imported") await prove(pool, companyId, actor);
    return answer;
  } catch (error) {
    const status = endingOf(error);
    return status && { status };
  }
}
