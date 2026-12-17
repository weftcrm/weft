// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { Agent, request } from "node:http";
import type pg from "pg";
import { expect, it, vi } from "vitest";
import { endpoint } from "../src/server.ts";

it("reuses a connection after a rate-limited POST but closes an unfinished upload", async () => {
  const connect = vi.fn();
  const edge = randomBytes(32).toString("hex");
  const server = endpoint(
    { connect } as unknown as pg.Pool,
    randomUUID(),
    "https://crm.example.test",
    edge,
  );
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP");
    const post = async (partial = false) => {
      const req = request(`http://127.0.0.1:${address.port}/mcp`, {
        agent,
        method: "POST",
        headers: {
          "x-weft-client-ip": "192.0.2.1",
          "x-weft-edge-secret": edge,
          "content-length": 2,
        },
      });
      const reply = once(req, "response");
      if (partial) req.write("{");
      else req.end("{}");
      const [response] = await reply;
      response.resume();
      await once(response, "end");
      return {
        status: response.statusCode,
        connection: response.headers.connection,
        reused: req.reusedSocket,
      };
    };
    // Missing credentials still count towards the network limit.
    for (let i = 0; i < 10; i++) expect((await post()).status).toBe(401);
    expect(await post()).toMatchObject({ status: 429, connection: "keep-alive" });
    expect(await post()).toMatchObject({ status: 429, reused: true });
    expect(await post(true)).toMatchObject({ status: 429, connection: "close" });
    expect(connect).not.toHaveBeenCalled();
  } finally {
    agent.destroy();
    server.closeAllConnections();
    server.close();
  }
});

it("rejects malformed, untrusted or oversized requests before acquiring a connection", async () => {
  const connect = vi.fn(async () => {
    throw new Error("Unexpected pool access");
  });
  const issuer = "https://crm.example.test";
  const edge = randomBytes(32).toString("hex");
  const server = endpoint({ connect } as unknown as pg.Pool, randomUUID(), issuer, edge);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP");
    const url = `http://127.0.0.1:${address.port}/mcp`;
    const headers = {
      "x-weft-client-ip": "192.0.2.1",
      "x-weft-edge-secret": edge,
      authorization: `Bearer wfa_${randomBytes(32).toString("base64url")}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    };
    const post = (extra: Record<string, string>, body = "{}") =>
      fetch(url, { method: "POST", headers: { ...headers, ...extra }, body });
    const malformed = await post({ authorization: "Bearer bogus" });
    expect(malformed.status).toBe(401);
    expect(malformed.headers.get("www-authenticate")).toContain('error="invalid_token"');
    expect((await post({ "x-weft-edge-secret": "wrong" })).status).toBe(403);
    expect((await post({ origin: "https://other.example.test" })).status).toBe(403);
    expect((await post({ accept: "text/plain" })).status).toBe(406);
    expect((await post({ "content-type": "text/plain" })).status).toBe(415);
    expect((await post({}, "a".repeat(256001))).status).toBe(413);
    expect(connect).not.toHaveBeenCalled();
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
