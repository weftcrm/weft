// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";
import type { PersonActor } from "../actions.ts";
import { type RecordPolicy, recordPolicy } from "../authorize.ts";
import { asViewer } from "../contacts.ts";
import { pluginRecordJson } from "../plugin-context.ts";
import type { ImportAuthor } from "./agenda.ts";
import { validateSourceKey, validateSourceTable } from "./map.ts";
import {
  hashImportToken,
  ImportInputError,
  type ImportSessionCredentials,
  validateImportUuid,
} from "./session.ts";

export type SubjectImport = {
  sourceTable: string;
  sourceKey: string;
  createdAt: string;
  /** Only of an activity. */
  cancelled?: never;
  assigneeNotRecorded?: never;
} & (
  | ({ kind: "note"; body: string; contactId: string; policy: RecordPolicy } & ImportAuthor)
  | ((
      | { contactId: string; policy: RecordPolicy }
      | { contactId?: never; policy?: never; numbers?: never }
    ) & {
      kind: "plugin";
      authorId: string;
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
  for (const field of ["cancelled", "assigneeNotRecorded"] as const)
    if (row[field] !== undefined) throw new ImportInputError(field, "only for an activity");
  const normalized = row.policy === undefined ? undefined : recordPolicy(row.policy, row.contactId);
  // Keep the entire note in the import fingerprint, including extra policy fields.
  // Normalized subjects and defaults still compare as before.
  const policy = row.kind === "note" ? { ...row.policy, ...normalized } : normalized;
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

/** Raise the native counter without assigning a historical slot to a record. */
export async function reservePluginNumber(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  session: ImportSessionCredentials,
  pluginId: string,
  series: string,
  number: number,
): Promise<number> {
  if (!Number.isSafeInteger(number) || number < 1)
    throw new RangeError("Invalid historical number");
  return asViewer(pool, company, person, async (client) => {
    const result = await client.query<{ maximum: string }>(
      "select weft.reserve_plugin_number($1,$2,$3,$4,$5,$6) as maximum",
      [
        validateImportUuid(session.sessionId, "sessionId"),
        hashImportToken(session.token),
        session.batchKey,
        pluginId,
        series,
        number,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error("Missing number reservation");
    return Number(row.maximum);
  });
}
