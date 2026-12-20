// SPDX-License-Identifier: AGPL-3.0-only
import { lstat, readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import {
  type CheckResult,
  checkManifestJson,
  checkStoredManifest,
  isPluginId,
  type ManifestIssue,
  type ManifestView,
  type PluginManifest,
  VIEW_SLOTS,
} from "@weft/plugin-manifest";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { asViewer } from "./contacts.ts";
import { withCompany } from "./context.ts";
import {
  copyOfficialPlugin,
  INTEGRITY_REFUSAL,
  INTEGRITY_UNAVAILABLE,
  integrityUnavailable,
  officialCodePlugins,
  officialPlugin,
  officialPluginPath,
} from "./plugin-integrity/index.ts";
import { targetBarrierStatus } from "./plugin-runner/gate.ts";
import { repositoryRoot } from "./repository-root.ts";
import { admitPluginContentDir, providesTaxRegime, taxPackDeclaresCode } from "./tax-content.ts";

export type PluginState = "enabled" | "disabled" | "uninstalled_retained";
export type PluginChange = "enable" | "disable" | "uninstall";

const UI_SLOTS: readonly string[] = VIEW_SLOTS;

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
  INTEGRITY_REFUSAL,
  INTEGRITY_UNAVAILABLE,
  "release_mismatch",
  "content_refused",
  "capability_missing",
  "regime_conflict",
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
  readonly manifestIssue?: ManifestIssue;
}

export function pluginNeedsReleaseRestore(plugin: PluginInstallation): boolean {
  const release = officialPlugin(plugin.plugin_id, plugin.publisher);
  return release !== undefined && release.version !== plugin.version;
}

function answer(answer: PluginAnswer) {
  return { rows: [{ answer }] };
}

/** A tax pack is data. `release/plugin.mjs` is refused before the release hash runs. */
async function officialTaxPackShipsCode(folder: string): Promise<boolean> {
  const codeFile = await officialPluginPath(folder, "release", "plugin.mjs");
  const shipped = await lstat(codeFile).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  );
  if (!shipped) return false;
  const manifestPath = await officialPluginPath(folder, "release", "manifest.json");
  const stat = await lstat(manifestPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!stat?.isFile()) return false;
  const checked = checkManifestJson(await readFile(manifestPath, "utf8"));
  return checked.ok && providesTaxRegime(checked.manifest);
}

function code(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : null;
}

async function transition(work: () => Promise<{ rows: { answer: PluginAnswer }[] }>) {
  try {
    const answer = (await work()).rows[0]?.answer;
    if (answer === undefined) throw new Error("the plugin transition did not answer");
    return { answer };
  } catch (error) {
    if (code(error) === "42501") return { answer: "denied" as const };
    if (code(error) === "WEFT_CONTENT") {
      const message = error instanceof Error ? error.message : "";
      return {
        answer:
          message === "regime_conflict"
            ? ("regime_conflict" as const)
            : ("content_refused" as const),
      };
    }
    throw error;
  }
}

/** Validates and normalizes the JSON before installing through a proved business session. */
export async function installPlugin(
  business: pg.Pool,
  companyId: string,
  actor: PersonActor,
  json: string,
): Promise<PluginInstallResult> {
  const checked = checkManifestJson(json);
  if (!checked.ok) return { answer: "manifest", refusal: checked };
  const { id, publisher } = checked.manifest;
  const official = officialPlugin(id, publisher);
  return transition(() =>
    asViewer(business, companyId, actor, async (client) => {
      const candidate = official && (await integrityCandidate(client, id));
      if (official && candidate?.allowed) {
        if (await officialTaxPackShipsCode(official.folder)) return answer("content_refused");
        const verified = await copyOfficialPlugin(official);
        if (verified.answer === INTEGRITY_UNAVAILABLE) return answer(verified.answer);
        if (verified.answer === INTEGRITY_REFUSAL) return refuseIntegrity(client, id, publisher);
        if (!isDeepStrictEqual(checked.manifest, verified.manifest))
          return refuseIntegrity(client, id, publisher, false);
        if (hasPreviousOfficialCard(candidate.manifest, verified.manifest))
          return answer("release_mismatch");
        return installCard(client, verified.manifest);
      }
      return installCard(client, checked.manifest);
    }),
  );
}

function hasPreviousOfficialCard(stored: PluginManifest | null, current: PluginManifest) {
  return stored?.publisher === current.publisher && !isDeepStrictEqual(stored, current);
}

const STORED = new Set(["installed", "enabled", "restored", "unchanged"]);

async function installCard(client: pg.PoolClient, manifest: PluginManifest) {
  if (taxPackDeclaresCode(manifest)) return answer("content_refused");
  const official = officialPlugin(manifest.id, manifest.publisher);
  let document: unknown;
  if (official && providesTaxRegime(manifest)) {
    const codeFile = await officialPluginPath(official.folder, "release", "plugin.mjs");
    const shipped = await lstat(codeFile).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return false;
        throw error;
      },
    );
    if (shipped) return answer("content_refused");
  }
  if (official) {
    const admitted = await admitPluginContentDir(
      await officialPluginPath(official.folder, "content"),
      providesTaxRegime(manifest),
    );
    if ("problem" in admitted) return answer("content_refused");
    document = admitted.document;
  }
  const codePlugin = officialCodePlugins().some((plugin) => plugin.id === manifest.id);
  const enable = codePlugin
    ? (await targetBarrierStatus(repositoryRoot())) === "barrier_ready"
    : true;
  const installed = await client.query<{ answer: PluginAnswer }>(
    "select weft.plugin_install($1, $2) as answer",
    [JSON.stringify(manifest), enable],
  );
  const result = installed.rows[0]?.answer;
  if (document !== undefined && result !== undefined && STORED.has(result)) {
    const stored = await client.query<{ answer: string }>(
      "select weft.tax_regime_store($1, $2::jsonb) as answer",
      [manifest.id, JSON.stringify(document)],
    );
    const store = stored.rows[0]?.answer;
    if (store !== "stored") {
      const error = new Error(store === "regime_conflict" ? "regime_conflict" : "invalid");
      Object.assign(error, { code: "WEFT_CONTENT" });
      throw error;
    }
  }
  return installed;
}

async function integrityCandidate(client: pg.PoolClient, id: string) {
  const result = await client.query<{ allowed: boolean; manifest: PluginManifest | null }>(
    "select * from weft.plugin_integrity_candidate($1)",
    [id],
  );
  return result.rows[0];
}

function refuseIntegrity(client: pg.PoolClient, id: string, publisher: string, badPackage = true) {
  return client.query<{ answer: PluginAnswer }>(
    "select weft.plugin_integrity_refuse($1, $2, $3) as answer",
    [id, publisher, badPackage],
  );
}

/** Install the release card by its compiled identity. */
export async function installOfficialPlugin(
  business: pg.Pool,
  companyId: string,
  actor: PersonActor,
  id: string,
): Promise<{ answer: PluginAnswer }> {
  const official = officialPlugin(id);
  if (!official) return { answer: "missing" };
  return transition(() =>
    asViewer(business, companyId, actor, async (client) => {
      const candidate = await integrityCandidate(client, id);
      if (!candidate?.allowed) return answer("denied");
      if (await officialTaxPackShipsCode(official.folder)) return answer("content_refused");
      const verified = await copyOfficialPlugin(official);
      if (verified.answer === INTEGRITY_UNAVAILABLE) return answer(verified.answer);
      if (verified.answer === INTEGRITY_REFUSAL)
        return refuseIntegrity(client, id, official.publisher);
      if (hasPreviousOfficialCard(candidate.manifest, verified.manifest))
        return answer("release_mismatch");
      return installCard(client, verified.manifest);
    }),
  );
}

export async function changePlugin(
  business: pg.Pool,
  companyId: string,
  actor: PersonActor,
  operation: PluginChange,
  pluginId: string,
): Promise<{ answer: PluginAnswer }> {
  if (typeof pluginId !== "string" || !isPluginId(pluginId)) return { answer: "invalid" };
  return transition(() =>
    asViewer(business, companyId, actor, async (client) => {
      if (
        operation === "enable" &&
        officialCodePlugins().some((plugin) => plugin.id === pluginId)
      ) {
        const barrier = await targetBarrierStatus(repositoryRoot());
        if (barrier !== "barrier_ready") return answer("denied");
      }
      if (operation === "enable" && officialPlugin(pluginId)) {
        const candidate = await integrityCandidate(client, pluginId);
        const stored = candidate?.manifest;
        const official = stored && officialPlugin(pluginId, stored.publisher);
        if (candidate?.allowed && official) {
          if (await officialTaxPackShipsCode(official.folder)) return answer("content_refused");
          const verified = await copyOfficialPlugin(official);
          if (verified.answer === INTEGRITY_UNAVAILABLE) return answer(verified.answer);
          if (verified.answer === INTEGRITY_REFUSAL)
            return refuseIntegrity(client, pluginId, official.publisher);
          if (!isDeepStrictEqual(stored, verified.manifest)) return answer("release_mismatch");
        }
      }
      return client.query("select weft.plugin_change($1, $2) as answer", [operation, pluginId]);
    }),
  );
}

/** Undefined leaves a non-official path to its own admission. */
export async function loadOfficialPlugin(
  host: pg.Pool | undefined,
  companyId: string,
  id: string,
  publisher: string,
  store?: string,
) {
  const official = officialPlugin(id, publisher);
  if (!official) return undefined;
  if (!host) return integrityUnavailable("host_not_configured");
  const live = await withCompany(host, companyId, async (client) => {
    const result = await client.query<{ manifest: PluginManifest; revision: string }>(
      "select * from weft.plugin_integrity_live($1, $2)",
      [id, publisher],
    );
    return result.rows[0];
  });
  if (!live) return { answer: "missing" } as const;
  const verified = await copyOfficialPlugin(official, store);
  if (verified.answer === INTEGRITY_UNAVAILABLE) return verified;
  if (verified.answer === INTEGRITY_REFUSAL) {
    await withCompany(host, companyId, (client) =>
      client.query("select weft.plugin_integrity_quarantine($1, $2, $3)", [
        id,
        publisher,
        live.revision,
      ]),
    );
    return { answer: INTEGRITY_REFUSAL } as const;
  }
  if (!isDeepStrictEqual(live.manifest, verified.manifest)) {
    return { answer: "release_mismatch" } as const;
  }
  return verified;
}

/** Null means the proved person holds no plugin-management bundle. */
export async function listPlugins(
  business: pg.Pool,
  companyId: string,
  actor: PersonActor,
  { checkManifests = false }: { checkManifests?: boolean } = {},
): Promise<readonly PluginInstallation[] | null> {
  try {
    return await asViewer(business, companyId, actor, async (client) => {
      if (!checkManifests) {
        const result = await client.query<PluginInstallation>("select * from weft.plugins_for()");
        return result.rows;
      }
      const result = await client.query<PluginInstallation & StoredCard>(
        `select p.*, card.manifest, card.too_large
           from weft.plugins_for() p
           join weft.plugin_cards_for_reload(null, null, null) card using (plugin_id)
          order by p.plugin_id`,
      );
      return result.rows.map(({ manifest, too_large, ...plugin }) => {
        const checked = checkReloadedCard({ plugin_id: plugin.plugin_id, manifest, too_large });
        return checked.ok ? plugin : { ...plugin, manifestIssue: checked.issue };
      });
    });
  } catch (error) {
    if (code(error) === "42501") return null;
    throw error;
  }
}

export async function listPluginIntegrityFailures(
  business: pg.Pool,
  companyId: string,
  actor: PersonActor,
): Promise<readonly string[]> {
  return asViewer(business, companyId, actor, async (client) => {
    const result = await client.query<{ id: string }>(
      "select weft.plugin_integrity_failures() as id",
    );
    return result.rows.map(({ id }) => id);
  });
}

export interface PluginReloadRefusal extends ManifestIssue {
  readonly plugin_id: string;
}

/** Log metadata only, not raw card fields or plugin-chosen map keys. */
export function logPluginReloadRefusal(
  refusal: PluginReloadRefusal,
  event:
    | "plugins.reload_refused"
    | "plugin_slot.invalid"
    | "plugin_slot.unknown_component" = "plugins.reload_refused",
): void {
  const id = isPluginId(refusal.plugin_id) ? refusal.plugin_id : "invalid";
  const path = refusal.path
    .replace(/\["[^"]*"\]/g, "")
    .replace(/(\.messages\.(?:en|it))\..*$/, "$1");
  console.error(`weft: ${event} plugin_id=${id} code=${refusal.code} path=${path}`);
}

interface StoredCard {
  plugin_id: string;
  manifest: unknown;
  too_large: boolean;
}

function checkReloadedCard({
  plugin_id,
  manifest,
  too_large,
}: StoredCard): ReturnType<typeof checkStoredManifest> {
  if (too_large) return { ok: false, issue: { code: "size", path: "manifest" } };
  const checked = checkStoredManifest(manifest);
  return checked.ok && checked.manifest.id !== plugin_id
    ? { ok: false, issue: { code: "reference", path: "manifest.id" } }
    : checked;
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
  refused?: (refusal: PluginReloadRefusal) => void,
): Promise<PluginSurfaces[Surface] | null> {
  const [card] = await reloadPluginCards(business, companyId, actor, pluginId, null, refused);
  if (!card) return null;
  const surfaces: PluginSurfaces = {
    ui: card.ui,
    actions: card.actions,
    jobs: card.jobs,
    search: card.data.search,
    events: card.events,
  };
  return Object.hasOwn(surfaces, surface) ? surfaces[surface] : null;
}

/** Validate the entire stored card before reading any declaration from it. */
async function reloadPluginCards(
  business: pg.Pool,
  companyId: string,
  actor: PersonActor,
  pluginId: string | null,
  slot: string | null,
  refused: (refusal: PluginReloadRefusal) => void = logPluginReloadRefusal,
): Promise<PluginManifest[]> {
  return asViewer(business, companyId, actor, async (client) => {
    const result = await client.query<StoredCard>(
      "select * from weft.plugin_cards_for_reload($1, $2, $3)",
      [pluginId, slot, UI_SLOTS],
    );
    return result.rows.flatMap((card) => {
      const checked = checkReloadedCard(card);
      if (!checked.ok) {
        refused({ plugin_id: card.plugin_id, ...checked.issue });
        return [];
      }
      return [checked.manifest];
    });
  });
}

/** Validated declarations, read afresh under the viewer's session and company. */
export async function pluginSlot(
  business: pg.Pool,
  companyId: string,
  actor: PersonActor,
  slot: string,
  refused?: (refusal: PluginReloadRefusal) => void,
): Promise<readonly { plugin_id: string; declaration: ManifestView }[]> {
  return (await pluginSlotCards(business, companyId, actor, slot, refused)).map(
    ({ plugin_id, declaration }) => ({ plugin_id, declaration }),
  );
}

/** A live slot with the installed publisher for host integrations. */
export async function pluginSlotCards(
  business: pg.Pool,
  companyId: string,
  actor: PersonActor,
  slot: string,
  refused?: (refusal: PluginReloadRefusal) => void,
): Promise<readonly { plugin_id: string; publisher: string; declaration: ManifestView }[]> {
  if (!UI_SLOTS.includes(slot)) return [];
  const cards = await reloadPluginCards(business, companyId, actor, null, slot, refused);
  return cards.flatMap((card) => {
    const declaration = card.ui.find(
      (view) => view.slot === slot && view.content && view.lineKind === undefined,
    );
    return declaration ? [{ plugin_id: card.id, publisher: card.publisher, declaration }] : [];
  });
}

/** Run one bounded pass, including on installations that run without mail. */
export async function sweepPlugins(jobs: pg.Pool, companyId: string): Promise<number> {
  return withCompany(jobs, companyId, async (client) => {
    const available = await client.query<{ permitted: boolean | null }>(
      "select pg_catalog.has_function_privilege(pg_catalog.to_regprocedure('weft.sweep_plugins()'), 'EXECUTE') as permitted",
    );
    if (!available.rows[0]?.permitted) return 0;
    const removed = await client.query<{ count: number }>("select weft.sweep_plugins() as count");
    return removed.rows[0]?.count ?? 0;
  });
}
