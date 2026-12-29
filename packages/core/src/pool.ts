// SPDX-License-Identifier: AGPL-3.0-only
import pg from "pg";
import { admitReturn, ReturnPool } from "./return-pool.ts";
import { ASSISTANT_ROLE, MIGRATION_LOCK, RUNTIME_ROLE } from "./roles.ts";
import { assertRuntimeConnection, missingFunctions } from "./session.ts";
import { returnRequested } from "./version.ts";

export interface PoolOptions {
  /** The role every connection must be: weft_runtime (default), weft_jobs, weft_business, weft_assistant or weft_indexer. */
  role?: string;
  /** Longest wait for a connection, new or from a full pool. */
  connectionTimeoutMillis?: number;
  /** Longest run of one statement, enforced by the server; 0 for none. */
  statementTimeoutMillis?: number;
  /** Longest wait for one query, enforced by the client when the server stops answering. */
  queryTimeoutMillis?: number;
  /** Called when an idle connection fails, for example when the server restarts. */
  onIdleError?: (error: Error) => void;
  /** Most connections open at once. Defaults to 10. */
  max?: number;
}

/** The waits of the runtime pool, so a database that stops answering fails fast. */
export const POOL_TIMEOUTS = Object.freeze({
  connectionTimeoutMillis: 5_000,
  statementTimeoutMillis: 10_000,
  queryTimeoutMillis: 15_000,
});

function logIdleError(error: Error): void {
  // The message of a pg error names no password or connection string.
  console.error(`weft: an idle database connection failed: ${error.message}`);
}

/** One line for each process, on its first connection, also when a bundler copies this module. */
const REPORTED = Symbol.for("weft.missing-functions");
async function reportMissingFunctions(client: pg.ClientBase): Promise<void> {
  const once = globalThis as { [REPORTED]?: boolean };
  if (once[REPORTED]) return;
  once[REPORTED] = true;
  const { absent, noGrant } = await missingFunctions(client);
  if (absent)
    console.error(
      `weft: migrations not finished, missing ${absent}; no grant: ${noGrant || "none"}`,
    );
  else if (noGrant) console.error(`weft: grant missing: ${noGrant}`);
}

/**
 * A connection pool for a runtime role. Every new connection must pass the runtime
 * check (session.ts) before anyone uses it, so a misconfigured connection string
 * that names a privileged role fails instead of running queries. Every wait is
 * bounded, and a connection that fails while idle is logged and replaced, not
 * thrown as an unhandled error.
 */
export function createPool(connectionString: string, options: PoolOptions = {}): pg.Pool {
  const role = options.role ?? RUNTIME_ROLE;
  const returning = returnRequested();
  const Pool = returning ? ReturnPool : pg.Pool;
  const pool = new Pool({
    connectionString,
    max: options.max ?? 10,
    maxLifetimeSeconds: returning ? 60 : 0,
    application_name: "weft",
    keepAlive: true,
    connectionTimeoutMillis:
      options.connectionTimeoutMillis ?? POOL_TIMEOUTS.connectionTimeoutMillis,
    statement_timeout:
      role === ASSISTANT_ROLE
        ? 5000
        : (options.statementTimeoutMillis ?? POOL_TIMEOUTS.statementTimeoutMillis),
    query_timeout: options.queryTimeoutMillis ?? POOL_TIMEOUTS.queryTimeoutMillis,
    async onConnect(client) {
      if (returnRequested() !== returning)
        throw new Error("Return mode changed after pool creation");
      if (returning) {
        const lock = await client.query(
          "select pg_catalog.pg_try_advisory_lock_shared(pg_catalog.hashtextextended($1, 0)) as held",
          [MIGRATION_LOCK],
        );
        if (!lock.rows[0]?.held) throw new Error("Cannot return while migrations are running");
        await admitReturn(client, role);
      } else await assertRuntimeConnection(client, role);
      await reportMissingFunctions(client);
    },
  });
  const onIdleError = options.onIdleError ?? logIdleError;
  pool.on("error", (error) => onIdleError(error));
  return pool;
}

/** No listener or background work until the role has passed the same checks as a new connection. */
export async function checkReturnStartup(...pools: pg.Pool[]) {
  if (returnRequested()) {
    if (!pools.length) throw new Error("Return startup needs a database");
    for (const pool of pools) await pool.query("select 1");
  }
}
