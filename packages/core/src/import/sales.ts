// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";
import type { PersonActor } from "../actions.ts";
import { asViewer } from "../contacts.ts";
import type { PrintInput, PrintLine, PrintMoney } from "../print.ts";
import { salesPrintInput } from "../quote-print.ts";
import type { ImportAuthor } from "./agenda.ts";
import { validateSourceTable, writtenSourceKey } from "./map.ts";
import type { ImportMoved } from "./payments.ts";
import {
  hashImportToken,
  type ImportSessionCredentials,
  requireImportField,
  validateImportUuid,
} from "./session.ts";

/** An imported document has its discounts in percent, or already in its amounts. */
type OnlyHere = "discountMinor" | "roundingMinor";
export type Stored<T> = T extends bigint
  ? string
  : T extends readonly (infer Item)[]
    ? readonly Stored<Item>[]
    : T extends object
      ? { [K in keyof T as K extends OnlyHere ? never : K]: Stored<T[K]> }
      : T;

export interface LineExtension {
  schema: string;
  reference: string;
  side: string;
  text: string;
  data: Record<string, unknown>;
}

type Values = Record<string, unknown>;

interface SalesRow {
  kind: "quote" | "order";
  /** The place of the number in the counter of its year. Without them when there is a label. */
  year?: number;
  sequence?: number;
  createdAt: string;
  previousId?: string;
  quoteId?: string;
  evidence?: string;
  reason?: string;
  subjects: readonly string[];
  purpose: "operational" | "consent";
  document: Stored<
    Omit<
      PrintInput,
      | "language"
      | "lines"
      | "number"
      | "labelled"
      | "money"
      | "untaxed"
      | "bank"
      | "inlineTerms"
      | "evidence"
    >
  > & {
    number?: string;
    /** Of an order without a number, in place of it: the name that the package gives to it. */
    label?: string;
    lines: readonly (Stored<PrintLine> & { id: string; extensions: readonly LineExtension[] })[];
    /** Complete taxes, or a known total that says its taxes were not recorded, or no amount. */
    money:
      | Stored<PrintMoney>
      | { currency: string; payableMinor: string; taxesNotRecorded: true }
      | null;
  };
}

export type SalesRevision = SalesRow & ImportAuthor;

/**
 * An imported document as weft.sales_payload gives it since 0175, for a database that does not have
 * it yet. Older versions kept a declaration beside the value that it replaces: the value counts.
 */
export function recordedSale<
  Row extends {
    authorId?: unknown;
    authorNotRecorded?: unknown;
    document: { number?: unknown; label?: unknown; money?: object | null };
  },
>(row: Row): Row {
  const { authorNotRecorded: _author, ...signed } = row;
  const { label: _label, ...numbered } = row.document;
  const { taxesNotRecorded: _taxes, ...taxed } = (row.document.money ?? {}) as Values;
  return {
    ...(row.authorId ? signed : row),
    document: {
      ...(row.document.number ? numbered : row.document),
      ...(taxed.vatMinor ? { money: taxed } : {}),
    },
  } as Row;
}

/** A revision that has everything: author, number and taxes, or no amount. */
export type NumberedSale = Extract<SalesRevision, { authorId: string }> & {
  document: { number: string; money: Stored<PrintMoney> | null };
};

/**
 * What is known of the money of an imported order or accepted quote: nothing yet, or what was paid in
 * all, also "0", and who said it when. Without it an order is to collect as before, and a quote is not.
 */
export type ImportBalance =
  "to_verify" | ({ paid: string; createdAt: string } & ImportAuthor & ImportMoved);

type Receipt =
  | {
      outcome: "applied" | "skipped";
      targetId: string;
      receiptId: string;
      lineGrossGapMinor: string | null;
    }
  | { outcome: "conflict" };

export async function importSalesRevision(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  session: ImportSessionCredentials,
  input: SalesRevision & { sourceKey: string; sourceTable: string; balance?: ImportBalance },
): Promise<Receipt> {
  const { sourceKey, sourceTable, ...row } = input;
  salesPrintInput(row, "en");
  row.subjects = row.subjects.map((id) => validateImportUuid(id, "subject")).sort();
  return asViewer(pool, company, person, async (client) => {
    await requireImportField(client, "balance", row.balance === undefined ? undefined : "balance");
    const result = await client.query<{ answer: Receipt }>(
      "select weft.import_sales_revision($1,$2,$3,$4,$5,$6) as answer",
      [
        validateImportUuid(session.sessionId, "sessionId"),
        hashImportToken(session.token),
        session.batchKey,
        validateSourceTable(sourceTable),
        writtenSourceKey(sourceKey, { name: row.document.contact }),
        JSON.stringify(row),
      ],
    );
    const answer = result.rows[0]?.answer;
    if (!answer) throw new Error("Missing sales receipt");
    return answer;
  });
}
