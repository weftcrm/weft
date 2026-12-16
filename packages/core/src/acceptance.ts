// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { asViewer } from "./contacts.ts";
import { weftVersion } from "./version.ts";

interface AcceptanceState {
  steps: string;
  version: string;
  approval: { version: string; actor?: string; name?: string | null; at?: string } | null;
}

/** Omit steps to read. Reject a stale form before applying its checks to another build. */
export function acceptanceState(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  steps?: string,
  expectedVersion?: string,
) {
  const version = weftVersion();
  if (!version) throw new Error("Sales acceptance requires a Weft build identifier");
  if (expectedVersion !== undefined && expectedVersion !== version) return Promise.resolve(null);
  return asViewer(pool, company, person, async (client) => {
    const { rows } = await client.query<{ state: AcceptanceState | null }>(
      "select weft.acceptance_checklist($1, $2) as state",
      [steps ?? null, version],
    );
    return rows[0]?.state ?? null;
  });
}

export async function acceptanceChecklist(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  steps?: string,
) {
  return (await acceptanceState(pool, company, person, steps))?.steps ?? null;
}
