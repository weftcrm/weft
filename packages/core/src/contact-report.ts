// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { asViewer } from "./contacts.ts";

interface ContactReport {
  version?: 1;
  source: "contacts";
  groupBy: "status" | "site";
  measure: "count";
  filter?: { site?: string; status?: string };
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Copy only plain data properties. Never call an accessor or read mutable
// input again after awaiting the session proof.
function fields(value: unknown, allowed: string[]): Record<string, unknown> | null {
  if (value === null || typeof value !== "object") return null;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return null;
  const result = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !allowed.includes(key)) return null;
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (!field?.enumerable || field.value === undefined) return null;
    result[key] = field.value;
  }
  return result;
}

function parse(value: unknown): ContactReport | null {
  const report = fields(value, ["version", "source", "measure", "groupBy", "filter"]);
  if (
    !report ||
    (report.version !== undefined && report.version !== 1) ||
    report.source !== "contacts" ||
    report.measure !== "count" ||
    (report.groupBy !== "status" && report.groupBy !== "site")
  )
    return null;
  if (report.filter !== undefined) {
    const filter = fields(report.filter, ["site", "status"]);
    if (!filter || !Object.keys(filter).length) return null;
    for (const id of Object.values(filter)) {
      if (typeof id !== "string" || !uuid.test(id)) return null;
    }
    report.filter = filter;
  }
  return report as unknown as ContactReport;
}

/** Syntax only. Preview and read check live permissions in the same query. */
export function isContactReport(value: unknown): value is ContactReport {
  return parse(value) !== null;
}

type Group = { statusId: string; count: number } | { siteId: string; count: number };

export async function previewContactReport(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  report: unknown,
): Promise<{ groups: Group[]; total: number }> {
  const definition = parse(report);
  if (!definition) throw new TypeError("Invalid contact report");
  const { groupBy, filter } = definition;
  return asViewer(pool, companyId, viewer, async (client) => {
    try {
      const result = await client.query<{ group_id: string; contacts: string }>(
        "select group_id, contacts from weft.contact_counts($1,$2,$3) order by group_id",
        [groupBy, filter?.site ?? null, filter?.status ?? null],
      );
      const groups = result.rows.map(({ group_id, contacts }) =>
        groupBy === "site"
          ? { siteId: group_id, count: Number(contacts) }
          : { statusId: group_id, count: Number(contacts) },
      );
      return { groups, total: groups.reduce((sum, group) => sum + group.count, 0) };
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === "22023") throw new TypeError("Invalid contact report");
      if (code === "54000") throw new RangeError("Too many groups. Narrow the filter.");
      throw error;
    }
  });
}

/** Preserve the original array result for consumers that need only groups. */
export async function readContactReport(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  report: unknown,
): Promise<Group[]> {
  return (await previewContactReport(pool, companyId, viewer, report)).groups;
}
