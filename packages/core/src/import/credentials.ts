// SPDX-License-Identifier: AGPL-3.0-only
// Pre-existing imported password credentials (slice S64).
//
// Accepts only recognized legacy bcrypt hashes ($2a$, $2b$, $2y$, cost 04..12,
// 60 ASCII characters). Plaintext passwords and unrecognized hash formats are
// always refused. On a person's first valid sign-in, the web auth layer
// verifies the bcrypt hash and atomically upgrades the stored credential to
// Better Auth's native scrypt format through weft_auth.upgrade_imported_password,
// pinning both credential_version and the SHA-256 of the verified hash.
//
// Two entry paths exist for importing pre-existing hashes:
// - The first owner uses the one-time install code path on weft_runtime
//   (createOwnerWithImportedPasswordHash), allowed only before initialization.
// - Subsequent team members use the dedicated owner-only credential import
//   function on weft_business inside an open S60 import session
//   (importUserPasswordHash), which never writes credentials to audit logs or
//   import receipts and never transfers sessions, API keys, OAuth tokens, OTP
//   secrets, or recovery codes.
import bcrypt from "bcryptjs";
import type pg from "pg";
import type { PersonActor } from "../actions.ts";
import { ActionDeniedError, ActionFailedError } from "../audit.ts";
import { CREDENTIAL_IMPORTED_REF, performAction } from "../core-actions.ts";
import { createOwner, type NewOwner } from "../owner.ts";
import {
  readImportReceipt,
  validateBatchKey,
  validateSourceKey,
  validateSourceTable,
} from "./map.ts";
import {
  hashImportToken,
  ImportInputError,
  type ImportSessionCredentials,
  ImportSessionError,
  ImportVersionError,
  readImportSession,
  validateImportUuid,
  validateImportVersion,
} from "./session.ts";

/** Supported legacy password hash algorithms accepted on import. */
export const IMPORTED_PASSWORD_ALGORITHMS = Object.freeze(["bcrypt"] as const);
export type ImportedPasswordAlgorithm = (typeof IMPORTED_PASSWORD_ALGORITHMS)[number];

/** Allowed bcrypt cost factor range (rejects weak <4 and DoS-prone >12). */
export const BCRYPT_COST_BOUNDS = Object.freeze({ min: 4, max: 12 });

/** Exact 60-char bcrypt hash format: $2a$, $2b$, or $2y$, cost 04..12, 53 bcrypt-base64 chars. */
const BCRYPT_HASH_PATTERN = /^\$2([aby])\$(0[4-9]|1[0-2])\$[./A-Za-z0-9]{53}$/;

/** Better Auth native scrypt format: 32 lowercase hex salt + ":" + 128 lowercase hex key. */
const NATIVE_SCRYPT_PATTERN = /^[0-9a-f]{32}:[0-9a-f]{128}$/;

export interface ParsedImportedPasswordHash {
  readonly algorithm: "bcrypt";
  readonly variant: "2a" | "2b" | "2y";
  readonly cost: number;
  readonly hash: string;
}

export class ImportedCredentialError extends Error {
  readonly reason: "unrecognized_hash" | "already_native";

  constructor(reason: ImportedCredentialError["reason"], detail?: string) {
    const fallback =
      reason === "unrecognized_hash"
        ? "only recognized imported bcrypt password hashes ($2a$/$2b$/$2y$, cost 04..12) are accepted"
        : "the person already holds a native credential and cannot be downgraded to an imported hash";
    super(detail ?? fallback);
    this.name = "ImportedCredentialError";
    this.reason = reason;
  }
}

/** Validates and parses a recognized pre-existing imported password hash. */
export function parseImportedPasswordHash(value: unknown): ParsedImportedPasswordHash {
  if (typeof value !== "string") {
    throw new ImportedCredentialError("unrecognized_hash");
  }
  const match = BCRYPT_HASH_PATTERN.exec(value);
  if (!match) {
    throw new ImportedCredentialError("unrecognized_hash");
  }
  const variant = `2${match[1]}` as "2a" | "2b" | "2y";
  const cost = Number(match[2]);
  return Object.freeze({ algorithm: "bcrypt", variant, cost, hash: value });
}

/** Returns true iff `value` is a recognized pre-existing imported bcrypt hash. */
export function isImportedPasswordHash(value: unknown): value is string {
  return typeof value === "string" && BCRYPT_HASH_PATTERN.test(value);
}

/** Returns true iff `value` matches Better Auth's native scrypt hash format. */
export function isNativeScryptHash(value: unknown): value is string {
  return typeof value === "string" && NATIVE_SCRYPT_PATTERN.test(value);
}

/**
 * Verifies a plaintext password against a recognized imported bcrypt hash.
 * Refuses any unrecognized hash format without invoking bcryptjs.
 */
export async function verifyImportedPasswordHash(password: string, hash: string): Promise<boolean> {
  if (typeof password !== "string" || password.length === 0) return false;
  if (!isImportedPasswordHash(hash)) return false;
  return bcrypt.compare(password, hash);
}

export type PasswordUpgradeOutcome =
  "upgraded" | "already_upgraded" | "stale" | "locked" | "missing";

export interface UpgradeImportedPasswordInput {
  readonly userId: string;
  readonly expectedVersion: number;
  /** 64-char hex or 32-byte SHA-256 of the exact imported bcrypt hash verified. */
  readonly expectedHashSha256: string | Buffer;
  readonly newHash: string;
}

const SHA256_HEX = /^[0-9a-f]{64}$/i;

function normalizeExpectedHashSha256(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) {
    if (value.length !== 32) {
      throw new ImportInputError("expectedHashSha256", "must be a 32-byte SHA-256 digest");
    }
    return Buffer.from(value);
  }
  if (typeof value === "string" && SHA256_HEX.test(value)) {
    return Buffer.from(value.toLowerCase(), "hex");
  }
  throw new ImportInputError(
    "expectedHashSha256",
    "must be a 64-char hex string or 32-byte Buffer",
  );
}

/**
 * Atomically upgrades a person's recognized imported bcrypt hash to a native
 * Better Auth scrypt hash on weft_runtime.
 *
 * Locking weft_auth.users FOR UPDATE ensures:
 * - Concurrent sign-ins serialize cleanly: the first upgrades to native scrypt
 *   ("upgraded") and the second preserves that hash ("already_upgraded").
 * - A concurrent password reset or password change bumps credential_version,
 *   so this upgrade refuses ("stale") and the reset prevails.
 * - A concurrent reimport of a different bcrypt hash mismatches
 *   expectedHashSha256 and refuses ("stale").
 * - A locked or deactivated account is refused ("locked") without upgrading.
 */
export async function upgradeImportedPassword(
  pool: pg.Pool,
  input: UpgradeImportedPasswordInput,
): Promise<PasswordUpgradeOutcome> {
  const userId = validateImportUuid(input.userId, "userId");
  if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) {
    throw new ImportInputError("expectedVersion", "must be a positive integer");
  }
  const expectedHashSha256 = normalizeExpectedHashSha256(input.expectedHashSha256);
  if (!isNativeScryptHash(input.newHash)) {
    throw new ImportInputError("newHash", "must be a native scrypt hash");
  }
  const result = await pool.query<{ outcome: PasswordUpgradeOutcome }>(
    "select weft_auth.upgrade_imported_password($1, $2, $3, $4) as outcome",
    [userId, input.expectedVersion, expectedHashSha256, input.newHash],
  );
  const outcome = result.rows[0]?.outcome;
  if (
    outcome !== "upgraded" &&
    outcome !== "already_upgraded" &&
    outcome !== "stale" &&
    outcome !== "locked" &&
    outcome !== "missing"
  ) {
    throw new Error("unexpected outcome from weft_auth.upgrade_imported_password");
  }
  return outcome;
}

/**
 * Creates the first owner on weft_runtime with a one-time install code and a
 * recognized pre-existing imported bcrypt password hash. Allowed only before
 * company initialization; plaintext passwords and unrecognized hashes are
 * refused before touching the database.
 */
export async function createOwnerWithImportedPasswordHash(
  pool: pg.Pool,
  companyId: string,
  owner: NewOwner,
  importedPasswordHash: string,
): Promise<string> {
  const parsed = parseImportedPasswordHash(importedPasswordHash);
  return createOwner(pool, companyId, owner, async () => parsed.hash);
}

export interface ImportCredentialRecord {
  readonly sourceTable: string;
  readonly sourceKey: string;
  readonly transformVersion?: number;
  readonly batchKey?: string | null;
  readonly userId: string;
  readonly passwordHash: string;
}

export interface ImportCredentialActionInput {
  readonly sessionId: string;
  readonly tokenHash: Buffer;
  readonly sourceTable: string;
  readonly sourceKey: string;
  readonly transformVersion: number;
  readonly batchKey: string;
  readonly userId: string;
  readonly passwordHash: string;
}

export interface ImportCredentialResult {
  readonly outcome: "applied" | "updated" | "skipped";
  readonly sourceKey: string;
  readonly targetId: string;
  readonly receiptId: string;
}

function mapCredentialImportError(error: unknown): never {
  if (error instanceof ActionDeniedError) {
    throw new ImportSessionError("refused");
  }
  const cause = error instanceof ActionFailedError ? error.cause : error;
  const pgError = cause as { code?: string; message?: string } | null;
  if (pgError?.code === "42501") {
    if (pgError.message?.includes("import_session_closed")) {
      throw new ImportSessionError("closed");
    }
    throw new ImportSessionError("refused");
  }
  if (pgError?.code === "P0004" && pgError.message?.includes("import_credential_already_native")) {
    throw new ImportedCredentialError("already_native");
  }
  if (pgError?.code === "22023") {
    if (pgError.message?.includes("import_version_downgrade")) {
      throw new ImportVersionError("downgrade", "transform version cannot decrease");
    }
    if (pgError.message?.includes("import_unrecognized_password_hash")) {
      throw new ImportedCredentialError("unrecognized_hash");
    }
    throw new ImportInputError("record", pgError.message ?? "invalid credential import data");
  }
  throw error;
}

/**
 * Imports a recognized pre-existing bcrypt password hash for an existing user
 * in the company through weft_business inside an open S60 import session
 * (adapterKind: "credentials"). Never writes the hash into audit logs or
 * receipts, and never downgrades an already-native scrypt credential.
 */
export async function importUserPasswordHash(
  pool: pg.Pool,
  companyId: string,
  person: PersonActor,
  session: ImportSessionCredentials,
  record: ImportCredentialRecord,
): Promise<ImportCredentialResult> {
  const sessionId = validateImportUuid(session.sessionId, "sessionId");
  const tokenHash = hashImportToken(session.token);
  const sourceTable = validateSourceTable(record.sourceTable);
  const sourceKey = validateSourceKey(record.sourceKey);
  const transformVersion = validateImportVersion(record.transformVersion ?? 1);
  const batchKey = validateBatchKey(record.batchKey ?? session.batchKey);
  if (batchKey === null) throw new ImportInputError("batchKey", "batch key is required");
  const userId = validateImportUuid(record.userId, "userId");
  const parsed = parseImportedPasswordHash(record.passwordHash);

  const existing = await readImportReceipt(
    pool,
    companyId,
    person,
    session,
    sourceTable,
    sourceKey,
  );
  if (existing !== null && transformVersion < existing.transformVersion) {
    throw new ImportVersionError(transformVersion, "transform version cannot decrease");
  }

  try {
    const result = await performAction<{
      outcome: "applied" | "updated";
      targetId: string;
      receiptId: string;
    }>(pool, {
      companyId,
      actor: person,
      via: "cli",
      action: CREDENTIAL_IMPORTED_REF,
      target: { kind: "company", id: companyId },
      input: {
        sessionId,
        tokenHash,
        sourceTable,
        sourceKey,
        transformVersion,
        batchKey,
        userId,
        passwordHash: parsed.hash,
      } satisfies ImportCredentialActionInput,
    });
    return {
      outcome: result.outcome,
      sourceKey,
      targetId: result.targetId,
      receiptId: result.receiptId,
    };
  } catch (error) {
    const cause = error instanceof ActionFailedError ? error.cause : error;
    const pgError = cause as { code?: string } | null;
    if (pgError?.code === "P0005") {
      const summary = await readImportSession(pool, companyId, person, session);
      if (summary.state !== "open" || Date.parse(summary.expiresAt) <= Date.now()) {
        throw new ImportSessionError("closed");
      }
      if (summary.adapterKind !== "credentials" || summary.batchKey !== batchKey) {
        throw new ImportSessionError("refused");
      }
      const latest = await readImportReceipt(
        pool,
        companyId,
        person,
        session,
        sourceTable,
        sourceKey,
      );
      if (latest) {
        return {
          outcome: "skipped",
          sourceKey,
          targetId: latest.targetId,
          receiptId: latest.id,
        };
      }
    }
    mapCredentialImportError(error);
  }
}
