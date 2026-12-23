// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";
import { withCompany } from "./context.ts";
import { coreStores } from "./rights.ts";

type Entry = { id: string; ordinal: number; operation: 1 | 2 | 3 | 4 | 5; subject: string };
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export function validateJournal(entries: readonly Entry[], head: number) {
  if (
    entries.length !== head ||
    entries.some(
      (entry, i) =>
        Object.keys(entry).sort().join() !== "id,operation,ordinal,subject" ||
        !uuid.test(entry.id) ||
        !uuid.test(entry.subject) ||
        entry.ordinal !== i + 1 ||
        ![1, 2, 3, 4, 5].includes(entry.operation),
    ) ||
    new Set(entries.map((entry) => entry.id)).size !== entries.length
  )
    throw new Error("Invalid rights journal");
}

export interface RightsReplica {
  /** Durable, append-only. Reject any conflicting prefix. */
  replicate(company: string, entries: readonly Entry[]): Promise<void>;
  /** Verify independently against the live high-water mark, never the restored copy. */
  verifiedSnapshot(company: string): Promise<{ entries: readonly Entry[]; head: number } | null>;
}

async function journal(client: pg.PoolClient) {
  return (
    await client.query<Entry>(
      "select id,ordinal::integer,operation,subject_id as subject from weft.person_rights where company_id=weft.require_company() order by ordinal",
    )
  ).rows;
}
export async function replicateRights(pool: pg.Pool, company: string, replica: RightsReplica) {
  const entries = await withCompany(pool, company, journal);
  validateJournal(entries, entries.length);
  await replica.replicate(company, entries);
}

/** Offline migrator only. Keep web, queues, indexers and exports stopped until this resolves. */
export async function replayRights(
  pool: pg.Pool,
  company: string,
  replica: RightsReplica,
  stores: readonly string[],
  extensions: ReadonlyMap<string, (entry: Entry) => Promise<void>>,
) {
  if (
    coreStores.some((store) => !stores.includes(store)) ||
    stores.some((store) => !coreStores.some((core) => core === store) && !extensions.has(store))
  )
    throw new Error("Missing rights handler");
  const snapshot = await replica.verifiedSnapshot(company);
  if (!snapshot) throw new Error("Rights journal unavailable");
  validateJournal(snapshot.entries, snapshot.head);
  await withCompany(pool, company, async (client) => {
    await client.query("select weft.lock_team($1)", [company]);
    const local = await journal(client);
    if (
      local.some((entry, i) => {
        const expected = snapshot.entries[i];
        return (
          !expected ||
          entry.id !== expected.id ||
          entry.subject !== expected.subject ||
          entry.operation !== expected.operation ||
          entry.ordinal !== expected.ordinal
        );
      })
    )
      throw new Error("Divergent rights journal");
    for (const entry of snapshot.entries.slice(local.length)) {
      const result = await client.query("select weft.replay_right($1,$2,$3,$4) as ready", [
        entry.id,
        entry.ordinal,
        entry.operation,
        entry.subject,
      ]);
      if (result.rows[0]?.ready !== true) throw new Error("Privacy review required");
      for (const apply of extensions.values()) await apply(entry);
    }
    // A reminder due before the restore may have gone in the lost timeline.
    const reminders = await client.query(
      "select to_regprocedure('weft.web_reminder_restored()') is not null as ready",
    );
    if (reminders.rows[0]?.ready) await client.query("select weft.web_reminder_restored()");
  });
}
