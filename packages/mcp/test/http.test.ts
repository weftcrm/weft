// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import type pg from "pg";
import { expect, it, vi } from "vitest";
import { endpoint } from "../src/server.ts";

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
