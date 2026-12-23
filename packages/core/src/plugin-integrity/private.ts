// SPDX-License-Identifier: AGPL-3.0-only
import { createPublicKey, sign as edSign, verify as edVerify, type KeyObject } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  type CheckResult,
  checkManifest,
  checkManifestJson,
  isPluginId,
  MAX_MANIFEST_BYTES,
  type PluginManifest,
  type SummaryLang,
  summarize,
} from "@weft/plugin-manifest";
import { ARTEFACT_DIGEST, MAX_FILE_BYTES, sha256 } from "../plugin-runner/artefact-store.ts";
import { keyFingerprint, publicDer, type ReportKeys } from "../plugin-runner/report-key.ts";
import { taxPackDeclaresCode } from "../tax-content.ts";
import { officialPlugin } from "./index.ts";
import { MAX_FILES, MAX_PACKAGE_BYTES, MAX_PATH_BYTES, validSegment } from "./package.ts";

import { erasureUpgrade, validSteps } from "./upgrade.ts";

export const MAX_PRIVATE_PACKAGE_BYTES = 2 * 1024 * 1024;
export const MAX_TRUST_CONFIG_BYTES = 64 * 1024;
export const MAX_APPROVAL_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const CLOCK_SKEW_MS = 5 * 60 * 1000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PUBLISHER_PATTERN = /^[a-z][a-z0-9-]{0,62}$/;
const VERSION_PATTERN = /^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const ENTRY = "plugin.mjs";

export type PrivateReviewMode = "automatic" | "manual";

export interface PrivateTrustConfig {
  readonly reviewers: ReportKeys & { readonly revoked?: readonly KeyObject[] };
  readonly publishers: Readonly<Record<string, readonly KeyObject[]>>;
}

export interface PrivatePackageApproval {
  readonly schema: 1;
  readonly companyId: string;
  readonly pluginId: string;
  readonly publisher: string;
  readonly version: string;
  readonly publisherKey: string;
  readonly packageDigest: string;
  readonly codeDigest: string | null;
  readonly reviewMode: PrivateReviewMode;
  readonly issuedAt: string;
  readonly expiresAt: string;
}

export interface SignedPrivateApproval {
  readonly approval: PrivatePackageApproval;
  readonly reviewerKey: string;
  readonly signature: string;
}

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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function parseEd25519PublicKey(encoded: unknown): KeyObject {
  if (typeof encoded !== "string") throw new Error("Invalid public key");
  const bytes = Buffer.from(encoded, "base64");
  const key = createPublicKey({ key: bytes, type: "spki", format: "der" });
  if (key.asymmetricKeyType !== "ed25519" || publicDer(key).toString("base64") !== encoded) {
    throw new Error("Invalid Ed25519 public key");
  }
  return key;
}

function decodeCanonicalBase64(encoded: unknown, maxBytes: number): Buffer | null {
  if (typeof encoded !== "string") return null;
  if (encoded.length > Math.ceil(maxBytes / 3) * 4 + 4) return null;
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length > maxBytes || bytes.toString("base64") !== encoded) return null;
  return bytes;
}

function verifyCanonicalSignature(payload: Buffer, key: KeyObject, signature: unknown): boolean {
  const bytes = decodeCanonicalBase64(signature, 64);
  if (!bytes || bytes.length !== 64) return false;
  return edVerify(null, payload, key, bytes);
}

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

function approvalPayload(approval: PrivatePackageApproval): Buffer {
  return Buffer.from(
    JSON.stringify({
      schema: approval.schema,
      companyId: approval.companyId,
      pluginId: approval.pluginId,
      publisher: approval.publisher,
      version: approval.version,
      publisherKey: approval.publisherKey,
      packageDigest: approval.packageDigest,
      codeDigest: approval.codeDigest,
      reviewMode: approval.reviewMode,
      issuedAt: approval.issuedAt,
      expiresAt: approval.expiresAt,
    }),
  );
}

/**
 * Parse a private-plugin trust anchor file containing Weft's private-review
 * keys and registered external publisher public keys.
 */
export function parsePrivateTrustConfig(text: string): PrivateTrustConfig {
  const parsed: unknown = JSON.parse(text);
  if (!isPlainObject(parsed) || !exactKeys(parsed, ["reviewers", "publishers"])) {
    throw new Error("Invalid private trust config");
  }
  const { reviewers, publishers } = parsed;
  if (
    !isPlainObject(reviewers) ||
    !exactKeys(reviewers, ["active", "retired", ...("revoked" in reviewers ? ["revoked"] : [])])
  ) {
    throw new Error("Invalid reviewer keys");
  }
  if (!Array.isArray(reviewers.retired) || reviewers.retired.length > 12) {
    throw new Error("Invalid retired reviewer keys");
  }
  const active = parseEd25519PublicKey(reviewers.active);
  const retired = reviewers.retired.map(parseEd25519PublicKey);
  const withdrawn = "revoked" in reviewers ? reviewers.revoked : [];
  if (!Array.isArray(withdrawn) || withdrawn.length > 128)
    throw new Error("Invalid revoked reviewer keys");
  const revoked = withdrawn.map(parseEd25519PublicKey);
  const reviewerKeys = [active, ...retired, ...revoked];
  if (new Set(reviewerKeys.map(keyFingerprint)).size !== reviewerKeys.length) {
    throw new Error("Duplicate reviewer key");
  }
  if (!isPlainObject(publishers)) throw new Error("Invalid publisher keys");
  const publisherMap: Record<string, readonly KeyObject[]> = Object.create(null);
  const entries = Object.entries(publishers);
  if (entries.length > 256) throw new Error("Too many publishers");
  for (const [name, list] of entries) {
    if (
      !PUBLISHER_PATTERN.test(name) ||
      !Array.isArray(list) ||
      list.length === 0 ||
      list.length > 8
    ) {
      throw new Error("Invalid publisher key list");
    }
    const keys = list.map(parseEd25519PublicKey);
    if (new Set(keys.map(keyFingerprint)).size !== keys.length) {
      throw new Error("Duplicate publisher key");
    }
    publisherMap[name] = Object.freeze(keys);
  }
  return Object.freeze({
    reviewers: Object.freeze({
      active,
      retired: Object.freeze(retired),
      revoked: Object.freeze(revoked),
    }),
    publishers: Object.freeze(publisherMap),
  });
}

export async function readPrivateTrustConfig(path: string): Promise<PrivateTrustConfig | null> {
  if (!isAbsolute(path)) return null;
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stats = await file.stat();
      if (!stats.isFile() || stats.size === 0 || stats.size > MAX_TRUST_CONFIG_BYTES) return null;
      const buffer = Buffer.alloc(stats.size + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length !== stats.size) return null;
      return parsePrivateTrustConfig(
        new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length)),
      );
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

export async function configuredPrivateTrustConfig(): Promise<PrivateTrustConfig | null> {
  const path = process.env.WEFT_PRIVATE_PLUGIN_KEYS;
  if (!path) return null;
  return readPrivateTrustConfig(path);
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
 * Verify a signed company-scoped approval against trust anchors and expected
 * package identity. `mode: "install"` enforces the 7-day offline activation
 * window and active reviewer key; `mode: "runtime"` allows already-installed
 * plugins to keep running offline and across reviewer key rotation.
 */
export function verifyStoredPrivateApproval(
  signed: unknown,
  expected: {
    readonly companyId: string;
    readonly pluginId: string;
    readonly publisher: string;
    readonly version: string;
    readonly publisherKey: string;
    readonly packageDigest: string;
    readonly codeDigest: string | null;
  },
  trust: PrivateTrustConfig,
  options: { readonly mode: "install" | "runtime"; readonly now?: Date | undefined },
):
  | { readonly ok: true; readonly approval: SignedPrivateApproval }
  | {
      readonly ok: false;
      readonly answer:
        | "private_approval_invalid"
        | "private_approval_expired"
        | "private_company_mismatch"
        | "private_identity_mismatch"
        | "private_publisher_untrusted";
    } {
  if (!isPlainObject(signed) || !exactKeys(signed, ["approval", "reviewerKey", "signature"])) {
    return { ok: false, answer: "private_approval_invalid" };
  }
  const { approval, reviewerKey, signature } = signed;
  if (
    typeof reviewerKey !== "string" ||
    !ARTEFACT_DIGEST.test(reviewerKey) ||
    !isPlainObject(approval) ||
    !exactKeys(approval, [
      "schema",
      "companyId",
      "pluginId",
      "publisher",
      "version",
      "publisherKey",
      "packageDigest",
      "codeDigest",
      "reviewMode",
      "issuedAt",
      "expiresAt",
    ])
  ) {
    return { ok: false, answer: "private_approval_invalid" };
  }
  if (
    approval.schema !== 1 ||
    typeof approval.companyId !== "string" ||
    !UUID_PATTERN.test(approval.companyId) ||
    typeof approval.pluginId !== "string" ||
    !isPluginId(approval.pluginId) ||
    typeof approval.publisher !== "string" ||
    !PUBLISHER_PATTERN.test(approval.publisher) ||
    typeof approval.version !== "string" ||
    !VERSION_PATTERN.test(approval.version) ||
    typeof approval.publisherKey !== "string" ||
    !ARTEFACT_DIGEST.test(approval.publisherKey) ||
    typeof approval.packageDigest !== "string" ||
    !ARTEFACT_DIGEST.test(approval.packageDigest) ||
    (approval.codeDigest !== null &&
      (typeof approval.codeDigest !== "string" || !ARTEFACT_DIGEST.test(approval.codeDigest))) ||
    (approval.reviewMode !== "automatic" && approval.reviewMode !== "manual") ||
    typeof approval.issuedAt !== "string" ||
    !ISO_UTC.test(approval.issuedAt) ||
    typeof approval.expiresAt !== "string" ||
    !ISO_UTC.test(approval.expiresAt)
  ) {
    return { ok: false, answer: "private_approval_invalid" };
  }

  const issuedMs = Date.parse(approval.issuedAt);
  const expiresMs = Date.parse(approval.expiresAt);
  if (
    !Number.isFinite(issuedMs) ||
    !Number.isFinite(expiresMs) ||
    expiresMs <= issuedMs ||
    expiresMs - issuedMs > MAX_APPROVAL_WINDOW_MS
  ) {
    return { ok: false, answer: "private_approval_invalid" };
  }

  const typedApproval = approval as unknown as PrivatePackageApproval;

  // Verify reviewer key and signature first so unsigned claims are always rejected.
  if (trust.reviewers.revoked?.some((key) => keyFingerprint(key) === reviewerKey))
    return { ok: false, answer: "private_approval_invalid" };
  const isActiveReviewer = keyFingerprint(trust.reviewers.active) === reviewerKey;
  const reviewer = isActiveReviewer
    ? trust.reviewers.active
    : options.mode === "runtime"
      ? trust.reviewers.retired.find((candidate) => keyFingerprint(candidate) === reviewerKey)
      : undefined;
  if (!reviewer || !verifyCanonicalSignature(approvalPayload(typedApproval), reviewer, signature)) {
    return { ok: false, answer: "private_approval_invalid" };
  }

  // Verify the publisher key is still registered for this publisher.
  const registeredPublisherKeys = trust.publishers[expected.publisher];
  if (
    !registeredPublisherKeys?.some(
      (candidate) => keyFingerprint(candidate) === expected.publisherKey,
    )
  ) {
    return { ok: false, answer: "private_publisher_untrusted" };
  }

  // Enforce company scoping ("visto per azienda").
  if (typedApproval.companyId.toLowerCase() !== expected.companyId.toLowerCase()) {
    return { ok: false, answer: "private_company_mismatch" };
  }

  // Enforce exact identity and digest binding.
  if (
    typedApproval.pluginId !== expected.pluginId ||
    typedApproval.publisher !== expected.publisher ||
    typedApproval.version !== expected.version ||
    typedApproval.publisherKey !== expected.publisherKey ||
    typedApproval.packageDigest !== expected.packageDigest ||
    typedApproval.codeDigest !== expected.codeDigest
  ) {
    return { ok: false, answer: "private_identity_mismatch" };
  }

  // Enforce the 7-day offline activation window on install/activation.
  if (options.mode === "install") {
    const nowMs = (options.now ?? new Date()).getTime();
    if (issuedMs > nowMs + CLOCK_SKEW_MS || nowMs > expiresMs) {
      return { ok: false, answer: "private_approval_expired" };
    }
  }

  return {
    ok: true,
    approval: {
      approval: typedApproval,
      reviewerKey,
      signature: signature as string,
    },
  };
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
      permissions: summarize(verified.manifest, locale),
      ...(checked?.ok
        ? { changedPermissions: summarize(verified.manifest, locale, checked.manifest) }
        : {}),
      ...(checked?.ok && erasureUpgrade(checked.manifest, verified.manifest) === "weaker"
        ? { erasureWeaker: true as const }
        : {}),
    },
  };
}
