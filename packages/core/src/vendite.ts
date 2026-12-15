// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { asViewer } from "./contacts.ts";
import { copyOfficialPlugin, INTEGRITY_REFUSAL, officialPlugin } from "./plugin-integrity/index.ts";
import { RunnerError } from "./plugin-runner/errors.ts";
import * as gate from "./plugin-runner/gate.ts";
import * as runner from "./plugin-runner/index.ts";
import {
  changePlugin,
  listPlugins,
  type PluginAnswer,
  pluginDeclarations,
  pluginSlot,
} from "./plugins.ts";
import {
  QuoteDeniedError,
  QuoteInputError,
  registerQuoteLineKind,
  SALES_QUOTES_CAPABILITY,
  VENDITE_PRODUCT_KIND,
} from "./quotes.ts";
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

export type VenditeAccess = "ready" | "plugin_disabled" | "denied" | (typeof BARRIER_CODES)[number];

async function writeGate(client: pg.PoolClient, code: string): Promise<string> {
  const saved = await client.query<{ answer: string }>(
    "select weft.plugin_data_put($1, $2, $3, $4, $5::jsonb) as answer",
    [VENDITE_ID, RESOURCE, GATE_KEY, "Gate", JSON.stringify(code)],
  );
  return saved.rows[0]?.answer ?? "missing";
}

async function disableVendite(client: pg.PoolClient): Promise<string> {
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
          const turned = await disableVendite(client);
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
      };
    });
    if (settled.answer === "needs_enable") {
      const enabled = await changePlugin(pool, companyId, actor, "enable", VENDITE_ID);
      if (enabled.answer === "enabled" || enabled.answer === "unchanged") {
        await asViewer(pool, companyId, actor, async (client) => {
          const saved = await writeGate(client, "ready");
          if (saved !== "saved" && saved !== "missing") {
            throw new Error("vendite settings were not saved");
          }
        });
        await registerProductKind(pool, companyId, actor);
        return {
          answer: enabled.answer === "enabled" ? "enabled" : "unchanged",
          menu: true,
        };
      }
      return { answer: enabled.answer, menu: false };
    }
    const menu = venditeMenuVisible(settled.state, barrier);
    if (menu) await registerProductKind(pool, companyId, actor);
    return {
      answer: settled.answer,
      menu,
    };
  } catch (error) {
    if (denied(error)) return { answer: "denied", menu: false };
    throw error;
  }
}

/** The product line of a quote, once Sales is on. A person who cannot register a kind leaves the install as it was. */
async function registerProductKind(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
): Promise<void> {
  try {
    await registerQuoteLineKind(pool, companyId, actor, {
      key: VENDITE_PRODUCT_KIND,
      capability: SALES_QUOTES_CAPABILITY,
      printable: true,
      itemRef: "price",
    });
  } catch (error) {
    if (error instanceof QuoteDeniedError || error instanceof QuoteInputError) return;
    throw error;
  }
}

/** True only when the menu slot lists Vendite and the barrier is ready. */
export async function venditeMenu(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
): Promise<boolean> {
  const barrier = await gate.targetBarrierStatus(repositoryRoot());
  if (barrier !== "barrier_ready") return false;
  try {
    const rows = await pluginSlot(pool, companyId, actor, "app.menu");
    return rows.some((row) => row.plugin_id === VENDITE_ID);
  } catch (error) {
    if (denied(error)) return false;
    throw error;
  }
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
  if (!rows.some((row) => row.plugin_id === VENDITE_ID)) return "plugin_disabled";
  const barrier = await gate.targetBarrierStatus(repositoryRoot());
  if (barrier !== "barrier_ready") return barrier;
  return "ready";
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
      { releaseRoot: repositoryRoot(), artefactStore: store, artefacts: {} },
      { business: pool, jobs },
    );
    try {
      const outcome = await started.runDeclaredAction(companyId, VENDITE_ID, operation);
      return outcome === "context_denied" ? "plugin_disabled" : outcome;
    } finally {
      await started.close();
    }
  } catch (error) {
    if (error instanceof RunnerError) return error.code;
    throw error;
  }
}
