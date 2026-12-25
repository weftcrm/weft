// SPDX-License-Identifier: AGPL-3.0-only
import { createPublicKey, sign as edSign, type KeyObject } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  type CheckResult,
  checkManifest,
  checkManifestJson,
  checkPersonExportFile,
  MAX_MANIFEST_BYTES,
  PERSON_EXPORT_FILE,
  type PluginManifest,
  type SummaryLang,
  screenFile,
  screenFileProblem,
  summarize,
} from "@weft/plugin-manifest";
import { ARTEFACT_DIGEST, MAX_FILE_BYTES, sha256 } from "../plugin-runner/artefact-store.ts";
import { keyFingerprint, publicDer } from "../plugin-runner/report-key.ts";
import { taxPackDeclaresCode } from "../tax-content.ts";
import {
  approvalPayload,
  decodeCanonicalBase64,
  exactKeys,
  isPlainObject,
  MAX_APPROVAL_WINDOW_MS,
  type PrivatePackageApproval,
  type PrivateReviewMode,
  type PrivateTrustConfig,
  readPrivateTrustConfig,
  type SignedPrivateApproval,
  UUID_PATTERN,
  verifyCanonicalSignature,
  verifyStoredPrivateApproval,
} from "./approval.ts";
import { documentFiles, documentTemplate } from "./document.ts";
import { officialPlugin } from "./index.ts";
import { MAX_FILES, MAX_PACKAGE_BYTES, MAX_PATH_BYTES, validSegment } from "./package.ts";

import { erasureUpgrade, validSteps } from "./upgrade.ts";

export const MAX_PRIVATE_PACKAGE_BYTES = 2 * 1024 * 1024;
const ENTRY = "plugin.mjs";

export {
  MAX_APPROVAL_WINDOW_MS,
  MAX_TRUST_CONFIG_BYTES,
  type PrivatePackageApproval,
  type PrivateReviewMode,
  type PrivateTrustConfig,
  parsePrivateTrustConfig,
  readPrivateTrustConfig,
  type SignedPrivateApproval,
  verifyStoredPrivateApproval,
} from "./approval.ts";

export interface PrivatePluginPackage {
  readonly schema: 1;
  readonly kind: "weft.private_plugin_package";
  readonly manifest: string;
  readonly inventory: readonly string[];
  readonly files: Readonly<Record<string, string>>;
  readonly digests: Readonly<Record<string, string>>;
  readonly packageDigest: string;
  readonly publisherSignature: {
    readonly key: string;
    readonly signature: string;
  };
  readonly approval: SignedPrivateApproval;
}

export type PrivateVerificationCode =
  | "private_trust_unavailable"
  | "private_package_invalid"
  | "private_digest_mismatch"
  | "private_publisher_untrusted"
  | "private_signature_invalid"
  | "private_approval_invalid"
  | "private_approval_expired"
  | "private_company_mismatch"
  | "private_identity_mismatch"
  | "consent_required"
  | "migration_invalid"
  | "content_refused";

export interface VerifiedPrivatePackage {
  readonly ok: true;
  readonly manifest: PluginManifest;
  readonly manifestText: string;
  readonly digests: Readonly<Record<string, string>>;
  readonly publisherKey: string;
  readonly packageDigest: string;
  readonly codeDigest: string | null;
  readonly codeBytes: Buffer | undefined;
  /** The files of the declared screens and personal documents, by digest. */
  readonly screenBytes: ReadonlyMap<string, Buffer>;
  /** The text of the file that describes the export of a person. Null when the card names none. */
  readonly personExport: string | null;
  /** The card with that description in place, to read and compare it. Nobody stores it. */
  readonly described: PluginManifest;
  readonly approval: SignedPrivateApproval;
  readonly consentDigest: string;
}

export type PrivateVerificationResult =
  | VerifiedPrivatePackage
  | {
      readonly ok: false;
      readonly answer: PrivateVerificationCode;
    }
  | {
      readonly ok: false;
      readonly answer: "manifest";
      readonly refusal: Extract<CheckResult, { ok: false }>;
    };

export interface PrivatePackagePreview {
  readonly pluginId: string;
  readonly publisher: string;
  readonly version: string;
  readonly publisherKey: string;
  readonly packageDigest: string;
  readonly codeDigest: string | null;
  readonly hasCode: boolean;
  readonly reviewMode: PrivateReviewMode;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly consentDigest: string;
  readonly permissions: string;
  readonly changedPermissions?: string;
  /** The update would erase less for a purpose: the owner must review it at the update. */
  readonly erasureWeaker?: true;
}

export type PrivateInspectionResult =
  | { readonly ok: true; readonly preview: PrivatePackagePreview }
  | Exclude<PrivateVerificationResult, VerifiedPrivatePackage>;

export function canonicalDigestsJson(digests: Readonly<Record<string, string>>): string {
  const ordered: Record<string, string> = {};
  for (const path of Object.keys(digests).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    ordered[path] = digests[path] as string;
  }
  return JSON.stringify(ordered);
}

export function computePackageDigest(digests: Readonly<Record<string, string>>): string {
  return sha256(canonicalDigestsJson(digests));
}

export function computeConsentDigest(input: {
  readonly companyId: string;
  readonly pluginId: string;
  readonly publisher: string;
  readonly version: string;
  readonly publisherKey: string;
  readonly packageDigest: string;
}): string {
  return sha256(
    JSON.stringify({
      companyId: input.companyId.toLowerCase(),
      pluginId: input.pluginId,
      publisher: input.publisher,
      version: input.version,
      publisherKey: input.publisherKey,
      packageDigest: input.packageDigest,
    }),
  );
}

function publisherPayload(input: {
  readonly pluginId: string;
  readonly publisher: string;
  readonly version: string;
  readonly packageDigest: string;
  readonly codeDigest: string | null;
}): Buffer {
  return Buffer.from(
    JSON.stringify({
      schema: 1,
      kind: "weft.private_plugin_package",
      pluginId: input.pluginId,
      publisher: input.publisher,
      version: input.version,
      packageDigest: input.packageDigest,
      codeDigest: input.codeDigest,
    }),
  );
}

export async function configuredPrivateTrustConfig(): Promise<PrivateTrustConfig | null> {
  const path = process.env.WEFT_PRIVATE_PLUGIN_KEYS;
  if (!path) return null;
  return readPrivateTrustConfig(path);
}

/**
 * The keys and the store of private packages in this process, for every entry of the web app.
 *
 * The published web app gets them under names of its own, which also say that its launcher is the
 * persistent one, on another socket. An installation that sets the ordinary store itself uses
 * only the ordinary names. MCP of a published installation has a store and no keys, so it runs no
 * private code.
 */
export function pluginSettings() {
  const {
    WEFT_PRIVATE_PLUGIN_KEYS: keys,
    WEFT_PLUGIN_ARTEFACT_STORE: store,
    WEFT_INTERACTIVE_PLUGIN_KEYS: publishedKeys,
    WEFT_INTERACTIVE_PLUGIN_STORE: publishedStore,
  } = process.env;
  if (store) return { keys, store, published: false } as const;
  return { keys: keys || publishedKeys, store: publishedStore, published: true } as const;
}

/** The keys of `pluginSettings`. */
export async function pluginTrustConfig(): Promise<PrivateTrustConfig | null> {
  const { keys } = pluginSettings();
  return keys ? readPrivateTrustConfig(keys) : null;
}

/** Serialize a trust config to JSON for configuration and tests. */
export function encodePrivateTrustConfig(input: {
  readonly reviewerActive: KeyObject;
  readonly reviewerRevoked?: readonly KeyObject[];
  readonly reviewerRetired?: readonly KeyObject[];
  readonly publishers: Readonly<Record<string, readonly KeyObject[]>>;
}): string {
  const publishers: Record<string, string[]> = {};
  for (const [name, keys] of Object.entries(input.publishers)) {
    publishers[name] = keys.map((key) => publicDer(key).toString("base64"));
  }
  return `${JSON.stringify(
    {
      reviewers: {
        active: publicDer(input.reviewerActive).toString("base64"),
        ...(input.reviewerRevoked
          ? { revoked: input.reviewerRevoked.map((key) => publicDer(key).toString("base64")) }
          : {}),
        retired: (input.reviewerRetired ?? []).map((key) => publicDer(key).toString("base64")),
      },
      publishers,
    },
    null,
    2,
  )}\n`;
}

/** Sign a company-scoped private review approval. */
export function signPrivateApproval(
  approval: PrivatePackageApproval,
  reviewerPrivateKey: KeyObject,
): SignedPrivateApproval {
  const reviewerPublic = createPublicKey(reviewerPrivateKey);
  const signature = edSign(null, approvalPayload(approval), reviewerPrivateKey).toString("base64");
  return {
    approval,
    reviewerKey: keyFingerprint(reviewerPublic),
    signature,
  };
}

/** Build and sign a complete private plugin package from release files. */
export function createPrivatePluginPackage(input: {
  readonly companyId: string;
  readonly files: Readonly<Record<string, Buffer | string>>;
  readonly publisherPrivateKey: KeyObject;
  readonly reviewerPrivateKey: KeyObject;
  readonly reviewMode?: PrivateReviewMode;
  readonly issuedAt?: Date;
  readonly expiresAt?: Date;
}): PrivatePluginPackage {
  const manifestRaw = input.files["manifest.json"];
  if (manifestRaw === undefined) throw new Error("manifest.json is required");
  const manifestText = typeof manifestRaw === "string" ? manifestRaw : manifestRaw.toString("utf8");
  const checked = checkManifestJson(manifestText);
  if (!checked.ok) throw new Error("Manifest is invalid");

  const inventory = Object.keys(input.files).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const files: Record<string, string> = {};
  const digests: Record<string, string> = {};
  for (const path of inventory) {
    const raw = input.files[path];
    if (raw === undefined) continue;
    const bytes = typeof raw === "string" ? Buffer.from(raw, "utf8") : raw;
    files[path] = bytes.toString("base64");
    digests[path] = sha256(bytes);
  }
  const packageDigest = computePackageDigest(digests);
  const codeDigest = digests[ENTRY] ?? null;

  const publisherPublic = createPublicKey(input.publisherPrivateKey);
  const publisherKey = keyFingerprint(publisherPublic);
  const publisherSig = edSign(
    null,
    publisherPayload({
      pluginId: checked.manifest.id,
      publisher: checked.manifest.publisher,
      version: checked.manifest.version,
      packageDigest,
      codeDigest,
    }),
    input.publisherPrivateKey,
  ).toString("base64");

  const issued = input.issuedAt ?? new Date();
  const expires = input.expiresAt ?? new Date(issued.getTime() + MAX_APPROVAL_WINDOW_MS);
  const approval = signPrivateApproval(
    {
      schema: 1,
      companyId: input.companyId,
      pluginId: checked.manifest.id,
      publisher: checked.manifest.publisher,
      version: checked.manifest.version,
      publisherKey,
      packageDigest,
      codeDigest,
      reviewMode: input.reviewMode ?? "automatic",
      issuedAt: issued.toISOString(),
      expiresAt: expires.toISOString(),
    },
    input.reviewerPrivateKey,
  );

  return {
    schema: 1,
    kind: "weft.private_plugin_package",
    manifest: manifestText,
    inventory,
    files,
    digests,
    packageDigest,
    publisherSignature: {
      key: publisherKey,
      signature: publisherSig,
    },
    approval,
  };
}

function validatePaths(paths: readonly string[]): boolean {
  if (paths.length === 0 || paths.length > MAX_FILES) return false;
  const tree = new Map<string, Map<string, boolean>>();
  tree.set("", new Map());
  for (const path of paths) {
    if (typeof path !== "string" || path.length === 0 || path.length > MAX_PATH_BYTES) {
      return false;
    }
    const segments = path.split("/");
    let parent = "";
    for (const [index, segment] of segments.entries()) {
      if (!validSegment(segment)) return false;
      const entries = tree.get(parent);
      if (!entries) return false;
      const directory = index < segments.length - 1;
      const folded = segment.toLowerCase();
      const previous = [...entries.keys()].find((name) => name.toLowerCase() === folded);
      if (
        previous !== undefined &&
        (previous !== segment || !directory || !entries.get(previous))
      ) {
        return false;
      }
      entries.set(segment, directory);
      parent = parent ? `${parent}/${segment}` : segment;
      if (directory && !tree.has(parent)) tree.set(parent, new Map());
    }
  }
  return true;
}

/**
 * The text of a screen file as an HTML parser reads it, or undefined when it cannot be put
 * inside one document unchanged. Checked at installation and again each time it is served.
 */
export function screenText(kind: "script" | "style", bytes: Buffer): string | undefined {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
  if (text.trim() === "" || text.includes("\0") || screenFileProblem(kind, text)) return undefined;
  // A parser turns every line break into one line feed before it hashes a script.
  return text.replace(/\r\n?/g, "\n");
}

/**
 * Verify a signed private plugin package: structure, manifest v2, file digests,
 * registered publisher Ed25519 signature, and company-scoped private approval.
 */
export function verifyPrivatePluginPackage(
  rawJson: string,
  companyId: string,
  trust: PrivateTrustConfig | null,
  options: { readonly now?: Date | undefined } = {},
): PrivateVerificationResult {
  if (!trust) return { ok: false, answer: "private_trust_unavailable" };
  if (!UUID_PATTERN.test(companyId)) return { ok: false, answer: "private_company_mismatch" };
  if (Buffer.byteLength(rawJson, "utf8") > MAX_PRIVATE_PACKAGE_BYTES) {
    return { ok: false, answer: "private_package_invalid" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, answer: "private_package_invalid" };
  }

  if (
    !isPlainObject(parsed) ||
    !exactKeys(parsed, [
      "schema",
      "kind",
      "manifest",
      "inventory",
      "files",
      "digests",
      "packageDigest",
      "publisherSignature",
      "approval",
    ]) ||
    parsed.schema !== 1 ||
    parsed.kind !== "weft.private_plugin_package" ||
    typeof parsed.manifest !== "string" ||
    Buffer.byteLength(parsed.manifest, "utf8") > MAX_MANIFEST_BYTES ||
    !Array.isArray(parsed.inventory) ||
    !isPlainObject(parsed.files) ||
    !isPlainObject(parsed.digests) ||
    typeof parsed.packageDigest !== "string" ||
    !ARTEFACT_DIGEST.test(parsed.packageDigest) ||
    !isPlainObject(parsed.publisherSignature) ||
    !exactKeys(parsed.publisherSignature, ["key", "signature"]) ||
    typeof parsed.publisherSignature.key !== "string" ||
    !ARTEFACT_DIGEST.test(parsed.publisherSignature.key)
  ) {
    return { ok: false, answer: "private_package_invalid" };
  }

  const inventory = parsed.inventory as unknown[];
  if (!inventory.every((entry): entry is string => typeof entry === "string")) {
    return { ok: false, answer: "private_package_invalid" };
  }
  const sorted = [...inventory].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (
    !validatePaths(inventory) ||
    inventory.some((path, index) => path !== sorted[index]) ||
    !inventory.includes("manifest.json")
  ) {
    return { ok: false, answer: "private_package_invalid" };
  }

  const fileKeys = Object.keys(parsed.files).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const digestKeys = Object.keys(parsed.digests).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (
    fileKeys.length !== inventory.length ||
    digestKeys.length !== inventory.length ||
    fileKeys.some((key, index) => key !== inventory[index]) ||
    digestKeys.some((key, index) => key !== inventory[index])
  ) {
    return { ok: false, answer: "private_package_invalid" };
  }

  const computedDigests: Record<string, string> = {};
  let totalBytes = 0;
  let manifestFileBytes: Buffer | undefined;
  let codeBytes: Buffer | undefined;

  for (const path of inventory) {
    const expectedDigest = parsed.digests[path];
    if (typeof expectedDigest !== "string" || !ARTEFACT_DIGEST.test(expectedDigest)) {
      return { ok: false, answer: "private_package_invalid" };
    }
    const maxForFile = path === "manifest.json" ? MAX_MANIFEST_BYTES : MAX_FILE_BYTES;
    const decoded = decodeCanonicalBase64(parsed.files[path], maxForFile);
    if (!decoded) return { ok: false, answer: "private_package_invalid" };
    totalBytes += decoded.length;
    if (totalBytes > MAX_PACKAGE_BYTES) return { ok: false, answer: "private_package_invalid" };
    const actualDigest = sha256(decoded);
    if (actualDigest !== expectedDigest) {
      return { ok: false, answer: "private_digest_mismatch" };
    }
    computedDigests[path] = actualDigest;
    if (path === "manifest.json") manifestFileBytes = decoded;
    if (path === ENTRY) codeBytes = decoded;
  }

  if (codeBytes !== undefined && codeBytes.length === 0) {
    return { ok: false, answer: "private_package_invalid" };
  }

  if (computePackageDigest(computedDigests) !== parsed.packageDigest) {
    return { ok: false, answer: "private_digest_mismatch" };
  }

  let decodedManifestText: string;
  try {
    decodedManifestText = new TextDecoder("utf-8", { fatal: true }).decode(manifestFileBytes);
  } catch {
    return { ok: false, answer: "private_package_invalid" };
  }
  if (decodedManifestText !== parsed.manifest) {
    return { ok: false, answer: "private_digest_mismatch" };
  }

  const checked = checkManifestJson(parsed.manifest);
  if (!checked.ok) return { ok: false, answer: "manifest", refusal: checked };
  const manifest = checked.manifest;

  const path = manifest.migrations?.steps.replace(/^\.\//, "");
  const steps =
    path && Object.hasOwn(parsed.files, path)
      ? Buffer.from(parsed.files[path] as string, "base64")
      : undefined;
  if (!validSteps(manifest, steps)) return { ok: false, answer: "migration_invalid" };

  const screenBytes = new Map<string, Buffer>();
  for (const screen of manifest.screens ?? []) {
    for (const kind of ["script", "style"] as const) {
      const file = screenFile(screen[kind]);
      if (!Object.hasOwn(computedDigests, file))
        return { ok: false, answer: "private_package_invalid" };
      const bytes = Buffer.from(parsed.files[file] as string, "base64");
      if (!screenText(kind, bytes)) return { ok: false, answer: "private_package_invalid" };
      screenBytes.set(computedDigests[file] as string, bytes);
    }
  }

  const { files } = parsed;
  for (const document of manifest.personalDocuments ?? []) {
    const file = (path: string) =>
      Object.hasOwn(computedDigests, path)
        ? Buffer.from(files[path] as string, "base64")
        : undefined;
    if (!documentTemplate(document, file)) return { ok: false, answer: "private_package_invalid" };
    for (const path of documentFiles(document))
      screenBytes.set(computedDigests[path] as string, file(path) as Buffer);
  }

  // The card and the package say the same of the file: a name without it, or the file without a
  // name, would leave a description that nobody reads.
  const named = manifest.data.personExportFile;
  const present = inventory.filter(
    (path) => path.split("/").at(-1)?.toLowerCase() === PERSON_EXPORT_FILE,
  );
  if (named ? present.join() !== PERSON_EXPORT_FILE : present.length > 0)
    return { ok: false, answer: "private_package_invalid" };
  let personExport: string | null = null;
  let described = manifest;
  if (named) {
    if (named.digest !== computedDigests[PERSON_EXPORT_FILE])
      return { ok: false, answer: "private_digest_mismatch" };
    const read = checkPersonExportFile(
      manifest,
      Buffer.from(files[PERSON_EXPORT_FILE] as string, "base64"),
    );
    if (!read.ok) return { ok: false, answer: "manifest", refusal: read };
    personExport = read.text;
    described = read.manifest;
  }

  // Private packages cannot impersonate compiled official plugins or ship tax-pack code.
  if (officialPlugin(manifest.id) !== undefined) {
    return { ok: false, answer: "private_identity_mismatch" };
  }
  if (taxPackDeclaresCode(manifest)) {
    return { ok: false, answer: "content_refused" };
  }
  if (codeBytes !== undefined && manifest.providesCapabilities["tax.regime"] !== undefined) {
    return { ok: false, answer: "content_refused" };
  }

  // Verify publisher identity and Ed25519 signature against registered publisher keys.
  const registeredKeys = trust.publishers[manifest.publisher];
  const publisherKey = parsed.publisherSignature.key;
  const signer = registeredKeys?.find((candidate) => keyFingerprint(candidate) === publisherKey);
  if (!signer) return { ok: false, answer: "private_publisher_untrusted" };

  const codeDigest = computedDigests[ENTRY] ?? null;
  const payload = publisherPayload({
    pluginId: manifest.id,
    publisher: manifest.publisher,
    version: manifest.version,
    packageDigest: parsed.packageDigest,
    codeDigest,
  });
  if (!verifyCanonicalSignature(payload, signer, parsed.publisherSignature.signature)) {
    return { ok: false, answer: "private_signature_invalid" };
  }

  // Verify company-scoped private review approval ("visto per azienda").
  const approvalCheck = verifyStoredPrivateApproval(
    parsed.approval,
    {
      companyId,
      pluginId: manifest.id,
      publisher: manifest.publisher,
      version: manifest.version,
      publisherKey,
      packageDigest: parsed.packageDigest,
      codeDigest,
    },
    trust,
    { mode: "install", now: options.now },
  );
  if (!approvalCheck.ok) return approvalCheck;

  const consentDigest = computeConsentDigest({
    companyId,
    pluginId: manifest.id,
    publisher: manifest.publisher,
    version: manifest.version,
    publisherKey,
    packageDigest: parsed.packageDigest,
  });

  return {
    ok: true,
    manifest,
    manifestText: parsed.manifest,
    digests: computedDigests,
    publisherKey,
    packageDigest: parsed.packageDigest,
    codeDigest,
    codeBytes,
    screenBytes,
    personExport,
    described,
    approval: approvalCheck.approval,
    consentDigest,
  };
}

/**
 * Recompute sha256(manifestText) and packageDigest from stored per-file digests
 * and verify that the stored manifest matches the cryptographically bound
 * manifest.json covered by the signed company approval.
 */
export function verifyStoredManifestBinding(input: {
  readonly storedManifest: unknown;
  readonly verifiedManifest: unknown;
  readonly manifestText: unknown;
  readonly digests: unknown;
  readonly packageDigest: string;
  readonly codeDigest: string | null;
}): boolean {
  if (typeof input.manifestText !== "string" || !isPlainObject(input.digests)) return false;
  const paths = Object.keys(input.digests);
  if (!validatePaths(paths) || !Object.hasOwn(input.digests, "manifest.json")) return false;
  const typedDigests: Record<string, string> = {};
  for (const path of paths) {
    const value = input.digests[path];
    if (typeof value !== "string" || !ARTEFACT_DIGEST.test(value)) return false;
    typedDigests[path] = value;
  }
  if (sha256(Buffer.from(input.manifestText, "utf8")) !== typedDigests["manifest.json"]) {
    return false;
  }
  if (computePackageDigest(typedDigests) !== input.packageDigest) return false;
  if ((typedDigests[ENTRY] ?? null) !== input.codeDigest) return false;
  const checked = checkManifestJson(input.manifestText);
  if (!checked.ok) return false;
  const canonical: unknown = JSON.parse(JSON.stringify(checked.manifest));
  return (
    isDeepStrictEqual(input.storedManifest, canonical) &&
    isDeepStrictEqual(input.verifiedManifest, canonical)
  );
}

/**
 * Inspect a signed private plugin package and return its verified publisher
 * identity, digest, approval details and plain-language permissions for consent.
 */
export function inspectPrivatePluginPackage(
  rawJson: string,
  companyId: string,
  trust: PrivateTrustConfig | null,
  locale: SummaryLang,
  options: {
    readonly now?: Date | undefined;
    readonly previous?: (id: string) => PluginManifest | undefined;
  } = {},
): PrivateInspectionResult {
  const verified = verifyPrivatePluginPackage(rawJson, companyId, trust, options);
  if (!verified.ok) return verified;
  const previous = options.previous?.(verified.manifest.id);
  const checked = previous && checkManifest(previous);
  return {
    ok: true,
    preview: {
      pluginId: verified.manifest.id,
      publisher: verified.manifest.publisher,
      version: verified.manifest.version,
      publisherKey: verified.publisherKey,
      packageDigest: verified.packageDigest,
      codeDigest: verified.codeDigest,
      hasCode: verified.codeDigest !== null,
      reviewMode: verified.approval.approval.reviewMode,
      issuedAt: verified.approval.approval.issuedAt,
      expiresAt: verified.approval.approval.expiresAt,
      consentDigest: verified.consentDigest,
      permissions: summarize(verified.described, locale),
      ...(checked?.ok
        ? { changedPermissions: summarize(verified.described, locale, checked.manifest) }
        : {}),
      ...(checked?.ok && erasureUpgrade(checked.manifest, verified.described) === "weaker"
        ? { erasureWeaker: true as const }
        : {}),
    },
  };
}
