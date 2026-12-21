// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";
import type { PersonActor } from "../actions.ts";
import { asViewer } from "../contacts.ts";
import { withCompany } from "../context.ts";

export interface AiSettings {
  enabled: boolean;
  ceiling: number;
  region: "EU" | "US";
  provider: string | null;
  revision: string | null;
  month: string;
  held: number;
  spent: number;
  warning: boolean;
}

export function aiSettings(pool: pg.Pool, company: string, viewer: PersonActor) {
  return asViewer(pool, company, viewer, async (client) => {
    const result = await client.query<{ settings: AiSettings }>(
      "select weft.ai_settings() settings",
    );
    const row = result.rows[0];
    if (!row) throw new Error("ai_settings_unavailable");
    return row.settings;
  });
}

export async function configureAi(
  pool: pg.Pool,
  company: string,
  viewer: PersonActor,
  change: Pick<AiSettings, "enabled" | "ceiling" | "region" | "revision" | "provider"> & {
    acknowledged: boolean;
  },
) {
  const { revision, enabled, ceiling, region, acknowledged } = change;
  if (!Number.isInteger(ceiling) || ceiling < 0 || ceiling > 2147483647) return false;
  return asViewer(pool, company, viewer, async (client) => {
    const result = await client.query<{ saved: boolean }>(
      "select weft.ai_configure($1,$2,$3,$4,$5,$6) saved",
      [revision, enabled, ceiling, region, acknowledged, change.provider],
    );
    return result.rows[0]?.saved === true;
  });
}

export function aiBudget(pool: pg.Pool, company: string) {
  const call = (sql: string, args: unknown[]) =>
    withCompany(
      pool,
      company,
      async (client) => (await client.query<{ ok: boolean }>(sql, args)).rows[0]?.ok === true,
    );
  return {
    reserve: (
      id: string,
      maximum: number,
      region: AiSettings["region"],
      health: boolean,
      provider: string | null = null,
    ) => call("select weft.ai_reserve($1,$2,$3,$4,$5) ok", [id, maximum, region, health, provider]),
    settle: (id: string, actual: number) => call("select weft.ai_settle($1,$2) ok", [id, actual]),
  };
}

export function checkAiBudget(pool: pg.Pool, company: string) {
  return withCompany(pool, company, async (client) => {
    const ready = await client.query("select to_regprocedure('weft.ai_check()') is not null as ok");
    if (ready.rows[0]?.ok) await client.query("select weft.ai_check()");
  });
}
