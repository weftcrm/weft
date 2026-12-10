// SPDX-License-Identifier: AGPL-3.0-only
import { createServer, type Socket } from "node:net";
import { POOL_TIMEOUTS } from "@weft/core";
import { NextRequest } from "next/server";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import StatusPage, { dynamic, generateMetadata } from "../app/stato/page";
import { closeRuntimePool } from "../lib/database";
import { proxy } from "../proxy";
import { resetFakeRequest } from "./fake-request";

vi.mock("next/headers", () => import("./fake-request"));

describe("status page", () => {
  let saved: string | undefined;
  beforeEach(() => {
    resetFakeRequest();
    saved = process.env.WEFT_DATABASE_URL;
    delete process.env.WEFT_DATABASE_URL;
  });
  afterEach(async () => {
    await closeRuntimePool();
    vi.restoreAllMocks();
    if (saved === undefined) delete process.env.WEFT_DATABASE_URL;
    else process.env.WEFT_DATABASE_URL = saved;
  });

  it("says the database is not configured without WEFT_DATABASE_URL", async () => {
    const html = renderToStaticMarkup(await StatusPage());
    expect(html).toContain("<h1>Status</h1>");
    expect(html).toContain("The database is not configured: WEFT_DATABASE_URL is not set.");
  });

  it("says it in Italian when the request is in Italian", async () => {
    resetFakeRequest({ acceptLanguage: "it-IT,it;q=0.9" });
    const html = renderToStaticMarkup(await StatusPage());
    expect(html).toContain("<h1>Stato</h1>");
    expect(html).toContain("Il database non è configurato: WEFT_DATABASE_URL non è impostato.");
    expect((await generateMetadata()).title).toBe("Stato · Weft");
    resetFakeRequest({ cookie: "en" });
    expect((await generateMetadata()).title).toBe("Status · Weft");
  });

  it("is rendered on every request, never at build time", () => {
    expect(dynamic).toBe("force-dynamic");
  });

  it("says the database cannot be reached when the server never answers, within the connection timeout", async () => {
    // A server that accepts connections and never says anything, like a stalled database.
    const sockets: Socket[] = [];
    const server = createServer((socket) => {
      sockets.push(socket);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    process.env.WEFT_DATABASE_URL = `postgres://weft_runtime@127.0.0.1:${port}/weft`;
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const started = Date.now();
      const html = renderToStaticMarkup(await StatusPage());
      expect(html).toContain("The database cannot be reached.");
      expect(Date.now() - started).toBeLessThan(POOL_TIMEOUTS.connectionTimeoutMillis + 3_000);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  }, 20_000);

  it("stays reachable through the proxy for a visitor with only the language cookie while the database is down", async () => {
    // A port where nothing listens: the database is down. Sign-in is configured.
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    await new Promise((resolve) => server.close(resolve));
    process.env.WEFT_DATABASE_URL = `postgres://weft_runtime@127.0.0.1:${port}/weft`;
    const auth = { secret: process.env.WEFT_AUTH_SECRET, base: process.env.WEFT_BASE_URL };
    process.env.WEFT_AUTH_SECRET = "s".repeat(64);
    process.env.WEFT_BASE_URL = "http://127.0.0.1:3100";
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const through = async (cookie: string) => {
      const response = await proxy(
        new NextRequest("http://127.0.0.1:3100/stato", { headers: { cookie } }),
      );
      return response === undefined ? "allow" : response.status;
    };
    try {
      // Cookies that carry no session: the proxy never asks the database.
      for (const cookie of [
        "weft_locale=it",
        "weft_locale=en; other=1",
        "weft.session_token=",
        "other.session_token=abc.def",
        "__Secure-weft.session_token=abc.def",
      ]) {
        expect(await through(cookie), cookie).toBe("allow");
      }
      resetFakeRequest({ cookie: "it" });
      const html = renderToStaticMarkup(await StatusPage());
      expect(html).toContain("<h1>Stato</h1>");
      expect(html).toContain("Il database non risponde.");
      // The session cookie, however it is written, cannot be checked: refused.
      for (const cookie of [
        "weft.session_token=abc.def",
        "weft_locale=it; weft.session_token=abc.def",
        ' weft.session_token = "abc.def" ',
      ]) {
        expect(await through(cookie), cookie).toBe(503);
      }
    } finally {
      for (const [name, value] of [
        ["WEFT_AUTH_SECRET", auth.secret],
        ["WEFT_BASE_URL", auth.base],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});
