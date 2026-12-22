// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { createTestDatabase } from "@weft/core/testing";
import { expect, it } from "vitest";
import { assistantFixture } from "../../core/src/assistant-demo.ts";
import { endpoint } from "../src/server.ts";

// Shared-runner CI duration reached 4403 ms, including database creation.
it("keeps capacity for a real read while two networks present unproven uploads", async () => {
  const db = await createTestDatabase();
  try {
    const f = await assistantFixture(db);
    const edge = randomBytes(32).toString("hex");
    const server = endpoint(f.assistant, f.company, "https://crm.example.test", edge);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected TCP");
      const headers = {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "x-weft-edge-secret": edge,
        "mcp-protocol-version": "2025-11-25",
      };
      // Present incomplete streams directly to the handler in one event-loop turn.
      // None should be consumed, even when the network has spare capacity.
      const handler = server.listeners("request")[0];
      if (!handler) throw new Error("Missing handler");
      const uploads = Array.from({ length: 32 }, async (_, i) => {
        const req = new IncomingMessage(new Socket());
        req.url = "/mcp";
        req.method = "POST";
        const authorization = "Bearer wfa_" + randomBytes(32).toString("base64url");
        req.headers = {
          ...headers,
          authorization,
          "x-weft-client-ip": `2001:db8:${1 + (i % 2)}::${i}`,
        };
        req.headersDistinct = { authorization: [authorization] };
        req.push(Buffer.from("{"));
        const res = new ServerResponse(req);
        await handler(req, res);
        expect(req.readableDidRead).toBe(false);
        if (res.statusCode === 429) expect(res.getHeader("retry-after")).toBe("1");
        return res.statusCode;
      });
      const response = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
        method: "POST",
        headers: {
          ...headers,
          "x-weft-client-ip": "2001:db8:3::1",
          authorization: "Bearer " + f.token,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "site_list", arguments: {} },
        }),
      });
      const statuses = await Promise.all(uploads);
      expect(statuses.filter((s) => s === 401)).toHaveLength(8);
      expect(statuses.filter((s) => s === 429)).toHaveLength(24);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { result: { content: { text: string }[] } };
      expect(JSON.parse(body.result.content[0]?.text ?? "{}").rows).toContainEqual({
        id: f.siteId,
        name: "Demo",
      });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  } finally {
    await db.drop();
  }
}, 15_000);
