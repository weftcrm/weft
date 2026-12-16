// SPDX-License-Identifier: AGPL-3.0-only
// The app's connections to PostgreSQL. The app never holds the migrator or an
// admin connection.
// - weft_runtime (WEFT_DATABASE_URL): sign-in and setup. Better Auth, the
//   install code, the first owner and the second factor run on it; it can read
//   the sign-in tables, and holds no privilege on business data.
// - weft_business (WEFT_BUSINESS_DATABASE_URL, S10): what the app reads and
//   changes for a person. It holds no privilege on any table: it proves the
//   person's session in each transaction and reads only through functions that
//   answer for that person, so a bug or an injection in a page cannot read raw
//   rows, nor act as someone else.
// Each pool is created on first use and kept across hot reloads in
// development. createPool refuses every connection that is not a plain
// connection of its role, bounds every wait, and logs and replaces a connection
// that fails while idle.
import { BUSINESS_ROLE, createPool, JOBS_ROLE } from "@weft/core";
import type pg from "pg";

const holder = globalThis as typeof globalThis & {
  weftRuntimePool?: pg.Pool;
  weftBusinessPool?: pg.Pool;
  weftPluginHostPool?: pg.Pool;
};

/** The verifier uses the jobs role to record a failed official load. */
export function pluginHostPool(): pg.Pool | undefined {
  const url = process.env.WEFT_JOBS_DATABASE_URL?.trim();
  if (!url) return undefined;
  holder.weftPluginHostPool ??= createPool(url, { role: JOBS_ROLE, max: 1 });
  return holder.weftPluginHostPool;
}

export async function closePluginHostPool(): Promise<void> {
  const pool = holder.weftPluginHostPool;
  delete holder.weftPluginHostPool;
  await pool?.end();
}

/** The runtime pool, or undefined when WEFT_DATABASE_URL is not set. */
export function runtimePool(): pg.Pool | undefined {
  const url = process.env.WEFT_DATABASE_URL;
  if (!url) return undefined;
  holder.weftRuntimePool ??= createPool(url, { max: 8 });
  return holder.weftRuntimePool;
}

/** Closes the runtime pool (tests and shutdown). */
export async function closeRuntimePool(): Promise<void> {
  const pool = holder.weftRuntimePool;
  delete holder.weftRuntimePool;
  await pool?.end();
}

/** The business pool, or undefined when WEFT_BUSINESS_DATABASE_URL is not set. */
export function businessPool(): pg.Pool | undefined {
  const url = process.env.WEFT_BUSINESS_DATABASE_URL;
  if (!url) return undefined;
  holder.weftBusinessPool ??= createPool(url, { role: BUSINESS_ROLE, max: 9 });
  return holder.weftBusinessPool;
}

/** Closes the business pool (tests and shutdown). */
export async function closeBusinessPool(): Promise<void> {
  const pool = holder.weftBusinessPool;
  delete holder.weftBusinessPool;
  await pool?.end();
}
