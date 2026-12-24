// SPDX-License-Identifier: AGPL-3.0-only
import { isDeepStrictEqual } from "node:util";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { asViewer } from "./contacts.ts";
import { copyOfficialPlugin, INTEGRITY_REFUSAL, officialPlugin } from "./plugin-integrity/index.ts";
import { RunnerError } from "./plugin-runner/errors.ts";
import * as gate from "./plugin-runner/gate.ts";
import * as runner from "./plugin-runner/index.ts";
import { listPlugins, type PluginAnswer, pluginDeclarations, pluginSlot } from "./plugins.ts";
import { repositoryRoot } from "./repository-root.ts";

export const VENDITE_ID = "com.weft.vendite";
export const VENDITE_ACTIONS = [
  "sales.products.list@1",
  "sales.deals.list@1",
  "sales.quotes.list@1",
  "sales.orders.list@1",
] as const;
const RESOURCE = "vendite.settings";
const GATE_KEY = "gate";
const MAX_OPERATION_BYTES = 120;

const BARRIER_CODES = [
  "barrier_report_missing",
  "barrier_report_failed",
  "barrier_report_stale",
  "barrier_report_tampered",
  "barrier_report_mismatch",
] as const;

export function venditeOutcome(operation: unknown): "vendite_not_ready" | "invalid" {
  if (typeof operation !== "string") return "invalid";
  if (Buffer.byteLength(operation) > MAX_OPERATION_BYTES) return "invalid";
  return (VENDITE_ACTIONS as readonly string[]).includes(operation)
    ? "vendite_not_ready"
    : "invalid";
}

export function venditeMenuVisible(state: string, barrier: string): boolean {
  return state === "enabled" && barrier === "barrier_ready";
}

function barrierCode(value: string): boolean {
  return (BARRIER_CODES as readonly string[]).includes(value);
}

function gateCode(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function denied(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "42501";
}

const INSTALL_ANSWERS = ["installed", "enabled", "unchanged", "restored", "disabled"] as const;

export type VenditeAccess =
  "replacement" | "ready" | "plugin_disabled" | "denied" | (typeof BARRIER_CODES)[number];

async function writeGate(client: pg.PoolClient, code: string): Promise<string> {
  const saved = await client.query<{ answer: string }>(
    "select weft.plugin_data_put($1, $2, $3, $4, $5::jsonb) as answer",
    [VENDITE_ID, RESOURCE, GATE_KEY, "Gate", JSON.stringify(code)],
  );
  return saved.rows[0]?.answer ?? "missing";
}

async function disableVendite(client: pg.PoolClient, automatic = true): Promise<string> {
  if (automatic)
    await client.query("select pg_catalog.set_config('weft.sales_auto_disable','yes',true)");
  const disabled = await client.query<{ answer: string }>(
    "select weft.plugin_change('disable', $1) as answer",
    [VENDITE_ID],
  );
  return disabled.rows[0]?.answer ?? "missing";
}

async function gateOn(client: pg.PoolClient): Promise<string | null> {
  const result = await client.query<{ value: unknown }>(
    "select weft.plugin_data_get($1, $2, $3) as value",
    [VENDITE_ID, RESOURCE, GATE_KEY],
  );
  return gateCode(result.rows[0]?.value);
}

/** Install or reconcile under the team lock. A repeated or overlapping call does not throw. */
export async function ensureVendite(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
): Promise<{ answer: PluginAnswer | gate.BarrierCode; menu: boolean }> {
  const { answer, menu } = await reconcileVendite(pool, companyId, actor);
  return { answer, menu };
}

async function reconcileVendite(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
): Promise<{
  answer: PluginAnswer | gate.BarrierCode;
  menu: boolean;
  reuseReadyBarrier?: boolean;
}> {
  const plugins = await listPlugins(pool, companyId, actor);
  if (plugins === null) return { answer: "denied", menu: false };
  const barrier = await gate.targetBarrierStatus(repositoryRoot());
  const official = officialPlugin(VENDITE_ID);
  if (!official) return { answer: "missing", menu: false };
  const known = plugins.some((plugin) => plugin.plugin_id === VENDITE_ID);
  let card: string | undefined;
  if (!known) {
    const verified = await copyOfficialPlugin(official);
    if (verified.answer !== "verified") {
      if (verified.answer === INTEGRITY_REFUSAL) {
        await asViewer(pool, companyId, actor, (client) =>
          client.query("select weft.plugin_integrity_refuse($1, $2, true)", [
            VENDITE_ID,
            official.publisher,
          ]),
        );
      }
      return { answer: verified.answer, menu: false };
    }
    card = JSON.stringify(verified.manifest);
  }

  try {
    const settled = await asViewer(pool, companyId, actor, async (client) => {
      const listed = await client.query<{ plugin_id: string; state: string }>(
        "select * from weft.plugins_for()",
      );
      let row = listed.rows.find((plugin) => plugin.plugin_id === VENDITE_ID);
      // plugins_for does not lock. A second call can pass this read, then
      // install with enable and disable a row the first call already disabled.
      if (!row && card !== undefined && barrier !== "barrier_ready") {
        await client.query(
          "select pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('weft.team:' || $1::uuid::text, 0))",
          [companyId],
        );
        const again = await client.query<{ plugin_id: string; state: string }>(
          "select * from weft.plugins_for()",
        );
        row = again.rows.find((plugin) => plugin.plugin_id === VENDITE_ID);
      }
      if (!row) {
        if (card === undefined) return { answer: "missing" as const, state: "disabled" };
        const installed = await client.query<{ answer: string }>(
          "select weft.plugin_install($1) as answer",
          [card],
        );
        const event = installed.rows[0]?.answer ?? "missing";
        if (!(INSTALL_ANSWERS as readonly string[]).includes(event)) {
          return { answer: event as PluginAnswer, state: "disabled" };
        }
        if ((await gateOn(client)) === "user") {
          const turned = await disableVendite(client, false);
          if (turned !== "disabled" && turned !== "unchanged" && turned !== "missing") {
            throw new Error("vendite was not disabled");
          }
          return { answer: "unchanged" as const, state: "disabled" };
        }
        const marker = barrier === "barrier_ready" ? "ready" : barrier;
        const saved = await writeGate(client, marker);
        if (saved !== "saved" && saved !== "missing") {
          throw new Error("vendite settings were not saved");
        }
        if (barrier !== "barrier_ready") {
          if (saved === "missing") return { answer: "unchanged" as const, state: "disabled" };
          const turned = await disableVendite(client);
          if (turned !== "disabled" && turned !== "unchanged") {
            throw new Error("vendite was not disabled");
          }
          return { answer: "disabled" as const, state: "disabled" };
        }
        if (saved === "missing") return { answer: "unchanged" as const, state: "disabled" };
        const answer = event === "unchanged" ? "unchanged" : event;
        return { answer: answer as PluginAnswer, state: "enabled" };
      }
      if (row.state === "enabled" && barrier !== "barrier_ready") {
        const saved = await writeGate(client, barrier);
        if (saved !== "saved" && saved !== "missing") {
          throw new Error("vendite settings were not saved");
        }
        if (saved === "saved") {
          const turned = await disableVendite(client);
          if (turned !== "disabled" && turned !== "unchanged") {
            throw new Error("vendite was not disabled");
          }
        }
        return { answer: "disabled" as const, state: "disabled" };
      }
      const marker = await gateOn(client);
      if (
        row.state === "disabled" &&
        marker !== null &&
        barrierCode(marker) &&
        barrier === "barrier_ready"
      ) {
        return { answer: "needs_enable" as const, state: row.state };
      }
      return {
        answer: "unchanged" as const,
        state: row.state,
        existingEnabled: row.state === "enabled",
      };
    });
    if (settled.answer === "needs_enable") {
      // Check the installed release under the team lock, then enable and
      // consume the outage marker atomically. A manual enable never sets this flag.
      // Hash the files before taking the team lock. Compare the verified card
      // with the current installation and recheck the outage marker under lock.
      const verified = await copyOfficialPlugin(official);
      const readiness = await gate.targetBarrierStatus(repositoryRoot());
      const enabled = await asViewer(
        pool,
        companyId,
        actor,
        async (client): Promise<PluginAnswer> => {
          const {
            rows: [candidate],
          } = await client.query("select * from weft.plugin_integrity_candidate($1)", [VENDITE_ID]);
          if (!candidate?.allowed) return "denied";
          const marker = await gateOn(client);
          if (!marker || !barrierCode(marker)) return "unchanged";
          if (verified.answer !== "verified") {
            if (verified.answer === INTEGRITY_REFUSAL)
              await client.query("select weft.plugin_integrity_refuse($1,$2,true)", [
                VENDITE_ID,
                official.publisher,
              ]);
            return verified.answer;
          }
          if (!isDeepStrictEqual(candidate.manifest, verified.manifest)) return "release_mismatch";
          if (readiness !== "barrier_ready") return "denied";
          await client.query("select pg_catalog.set_config('weft.sales_auto_enable','yes',true)");
          const result = await client.query<{ answer: PluginAnswer }>(
            "select weft.plugin_change('enable',$1) as answer",
            [VENDITE_ID],
          );
          const answer = result.rows[0]?.answer ?? "missing";
          if (answer === "enabled" && (await writeGate(client, "ready")) !== "saved")
            throw new Error("vendite settings were not saved");
          return answer;
        },
      );
      return {
        answer: enabled,
        menu:
          enabled === "enabled" ||
          (enabled === "unchanged" &&
            (await listPlugins(pool, companyId, actor))?.some(
              (p) => p.plugin_id === VENDITE_ID && p.state === "enabled",
            ) === true),
      };
    }
    const menu = venditeMenuVisible(settled.state, barrier);
    return {
      answer: settled.answer,
      menu,
      reuseReadyBarrier: menu && settled.existingEnabled === true,
    };
  } catch (error) {
    if (denied(error)) return { answer: "denied", menu: false };
    throw error;
  }
}

async function replacementEnabled(pool: pg.Pool, company: string, actor: PersonActor) {
  return asViewer(
    pool,
    company,
    actor,
    async (client) =>
      (await client.query<{ live: boolean }>("select weft.sales_available(null) as live")).rows[0]
        ?.live === true,
  );
}

/** The ready barrier permits a Sales menu for Vendite or a bound replacement. */
export async function venditeMenu(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
): Promise<boolean> {
  const barrier = await gate.targetBarrierStatus(repositoryRoot());
  if (barrier !== "barrier_ready") return false;
  return readVenditeMenu(pool, companyId, actor);
}

async function readVenditeMenu(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
): Promise<boolean> {
  try {
    const rows = await pluginSlot(pool, companyId, actor, "app.menu");
    return (
      rows.some((row) => row.plugin_id === VENDITE_ID) ||
      (await replacementEnabled(pool, companyId, actor))
    );
  } catch (error) {
    if (denied(error)) return false;
    throw error;
  }
}

/** Reconcile for this render and reuse its ready barrier for an unchanged enabled plugin. */
export async function reconcileVenditeMenu(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  onReconciliationError: (error: unknown) => void,
): Promise<boolean> {
  const result = await reconcileVendite(pool, companyId, actor).catch((error: unknown) => {
    onReconciliationError(error);
    return undefined;
  });
  // The slot and replacement still need a fresh read as the viewer. An
  // install, disable, recovery or refusal keeps the independent barrier check.
  return result?.reuseReadyBarrier
    ? readVenditeMenu(pool, companyId, actor)
    : venditeMenu(pool, companyId, actor);
}

/** Page state from the slot and the barrier. It does not start the runner. */
export async function venditeAccess(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
): Promise<VenditeAccess> {
  let rows: readonly { plugin_id: string }[];
  try {
    rows = await pluginSlot(pool, companyId, actor, "app.menu");
  } catch (error) {
    if (denied(error)) return "denied";
    throw error;
  }
  const official = rows.some((row) => row.plugin_id === VENDITE_ID);
  if (!official && !(await replacementEnabled(pool, companyId, actor))) return "plugin_disabled";
  const barrier = await gate.targetBarrierStatus(repositoryRoot());
  if (barrier !== "barrier_ready") return barrier;
  return official ? "ready" : "replacement";
}

/** Records a person's disable, then disables. Data stays. */
export async function venditeUserDisable(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
): Promise<{ answer: PluginAnswer }> {
  try {
    const answer = await asViewer(pool, companyId, actor, async (client) => {
      const saved = await writeGate(client, "user");
      if (saved !== "saved" && saved !== "missing")
        throw new Error("vendite settings were not saved");
      const disabled = await client.query<{ answer: PluginAnswer }>(
        "select weft.plugin_change('disable', $1) as answer",
        [VENDITE_ID],
      );
      const next = disabled.rows[0]?.answer;
      if (next !== "disabled" && next !== "unchanged" && next !== "missing") {
        throw new Error("vendite was not disabled");
      }
      return next ?? "missing";
    });
    return { answer };
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "42501") {
      return { answer: "denied" };
    }
    throw error;
  }
}

export async function venditeAction(
  pool: pg.Pool,
  jobs: pg.Pool | undefined,
  companyId: string,
  actor: PersonActor,
  operation: unknown,
): Promise<string> {
  const named = venditeOutcome(operation);
  if (named === "invalid") return "invalid";
  let rows: readonly { plugin_id: string }[];
  try {
    rows = await pluginSlot(pool, companyId, actor, "app.menu");
  } catch (error) {
    if (denied(error)) return "denied";
    throw error;
  }
  if (!rows.some((row) => row.plugin_id === VENDITE_ID)) return "plugin_disabled";
  const barrier = await gate.targetBarrierStatus(repositoryRoot());
  if (barrier !== "barrier_ready") return barrier;
  let actions: Awaited<ReturnType<typeof pluginDeclarations<"actions">>>;
  try {
    actions = await pluginDeclarations(pool, companyId, actor, VENDITE_ID, "actions");
  } catch (error) {
    if (denied(error)) return "denied";
    throw error;
  }
  if (actions === null) return "plugin_disabled";
  if (!actions.some((action) => `${action.id}@${action.version}` === operation)) return "invalid";
  const store = process.env.WEFT_PLUGIN_ARTEFACT_STORE;
  if (jobs === undefined || store === undefined) return "invalid";
  try {
    const started = await runner.startTargetPluginRunner(
      {
        releaseRoot: repositoryRoot(),
        artefactStore: store,
        artefacts: {},
        queue: runner.queueTicket("person", companyId, actor.id, VENDITE_ID),
      },
      { business: pool, jobs },
    );
    try {
      const outcome = await started.runDeclaredAction(companyId, VENDITE_ID, operation, actor);
      return outcome === "context_denied" ? "plugin_disabled" : outcome;
    } finally {
      await started.close();
    }
  } catch (error) {
    if (error instanceof RunnerError) return error.code;
    throw error;
  }
}
