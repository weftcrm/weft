// SPDX-License-Identifier: AGPL-3.0-only
// Guard the streaming routes before Next.js parses their HTTP method or body.
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { sweepOfficialPluginStages } from "@weft/core";
import next from "next";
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

createServer((request, response) => {
  const pathname = (request.url ?? "").split("?", 1)[0] ?? "";
  const consent = /^\/oauth\/consent\/?$/.test(pathname);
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
  if (consent && !request.complete) {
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
