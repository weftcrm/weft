// SPDX-License-Identifier: AGPL-3.0-only
import { createServer, type Socket } from "node:net";
import { describe, expect, it } from "vitest";
import { createPool } from "../src/index.ts";

describe("runtime pool", () => {
  it("gives up on a server that never answers within the connection timeout", async () => {
    // A server that accepts connections and never says anything, like a stalled database.
    const sockets: Socket[] = [];
    const server = createServer((socket) => {
      sockets.push(socket);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const pool = createPool(`postgres://weft_runtime@127.0.0.1:${port}/weft`, {
      connectionTimeoutMillis: 300,
    });
    try {
      const started = Date.now();
      const error = await pool.query("select 1").catch((caught: unknown) => caught);
      expect(String(error)).toMatch(/connection timeout/);
      expect(Date.now() - started).toBeLessThan(3_000);
    } finally {
      await pool.end();
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
