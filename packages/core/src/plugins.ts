// SPDX-License-Identifier: AGPL-3.0-only
import {
  type CheckResult,
  checkManifestJson,
  isPluginId,
  type PluginManifest,
} from "@weft/plugin-manifest";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { asViewer } from "./contacts.ts";
import { withCompany } from "./context.ts";

export type PluginClock = () => Date;
const systemClock: PluginClock = () => new Date();

export type PluginState = "enabled" | "disabled" | "uninstalled_retained";
export type PluginChange = "disable" | "uninstall";

export const PLUGIN_ANSWERS = [
  "installed",
  "enabled",
  "disabled",
  "uninstalled",
  "restored",
  "unchanged",
  "publisher_mismatch",
  "install_conflict",
  "invalid_transition",
  "invalid",
  "missing",
  "denied",
] as const;
export type PluginAnswer = (typeof PLUGIN_ANSWERS)[number];
export type PluginInstallResult =
  | { readonly answer: PluginAnswer }
  | { readonly answer: "manifest"; readonly refusal: Extract<CheckResult, { ok: false }> };

export interface PluginInstallation {
  readonly plugin_id: string;
  readonly version: string;
  readonly publisher: string;
  readonly state: PluginState;
  readonly retain_until: Date | null;
}

function code(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : null;
}

async function transition(work: () => Promise<pg.QueryResult<{ answer: PluginAnswer }>>) {
  try {
    const answer = (await work()).rows[0]?.answer;
    if (answer === undefined) throw new Error("the plugin transition did not answer");
    return { answer };
  } catch (error) {
    if (code(error) === "42501") return { answer: "denied" as const };
    throw error;
  }
}

/** Validates the original JSON before handing the trusted connection a canonical card. */
export async function installPlugin(
  runtime: pg.Pool,
  companyId: string,
  actor: PersonActor,
  json: string,
  clock: PluginClock = systemClock,
): Promise<PluginInstallResult> {
  const checked = checkManifestJson(json);
  if (!checked.ok) return { answer: "manifest", refusal: checked };
  return transition(() =>
    withCompany(runtime, companyId, (client) =>
      client.query("select weft.plugin_install($1, $2, $3, $4) as answer", [
        actor.session,
        actor.id,
        JSON.stringify(checked.manifest),
        clock(),
      ]),
    ),
  );
}

export async function changePlugin(
  business: pg.Pool,
  companyId: string,
  actor: PersonActor,
  operation: PluginChange,
  pluginId: string,
  clock: PluginClock = systemClock,
): Promise<{ answer: PluginAnswer }> {
  if (typeof pluginId !== "string" || !isPluginId(pluginId)) return { answer: "invalid" };
  return transition(() =>
    asViewer(business, companyId, actor, (client) =>
      client.query("select weft.plugin_change($1, $2, $3) as answer", [
        operation,
        pluginId,
        clock(),
      ]),
    ),
  );
}

/** Null means the proved person holds no plugin-management bundle. */
export async function listPlugins(
  business: pg.Pool,
  companyId: string,
  actor: PersonActor,
  clock: PluginClock = systemClock,
): Promise<readonly PluginInstallation[] | null> {
  try {
    return await asViewer(business, companyId, actor, async (client) => {
      const result = await client.query<PluginInstallation>("select * from weft.plugins_for($1)", [
        clock(),
      ]);
      return result.rows;
    });
  } catch (error) {
    if (code(error) === "42501") return null;
    throw error;
  }
}

interface PluginSurfaces {
  ui: PluginManifest["ui"];
  actions: PluginManifest["actions"];
  jobs: PluginManifest["jobs"];
  search: PluginManifest["data"]["search"];
  events: PluginManifest["events"];
}

/** Look up the current declaration at use time. Null covers every inactive state. */
export async function pluginDeclarations<Surface extends keyof PluginSurfaces>(
  business: pg.Pool,
  companyId: string,
  actor: PersonActor,
  pluginId: string,
  surface: Surface,
): Promise<PluginSurfaces[Surface] | null> {
  return asViewer(business, companyId, actor, async (client) => {
    const result = await client.query<{ declarations: PluginSurfaces[Surface] | null }>(
      "select weft.plugin_declarations($1, $2) as declarations",
      [pluginId, surface],
    );
    return result.rows[0]?.declarations ?? null;
  });
}

/** Run one bounded pass, including on installations that run without mail. */
export async function sweepPlugins(
  jobs: pg.Pool,
  companyId: string,
  clock: PluginClock = systemClock,
): Promise<number> {
  return withCompany(jobs, companyId, async (client) => {
    const available = await client.query<{ permitted: boolean | null }>(
      "select pg_catalog.has_function_privilege(pg_catalog.to_regprocedure('weft.sweep_plugins(timestamptz)'), 'EXECUTE') as permitted",
    );
    if (!available.rows[0]?.permitted) return 0;
    const removed = await client.query<{ count: number }>(
      "select weft.sweep_plugins($1) as count",
      [clock()],
    );
    return removed.rows[0]?.count ?? 0;
  });
}
