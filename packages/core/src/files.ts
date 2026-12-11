// SPDX-License-Identifier: AGPL-3.0-only
// Files on a contact (slice S23). The bytes live on disk under a path made
// from the company id and the sha256, never from the name the person typed.
// A download needs a person who can read the contact and a link that is still
// live: the link is not a bearer token. The raw token is returned once, to
// the caller, and is never written into an action, a fact or a log line.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { constants, statSync } from "node:fs";
import {
  copyFile,
  type FileHandle,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  unlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { ActionDeniedError, ActionFailedError } from "./audit.ts";
import { withCompany } from "./context.ts";
import { performAction } from "./core-actions.ts";
import { assertDiskAdmits, DiskCapReachedError } from "./disk.ts";
import {
  cleanFileName,
  FILE_LIMITS,
  FILE_MEDIA_TYPES,
  FileInputError,
  type FileMediaType,
  type FileProblem,
  mediaTypeOf,
} from "./file-limits.ts";
import {
  FILE_ADDED,
  FILE_ADDED_REF,
  FILE_CAPABILITY_CREATED_REF,
  FILE_CAPABILITY_REVOKED_REF,
  FILE_REMOVED_REF,
  FILE_RESTORED_REF,
} from "./files-actions.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const BOUNDARY =
  /boundary=(?:"([A-Za-z0-9'()+_,\-./:=?]{1,70})"|([A-Za-z0-9'()+_,\-./:=?]{1,70}))/i;
const TEMP_MAX_AGE_MS = 60 * 60 * 1000;
const MANAGED_ROOT = "/var/lib/weft/files";
const DUMMY_HASH = createHash("sha256").update("weft-file-capability-dummy", "utf8").digest();

/** The bytes could not be stored or removed. The message names no path. */
export class FileStoreError extends Error {
  constructor() {
    super("the file could not be stored");
    this.name = "FileStoreError";
  }
}

export interface StoredUpload {
  readonly tempPath: string;
  readonly sha256: Buffer;
  readonly byteSize: number;
  readonly mediaType: FileMediaType;
  readonly displayName: string;
}

export interface ContactFileRow {
  readonly id: string;
  readonly byteSize: number;
  readonly mediaType: string;
  readonly displayName: string;
  readonly addedAt: Date;
}

export interface ContactFileCapabilityRow {
  readonly id: string;
  readonly fileId: string;
  readonly expiresAt: Date;
}

export interface OpenedFile {
  readonly body: ReadableStream<Uint8Array>;
  readonly byteSize: number;
  readonly mediaType: FileMediaType;
  readonly displayName: string;
}

/** An absolute root with no ".." segment. A bad root is a store error, and the message names no path. */
export function assertFileRoot(root: string): string {
  if (typeof root !== "string" || !path.isAbsolute(root)) throw new FileStoreError();
  if (root.split(/[\\/]+/).includes("..")) throw new FileStoreError();
  return path.resolve(root);
}

/**
 * Where bytes go when WEFT_FILE_ROOT is unset: the managed directory when it
 * exists, otherwise a directory under the system temp. Tests pass a root.
 */
export function fileRoot(): string {
  const configured = process.env.WEFT_FILE_ROOT;
  if (configured !== undefined && configured !== "") return assertFileRoot(configured);
  try {
    // A missing managed directory is the ordinary case on a developer machine.
    if (statSync(MANAGED_ROOT).isDirectory()) return assertFileRoot(MANAGED_ROOT);
  } catch {
    // The directory is absent or unreadable.
  }
  return assertFileRoot(path.join(tmpdir(), "weft-files"));
}

/** `{root}/{company}/{sha256}`. The name the person typed is not a path segment. */
export function fileObjectPath(root: string, companyId: string, sha256: Buffer): string {
  const base = assertFileRoot(root);
  const company = companyId.toLowerCase();
  if (!UUID.test(company)) throw new FileStoreError();
  const hex = sha256.toString("hex");
  if (!SHA256_HEX.test(hex)) throw new FileStoreError();
  const dest = path.resolve(base, company, hex);
  const prefix = base.endsWith(path.sep) ? base : base + path.sep;
  if (!dest.startsWith(prefix)) throw new FileStoreError();
  return dest;
}

function requireUuid(value: string): string | null {
  if (typeof value !== "string" || !UUID.test(value)) return null;
  return value.toLowerCase();
}

function asBuffer(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === "string" && value.startsWith("\\x"))
    return Buffer.from(value.slice(2), "hex");
  return Buffer.alloc(0);
}

function asCount(value: unknown): number {
  const number =
    typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(number)) throw new FileInputError("malformed");
  return number;
}

/** SHA-256 of the token string, not of the decoded bytes. A token that is not 43 base64url characters hashes as the dummy. */
export function capabilityTokenHash(token: string): Buffer {
  if (typeof token !== "string" || !TOKEN.test(token)) return DUMMY_HASH;
  return createHash("sha256").update(token, "utf8").digest();
}

export function newCapabilityToken(): { token: string; hash: Buffer } {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: createHash("sha256").update(token, "utf8").digest() };
}

const HASH_SLOTS = 20;

/** Compares every slot. Both digests are read before the match is kept. A dummy never matches. */
function matchCapabilityHash(stored: readonly Buffer[], presented: Buffer): number {
  const right = presented.length === 32 ? presented : DUMMY_HASH;
  let matched = -1;
  for (let slot = 0; slot < HASH_SLOTS; slot += 1) {
    const raw = stored[slot];
    const left = raw !== undefined && raw.length === 32 ? raw : DUMMY_HASH;
    const equal = timingSafeEqual(left, right);
    const dummy = timingSafeEqual(left, DUMMY_HASH);
    if (equal && !dummy && matched < 0) matched = slot;
  }
  return matched;
}

function storeFailure(error: unknown): never {
  if (
    error instanceof FileInputError ||
    error instanceof FileStoreError ||
    error instanceof DiskCapReachedError ||
    error instanceof ActionDeniedError
  ) {
    throw error;
  }
  const code = (error as NodeJS.ErrnoException).code;
  if (typeof code === "string" && /^E[A-Z0-9]+$/.test(code)) throw new FileStoreError();
  throw error;
}

function sqlError(error: unknown): { code?: string; message: string } {
  if (typeof error !== "object" || error === null) return { message: "" };
  const row = error as { code?: unknown; message?: unknown };
  const message = typeof row.message === "string" ? row.message : "";
  return typeof row.code === "string" ? { code: row.code, message } : { message };
}

function fileRefusal(action: string, error: unknown): never {
  if (
    error instanceof ActionDeniedError ||
    error instanceof FileInputError ||
    error instanceof DiskCapReachedError ||
    error instanceof FileStoreError
  ) {
    throw error;
  }
  const cause = error instanceof ActionFailedError ? error.cause : error;
  if (cause instanceof ActionDeniedError || cause instanceof FileInputError) throw cause;
  const { code, message } = sqlError(cause);
  if (code === "42501" || code === "P0002") throw new ActionDeniedError(action, "database");
  if (code === "WFD03") throw new ActionDeniedError(action, "disk_stale");
  if (code === "WFD01" || code === "WFD02") throw new ActionDeniedError(action, "disk");
  if (code === "WFF01") throw new FileInputError("too_big");
  if (code === "WFF02") throw new FileInputError("too_many");
  if (code === "WFF03") throw new FileInputError("company");
  if (code === "WFF04") throw new FileInputError("type");
  if (code === "WFF05") throw new FileInputError("links");
  if (code === "23505" || code === "22P02") throw new FileInputError("malformed");
  if (code === "22023") {
    if (message.includes("file_name")) throw new FileInputError("name");
    if (message.includes("file_empty")) throw new FileInputError("empty");
    throw new FileInputError("malformed");
  }
  if (code !== undefined) throw new FileInputError("malformed");
  throw error;
}

async function prove(client: pg.PoolClient, actor: PersonActor): Promise<void> {
  let person: string | undefined;
  try {
    const proved = await client.query<{ person: string }>(
      "select weft.prove_session($1) as person",
      [actor.session],
    );
    person = proved.rows[0]?.person;
  } catch (error) {
    const { code } = sqlError(error);
    if (code === "42501") throw new ActionDeniedError(FILE_ADDED_REF, "database");
    throw error;
  }
  if (person !== actor.id.toLowerCase()) throw new ActionDeniedError(FILE_ADDED_REF, "database");
}

/**
 * Proves the session, asks whether this person may attach a file to this
 * contact, and asks the disk cap, before any byte is written.
 */
export async function assertUploadRoom(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  contactId: string,
): Promise<void> {
  const contact = requireUuid(contactId);
  if (contact === null) throw new ActionDeniedError(FILE_ADDED_REF, "database");
  try {
    await withCompany(pool, companyId, async (client) => {
      await prove(client, actor);
      await client.query("select weft.admit_person_action($1, $2, $3, $4)", [
        FILE_ADDED,
        1,
        "contact",
        contact,
      ]);
      await assertDiskAdmits(client, "upload");
    });
  } catch (error) {
    fileRefusal(FILE_ADDED_REF, error);
  }
}

async function readList<Row extends pg.QueryResultRow>(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  contactId: string,
  statement: string,
): Promise<Row[]> {
  const contact = requireUuid(contactId);
  if (contact === null) return [];
  try {
    return await withCompany(pool, companyId, async (client) => {
      await prove(client, actor);
      const result = await client.query<Row>(statement, [contact]);
      return result.rows;
    });
  } catch (error) {
    const { code } = sqlError(error);
    if (code !== undefined || error instanceof ActionDeniedError) return [];
    throw error;
  }
}

/** Live files on a contact the person can read. A hidden contact and a missing one are both an empty list. */
export async function readContactFiles(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  contactId: string,
): Promise<ContactFileRow[]> {
  const rows = await readList<{
    id: string;
    byte_size: string | number;
    media_type: string;
    display_name: string;
    added_at: Date;
  }>(
    pool,
    companyId,
    actor,
    contactId,
    `select id, byte_size, media_type, display_name, added_at
       from weft.contact_files_for($1)`,
  );
  return rows.map((row) => ({
    id: row.id,
    byteSize: asCount(row.byte_size),
    mediaType: row.media_type,
    displayName: row.display_name,
    addedAt: row.added_at,
  }));
}

/** Live links, without the token hash. Capped at 20 by the database, newest first. */
export async function readContactFileCapabilities(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  contactId: string,
): Promise<ContactFileCapabilityRow[]> {
  const rows = await readList<{ id: string; file_id: string; expires_at: Date }>(
    pool,
    companyId,
    actor,
    contactId,
    `select id, file_id, expires_at from weft.contact_file_capabilities_for($1)`,
  );
  return rows.map((row) => ({ id: row.id, fileId: row.file_id, expiresAt: row.expires_at }));
}

function boundaryOf(contentType: string): string {
  const match = BOUNDARY.exec(contentType);
  const boundary = match?.[1] ?? match?.[2];
  if (boundary === undefined) throw new FileInputError("malformed");
  return boundary;
}

function headerValue(headers: string, pattern: RegExp): string | null {
  const match = pattern.exec(headers);
  if (match === null) return null;
  return (match[2] ?? match[3] ?? "").trim();
}

function partFileName(headers: string): string {
  const starred = /filename\*\s*=\s*(?:"([^"]*)"|([^;\s]+))/i.exec(headers);
  if (starred !== null) {
    const raw = (starred[1] ?? starred[2] ?? "").trim();
    const encoded = raw.replace(/^UTF-8''/i, "");
    if (encoded === raw) throw new FileInputError("name");
    try {
      return cleanFileName(decodeURIComponent(encoded));
    } catch (error) {
      if (error instanceof FileInputError) throw error;
      throw new FileInputError("name");
    }
  }
  const plain = headerValue(headers, /filename\s*=\s*("([^"]*)"|([^;\r\n]+))/i);
  if (plain === null || plain === "") throw new FileInputError("name");
  return cleanFileName(plain);
}

function partFieldName(headers: string): string | null {
  return headerValue(headers, /content-disposition:[^\r\n]*\bname\s*=\s*("([^"]*)"|([^;\s]+))/i);
}

/**
 * Reads one multipart body and writes the file field to a temporary name.
 * The size is the number of file bytes written, not a Content-Length the
 * client sent. One byte past 8 MiB is refused and that byte is not written.
 */
export async function receiveContactUpload(
  body: AsyncIterable<Uint8Array>,
  contentType: string,
  options: { root: string; contentLength?: number | null },
): Promise<StoredUpload> {
  if (
    options.contentLength != null &&
    Number.isFinite(options.contentLength) &&
    options.contentLength > FILE_LIMITS.maxBytes + FILE_LIMITS.uploadOverhead
  ) {
    throw new FileInputError("too_big");
  }
  const boundary = boundaryOf(contentType);
  const marker = Buffer.from(`--${boundary}`);
  const delim = Buffer.from(`\r\n--${boundary}`);
  const root = assertFileRoot(options.root);
  try {
    await sweepTempFiles(root);
  } catch (error) {
    storeFailure(error);
  }
  const tmp = path.resolve(root, "tmp");
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  if (!tmp.startsWith(prefix)) throw new FileStoreError();
  const tempPath = path.join(tmp, randomUUID());
  let handle: FileHandle;
  try {
    await mkdir(tmp, { recursive: true });
    handle = await open(tempPath, "wx");
  } catch (error) {
    storeFailure(error);
  }
  const hash = createHash("sha256");
  let window = Buffer.alloc(0);
  // Bytes dropped while waiting for the opening boundary. A missing boundary
  // is not malformed until the stream ends: the byte cap refuses the rest first.
  let discarded = 0;
  let header = Buffer.alloc(0);
  let hold = Buffer.alloc(0);
  let phase: "seek" | "headers" | "body" | "after" | "done" = "seek";
  // Assignments live in drive(). A direct read stays narrowed to the initial value.
  const phaseOf = (): "seek" | "headers" | "body" | "after" | "done" => phase;
  let total = 0;
  let fileBytes = 0;
  let sniff = Buffer.alloc(0);
  let media: FileMediaType | null = null;
  let displayName = "";
  let writing = false;
  let sawFile = false;
  let fileComplete = false;

  const fail = async (error: unknown): Promise<never> => {
    await handle.close().catch(() => undefined);
    await unlink(tempPath).catch(() => undefined);
    throw error;
  };

  const note = (buf: Buffer) => {
    if (media !== null || buf.length === 0) return;
    sniff = Buffer.concat([sniff, buf]);
    const found = mediaTypeOf(sniff);
    if (found === "unknown") throw new FileInputError("type");
    if (found !== "short") {
      media = found;
      sniff = Buffer.alloc(0);
    }
  };

  const emit = async (buf: Buffer): Promise<void> => {
    if (buf.length === 0) return;
    const room = FILE_LIMITS.maxBytes - fileBytes;
    if (buf.length > room) {
      if (room > 0) {
        const kept = buf.subarray(0, room);
        note(kept);
        hash.update(kept);
        await handle.write(kept);
        fileBytes += room;
      }
      throw new FileInputError("too_big");
    }
    note(buf);
    hash.update(buf);
    await handle.write(buf);
    fileBytes += buf.length;
  };

  const finishFile = () => {
    if (!writing) return;
    if (fileBytes < 1) throw new FileInputError("empty");
    if (media === null) {
      const found = mediaTypeOf(sniff);
      if (found === "short" || found === "unknown") throw new FileInputError("type");
      media = found;
    }
    writing = false;
    fileComplete = true;
  };

  const drive = async (): Promise<void> => {
    for (;;) {
      if (phase === "done") return;
      if (phase === "seek") {
        const at = window.indexOf(marker);
        if (at < 0) {
          const keep = marker.length + 1;
          if (window.length > keep) {
            discarded += window.length - keep;
            window = window.subarray(window.length - keep);
          }
          return;
        }
        if (!Number.isSafeInteger(discarded + at) || discarded + at > FILE_LIMITS.headerCap) {
          throw new FileInputError("malformed");
        }
        if (at > 0 && !window.subarray(at - 2, at).equals(Buffer.from("\r\n"))) {
          throw new FileInputError("malformed");
        }
        window = window.subarray(at + marker.length);
        phase = "after";
        continue;
      }
      if (phase === "after") {
        if (window.length < 2) return;
        if (window.subarray(0, 2).equals(Buffer.from("--"))) {
          phase = "done";
          return;
        }
        if (!window.subarray(0, 2).equals(Buffer.from("\r\n"))) {
          throw new FileInputError("malformed");
        }
        window = window.subarray(2);
        header = Buffer.alloc(0);
        phase = "headers";
        continue;
      }
      if (phase === "headers") {
        const blob = Buffer.concat([header, window]);
        const end = blob.indexOf("\r\n\r\n");
        if (end < 0) {
          if (blob.length > FILE_LIMITS.headerCap) throw new FileInputError("malformed");
          header = blob;
          window = Buffer.alloc(0);
          return;
        }
        const text = blob.subarray(0, end).toString("utf8");
        window = blob.subarray(end + 4);
        header = Buffer.alloc(0);
        const field = partFieldName(text);
        writing = field === "file";
        if (writing) {
          if (sawFile) throw new FileInputError("malformed");
          sawFile = true;
          displayName = partFileName(text);
        }
        hold = Buffer.alloc(0);
        phase = "body";
        continue;
      }
      const data = Buffer.concat([hold, window]);
      const at = data.indexOf(delim);
      if (at < 0) {
        const keep = delim.length - 1;
        const emitTo = Math.max(0, data.length - keep);
        if (writing) await emit(data.subarray(0, emitTo));
        hold = data.subarray(emitTo);
        window = Buffer.alloc(0);
        return;
      }
      if (writing) await emit(data.subarray(0, at));
      finishFile();
      window = data.subarray(at + delim.length);
      hold = Buffer.alloc(0);
      phase = "after";
    }
  };

  try {
    for await (const chunk of body) {
      const bytes = Buffer.from(chunk);
      total += bytes.length;
      if (total > FILE_LIMITS.maxBytes + FILE_LIMITS.uploadOverhead) {
        throw new FileInputError("too_big");
      }
      window = Buffer.concat([window, bytes]);
      await drive();
      if (phaseOf() === "done") break;
    }
    await drive();
    if (phaseOf() !== "done" || !fileComplete || media === null) {
      throw new FileInputError("malformed");
    }
    await handle.close();
    return {
      tempPath,
      sha256: hash.digest(),
      byteSize: fileBytes,
      mediaType: media,
      displayName,
    };
  } catch (error) {
    if (
      error instanceof FileInputError ||
      error instanceof FileStoreError ||
      error instanceof DiskCapReachedError ||
      error instanceof ActionDeniedError
    ) {
      return fail(error);
    }
    const code = (error as NodeJS.ErrnoException).code;
    if (typeof code === "string" && /^E[A-Z0-9]+$/.test(code)) return fail(new FileStoreError());
    return fail(error);
  }
}

async function unlinkQuiet(file: string): Promise<void> {
  await unlink(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
}

/**
 * Publishes the temporary file as the object for this hash. link keeps an
 * object that is already there. A different filesystem copies to a name that
 * is not a hash, then links that.
 */
export async function publishStoredFile(
  root: string,
  companyId: string,
  sha256: Buffer,
  tempPath: string,
): Promise<boolean> {
  const dest = fileObjectPath(root, companyId, sha256);
  try {
    await mkdir(path.dirname(dest), { recursive: true });
  } catch (error) {
    storeFailure(error);
  }
  try {
    await link(tempPath, dest);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return false;
    if (code !== "EXDEV") throw new FileStoreError();
  }
  const partial = `${dest}.partial`;
  let created = true;
  try {
    await copyFile(tempPath, partial);
    try {
      await link(partial, dest);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") created = false;
      else throw new FileStoreError();
    }
  } catch (error) {
    if (error instanceof FileStoreError) throw error;
    throw new FileStoreError();
  } finally {
    await unlink(partial).catch(() => undefined);
  }
  return created;
}

function isMedia(value: string): value is FileMediaType {
  return (FILE_MEDIA_TYPES as readonly string[]).includes(value);
}

/** Attaches the uploaded bytes to the contact. The row stays invisible until the bytes are linked. */
export async function attachContactFile(
  runtime: pg.Pool,
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  contactId: string,
  file: StoredUpload,
  root = fileRoot(),
): Promise<string> {
  const contact = requireUuid(contactId);
  if (contact === null) throw new ActionDeniedError(FILE_ADDED_REF, "database");
  if (file.sha256.length !== 32 || !isMedia(file.mediaType)) {
    await unlinkQuiet(file.tempPath);
    if (file.sha256.length !== 32) throw new FileInputError("malformed");
    throw new FileInputError("type");
  }
  let displayName: string;
  try {
    displayName = cleanFileName(file.displayName);
  } catch (error) {
    await unlinkQuiet(file.tempPath);
    throw error;
  }
  let byteSize: number;
  try {
    byteSize = asCount(file.byteSize);
  } catch (error) {
    await unlinkQuiet(file.tempPath);
    throw error;
  }
  const fileId = randomUUID();
  const uploadId = randomUUID();
  const dropReceipt = () =>
    withCompany(runtime, companyId, (client) =>
      client.query("select weft.file_upload_drop($1)", [uploadId]),
    ).catch(() => undefined);
  try {
    await withCompany(runtime, companyId, (client) =>
      client.query("select weft.file_upload_store($1, $2, $3, $4)", [
        uploadId,
        file.sha256,
        byteSize,
        file.mediaType,
      ]),
    );
  } catch (error) {
    await unlinkQuiet(file.tempPath);
    fileRefusal(FILE_ADDED_REF, error);
  }
  try {
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: FILE_ADDED_REF,
      target: { kind: "contact", id: contact },
      input: { file: fileId, upload: uploadId, displayName },
    });
  } catch (error) {
    await unlinkQuiet(file.tempPath);
    await dropReceipt();
    fileRefusal(FILE_ADDED_REF, error);
  }
  let created = false;
  try {
    created = await publishStoredFile(root, companyId, file.sha256, file.tempPath);
    await withCompany(runtime, companyId, (client) =>
      client.query("select weft.file_publish($1)", [fileId]),
    );
  } catch (error) {
    await unlinkQuiet(file.tempPath);
    if (created) await unlinkQuiet(fileObjectPath(root, companyId, file.sha256));
    await withCompany(runtime, companyId, (client) =>
      client.query("select weft.file_abandon($1)", [fileId]),
    ).catch(() => undefined);
    if (
      error instanceof FileStoreError ||
      error instanceof FileInputError ||
      error instanceof ActionDeniedError ||
      error instanceof DiskCapReachedError
    ) {
      throw error;
    }
    const errno = (error as NodeJS.ErrnoException).code;
    if (typeof errno === "string" && /^E[A-Z0-9]+$/.test(errno)) throw new FileStoreError();
    fileRefusal(FILE_ADDED_REF, error);
  }
  await unlinkQuiet(file.tempPath);
  return fileId;
}

export async function removeContactFile(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  contactId: string,
  fileId: string,
): Promise<void> {
  const contact = requireUuid(contactId);
  const file = requireUuid(fileId);
  if (contact === null || file === null) throw new ActionDeniedError(FILE_REMOVED_REF, "database");
  try {
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: FILE_REMOVED_REF,
      target: { kind: "contact", id: contact },
      input: { file },
    });
  } catch (error) {
    fileRefusal(FILE_REMOVED_REF, error);
  }
}

export async function restoreContactFile(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  contactId: string,
  fileId: string,
): Promise<void> {
  const contact = requireUuid(contactId);
  const file = requireUuid(fileId);
  if (contact === null || file === null) throw new ActionDeniedError(FILE_RESTORED_REF, "database");
  try {
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: FILE_RESTORED_REF,
      target: { kind: "contact", id: contact },
      input: { file },
    });
  } catch (error) {
    fileRefusal(FILE_RESTORED_REF, error);
  }
}

/** Creates a link. The token is the return value and is not stored. */
export async function createContactFileCapability(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  contactId: string,
  fileId: string,
): Promise<{ fileId: string; capabilityId: string; token: string }> {
  const contact = requireUuid(contactId);
  const file = requireUuid(fileId);
  if (contact === null || file === null) {
    throw new ActionDeniedError(FILE_CAPABILITY_CREATED_REF, "database");
  }
  const capabilityId = randomUUID();
  const issued = newCapabilityToken();
  try {
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: FILE_CAPABILITY_CREATED_REF,
      target: { kind: "contact", id: contact },
      input: { file, capability: capabilityId, tokenHash: issued.hash.toString("hex") },
    });
  } catch (error) {
    fileRefusal(FILE_CAPABILITY_CREATED_REF, error);
  }
  return { fileId: file, capabilityId, token: issued.token };
}

export async function revokeContactFileCapability(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  contactId: string,
  fileId: string,
  capabilityId: string,
): Promise<void> {
  const contact = requireUuid(contactId);
  const file = requireUuid(fileId);
  const capability = requireUuid(capabilityId);
  if (contact === null || file === null || capability === null) {
    throw new ActionDeniedError(FILE_CAPABILITY_REVOKED_REF, "database");
  }
  try {
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: FILE_CAPABILITY_REVOKED_REF,
      target: { kind: "contact", id: contact },
      input: { file, capability },
    });
  } catch (error) {
    fileRefusal(FILE_CAPABILITY_REVOKED_REF, error);
  }
}

/**
 * Opens a download for a person who can read the contact and presents a live
 * link. Every refusal is the same absence: no row, no bytes. The file is not
 * read until its size matches the row, and a symlink is not followed.
 */
export async function openContactFileDownload(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  contactId: string,
  fileId: string,
  token: string,
  root = fileRoot(),
): Promise<OpenedFile | undefined> {
  const presented = capabilityTokenHash(token);
  const contact = requireUuid(contactId);
  const file = requireUuid(fileId);
  type DownloadRow = {
    sha256: unknown;
    byte_size: unknown;
    media_type: string | null;
    display_name: string | null;
    token_hash: unknown;
  };
  let rows: DownloadRow[] = [];
  if (contact !== null && file !== null) {
    try {
      rows = await withCompany(pool, companyId, async (client) => {
        await prove(client, actor);
        const result = await client.query<DownloadRow>(
          `select sha256, byte_size, media_type, display_name, token_hash
             from weft.contact_file_download($1, $2)`,
          [contact, file],
        );
        return result.rows;
      });
    } catch {
      rows = [];
    }
  }
  const hashes = rows.map((row) => asBuffer(row.token_hash));
  const matched = matchCapabilityHash(hashes, presented);
  const row = matched < 0 ? undefined : rows[matched];
  if (
    row === undefined ||
    row.media_type === null ||
    !isMedia(row.media_type) ||
    row.display_name === null
  ) {
    return undefined;
  }
  let byteSize: number;
  try {
    byteSize = asCount(row.byte_size);
  } catch {
    return undefined;
  }
  if (byteSize < 1 || byteSize > FILE_LIMITS.maxBytes) return undefined;
  const sha = asBuffer(row.sha256);
  if (sha.length !== 32) return undefined;
  const objectPath = fileObjectPath(root, companyId, sha);
  let handle: FileHandle;
  try {
    handle = await open(objectPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP" || code === "ENOTDIR") return undefined;
    if (typeof code === "string" && /^E[A-Z0-9]+$/.test(code)) throw new FileStoreError();
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size !== byteSize || info.size > FILE_LIMITS.maxBytes) {
      await handle.close();
      return undefined;
    }
  } catch (error) {
    await handle.close().catch(() => undefined);
    const code = (error as NodeJS.ErrnoException).code;
    if (typeof code === "string" && /^E[A-Z0-9]+$/.test(code)) throw new FileStoreError();
    throw error;
  }
  const stream = Readable.toWeb(handle.createReadStream()) as ReadableStream<Uint8Array>;
  return {
    body: stream,
    byteSize,
    mediaType: row.media_type,
    displayName: row.display_name,
  };
}

async function sweepTempFiles(root: string): Promise<void> {
  const base = assertFileRoot(root);
  const tmp = path.resolve(base, "tmp");
  let names: string[];
  try {
    names = await readdir(tmp);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const cutoff = Date.now() - TEMP_MAX_AGE_MS;
  let removed = 0;
  for (const name of names) {
    if (removed >= FILE_LIMITS.sweepBatch) return;
    if (!UUID.test(name)) continue;
    const full = path.resolve(tmp, name);
    if (path.dirname(full) !== path.resolve(tmp)) continue;
    try {
      const info = await lstat(full);
      if (!info.isFile() || info.mtimeMs > cutoff) continue;
      await unlink(full);
      removed += 1;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
  }
}

/**
 * Deletes expired file bytes, at most one batch, and temporary uploads older
 * than an hour. Unlink runs inside the transaction that holds the drop: if a
 * later hash fails, the transaction puts the tombstone back and the next pass
 * treats a missing file as already gone.
 */
export async function sweepStoredFiles(
  pool: pg.Pool,
  companyId: string,
  root = fileRoot(),
): Promise<void> {
  await sweepTempFiles(root);
  await withCompany(pool, companyId, async (client) => {
    const ready = await client.query<{ ok: boolean }>(
      "select to_regprocedure('weft.file_reap(integer)') is not null as ok",
    );
    if (ready.rows[0]?.ok !== true) return;
    await client.query("select weft.file_prune_uploads($1)", [FILE_LIMITS.sweepBatch]);
    const unpublished = await client.query<{
      id: string;
      sha256: unknown;
      byte_size: unknown;
      added_at: Date;
    }>("select id, sha256, byte_size, added_at from weft.file_unpublished($1)", [
      FILE_LIMITS.sweepBatch,
    ]);
    const staleBefore = Date.now() - TEMP_MAX_AGE_MS;
    for (const item of unpublished.rows) {
      const sha = asBuffer(item.sha256);
      let readyBytes = false;
      if (sha.length === 32) {
        try {
          const info = await lstat(fileObjectPath(root, companyId, sha));
          const size = asCount(item.byte_size);
          readyBytes = info.isFile() && !info.isSymbolicLink() && info.size === size;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      const added = item.added_at instanceof Date ? item.added_at.getTime() : Number.NaN;
      if (!readyBytes && !(Number.isFinite(added) && added <= staleBefore)) continue;
      if (readyBytes) {
        await client.query("savepoint file_publish_one");
        try {
          await client.query("select weft.file_publish($1)", [item.id]);
          await client.query("release savepoint file_publish_one");
          continue;
        } catch (error) {
          await client.query("rollback to savepoint file_publish_one");
          const { code } = sqlError(error);
          if (code !== "WFF02" && code !== "WFF03") throw error;
        }
      }
      await client.query("select weft.file_abandon($1)", [item.id]);
    }
    await client.query("select weft.file_prune_capabilities($1)", [FILE_LIMITS.sweepBatch]);
    const pending = await client.query<{ sha256: unknown }>(
      "select file_pending_drops as sha256 from weft.file_pending_drops($1)",
      [FILE_LIMITS.sweepBatch],
    );
    const reaped = await client.query<{ sha256: unknown }>(
      "select file_reap as sha256 from weft.file_reap($1)",
      [FILE_LIMITS.sweepBatch],
    );
    const hashes = new Map<string, Buffer>();
    for (const row of [...pending.rows, ...reaped.rows]) {
      const sha = asBuffer(row.sha256);
      if (sha.length === 32) hashes.set(sha.toString("hex"), sha);
    }
    for (const sha of hashes.values()) {
      const held = await client.query<{ held: boolean }>("select weft.file_drop_hold($1) as held", [
        sha,
      ]);
      if (held.rows[0]?.held !== true) continue;
      const objectPath = fileObjectPath(root, companyId, sha);
      try {
        const info = await lstat(objectPath);
        if (info.isSymbolicLink() || info.isFile()) await unlink(objectPath);
        else throw new FileStoreError();
      } catch (error) {
        if (error instanceof FileStoreError) throw error;
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      await client.query("select weft.file_drop_done($1)", [sha]);
    }
  });
}

export type { FileProblem };
