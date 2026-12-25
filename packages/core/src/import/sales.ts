// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";
import type { PersonActor } from "../actions.ts";
import { asViewer } from "../contacts.ts";
import type { PrintInput, PrintLine } from "../print.ts";
import { salesPrintInput } from "../quote-print.ts";
import { validateSourceKey, validateSourceTable } from "./map.ts";
import { hashImportToken, type ImportSessionCredentials, validateImportUuid } from "./session.ts";

/** An imported document has its discounts in percent, or already in its amounts. */
type OnlyHere = "discountMinor" | "roundingMinor";
type Stored<T> = T extends bigint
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

export interface SalesRevision {
  kind: "quote" | "order";
  year: number;
  sequence: number;
  authorId: string;
  createdAt: string;
  previousId?: string;
  quoteId?: string;
  evidence?: string;
  reason?: string;
  subjects: readonly string[];
  purpose: "operational" | "consent";
  document: Stored<Omit<PrintInput, "language" | "lines">> & {
    lines: readonly (Stored<PrintLine> & { id: string; extensions: readonly LineExtension[] })[];
  };
}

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
  input: SalesRevision & { sourceKey: string; sourceTable: string },
): Promise<Receipt> {
  const { sourceKey, sourceTable, ...row } = input;
  salesPrintInput(row, "en");
  row.subjects = row.subjects.map((id) => validateImportUuid(id, "subject")).sort();
  return asViewer(pool, company, person, async (client) => {
    const result = await client.query<{ answer: Receipt }>(
      "select weft.import_sales_revision($1,$2,$3,$4,$5,$6) as answer",
      [
        validateImportUuid(session.sessionId, "sessionId"),
        hashImportToken(session.token),
        session.batchKey,
        validateSourceTable(sourceTable),
        validateSourceKey(sourceKey),
        JSON.stringify(row),
      ],
    );
    const answer = result.rows[0]?.answer;
    if (!answer) throw new Error("Missing sales receipt");
    return answer;
  });
}
