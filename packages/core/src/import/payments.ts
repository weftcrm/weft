// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";
import type { PersonActor } from "../actions.ts";
import { asViewer } from "../contacts.ts";
import { validateSourceKey, validateSourceTable } from "./map.ts";
import { hashImportToken, type ImportSessionCredentials, validateImportUuid } from "./session.ts";

type PaymentHistory = {
  sourceKey: string;
  sourceTable: string;
  authorId: string;
  createdAt: string;
} & (
  | { kind: "account"; details: string; archived?: boolean }
  | { kind: "receipt" | "reversal" | "void"; revision: string; amount: string; account?: string }
  | { kind: "plan"; revision: string; amount: string; count: number; firstDue?: string | null }
);
type Receipt =
  { outcome: "applied" | "skipped"; targetId: string; receiptId: string } | { outcome: "conflict" };

export async function importPayment(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
  session: ImportSessionCredentials,
  input: PaymentHistory,
): Promise<Receipt> {
  const { sourceTable, sourceKey, ...row } = input;
  return asViewer(pool, company, actor, async (client) => {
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
