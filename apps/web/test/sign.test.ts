// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { GET, POST } from "../app/sign/route";
import { POST as start } from "../app/vendite/quotes/[id]/sign/route";

const logout = vi.hoisted(() => vi.fn());
vi.mock("../lib/auth", () => ({
  authSettings: () => ({ baseURL: "http://localhost:3000" }),
  endSession: logout,
}));
const visitor = vi.hoisted(() => vi.fn());
vi.mock("../lib/visitor", () => ({ requirePerson: visitor }));
const core = vi.hoisted(() => ({
  open: vi.fn(),
  send: vi.fn(),
  confirm: vi.fn(),
  close: vi.fn(),
  begin: vi.fn(),
  format: vi.fn(),
}));
vi.mock("@weft/core", async (original) => ({
  ...(await original<typeof import("@weft/core")>()),
  openSignature: core.open,
  sendSignatureCode: core.send,
  confirmSignature: core.confirm,
  closeSignature: core.close,
  startQuoteSignature: core.begin,
  signatureDocument: core.format,
}));
vi.mock("../lib/database", () => ({ businessPool: () => ({}) }));
vi.mock("../lib/company", () => ({ instanceCompanyId: () => "fixture" }));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const fn of Object.values(core)) fn.mockReset();
  visitor.mockReset();
  logout.mockReset();
});

const base = "https://example.test";
function fixture() {
  const edge = randomBytes(32).toString("hex");
  vi.stubEnv("WEFT_EDGE_SECRET", edge);
  vi.stubEnv("WEFT_BASE_URL", base);
  const url = new URL("/sign", base);
  const headers = {
    "x-weft-edge-secret": edge,
    "x-weft-client-ip": "192.0.2.10",
    origin: base,
    "content-type": "application/json",
  };
  const post = (fields: object, patch: Record<string, string> = {}) => {
    const body = JSON.stringify(fields);
    return POST(
      new Request(url, {
        method: "POST",
        body,
        headers: { ...headers, "content-length": String(body.length), ...patch },
      }),
    );
  };
  return { url, headers, post };
}
const token = "a".repeat(43);

it("serves one static screen with no way into the rest of the CRM", async () => {
  const { url, headers } = fixture();
  const shell = await GET(new Request(url, { headers }));
  const policy = shell.headers.get("content-security-policy") ?? "";
  expect(policy).toContain("default-src 'none'");
  expect(policy).toContain("form-action 'none'");
  expect(policy).not.toContain("unsafe");
  expect(shell.headers.get("x-frame-options")).toBe("DENY");
  expect(shell.headers.get("cache-control")).toContain("no-store");
  const html = await shell.text();
  // No link, no menu, no navigation: the only way out is the salesperson.
  expect(html).not.toMatch(/<a[\s>]|href=|location\.(assign|href)|window\.open/);
  expect(html).toContain('credentials:"omit"');
  expect(html).toContain('history.replaceState(null, "", "/sign")');
  expect(html).toContain('autocomplete="one-time-code"');
  expect(html).toContain('inputmode="numeric"');
  expect(html).not.toContain("innerHTML");
  expect(html).not.toContain("localStorage");
  expect(html).not.toMatch(/qualificat|qualified/i);
  // The screen never asks for or accepts a number.
  expect(html).not.toMatch(/type="tel"|name="phone"/);
  expect(await (await GET(new Request(url))).text()).toBe("");
  expect((await GET(new Request(new URL("/sign?x=1", base), { headers }))).status).toBe(404);
});

it("refuses requests from outside the edge, another origin or with a bad body", async () => {
  const { post } = fixture();
  for (const patch of [
    { origin: "https://other.example.test" },
    { "x-weft-edge-secret": "bad" },
    { "content-length": "12345" },
    { "content-type": "text/plain" },
    { "next-action": "action" },
  ])
    expect((await post({ token, op: "open" }, patch)).status).toBe(404);
  for (const body of [
    { token, op: "drop" },
    { token: 1, op: "open" },
    { token, op: "confirm" },
    { token, op: "confirm", code: "1".repeat(13) },
    { token, op: "send", code: "123456" },
  ])
    expect((await post(body)).status).toBe(404);
  expect(core.open).not.toHaveBeenCalled();
  expect(core.confirm).not.toHaveBeenCalled();
  expect(core.send).not.toHaveBeenCalled();
});

it("shows the frozen document and never the order to the customer", async () => {
  const { post } = fixture();
  const snapshot = { number: "Q-1" };
  core.open.mockResolvedValueOnce({
    state: "open",
    locale: "en",
    document: snapshot,
    text: "I accept",
    signer: "Anna Bianchi",
    last4: "2233",
    expiresAt: "2026-01-02T10:00:00Z",
    codeSent: false,
  });
  core.format.mockReturnValueOnce({ number: "Q-1", revision: 2 });
  const opened = await post({ token, op: "open" });
  expect(opened.status).toBe(200);
  const view = await opened.json();
  expect(view).toMatchObject({ state: "open", last4: "2233", text: "I accept" });
  expect(view.document).toEqual({ number: "Q-1", revision: 2 });
  expect(core.format).toHaveBeenCalledWith(snapshot, "en");
  core.open.mockResolvedValueOnce({ state: "signed", locale: "it", order: "order-id" });
  expect(await (await post({ token, op: "open" })).json()).toEqual({
    state: "signed",
    locale: "it",
  });
  core.confirm.mockResolvedValueOnce({ ok: true, order: "order-id" });
  const confirmed = await post({ token, op: "confirm", code: "123456" });
  expect(await confirmed.json()).toEqual({ ok: true });
  expect(core.confirm).toHaveBeenCalledWith({}, "fixture", token, "123456");
  core.open.mockResolvedValueOnce(null);
  expect((await post({ token, op: "open" })).status).toBe(404);
});

it("keeps the code and the capability out of the log when a step fails", async () => {
  const { post } = fixture();
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  core.confirm.mockRejectedValueOnce(new Error(`bad ${token} 654321`));
  expect((await post({ token, op: "confirm", code: "654321" })).status).toBe(404);
  const printed = log.mock.calls.flat().join(" ");
  expect(printed).toContain("sign.failed");
  expect(printed).not.toContain("654321");
  expect(printed).not.toContain(token);
  core.send.mockResolvedValueOnce({ ok: false, reason: "cooldown" });
  expect(await (await post({ token, op: "send" })).json()).toEqual({
    ok: false,
    reason: "cooldown",
  });
  core.close.mockResolvedValueOnce(undefined);
  expect(await (await post({ token, op: "close" })).json()).toEqual({ ok: true });
  expect(core.close).toHaveBeenCalledWith({}, "fixture", token);
});

it("hands over the device: the token stays in the fragment and the session ends", async () => {
  const quote = "0f9e8d7c-6b5a-4c3d-9e1f-0a1b2c3d4e5f";
  const call = (fields: object, patch: Record<string, string> = {}) => {
    const body = JSON.stringify(fields);
    return start(
      new Request(`http://localhost:3000/vendite/quotes/${quote}/sign`, {
        method: "POST",
        body,
        headers: {
          origin: "http://localhost:3000",
          "content-type": "application/json",
          "content-length": String(body.length),
          ...patch,
        },
      }),
      { params: Promise.resolve({ id: quote }) },
    );
  };
  const valid = { signer: quote, phone: quote, locale: "it", adult: true };
  visitor.mockResolvedValue({ kind: "user", id: "person" });
  expect((await call(valid, { origin: "https://other.example.test" })).status).toBe(403);
  expect((await call({ ...valid, adult: "yes" })).status).toBe(403);
  expect((await call({ ...valid, locale: "de" })).status).toBe(403);
  expect(core.begin).not.toHaveBeenCalled();
  const { SignatureUnavailableError } = await import("@weft/core");
  core.begin.mockRejectedValueOnce(new SignatureUnavailableError("minor"));
  const refused = await call(valid);
  expect(refused.status).toBe(409);
  expect(await refused.json()).toEqual({ reason: "minor" });
  expect(logout).not.toHaveBeenCalled();
  core.begin.mockResolvedValueOnce({ token, request: quote });
  logout.mockResolvedValue(new Headers({ "set-cookie": "sample=; Max-Age=0" }));
  const handed = await call(valid);
  expect(handed.status).toBe(200);
  expect(await handed.json()).toEqual({ url: `http://localhost:3000/sign#${token}` });
  expect(handed.headers.get("set-cookie")).toContain("Max-Age=0");
  expect(handed.headers.get("clear-site-data")).toBe('"cache"');
  expect(core.begin).toHaveBeenCalledWith(
    {},
    "fixture",
    { kind: "user", id: "person" },
    { quote, signer: quote, phone: quote, locale: "it", adultConfirmed: true },
  );
});
