// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, randomBytes } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import {
  collect,
  defaults,
  type Event,
  ExpiredCursor,
  type Snapshot,
  synchronize,
  type Transport,
} from "@weft/plugin-google-calendar/sync";
import type pg from "pg";
import { type VaultScope, vaultKeys } from "./connectors/vault.ts";
import { asViewer } from "./contacts.ts";
import { withCompany } from "./context.ts";
import { open, seal } from "./two-factor.ts";

const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const binding = (company: string, person: string, identity: string) =>
  JSON.stringify(["calendar", company, person, identity]);
const scope = "https://www.googleapis.com/auth/calendar.events.owned";
const callback = () => new URL("/api/calendar/callback", process.env.WEFT_BASE_URL).href;
const client = () => process.env.WEFT_CALENDAR_CLIENT_ID;
class Revoked extends Error {}
class Retry extends Error {
  readonly seconds: number;
  constructor(seconds: number) {
    super("Calendar unavailable");
    this.seconds = seconds;
  }
}
/**
 * One page of events, or one event. Google puts 250 events in a page when nobody asks for more,
 * and states no longest title: this leaves 32 KB for each, and a title of 1,024 characters takes
 * 12 KB at worst. A single event comes whole, with its description and its guests, and fits too.
 */
const PAGE_BYTES = 8 * 1024 * 1024;
/** Tokens, of which the longest that Google documents has 2 KB, who the person is, and refusals. */
const REPLY_BYTES = 64 * 1024;
/**
 * The JSON text of an answer, counted as it comes out of its compression. A longer one throws,
 * like a service that does not answer. Never return what arrived until then: a calendar cut in
 * half would delete appointments and show busy hours as free.
 */
async function read(response: Response, limit: number) {
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let left = limit;
  try {
    for (;;) {
      const part = await reader?.read();
      if (!part || part.done) return Buffer.concat(chunks).toString();
      left -= part.value.byteLength;
      if (left < 0) throw new RangeError("The answer is too long");
      chunks.push(part.value);
    }
  } finally {
    // Without this the rest would go on arriving.
    void reader?.cancel().catch(() => {});
  }
}
async function checkResponse(response: Response) {
  if (response.ok) return;
  const rate =
    response.status === 403 &&
    /"reason"\s*:\s*"(?:userRateLimitExceeded|rateLimitExceeded)"/.test(
      await read(response, REPLY_BYTES),
    );
  if (rate || response.status === 429 || response.status >= 500) {
    const after = response.headers.get("retry-after") ?? "";
    const seconds = /^\d+$/.test(after) ? Number(after) : (Date.parse(after) - Date.now()) / 1000;
    if (rate || response.status === 429 || seconds > 0)
      throw new Retry(Math.min(86400, Math.max(0, Math.ceil(seconds) || 0)));
  }
  throw new Error("Calendar request failed");
}
interface Revocation {
  id: string;
  sealed: string;
}
async function revoke(row: Revocation, send: typeof fetch) {
  let refresh: Buffer | undefined;
  try {
    const envelope = Buffer.from(row.sealed.slice(2), "hex");
    refresh = open(
      vaultKeys().key,
      envelope.subarray(32),
      envelope.subarray(0, 32).toString("hex"),
    );
    if (!refresh) return false;
    const response = await send("https://oauth2.googleapis.com/revoke", {
      method: "POST",
      body: new URLSearchParams({ token: refresh.toString() }),
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    return response.ok;
  } catch {
    return false;
  } finally {
    refresh?.fill(0);
  }
}
async function exchange(fields: Record<string, string>, send: typeof fetch) {
  const secret = process.env.WEFT_CALENDAR_CLIENT_SECRET;
  const id = client();
  if (!secret || !id) throw new Error("Calendar unavailable");
  const response = await send("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({ ...fields, client_id: id, client_secret: secret }),
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  });
  if (response.status !== 400) await checkResponse(response);
  const body = JSON.parse(await read(response, REPLY_BYTES)) as {
    access_token: string;
    refresh_token?: string;
    error?: string;
    scope?: string;
  };
  if (body.error === "invalid_grant") throw new Revoked();
  if (!response.ok || !body.access_token) throw new Error("Calendar unavailable");
  return body;
}

async function web(
  { business, companyId, actor }: VaultScope,
  op: string,
  data: unknown,
  secret: Buffer | null = null,
) {
  return asViewer(
    business,
    companyId,
    actor,
    async (c) =>
      (await c.query("select weft.calendar_web($1,$2,$3) as value", [op, data, secret])).rows[0]
        .value,
  );
}
export async function calendarView(context: VaultScope) {
  const view = (await web(context, "view", {})) as
    | (Snapshot & {
        contacts: { id: string; name: string }[];
        connected: boolean;
        errorSince: string | null;
        revoked: boolean;
        version: string;
      })
    | null;
  return view
    ? {
        ...view,
        settings: view.settings ?? defaults,
        configured: Boolean(client() && process.env.WEFT_CALENDAR_CLIENT_SECRET),
      }
    : null;
}
export async function calendarAction(
  context: VaultScope,
  op: string,
  data: Record<string, unknown>,
  send = fetch,
) {
  if (
    ![
      "link",
      "sync",
      "keep",
      "cancel",
      "local",
      "remote",
      "undo",
      "disconnect",
      "settings",
    ].includes(op)
  )
    throw new Error("Invalid operation");
  const result = await web(context, op, data);
  // Commit local removal and the retry record together before any network I/O.
  if (op === "disconnect" && result?.sealed) {
    if (client() && (await revoke(result, send)))
      await web(context, "revoked", { id: result.id }, Buffer.from(result.sealed.slice(2), "hex"));
    return true;
  }
  return result === true;
}
export async function calendarConsent(context: VaultScope) {
  const id = client();
  if (!id || !(await calendarView(context))?.configured) throw new Error("Calendar unavailable");
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(48).toString("base64url");
  const ticket = seal(
    vaultKeys().key,
    Buffer.from(JSON.stringify({ state, verifier, expires: Date.now() + 600000 })),
    binding(context.companyId, context.actor.id, "consent"),
  );
  const query = new URLSearchParams({
    client_id: id,
    redirect_uri: callback(),
    response_type: "code",
    scope: `openid ${scope}`,
    access_type: "offline",
    prompt: "consent select_account",
    state,
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  });
  return {
    url: `https://accounts.google.com/o/oauth2/v2/auth?${query}`,
    ticket: ticket.toString("base64url"),
  };
}
export async function calendarComplete(
  context: VaultScope,
  ticket: string,
  state: string,
  code: string,
  send = fetch,
) {
  const key = vaultKeys().key;
  const raw = open(
    key,
    Buffer.from(ticket, "base64url"),
    binding(context.companyId, context.actor.id, "consent"),
  );
  if (!raw) return false;
  const proof = JSON.parse(raw.toString());
  if (proof.state !== state || proof.expires < Date.now()) return false;
  const token = await exchange(
    {
      grant_type: "authorization_code",
      code,
      redirect_uri: callback(),
      code_verifier: proof.verifier,
    },
    send,
  );
  if (!token.refresh_token || !token.scope?.split(" ").includes(scope)) return false;
  const res = await send("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { Authorization: `Bearer ${token.access_token}` },
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) return false;
  const { sub } = JSON.parse(await read(res, REPLY_BYTES)) as { sub: string };
  if (typeof sub !== "string" || !sub) return false;
  const identity = digest(`${context.companyId}:${sub}`);
  const aad = digest(binding(context.companyId, context.actor.id, identity));
  return (
    (await web(
      context,
      "connect",
      { identity },
      Buffer.concat([Buffer.from(aad, "hex"), seal(key, Buffer.from(token.refresh_token), aad)]),
    )) === true
  );
}

interface Job extends Snapshot {
  zone: string;
  version: string;
  person: string;
  identity_hash: string;
  sealed: string;
  checkpoint: string | null;
  window_day: string | null;
  private_events: Snapshot["privateEvents"];
}
export async function calendarTick(pool: pg.Pool, company: string, send = fetch) {
  const job = (version: string | null, data: unknown) =>
    withCompany(
      pool,
      company,
      async (c) =>
        (await c.query("select weft.calendar_job($1,$2) as value", [version, data])).rows[0].value,
    );
  const queue = (done: string | null) =>
    withCompany(
      pool,
      company,
      async (c) =>
        (await c.query("select weft.calendar_revoke_job($1) as value", [done])).rows[0]
          .value as Revocation | null,
    );
  const pending = await queue(null);
  if (pending && (await revoke(pending, send))) await queue(pending.id);
  const row = (await job(null, null)) as Job | null;
  if (!row) return Boolean(pending);
  const refresh = open(
    vaultKeys().key,
    Buffer.from(row.sealed.slice(2), "hex").subarray(32),
    digest(binding(company, row.person, row.identity_hash)),
  );
  if (!refresh) {
    await job(row.version, { retry: 0 });
    return true;
  }
  try {
    const token = await exchange(
      { grant_type: "refresh_token", refresh_token: refresh.toString() },
      send,
    );
    const request = async (path: string, method = "GET", body?: unknown, etag?: string) => {
      if (!(await job(row.version, null))) throw new Error("Stale calendar");
      const response = await send(
        `https://www.googleapis.com/calendar/v3/calendars/primary/events${path}`,
        {
          method,
          headers: {
            Authorization: `Bearer ${token.access_token}`,
            "Content-Type": "application/json",
            ...(etag ? { "If-Match": etag } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
          redirect: "error",
          signal: AbortSignal.timeout(10000),
        },
      );
      if (response.status === 410 && path.startsWith("?")) throw new ExpiredCursor();
      if (
        [404, 410].includes(response.status) &&
        path.startsWith("/") &&
        (method === "GET" || method === "DELETE")
      )
        return { status: "cancelled", etag: "deleted" };
      if (response.status === 409 && method === "POST") return null;
      await checkResponse(response);
      return response.status === 204 ? {} : JSON.parse(await read(response, PAGE_BYTES));
    };
    const path = (id: string) => {
      if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error("Invalid event");
      return `/${id}`;
    };
    const api: Transport = {
      get: async (id) => (await request(path(id))) as Event,
      insert: async (id, body) =>
        ((await request("", "POST", { ...body, id })) as Event | null) ?? (await api.get(id)),
      patch: async (id, etag, body) => (await request(path(id), "PATCH", body, etag)) as Event,
      remove: async (id, etag) => {
        await request(path(id), "DELETE", undefined, etag);
      },
    };
    const midnight = (day: number) => {
      const format = new Intl.DateTimeFormat("sv-SE", {
        timeZone: row.zone,
        dateStyle: "short",
        timeStyle: "medium",
        hourCycle: "h23",
      });
      let utc = day;
      for (let i = 0; i < 3; i++)
        utc += day - Date.parse(format.format(new Date(utc)).replace(" ", "T") + "Z");
      return utc;
    };
    const civil = Date.parse(row.today + "T00:00:00Z");
    const start = midnight(civil);
    const end = midnight(civil + 90 * 86400000);
    let full = false;
    const batch = await collect(
      row.window_day === row.today ? row.checkpoint : null,
      async (cursor, page) => {
        if (!cursor) full = true;
        const params = new URLSearchParams({
          singleEvents: "true",
          showDeleted: "true",
          fields:
            "nextSyncToken,nextPageToken,items(id,etag,status,start,end,summary,transparency,recurringEventId)",
          ...(cursor
            ? { syncToken: cursor }
            : { timeMin: new Date(start).toISOString(), timeMax: new Date(end).toISOString() }),
          ...(page ? { pageToken: page } : {}),
        });
        return (await request(`?${params}`)) as import("@weft/plugin-google-calendar/sync").Page;
      },
    );
    row.privateEvents = full ? {} : row.private_events;
    let retry: number | undefined;
    const result = await synchronize(
      row,
      batch.events,
      api,
      (key) =>
        digest(
          binding(company, row.person, row.identity_hash) +
            key +
            Object.values(row.links).filter((x) => x.item === key).length,
        ),
      digest,
      (error) => {
        if (error instanceof Retry) throw error;
        retry = 0;
      },
    );
    for (const [id, event] of Object.entries(result.privateEvents)) {
      if (
        (event.end ?? Infinity) <= Date.now() ||
        (event.start ?? Date.parse(event.date ?? "")) >= end
      )
        delete result.privateEvents[id];
    }
    await job(row.version, { ...result, cursor: batch.cursor, retry });
    return true;
  } catch (error) {
    if (error instanceof Revoked) {
      await job(row.version, { revoked: true });
      return true;
    }
    await job(row.version, { retry: error instanceof Retry ? error.seconds : 0 });
    return true;
  } finally {
    refresh.fill(0);
  }
}
export async function runCalendar(pool: pg.Pool, company: string, signal: AbortSignal) {
  while (!signal.aborted) {
    try {
      if (await calendarTick(pool, company)) continue;
    } catch {
      console.error("Calendar unavailable");
    }
    await pause(30000, undefined, { signal }).catch(() => undefined);
  }
}
