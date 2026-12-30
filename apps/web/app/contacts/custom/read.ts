// SPDX-License-Identifier: AGPL-3.0-only
import { type PersonActor, readContactCustomForm, readContactCustomSettings } from "@weft/core";
import { historyContext } from "../../../lib/history";
import { whenAvailable } from "../read";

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
    : ((await whenAvailable("contact_custom_form", () =>
        readContactCustomForm(context.pool, context.companyId, person, id).catch(revoked),
      )) ?? null);
}
