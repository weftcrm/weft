// SPDX-License-Identifier: AGPL-3.0-only
import { resolve4 } from "node:dns/promises";
import { readFileSync } from "node:fs";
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

vi.mock("../src/connectors/effects.ts", () => ({
  sendOnce: (_scope: unknown, _ref: string, _id: string, send: () => Promise<boolean>) => send(),
}));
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
      dispatchConnector({} as VaultScope, "opaque", {
        effect: "00000000-0000-4000-8000-000000000001",
        method: "POST",
        path: "/orders",
      }),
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
  const delivery = {
    effect: "00000000-0000-4000-8000-000000000001",
    method: "POST",
    path: "/orders",
  } as const;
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

import { createHmac, randomBytes } from "node:crypto";
import {
  authentic,
  boundedBody,
  MAIL_BYTES,
  mailSlot,
  signedMailBody,
} from "../src/connectors/inbound.ts";

it("authenticates exact bytes and rejects stale or altered deliveries", async () => {
  const key = randomBytes(32);
  const b = { reference: "example", action: "receive" };
  const timestamp = String(Math.floor(Date.now() / 1000));
  const body = Buffer.from("é");
  const sign = (stamp: string) =>
    createHmac("sha256", key)
      .update(["example", "receive", stamp, "evt", "é"].join("\n"))
      .digest("hex");
  const sig = sign(timestamp);
  expect(authentic(key, b, timestamp, "evt", body, sig)).toBe(true);
  expect(authentic(key, b, timestamp, "evt", Buffer.from("e"), sig)).toBe(false);
  expect(authentic(key, b, timestamp, "evt2", body, sig)).toBe(false);
  expect(authentic(key, { ...b, action: "other" }, timestamp, "evt", body, sig)).toBe(false);
  const stale = String(Number(timestamp) - 301);
  expect(authentic(key, b, stale, "evt", body, sign(stale))).toBe(false);
  const request = () => new Request("https://example.test", { method: "POST", body });
  expect(await boundedBody(request(), 1)).toBeNull();
  expect(await boundedBody(request(), 2)).toEqual(body);
});

it("caps webhook uploads and read time at the edge before proxying to the app", () => {
  const edge = readFileSync(
    new URL("../../../deploy/test-server/Caddyfile", import.meta.url),
    "utf8",
  ).split("reverse_proxy app:3000")[0];
  expect(edge).toContain("@metaWebhook path /api/connectors/meta");
  expect(edge).toMatch(/request_body @metaWebhook\s*\{\s*max_size 4194304\s*\}/);
  expect(edge).toContain("@webhook path /api/connectors");
  expect(edge).toMatch(/timeouts @webhook\s*\{\s*read_timeout 10s\s*\}/);
  expect(edge).toMatch(/request_body @webhook\s*\{\s*max_size 1048576\s*\}/);
});

it("limits only the dedicated mail path and stops reading as soon as the cap is crossed", async () => {
  const edge = readFileSync(
    new URL("../../../deploy/test-server/Caddyfile", import.meta.url),
    "utf8",
  );
  expect(edge).toContain("@mail path /api/connectors/mail");
  expect(edge).toContain("max_size {$WEFT_MAIL_BYTES}");
  expect(MAIL_BYTES).toBe(40 * 1024 * 1024);
  const key = randomBytes(32);
  for (const length of ["3", "1", null]) {
    let reads = 0;
    const cancel = vi.fn();
    const stream = new ReadableStream(
      {
        pull(controller) {
          reads++;
          controller.enqueue(new Uint8Array(2));
        },
        cancel,
      },
      { highWaterMark: 0 },
    );
    const req = new Request("https://example.test", {
      method: "POST",
      body: stream,
      duplex: "half",
      headers: length ? { "content-length": length } : {},
    } as RequestInit);
    expect(await signedMailBody(req, 1, createHmac("sha256", key), "0".repeat(64))).toBe(413);
    expect(reads).toBe(length === "3" ? 0 : 1);
    expect(cancel).toHaveBeenCalledOnce();
  }
});
it("admits two mail deliveries per process and releases both slots on failure", async () => {
  let release = () => {};
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const hold = async () => {
    await pending;
    throw new Error("failed");
  };
  const both = Promise.allSettled([mailSlot(hold), mailSlot(hold)]);
  expect(await mailSlot(async () => true)).toBe(503);
  release();
  await both;
  expect(await mailSlot(async () => true)).toBe(true);
});

import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { receive } from "../src/connectors/responses.ts";

it("bounds streamed replies independently of content length and chunk count", async () => {
  const rule = {
    action: "render",
    purpose: "archive",
    path: "/render",
    method: "POST",
    kind: "asset",
    mediaTypes: ["application/pdf"],
    extension: "pdf",
    maxBytes: 8388608,
  } as const;
  const read = (chunks: Iterable<Buffer>, size?: string, signal = AbortSignal.timeout(5000)) =>
    receive(
      Object.assign(Readable.from(chunks), {
        statusCode: 200,
        complete: true,
        headers: { "content-type": "application/pdf", "content-length": size },
      }) as unknown as IncomingMessage,
      rule,
      signal,
    );
  const chunk = Buffer.alloc(65536);
  chunk.write("%PDF-1.7");
  const full = Array<Buffer>(128).fill(chunk);
  const accepted = await read(full);
  expect(accepted?.bytes?.buffer.byteLength).toBe(rule.maxBytes);
  expect(await read([...full, chunk], "1")).toBeUndefined();
  expect(await read([...full, chunk])).toBeUndefined();
  expect(await read([chunk], "65537")).toBeUndefined();
  expect(await read([chunk], undefined, AbortSignal.abort())).toBeUndefined();
});

it("requires the extension, media type and file signature to agree", async () => {
  for (const [extension, media, bytes] of [
    ["png", "image/png", Buffer.from("89504e470d0a1a0a", "hex")],
    ["jpeg", "image/jpeg", Buffer.from("ffd8ff", "hex")],
    ["pdf", "application/pdf", Buffer.from("%PDF-1.7")],
  ] as const) {
    const read = (suffix: string, data: Buffer) =>
      receive(
        Object.assign(Readable.from([data]), {
          statusCode: 200,
          complete: true,
          headers: { "content-type": media },
        }) as unknown as IncomingMessage,
        {
          kind: "asset",
          method: "POST",
          purpose: "archive",
          path: "/render",
          action: "render",
          extension: suffix,
          mediaTypes: [media],
          maxBytes: 100,
        },
        AbortSignal.timeout(5000),
      );
    expect((await read(extension, bytes))?.bytes).toEqual(bytes);
    expect(await read(extension, Buffer.from("<html>"))).toBeUndefined();
    expect(await read(extension === "pdf" ? "png" : "pdf", bytes)).toBeUndefined();
    expect(await read("bin", bytes)).toBeUndefined();
  }
});

it("receives a three MiB signed Page delivery under the four MiB edge cap", async () => {
  const { createHmac } = await import("node:crypto");
  const { receiveMetaWebhook, maxBytes } = await import("../src/connectors/meta-webhook.ts");
  expect(maxBytes).toBe(4 * 1024 * 1024);
  const body = Buffer.alloc(3 * 1024 * 1024, 32);
  const secret = Buffer.from("synthetic");
  const request = new Request("https://example.test/api/connectors/meta", {
    method: "POST",
    body,
    headers: {
      "x-hub-signature-256": "sha256=" + createHmac("sha256", secret).update(body).digest("hex"),
    },
  });
  let stored = 0;
  expect(
    await receiveMetaWebhook(request, secret, async (raw) => {
      stored = raw.length;
    }),
  ).toBe(200);
  expect(stored).toBe(body.length);
});
