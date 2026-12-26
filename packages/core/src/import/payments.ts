// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";
import type { PersonActor } from "../actions.ts";
import { asViewer } from "../contacts.ts";
import type { PaymentMeans } from "../payments.ts";
import type { ImportAuthor } from "./agenda.ts";
import { validateSourceKey, validateSourceTable } from "./map.ts";
import {
  hashImportToken,
  type ImportSessionCredentials,
  requireImportField,
  validateImportUuid,
} from "./session.ts";

/** How and on which day (YYYY-MM-DD) the money moved. Leave out what nobody knows. */
export interface ImportMoved {
  means?: PaymentMeans;
  paidOn?: string;
}
type PaymentHistory = {
  sourceKey: string;
  sourceTable: string;
  /** When the entry was written. It is not the day of the payment. */
  createdAt: string;
} & ImportAuthor &
  (
    | { kind: "account"; details: string; archived?: boolean }
    | ({
        kind: "receipt" | "reversal";
        revision: string;
        amount: string;
        account?: string;
      } & ImportMoved)
    | { kind: "void"; revision: string; amount: string; account?: string }
    /** Nobody knows yet what was paid: the balance is not to collect until it is confirmed. */
    | { kind: "unverified"; revision: string }
    /** What was paid in all, also 0. Weft adds only the part that no other entry has. */
    | ({ kind: "confirmation"; revision: string; paid: string } & ImportMoved)
    | { kind: "plan"; revision: string; amount: string; count: number; firstDue?: string | null }
  );
type Receipt =
  { outcome: "applied" | "skipped"; targetId: string; receiptId: string } | { outcome: "conflict" };

/** The first thing in the row that an older database does not know. */
function newField(row: Record<string, unknown>) {
  if (row.kind === "unverified" || row.kind === "confirmation") return "kind";
  return ["authorNotRecorded", "means", "paidOn"].find((field) => row[field] !== undefined);
}

export async function importPayment(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
  session: ImportSessionCredentials,
  input: PaymentHistory,
): Promise<Receipt> {
  const { sourceTable, sourceKey, ...row } = input;
  return asViewer(pool, company, actor, async (client) => {
    await requireImportField(client, "balance", newField(row));
    const result = await client.query<{ answer: Receipt }>(
      "select weft.import_payment($1,$2,$3,$4,$5,$6) as answer",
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
    if (!answer) throw new Error("Missing payment receipt");
    return answer;
  });
}
