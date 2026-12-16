// SPDX-License-Identifier: AGPL-3.0-only
// Guard the streaming routes before Next.js parses their HTTP method or body.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { sweepOfficialPluginStages } from "@weft/core";
import { admission, createOAuthBackchannel, createPool, sourceNetwork } from "@weft/core/mcp";
import next from "next";
import { destinationCookie } from "./lib/destination.ts";
import { EDGE_HEADER, edgeSecret, throughEdge } from "./lib/edge.ts";

const FILE_ROUTE = /^\/(?:contacts\/[^/]+\/files|files\/c\/download)\/?$/;
const rawPort = process.env.PORT ?? "3000";
const port = /^\d{1,5}$/.test(rawPort) ? Number(rawPort) : 0;
if (port < 1 || port > 65_535) throw new Error("PORT must be a TCP port");
const jobsUrl = process.env.WEFT_JOBS_DATABASE_URL?.trim();
if (!jobsUrl && (process.env.WEFT_DATABASE_URL || process.env.WEFT_BUSINESS_DATABASE_URL)) {
  throw new Error("WEFT_JOBS_DATABASE_URL is required for official plugin verification");
}
if (jobsUrl && (!/^postgres(?:ql)?:\/\//i.test(jobsUrl) || !URL.canParse(jobsUrl))) {
  throw new Error("WEFT_JOBS_DATABASE_URL must be a PostgreSQL connection URL");
}
const hostname = process.env.WEFT_LISTEN_HOST ?? "127.0.0.1";
await sweepOfficialPluginStages();
// The app is always this folder, whatever folder the process starts in.
const app = next({ dev: false, dir: fileURLToPath(new URL(".", import.meta.url)), hostname, port });
await app.prepare();
const handle = app.getRequestHandler();

const enter = admission(
  new Map([
    ["authorize", { rate: 16, active: 12, networkRate: 4, networkActive: 4 }],
    ["review", { rate: 10, active: 16 }],
    ["decision", { rate: 5, active: 8 }],
  ]),
);
let backchannel: ReturnType<typeof createOAuthBackchannel> | undefined;
async function oauth(request: IncomingMessage, response: ServerResponse) {
  const { WEFT_DATABASE_URL: url, WEFT_COMPANY_ID: company, WEFT_BASE_URL: issuer } = process.env;
  const secret = edgeSecret();
  if (!url || !company || !issuer || !secret) return response.writeHead(503).end();
  backchannel ??= createOAuthBackchannel(createPool(url, { max: 2 }), company, issuer, secret);
  const controller = new AbortController();
  response.once("close", () => controller.abort());
  const headers = new Headers();
  for (const [key, value] of Object.entries(request.headers)) {
    if (typeof value === "string") headers.set(key, value);
  }
  const answer = await backchannel(
    new Request(issuer + request.url, {
      method: request.method ?? "GET",
      headers,
      signal: controller.signal,
      ...(request.method === "POST"
        ? { duplex: "half" as const, body: Readable.toWeb(request) as ReadableStream<Uint8Array> }
        : {}),
    }),
  );
  if (!request.complete) response.setHeader("connection", "close");
  response
    .writeHead(answer.status, Object.fromEntries(answer.headers))
    .end(Buffer.from(await answer.arrayBuffer()));
}

createServer((request, response) => {
  const pathname = (request.url ?? "").split("?", 1)[0] ?? "";
  if (
    /^\/oauth\/(token|revoke|register)$/.test(pathname) ||
    pathname.startsWith("/.well-known/oauth-")
  ) {
    void oauth(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(503).end();
      else response.destroy();
    });
    return;
  }
  const confirmation = pathname.startsWith("/confirm/");
  // Keep the framework and its session pool out of anonymous bursts.
  // The consent handler still checks all requests, including cookie holders.
  const anonymousAuthorize =
    pathname === "/oauth/authorize" &&
    !/(?:^|;\s*)(?:__Secure-)?weft\.session_token=[^;\s]/.test(request.headers.cookie ?? "");
  if (confirmation || anonymousAuthorize) {
    const ip = request.headers["x-weft-client-ip"];
    const sent = request.headers[EDGE_HEADER];
    const headers = new Headers();
    if (typeof sent === "string") headers.set(EDGE_HEADER, sent);
    if (
      typeof ip !== "string" ||
      !isIP(ip) ||
      ip.includes("%") ||
      !throughEdge(headers, edgeSecret())
    ) {
      response.writeHead(403).end();
      return;
    }
    const release = enter(
      anonymousAuthorize ? "authorize" : request.method === "POST" ? "decision" : "review",
      sourceNetwork(ip),
    );
    if (!release) {
      response.writeHead(429).end();
      return;
    }
    response.once("close", release);
    if (
      confirmation &&
      request.method === "GET" &&
      !request.headers.cookie &&
      !request.headers["next-action"]
    ) {
      const base = process.env.WEFT_BASE_URL;
      if (base?.startsWith("https://")) {
        const keep = destinationCookie(pathname, true);
        if (keep) response.setHeader("set-cookie", keep);
        response
          .writeHead(303, { "cache-control": "no-store", location: new URL("/sign-in", base).href })
          .end();
        return;
      }
    }
  }
  if (confirmation || pathname.startsWith("/oauth/")) {
    const timeout = setTimeout(() => {
      if (!response.headersSent) response.writeHead(504).end();
      else response.destroy();
    }, 10000);
    response.once("close", () => clearTimeout(timeout));
  }
  const consent = /^\/oauth\/(consent|keys)\/?$/.test(pathname);
  if (consent || FILE_ROUTE.test(pathname)) {
    const headers = new Headers();
    const sent = request.headers[EDGE_HEADER];
    if (typeof sent === "string") headers.set(EDGE_HEADER, sent);
    let status: number | undefined;
    try {
      if (!throughEdge(headers, edgeSecret())) status = 403;
      else if (request.method !== "POST") status = 405;
      else if (consent && Number(request.headers["content-length"]) > 4096) status = 413;
    } catch {
      status = 503;
    }
    if (status !== undefined) {
      response.setHeader("cache-control", "no-store");
      if (status === 405) response.setHeader("allow", "POST");
      response.writeHead(status).end();
      return;
    }
  }
  // Bound slow uploads before the framework can buffer a copy. Once the body
  // is complete, the normal database deadlines govern the response.
  if ((consent || confirmation) && !request.complete) {
    const timeout = setTimeout(() => {
      if (request.complete || response.headersSent) return;
      response.writeHead(408, { "cache-control": "no-store", connection: "close" }).end();
    }, 2000);
    const clear = () => clearTimeout(timeout);
    request.once("end", clear);
    response.once("close", clear);
  }
  void handle(request, response).catch(() => {
    if (response.headersSent) response.destroy();
    else response.writeHead(500).end();
  });
}).listen(port, hostname);
