// SPDX-License-Identifier: AGPL-3.0-only
import { resolve4 } from "node:dns/promises";
import { request } from "node:https";
import type { ManifestConnector } from "@weft/plugin-manifest";
import { expect, it, vi } from "vitest";
import { dispatchConnector, publicAddress } from "../src/connectors/dispatch.ts";
import {
  allowedOrigin,
  connectorTarget,
  useConnector,
  type VaultScope,
} from "../src/connectors/vault.ts";

vi.mock("node:dns/promises", () => ({ resolve4: vi.fn() }));
vi.mock("node:https", () => ({ request: vi.fn() }));
vi.mock("../src/connectors/vault.ts", { spy: true });

const spec: ManifestConnector = {
  id: "orders",
  secretRef: "provider_token",
  baseUrl: "https://service.example",
  methods: ["POST"],
  paths: ["/orders"],
  maxBodyKb: 1,
};
it("allows only exact HTTPS origins and public IPv4 addresses", () => {
  expect(allowedOrigin(spec, spec.baseUrl)).toBe(true);
  expect(allowedOrigin(spec, "https://other.example")).toBe(false);
  const configurable = { ...spec, baseUrl: "configured-at-install" };
  for (const origin of [
    "https://service.example/",
    "http://service.example",
    "https://user@service.example",
    "https://127.0.0.1",
    "https://service.example?a",
    "configured-at-install",
    "https://service.example#x",
  ])
    expect(allowedOrigin(configurable, origin)).toBe(false);
  expect(allowedOrigin(configurable, "https://other.example:8443")).toBe(true);
  for (const ip of [
    "127.0.0.1",
    "169.254.169.254",
    "10.0.0.1",
    "172.16.0.1",
    "192.168.1.1",
    "::1",
    "::ffff:127.0.0.1",
    "224.0.0.1",
  ])
    expect(publicAddress(ip)).toBe(false);
});
it("fails closed before any lookup if the dedicated key is missing", async () => {
  vi.stubEnv("WEFT_VAULT_KEY", undefined);
  try {
    await expect(
      dispatchConnector({} as VaultScope, "opaque", { method: "POST", path: "/orders" }),
    ).rejects.toThrow(/^WEFT_VAULT_KEY$/);
    expect(resolve4).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});
it("pins the address and injects Bearer exactly once without following a redirect or returning its body", async () => {
  vi.mocked(connectorTarget).mockResolvedValue({ spec, origin: spec.baseUrl });
  vi.mocked(useConnector).mockImplementation(async (_scope, _ref, send) =>
    send(spec, spec.baseUrl, "fixture"),
  );
  const scope = {} as VaultScope;
  const delivery = { method: "POST", path: "/orders" } as const;
  for (const invalid of [
    { ...delivery, body: "not-json" },
    { ...delivery, path: "//other.example" },
    { ...delivery, body: "é".repeat(513) },
    { ...delivery, method: "GET" as const },
  ])
    expect(await dispatchConnector(scope, "opaque", invalid)).toBe(false);
  expect(resolve4).not.toHaveBeenCalled();
  vi.mocked(resolve4)
    .mockResolvedValueOnce(["8.8.8.8", "127.0.0.1"])
    .mockResolvedValue(["8.8.8.8"]);
  expect(await dispatchConnector(scope, "opaque", delivery)).toBe(false);
  expect(request).not.toHaveBeenCalled();
  let pinned = false;
  vi.mocked(request).mockImplementation(((
    options: { hostname: string; servername: string; headers: { authorization: string } },
    reply: (res: unknown) => void,
  ) => {
    pinned =
      options.hostname === "8.8.8.8" &&
      options.servername === "service.example" &&
      options.headers.authorization === "Bearer fixture";
    return { on: () => {}, end: () => reply({ statusCode: 302, destroy: () => {} }) };
  }) as unknown as typeof request);
  expect(await dispatchConnector(scope, "opaque", delivery)).toBe(false);
  expect(pinned).toBe(true);
  expect(request).toHaveBeenCalledTimes(1);
  vi.mocked(useConnector).mockResolvedValueOnce(null);
  expect(await dispatchConnector(scope, "opaque", delivery)).toBe(false);
  expect(request).toHaveBeenCalledTimes(1);
});
