// SPDX-License-Identifier: AGPL-3.0-only
// The tenant context of a transaction. Row-level security policies compare every
// row's company_id with weft.current_company_id(), which reads the
// transaction-local setting weft.company_id. A held connection's inCompany() is
// the only place that sets it: it opens a transaction, sets the setting for that
// transaction alone, and runs the work. Outside it no business row matches.
// withCompany() is one inCompany() on a connection held for that call alone.
//
// holdConnection() owns the setting for the whole time it holds the connection.
// A connection reused from the pool must hold no company: one that does was
// changed outside this module, and it is discarded, never used. When a
// transaction ends, inCompany() clears the setting at session scope too, so
// nothing the work did inside the transaction (for example set_config(..., false)
// called from a select) can leave a company on the connection for its next user.
//
// A held connection is watched until it goes back: when it fails, its signal
// aborts and it is never used again, and the failure is not an unhandled error
// event. It goes back to the pool only when every step that ended a transaction
// or cleared the setting was answered, and the server then reports that the
// session holds only the expected migration lock in return mode or none
// otherwise (work can take one, at session scope, through
// a function it may call). Anything else, and any reason the holder gives (such
// as a session lock whose state is not known), discards it, so the server ends
// that session and everything it held.
import { AsyncLocalStorage } from "node:async_hooks";
import type pg from "pg";
import { MIGRATION_LOCK } from "./roles.ts";
import { returnRequested } from "./version.ts";

/** Name of the transaction-local setting the policies read. */
export const COMPANY_SETTING = "weft.company_id";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The company setting of `client` as it stands; "" when it has none. */
async function companyOf(client: pg.ClientBase): Promise<string> {
  const result = await client.query<{ company: string | null }>(
    "select pg_catalog.current_setting($1, true) as company",
    [COMPANY_SETTING],
  );
  return result.rows[0]?.company ?? "";
}

/** One pooled connection, kept by one caller until release(). */
export interface HeldConnection {
  /** Only for statements that keep no company and no transaction open. */
  readonly client: pg.PoolClient;
  /** Aborts when the connection fails while it is held. */
  readonly signal: AbortSignal;
  /**
   * Runs `work` in a transaction whose context is `companyId`, then commits;
   * rolls back when `work` throws. See {@link withCompany}.
   */
  inCompany<T>(companyId: string, work: (client: pg.PoolClient) => Promise<T>): Promise<T>;
  /**
   * Opens a transaction whose context is `companyId` and leaves it open, for
   * statements run on `client` until `end`. `end` rolls it back, so nothing
   * written in it stays and every lock it took ends then, and clears the
   * company as {@link withCompany} does. Nothing else may use the connection
   * in between.
   */
  open(companyId: string): Promise<{ end(): Promise<void> }>;
  /**
   * Gives the connection back. It is discarded, not pooled, when `discard` is
   * given, when it failed, when a rollback or a clear was not answered, or when
   * the session still holds an advisory lock or cannot say. A second call does
   * nothing.
   */
  release(discard?: unknown): Promise<void>;
}

/**
 * Takes a connection from `pool` and holds it. A connection that holds a
 * company, or that cannot say whether it does, is discarded and this throws.
 */
export async function holdConnection(pool: pg.Pool): Promise<HeldConnection> {
  const client = await pool.connect();
  const controller = new AbortController();
  let failed: Error | undefined;
  let tainted: Error | undefined;
  let released = false;
  const onError = (error: Error) => {
    failed ??= error;
    controller.abort(error);
  };
  client.on("error", onError);

  const give = (reason: Error | undefined): void => {
    client.removeListener("error", onError);
    client.release(reason);
  };

  const release = async (discard?: unknown): Promise<void> => {
    if (released) return;
    released = true;
    let reason =
      failed ??
      tainted ??
      (discard === undefined
        ? undefined
        : discard instanceof Error
          ? discard
          : new Error("the holder discarded the connection"));
    if (reason === undefined) {
      try {
        // A bigint advisory lock is represented by its high and low halves.
        const returning = returnRequested();
        const locks = await client.query<{ n: number; migration: boolean }>(
          `select count(*)::integer as n,
              bool_and(granted and mode='ShareLock' and objsubid=1 and
                (classid::bigint << 32 | objid::bigint)=pg_catalog.hashtextextended($1,0)) as migration
            from pg_catalog.pg_locks where locktype='advisory' and pid=pg_catalog.pg_backend_pid()`,
          [MIGRATION_LOCK],
        );
        const held = locks.rows[0];
        if (returning ? held?.n !== 1 || !held.migration : held?.n !== 0) {
          reason = new Error("unexpected advisory locks: the session was discarded");
        }
      } catch (error) {
        reason = error as Error;
      }
      reason ??= failed;
    }
    give(reason);
  };

  try {
    if ((await companyOf(client)) !== "") {
      throw new Error(
        "a pooled connection held a company context outside withCompany(): it was discarded",
      );
    }
  } catch (error) {
    // A connection that is contaminated, or cannot even answer, is never reused.
    released = true;
    give(error as Error);
    throw error;
  }

  const clear = async (): Promise<void> => {
    if (tainted !== undefined || failed !== undefined) return;
    try {
      // Outside the transaction: whatever the work set, the session keeps no company.
      const cleared = await client.query<{ company: string }>(
        "select pg_catalog.set_config($1, '', false) as company",
        [COMPANY_SETTING],
      );
      if (cleared.rows[0]?.company !== "") tainted = new Error("the company was not cleared");
    } catch (clearError) {
      tainted ??= clearError as Error;
    }
  };

  // A second BEGIN on this backend would share the first caller's transaction.
  let active = false;
  const claim = () => {
    if (active) throw new Error("the connection already has an active transaction");
    active = true;
  };

  const open = async (companyId: string): Promise<{ end(): Promise<void> }> => {
    if (!UUID.test(companyId)) throw new Error("the company id must be a uuid");
    if (released) throw new Error("the connection was already given back");
    const unusable = failed ?? tainted;
    if (unusable !== undefined) throw unusable;
    claim();
    let ended = false;
    const end = async (): Promise<void> => {
      if (ended) return;
      ended = true;
      try {
        await client.query("rollback");
      } catch (rollbackError) {
        tainted ??= rollbackError as Error;
        throw rollbackError;
      } finally {
        await clear();
        active = false;
      }
    };
    try {
      await client.query("begin");
      await client.query("select pg_catalog.set_config($1, $2, true)", [
        COMPANY_SETTING,
        companyId,
      ]);
    } catch (error) {
      await end().catch(() => undefined);
      throw error;
    }
    return { end };
  };

  const inCompany = async <T>(
    companyId: string,
    work: (client: pg.PoolClient) => Promise<T>,
  ): Promise<T> => {
    if (!UUID.test(companyId)) throw new Error("the company id must be a uuid");
    if (released) throw new Error("the connection was already given back");
    const unusable = failed ?? tainted;
    if (unusable !== undefined) throw unusable;
    claim();
    try {
      await client.query("begin");
      await client.query("select pg_catalog.set_config($1, $2, true)", [
        COMPANY_SETTING,
        companyId,
      ]);
      const result = await work(client);
      const end = await client.query("commit");
      if (end.command !== "COMMIT") {
        throw new Error(
          `the transaction was not committed (the server answered ${end.command}): a statement in it failed`,
        );
      }
      return result;
    } catch (error) {
      try {
        await client.query("rollback");
      } catch (rollbackError) {
        // The connection cannot be trusted any more: drop it instead of pooling it.
        tainted ??= rollbackError as Error;
      }
      throw error;
    } finally {
      await clear();
      active = false;
    }
  };

  return { client, signal: controller.signal, inCompany, open, release };
}

// A transport can hold one cancellable backend across the registry's
// sequential transactions. Each transaction still establishes its own proof.
const scoped = new AsyncLocalStorage<{
  pool: pg.Pool;
  held: HeldConnection;
  signal: AbortSignal;
}>();
export function onHeldConnection<T>(
  pool: pg.Pool,
  held: HeldConnection,
  signal: AbortSignal,
  work: () => Promise<T>,
) {
  return scoped.run({ pool, held, signal }, work);
}

/**
 * Runs `work` in a transaction whose context is `companyId`, then commits; rolls
 * back when `work` throws. The setting is transaction-local (set_config with
 * is_local = true), and withCompany() clears it at session scope when the
 * transaction ends, so it never leaks to the next user of the pooled connection.
 * A pooled connection that already holds a company is discarded, and
 * withCompany() throws without running `work`.
 *
 * Success means the server committed. When a statement failed inside the
 * transaction and `work` caught the error and returned, PostgreSQL ends the
 * transaction with ROLLBACK instead of COMMIT: withCompany then throws, so the
 * caller never reports work that was thrown away as done.
 */
export async function withCompany<T>(
  pool: pg.Pool,
  companyId: string,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  if (!UUID.test(companyId)) throw new Error("the company id must be a uuid");
  const scope = scoped.getStore();
  if (scope?.pool === pool) {
    scope.signal.throwIfAborted();
    return scope.held.inCompany(companyId, async (client) => {
      scope.signal.throwIfAborted();
      const result = await work(client);
      scope.signal.throwIfAborted();
      return result;
    });
  }
  const held = await holdConnection(pool);
  try {
    return await held.inCompany(companyId, work);
  } finally {
    await held.release();
  }
}
