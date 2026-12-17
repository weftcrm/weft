// SPDX-License-Identifier: AGPL-3.0-only
// Guard the streaming routes before Next.js parses their HTTP method or body.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { sweepOfficialPluginStages } from "@weft/core";
import {
  admission,
  createOAuthBackchannel,
  createPool,
  headers as oauthHeaders,
  registeredAuthorization,
  sourceNetwork,
} from "@weft/core/mcp";
import next from "next";
import { resolveLocale } from "./i18n/locale.ts";
import { authorizePacing } from "./lib/authorize-pacing.ts";
import { destinationCookie } from "./lib/destination.ts";
import { EDGE_HEADER, edgeSecret, throughEdge } from "./lib/edge.ts";
import { oauthPage } from "./lib/oauth-page.ts";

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

const authorizeRate = 16;
const paceAuthorize = authorizePacing(authorizeRate);
const enter = admission(
  new Map([
    ["authorize", { rate: authorizeRate, active: 12, networkRate: 4, networkActive: 4 }],
    ["review", { rate: 10, active: 16 }],
    ["decision", { rate: 5, active: 8 }],
  ]),
);
let runtime: ReturnType<typeof createPool> | undefined;
function oauthPool(url: string) {
  runtime ??= createPool(url, { max: 2 });
  return runtime;
}

let backchannel: ReturnType<typeof createOAuthBackchannel> | undefined;
async function oauth(request: IncomingMessage, response: ServerResponse) {
  const { WEFT_DATABASE_URL: url, WEFT_COMPANY_ID: company, WEFT_BASE_URL: issuer } = process.env;
  const secret = edgeSecret();
  if (!url || !company || !issuer || !secret) return response.writeHead(503).end();
  backchannel ??= createOAuthBackchannel(oauthPool(url), company, issuer, secret);
  const headers = new Headers();
  for (const key of [EDGE_HEADER, "x-weft-client-ip", "authorization", "content-type"]) {
    const value = request.headers[key];
    if (typeof value === "string") headers.set(key, value);
  }
  // Most traffic during a flood is refused before a body is needed.
  // Leave the native stream alone until the handler admits this request.
  let body: Request["body"];
  let controller: AbortController | undefined;
  const answer = await backchannel({
    url: issuer + request.url,
    method: request.method ?? "GET",
    headers,
    get signal() {
      if (!controller) {
        const active = new AbortController();
        if (response.destroyed) active.abort();
        else response.once("close", () => active.abort());
        controller = active;
      }
      return controller.signal;
    },
    get body() {
      if (request.method !== "POST") return null;
      body ??= Readable.toWeb(request) as Request["body"];
      return body;
    },
  });
  // Let Node finish parsing an already buffered request after an early
  // refusal. A partial upload still gets a closed connection on this turn.
  if (!request.complete && answer.status === 429) await nextTurn();
  if (!request.complete) response.setHeader("connection", "close");
  await sendOAuth(response, answer);
}

async function sendOAuth(response: ServerResponse, answer: Response) {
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
    // Reject unregistered pairs without starting a framework render on
    // the same event loop as sign-in. Never redirect or set cookies here.
    // The full handler rechecks every match against the live registration.
    const authorize = async () => {
      const { WEFT_DATABASE_URL: url, WEFT_COMPANY_ID: company } = process.env;
      if (
        !request.headers.cookie &&
        !request.headers["next-action"] &&
        url &&
        company &&
        edgeSecret()
      ) {
        const search = new URL(request.url ?? "", "https://localhost").search;
        const registered = await registeredAuthorization(oauthPool(url), company, search);
        if (response.destroyed || response.writableEnded) return;
        if (!registered) {
          const locale = resolveLocale({ acceptLanguage: request.headers["accept-language"] });
          return sendOAuth(
            response,
            oauthPage(new Response(null, { status: 400, headers: oauthHeaders }), locale),
          );
        }
      }
      dispatch();
    };
    response.once(
      "close",
      paceAuthorize(() => {
        void authorize().catch(() => {
          if (!response.headersSent) response.writeHead(503, oauthHeaders).end();
          else response.destroy();
        });
      }),
    );
    return;
  }
  dispatch();
}).listen(port, hostname);
