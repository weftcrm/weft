// SPDX-License-Identifier: AGPL-3.0-only
// Controlled historical import sessions (slice S60).
//
// Import sessions run on the existing weft_business database role through
// restricted SECURITY DEFINER functions. Every transaction re-verifies a proven
// owner session with completed second factor, the company, the session token
// hash, the adapter kind, the batch key, and the expiration window. An expired
// open session is automatically closed as aborted when a new session opens, and
// an owner can revoke an open session without holding the token.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { MAX_ACTION_VERSION, type PersonActor } from "../actions.ts";
import { ActionDeniedError, ActionFailedError } from "../audit.ts";
import { asViewer } from "../contacts.ts";
import {
  IMPORT_SESSION_CLOSED_REF,
  IMPORT_SESSION_OPENED_REF,
  IMPORT_SESSION_REVOKED_REF,
  performAction,
} from "../core-actions.ts";

/** Current supported import session adapter version. */
export const IMPORT_ADAPTER_VERSION = 1;

export const IMPORT_SESSION_DEFAULTS = Object.freeze({
  validMinutes: 240,
  minMinutes: 1,
  maxMinutes: 1440,
  tokenBytes: 32,
});

export const IMPORT_SOURCE_PATTERN = /^[a-z][a-z0-9_.-]{0,63}$/;
export const IMPORT_ADAPTER_KIND_PATTERN = /^[a-z][a-z0-9_.-]{0,63}$/;
export const IMPORT_TARGET_PATTERN = /^[a-z][a-z0-9_]{0,59}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject control characters in batch keys.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

/** Generic import writes to authentication tables are always refused. */
export const FORBIDDEN_IMPORT_TARGETS: ReadonlySet<string> = new Set([
  "user",
  "users",
  "account",
  "accounts",
  "session",
  "sessions",
  "two_factor",
  "two_factors",
  "recovery_code",
  "recovery_codes",
  "verification",
  "verifications",
  "password_reset",
  "password_resets",
  "account_lock",
  "account_locks",
  "lockout_settings",
]);

export type ImportSessionState = "open" | "completed" | "aborted" | "revoked";
export type ImportSessionCloseState = "completed" | "aborted";

export interface ImportOutcomeCounts {
  readonly applied: number;
  readonly updated: number;
  readonly skipped: number;
  readonly conflict: number;
  readonly excluded: number;
}

export interface ImportSessionCredentials {
  readonly sessionId: string;
  readonly token: string;
  readonly batchKey: string;
}

export interface OpenedImportSession extends ImportSessionCredentials {
  readonly source: string;
  readonly adapterKind: string;
  readonly adapterVersion: number;
  readonly expiresAt: string;
}

export interface ImportSessionSummary {
  readonly id: string;
  readonly openedBy: string;
  readonly source: string;
  readonly adapterKind: string;
  readonly adapterVersion: number;
  readonly batchKey: string;
  readonly state: ImportSessionState;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly closedAt: string | null;
  readonly closedBy: string | null;
  readonly counts: ImportOutcomeCounts;
}

export interface OpenImportSessionOptions {
  readonly source: string;
  readonly adapterKind: string;
  readonly batchKey: string;
  readonly adapterVersion?: number;
  readonly validMinutes?: number;
}

export interface ImportSessionOpenInput {
  readonly sessionId: string;
  readonly source: string;
  readonly adapterKind: string;
  readonly adapterVersion: number;
  readonly batchKey: string;
  readonly tokenHash: Buffer;
  readonly validMinutes: number;
}

export interface ImportSessionCloseInput {
  readonly sessionId: string;
  readonly tokenHash: Buffer;
  readonly state: ImportSessionCloseState;
}

export interface ImportSessionRevokeInput {
  readonly sessionId: string;
}

/** Where a refused row is in its batch. */
export interface ImportRowPlace {
  /** Missing when it is not the name of a table: then it can be any text of the package. */
  readonly sourceTable?: string;
  /** Counts from 1. */
  readonly position: number;
}

const placed = (message: string, row?: ImportRowPlace): string =>
  row
    ? `row ${row.position} of the batch${row.sourceTable ? `, table "${row.sourceTable}"` : ""}: ${message}`
    : message;

export class ImportInputError extends Error {
  readonly field: string;
  readonly detail?: string;
  /** Set by a batch. */
  readonly row?: ImportRowPlace;

  constructor(field: string, detail?: string, row?: ImportRowPlace) {
    super(
      placed(
        detail ? `invalid import input (${field}): ${detail}` : `invalid import input: ${field}`,
        row,
      ),
    );
    this.name = "ImportInputError";
    this.field = field;
    if (detail) this.detail = detail;
    if (row) this.row = row;
  }
}

/** What tells that the database has the migration of a field. */
const KNOWN = {
  balance: "pg_catalog.to_regprocedure('weft.import_balance(uuid,jsonb)') is not null",
  original: `exists(select from pg_catalog.pg_attribute where attname='author_not_recorded'
    and attrelid=pg_catalog.to_regclass('weft.private_assets') and not attisdropped)`,
  salesRevision: `exists(select from pg_catalog.pg_attribute where attname='sales_revision_id'
    and attrelid=pg_catalog.to_regclass('weft.private_assets') and not attisdropped)`,
};

/**
 * Refuses a field that this database is too old to know. It would write the row, lose what the field
 * says, and answer `skipped` to the same row after the upgrade.
 */
export async function requireImportField(
  client: pg.PoolClient,
  migration: keyof typeof KNOWN,
  field: string | undefined,
): Promise<void> {
  if (field === undefined) return;
  const { rows } = await client.query<{ known: boolean }>(`select ${KNOWN[migration]} as known`);
  if (!rows[0]?.known)
    throw new ImportInputError(
      field,
      "this database is older than the field. Update Weft, then import the row again",
    );
}

export class ImportVersionError extends Error {
  readonly version: unknown;
  readonly detail: string;
  /** Set by a batch. */
  readonly row?: ImportRowPlace;

  constructor(version: unknown, detail: string, row?: ImportRowPlace) {
    super(placed(`unsupported import version (${String(version)}): ${detail}`, row));
    this.name = "ImportVersionError";
    this.version = version;
    this.detail = detail;
    if (row) this.row = row;
  }
}

export class ImportSessionError extends Error {
  readonly reason: "refused" | "closed" | "already_open";
  /** Set by a batch. */
  readonly row?: ImportRowPlace;

  constructor(reason: ImportSessionError["reason"], row?: ImportRowPlace) {
    const messages: Record<ImportSessionError["reason"], string> = {
      refused: "the import session authorization is invalid for this company",
      closed: "the import session is closed, revoked or expired",
      already_open: "another import session is already open for this company",
    };
    super(placed(messages[reason], row));
    this.name = "ImportSessionError";
    this.reason = reason;
    if (row) this.row = row;
  }
}

export function validateImportSource(value: unknown): string {
  if (typeof value !== "string" || !IMPORT_SOURCE_PATTERN.test(value)) {
    throw new ImportInputError("source", "must match ^[a-z][a-z0-9_.-]{0,63}$");
  }
  return value;
}

export function validateImportAdapterKind(value: unknown): string {
  if (typeof value !== "string" || !IMPORT_ADAPTER_KIND_PATTERN.test(value)) {
    throw new ImportInputError("adapterKind", "must match ^[a-z][a-z0-9_.-]{0,63}$");
  }
  return value;
}

export function validateSessionBatchKey(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > 120 ||
    CONTROL_CHARS.test(value)
  ) {
    throw new ImportInputError(
      "batchKey",
      "must be a non-empty string up to 120 chars without control characters",
    );
  }
  return value;
}

export function validateImportVersion(
  value: unknown,
  bounds: { min?: number; max?: number } = {},
): number {
  const min = bounds.min ?? 1;
  const max = bounds.max ?? MAX_ACTION_VERSION;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new ImportVersionError(value, `expected integer between ${min} and ${max}`);
  }
  return value;
}

export function validateImportUuid(value: unknown, field: string): string {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    throw new ImportInputError(field, "must be a valid uuid");
  }
  return value.toLowerCase();
}

export function assertImportTargetAllowed(targetKind: unknown): string {
  if (typeof targetKind !== "string") {
    throw new ImportInputError("targetKind", "must be a string");
  }
  const normalized = targetKind.trim().toLowerCase();
  if (normalized.startsWith("weft_auth.") || FORBIDDEN_IMPORT_TARGETS.has(normalized)) {
    throw new ImportInputError("targetKind", "generic writes to authentication tables are refused");
  }
  if (!IMPORT_TARGET_PATTERN.test(normalized)) {
    throw new ImportInputError("targetKind", "must match ^[a-z][a-z0-9_]{0,59}$");
  }
  return normalized;
}

export function generateImportToken(): string {
  return randomBytes(IMPORT_SESSION_DEFAULTS.tokenBytes).toString("base64url");
}

export function normalizeImportToken(value: unknown): string {
  if (typeof value !== "string" || !TOKEN_PATTERN.test(value)) {
    throw new ImportInputError("token", "malformed import session token");
  }
  return value;
}

export function hashImportToken(token: string): Buffer {
  return createHash("sha256").update(normalizeImportToken(token), "utf8").digest();
}

function mapSessionError(error: unknown): never {
  if (error instanceof ActionDeniedError) {
    throw new ImportSessionError("refused");
  }
  const cause = error instanceof ActionFailedError ? error.cause : error;
  const pgError = cause as { code?: string; message?: string; constraint?: string } | null;
  if (pgError?.code === "23505" && pgError.constraint === "import_sessions_one_open") {
    throw new ImportSessionError("already_open");
  }
  if (pgError?.code === "42501") {
    if (pgError.message?.includes("import_session_closed")) {
      throw new ImportSessionError("closed");
    }
    throw new ImportSessionError("refused");
  }
  throw error;
}

/**
 * Opens an isolated, single-company, time-limited import session as a proven
 * owner with completed second factor on weft_business. An expired open session
 * is automatically closed as aborted; an active open session is refused.
 */
export async function openImportSession(
  pool: pg.Pool,
  companyId: string,
  person: PersonActor,
  options: OpenImportSessionOptions,
): Promise<OpenedImportSession> {
  const source = validateImportSource(options.source);
  const adapterKind = validateImportAdapterKind(options.adapterKind);
  const batchKey = validateSessionBatchKey(options.batchKey);
  const adapterVersion = validateImportVersion(options.adapterVersion ?? IMPORT_ADAPTER_VERSION, {
    min: 1,
    max: IMPORT_ADAPTER_VERSION,
  });
  const validMinutes = options.validMinutes ?? IMPORT_SESSION_DEFAULTS.validMinutes;
  if (
    typeof validMinutes !== "number" ||
    !Number.isSafeInteger(validMinutes) ||
    validMinutes < IMPORT_SESSION_DEFAULTS.minMinutes ||
    validMinutes > IMPORT_SESSION_DEFAULTS.maxMinutes
  ) {
    throw new ImportInputError(
      "validMinutes",
      `must be between ${IMPORT_SESSION_DEFAULTS.minMinutes} and ${IMPORT_SESSION_DEFAULTS.maxMinutes}`,
    );
  }

  const sessionId = randomUUID();
  const token = generateImportToken();
  const tokenHash = hashImportToken(token);

  try {
    const expiresAt = await performAction<string>(pool, {
      companyId,
      actor: person,
      via: "cli",
      action: IMPORT_SESSION_OPENED_REF,
      target: { kind: "company", id: companyId },
      input: {
        sessionId,
        source,
        adapterKind,
        adapterVersion,
        batchKey,
        tokenHash,
        validMinutes,
      } satisfies ImportSessionOpenInput,
    });
    return { sessionId, token, source, adapterKind, adapterVersion, batchKey, expiresAt };
  } catch (error) {
    mapSessionError(error);
  }
}

/** Closes an open import session as "completed" or "aborted" using its token. */
export async function closeImportSession(
  pool: pg.Pool,
  companyId: string,
  person: PersonActor,
  session: Pick<ImportSessionCredentials, "sessionId" | "token">,
  state: ImportSessionCloseState,
): Promise<{ closedAt: string }> {
  const sessionId = validateImportUuid(session.sessionId, "sessionId");
  const tokenHash = hashImportToken(session.token);
  if (state !== "completed" && state !== "aborted") {
    throw new ImportInputError("state", "must be 'completed' or 'aborted'");
  }
  try {
    const closedAt = await performAction<string>(pool, {
      companyId,
      actor: person,
      via: "cli",
      action: IMPORT_SESSION_CLOSED_REF,
      target: { kind: "company", id: companyId },
      input: { sessionId, tokenHash, state } satisfies ImportSessionCloseInput,
    });
    return { closedAt };
  } catch (error) {
    mapSessionError(error);
  }
}

/**
 * Revokes an open import session without requiring the session token.
 * Reserved to a proven company owner with completed second factor.
 */
export async function revokeImportSession(
  pool: pg.Pool,
  companyId: string,
  person: PersonActor,
  sessionId: string,
): Promise<{ revokedAt: string }> {
  const id = validateImportUuid(sessionId, "sessionId");
  try {
    const revokedAt = await performAction<string>(pool, {
      companyId,
      actor: person,
      via: "cli",
      action: IMPORT_SESSION_REVOKED_REF,
      target: { kind: "company", id: companyId },
      input: { sessionId: id } satisfies ImportSessionRevokeInput,
    });
    return { revokedAt };
  } catch (error) {
    mapSessionError(error);
  }
}

/** Reads the status and receipt counts of an import session as a proven owner. */
export async function readImportSession(
  pool: pg.Pool,
  companyId: string,
  person: PersonActor,
  session: Pick<ImportSessionCredentials, "sessionId" | "token">,
): Promise<ImportSessionSummary> {
  const sessionId = validateImportUuid(session.sessionId, "sessionId");
  const tokenHash = hashImportToken(session.token);
  try {
    return await asViewer(pool, companyId, person, async (client) => {
      const result = await client.query<{ summary: ImportSessionSummary }>(
        "select weft.import_session_read($1, $2) as summary",
        [sessionId, tokenHash],
      );
      const summary = result.rows[0]?.summary;
      if (!summary) throw new ImportSessionError("refused");
      return summary;
    });
  } catch (error) {
    mapSessionError(error);
  }
}
