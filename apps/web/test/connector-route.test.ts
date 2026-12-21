// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { POST } from "../app/api/connectors/route";

const receive = vi.hoisted(() => vi.fn());
vi.mock("@weft/core", async (original) => ({
  ...(await original<typeof import("@weft/core")>()),
  receiveInbound: receive,
}));
vi.mock("../lib/database", () => ({ businessPool: () => ({}) }));
vi.mock("../lib/company", () => ({ instanceCompanyId: () => "fixture" }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  receive.mockReset();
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
  expect(await response.text()).toBe("");
  expect(log.mock.calls).toEqual([["weft: connectors.unavailable name=Error"]]);
});
