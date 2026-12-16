// SPDX-License-Identifier: AGPL-3.0-only
import { createHmac, timingSafeEqual } from "node:crypto";

export const PAGE_BOUNDS = {
  defaultSize: 25,
  maxSize: 100,
  bytes: 64 * 1024,
  lifetimeMs: 15 * 60 * 1000,
} as const;

export interface CursorScope {
  readonly tool: string;
  readonly company: string;
  readonly person: string;
  readonly connection: string;
  readonly filters: Readonly<Record<string, string | number | boolean | null>>;
  readonly sort: string;
}

export function pageSize(size: number = PAGE_BOUNDS.defaultSize): number {
  if (!Number.isSafeInteger(size) || size < 1 || size > PAGE_BOUNDS.maxSize)
    throw new RangeError("Invalid page size");
  return size;
}

/** Bound the complete serialized page, including its continuation. */
export function encodePage(rows: readonly unknown[], next: string | null, limit?: number): string {
  if (rows.length > pageSize(limit)) throw new RangeError("Too many rows");
  const json = JSON.stringify({ rows, next });
  if (Buffer.byteLength(json) > PAGE_BOUNDS.bytes) throw new RangeError("Page too large");
  return json;
}

function signature(key: Uint8Array, scope: CursorScope, payload: string) {
  if (key.byteLength < 32) throw new Error("Cursor key too short");
  const { tool, company, person, connection, filters, sort } = scope;
  const fields = Object.keys(filters)
    .sort()
    .map((k) => {
      const value = filters[k];
      if (value === undefined || (typeof value === "number" && !Number.isFinite(value)))
        throw new Error("Invalid cursor filter");
      return [k, value];
    });
  return createHmac("sha256", key)
    .update(
      JSON.stringify(["weft.cursor.v1", tool, company, person, connection, fields, sort, payload]),
    )
    .digest();
}

// Only the seek position and issuance time travel with the client. The
// signature covers the authenticated scope and normalized query separately.
export function signCursor(
  key: Uint8Array,
  scope: CursorScope,
  after: string,
  now = Date.now(),
): string {
  if (!after || Buffer.byteLength(after) > 512 || !Number.isSafeInteger(now))
    throw new Error("Invalid cursor position");
  const payload = Buffer.from(JSON.stringify([after, now])).toString("base64url");
  return `${payload}.${signature(key, scope, payload).toString("base64url")}`;
}

export function readCursor(
  key: Uint8Array,
  scope: CursorScope,
  cursor: string,
  now = Date.now(),
): string | null {
  if (cursor.length > 4200 || !/^[-_A-Za-z0-9]+\.[-_A-Za-z0-9]{43}$/.test(cursor)) return null;
  const [payload, mac] = cursor.split(".");
  if (
    !payload ||
    !mac ||
    !timingSafeEqual(
      Buffer.from(mac),
      Buffer.from(signature(key, scope, payload).toString("base64url")),
    )
  )
    return null;
  const [after, issued] = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  return Number.isSafeInteger(now) && now >= issued && now - issued < PAGE_BOUNDS.lifetimeMs
    ? after
    : null;
}
