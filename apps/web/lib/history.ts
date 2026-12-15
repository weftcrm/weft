// SPDX-License-Identifier: AGPL-3.0-only
import {
  contactRelationCursor,
  type HistoryKind,
  maySearchAudit,
  type PersonActor,
  readRecordHistory,
} from "@weft/core";
import { instanceCompanyId } from "./company";
import { businessPool } from "./database";

export function historyContext() {
  const pool = businessPool();
  const companyId = instanceCompanyId();
  return pool === undefined || companyId === undefined ? undefined : { pool, companyId };
}

export async function historyFor(
  person: PersonActor,
  kind: HistoryKind,
  id: string,
  after: unknown,
  dealWritableHint?: boolean,
) {
  const context = historyContext();
  if (context === undefined) return null;
  try {
    return await readRecordHistory(
      context.pool,
      context.companyId,
      person,
      kind,
      id,
      contactRelationCursor(after),
      dealWritableHint,
    );
  } catch (error) {
    if ((error as { code?: string } | null)?.code === "42501") return null;
    throw error;
  }
}

export async function maySearchAuditFor(person: PersonActor): Promise<boolean> {
  const context = historyContext();
  if (context === undefined) return false;
  try {
    return await maySearchAudit(context.pool, context.companyId, person);
  } catch (error) {
    if ((error as { code?: string } | null)?.code === "42501") return false;
    throw error;
  }
}
