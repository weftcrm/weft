// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";
import { type HeldConnection, holdConnection } from "./context.ts";
import { INDEXER_ROLE } from "./roles.ts";
import { UnsafeConnectionError } from "./session.ts";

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

async function requireIndexerLogin(client: pg.PoolClient): Promise<void> {
  const role = await client.query<{ ok: boolean }>(
    "select current_user = $1 and session_user = current_user as ok",
    [INDEXER_ROLE],
  );
  if (role.rows[0]?.ok !== true) {
    throw new UnsafeConnectionError(INDEXER_ROLE, ["index statements require the indexer login"]);
  }
}

export async function withIndexDdlLock<T>(
  pool: pg.Pool,
  work: (held: HeldConnection) => Promise<T>,
): Promise<T | undefined> {
  const held = await holdConnection(pool);
  let locked = false;
  let discard: unknown;
  try {
    await requireIndexerLogin(held.client);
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

export async function buildIndex(
  client: pg.PoolClient,
  id: string,
  unique: boolean,
): Promise<void> {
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
  // The disposable search and unique builds cover the same live and
  // reserved sets as the protected projection.
  const columns = unique ? "company_id,key" : "company_id,key,contact_id";
  const live = unique ? "" : " and live";
  // A single, top-level DDL statement. Only a strictly parsed internal UUID
  // and fixed identifiers can reach the DDL text.
  await client.query(
    `create ${prefix}index concurrently ${name} on weft_index.keys (${columns})
     where build_id = '${id}'::uuid${live}`,
  );
}

/** Copy the protected snapshot using the indexer login. Keep the two
 * relations in separate execution contexts, even though they share a database.
 */
export async function copyContactIndexSnapshot(
  client: pg.PoolClient,
  company: string,
  build: string,
  job: Attempt,
): Promise<void> {
  await requireIndexerLogin(client);
  let after: string | null = null;
  do {
    const result: pg.QueryResult<{ contact_id: string }> = await client.query(
      `with batch as materialized (
         select * from weft.contact_index_batch($1,$2,$3,$4)
       ), copied as (
         insert into weft_index.keys (company_id,build_id,contact_id,key,live)
         select $5,$6,b.contact_id,b.key,b.live from batch b
         where not exists (select from weft_index.keys k
           where k.company_id = $5 and k.build_id = $6 and k.contact_id = b.contact_id)
       )
       select contact_id from batch order by contact_id desc limit 1`,
      [job.id, job.owner, job.attempt, after, company, build],
    );
    after = result.rows[0]?.contact_id ?? null;
  } while (after !== null);
}

export async function runContactIndexBuild(
  held: HeldConnection,
  company: string,
  job: Attempt,
): Promise<boolean> {
  const claim = [job.id, job.owner, job.attempt];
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
      await held.inCompany(company, (client) =>
        copyContactIndexSnapshot(client, company, build.id, job),
      );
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

export async function cleanContactIndexes(held: HeldConnection, company: string): Promise<void> {
  try {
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
    await held.inCompany(company, async (client) => {
      await client.query(
        `delete from weft_index.keys k where k.company_id = $1 and k.build_id = $2
           and k.contact_id in (select v.contact_id from weft_index.keys v
             where v.company_id = $1 and v.build_id = $2 order by v.contact_id
             limit (weft.contact_index_limits()->>'cleanupBatch')::integer)`,
        [company, id],
      );
      const remaining = await client.query(
        "select 1 from weft_index.keys where company_id = $1 and build_id = $2 limit 1",
        [company, id],
      );
      if (remaining.rows.length === 0) {
        await client.query("select weft.contact_index_cleanup($1)", [id]);
      }
    });
  } catch (error) {
    if (!retryableDdl(error)) throw error;
  }
}
