// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, expect, it, vi } from "vitest";
import { type DirectId, directProviders, generate, modelsFor } from "../src/ai/direct-http.ts";

const secret = "synthetic-key";
const call = (id: DirectId) =>
  generate(id, secret, "fixture", "private prompt", 20, new AbortController().signal);
const chat = {
  choices: [{ finish_reason: "stop", message: { content: "OK" } }],
  usage: { prompt_tokens: 2, completion_tokens: 1 },
};
afterEach(() => {
  vi.unstubAllGlobals();
});
it.each(Object.keys(directProviders) as DirectId[])(
  "uses the selected catalog, endpoint and cap for %s",
  async (id) => {
    const google = id === "google",
      anthropic = id === "anthropic";
    const mock = vi.fn(async (url: string, init: RequestInit) => {
      expect(url.startsWith(directProviders[id].origin + "/")).toBe(true);
      expect(url).not.toContain(secret);
      expect(init.redirect).toBe("error");
      expect(Object.values(init.headers ?? {}).join(" ")).toContain(secret);
      if (!init.body)
        return Response.json(
          google
            ? {
                models: [
                  { name: "models/fixture", supportedGenerationMethods: ["generateContent"] },
                ],
              }
            : { data: [{ id: "fixture" }, { id: "../bad" }] },
        );
      const body = JSON.parse(String(init.body));
      expect(
        body.generationConfig?.maxOutputTokens ?? body.max_tokens ?? body.max_completion_tokens,
      ).toBe(20);
      return Response.json(
        google
          ? {
              candidates: [{ finishReason: "STOP", content: { parts: [{ text: "OK" }] } }],
              usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1 },
            }
          : anthropic
            ? {
                stop_reason: "end_turn",
                content: [{ type: "text", text: "OK" }],
                usage: { inference_geo: "us", input_tokens: 2, output_tokens: 1 },
              }
            : id === "xai"
              ? { ...chat, usage: { ...chat.usage, cost_in_usd_ticks: 50 } }
              : chat,
      );
    });
    vi.stubGlobal("fetch", mock);
    expect(await modelsFor(id, secret)).toEqual(["fixture"]);
    expect(await call(id)).toEqual({
      text: "OK",
      input: 2,
      output: 1,
      ticks: id === "xai" ? 50 : null,
    });
    expect(mock).toHaveBeenCalledTimes(2);
  },
);
it.each([
  () => Response.json({ error: secret }, { status: 429 }),
  () => Response.json({ ...chat, usage: { ...chat.usage, completion_tokens: 21 } }),
  () =>
    Response.json({
      ...chat,
      choices: [{ finish_reason: "length", message: { content: "partial" } }],
    }),
  () =>
    Response.json({ ...chat, choices: [{ finish_reason: "stop", message: { content: secret } }] }),
  () => new Response("data: " + secret, { headers: { "content-type": "text/event-stream" } }),
  () =>
    new Response(
      new ReadableStream({
        start(c) {
          c.error(Error(secret + " private prompt"));
        },
      }),
      { headers: { "content-type": "application/json" } },
    ),
  () => Response.json({ padding: "x".repeat(1048576), ...chat }),
  () => {
    throw Error(secret + " private prompt");
  },
])("discards unsafe results without retries %#", async (reply) => {
  const mock = vi.fn(reply);
  vi.stubGlobal("fetch", mock);
  await expect(call("openai")).rejects.toThrow(/^ai_(rate|unavailable)$/);
  expect(mock).toHaveBeenCalledOnce();
});
