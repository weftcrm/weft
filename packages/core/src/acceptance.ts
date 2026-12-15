// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { asViewer } from "./contacts.ts";

/** Omit steps to read. A null result means the viewer is not the owner. */
export function acceptanceChecklist(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  steps?: string,
) {
  return asViewer(pool, company, person, async (client) => {
    const { rows } = await client.query<{ steps: string | null }>(
      "select weft.acceptance_checklist($1) as steps",
      [steps ?? null],
    );
    return rows[0]?.steps ?? null;
  });
}
