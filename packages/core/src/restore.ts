// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";
import { withCompany } from "./context.ts";
import { coreStores } from "./rights.ts";

type Entry = {
  id: string;
  ordinal: number;
  operation: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11;
  subject: string;
};
/**
 * What a plugin declared for one purpose when an erasure was carried out. It
 * names record types and fields, never a person or a value. Its id is the hash
 * of its body, and a journal entry of operation 7 names it.
 */
export type PurposeDeclaration = { id: string; body: unknown };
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
        ![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].includes(entry.operation),
    ) ||
    new Set(entries.map((entry) => entry.id)).size !== entries.length
  )
    throw new Error("Invalid rights journal");
}

/**
 * The contacts that the journal names for an entry: operation 10 says which earlier entry it
 * completes, and one operation 11 for each contact follows it. A replay uses them, because the
 * merges of a restored copy can differ from those of the day of the erasure.
 */
export function namedPeople(entries: readonly Entry[]): ReadonlyMap<string, readonly string[]> {
  const seen = new Set<string>();
  const named = new Map<string, string[]>();
  let people: string[] | null = null;
  for (const { id, operation, subject } of entries) {
    if (operation === 11) {
      if (!people) throw new Error("Invalid rights journal");
      people.push(subject);
    } else if (people?.length === 0) throw new Error("Invalid rights journal");
    else if (operation === 10) {
      if (!seen.has(subject)) throw new Error("Invalid rights journal");
      people = [];
      named.set(subject, people);
    } else people = null;
    seen.add(id);
  }
  if (people?.length === 0) throw new Error("Invalid rights journal");
  return named;
}

export interface RightsReplica {
  /** Durable, append-only. Reject any conflicting prefix. Keep every declaration. */
  replicate(
    company: string,
    entries: readonly Entry[],
    declarations: readonly PurposeDeclaration[],
  ): Promise<void>;
  /** Verify independently against the live high-water mark, never the restored copy. */
  verifiedSnapshot(company: string): Promise<{
    entries: readonly Entry[];
    head: number;
    declarations?: readonly PurposeDeclaration[];
  } | null>;
}

/** The replay of an erasure of one purpose could not finish. The restore stays closed. */
export class PurposeRestoreClosed extends Error {}

async function journal(client: pg.PoolClient) {
  return (
    await client.query<Entry>(
      "select id,ordinal::integer,operation,subject_id as subject from weft.person_rights where company_id=weft.require_company() order by ordinal",
    )
  ).rows;
}
async function declarations(client: pg.PoolClient, entries: readonly Entry[]) {
  const ids = entries.filter((entry) => entry.operation === 7).map((entry) => entry.subject);
  if (ids.length === 0) return [];
  return (
    await client.query<PurposeDeclaration>(
      "select id, body from weft.purpose_declarations where company_id=weft.require_company() and id=any($1::uuid[]) order by id",
      [ids],
    )
  ).rows;
}

export async function replicateRights(pool: pg.Pool, company: string, replica: RightsReplica) {
  const { entries, declared } = await withCompany(pool, company, async (client) => {
    const entries = await journal(client);
    return { entries, declared: await declarations(client, entries) };
  });
  validateJournal(entries, entries.length);
  await replica.replicate(company, entries, declared);
}

/** Offline migrator only. Keep web, queues, indexers and exports stopped until this resolves. */
export async function replayRights(
  pool: pg.Pool,
  company: string,
  replica: RightsReplica,
  stores: readonly string[],
  extensions: ReadonlyMap<string, (entry: Entry) => Promise<void>>,
  options: {
    /**
     * An item the erasure could not settle stays held for the owner, as it
     * does on a live installation, instead of closing the restore.
     */
    keepReviews?: boolean;
    /** Runs in the same transaction, after the last journal entry. */
    settle?: (client: pg.PoolClient) => Promise<void>;
  } = {},
) {
  if (
    coreStores.some((store) => !stores.includes(store)) ||
    stores.some((store) => !coreStores.some((core) => core === store) && !extensions.has(store))
  )
    throw new Error("Missing rights handler");
  const snapshot = await replica.verifiedSnapshot(company);
  if (!snapshot) throw new Error("Rights journal unavailable");
  validateJournal(snapshot.entries, snapshot.head);
  const named = namedPeople(snapshot.entries);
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
    // Put back the declarations the replica kept. Each id must be the hash of
    // its body, so a replica cannot change what an erasure removes.
    for (const declaration of snapshot.declarations ?? []) {
      const stored = await client.query<{ id: string }>(
        "select weft.purpose_declaration_restore($1::jsonb) as id",
        [JSON.stringify(declaration.body)],
      );
      if (stored.rows[0]?.id !== declaration.id) throw new Error("Invalid purpose declaration");
    }
    for (const entry of snapshot.entries.slice(local.length)) {
      let ready: boolean;
      try {
        const result = await client.query("select weft.replay_right($1,$2,$3,$4,$5) as ready", [
          entry.id,
          entry.ordinal,
          entry.operation,
          entry.subject,
          named.get(entry.id) ?? null,
        ]);
        ready = result.rows[0]?.ready === true;
      } catch (error) {
        if ((error as { code?: string }).code !== "WPD01") throw error;
        throw new PurposeRestoreClosed(
          "Purpose erasure declaration unavailable in the replica: the restore stays closed. " +
            "Recover the declarations from the rights replica before opening this copy.",
        );
      }
      if (!ready && entry.operation === 7 && !options.keepReviews)
        throw new PurposeRestoreClosed(
          "A restored item could not be erased for its purpose: the restore stays closed. " +
            "Repair the item in the offline copy and replay again.",
        );
      if (!ready && entry.operation !== 7) throw new Error("Privacy review required");
      for (const apply of extensions.values()) await apply(entry);
    }
    // A reminder due before the restore may have gone in the lost timeline.
    const reminders = await client.query(
      "select to_regprocedure('weft.web_reminder_restored()') is not null as ready",
    );
    if (reminders.rows[0]?.ready) await client.query("select weft.web_reminder_restored()");
    // A link that was closed or renewed after the copy would open again.
    const links = await client.query(
      "select to_regprocedure('weft.personal_document_links_restored()') is not null as ready",
    );
    if (links.rows[0]?.ready) await client.query("select weft.personal_document_links_restored()");
    await options.settle?.(client);
  });
}
