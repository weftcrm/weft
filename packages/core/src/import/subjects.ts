// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";
import type { PersonActor } from "../actions.ts";
import { type RecordPolicy, recordPolicy } from "../authorize.ts";
import { asViewer } from "../contacts.ts";
import { pluginRecordJson } from "../plugin-context.ts";
import { validateSourceKey, validateSourceTable } from "./map.ts";
import { hashImportToken, type ImportSessionCredentials, validateImportUuid } from "./session.ts";

export type SubjectImport = {
  sourceTable: string;
  sourceKey: string;
  authorId: string;
  createdAt: string;
} & (
  | { kind: "note"; body: string; contactId: string; policy: RecordPolicy }
  | ((
      | { contactId: string; policy: RecordPolicy }
      | { contactId?: never; policy?: never; numbers?: never }
    ) & {
      kind: "plugin";
      pluginId: string;
      resource: string;
      recordKey: string;
      numbers?: readonly { series: string; idempotencyKey: string; number: number }[];
      label: string;
      value: unknown;
    })
);

type Result =
  { outcome: "applied" | "skipped"; targetId: string; receiptId: string } | { outcome: "conflict" };

/** An insert-only historical adapter. Changed input never overwrites a reviewed record. */
export async function importSubjectRecord(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  session: ImportSessionCredentials,
  input: SubjectImport,
): Promise<Result> {
  const { sourceTable, sourceKey, ...row } = input;
  const policy = row.policy === undefined ? undefined : recordPolicy(row.policy, row.contactId);
  return asViewer(pool, company, person, async (client) => {
    const result = await client.query<{ answer: Result }>(
      "select weft.import_subject_record($1,$2,$3,$4,$5,$6,$7) as answer",
      [
        validateImportUuid(session.sessionId, "sessionId"),
        hashImportToken(session.token),
        session.batchKey,
        validateSourceTable(sourceTable),
        validateSourceKey(sourceKey),
        1,
        pluginRecordJson(policy ? { ...row, policy } : row),
      ],
    );
    const answer = result.rows[0]?.answer;
    if (!answer) throw new Error("Missing import receipt");
    return answer;
  });
}
