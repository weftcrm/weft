// SPDX-License-Identifier: AGPL-3.0-only
import { parseBoundedJson } from "@weft/plugin-manifest";

export function object(x: unknown): Record<string, unknown> {
  if (!x || typeof x !== "object" || Array.isArray(x)) throw Error("Invalid object");
  return x as Record<string, unknown>;
}
export function json(raw: Uint8Array) {
  const text = new TextDecoder("utf8", { fatal: true }).decode(raw);
  const parsed = parseBoundedJson(text);
  if (!("value" in parsed)) throw Error("Invalid JSON");
  // Some Page payloads use JSON numbers for IDs larger than MAX_SAFE_INTEGER.
  // Read their original decimal spelling only after the depth and key checks.
  return object(
    JSON.parse(text, (key, value, context?: { source?: string }) =>
      typeof value === "number" && (key === "id" || key.endsWith("_id")) ? context?.source : value,
    ),
  );
}
export function id(x: unknown) {
  if (typeof x !== "string" || !/^\d{1,40}$/.test(x)) throw Error("Invalid identifier");
  return x;
}
export function events(raw: Uint8Array) {
  const envelope = json(raw);
  if (envelope.object !== "page" || !Array.isArray(envelope.entry)) throw Error("Invalid event");
  const rows: { page: string; form: string; lead: string }[] = [];
  let failed = false;
  for (const entry of envelope.entry) {
    if (!Array.isArray(entry?.changes)) {
      failed = true;
      continue;
    }
    for (const change of entry.changes) {
      try {
        if (change?.field !== "leadgen") continue;
        const v = change.value;
        const page = id(entry.id);
        if (page !== id(v.page_id)) throw Error("Wrong page");
        rows.push({ page, form: id(v.form_id), lead: id(v.leadgen_id) });
      } catch {
        failed = true;
      }
    }
  }
  return { rows, failed: failed || !rows.length };
}
const targets = [
  "name",
  "first",
  "last",
  "phone",
  "email",
  "interest",
  "city",
  "site",
  "callback",
  "health",
  "ignore",
];
export function mapping(input: unknown) {
  const out = new Map<string, string>();
  for (const [key, value] of Object.entries(object(input))) {
    if (
      !key ||
      key.length > 200 ||
      typeof value !== "string" ||
      !targets.includes(value) ||
      (!["health", "ignore"].includes(value) && [...out.values()].includes(value))
    )
      throw Error("Invalid mapping");
    out.set(key, value);
  }
  return out;
}
export function project(data: Record<string, unknown>, lead: string, form: string, map: unknown) {
  if (id(data.id) !== lead || id(data.form_id) !== form || typeof data.created_time !== "string")
    throw Error("Unexpected lead");
  const fields = mapping(map);
  const values: Record<string, string> = {};
  const review: string[] = [];
  let health = false;
  const invalid: Record<string, string> = {};
  const rows = Array.isArray(data.field_data) ? data.field_data : [];
  for (const row of rows) {
    if (typeof row?.name !== "string" || !row.name || row.name.length > 200) continue;
    const key = fields.get(row.name);
    if (!key) {
      review.push(row.name);
      continue;
    }
    if (key === "health") {
      health = true;
      continue;
    }
    if (key === "ignore") continue;
    const answers: unknown[] = Array.isArray(row.values) ? row.values : [row.values];
    const value = answers
      .map((v) => (typeof v === "string" ? v : (JSON.stringify(v) ?? "")))
      .join(", ")
      .trim()
      .replaceAll("\0", "�");
    if (!value) continue;
    if (
      !Array.isArray(row.values) ||
      !answers.every((v) => typeof v === "string") ||
      Object.hasOwn(values, key) ||
      value.length > 500 ||
      /[\p{Cc}]/u.test(value)
    ) {
      invalid[key] = value;
      review.push(row.name);
    } else values[key] = value;
  }
  return {
    at: new Date(data.created_time).toISOString(),
    campaign: data.campaign_id ? id(data.campaign_id) : null,
    ad: data.ad_id ? id(data.ad_id) : null,
    platform:
      data.platform === "ig" || data.platform === "instagram"
        ? "instagram"
        : data.platform === "fb" || data.platform === "facebook"
          ? "facebook"
          : "meta",
    invalid,
    values,
    review,
    health,
  };
}
