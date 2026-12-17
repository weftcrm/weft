// SPDX-License-Identifier: AGPL-3.0-only
// Internal HTTP adapter. No route is mounted until browser consent is available.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import type pg from "pg";
import { withCompany } from "./context.ts";

export const digest = (value: string) => createHash("sha256").update(value).digest();
export const opaque = (prefix: string) => prefix + randomBytes(32).toString("base64url");
export const clientId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const reserved = new Set([
  "code",
  "error",
  "error_description",
  "error_uri",
  "state",
  "iss",
  "access_token",
  "refresh_token",
  "id_token",
  "token_type",
  "expires_in",
  "scope",
  "session_state",
]);

function callback(value: unknown) {
  if (
    typeof value !== "string" ||
    Buffer.byteLength(value) > 2048 ||
    value.includes("#") ||
    /%(?![\da-f]{2})/i.test(value) ||
    !URL.canParse(value)
  )
    return null;
  const url = new URL(value);
  if (
    url.href !== value ||
    url.username ||
    url.password ||
    url.port === "0" ||
    [...url.searchParams.keys()].some((key) => reserved.has(key))
  )
    return null;
  const loopback =
    url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "[::1]");
  if (
    url.protocol !== "https:" &&
    !loopback &&
    !(url.hostname === "localhost" && url.protocol === "http:")
  )
    return null;
  return { url, loopback };
}

// At authorization only. The token exchange always checks the actual string
// chosen by the browser, including its loopback port.
export function registeredRedirect(registered: string, requested: string) {
  const a = callback(registered),
    b = callback(requested);
  if (!a || !b) return false;
  if (a.loopback && b.loopback) a.url.port = b.url.port;
  return a.url.href === b.url.href;
}

export function origin(value: string) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.origin !== value)
    throw new Error("Expected an HTTPS issuer origin");
  return value;
}

const scopes = ["read", "write"];
const grants = ["authorization_code", "refresh_token"];
export function authorizationMetadata(issuer: string) {
  return {
    issuer: origin(issuer),
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    revocation_endpoint: `${issuer}/oauth/revoke`,
    scopes_supported: [...scopes],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: [...grants],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    authorization_response_iss_parameter_supported: true,
  };
}

export function protectedResourceMetadata(issuer: string) {
  return {
    resource: `${origin(issuer)}/mcp`,
    authorization_servers: [issuer],
    scopes_supported: [...scopes],
    bearer_methods_supported: ["header"],
  };
}

export const headers = {
  "cache-control": "no-store",
  pragma: "no-cache",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
};
const json = (body: unknown, status = 200) => Response.json(body, { status, headers });
const error = (value: string, status = 400) => json({ error: value }, status);
const revoked = () => new Response(null, { status: 200, headers });

export async function bodyOf(
  request: Pick<Request, "body">,
  signal: AbortSignal,
  maxBytes = 256 * 1024,
) {
  signal.throwIfAborted();
  const reader = request.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      const part = await reader.read();
      signal.throwIfAborted();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > maxBytes) {
        cancel();
        return null;
      }
      if (part.value.byteLength) chunks.push(part.value);
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

export function assistantName(name: unknown) {
  // Keep the displayed name in a single alphabet, matching oauth_client_name.
  const label = typeof name === "string" ? name.normalize("NFC") : "";
  return /^[A-Za-z0-9À-ÖØ-öø-ÿ][A-Za-z0-9À-ÖØ-öø-ÿ ._+&()'’#-]{0,199}$/u.test(label) &&
    !label.includes("  ") &&
    !label.endsWith(" ")
    ? label
    : null;
}

function registration(body: string) {
  const data = JSON.parse(body);
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const {
    client_name: name,
    redirect_uris: redirects,
    token_endpoint_auth_method: method,
    grant_types: types = grants,
    response_types: responses = ["code"],
  } = data;
  const label = assistantName(name);
  if (
    !label ||
    method !== "none" ||
    "client_secret" in data ||
    !Array.isArray(types) ||
    !types.includes("authorization_code") ||
    types.some((x) => !grants.includes(x)) ||
    !Array.isArray(responses) ||
    responses.length !== 1 ||
    responses[0] !== "code" ||
    !Array.isArray(redirects) ||
    !redirects.length ||
    redirects.length > 10 ||
    new Set(redirects).size !== redirects.length ||
    redirects.some((x) => !callback(x))
  )
    return null;
  return {
    client_name: label,
    redirect_uris: redirects,
    token_endpoint_auth_method: "none",
    grant_types: [...grants],
    response_types: ["code"],
  };
}

export function parseForm(body: string) {
  const form = new URLSearchParams(body);
  if (
    /%(?![\da-f]{2})/i.test(body) ||
    new Set(form.keys()).size !== form.size ||
    form.has("client_secret") ||
    form.has("client_assertion") ||
    [...form].some(([key, value]) => !key || /[\p{Cc}\uFFFD]/u.test(key + value))
  )
    return null;
  return form;
}

/** Look up a registration without opening a session or creating a consent request. */
export async function authorizationClient(
  runtime: pg.Pool,
  company: string,
  client: string,
  uri: string,
) {
  if (!clientId.test(client) || !uri) return null;
  const registration = await withCompany(runtime, company, async (c) => {
    await c.query("set local statement_timeout='5s'");
    return (await c.query("select weft.oauth_client($1) as app", [client])).rows[0].app as {
      redirects: string[];
      known: boolean;
    } | null;
  });
  return registration?.redirects.some((u) => registeredRedirect(u, uri)) ? registration : null;
}

/** Negative preflight only. A match still goes through the browser handler. */
export async function registeredAuthorization(runtime: pg.Pool, company: string, search: string) {
  if (search.length > 8192) return false;
  const form = parseForm(search.slice(1));
  return !!(await authorizationClient(
    runtime,
    company,
    form?.get("client_id") ?? "",
    form?.get("redirect_uri") ?? "",
  ));
}

export function level(scope: string | null) {
  if (scope === null || scope === "read") return scope;
  if (scope === "write" || scope === "read write" || scope === "write read") return "write";
  return "invalid";
}

type Result = { level: "read" | "write"; expires_in: number } | { error: string } | null;
const limits = new Map([
  ["/oauth/register", { rate: 1, active: 2 }],
  ["/oauth/token", { rate: 10, active: 8 }],
  ["/oauth/revoke", { rate: 10, active: 8 }],
]);

// Each sliding window starts with no recorded hits. Eviction cannot reset the
// global route limit. Hold the concurrency slot through transaction cleanup.
type Budget = { rate: number; active: number; networkRate?: number; networkActive?: number };

export function admission(routesLimits: ReadonlyMap<string, Budget> = limits) {
  const routes = new Map<string, number[]>(),
    addresses = new Map<string, number[]>();
  const active = new Map<string, number>();
  const networkActive = new Map<string, number>();
  return (path: string, ip: string) => {
    const limit = routesLimits.get(path);
    const count = active.get(path) ?? 0;
    if (!limit || count >= limit.active) return null;
    const now = performance.now();
    const recent = (hits: number[] = []) => hits.filter((t) => now - t < 1000);
    const global = recent(routes.get(path));
    if (global.length >= limit.rate) return null;
    const key = `${path}:${ip}`;
    const local = recent(addresses.get(key));
    const concurrent = networkActive.get(key) ?? 0;
    if (
      local.length >= (limit.networkRate ?? Math.ceil(limit.rate / 2)) ||
      concurrent >= (limit.networkActive ?? Math.ceil(limit.active / 2))
    )
      return null;
    routes.set(path, [...global, now]);
    addresses.delete(key);
    if (addresses.size >= 50000) addresses.delete(addresses.keys().next().value as string);
    addresses.set(key, [...local, now]);
    active.set(path, count + 1);
    networkActive.set(key, concurrent + 1);
    return () => {
      active.set(path, (active.get(path) ?? 1) - 1);
      const left = (networkActive.get(key) ?? 1) - 1;
      if (left) networkActive.set(key, left);
      else networkActive.delete(key);
    };
  };
}

// The edge sends an IP literal. Expand compressed fields before selecting
// the network, so equivalent spellings and IPv6 privacy addresses share a bucket.
export function sourceNetwork(ip: string) {
  if (isIP(ip) === 4) return ip;
  const [left = "", right] = new URL(`http://[${ip}]/`).hostname.slice(1, -1).split("::");
  const a = left ? left.split(":") : [];
  const b = right ? right.split(":") : [];
  const fields = [...a, ...Array(8 - a.length - b.length).fill("0"), ...b];
  if (fields.slice(0, 6).join(":") === "0:0:0:0:0:ffff")
    return fields
      .slice(6)
      .flatMap((word) => [parseInt(word, 16) >> 8, parseInt(word, 16) & 255])
      .join(".");
  return fields.slice(0, 4).join(":") + "::/64";
}

export function createOAuthBackchannel(
  pool: pg.Pool,
  company: string,
  issuer: string,
  edgeSecret: string,
) {
  if (edgeSecret.length < 32) throw new Error("Missing edge secret");
  const resource = `${origin(issuer)}/mcp`;
  const enter = admission();
  return async (
    request: Pick<Request, "method" | "url" | "headers" | "signal" | "body">,
  ): Promise<Response> => {
    const url = new URL(request.url);
    const path = url.pathname;
    if (
      !timingSafeEqual(digest(request.headers.get("x-weft-edge-secret") ?? ""), digest(edgeSecret))
    )
      return error("forbidden", 403);
    const ip = request.headers.get("x-weft-client-ip") ?? "";
    if (!isIP(ip) || ip.includes("%")) return error("forbidden", 403);
    if (request.method === "GET" && path === "/.well-known/oauth-authorization-server")
      return json(authorizationMetadata(issuer));
    if (request.method === "GET" && path === "/.well-known/oauth-protected-resource/mcp")
      return json(protectedResourceMetadata(issuer));
    if (!limits.has(path)) return error("not_found", 404);
    if (request.method !== "POST") return error("invalid_request", 405);
    if (url.search || request.headers.has("authorization")) return error("invalid_request");
    const sourceIp = sourceNetwork(ip);
    const release = enter(path, sourceIp);
    if (!release) return error("slow_down", 429);
    const deadline = performance.now() + 10000;
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10000)]);
    const execute = async <T>(sql: string, args: unknown[]) =>
      withCompany(pool, company, async (client) => {
        signal.throwIfAborted();
        const left = Math.max(1, Math.floor(deadline - performance.now()));
        await client.query(
          "select set_config('statement_timeout',$1,true),set_config('lock_timeout','2s',true)",
          [String(Math.min(5000, left))],
        );
        const row = (await client.query(sql, args)).rows[0];
        signal.throwIfAborted();
        return row.result as T;
      });
    try {
      const register = path === "/oauth/register";
      const revoke = path === "/oauth/revoke";
      const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
      if (type !== (register ? "application/json" : "application/x-www-form-urlencoded"))
        return error("invalid_request", 415);
      signal.throwIfAborted();
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(2000)]);
      const body = await bodyOf(request, deadline).catch((error) => {
        if (deadline.aborted) return undefined;
        throw error;
      });
      if (body === undefined) return error("invalid_request", 408);
      if (body === null) return error("invalid_request", 413);
      if (register) {
        const data = registration(body);
        if (!data) return error("invalid_client_metadata");
        const source = createHmac("sha256", edgeSecret).update(sourceIp).digest();
        const id = await execute<string | null>("select weft.oauth_register($1,$2,$3) as result", [
          data.client_name,
          data.redirect_uris,
          source,
        ]);
        return id
          ? json(
              { ...data, client_id: id, client_id_issued_at: Math.floor(Date.now() / 1000) },
              201,
            )
          : error("slow_down", 429);
      }
      const form = parseForm(body);
      const client = form?.get("client_id") ?? "";
      if (!form || !clientId.test(client)) return revoke ? revoked() : error("invalid_request");
      if (revoke) {
        const token = form.get("token") ?? "";
        if (/^wf[ar]_[\w-]{43}$/.test(token))
          await execute("select weft.oauth_revoke($1,$2) as result", [client, digest(token)]);
        return revoked();
      }
      const grant = form.get("grant_type");
      const audience = form.get("resource");
      const access = opaque("wfa_"),
        refresh = opaque("wfr_");
      const hashes = [digest(access), digest(refresh)];
      let result: Result;
      if (grant === "authorization_code") {
        const code = form.get("code") ?? "",
          verifier = form.get("code_verifier") ?? "";
        if (
          !/^wfc_[\w-]{43}$/.test(code) ||
          !/^[\w.~-]{43,128}$/.test(verifier) ||
          audience !== resource ||
          form.has("scope")
        )
          return error("invalid_grant");
        result = await execute<Result>("select weft.oauth_redeem($1,$2,$3,$4,$5,$6,$7) as result", [
          client,
          digest(code),
          verifier,
          resource,
          form.get("redirect_uri"),
          ...hashes,
        ]);
      } else if (grant === "refresh_token") {
        const token = form.get("refresh_token") ?? "";
        if (!/^wfr_[\w-]{43}$/.test(token) || (audience !== null && audience !== resource))
          return error("invalid_grant");
        const requested = level(form.get("scope"));
        if (requested === "invalid") return error("invalid_scope");
        result = await execute<Result>("select weft.oauth_rotate($1,$2,$3,$4,$5,$6) as result", [
          client,
          digest(token),
          resource,
          requested,
          ...hashes,
        ]);
      } else return error("unsupported_grant_type");
      if (!result) return error("invalid_grant");
      if ("error" in result) return error(result.error);
      return json({
        token_type: "Bearer",
        access_token: access,
        refresh_token: refresh,
        expires_in: result.expires_in,
        scope: result.level === "write" ? "read write" : "read",
      });
    } catch (cause) {
      if (signal.aborted) return error("invalid_request", 408);
      if (cause instanceof SyntaxError || cause instanceof TypeError)
        return error("invalid_request");
      return error("temporarily_unavailable", 503);
    } finally {
      release();
    }
  };
}
