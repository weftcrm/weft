// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { GET as overflow } from "../app/api/connectors/mail/route";
import { POST } from "../app/api/connectors/route";

import { POST as sms } from "../app/api/connectors/sms/route";

const receipt = vi.hoisted(() => vi.fn());
const receive = vi.hoisted(() => vi.fn());
vi.mock("@weft/core", async (original) => ({
  ...(await original<typeof import("@weft/core")>()),
  receiveInbound: receive,
  smsWebhook: receipt,
}));
vi.mock("../lib/database", () => ({ businessPool: () => ({}) }));
vi.mock("../lib/company", () => ({ instanceCompanyId: () => "fixture" }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  receive.mockReset();
  receipt.mockReset();
});

it("checks the webhook edge before reading and logs no request data on failure", async () => {
  const edge = randomBytes(32).toString("hex");
  vi.stubEnv("WEFT_EDGE_SECRET", edge);
  const request = new Request("https://example.test/api/connectors", {
    method: "POST",
    body: "fixture-body",
    headers: { "x-weft-signature": "fixture-signature" },
  });
  expect((await POST(request)).status).toBe(403);
  expect(request.bodyUsed).toBe(false);
  expect(receive).not.toHaveBeenCalled();
  request.headers.set("x-weft-edge-secret", edge);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  receive.mockRejectedValueOnce(new Error("fixture-body fixture-signature"));
  const response = await POST(request);
  expect(response.status).toBe(503);
  expect(response.headers.get("retry-after")).toBe("5");
  expect(await response.text()).toBe("");
  expect(log.mock.calls).toEqual([["weft: connectors.unavailable name=Error"]]);
});

it("returns retry guidance on saturation and counts only marked edge refusals", async () => {
  const edge = randomBytes(32).toString("hex");
  vi.stubEnv("WEFT_EDGE_SECRET", edge);
  const url = "https://example.test/api/connectors/mail";
  const headers = { "x-weft-edge-secret": edge };
  receive.mockResolvedValueOnce(503);
  const retry = await POST(new Request(url, { headers, method: "POST" }));
  expect(retry.status).toBe(503);
  expect(retry.headers.get("retry-after")).toBe("5");
  expect((await overflow(new Request(url, { headers }))).status).toBe(405);
  receive.mockResolvedValueOnce(413);
  expect(
    (await overflow(new Request(url, { headers: { ...headers, "x-weft-mail-overflow": "1" } })))
      .status,
  ).toBe(413);
  expect(receive).toHaveBeenCalledTimes(2);
});

it("checks SMS receipts against the configured public URL behind a proxy", async () => {
  const edge = randomBytes(32).toString("hex");
  vi.stubEnv("WEFT_EDGE_SECRET", edge);
  vi.stubEnv("WEFT_BASE_URL", "https://example.test");
  const request = new Request("http://proxy.example.test/api/connectors/sms", {
    method: "POST",
    headers: { "x-weft-edge-secret": edge },
  });
  receipt.mockResolvedValueOnce(new Response(null, { status: 200 }));
  expect((await sms(request)).status).toBe(200);
  expect(receipt).toHaveBeenCalledWith({}, "fixture", request, {
    webhookUrl: "https://example.test/api/connectors/sms",
  });
});
