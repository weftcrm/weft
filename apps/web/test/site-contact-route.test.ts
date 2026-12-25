// SPDX-License-Identifier: AGPL-3.0-only
// The addresses for a website: without a key that opens they cannot be told from an address
// that does not exist.
import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const receive = vi.hoisted(() => vi.fn());
const slots = vi.hoisted(() => vi.fn());
const book = vi.hoisted(() => vi.fn());
const visitor = vi.hoisted(() => vi.fn());
vi.mock("@weft/core", async (original) => ({
  ...(await original<typeof import("@weft/core")>()),
  receiveSiteContact: receive,
  readSiteSlots: slots,
  bookSiteVisit: book,
}));
vi.mock("../lib/database", async (original) => ({
  ...(await original<typeof import("../lib/database")>()),
  businessPool: () => ({}),
}));
vi.mock("../lib/visitor", async (original) => ({
  ...(await original<typeof import("../lib/visitor")>()),
  readVisitor: visitor,
}));

import * as booking from "../app/api/site/book/route";
import * as route from "../app/api/site/contact/route";
import * as hours from "../app/api/site/slots/route";
import { config, proxy } from "../proxy";

const EDGE = "0123456789abcdef0123456789abcdef";
const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;
const request = (path: string, method = "POST", headers: Record<string, string> = {}) =>
  new NextRequest(`https://weft.example.test${path}`, {
    method,
    headers: { "x-weft-edge-secret": EDGE, ...headers },
    ...(method === "POST" ? { body: "{}" } : {}),
  });
const seen = async (answer: Response | undefined) => [
  answer?.status,
  [...(answer?.headers ?? [])].filter(([name]) => name !== "set-cookie"),
  await answer?.text(),
];

beforeEach(() => {
  vi.stubEnv("WEFT_EDGE_SECRET", EDGE);
  vi.stubEnv("WEFT_COMPANY_ID", "5b0c5b50-6f3a-4a0e-9b63-0f6c7f2a1d11");
  vi.stubEnv("WEFT_BASE_URL", "https://weft.example.test");
  for (const one of [receive, slots, book]) one.mockReset().mockResolvedValue(null);
  visitor.mockReset().mockResolvedValue("anonymous");
});
afterEach(() => vi.unstubAllEnvs());

it.each(METHODS)("answers %s without a key as an address that does not exist", async (method) => {
  const here = await seen(await route[method](request("/api/site/contact", method)));
  const nowhere = await seen(await proxy(request("/api/site/nothing", method)));
  expect(here).toEqual(nowhere);
  expect(here[0]).toBeGreaterThanOrEqual(300);
  expect(receive).toHaveBeenCalledTimes(method === "POST" ? 1 : 0);
});

it("gives the answer of the key only to a request that came through the edge", async () => {
  receive.mockResolvedValue(Response.json({ received: true }, { status: 202 }));
  expect((await route.POST(request("/api/site/contact"))).status).toBe(202);
  const outside = await route.POST(
    request("/api/site/contact", "POST", { "x-weft-edge-secret": "x" }),
  );
  expect(outside.status).toBe(403);
  expect(receive).toHaveBeenCalledTimes(1);
});

it("says that it is not available, and nothing else, when the database fails", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  receive.mockRejectedValue(new Error("lia@example.test"));
  const answer = await route.POST(request("/api/site/contact"));
  expect(answer.status).toBe(503);
  expect(await answer.json()).toEqual({ error: "unavailable" });
  expect(answer.headers.get("retry-after")).toBe("60");
});

it.each([
  ["/api/site/slots", hours, slots, "GET"],
  ["/api/site/book", booking, book, "POST"],
] as const)("answers %s like the contact form", async (path, address, ask, takes) => {
  for (const method of METHODS) {
    ask.mockClear();
    const here = await seen(await address[method](request(path, method)));
    expect(here, method).toEqual(await seen(await proxy(request("/api/site/nothing", method))));
    expect(ask, method).toHaveBeenCalledTimes(method === takes ? 1 : 0);
  }
  ask.mockResolvedValue(Response.json({}, { status: 200 }));
  expect((await address[takes](request(path, takes))).status).toBe(200);
  const outside = request(path, takes, { "x-weft-edge-secret": "x" });
  expect((await address[takes](outside)).status).toBe(403);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  ask.mockRejectedValue(new Error("lia@example.test"));
  const answer = await address[takes](request(path, takes));
  expect([answer.status, await answer.json()]).toEqual([503, { error: "unavailable" }]);
  expect(JSON.stringify(log.mock.calls)).not.toContain("lia@");
});

it("leaves only the three addresses of a website to their routes", () => {
  const passes = (path: string) => !new RegExp(`^${config.matcher[0]}$`).test(path);
  for (const path of ["contact", "slots", "book"])
    expect(passes(`/api/site/${path}`), path).toBe(true);
  for (const path of ["/api/site", "/api/site/contact/x", "/api/site/slots/x"])
    expect(passes(path), path).toBe(false);
});
