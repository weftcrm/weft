// SPDX-License-Identifier: AGPL-3.0-only

import { afterEach, expect, it, vi } from "vitest";
import { type DirectId, directProviders, generate, modelsFor } from "../src/ai/direct-http.ts";
import { askQuestion } from "../src/ai/question.ts";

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
it("removes escaped key material from model IDs and rejects raw echoes", async () => {
  vi.stubGlobal(
    "fetch",
    async () =>
      new Response('{"data":[{"id":"synthetic\\u002dkey"},{"id":"safe"}]}', {
        headers: { "content-type": "application/json" },
      }),
  );
  expect(await modelsFor("openai", secret)).toEqual(["safe"]);
  vi.stubGlobal("fetch", async () => Response.json({ ...chat, metadata: secret }));
  await expect(call("openai")).rejects.toThrow("ai_unavailable");
});
it.each(["global", undefined])(
  "refuses ambiguous Anthropic geography %s",
  async (inference_geo) => {
    vi.stubGlobal("fetch", async () =>
      Response.json({
        usage: { input_tokens: 2, output_tokens: 1, inference_geo },
        stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }],
      }),
    );
    await expect(call("anthropic")).rejects.toThrow("ai_unavailable");
  },
);
it("scales the deadline with the token limit and caps it", async () => {
  const deadline = vi.spyOn(AbortSignal, "timeout");
  try {
    vi.stubGlobal("fetch", async () => Response.json(chat));
    for (const limit of [20, 8192])
      await generate("openai", secret, "fixture", "private", limit, new AbortController().signal);
    expect(deadline.mock.calls).toEqual([[30600], [240000]]);
  } finally {
    deadline.mockRestore();
  }
});

it("returns cancellation even when an adapter ignores its signal", async () => {
  const controller = new AbortController();
  const cancelled = new Error("cancelled");
  let enter = () => {},
    release = () => {};
  const started = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const answer = askQuestion(
    async () => {
      enter();
      await held;
      return "late";
    },
    {
      question: "probe",
      context: [],
      maxOutputBytes: 128,
      authorize: async () => true,
      signal: controller.signal,
    },
  ).catch((error) => error);
  await started;
  controller.abort(cancelled);
  try {
    expect(
      await Promise.race([
        answer,
        new Promise((resolve) => setImmediate(() => resolve("still pending"))),
      ]),
    ).toBe(cancelled);
  } finally {
    release();
    await answer;
  }
});
