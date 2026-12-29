// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { asViewer } from "./contacts.ts";

const definition = { source: "contacts", groupBy: "status", measure: "count" } as const;

/** A definition without a version is version 1. */
export function isContactReport(value: unknown): value is typeof definition & { version?: 1 } {
  if (value === null || typeof value !== "object") return false;
  const expectedFields = Object.hasOwn(value, "version")
    ? { ...definition, version: 1 }
    : definition;
  const prototype = Object.getPrototypeOf(value);
  return (
    (prototype === Object.prototype || prototype === null) &&
    Reflect.ownKeys(value).length === Object.keys(expectedFields).length &&
    Object.entries(expectedFields).every(([key, expected]) => {
      const field = Object.getOwnPropertyDescriptor(value, key);
      return field?.enumerable && field.value === expected;
    })
  );
}

/** One row per exact status the viewer can read on at least one contact. */
export async function readContactReport(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  report: unknown,
): Promise<{ statusId: string; count: number }[]> {
  if (!isContactReport(report)) throw new TypeError("Invalid contact report");
  return asViewer(pool, companyId, viewer, async (client) => {
    const result = await client.query<{ status_id: string; contacts: string }>(
      "select status_id, contacts from weft.contact_status_counts() order by status_id",
    );
    return result.rows.map((row) => ({ statusId: row.status_id, count: Number(row.contacts) }));
  });
}
