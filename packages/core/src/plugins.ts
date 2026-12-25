// SPDX-License-Identifier: AGPL-3.0-only
import { lstat, readFile } from "node:fs/promises";
import {
  type CheckResult,
  checkManifestJson,
  checkPersonExportFile,
  checkStoredManifest,
  isPluginId,
  MAX_MANIFEST_BYTES,
  type ManifestImport,
  type ManifestIssue,
  type ManifestPersonalDocument,
  type ManifestScreen,
  type ManifestView,
  type PluginManifest,
  screenFile,
  VIEW_SLOTS,
} from "@weft/plugin-manifest";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { asViewer } from "./contacts.ts";
import { withCompany } from "./context.ts";
import {
  type DocumentTemplate,
  documentFiles,
  documentTemplate,
} from "./plugin-integrity/document.ts";
import {
  copyOfficialPlugin,
  INTEGRITY_REFUSAL,
  INTEGRITY_UNAVAILABLE,
  integrityUnavailable,
  officialCodePlugins,
  officialPlugin,
  officialPluginPath,
} from "./plugin-integrity/index.ts";
import {
  type PrivateReviewMode,
  type PrivateTrustConfig,
  pluginSettings,
  pluginTrustConfig,
  screenText,
  verifyPrivatePluginPackage,
  verifyStoredManifestBinding,
  verifyStoredPrivateApproval,
} from "./plugin-integrity/private.ts";
import { sameRelease } from "./plugin-integrity/same-release.ts";
import { additiveUpgrade, supportsEngine } from "./plugin-integrity/upgrade.ts";
import {
  ArtefactMismatch,
  verifyStoredArtefact,
  writeApproval,
  writeArtefact,
} from "./plugin-runner/artefact-store.ts";
import { targetBarrierStatus } from "./plugin-runner/gate.ts";
import { repositoryRoot } from "./repository-root.ts";
import { admitPluginContentDir, providesTaxRegime, taxPackDeclaresCode } from "./tax-content.ts";

export type PluginState = "enabled" | "disabled" | "uninstalled_retained";
export type PluginChange = "enable" | "disable" | "uninstall";

const UI_SLOTS: readonly string[] = VIEW_SLOTS;

export const PLUGIN_ANSWERS = [
  "upgraded",
  "migration_invalid",
  "erasure_review",
  "engine_mismatch",
  "installed",
  "enabled",
  "disabled",
  "uninstalled",
  "restored",
  "unchanged",
  "publisher_mismatch",
  "install_conflict",
  "version_not_newer",
  "restore_would_widen_access",
  "record_access_fixed",
  "line_check_fixed",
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
  "private_trust_unavailable",
  "private_package_invalid",
  "private_digest_mismatch",
  "private_publisher_untrusted",
  "private_signature_invalid",
  "private_approval_invalid",
  "private_approval_expired",
  "private_company_mismatch",
  "private_identity_mismatch",
  "consent_required",
  "screens_unsigned",
  "documents",
  "imports_unsigned",
] as const;
export type PluginAnswer = (typeof PLUGIN_ANSWERS)[number];
export type PluginInstallResult =
  | { readonly answer: PluginAnswer }
  | { readonly answer: "manifest"; readonly refusal: Extract<CheckResult, { ok: false }> };

export interface PrivatePluginInstallationInfo {
  readonly previousVersion?: string;
  readonly comparisonManifest?: PluginManifest;
  /** The ids of its full page screens. Absent when it has none. */
  readonly screens?: readonly string[];
  /** The settings files that the owner can import. Absent when it has none. */
  readonly imports?: readonly Pick<
    ManifestImport,
    "id" | "title" | "versions" | "maxBytes" | "fields" | "refusals"
  >[];
  readonly publisher_key: string;
  readonly package_digest: string;
  readonly code_digest: string | null;
  readonly review_mode: PrivateReviewMode;
  readonly consented_at: Date;
}

export interface PluginInstallation {
  readonly plugin_id: string;
  readonly version: string;
  readonly publisher: string;
  readonly state: PluginState;
  readonly retain_until: Date | null;
  readonly manifestIssue?: ManifestIssue;
  /** The card that this company installed. Only with `checkManifests`, and only a valid one. */
  readonly card?: PluginManifest;
  readonly privatePackage?: PrivatePluginInstallationInfo;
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
    // The database refuses a card that erases less without the owner's acceptance.
    if (code(error) === "WPE01") return { answer: "erasure_review" as const };
    // A type is reserved from its declaration or never.
    if (error instanceof Error && error.message === "reserved record access is fixed")
      return { answer: "record_access_fixed" as const };
    if (error instanceof Error && error.message === "the check of a line kind is fixed")
      return { answer: "line_check_fixed" as const };
    // A database from before migration 0132 holds cards up to 64 KiB. An installation gets the
    // same answer from the function; an update meets the table.
    if (
      code(error) === "23514" &&
      (error as { constraint?: unknown }).constraint ===
        "private_plugin_packages_manifest_text_check"
    )
      return { answer: "invalid" as const };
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
  options: { readonly acceptWeakerErasure?: boolean } = {},
): Promise<PluginInstallResult> {
  const checked = checkManifestJson(json);
  if (!checked.ok) return { answer: "manifest", refusal: checked };
  const { id, publisher } = checked.manifest;
  const official = officialPlugin(id, publisher);
  return transition(() =>
    asViewer(business, companyId, actor, async (client) => {
      const refused = await acceptWeakerErasure(client, id, options);
      if (refused) return refused;
      const candidate = official && (await integrityCandidate(client, id));
      if (official && candidate?.allowed) {
        if (await officialTaxPackShipsCode(official.folder)) return answer("content_refused");
        const verified = await copyOfficialPlugin(official);
        if (verified.answer === INTEGRITY_UNAVAILABLE) return answer(verified.answer);
        if (verified.answer === INTEGRITY_REFUSAL) return refuseIntegrity(client, id, publisher);
        if (!sameRelease(checked.manifest, verified.manifest))
          return refuseIntegrity(client, id, publisher, false);
        if (hasPreviousOfficialCard(candidate.manifest, verified.manifest))
          return answer("release_mismatch");
        return installCard(client, candidate.manifest ?? verified.manifest);
      }
      return installCard(client, checked.manifest);
    }),
  );
}

function hasPreviousOfficialCard(stored: PluginManifest | null, current: PluginManifest) {
  return stored?.publisher === current.publisher && !sameRelease(stored, current);
}

const STORED = new Set(["installed", "enabled", "restored", "unchanged"]);

async function installCard(client: pg.PoolClient, manifest: PluginManifest) {
  if (!supportsEngine(manifest.engines.weft)) return answer("engine_mismatch");
  if (taxPackDeclaresCode(manifest)) return answer("content_refused");
  // A card alone has no signed files, so it cannot say what its pages would show.
  if (manifest.screens || manifest.personalDocuments) return answer("screens_unsigned");
  // Nor can it bring the file of its description.
  if (manifest.data.personExportFile) return answer("screens_unsigned");
  // Nor does it have the code that checks a file.
  if (manifest.imports) return answer("imports_unsigned");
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

/** The database lets only code that can read the stored card judge it damaged. */
const readsCards = (client: pg.PoolClient) =>
  client.query("select pg_catalog.set_config('weft.card_bytes', $1, true)", [
    String(MAX_MANIFEST_BYTES),
  ]);

async function refusePrivateIntegrity(
  client: pg.PoolClient,
  id: string,
  publisher: string,
  badPackage = true,
) {
  await readsCards(client);
  return client.query<{ answer: PluginAnswer }>(
    "select weft.plugin_private_refuse($1, $2, $3) as answer",
    [id, publisher, badPackage],
  );
}

interface StoredPrivatePackageRow {
  readonly plugin_id: string;
  readonly publisher: string;
  readonly version: string;
  readonly state: PluginState;
  readonly verified_manifest: PluginManifest;
  readonly manifest_text: string;
  readonly digests: Readonly<Record<string, string>>;
  readonly publisher_key: string;
  readonly package_digest: string;
  readonly code_digest: string | null;
  readonly review_mode: PrivateReviewMode;
  readonly approval: unknown;
  readonly consent_digest: string;
  readonly consented_at: Date;
}

export interface PrivatePluginOptions {
  readonly trust?: PrivateTrustConfig | null;
  readonly store?: string;
  readonly checkoutRoot?: string;
  readonly now?: Date;
  /** The owner reviewed an update that erases less for a purpose. */
  readonly acceptWeakerErasure?: boolean;
}

/** What a private package may use here: the options of the caller, then the settings. */
async function installationSettings(options: PrivatePluginOptions) {
  return {
    trust: options.trust !== undefined ? options.trust : await pluginTrustConfig(),
    store: options.store ?? pluginSettings().store,
  };
}

/** One screen of a live package, with the exact text that was signed. */
export interface PluginScreen {
  readonly id: string;
  readonly title: { readonly en: string; readonly it: string };
  readonly script: string;
  readonly style: string;
}

async function readScreen(
  store: string,
  screen: ManifestScreen,
  digests: Readonly<Record<string, string>>,
  checkoutRoot: string,
): Promise<PluginScreen> {
  const read = async (kind: "script" | "style") => {
    const digest = digests[screenFile(screen[kind])];
    if (digest === undefined) throw new ArtefactMismatch("Screen file is not in the package");
    const text = screenText(
      kind,
      await verifyStoredArtefact(store, digest, checkoutRoot, "screen"),
    );
    if (text === undefined) throw new ArtefactMismatch("Screen file cannot be shown");
    return text;
  };
  const [script, style] = await Promise.all([read("script"), read("style")]);
  return { id: screen.id, title: screen.title, script, style };
}

async function readTemplate(
  store: string,
  document: ManifestPersonalDocument,
  digests: Readonly<Record<string, string>>,
  checkoutRoot: string,
): Promise<DocumentTemplate> {
  const files = new Map<string, Buffer>();
  for (const path of documentFiles(document)) {
    const digest = digests[path];
    if (digest === undefined) throw new ArtefactMismatch("Document file is not in the package");
    files.set(path, await verifyStoredArtefact(store, digest, checkoutRoot, "screen"));
  }
  const template = documentTemplate(document, (path) => files.get(path));
  if (!template) throw new ArtefactMismatch("Document file cannot be used");
  return template;
}

/** Before a package goes live again, every file it can send to a browser is still there. */
async function checkScreens(
  store: string | undefined,
  manifest: PluginManifest,
  digests: Readonly<Record<string, string>>,
  checkoutRoot: string,
): Promise<"ok" | "mismatch" | "unavailable"> {
  if (!manifest.screens && !manifest.personalDocuments) return "ok";
  if (!store) return "unavailable";
  try {
    for (const screen of manifest.screens ?? [])
      await readScreen(store, screen, digests, checkoutRoot);
    for (const document of manifest.personalDocuments ?? [])
      await readTemplate(store, document, digests, checkoutRoot);
    return "ok";
  } catch (error) {
    return error instanceof ArtefactMismatch ? "mismatch" : "unavailable";
  }
}

/**
 * Verify a signed private plugin package, enforce explicit permission consent,
 * stage any code bundle in the external content-addressed store, and install it
 * disabled when the host barrier is not ready.
 */
export async function installPrivatePlugin(
  business: pg.Pool,
  companyId: string,
  actor: PersonActor,
  rawJson: string,
  consentDigest: string,
  options: PrivatePluginOptions = {},
): Promise<PluginInstallResult> {
  const { trust, store } = await installationSettings(options);
  const verified = verifyPrivatePluginPackage(rawJson, companyId, trust, { now: options.now });
  if (!verified.ok) {
    return verified.answer === "manifest"
      ? { answer: "manifest", refusal: verified.refusal }
      : { answer: verified.answer };
  }
  if (typeof consentDigest !== "string" || consentDigest !== verified.consentDigest) {
    return { answer: "consent_required" };
  }
  const checkoutRoot = options.checkoutRoot ?? repositoryRoot();

  return transition(() =>
    asViewer(business, companyId, actor, async (client) => {
      const candidate = await integrityCandidate(client, verified.manifest.id);
      if (!candidate?.allowed) return answer("denied");

      if (!supportsEngine(verified.manifest.engines.weft)) return answer("engine_mismatch");
      const current = (
        await client.query<StoredPrivatePackageRow>("select * from weft.plugin_private_for($1)", [
          verified.manifest.id,
        ])
      ).rows[0];
      const upgrading =
        current &&
        current.state !== "uninstalled_retained" &&
        current.version !== verified.manifest.version;
      if (current && !additiveUpgrade(current.verified_manifest, verified.manifest))
        return answer("migration_invalid");
      const refused = await acceptWeakerErasure(client, verified.manifest.id, options);
      if (refused) return refused;
      let enable = true;
      if (verified.codeBytes !== undefined && verified.codeDigest !== null) {
        if (!store) return answer(integrityUnavailable("private_artefact_store").answer);
        try {
          await writeArtefact(store, verified.codeDigest, verified.codeBytes, checkoutRoot);
          await writeApproval(store, verified.codeDigest, verified.approval, checkoutRoot);
        } catch (error) {
          if (error instanceof ArtefactMismatch) {
            return refusePrivateIntegrity(
              client,
              verified.manifest.id,
              verified.manifest.publisher,
              true,
            );
          }
          return answer(integrityUnavailable("private_artefact_store").answer);
        }
        enable = (await targetBarrierStatus(checkoutRoot)) === "barrier_ready";
      }
      if (verified.screenBytes.size > 0) {
        if (!store) return answer(integrityUnavailable("private_artefact_store").answer);
        try {
          for (const [digest, bytes] of verified.screenBytes)
            await writeArtefact(store, digest, bytes, checkoutRoot, "screen");
        } catch {
          return answer(integrityUnavailable("private_artefact_store").answer);
        }
      }

      // An older database would keep the card and lose the text.
      const { personExport } = verified;
      if (personExport !== null) {
        const { rows } = await client.query<{ known: boolean }>(
          "select to_regprocedure('weft.plugin_person_export(text)') is not null as known",
        );
        if (!rows[0]?.known) return answer("engine_mismatch");
      }
      if (upgrading) {
        if (!enable && current.state === "enabled") return answer("denied");
        return client.query<{ answer: PluginAnswer }>(
          "select weft.plugin_upgrade($1,$2,$3::jsonb) as answer",
          [
            verified.manifest.id,
            current.package_digest,
            JSON.stringify({
              version: verified.manifest.version,
              manifest: verified.manifest,
              manifest_text: verified.manifestText,
              digests: verified.digests,
              publisher_key: verified.publisherKey,
              package_digest: verified.packageDigest,
              code_digest: verified.codeDigest,
              review_mode: verified.approval.approval.reviewMode,
              approval: verified.approval,
              consent_digest: verified.consentDigest,
              person_export: personExport,
            }),
          ],
        );
      }
      return client.query<{ answer: PluginAnswer }>(
        `select weft.plugin_private_install($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9::jsonb, $10${personExport === null ? "" : ", $11"}) as answer`,
        [
          JSON.stringify(verified.manifest),
          enable,
          verified.manifestText,
          JSON.stringify(verified.digests),
          verified.publisherKey,
          verified.packageDigest,
          verified.codeDigest,
          verified.approval.approval.reviewMode,
          JSON.stringify(verified.approval),
          verified.consentDigest,
          ...(personExport === null ? [] : [personExport]),
        ],
      );
    }),
  );
}

// A card that erases less for a purpose is refused by the database, on every
// path that replaces a manifest, unless the owner accepted it in the same
// transaction. The acceptance is recorded only for the owner.
async function acceptWeakerErasure(
  client: pg.PoolClient,
  pluginId: string,
  options: { readonly acceptWeakerErasure?: boolean },
) {
  if (options.acceptWeakerErasure !== true) return null;
  const accepted = await client.query<{ accepted: boolean }>(
    "select weft.accept_weaker_erasure($1) as accepted",
    [pluginId],
  );
  return accepted.rows[0]?.accepted === true ? null : answer("denied");
}

export async function restorePlugin(
  business: pg.Pool,
  companyId: string,
  actor: PersonActor,
  id: string,
  expected: string,
  options: PrivatePluginOptions = {},
) {
  if (!isPluginId(id)) return { answer: "invalid" } as const;
  return transition(() =>
    asViewer(business, companyId, actor, async (client) => {
      const row = (
        await client.query<{
          pkg: (StoredPrivatePackageRow & { manifest: PluginManifest }) | null;
        }>("select weft.plugin_previous($1) as pkg", [id])
      ).rows[0]?.pkg;
      if (
        !row ||
        row.plugin_id !== id ||
        !verifyStoredManifestBinding({
          storedManifest: row.manifest,
          verifiedManifest: row.manifest,
          manifestText: row.manifest_text,
          digests: row.digests,
          packageDigest: row.package_digest,
          codeDigest: row.code_digest,
        })
      )
        return answer("invalid_transition");
      if (!supportsEngine(row.manifest.engines.weft)) return answer("engine_mismatch");
      const { trust, store } = await installationSettings(options);
      if (
        !trust ||
        !verifyStoredPrivateApproval(
          row.approval,
          {
            companyId,
            pluginId: id,
            publisher: row.manifest.publisher,
            version: row.manifest.version,
            publisherKey: row.publisher_key,
            packageDigest: row.package_digest,
            codeDigest: row.code_digest,
          },
          trust,
          { mode: "runtime", now: options.now },
        ).ok
      )
        return answer("private_approval_invalid");
      const refused = await acceptWeakerErasure(client, id, options);
      if (refused) return refused;
      if (row.code_digest !== null) {
        const root = options.checkoutRoot ?? repositoryRoot();
        if (!store || (await targetBarrierStatus(root)) !== "barrier_ready")
          return answer("denied");
        try {
          await verifyStoredArtefact(store, row.code_digest, root);
        } catch {
          return answer("integrity_mismatch");
        }
      }
      const screens = await checkScreens(
        store,
        row.manifest,
        row.digests,
        options.checkoutRoot ?? repositoryRoot(),
      );
      if (screens !== "ok") return answer("integrity_mismatch");
      return client.query<{ answer: PluginAnswer }>(
        "select weft.plugin_upgrade($1,$2,null) as answer",
        [id, expected],
      );
    }),
  ).catch((error: unknown) => {
    // Translate only the access guard, after the failed transaction has rolled back.
    if (
      code(error) === "23514" &&
      error instanceof Error &&
      error.message === "record access cannot widen"
    )
      return { answer: "restore_would_widen_access" } as const;
    throw error;
  });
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
      // The card that is installed stays, also when only its lists differ from the release.
      return installCard(client, candidate.manifest ?? verified.manifest);
    }),
  );
}

export async function changePlugin(
  business: pg.Pool,
  companyId: string,
  actor: PersonActor,
  operation: PluginChange,
  pluginId: string,
  options: PrivatePluginOptions & {
    /** How many personal documents the person accepted to lose with a removal. */
    documents?: number | undefined;
  } = {},
): Promise<{ answer: PluginAnswer }> {
  if (typeof pluginId !== "string" || !isPluginId(pluginId)) return { answer: "invalid" };
  return transition(() =>
    asViewer(business, companyId, actor, async (client) => {
      const checkoutRoot = options.checkoutRoot ?? repositoryRoot();
      if (
        operation === "enable" &&
        officialCodePlugins().some((plugin) => plugin.id === pluginId)
      ) {
        const barrier = await targetBarrierStatus(checkoutRoot);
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
          if (!sameRelease(stored, verified.manifest)) return answer("release_mismatch");
        }
      } else if (operation === "enable") {
        const candidate = await integrityCandidate(client, pluginId);
        if (candidate?.allowed) {
          const privRows = await client.query<StoredPrivatePackageRow>(
            "select * from weft.plugin_private_for($1)",
            [pluginId],
          );
          const priv = privRows.rows[0];
          if (priv) {
            if (
              !verifyStoredManifestBinding({
                storedManifest: candidate.manifest,
                verifiedManifest: priv.verified_manifest,
                manifestText: priv.manifest_text,
                digests: priv.digests,
                packageDigest: priv.package_digest,
                codeDigest: priv.code_digest,
              })
            ) {
              return refusePrivateIntegrity(client, pluginId, priv.publisher, true);
            }
            if (priv.code_digest !== null) {
              const barrier = await targetBarrierStatus(checkoutRoot);
              if (barrier !== "barrier_ready") return answer("denied");
            }
            const { trust, store } = await installationSettings(options);
            if (!trust) return answer(integrityUnavailable("private_trust").answer);
            const checkedApproval = verifyStoredPrivateApproval(
              priv.approval,
              {
                companyId,
                pluginId: priv.plugin_id,
                publisher: priv.publisher,
                version: priv.version,
                publisherKey: priv.publisher_key,
                packageDigest: priv.package_digest,
                codeDigest: priv.code_digest,
              },
              trust,
              { mode: "runtime", now: options.now },
            );
            if (!checkedApproval.ok) {
              return refusePrivateIntegrity(client, pluginId, priv.publisher, true);
            }
            if (priv.code_digest !== null) {
              if (!store) return answer(integrityUnavailable("private_artefact_store").answer);
              try {
                await verifyStoredArtefact(store, priv.code_digest, checkoutRoot);
              } catch (error) {
                if (error instanceof ArtefactMismatch) {
                  return refusePrivateIntegrity(client, pluginId, priv.publisher, true);
                }
                return answer(integrityUnavailable("private_artefact_store").answer);
              }
            }
            const screens = await checkScreens(
              store,
              priv.verified_manifest,
              priv.digests,
              checkoutRoot,
            );
            if (screens === "mismatch")
              return refusePrivateIntegrity(client, pluginId, priv.publisher, true);
            if (screens === "unavailable")
              return answer(integrityUnavailable("private_artefact_store").answer);
          }
        }
      }
      if (operation === "uninstall")
        return client.query("select weft.personal_document_remove($1, $2) as answer", [
          pluginId,
          options.documents ?? 0,
        ]);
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
  if (!sameRelease(live.manifest, verified.manifest)) {
    return { answer: "release_mismatch" } as const;
  }
  // The runner compares this card with the installed one again, so it is the installed one.
  return { ...verified, manifest: live.manifest };
}

interface LivePrivatePackageRow {
  readonly manifest: PluginManifest;
  readonly verified_manifest: PluginManifest;
  readonly manifest_text: string;
  readonly digests: Readonly<Record<string, string>>;
  readonly revision: string;
  readonly publisher_key: string;
  readonly package_digest: string;
  readonly code_digest: string | null;
  readonly review_mode: PrivateReviewMode;
  readonly approval: unknown;
}

/**
 * Re-verify a live private plugin package on every load: canonical manifest
 * binding, company-scoped approval, publisher identity, host barrier (for code
 * plugins), and content-addressed artefact digest outside the checkout.
 * Undefined means not a private package.
 */
export async function loadPrivatePlugin(
  host: pg.Pool | undefined,
  companyId: string,
  id: string,
  publisher: string | null,
  /**
   * `screen` also reads the files of that screen, and `operation` those of the document that the
   * operation makes. An id the card lacks gives none.
   */
  options: PrivatePluginOptions & { readonly screen?: string; readonly operation?: string } = {},
) {
  if (publisher !== null && officialPlugin(id, publisher)) return undefined;
  if (!host) return undefined;
  const live = await withCompany(host, companyId, async (client) => {
    const result = await client.query<LivePrivatePackageRow & { under_review: boolean }>(
      `select *, coalesce(obj_description(to_regnamespace('weft_meta'),'pg_namespace'),'open')<>'open'
         as under_review from weft.plugin_private_live($1, $2)`,
      [id, publisher],
    );
    return result.rows[0];
  });
  if (!live) return undefined;
  // No code of a plugin runs in a restored copy before an owner closes its review.
  if (live.under_review && live.code_digest !== null) return { answer: "restore_review" } as const;

  const livePublisher = live.manifest.publisher;
  const quarantine = () =>
    withCompany(host, companyId, async (client) => {
      await readsCards(client);
      await client.query("select weft.plugin_private_quarantine($1, $2, $3)", [
        id,
        livePublisher,
        live.revision,
      ]);
    });

  // Recompute sha256(manifest_text) and package_digest and verify the stored
  // card matches the cryptographically bound manifest covered by the approval.
  if (
    !verifyStoredManifestBinding({
      storedManifest: live.manifest,
      verifiedManifest: live.verified_manifest,
      manifestText: live.manifest_text,
      digests: live.digests,
      packageDigest: live.package_digest,
      codeDigest: live.code_digest,
    })
  ) {
    await quarantine();
    return { answer: INTEGRITY_REFUSAL } as const;
  }

  const { trust, store } = await installationSettings(options);
  if (!trust) return integrityUnavailable("private_trust");

  const checkedApproval = verifyStoredPrivateApproval(
    live.approval,
    {
      companyId,
      pluginId: id,
      publisher: livePublisher,
      version: live.manifest.version,
      publisherKey: live.publisher_key,
      packageDigest: live.package_digest,
      codeDigest: live.code_digest,
    },
    trust,
    { mode: "runtime", now: options.now },
  );
  if (!checkedApproval.ok) {
    await quarantine();
    return { answer: INTEGRITY_REFUSAL } as const;
  }

  const checkoutRoot = options.checkoutRoot ?? repositoryRoot();
  if (live.code_digest !== null) {
    const barrier = await targetBarrierStatus(checkoutRoot);
    if (barrier !== "barrier_ready") {
      return { answer: barrier } as const;
    }
    if (!store) return integrityUnavailable("private_artefact_store");
    try {
      await verifyStoredArtefact(store, live.code_digest, checkoutRoot);
      // Also gives the launcher the review of a package installed before it asked for one.
      await writeApproval(store, live.code_digest, checkedApproval.approval, checkoutRoot);
    } catch (error) {
      if (error instanceof ArtefactMismatch) {
        await quarantine();
        return { answer: INTEGRITY_REFUSAL } as const;
      }
      return integrityUnavailable("private_artefact_store");
    }
  }

  const declared = options.screen
    ? live.manifest.screens?.find(({ id }) => id === options.screen)
    : undefined;
  const made = live.manifest.actions.find((a) => `${a.id}@${a.version}` === options.operation)
    ?.interactive?.document;
  const document = made && live.manifest.personalDocuments?.find(({ id }) => id === made);
  let screen: PluginScreen | undefined;
  let template: DocumentTemplate | undefined;
  if (declared || document) {
    if (!store) return integrityUnavailable("private_artefact_store");
    try {
      if (declared) screen = await readScreen(store, declared, live.digests, checkoutRoot);
      if (document) template = await readTemplate(store, document, live.digests, checkoutRoot);
    } catch (error) {
      if (error instanceof ArtefactMismatch) {
        await quarantine();
        return { answer: INTEGRITY_REFUSAL } as const;
      }
      return integrityUnavailable("private_artefact_store");
    }
  }

  return {
    answer: "verified",
    manifest: live.manifest,
    revision: live.revision,
    digest: live.code_digest ?? undefined,
    publisherKey: live.publisher_key,
    packageDigest: live.package_digest,
    ...(screen && { screen }),
    ...(template && { template }),
  } as const;
}

/** The card with the description of its file in place, to compare an update with it. */
async function storedDescription(client: pg.PoolClient, manifest: PluginManifest) {
  if (!manifest.data.personExportFile) return manifest;
  const { rows } = await client.query<{ text: string | null }>(
    "select weft.plugin_person_export($1) as text",
    [manifest.id],
  );
  const read = checkPersonExportFile(manifest, Buffer.from(rows[0]?.text ?? "", "utf8"));
  // The table does not keep a text that is not the one of the card.
  if (!read.ok) throw new Error("The stored description cannot be read");
  return read.manifest;
}

/** Null means the proved person holds no plugin-management bundle. */
export async function listPlugins(
  business: pg.Pool,
  companyId: string,
  actor: PersonActor,
  {
    checkManifests = false,
    comparePermissions = false,
  }: { checkManifests?: boolean; comparePermissions?: boolean } = {},
): Promise<readonly PluginInstallation[] | null> {
  try {
    return await asViewer(business, companyId, actor, async (client) => {
      const privateRows = await client.query<StoredPrivatePackageRow & { previous: string | null }>(
        "select *, weft.plugin_previous(plugin_id)->>'version' as previous from weft.plugin_private_for(null)",
      );
      const described = new Map<string, PluginManifest>();
      for (const row of comparePermissions ? privateRows.rows : [])
        described.set(row.plugin_id, await storedDescription(client, row.verified_manifest));
      const privateById = new Map<string, PrivatePluginInstallationInfo>(
        privateRows.rows.map((row) => [
          row.plugin_id,
          {
            ...(described.has(row.plugin_id) && {
              comparisonManifest: described.get(row.plugin_id) as PluginManifest,
            }),
            ...(row.previous ? { previousVersion: row.previous } : {}),
            ...(row.verified_manifest.screens && {
              screens: row.verified_manifest.screens.map(({ id }) => id),
            }),
            ...(row.verified_manifest.imports && {
              imports: row.verified_manifest.imports.map(
                ({ id, title, versions, maxBytes, fields, refusals }) => ({
                  id,
                  title,
                  ...(versions && { versions }),
                  maxBytes,
                  fields,
                  refusals,
                }),
              ),
            }),
            publisher_key: row.publisher_key,
            package_digest: row.package_digest,
            code_digest: row.code_digest,
            review_mode: row.review_mode,
            consented_at: row.consented_at,
          },
        ]),
      );
      const attachPrivate = (plugin: PluginInstallation): PluginInstallation => {
        const info = privateById.get(plugin.plugin_id);
        return info ? { ...plugin, privatePackage: info } : plugin;
      };
      if (!checkManifests) {
        const result = await client.query<PluginInstallation>("select * from weft.plugins_for()");
        return result.rows.map(attachPrivate);
      }
      const result = await client.query<PluginInstallation & StoredCard>(
        `select p.*, card.manifest, card.too_large
           from weft.plugins_for() p
           join weft.plugin_cards_for_reload(null, null, null) card using (plugin_id)
          order by p.plugin_id`,
      );
      return result.rows.map(({ manifest, too_large, ...plugin }) => {
        const checked = checkReloadedCard({ plugin_id: plugin.plugin_id, manifest, too_large });
        const withPrivate = attachPrivate(plugin);
        return checked.ok
          ? { ...withPrivate, card: checked.manifest }
          : { ...withPrivate, manifestIssue: checked.issue };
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
    return card.ui
      .filter(
        (v) =>
          v.slot === slot && v.content && (slot === "sales.quote.line" || v.lineKind === undefined),
      )
      .map((declaration) => ({ plugin_id: card.id, publisher: card.publisher, declaration }));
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

/** Work through queued purpose erasures in a small batch. A no-op until migration 0124 grants it. */
export async function sweepPurposeErasures(jobs: pg.Pool, companyId: string): Promise<number> {
  return withCompany(jobs, companyId, async (client) => {
    const available = await client.query<{ permitted: boolean | null }>(
      "select pg_catalog.has_function_privilege(pg_catalog.to_regprocedure('weft.sweep_purpose_erasures()'), 'EXECUTE') as permitted",
    );
    if (!available.rows[0]?.permitted) return 0;
    const processed = await client.query<{ count: number }>(
      "select weft.sweep_purpose_erasures() as count",
    );
    return processed.rows[0]?.count ?? 0;
  });
}

export function pluginToolSettings(pool: pg.Pool, company: string, actor: PersonActor) {
  return asViewer(
    pool,
    company,
    actor,
    async (client) =>
      (
        await client.query<{
          installation: string;
          plugin_id: string;
          digest: string;
          action: string;
          enabled: boolean;
          resource: string;
          fields: string[];
          op?: string;
          risk?: string;
          active?: boolean;
        }>("select * from weft.plugin_tool_settings()")
      ).rows,
  );
}
export function setPluginWrite(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
  installation: string,
  digest: string,
  action: string,
  enabled: boolean,
) {
  return asViewer(pool, company, actor, async (client) => {
    await client.query("select weft.plugin_write_set($1,$2,$3,$4)", [
      installation,
      digest,
      action,
      enabled,
    ]);
  });
}

export function pluginReadSettings(pool: pg.Pool, company: string, actor: PersonActor) {
  return asViewer(
    pool,
    company,
    actor,
    async (client) =>
      (
        await client.query<{
          installation: string;
          plugin_id: string;
          digest: string;
          action: string;
          enabled: boolean;
          resource: string;
          fields: string[];
        }>("select * from weft.plugin_read_settings()")
      ).rows,
  );
}
export function setPluginRead(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
  installation: string,
  digest: string,
  action: string,
  enabled: boolean,
) {
  return asViewer(pool, company, actor, async (client) => {
    await client.query("select weft.plugin_read_set($1,$2,$3,$4)", [
      installation,
      digest,
      action,
      enabled,
    ]);
  });
}
