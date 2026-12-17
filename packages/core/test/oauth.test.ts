// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type pg from "pg";
import { expect, it, vi } from "vitest";
import { createOAuthBackchannel, createOAuthResponder, registeredRedirect } from "../src/oauth.ts";

const issuer = "https://crm.example.test";
const edge = randomBytes(32).toString("base64url");
const headers = { "x-weft-edge-secret": edge, "x-weft-client-ip": "192.0.2.1" };
const connect = vi.fn(() => {
  throw new Error("unexpected database access");
});
const server = () => createOAuthBackchannel({ connect } as unknown as pg.Pool, "", issuer, edge);
const post = (path: string, body: string, custom = headers) =>
  new Request(issuer + path, {
    method: "POST",
    headers: {
      ...custom,
      "content-type":
        path === "/oauth/register" ? "application/json" : "application/x-www-form-urlencoded",
    },
    body,
  });

it("refuses excess registrations without opening the incoming stream", async () => {
  const handle = server();
  const request = post("/oauth/register", "{}");
  const read = vi.spyOn(request, "body", "get");
  expect((await handle(request)).status).toBe(400);
  expect(read).toHaveBeenCalledOnce();
  expect((await handle(request)).status).toBe(429);
  expect(read).toHaveBeenCalledOnce();
});

it("keeps the native reply identical and refuses excess requests before stream setup", async () => {
  const native = createOAuthResponder({ connect } as unknown as pg.Pool, "", issuer, edge);
  const fetchHandler = server();
  for (const path of [
    "/.well-known/oauth-authorization-server",
    "/oauth/register",
    "/oauth/revoke",
  ]) {
    const make = () =>
      path.startsWith("/oauth/") ? post(path, "{}") : new Request(issuer + path, { headers });
    const reply = await native(make());
    const response = await fetchHandler(make());
    expect(reply.status).toBe(response.status);
    expect(reply.headers).toEqual(Object.fromEntries(response.headers));
    expect(reply.body ?? "").toBe(await response.text());
  }
  const next = post("/oauth/register", "{}");
  const signal = vi.spyOn(next, "signal", "get");
  const body = vi.spyOn(next, "body", "get");
  expect(await native(next)).toMatchObject({
    status: 429,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
    body: '{"error":"slow_down"}',
  });
  expect(signal).not.toHaveBeenCalled();
  expect(body).not.toHaveBeenCalled();
  expect(connect).not.toHaveBeenCalled();
});

it("publishes one issuer, S256 and public clients without accessing a database", async () => {
  const handle = server();
  const response = await handle(
    new Request(`${issuer}/.well-known/oauth-authorization-server`, { headers }),
  );
  expect(await response.json()).toEqual({
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    revocation_endpoint: `${issuer}/oauth/revoke`,
    scopes_supported: ["read", "write"],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    authorization_response_iss_parameter_supported: true,
  });
  const resource = await handle(
    new Request(`${issuer}/.well-known/oauth-protected-resource/mcp`, { headers }),
  );
  expect(await resource.json()).toEqual({
    resource: `${issuer}/mcp`,
    authorization_servers: [issuer],
    bearer_methods_supported: ["header"],
    scopes_supported: ["read", "write"],
  });
  expect(connect).not.toHaveBeenCalled();
});

it("accepts only canonical callbacks and varies only a loopback IP port", () => {
  const https = "https://app.example.test/callback";
  expect(registeredRedirect(https, https)).toBe(true);
  for (const path of [`${https}/`, `${https}?q=1`, "https://app.example.test:8443/callback"])
    expect(registeredRedirect(https, path)).toBe(false);
  for (const host of ["127.0.0.1", "[::1]"]) {
    const base = `http://${host}`;
    expect(registeredRedirect(`${base}/cb`, `${base}:55100/cb`)).toBe(true);
    expect(registeredRedirect(`${base}/cb`, `${base}:55100/other`)).toBe(false);
  }
  expect(registeredRedirect("http://localhost:8111/", "http://localhost:8111/")).toBe(true);
  expect(registeredRedirect("http://localhost:8111/", "http://localhost:8112/")).toBe(false);
  expect(registeredRedirect("https://127.0.0.1/", "https://127.0.0.1:8112/")).toBe(false);
  for (const invalid of [
    "http://app.example.test/",
    "https://user@app.example.test/",
    "https://app.example.test/a/../callback",
    "https://APP.example.test/",
    "http://127.1/cb",
    "https://app.example.test:443/callback",
    `${https}#`,
    `${https}#x`,
    `${https}?%63ode=a`,
    `${https}?state`,
    `${https}?iss=x`,
    `${https}?error=x`,
    `${https}?q=%`,
    `${https}?access_token=x`,
  ]) {
    expect(registeredRedirect(invalid, invalid)).toBe(false);
  }
});

it("refuses bad forms, oversize bodies, secrets and untrusted addresses before the pool", async () => {
  const path = "/oauth/token";
  for (const request of [
    post(path, "client_id=1&client_id=2"),
    post(path, "client_secret=x"),
    post(`${path}?code=x`, ""),
    post(path, "x".repeat(262145)),
    post(path, "%", { ...headers, "x-weft-edge-secret": "wrong" }),
    post(
      "/oauth/register",
      JSON.stringify({
        client_name: "Example",
        redirect_uris: [`${issuer}/`],
        token_endpoint_auth_method: "client_secret_basic",
      }),
    ),
  ]) {
    const response = await server()(request);
    expect([400, 403, 413]).toContain(response.status);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  }
  expect(connect).not.toHaveBeenCalled();
  const config = readFileSync(
    new URL("../../../deploy/test-server/Caddyfile", import.meta.url),
    "utf8",
  );
  expect(config.match(/request>uri delete/g)).toHaveLength(2);
});

it("caps requests per route and address before reading and releases an aborted stream", async () => {
  const handle = server();
  for (let i = 0; i < 5; i++) expect((await handle(post("/oauth/token", ""))).status).toBe(400);
  expect((await handle(post("/oauth/token", ""))).status).toBe(429);
  const controller = new AbortController();
  const cancel = vi.fn();
  const request = new Request(`${issuer}/oauth/register`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    signal: controller.signal,
    body: new ReadableStream({ cancel }),
    duplex: "half",
  });
  const waiting = handle(request);
  expect((await handle(post("/oauth/register", ""))).status).toBe(429);
  controller.abort();
  expect((await waiting).status).toBe(408);
  expect(cancel).toHaveBeenCalledOnce();
  expect(connect).not.toHaveBeenCalled();
});
