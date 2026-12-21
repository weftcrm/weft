// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";
import type { PersonActor } from "../actions.ts";
import type { ActivityKind } from "../activities.ts";
import { type RecordPolicy, recordPolicy } from "../authorize.ts";
import { asViewer } from "../contacts.ts";
import { validateSourceKey, validateSourceTable } from "./map.ts";
import { hashImportToken, type ImportSessionCredentials, validateImportUuid } from "./session.ts";
export interface TimelineSource {
  sourceTable: string;
  sourceKey: string;
  contactId: string;
  authorId: string;
  createdAt: string;
}
export type AgendaImport = TimelineSource & {
  kind: "activity";
  activityKind: ActivityKind;
  title: string;
  assignee: string;
  completed: boolean;
  startsAt: string;
  timeZone: string;
  outcome?: string;
  policy: RecordPolicy;
};
type Result =
  { outcome: "applied" | "skipped"; targetId: string; receiptId: string } | { outcome: "conflict" };

/** An insert-only historical adapter. Changed input never overwrites a reviewed record. */
export async function importAgenda(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  session: ImportSessionCredentials,
  input: AgendaImport,
): Promise<Result> {
  return applyTimeline(pool, company, person, session, {
    ...input,
    policy: recordPolicy(input.policy, input.contactId),
  });
}
export async function applyTimeline(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  session: ImportSessionCredentials,
  input: AgendaImport | import("./contacts.ts").StatusImport,
): Promise<Result> {
  const { sourceTable, sourceKey, ...row } = input;

  return asViewer(pool, company, person, async (client) => {
    const result = await client.query<{ answer: Result }>(
      "select weft.import_timeline($1,$2,$3,$4,$5,$6,$7) as answer",
      [
        validateImportUuid(session.sessionId, "sessionId"),
        hashImportToken(session.token),
        session.batchKey,
        validateSourceTable(sourceTable),
        validateSourceKey(sourceKey),
        1,
        JSON.stringify(row),
      ],
    );
    const answer = result.rows[0]?.answer;
    if (!answer) throw new Error("Missing import receipt");
    return answer;
  });
}
