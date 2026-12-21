// SPDX-License-Identifier: AGPL-3.0-only
import { hkdfSync, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { isIP } from "node:net";
import { setImmediate } from "node:timers/promises";
import {
  admission,
  digest,
  headers,
  origin,
  protectedResourceMetadata,
  sourceNetwork,
} from "@weft/core/mcp";
import { salesDiscoveryBarrier } from "@weft/core/mcp-writes";
import { isPluginMcpTool, pluginMcpTools } from "@weft/core/plugin-mcp-tools";
import type pg from "pg";
import { admit, InvalidToken, salesAccess, session, type Transaction } from "./database.ts";
import { dispatch, type Reply } from "./protocol.ts";
import { Oversize, readTool, tools } from "./reads.ts";
import { runOperation } from "./writes.ts";

function receive(req: IncomingMessage, signal: AbortSignal) {
  return new Promise<Buffer | number>((resolve) => {
    const parts: Buffer[] = [];
    let size = 0;
    const finish = (answer: Buffer | number) => {
      signal.removeEventListener("abort", stop);
      req.off("data", chunk);
      req.pause();
      resolve(answer);
    };
    const stop = () => finish(408);
    function chunk(bytes: Buffer) {
      size += bytes.length;
      if (size > 256000) finish(413);
      else parts.push(bytes);
    }
    signal.addEventListener("abort", stop, { once: true });
    req.once("error", stop);
    req.once("end", () => finish(Buffer.concat(parts)));
    req.on("data", chunk);
  });
}

export function endpoint(
  pool: pg.Pool,
  company: string,
  issuer: string,
  edge: string,
  pluginTools = pluginMcpTools(pool, process.env.WEFT_PLUGIN_ARTEFACT_STORE),
) {
  origin(issuer);
  if (edge.length < 32) throw new Error("Missing edge secret");
  const key = Buffer.from(hkdfSync("sha256", edge, company, "weft pagination", 32));
  const discovery = salesDiscoveryBarrier();
  const stateKey = Buffer.from(hkdfSync("sha256", edge, company, "weft confirmation", 32));
  const enter = admission(
    new Map([["mcp", { rate: 50, active: 32, networkRate: 10, networkActive: 4 }]]),
  );
  const active = new Map<string, number>();
  const negative = new Map<string, number>();
  const resource = issuer + "/.well-known/oauth-protected-resource/mcp";
  return createServer(async (req, res) => {
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
    function send(status: number, body?: unknown) {
      if (res.destroyed || res.writableEnded) return;
      if (status === 429) res.setHeader("retry-after", "1");
      if (!req.complete) res.setHeader("connection", "close");
      if (body !== undefined) res.setHeader("content-type", "application/json");
      res.writeHead(status).end(JSON.stringify(body));
    }
    function challenge(error?: "invalid_token" | "insufficient_scope") {
      const write = error === "insufficient_scope";
      res.setHeader(
        "www-authenticate",
        `Bearer resource_metadata="${resource}", scope="${write ? "read write" : "read"}"${error ? ', error="' + error + '"' : ""}`,
      );
      send(write ? 403 : 401);
    }
    const h = req.headers;
    const ip = h["x-weft-client-ip"];
    if (
      !timingSafeEqual(digest(String(h["x-weft-edge-secret"] ?? "")), digest(edge)) ||
      typeof ip !== "string" ||
      !isIP(ip) ||
      ip.includes("%") ||
      (h.origin !== undefined && h.origin !== issuer)
    )
      return send(403);
    if (req.url === "/.well-known/oauth-protected-resource/mcp" && req.method === "GET")
      return send(200, protectedResourceMetadata(issuer));
    if (req.url !== "/mcp") return send(404);
    if (req.method !== "POST") {
      res.setHeader("allow", "POST");
      return send(405);
    }
    const leave = enter("mcp", sourceNetwork(ip));
    if (!leave) {
      // Let the parser finish bytes already in the current read. A slow
      // upload still gets a refusal and a closed connection on this turn.
      if (!req.complete) await setImmediate();
      return send(429);
    }
    const disconnect = new AbortController();
    const signal = AbortSignal.any([disconnect.signal, AbortSignal.timeout(10000)]);
    res.once("close", () => disconnect.abort());
    const timeout = setTimeout(() => send(504), 10000);
    let hash: string | undefined;
    try {
      const token = /^Bearer (wf[ak]_[a-z\d_-]{43})$/i.exec(h.authorization ?? "")?.[1];
      if (!token || !/^wf[ak]_/.test(token) || req.headersDistinct.authorization?.length !== 1)
        return challenge(h.authorization ? "invalid_token" : undefined);
      const id = digest(token).toString("hex");
      const until = negative.get(id);
      if (until && until > Date.now()) {
        negative.delete(id);
        negative.set(id, until);
        return challenge("invalid_token");
      }
      if ((active.get(id) ?? 0) >= 4) return send(429);
      hash = id;
      active.set(id, (active.get(id) ?? 0) + 1);
      if (h["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json")
        return send(415);
      const accept = h.accept?.split(",").map((s) => s.split(";")[0]?.trim().toLowerCase());
      if (!accept?.includes("application/json") || !accept.includes("text/event-stream"))
        return send(406);
      if (Number(h["content-length"]) > 256000) return send(413);
      // Count authenticated uploads, including abandoned ones. Release the pool
      // client before streaming. Each read and usage transaction binds again.
      const identity = await session(pool, company, token, signal, (tx) => tx(admit));
      if (!identity) return send(429);
      signal.throwIfAborted();
      const bytes = await receive(req, AbortSignal.any([signal, AbortSignal.timeout(2000)]));
      if (typeof bytes === "number") return send(bytes);
      let body: unknown;
      try {
        body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      } catch {
        return send(400, { jsonrpc: "2.0", error: { code: -32700, message: "Parse error" } });
      }
      const message = body as { method?: unknown; params?: { name?: unknown } } | null;
      const name = message?.params?.name;
      const pluginCall =
        message?.method === "tools/call" && typeof name === "string" && isPluginMcpTool(name);
      const respond = async (transaction: Transaction): Promise<Reply> => {
        const reply = await dispatch(
          h,
          body,
          identity.level,
          (tool, args, state, binding) =>
            !tools.some((t) => t.name === tool)
              ? runOperation(
                  pool,
                  transaction,
                  { ...identity, company, issuer, key: stateKey },
                  token,
                  tool,
                  args,
                  state,
                  binding,
                )
              : transaction((client) =>
                  readTool(client, { ...identity, company, issuer, key }, tool, args),
                ),
          (writes, listing) => salesAccess(transaction, writes, listing ? discovery : undefined),
          () => pluginTools(company, token, signal, transaction, pluginCall ? name : undefined),
        );
        if (
          reply.status === 200 &&
          reply.body &&
          typeof reply.body === "object" &&
          "result" in reply.body &&
          !(
            reply.body.result &&
            typeof reply.body.result === "object" &&
            "isError" in reply.body.result
          )
        ) {
          await transaction((client) =>
            client.query("select weft.record_assistant_use($1)", [identity.connection]),
          );
        }
        return reply;
      };
      // A sandbox launch must not reserve a database connection. Each plugin
      // transaction still uses the normal credential proof and CancelRequest.
      const answer = pluginCall
        ? await respond((work) => session(pool, company, token, signal, (tx) => tx(work)))
        : await session(pool, company, token, signal, respond);
      if (answer.scope) return challenge("insufficient_scope");
      send(answer.status, answer.body);
    } catch (error) {
      if (error instanceof InvalidToken && hash) {
        if (negative.size >= 10000) negative.delete(negative.keys().next().value as string);
        negative.set(hash, Date.now() + 60000);
        return challenge("invalid_token");
      }
      send(signal.aborted ? 504 : error instanceof Oversize ? 413 : 503);
    } finally {
      clearTimeout(timeout);
      leave();
      if (hash) {
        const left = (active.get(hash) ?? 1) - 1;
        if (left) active.set(hash, left);
        else active.delete(hash);
      }
    }
  });
}
