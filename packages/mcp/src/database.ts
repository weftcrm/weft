// SPDX-License-Identifier: AGPL-3.0-only
import { createConnection } from "node:net";
import { holdConnection, onHeldConnection, proveCredential } from "@weft/core/mcp";
import { salesBarrierReady } from "@weft/core/mcp-writes";
import type pg from "pg";
import { serialize } from "pg-protocol";

export type Transaction = <R>(
  work: (client: pg.PoolClient, person: string) => Promise<R>,
) => Promise<R>;
export type Identity = { person: string; connection: string; level: "read" | "write" };
export class InvalidToken extends Error {}

// A CancelRequest has no response. Wait for the backend to close this
// socket before allowing any subsequent borrower to use the session.
function cancel(client: pg.PoolClient) {
  const { host, port, processID, secretKey } = client as pg.PoolClient & {
    host: string;
    port: number;
    processID: number;
    secretKey: number;
  };
  return new Promise<boolean>((resolve) => {
    const socket = createConnection({ host, port });
    socket.setTimeout(500, () => socket.destroy(new Error("Cancellation timeout")));
    socket.once("connect", () => socket.write(serialize.cancel(processID, secretKey)));
    socket.once("error", () => resolve(false));
    socket.once("end", () => resolve(true));
    socket.resume();
  });
}

export async function session<T>(
  pool: pg.Pool,
  company: string,
  token: string,
  signal: AbortSignal,
  run: (transaction: Transaction) => Promise<T>,
) {
  signal.throwIfAborted();
  const held = await holdConnection(pool);
  let cancelled: Promise<boolean> | undefined;
  const abort = () => {
    cancelled = cancel(held.client);
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await onHeldConnection(pool, held, signal, () =>
      run(async (work) => {
        signal.throwIfAborted();
        return held.inCompany(company, async (client) => {
          signal.throwIfAborted();
          const person = await proveCredential(client, { kind: "assistant", token }).catch(
            (error) => {
              if (error.code === "42501") throw new InvalidToken();
              throw error;
            },
          );
          signal.throwIfAborted();
          const result = await work(client, person);
          signal.throwIfAborted();
          return result;
        });
      }),
    );
  } finally {
    signal.removeEventListener("abort", abort);
    // inCompany awaits the active query and rollback, and marks a failed
    // cleanup for disposal. An unacknowledged cancel is also unsafe to reuse.
    await held.release(
      cancelled && !(await cancelled) ? new Error("Uncertain cancellation") : undefined,
    );
  }
}

export async function salesAccess(
  transaction: Transaction,
  includeWrites: boolean,
  barrier = salesBarrierReady,
) {
  const enabled = await transaction(
    async (client) =>
      (await client.query("select weft.assistant_sales_enabled() as enabled")).rows[0]?.enabled ===
      true,
  );
  if (!enabled) return "off";
  return includeWrites && (await barrier()) ? "write" : "read";
}

export async function admit(client: pg.PoolClient, person: string): Promise<Identity | null> {
  const row = (await client.query("select * from weft.assistant_admission()")).rows[0];
  return row ? { person, connection: row.connection_id, level: row.access_level } : null;
}
