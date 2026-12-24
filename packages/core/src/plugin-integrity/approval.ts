// SPDX-License-Identifier: AGPL-3.0-only
// The signed review of a private package and the keys that prove it. The privileged launcher
// loads this file too, so it reaches no database, no package reader and no npm package.
import { createPublicKey, verify as edVerify, type KeyObject } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { isPluginId } from "@weft/plugin-manifest";
import { ARTEFACT_DIGEST } from "../plugin-runner/artefact-store.ts";
import { keyFingerprint, publicDer, type ReportKeys } from "../plugin-runner/report-key.ts";

export const MAX_TRUST_CONFIG_BYTES = 64 * 1024;
export const MAX_APPROVAL_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const CLOCK_SKEW_MS = 5 * 60 * 1000;
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PUBLISHER_PATTERN = /^[a-z][a-z0-9-]{0,62}$/;
const VERSION_PATTERN = /^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

export type PrivateReviewMode = "automatic" | "manual";

export interface PrivateTrustConfig {
  readonly reviewers: ReportKeys & { readonly revoked?: readonly KeyObject[] };
  readonly publishers: Readonly<Record<string, readonly KeyObject[]>>;
  /**
   * Set by the host, never by the file. Code needs an interactive operation, and a package
   * without code is served only by `interactive_or_data`.
   */
  readonly serves?: "interactive" | "interactive_or_data";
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

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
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

export function decodeCanonicalBase64(encoded: unknown, maxBytes: number): Buffer | null {
  if (typeof encoded !== "string") return null;
  if (encoded.length > Math.ceil(maxBytes / 3) * 4 + 4) return null;
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length > maxBytes || bytes.toString("base64") !== encoded) return null;
  return bytes;
}

export function verifyCanonicalSignature(
  payload: Buffer,
  key: KeyObject,
  signature: unknown,
): boolean {
  const bytes = decodeCanonicalBase64(signature, 64);
  if (!bytes || bytes.length !== 64) return false;
  return edVerify(null, payload, key, bytes);
}

export function approvalPayload(approval: PrivatePackageApproval): Buffer {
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

/** The text of a trust file, read from one descriptor. `accept` sees the state of that file. */
export async function readTrustText(
  path: string,
  accept: (stats: Stats) => boolean = () => true,
): Promise<string | null> {
  if (!isAbsolute(path)) return null;
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stats = await file.stat();
      if (
        !stats.isFile() ||
        stats.size === 0 ||
        stats.size > MAX_TRUST_CONFIG_BYTES ||
        !accept(stats)
      )
        return null;
      const buffer = Buffer.alloc(stats.size + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length !== stats.size) return null;
      return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length));
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

export async function readPrivateTrustConfig(path: string): Promise<PrivateTrustConfig | null> {
  const text = await readTrustText(path);
  try {
    return text === null ? null : parsePrivateTrustConfig(text);
  } catch {
    return null;
  }
}

/**
 * Read a signed approval as untrusted input: a closed shape, and the signature of a reviewer
 * whose key is not revoked. `mode: "runtime"` also accepts a retired reviewer key. The caller
 * still has to bind the claims to a package.
 */
export function readSignedApproval(
  signed: unknown,
  trust: PrivateTrustConfig,
  mode: "install" | "runtime",
): SignedPrivateApproval | null {
  if (!isPlainObject(signed) || !exactKeys(signed, ["approval", "reviewerKey", "signature"])) {
    return null;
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
    return null;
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
    return null;
  }

  const issuedMs = Date.parse(approval.issuedAt);
  const expiresMs = Date.parse(approval.expiresAt);
  if (
    !Number.isFinite(issuedMs) ||
    !Number.isFinite(expiresMs) ||
    expiresMs <= issuedMs ||
    expiresMs - issuedMs > MAX_APPROVAL_WINDOW_MS
  ) {
    return null;
  }

  const typedApproval = approval as unknown as PrivatePackageApproval;

  // Verify reviewer key and signature first so unsigned claims are always rejected.
  if (trust.reviewers.revoked?.some((key) => keyFingerprint(key) === reviewerKey)) return null;
  const isActiveReviewer = keyFingerprint(trust.reviewers.active) === reviewerKey;
  const reviewer = isActiveReviewer
    ? trust.reviewers.active
    : mode === "runtime"
      ? trust.reviewers.retired.find((candidate) => keyFingerprint(candidate) === reviewerKey)
      : undefined;
  if (!reviewer || !verifyCanonicalSignature(approvalPayload(typedApproval), reviewer, signature)) {
    return null;
  }

  return { approval: typedApproval, reviewerKey, signature: signature as string };
}

/** Whether the trust file still registers this key for this publisher. */
export function publisherRegistered(
  trust: PrivateTrustConfig,
  publisher: string,
  publisherKey: string,
): boolean {
  return trust.publishers[publisher]?.some((key) => keyFingerprint(key) === publisherKey) ?? false;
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
  const checked = readSignedApproval(signed, trust, options.mode);
  if (!checked) return { ok: false, answer: "private_approval_invalid" };
  const typedApproval = checked.approval;

  // Verify the publisher key is still registered for this publisher.
  if (!publisherRegistered(trust, expected.publisher, expected.publisherKey)) {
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
    const issuedMs = Date.parse(typedApproval.issuedAt);
    const expiresMs = Date.parse(typedApproval.expiresAt);
    const nowMs = (options.now ?? new Date()).getTime();
    if (issuedMs > nowMs + CLOCK_SKEW_MS || nowMs > expiresMs) {
      return { ok: false, answer: "private_approval_expired" };
    }
  }

  return { ok: true, approval: checked };
}
