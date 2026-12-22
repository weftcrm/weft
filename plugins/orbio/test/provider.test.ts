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
  const request = vi.fn(async () => ({
    provider: pair.provider,
    model: pair.id,
    text: "ok",
    usage: { promptTokens: 3 },
    evidence: { provider: pair.provider },
  }));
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
    request.mockRejectedValueOnce(new Error("sensitive provider detail"));
    await expect(infer("synthetic", pair, "fixture", async () => true)).rejects.toThrow(
      /^ai_unavailable$/,
    );
    expect(request).toHaveBeenCalledTimes(2);
  } finally {
    client.mockRestore();
  }
});
