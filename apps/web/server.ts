// SPDX-License-Identifier: AGPL-3.0-only
// Guard the streaming routes before Next.js parses their HTTP method or body.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { sweepOfficialPluginStages, WHATSAPP_BYTES } from "@weft/core";
import {
  admission,
  checkReturnStartup,
  createOAuthResponder,
  createPool,
  sourceNetwork,
} from "@weft/core/mcp";
import next from "next";
import { authorizePacing } from "./lib/authorize-pacing.ts";
import { businessPool, pluginHostPool, runtimePool } from "./lib/database.ts";
import { destinationCookie } from "./lib/destination.ts";
import { EDGE_HEADER, edgeSecret, throughEdge } from "./lib/edge.ts";

const FILE_ROUTE =
  /^\/(?:plugins\/conversations\/[^/]+\/files|contacts\/[^/]+\/files|files\/c\/download|files\/s\/download|files\/s\/preview)\/?$/;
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
// Like Next's start-server, give Server Actions the server's own HTTP origin.
// Otherwise redirect() uses the edge's HTTPS scheme on our plain HTTP port.
if (hostname === "0.0.0.0" || hostname === "127.0.0.1") {
  process.env.__NEXT_PRIVATE_ORIGIN = `http://127.0.0.1:${port}`;
}
await checkReturnStartup(
  ...[runtimePool(), businessPool(), pluginHostPool()].filter((pool) => pool !== undefined),
);
await sweepOfficialPluginStages();
// The app is always this folder, whatever folder the process starts in.
const app = next({ dev: false, dir: fileURLToPath(new URL(".", import.meta.url)), hostname, port });
await app.prepare();
const handle = app.getRequestHandler();

const authorizeRate = 16;
const paceAuthorize = authorizePacing(authorizeRate);
const enter = admission(
  new Map([
    ["authorize", { rate: authorizeRate, active: 12, networkRate: 4, networkActive: 4 }],
    ["review", { rate: 10, active: 16 }],
    ["decision", { rate: 5, active: 8 }],
  ]),
);
let backchannel: ReturnType<typeof createOAuthResponder> | undefined;
async function oauth(request: IncomingMessage, response: ServerResponse) {
  const { WEFT_DATABASE_URL: url, WEFT_COMPANY_ID: company, WEFT_BASE_URL: issuer } = process.env;
  const secret = edgeSecret();
  if (!url || !company || !issuer || !secret) return response.writeHead(503).end();
  backchannel ??= createOAuthResponder(createPool(url, { max: 2 }), company, issuer, secret);
  // Most traffic during a flood is refused before a body is needed.
  // Leave the native stream alone until the handler admits this request.
  let body: Request["body"];
  const answer = await backchannel({
    url: issuer + request.url,
    method: request.method ?? "GET",
    headers: {
      get(name) {
        const value = request.headers[name];
        return typeof value === "string" ? value : null;
      },
      has: (name) => request.headers[name] !== undefined,
    },
    get signal() {
      const controller = new AbortController();
      response.once("close", () => controller.abort());
      return controller.signal;
    },
    get body() {
      if (request.method !== "POST") return null;
      body ??= Readable.toWeb(request) as Request["body"];
      return body;
    },
  });
  // Node can dispatch a refusal before its HTTP parser has finished the
  // current buffer. Give it one turn, never wait for more body bytes.
  if (answer.status === 429 && !request.complete) await setImmediate();
  if (response.destroyed) return;
  if (!request.complete) response.setHeader("connection", "close");
  response.writeHead(answer.status, answer.headers).end(answer.body);
}

createServer((request, response) => {
  // Overwrite any caller-supplied value, including on local, edge-free installs.
  request.headers["x-weft-peer"] = request.socket.remoteAddress;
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
  const whatsapp = /^\/api\/connectors\/whatsapp\/?$/.test(pathname);
  const openwa = /^\/api\/connectors\/openwa\/?$/.test(pathname);
  const webhook = openwa || whatsapp || /^\/api\/connectors\/?$/.test(pathname);
  const mail = /^\/api\/connectors\/mail\/?$/.test(pathname);
  const overflow =
    mail && request.method === "GET" && request.headers["x-weft-mail-overflow"] === "1";
  if (mail || webhook || consent || FILE_ROUTE.test(pathname)) {
    const headers = new Headers();
    const sent = request.headers[EDGE_HEADER];
    if (typeof sent === "string") headers.set(EDGE_HEADER, sent);
    let status: number | undefined;
    try {
      if (!throughEdge(headers, edgeSecret())) status = 403;
      else if (request.method !== "POST" && !overflow && !(whatsapp && request.method === "GET"))
        status = 405;
      // The mail handler checks the declared length before reading so it
      // can count an oversized event against the live mailbox binding.
      else if (
        webhook &&
        Number(request.headers["content-length"]) >
          (whatsapp || openwa ? WHATSAPP_BYTES : 1024 * 1024) &&
        !(whatsapp && /^sha256=[a-f0-9]{64}$/.test(String(request.headers["x-hub-signature-256"])))
      )
        status = 413;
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
  if ((mail || webhook || consent || confirmation) && !request.complete) {
    const timeout = setTimeout(
      () => {
        if (request.complete || response.headersSent) return;
        response.writeHead(408, { "cache-control": "no-store", connection: "close" }).end();
      },
      mail ? 120000 : webhook ? 10000 : 2000,
    );
    const clear = () => clearTimeout(timeout);
    request.once("end", clear);
    response.once("close", clear);
  }
  function dispatch() {
    void handle(request, response).catch(() => {
      if (response.headersSent) response.destroy();
      else response.writeHead(500).end();
    });
  }
  // The framework shares its event loop with sign-in and contacts. Space
  // admitted anonymous lookups at the route rate instead of starting an
  // entire burst in one turn. Each waiter already holds an admission slot
  // and its deadline is running. An isolated lookup starts immediately.
  if (anonymousAuthorize && request.method === "GET") {
    response.once("close", paceAuthorize(dispatch));
    return;
  }
  dispatch();
}).listen(port, hostname);
