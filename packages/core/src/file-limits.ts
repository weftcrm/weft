// SPDX-License-Identifier: AGPL-3.0-only
// Limits and checks for an uploaded file (slice S23). No database and no
// filesystem: the browser and the server import the same numbers, and the
// database checks them again (weft.file_limits(), migration 0024).

/** What the form, the server and the database all refuse past. */
export const FILE_LIMITS = Object.freeze({
  /** Bytes of one file. 8 MiB. */
  maxBytes: 8_388_608,
  /** Live files on one contact. */
  maxPerRecord: 10,
  /** Days a download link stays usable, from the instant it is created. */
  capabilityDays: 7,
  /** Characters of the cleaned display name, counted as the database counts them. */
  nameMax: 120,
  /** Days a removed file's bytes stay, from the instant of removal. */
  retentionDays: 365,
  /** Rows one retention pass deletes. */
  sweepBatch: 100,
  /** Extra bytes a multipart body may carry around the file. */
  uploadOverhead: 65_536,
  /** Bytes of preamble or part headers before the body is refused. */
  headerCap: 8_192,
  /** Live download links on one file. */
  maxActiveLinks: 20,
});

export const FILE_MEDIA_TYPES = Object.freeze([
  "application/pdf",
  "image/jpeg",
  "image/png",
] as const);

export type FileMediaType = (typeof FILE_MEDIA_TYPES)[number];

export type FileProblem =
  "unavailable" | "too_big" | "too_many" | "type" | "name" | "empty" | "malformed" | "links";

/** The upload is not one Weft stores. The message is a fixed label, never the bytes. */
export class FileInputError extends Error {
  readonly problem: FileProblem;

  constructor(problem: FileProblem) {
    super(`file_${problem}`);
    this.name = "FileInputError";
    this.problem = problem;
  }
}

const PDF = [0x25, 0x50, 0x44, 0x46];
const JPEG = [0xff, 0xd8, 0xff];
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function startsWith(bytes: Uint8Array, magic: readonly number[]): boolean {
  if (bytes.length < magic.length) return false;
  for (let i = 0; i < magic.length; i += 1) {
    if (bytes[i] !== magic[i]) return false;
  }
  return true;
}

/**
 * The type Weft will serve, from the bytes themselves. HTML and SVG are
 * "unknown" and are not stored. "short" means the sample cannot be told yet.
 */
export function mediaTypeOf(bytes: Uint8Array): FileMediaType | "short" | "unknown" {
  if (startsWith(bytes, JPEG)) return "image/jpeg";
  if (startsWith(bytes, PDF)) return "application/pdf";
  if (startsWith(bytes, PNG)) return "image/png";
  if (bytes.length >= 8) return "unknown";
  return "short";
}

/**
 * The name the database keeps: slashes and backslashes gone, ASCII controls
 * gone (0x00–0x1F and 0x7F, the same set as [[:cntrl:]]), ends trimmed of
 * ASCII spaces only. Empty, or longer than 120 characters, is refused.
 */
export function cleanFileName(name: string): string {
  if (typeof name !== "string") throw new FileInputError("name");
  let cleaned = "";
  for (const character of name) {
    const code = character.codePointAt(0) ?? 0;
    if (code === 0x2f || code === 0x5c) continue;
    if (code <= 0x1f || code === 0x7f) continue;
    cleaned += character;
  }
  let start = 0;
  let end = cleaned.length;
  while (start < end && cleaned.charCodeAt(start) === 0x20) start += 1;
  while (end > start && cleaned.charCodeAt(end - 1) === 0x20) end -= 1;
  cleaned = cleaned.slice(start, end);
  if (cleaned.length === 0 || [...cleaned].length > FILE_LIMITS.nameMax) {
    throw new FileInputError("name");
  }
  return cleaned;
}

function isFileMediaType(value: string): value is FileMediaType {
  return (FILE_MEDIA_TYPES as readonly string[]).includes(value);
}

function fallbackName(mediaType: FileMediaType): string {
  if (mediaType === "image/jpeg") return "file.jpg";
  if (mediaType === "image/png") return "file.png";
  return "file.pdf";
}

/** ASCII filename= value. Quotes, slashes and anything outside ASCII become "_". */
function asciiFileName(name: string, mediaType: FileMediaType): string {
  let ascii = "";
  for (const character of name) {
    const code = character.codePointAt(0) ?? 0;
    if (
      code < 0x20 ||
      code > 0x7e ||
      character === '"' ||
      character === "\\" ||
      character === "/"
    ) {
      ascii += "_";
    } else {
      ascii += character;
    }
  }
  if (ascii.length === 0 || /^[._]+$/.test(ascii)) return fallbackName(mediaType);
  return ascii;
}

function rfc5987(name: string): string {
  let encoded = "";
  for (const byte of new TextEncoder().encode(name)) {
    const unreserved =
      (byte >= 0x30 && byte <= 0x39) ||
      (byte >= 0x41 && byte <= 0x5a) ||
      (byte >= 0x61 && byte <= 0x7a) ||
      byte === 0x2d ||
      byte === 0x2e ||
      byte === 0x5f ||
      byte === 0x7e;
    encoded += unreserved ? String.fromCharCode(byte) : `%${byte.toString(16).toUpperCase()}`;
  }
  return encoded;
}

/**
 * Headers for a download. The type is one of the three Weft sniffed, never a
 * type the browser sent. The body is an attachment, so a page does not render
 * it. The name cannot break the header.
 */
export function attachmentHeaders(
  mediaType: string,
  displayName: string,
): {
  "content-type": string;
  "content-disposition": string;
  "x-content-type-options": "nosniff";
  "cache-control": "no-store";
} {
  if (!isFileMediaType(mediaType)) throw new FileInputError("type");
  const name = cleanFileName(displayName);
  const ascii = asciiFileName(name, mediaType);
  return {
    "content-type": mediaType,
    "content-disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${rfc5987(name)}`,
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
  };
}

/** Only historical originals may be opaque. Never trust a source MIME type. */
export function originalMediaType(bytes: Uint8Array): FileMediaType | "application/octet-stream" {
  if (!bytes.byteLength) throw new FileInputError("empty");
  // The company limit applies at import time only. Existing originals stay readable.
  const type = mediaTypeOf(bytes);
  return type === "unknown" || type === "short" ? "application/octet-stream" : type;
}
