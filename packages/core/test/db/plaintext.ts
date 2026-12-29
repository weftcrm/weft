// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";
import { expect } from "vitest";

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;

// Look for plaintext in values, including embedded text, JSON keys and lists.
// PostgreSQL returns timestamps as Dates and binary digests as Buffers. Searching
// their formatted microseconds or hex would introduce digits never stored as text.
export function containsCode(column: string, value: unknown, code: string): boolean {
  if (value == null || value instanceof Date) return false;
  if (Buffer.isBuffer(value)) return value.includes(code);
  if (Array.isArray(value)) return value.some((item) => containsCode(column, item, code));
  if (typeof value === "object")
    return Object.entries(value).some(
      ([key, item]) => (!uuid.test(key) && key.includes(code)) || containsCode(key, item, code),
    );
  const text = String(value);
  // Only accept complete machine values. A code next to one still counts.
  if (uuid.test(text)) return false;
  if ((column === "createdAt" || column === "created") && timestamp.test(text)) return false;
  if (column === "effect_key" && /^sms_[0-9a-f]{32}$/.test(text)) return false;
  if ((column === "undo_digest" || column === "source") && /^[0-9a-f]{64}$/.test(text))
    return false;
  return text.includes(code);
}

export function expectNoCode(table: string, { fields, rows }: pg.QueryResult, code: string) {
  const leaks = (row: Record<string, unknown>) =>
    fields
      .filter(({ name }) => {
        // Only the database transaction ID is generated. A JSON member with
        // the same name is still data and must go through the full check.
        if (
          table === "audit_facts" &&
          name === "plugin_event_xact" &&
          /^\d+$/.test(String(row[name]))
        )
          return false;
        return containsCode(name, row[name], code);
      })
      .map(({ name }) => name);
  for (const row of rows) expect(leaks(row), table).toEqual([]);

  // Exercise the same scan with a planted code, including nullable columns
  // and tables that have no rows in this fixture. Never print the row.
  for (const { name } of fields) {
    const planted = { ...rows[0], [name]: `prefix${code}suffix` };
    expect(leaks(planted), table).toEqual([name]);
  }
}
