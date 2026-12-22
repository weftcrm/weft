// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { GET, POST } from "../app/consent/route";

const read = vi.hoisted(() => vi.fn());
vi.mock("@weft/core", async (original) => ({
  ...(await original<typeof import("@weft/core")>()),
  openConsent: read,
}));
vi.mock("../lib/database", () => ({ businessPool: () => ({}) }));
vi.mock("../lib/company", () => ({ instanceCompanyId: () => "fixture" }));
afterEach(() => {
  vi.unstubAllEnvs();
  read.mockReset();
});

it("keeps the public consent shell isolated and limits probes without relying on cookies", async () => {
  const base = "https://example.test";
  const edge = randomBytes(32).toString("hex");
  vi.stubEnv("WEFT_EDGE_SECRET", edge);
  vi.stubEnv("WEFT_BASE_URL", base);
  const url = new URL("/consent", base);
  const headers = {
    "x-weft-edge-secret": edge,
    "x-weft-client-ip": "192.0.2.1",
    origin: base,
    "content-type": "application/json",
  };
  const shell = await GET(new Request(url, { headers }));
  expect(shell.headers.get("content-security-policy")).toContain("default-src 'none'");
  expect(shell.headers.get("content-security-policy")).not.toContain("unsafe");
  expect(shell.headers.get("x-frame-options")).toBe("DENY");
  expect(shell.headers.get("referrer-policy")).toBe("no-referrer");
  expect(shell.headers.get("cache-control")).toContain("no-store");
  const html = await shell.text();
  expect(html).not.toContain("innerHTML");
  expect(html).not.toContain("fixture");
  expect(html).not.toContain("localStorage");
  expect(await (await GET(new Request(url))).text()).toBe("");
  const payload = { token: "a".repeat(43) };
  const post = (patch: Record<string, string> = {}, fields: object = {}) => {
    const body = JSON.stringify({ ...payload, ...fields });
    return POST(
      new Request(url, {
        method: "POST",
        body,
        headers: { ...headers, "content-length": String(body.length), ...patch },
      }),
    );
  };
  for (const patch of [
    { origin: "https://other.example.test" },
    { "content-length": "12345" },
    { "x-weft-edge-secret": "bad" },
    { "next-action": "action" },
  ]) {
    const res = await post(patch);
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("");
  }
  expect((await post({}, { choice: "maybe" })).status).toBe(404);
  expect(read).not.toHaveBeenCalled();
  read.mockResolvedValue(null);
  vi.spyOn(performance, "now").mockReturnValue(10);
  try {
    for (let i = 0; i < 10; i++) {
      const response = await post({ "x-weft-client-ip": "192.0.2.2" });
      expect(response.status).toBe(404);
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(await response.text()).toBe("");
    }
    expect((await post({ "x-weft-client-ip": "192.0.2.2" })).status).toBe(429);
    expect((await post({ "x-weft-client-ip": "192.0.2.3" })).status).toBe(404);
  } finally {
    vi.restoreAllMocks();
  }
});
