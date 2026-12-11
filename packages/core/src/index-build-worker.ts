// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";
import { type HeldConnection, holdConnection } from "./context.ts";

export const INDEX_BUILD_JOB = "core.index.build";

const LOCK = "pg_catalog.hashtextextended('weft.contact_index.ddl', 0)";

interface Attempt {
  id: string;
  owner: string;
  attempt: number;
}

export function contactIndexName(id: string, unique: boolean): string {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) {
    throw new Error("invalid index build id");
  }
  return `contact_index_${id.replaceAll("-", "")}_${unique ? "u" : "s"}`;
}

function sqlstate(error: unknown): string | undefined {
  return (error as { code?: string } | null)?.code;
}

function retryableDdl(error: unknown): boolean {
  const code = sqlstate(error);
  return code === "55P03" || code === "57014" || code === "40P01" || code === "40001";
}

async function underDdlLock<T>(
  pool: pg.Pool,
  work: (held: HeldConnection) => Promise<T>,
): Promise<T | undefined> {
  const held = await holdConnection(pool);
  let locked = false;
  let discard: unknown;
  try {
    const row = await held.client.query<{ locked: boolean }>(
      `select pg_catalog.pg_try_advisory_lock(${LOCK}) as locked`,
    );
    locked = row.rows[0]?.locked === true;
    if (!locked) return undefined;
    await held.client.query("set lock_timeout = '2s'");
    return await work(held);
  } finally {
    try {
      if (locked) {
        await held.client.query("reset lock_timeout");
        await held.client.query(`select pg_catalog.pg_advisory_unlock(${LOCK})`);
      }
    } catch (error) {
      discard = error;
    } finally {
      await held.release(discard);
    }
  }
}

async function buildIndex(client: pg.PoolClient, id: string, unique: boolean): Promise<void> {
  const name = contactIndexName(id, unique);
  const existing = await client.query<{ valid: boolean }>(
    `select i.indisvalid and i.indisready as valid from pg_catalog.pg_index i
       join pg_catalog.pg_class c on c.oid = i.indexrelid
      where c.relname = $1 and i.indrelid = 'weft_index.keys'::regclass`,
    [name],
  );
  if (existing.rows[0]?.valid === true) return;
  if (existing.rows.length > 0) {
    await client.query(`drop index concurrently weft_index.${name}`);
  }
  const prefix = unique ? "unique " : "";
  // Only the live search index serves exact key probes. The uniqueness
  // index keys an injective encoding, so it cannot probe a dormant contact
  // by the original bytea key used in the search predicate.
  const columns = unique ? "encode(key,'hex'),company_id" : "company_id,key,contact_id";
  const live = unique ? "" : " and live";
  // A single, top-level DDL statement. Only a strictly parsed internal UUID
  // and fixed identifiers can reach the DDL text.
  await client.query(
    `create ${prefix}index concurrently ${name} on weft_index.keys (${columns})
     where build_id = '${id}'::uuid${live}`,
  );
}

export async function runContactIndexBuild(
  pool: pg.Pool,
  company: string,
  job: Attempt,
): Promise<boolean> {
  const claim = [job.id, job.owner, job.attempt];
  return (
    (await underDdlLock(pool, async (held) => {
      try {
        const build = await held.inCompany(company, async (client) => {
          const result = await client.query<{ id: string; mode: "search" | "unique" }>(
            "select id,mode from weft.contact_index_prepare($1,$2,$3)",
            claim,
          );
          return result.rows[0];
        });
        if (build === undefined) return false;
        const canBuild = await held.inCompany(company, async (client) => {
          const result = await client.query<{ ok: boolean }>(
            "select weft.contact_index_check($1,$2,$3) as ok",
            claim,
          );
          return result.rows[0]?.ok === true;
        });
        if (canBuild) {
          if (build.mode === "unique") await buildIndex(held.client, build.id, true);
          await buildIndex(held.client, build.id, false);
        }
        return await finish(held, company, claim, null);
      } catch (error) {
        if (retryableDdl(error)) return false;
        // Connections and query timeouts are retried by S04 after the lease.
        if (sqlstate(error) === undefined || sqlstate(error)?.startsWith("08")) throw error;
        return await finish(
          held,
          company,
          claim,
          sqlstate(error) === "23505" ? "duplicates" : "worker",
        );
      }
    })) ?? false
  );
}

async function finish(
  held: HeldConnection,
  company: string,
  claim: readonly (string | number)[],
  reason: string | null,
): Promise<boolean> {
  return held.inCompany(company, async (client) => {
    const result = await client.query<{ ok: boolean }>(
      "select weft.contact_index_finish($1,$2,$3,$4) as ok",
      [...claim, reason],
    );
    return result.rows[0]?.ok === true;
  });
}

export async function cleanContactIndexes(pool: pg.Pool, company: string): Promise<void> {
  try {
    await underDdlLock(pool, async (held) => {
      const id = await held.inCompany(company, async (client) => {
        const result = await client.query<{ id: string | null }>(
          "select weft.contact_index_cleanup_candidate() as id",
        );
        return result.rows[0]?.id;
      });
      if (id == null) return;
      for (const unique of [true, false]) {
        await held.client.query(
          `drop index concurrently if exists weft_index.${contactIndexName(id, unique)}`,
        );
      }
      await held.inCompany(company, (client) =>
        client.query("select weft.contact_index_cleanup($1)", [id]),
      );
    });
  } catch (error) {
    if (!retryableDdl(error)) throw error;
  }
}
