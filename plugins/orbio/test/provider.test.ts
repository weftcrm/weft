// SPDX-License-Identifier: AGPL-3.0-only

import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import { catalog, decodeCatalog, infer, origin } from "../src/provider.ts";

vi.mock("@orbiodotso/incognito", { spy: true });
const pair = { provider: "phala", id: "example/model", maxOutput: 42 } as const;

it("accepts only unambiguous Incognito catalogues and pins the destination", async () => {
  for (const payload of [[pair], { data: [pair] }, { models: [pair] }]) {
    const transport = vi.fn(async () => Response.json(payload));
    expect(await catalog("synthetic", transport)).toEqual([pair]);
    expect(transport).toHaveBeenCalledWith(
      origin + "/api/v1/incognito/models",
      expect.objectContaining({ redirect: "error", cache: "no-store" }),
    );
  }
  for (const payload of [
    { data: [], models: [] },
    null,
    [pair, pair],
    [{ ...pair, provider: "auto" }],
    [{ ...pair, maxOutput: 0 }],
    [{ ...pair, id: "" }],
    { data: [pair], models: null },
  ]) {
    expect(() => decodeCatalog(payload)).toThrow("ai_unavailable");
  }
});

it("refuses a catalogue that is too long, and one that never ends", async () => {
  const limit = 4 * 1024 * 1024;
  let answer: (response: ServerResponse) => void = (response) => response.end();
  const server = createServer((_, response) => answer(response)).listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const local: typeof fetch = (_, init) => fetch(`http://127.0.0.1:${port}`, init);
  /** Valid JSON of exactly this many bytes, small on the way. */
  const padded = (body: unknown, bytes: number) => (response: ServerResponse) => {
    const text = JSON.stringify(body);
    response.writeHead(200, { "content-encoding": "gzip" });
    response.end(gzipSync(text + " ".repeat(bytes - Buffer.byteLength(text))));
  };
  try {
    // Many more models than a gateway sells, each with the longest identifier.
    const many = Array.from({ length: 10_000 }, (_, n) => ({
      ...pair,
      id: `m${n}`.padEnd(256, "x"),
    }));
    answer = padded({ data: many }, limit);
    expect(await catalog("synthetic", local)).toEqual(many);
    answer = padded({ data: [pair] }, limit + 1);
    await expect(catalog("synthetic", local)).rejects.toThrow(/^ai_unavailable$/);
    let closed: Promise<unknown> = Promise.resolve();
    answer = (response) => {
      const part = Buffer.alloc(65_536, 32);
      const more = () => {
        while (!response.destroyed && response.write(part));
      };
      closed = once(response, "close");
      response.writeHead(200).on("drain", more);
      more();
    };
    const started = performance.now();
    await expect(catalog("synthetic", local)).rejects.toThrow(/^ai_unavailable$/);
    await closed;
    expect(performance.now() - started, "before the time limit").toBeLessThan(9000);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

it("stops at invalid SDK evidence before releasing a prompt", async () => {
  const transport = vi.fn<typeof fetch>(async () => Response.json({}));
  await expect(
    infer("synthetic", pair, "synthetic prompt", async () => true, transport),
  ).rejects.toThrow("ai_unavailable");
  expect(transport).toHaveBeenCalledOnce();
  expect(transport.mock.calls[0]?.[1]?.body).toBeUndefined();
});

it("passes only the chosen private pair and catalogue limit to Incognito", async () => {
  const sdk = await import("@orbiodotso/incognito");
  const response = {
    provider: pair.provider,
    model: pair.id,
    text: "ok",
    usage: { promptTokens: 3 },
    evidence: { provider: pair.provider },
  };
  const request = vi.fn(async () => response);
  const client = vi
    .spyOn(sdk, "createIncognitoClient")
    .mockReturnValue({ request } as unknown as ReturnType<typeof sdk.createIncognitoClient>);
  try {
    expect(await infer("synthetic", pair, "fixture", async () => true)).toEqual({
      text: "ok",
      usage: { promptTokens: 3 },
    });
    expect(request).toHaveBeenCalledWith({
      provider: "phala",
      model: pair.id,
      prompt: "fixture",
      maxTokens: 42,
    });
    for (const mismatch of [
      { provider: "near" },
      { model: "other" },
      { evidence: { provider: "near" } },
      { route: {} },
    ]) {
      request.mockResolvedValueOnce({ ...response, ...mismatch } as Awaited<
        ReturnType<typeof request>
      >);
      await expect(infer("synthetic", pair, "fixture", async () => true)).rejects.toThrow(
        "ai_unavailable",
      );
    }
    request.mockClear();
    request.mockRejectedValueOnce(new Error("sensitive provider detail"));
    await expect(infer("synthetic", pair, "fixture", async () => true)).rejects.toThrow(
      /^ai_unavailable$/,
    );
    expect(request).toHaveBeenCalledOnce();
  } finally {
    client.mockRestore();
  }
});

it("rechecks every sealed POST and blocks unexpected gateway paths", async () => {
  const sdk = await import("@orbiodotso/incognito");
  const transport = vi.fn<typeof fetch>(async () => Response.json({}));
  const authorize = vi.fn(async () => false);
  const client = vi.spyOn(sdk, "createIncognitoClient");
  try {
    await expect(infer("synthetic", pair, "fixture", authorize, transport)).rejects.toThrow(
      "ai_unavailable",
    );
    const send = client.mock.calls[0]?.[0]?.fetch;
    if (!send) throw Error("missing SDK transport");
    transport.mockClear();
    const post = { method: "POST", body: "sealed" };
    const url = origin + "/api/v1/chat/completions";
    await expect(send(url, post)).rejects.toThrow("ai_unavailable");
    expect(authorize).toHaveBeenCalledOnce();
    authorize.mockResolvedValue(true);
    await expect(send(origin + "/api/v1/incognito/route", post)).rejects.toThrow("ai_unavailable");
    expect(transport).not.toHaveBeenCalled();
    await send(url, post);
    expect(transport).toHaveBeenCalledOnce();
    expect(transport).toHaveBeenCalledWith(url, {
      ...post,
      redirect: "error",
      signal: expect.any(AbortSignal),
    });
    expect(authorize).toHaveBeenCalledTimes(2);
  } finally {
    client.mockRestore();
  }
});

it("propagates cancellation to the active transport", async () => {
  const controller = new AbortController();
  const send = vi.fn<typeof fetch>(async () => {
    controller.abort();
    return Response.json({});
  });
  const probeText = "fixture";
  await infer("synthetic", pair, probeText, async () => true, send, controller.signal).catch(
    () => undefined,
  );
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
});
