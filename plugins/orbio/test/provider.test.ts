// SPDX-License-Identifier: AGPL-3.0-only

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
