// SPDX-License-Identifier: AGPL-3.0-only
import { type PersonActor, readContactCustomFields, readContactCustomSettings } from "@weft/core";
import { historyContext } from "../../../lib/history";

function revoked(error: unknown): null {
  if ((error as { code?: string } | null)?.code === "42501") return null;
  throw error;
}

export async function contactCustomSettingsFor(person: PersonActor) {
  const context = historyContext();
  return context === undefined
    ? null
    : readContactCustomSettings(context.pool, context.companyId, person).catch(revoked);
}

export async function contactCustomFieldsFor(person: PersonActor, id: string) {
  const context = historyContext();
  return context === undefined
    ? null
    : readContactCustomFields(context.pool, context.companyId, person, id).catch(revoked);
}
