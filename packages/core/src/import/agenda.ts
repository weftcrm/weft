// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";
import type { PersonActor } from "../actions.ts";
import type { ActivityKind } from "../activities.ts";
import { type RecordPolicy, recordPolicy } from "../authorize.ts";
import { asViewer } from "../contacts.ts";
import { validateSourceKey, validateSourceTable } from "./map.ts";
import {
  hashImportToken,
  ImportInputError,
  type ImportSessionCredentials,
  validateImportUuid,
} from "./session.ts";
/**
 * Who wrote a row in the older system. When that system does not say it, the package declares it:
 * a row that has neither the person nor the declaration is refused.
 */
export type ImportAuthor =
  { authorId: string; authorNotRecorded?: never } | { authorId?: never; authorNotRecorded: true };
export type TimelineSource = ImportAuthor & {
  sourceTable: string;
  sourceKey: string;
  contactId: string;
  createdAt: string;
};
export type AgendaImport = TimelineSource & {
  kind: "activity";
  activityKind: ActivityKind;
  title: string;
  completed: boolean;
  /** It was cancelled: it is not completed and has no outcome. */
  cancelled?: boolean;
  deadlineDate?: string;
  outcome?: string;
  policy: RecordPolicy;
} & (
    | { assignee: string; assigneeNotRecorded?: never }
    /** Only of an activity that is closed or cancelled. An open one needs an assignee. */
    | { assignee?: never; assigneeNotRecorded: true }
  ) &
  (
    | { startsAt: string; timeZone: string; startsOn?: never; endsOn?: never }
    | { startsOn: string; endsOn?: string; startsAt?: never; timeZone?: never }
  );
type Result =
  { outcome: "applied" | "skipped"; targetId: string; receiptId: string } | { outcome: "conflict" };

export function validateAgendaDates(
  input: Pick<AgendaImport, "startsOn" | "endsOn" | "deadlineDate">,
): void {
  for (const field of ["startsOn", "endsOn", "deadlineDate"] as const) {
    const date = input[field];
    if (date === undefined) continue;
    if (
      typeof date !== "string" ||
      !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(date) ||
      !Number.isFinite(Date.parse(date)) ||
      new Date(date).toISOString().slice(0, 10) !== date ||
      date.startsWith("0000")
    ) {
      throw new ImportInputError(field, "expected a calendar date");
    }
  }
  if (input.endsOn !== undefined && (!input.startsOn || input.endsOn < input.startsOn)) {
    throw new ImportInputError("endsOn", "expected a date on or after startsOn");
  }
}

/** An insert-only historical adapter. Changed input never overwrites a reviewed record. */
export async function importAgenda(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  session: ImportSessionCredentials,
  input: AgendaImport,
): Promise<Result> {
  validateAgendaDates(input);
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
