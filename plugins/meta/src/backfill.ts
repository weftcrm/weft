// SPDX-License-Identifier: AGPL-3.0-only
import { id, json } from "./leads.ts";
export interface Query {
  form: string;
  lead: string | null;
  cursor: string | null;
  since?: number | null;
}
export async function readGraph(q: Query, token: string, send: typeof fetch) {
  const url = new URL(
    "https://graph.facebook.com/v27.0/" + (q.lead ? id(q.lead) : id(q.form) + "/leads"),
  );
  url.searchParams.set(
    "fields",
    q.lead ? "id,form_id,created_time,platform,campaign_id,ad_id,field_data" : "id",
  );
  if (!q.lead) {
    url.searchParams.set("limit", "100");
    if (q.since)
      url.searchParams.set(
        "filtering",
        JSON.stringify([{ field: "time_created", operator: "GREATER_THAN", value: q.since }]),
      );
    if (q.cursor) url.searchParams.set("after", q.cursor);
  }
  const response = await send(url, {
    headers: { authorization: "Bearer " + token },
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  });

  if (!response.body || response.headers.get("content-type")?.split(";")[0] !== "application/json")
    throw Error("Read failed");
  const reader = response.body.getReader(),
    raw = new Uint8Array(1048576);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.length > raw.length) throw Error("Oversized response");
      raw.set(value, length);
      length += value.length;
    }
    const data = json(raw.subarray(0, length));
    if (response.ok && !data.error) return data;
    const err = data.error as { code?: number; message?: string } | undefined;
    const code = Number(err?.code);
    if (response.status === 429 || [4, 17, 32, 613, 80004].includes(code)) {
      let minutes = 15;
      const usage = response.headers.get("X-Business-Use-Case-Usage");
      if (usage)
        try {
          const entries = Object.values(json(new TextEncoder().encode(usage))).flat();
          for (const entry of entries) {
            const wait = Number(
              (entry as { estimated_time_to_regain_access?: number })
                ?.estimated_time_to_regain_access,
            );
            if (Number.isSafeInteger(wait) && wait > 0 && wait <= 2147483647)
              minutes = Math.max(minutes, wait);
          }
        } catch {
          /* Keep the minimum pause on malformed usage headers. */
        }
      return { problem: "limit", minutes };
    }
    if ([10, 102, 190, 200, 294].includes(code) || [401, 403].includes(response.status))
      return { problem: "access" };
    if (q.cursor && !q.lead && code === 100 && /cursor|\bafter\b/i.test(err?.message ?? ""))
      return { problem: "cursor" };
    return { problem: "other" };
  } finally {
    await reader.cancel();
  }
}
export function page(data: Record<string, unknown>, cursor: string | null) {
  if (!Array.isArray(data.data)) throw Error("Invalid page");
  const paging = data.paging as { next?: string; cursors?: { after?: string } } | undefined;
  const after = paging?.next ? paging.cursors?.after : null;
  if (
    after !== null &&
    (typeof after !== "string" || !after || after === cursor || after.length > 4096)
  )
    throw Error("Invalid cursor");
  return { ids: data.data.map((row) => id(row.id)), cursor: after };
}
