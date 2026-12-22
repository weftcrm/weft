// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { GET as receipt } from "../app/consent/file/route";
import { POST as issue } from "../app/consent/issue/route";
import { GET, POST } from "../app/consent/route";

const logout = vi.hoisted(() => vi.fn());
vi.mock("../lib/auth", () => ({
  authSettings: () => ({ baseURL: "http://localhost:3000" }),
  endSession: logout,
}));
const visitor = vi.hoisted(() => vi.fn());
vi.mock("../lib/visitor", () => ({ requirePerson: visitor }));
const proof = vi.hoisted(() => vi.fn());
const read = vi.hoisted(() => vi.fn());
vi.mock("@weft/core", async (original) => ({
  ...(await original<typeof import("@weft/core")>()),
  openConsent: read,
  consentFile: proof,
  issueConsent: () => ({ token: "example" }),
}));
vi.mock("../lib/database", () => ({ businessPool: () => ({}) }));
vi.mock("../lib/company", () => ({ instanceCompanyId: () => "fixture" }));
afterEach(() => {
  vi.unstubAllEnvs();
  read.mockReset();
  proof.mockReset();
  visitor.mockReset();
  logout.mockReset();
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
  expect(html).toContain('credentials:"omit"');
  expect(html).toContain('history.replaceState(null, "", "/consent")');
  const nonce = shell.headers
    .get("content-security-policy")
    ?.match(/script-src 'nonce-([^']+)'/)?.[1];
  expect(nonce).toBeTruthy();
  expect(html).toContain(`<script nonce="${nonce}">`);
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

it("refuses an unbounded issuance body before reading it", async () => {
  vi.stubEnv("WEFT_AUTH_SECRET", randomBytes(32).toString("hex"));
  vi.stubEnv("WEFT_BASE_URL", "http://localhost:3000");
  for (const length of ["", "0", "1025", "abc"]) {
    const request = new Request("http://localhost:3000/consent/issue", {
      method: "POST",
      headers: {
        origin: "http://localhost:3000",
        "content-type": "application/json",
        ...(length ? { "content-length": length } : {}),
      },
      body: "{}",
    });
    expect((await issue(request)).status).toBe(403);
    expect(visitor).not.toHaveBeenCalled();
    expect(request.bodyUsed).toBe(false);
  }
});

it("ends the operator session and clears caches before handing over the tablet", async () => {
  logout.mockResolvedValue(new Headers({ "set-cookie": "sample=; Max-Age=0" }));
  const body = JSON.stringify({ channel: "tablet", role: "self", review: false });
  const response = await issue(
    new Request("http://localhost:3000/consent/issue", {
      method: "POST",
      body,
      headers: {
        origin: "http://localhost:3000",
        "content-type": "application/json",
        "content-length": String(body.length),
      },
    }),
  );
  expect(response.status).toBe(200);
  expect(logout).toHaveBeenCalledOnce();
  expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
  expect(response.headers.get("clear-site-data")).toBe('"cache"');
});

it("uses the peer supplied by the local server when there is no edge", async () => {
  vi.stubEnv("WEFT_EDGE_SECRET", "");
  const base = "http://localhost:3000";
  vi.stubEnv("WEFT_BASE_URL", base);
  const post = async (peer: string) => {
    const body = JSON.stringify({ token: "a".repeat(43) });
    const headers = {
      origin: base,
      "content-type": "application/json",
      "content-length": String(body.length),
      "x-weft-peer": peer,
    };
    return (await POST(new Request(base + "/consent", { method: "POST", body, headers }))).status;
  };
  vi.spyOn(performance, "now").mockReturnValue(50);
  try {
    for (let i = 0; i < 10; i++) expect(await post("198.51.100.1")).toBe(404);
    expect(await post("198.51.100.1")).toBe(429);
    expect(await post("203.0.113.1")).toBe(404);
  } finally {
    vi.restoreAllMocks();
  }
});

it("keeps both proof downloads and denials out of caches and referrers", async () => {
  const request = new Request(
    "https://example.test/consent/file?id=00000000-0000-4000-8000-000000000001",
  );
  proof.mockResolvedValueOnce(Buffer.from("{}")).mockResolvedValueOnce(null);
  for (const status of [200, 404]) {
    const response = await receipt(request);
    expect(response.status).toBe(status);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    if (status === 200) expect(response.headers.get("content-disposition")).toContain("attachment");
    else expect(await response.text()).toBe("");
  }
});
