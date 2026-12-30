// SPDX-License-Identifier: AGPL-3.0-only
// Persistent import receipt ledger, deterministic fingerprinting, resume point
// tracking, and the demonstrative versioned contact import adapter (slice S60).
//
// All database calls run on weft_business as a proven owner with completed
// second factor. On updates to an unmodified imported contact, email and phone
// channels are replaced (matching single-value legacy CRM semantics). Unchanged
// replays return "skipped" with zero audit facts; conflicts record a distinct
// core.contact.import_conflict@1 fact instead of core.contact.imported@1.
import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import type { PersonActor } from "../actions.ts";
import { ActionDeniedError, ActionFailedError } from "../audit.ts";
import {
  asViewer,
  type ContactKind,
  type ContactSource,
  isContactKind,
  isContactSource,
  normalizeContactEmail,
  normalizeContactName,
  normalizeContactPhone,
} from "../contacts.ts";
import { holdConnection, onHeldConnection } from "../context.ts";
import {
  CONTACT_IMPORT_CONFLICT_REF,
  CONTACT_IMPORTED_REF,
  performAction,
} from "../core-actions.ts";
import { duplicateNameKey } from "../duplicates.ts";
import {
  assertImportTargetAllowed,
  hashImportToken,
  ImportInputError,
  type ImportOutcomeCounts,
  type ImportRowPlace,
  type ImportSessionCredentials,
  ImportSessionError,
  ImportVersionError,
  readImportSession,
  validateImportSource,
  validateImportUuid,
  validateImportVersion,
} from "./session.ts";

export const IMPORT_OUTCOMES = Object.freeze([
  "applied",
  "updated",
  "skipped",
  "conflict",
  "excluded",
] as const);
export type ImportOutcome = (typeof IMPORT_OUTCOMES)[number];

export const IMPORT_TABLE_PATTERN = /^[a-z][a-z0-9_.-]{0,119}$/;
const HEX_SHA256 = /^[0-9a-f]{64}$/i;
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject control characters in import keys.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

export interface ImportReceiptValidationInput {
  readonly source: string;
  readonly sourceTable: string;
  readonly sourceKey: string;
  readonly transformVersion: number;
  readonly fingerprint: Buffer | string;
  readonly targetKind: string;
  readonly outcome: ImportOutcome;
  readonly batchKey?: string | null;
}

export interface ValidatedImportReceipt {
  readonly source: string;
  readonly sourceTable: string;
  readonly sourceKey: string;
  readonly transformVersion: number;
  readonly fingerprint: Buffer;
  readonly fingerprintHex: string;
  readonly targetKind: string;
  readonly outcome: ImportOutcome;
  readonly batchKey: string | null;
}

export interface ImportReceipt {
  readonly id: string;
  readonly sessionId: string;
  readonly source: string;
  readonly sourceTable: string;
  readonly sourceKey: string;
  readonly transformVersion: number;
  readonly fingerprintHex: string;
  readonly targetKind: string;
  readonly targetId: string;
  readonly outcome: ImportOutcome;
  readonly batchKey: string | null;
  readonly lastFactId: string | null;
  readonly originalAuthor: string | null;
  readonly originalCreatedAt: string | null;
  readonly firstImportedAt: string;
  readonly updatedAt: string;
  readonly targetChanged?: boolean;
}

export interface ImportResumePoint {
  readonly source: string;
  readonly lastReceipt: {
    readonly id: string;
    readonly sourceTable: string;
    readonly sourceKey: string;
    readonly transformVersion: number;
    readonly targetKind: string;
    readonly targetId: string;
    readonly outcome: ImportOutcome;
    readonly batchKey: string | null;
    readonly updatedAt: string;
  } | null;
  readonly counts: ImportOutcomeCounts;
}

interface ContactRow {
  readonly sourceTable: string;
  readonly sourceKey: string;
  readonly transformVersion?: number;
  readonly batchKey?: string | null;
  readonly targetId?: string;
  readonly kind: ContactKind;
  readonly name: string;
  readonly source?: ContactSource | null;
  readonly address?: string | null;
  readonly siteId: string;
  readonly assigneeId: string;
  readonly createdAt?: string | null;
  readonly email?: string | null;
  readonly statusId?: string;
  readonly phone?: string | null;
}

/**
 * Who added the contact in the older system. When that system does not say it, the package declares
 * it: a row that has neither the person nor the declaration is refused.
 */
export type ImportContactRecord = ContactRow &
  (
    | { readonly createdById: string; readonly authorNotRecorded?: never }
    | { readonly createdById?: never; readonly authorNotRecorded: true }
  );

export interface ImportContactActionInput {
  readonly sessionId: string;
  readonly tokenHash: Buffer;
  readonly sourceTable: string;
  readonly sourceKey: string;
  readonly transformVersion: number;
  readonly fingerprint: Buffer;
  readonly batchKey: string;
  readonly targetId: string;
  readonly kind: ContactKind;
  readonly name: string;
  readonly source: ContactSource | null;
  readonly address: string | null;
  readonly siteId: string;
  readonly assigneeId: string;
  /** Null when the package declares that nobody recorded it. */
  readonly createdById: string | null;
  readonly createdAt: string | null;
  readonly email: string | null;
  readonly statusId: string | null;
  readonly phone: string | null;
}

export interface ImportContactConflictInput {
  readonly sessionId: string;
  readonly tokenHash: Buffer;
  readonly sourceTable: string;
  readonly sourceKey: string;
  readonly batchKey: string;
}

export interface ImportContactResult {
  readonly outcome: "applied" | "updated" | "skipped" | "conflict";
  readonly sourceKey: string;
  readonly targetId: string;
  readonly receiptId: string;
}

export interface ImportBatchResult {
  readonly results: readonly ImportContactResult[];
  readonly counts: {
    readonly applied: number;
    readonly updated: number;
    readonly skipped: number;
    readonly conflict: number;
  };
}

function canonicalValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return value.map((item) => canonicalValue(item));
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return value.toString("hex");
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => [k, canonicalValue(v)] as const);
    return Object.fromEntries(entries);
  }
  return value;
}

/** Deterministic SHA-256 fingerprint (32 bytes) of a normalized source record. */
export function fingerprintImportRecord(payload: unknown): Buffer {
  const canonical = JSON.stringify(canonicalValue(payload));
  if (canonical === undefined) {
    throw new ImportInputError("fingerprint", "payload is not JSON-serializable");
  }
  return createHash("sha256").update(canonical, "utf8").digest();
}

export function normalizeImportFingerprint(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) {
    if (value.length !== 32) {
      throw new ImportInputError("fingerprint", "must be 32 bytes (SHA-256)");
    }
    return Buffer.from(value);
  }
  if (typeof value === "string" && HEX_SHA256.test(value)) {
    return Buffer.from(value.toLowerCase(), "hex");
  }
  throw new ImportInputError("fingerprint", "must be a 32-byte Buffer or 64-character hex string");
}

export function validateSourceTable(value: unknown): string {
  if (typeof value !== "string" || !IMPORT_TABLE_PATTERN.test(value)) {
    throw new ImportInputError("sourceTable", "must match ^[a-z][a-z0-9_.-]{0,119}$");
  }
  return value;
}

export function validateSourceKey(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > 255 ||
    CONTROL_CHARS.test(value)
  ) {
    throw new ImportInputError(
      "sourceKey",
      "must be a non-empty string up to 255 chars without control characters",
    );
  }
  return value;
}

/** Who a row is about, as the row says it. */
export interface ImportedPerson {
  readonly name?: unknown;
  readonly email?: unknown;
  readonly phone?: unknown;
}

/** A local part, an @ and a domain with a dot whose last label is of letters, or an IDN in ASCII. */
const EMAIL_INSIDE =
  /[\p{L}\p{M}\p{N}!#$%&'*+/=?^_`{|}~."-]@[\p{L}\p{N}](?:[\p{L}\p{M}\p{N}_-]*\.[\p{L}\p{N}])*[\p{L}\p{M}\p{N}_-]*\.(?:\p{L}[\p{L}\p{M}]+|xn--[a-z0-9-]+)(?![\p{L}\p{M}\p{N}])/iu;

/**
 * The digits of a number, without the 00 that stands for a leading +, or null when there are none.
 * A short number counts too: unlike duplicatePhoneKey(), this compares a key only with the number
 * of its own row.
 */
function numberKey(value: unknown): string | null {
  if (typeof value !== "string" || value.includes("@")) return null;
  const digits = value.normalize("NFKC").replace(/[^0-9]/g, "");
  if (digits === "") return null;
  return digits.length > 2 && digits.startsWith("00") ? digits.slice(2) : digits;
}

/**
 * The source key of a row to write. The key stays after the person is erased, so it cannot be an
 * address, or the number or the name of the person of the row. Names are compared as the duplicate
 * checks do, and numbers by their digits. The error does not repeat the key. To look up a receipt
 * that is already there, validateSourceKey() is enough.
 */
export function writtenSourceKey(value: unknown, person: ImportedPerson = {}): string {
  const key = validateSourceKey(value);
  const refuse = (what: string): never => {
    throw new ImportInputError(
      "sourceKey",
      `${what}. The key stays after the person is erased: use the ID of the row in the older system`,
    );
  };
  const text = key.normalize("NFKC");
  const email = normalizeContactEmail(person.email);
  if (
    EMAIL_INSIDE.test(text) ||
    (email && (normalizeContactEmail(key) === email || text.toLowerCase().includes(email)))
  )
    refuse("contains an email address");
  // A key with letters is a code, whatever its digits are.
  const phone = /\p{L}/u.test(text) ? null : numberKey(key);
  if (phone !== null && phone === numberKey(person.phone)) refuse("is the phone number of the row");
  const name = duplicateNameKey(key);
  if (name !== null && name === duplicateNameKey(person.name)) refuse("is the name of the row");
  return key;
}

export function validateBatchKey(value: unknown): string | null {
  if (value === undefined || value === null) return null;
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

export function validateImportReceipt(input: ImportReceiptValidationInput): ValidatedImportReceipt {
  const source = validateImportSource(input.source);
  const sourceTable = validateSourceTable(input.sourceTable);
  const sourceKey = validateSourceKey(input.sourceKey);
  const transformVersion = validateImportVersion(input.transformVersion);
  const fingerprint = normalizeImportFingerprint(input.fingerprint);
  const targetKind = assertImportTargetAllowed(input.targetKind);
  if (!IMPORT_OUTCOMES.includes(input.outcome)) {
    throw new ImportInputError("outcome", `must be one of ${IMPORT_OUTCOMES.join(", ")}`);
  }
  const batchKey = validateBatchKey(input.batchKey);
  return {
    source,
    sourceTable,
    sourceKey,
    transformVersion,
    fingerprint,
    fingerprintHex: fingerprint.toString("hex"),
    targetKind,
    outcome: input.outcome,
    batchKey,
  };
}

function mapImportError(error: unknown): never {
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
  if (pgError?.code === "22023") {
    if (pgError.message?.includes("import_version_downgrade")) {
      throw new ImportVersionError("downgrade", "transform version cannot decrease");
    }
    if (pgError.message === "import_invalid_status")
      throw new ImportInputError("statusId", "unknown contact status");
    throw new ImportInputError("record", pgError.message ?? "invalid import data");
  }
  throw error;
}

/** Looks up an existing import receipt by (sourceTable, sourceKey) as a proven owner. */
export async function readImportReceipt(
  pool: pg.Pool,
  companyId: string,
  person: PersonActor,
  session: Pick<ImportSessionCredentials, "sessionId" | "token">,
  sourceTable: string,
  sourceKey: string,
): Promise<ImportReceipt | null> {
  const sessionId = validateImportUuid(session.sessionId, "sessionId");
  const tokenHash = hashImportToken(session.token);
  const table = validateSourceTable(sourceTable);
  const key = validateSourceKey(sourceKey);
  try {
    return await asViewer(pool, companyId, person, async (client) => {
      const result = await client.query<{ receipt: ImportReceipt | null }>(
        "select weft.import_receipt_lookup($1, $2, $3, $4) as receipt",
        [sessionId, tokenHash, table, key],
      );
      return result.rows[0]?.receipt ?? null;
    });
  } catch (error) {
    mapImportError(error);
  }
}

/** Returns the last committed receipt and aggregate counts for resuming an import. */
export async function readImportResumePoint(
  pool: pg.Pool,
  companyId: string,
  person: PersonActor,
  session: Pick<ImportSessionCredentials, "sessionId" | "token">,
  sourceTable?: string | null,
): Promise<ImportResumePoint> {
  const sessionId = validateImportUuid(session.sessionId, "sessionId");
  const tokenHash = hashImportToken(session.token);
  const table = sourceTable == null ? null : validateSourceTable(sourceTable);
  try {
    return await asViewer(pool, companyId, person, async (client) => {
      const result = await client.query<{ resume: ImportResumePoint }>(
        "select weft.import_resume_point($1, $2, $3) as resume",
        [sessionId, tokenHash, table],
      );
      const resume = result.rows[0]?.resume;
      if (!resume) throw new ImportSessionError("refused");
      return resume;
    });
  } catch (error) {
    mapImportError(error);
  }
}

/** Lists persisted import receipts for verification and reconciliation. */
export async function listImportReceipts(
  pool: pg.Pool,
  companyId: string,
  person: PersonActor,
  session: Pick<ImportSessionCredentials, "sessionId" | "token">,
  options: { sourceTable?: string | null; after?: string | null; limit?: number } = {},
): Promise<{ rows: readonly ImportReceipt[]; next: string | null }> {
  const sessionId = validateImportUuid(session.sessionId, "sessionId");
  const tokenHash = hashImportToken(session.token);
  const table = options.sourceTable == null ? null : validateSourceTable(options.sourceTable);
  const after = options.after == null ? null : validateImportUuid(options.after, "after");
  const limit = options.limit ?? 50;
  try {
    return await asViewer(pool, companyId, person, async (client) => {
      const result = await client.query<{
        page: { rows: readonly ImportReceipt[]; next: string | null };
      }>("select weft.import_receipts_list($1, $2, $3, $4, $5) as page", [
        sessionId,
        tokenHash,
        table,
        after,
        limit,
      ]);
      return result.rows[0]?.page ?? { rows: [], next: null };
    });
  } catch (error) {
    mapImportError(error);
  }
}

function normalizeAddress(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw new ImportInputError("address", "must be a string");
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > 500 || CONTROL_CHARS.test(trimmed)) {
    throw new ImportInputError("address", "invalid length or control characters");
  }
  return trimmed;
}

function normalizeCreatedAt(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw new ImportInputError("createdAt", "must be an ISO string");
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) throw new ImportInputError("createdAt", "invalid timestamp");
  return new Date(parsed).toISOString();
}

/**
 * Hold the key from the receipt lookup through the audited write, including
 * across processes. Keep the same backend across separate proof transactions.
 * A failed unlock makes holdConnection discard the connection.
 */
export async function serializeImport<T>(
  pool: pg.Pool,
  key: string,
  work: () => Promise<T>,
): Promise<T> {
  const held = await holdConnection(pool);
  try {
    await held.client.query("select pg_advisory_lock(hashtextextended($1,0))", [key]);
    try {
      return await onHeldConnection(pool, held, held.signal, work);
    } finally {
      await held.client.query("select pg_advisory_unlock(hashtextextended($1,0))", [key]);
    }
  } finally {
    await held.release();
  }
}

/**
 * Demonstrative versioned contact import adapter (lives in map.ts).
 *
 * Writes a contact and its persistent import receipt in one atomic transaction
 * on weft_business as a proven owner with second factor, without emitting
 * outgoing events, plugin dispatches, notifications, emails, push queue rows,
 * or jobs. Replaying the same (sourceTable, sourceKey) with the same
 * fingerprint and transformVersion performs zero writes and leaves no audit
 * fact. Conflicts record a distinct core.contact.import_conflict@1 fact once.
 */
export async function importContact(
  pool: pg.Pool,
  companyId: string,
  person: PersonActor,
  session: ImportSessionCredentials,
  record: ImportContactRecord,
): Promise<ImportContactResult> {
  const sessionId = validateImportUuid(session.sessionId, "sessionId");
  const tokenHash = hashImportToken(session.token);
  const sourceTable = validateSourceTable(record.sourceTable);
  const sourceKey = writtenSourceKey(record.sourceKey, record);
  const transformVersion = validateImportVersion(record.transformVersion ?? 1);
  const batchKey = validateBatchKey(record.batchKey ?? session.batchKey);
  if (batchKey === null) throw new ImportInputError("batchKey", "batch key is required");

  if (!isContactKind(record.kind)) {
    throw new ImportInputError("kind", "must be 'person' or 'company'");
  }
  const name = normalizeContactName(record.name);
  if (name === null) throw new ImportInputError("name", "invalid contact name");

  const source = record.source ?? null;
  if (source !== null && !isContactSource(source)) {
    throw new ImportInputError("source", "unknown contact source");
  }
  const address = normalizeAddress(record.address);
  const siteId = validateImportUuid(record.siteId, "siteId");
  const assigneeId = validateImportUuid(record.assigneeId, "assigneeId");
  // A package is data: it can hold what its type refuses.
  const declared: unknown = record.authorNotRecorded;
  const createdById =
    declared === true && record.createdById === undefined
      ? null
      : validateImportUuid(record.createdById, "createdById");
  const createdAt = normalizeCreatedAt(record.createdAt);

  const email =
    record.email === undefined || record.email === null || record.email === ""
      ? null
      : normalizeContactEmail(record.email);
  if (record.email && email === null) {
    throw new ImportInputError("email", "invalid email address");
  }
  const phone =
    record.phone === undefined || record.phone === null || record.phone === ""
      ? null
      : normalizeContactPhone(record.phone);
  if (record.phone && phone === null) {
    throw new ImportInputError("phone", "invalid phone number");
  }

  const statusId =
    record.statusId === undefined ? null : validateImportUuid(record.statusId, "statusId");
  const fingerprint = fingerprintImportRecord({
    ...(statusId === null ? {} : { statusId }),
    kind: record.kind,
    name,
    source,
    address,
    siteId,
    assigneeId,
    ...(createdById === null ? { authorNotRecorded: true } : { createdById }),
    createdAt,
    email,
    phone,
  });
  const fingerprintHex = fingerprint.toString("hex");

  const verifyOpenSession = async (): Promise<void> => {
    const summary = await readImportSession(pool, companyId, person, session);
    if (summary.state !== "open" || Date.parse(summary.expiresAt) <= Date.now()) {
      throw new ImportSessionError("closed");
    }
    if (summary.adapterKind !== "contacts" || summary.batchKey !== batchKey) {
      throw new ImportSessionError("refused");
    }
  };

  const recordConflict = async (targetId: string): Promise<ImportContactResult> => {
    try {
      const result = await performAction<{
        outcome: "conflict";
        targetId: string;
        receiptId: string;
      }>(pool, {
        companyId,
        actor: person,
        via: "cli",
        action: CONTACT_IMPORT_CONFLICT_REF,
        target: { kind: "contact", id: targetId },
        input: {
          sessionId,
          tokenHash,
          sourceTable,
          sourceKey,
          batchKey,
        } satisfies ImportContactConflictInput,
      });
      return {
        outcome: "conflict",
        sourceKey,
        targetId: result.targetId,
        receiptId: result.receiptId,
      };
    } catch (error) {
      const cause = error instanceof ActionFailedError ? error.cause : error;
      const pgError = cause as { code?: string } | null;
      if (pgError?.code === "P0006") {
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
            outcome: "conflict",
            sourceKey,
            targetId: latest.targetId,
            receiptId: latest.id,
          };
        }
      }
      mapImportError(error);
    }
  };

  const lockKey = `weft.import:${companyId.toLowerCase()}:${sourceTable}:${sourceKey}`;
  return serializeImport(pool, lockKey, async () => {
    // Preflight check: verify unchanged replay (zero audit fact), already-recorded
    // conflict (no duplicate conflict fact), or interactive conflict (distinct
    // core.contact.import_conflict@1 fact).
    const existing = await readImportReceipt(
      pool,
      companyId,
      person,
      session,
      sourceTable,
      sourceKey,
    );
    if (existing !== null) {
      if (transformVersion < existing.transformVersion) {
        throw new ImportVersionError(transformVersion, "transform version cannot decrease");
      }
      if (
        existing.fingerprintHex === fingerprintHex &&
        existing.transformVersion === transformVersion &&
        (existing.outcome === "applied" || existing.outcome === "updated")
      ) {
        await verifyOpenSession();
        return {
          outcome: "skipped",
          sourceKey,
          targetId: existing.targetId,
          receiptId: existing.id,
        };
      }
    }
    // Only now: an older version ignored this field, and the same row has its answer above.
    if (declared !== undefined && createdById !== null) {
      throw new ImportInputError("authorNotRecorded", "must be true, in place of createdById");
    }
    if (existing !== null) {
      if (existing.targetChanged) {
        if (existing.outcome === "conflict") {
          await verifyOpenSession();
          return {
            outcome: "conflict",
            sourceKey,
            targetId: existing.targetId,
            receiptId: existing.id,
          };
        }
        return recordConflict(existing.targetId);
      }
    }

    const targetId =
      existing?.targetId ??
      (record.targetId !== undefined
        ? validateImportUuid(record.targetId, "targetId")
        : randomUUID());

    try {
      const result = await performAction<{
        outcome: "applied" | "updated";
        targetId: string;
        receiptId: string;
      }>(pool, {
        companyId,
        actor: person,
        via: "cli",
        action: CONTACT_IMPORTED_REF,
        target: { kind: "contact", id: targetId },
        input: {
          sessionId,
          tokenHash,
          sourceTable,
          sourceKey,
          transformVersion,
          fingerprint,
          batchKey,
          targetId,
          kind: record.kind,
          name,
          source,
          address,
          siteId,
          assigneeId,
          createdById,
          createdAt,
          email,
          phone,
          statusId,
        } satisfies ImportContactActionInput,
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
      if (pgError?.code === "P0004") {
        const latest = await readImportReceipt(
          pool,
          companyId,
          person,
          session,
          sourceTable,
          sourceKey,
        );
        if (latest?.outcome === "conflict") {
          return {
            outcome: "conflict",
            sourceKey,
            targetId: latest.targetId,
            receiptId: latest.id,
          };
        }
        return recordConflict(latest?.targetId ?? targetId);
      }
      if (pgError?.code === "P0006") {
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
            outcome: "conflict",
            sourceKey,
            targetId: latest.targetId,
            receiptId: latest.id,
          };
        }
      }
      if (pgError?.code === "P0005") {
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
      mapImportError(error);
    }
  });
}

/** The same refusal with the place of the row. It never repeats a value of the row. */
function refusedRow(error: unknown, table: unknown, position: number): unknown {
  const row: ImportRowPlace =
    typeof table === "string" && IMPORT_TABLE_PATTERN.test(table)
      ? { sourceTable: table, position }
      : { position };
  if (error instanceof ImportInputError)
    return new ImportInputError(error.field, error.detail, row);
  if (error instanceof ImportSessionError) return new ImportSessionError(error.reason, row);
  if (error instanceof ImportVersionError) {
    const version = typeof error.version === "number" ? error.version : "invalid";
    return new ImportVersionError(version, error.detail, row);
  }
  return error;
}

/**
 * Imports a batch of contacts one at a time, each in its own transaction. A refused row stops the
 * batch with an error that says its table and its place: the rows before it stay imported, and
 * those after it are not tried.
 */
export async function importContactBatch(
  pool: pg.Pool,
  companyId: string,
  person: PersonActor,
  session: ImportSessionCredentials,
  records: readonly ImportContactRecord[],
  options: { batchKey?: string | null; stopOnConflict?: boolean } = {},
): Promise<ImportBatchResult> {
  const defaultBatchKey = validateBatchKey(options.batchKey ?? session.batchKey);
  const results: ImportContactResult[] = [];
  let applied = 0;
  let updated = 0;
  let skipped = 0;
  let conflict = 0;

  for (const [index, record] of records.entries()) {
    const item = await importContact(pool, companyId, person, session, {
      ...record,
      batchKey: record.batchKey ?? defaultBatchKey,
    }).catch((error: unknown) => {
      throw refusedRow(error, record.sourceTable, index + 1);
    });
    results.push(item);
    if (item.outcome === "applied") applied++;
    else if (item.outcome === "updated") updated++;
    else if (item.outcome === "skipped") skipped++;
    else if (item.outcome === "conflict") {
      conflict++;
      if (options.stopOnConflict) break;
    }
  }

  return {
    results,
    counts: { applied, updated, skipped, conflict },
  };
}
