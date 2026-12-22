// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, expect, it, vi } from "vitest";
import manifest from "../release/manifest.json" with { type: "json" };
import { catalog, estimate, fresh, infer, match, prepare, probe } from "../src/provider.ts";

const a = {
  id: "example",
  provider: "sample",
  input: 1,
  output: 2,
  limit: 3000,
  budget: true,
  accept: true,
  pin: true,
  fallback: true,
};
const key = "inf_fixture";
const reply = (provider: string, model: string) =>
  Response.json(
    { model, choices: [{ message: { content: "OK" } }] },
    { headers: { "x-si-provider-family": provider, "x-si-served-by": "marketplace" } },
  );
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
it("pins one provider and limits output", async () => {
  const send = vi.fn(async () => reply("sample", "example"));
  vi.stubGlobal("fetch", send);
  for (const prompt of [probe, "è"]) {
    expect(await infer(key, a, prompt, Date.now(), async () => true)).toMatchObject({ ok: true });
    expect(send).toHaveBeenLastCalledWith(
      "https://api.surplusintelligence.ai/v1/chat/completions",
      expect.objectContaining({
        method: "POST",
        redirect: "error",
        body: JSON.stringify({
          model: "example",
          provider: ["sample"],
          messages: [{ role: "user", content: prompt }],
          max_tokens: 1024,
          stream: false,
        }),
      }),
    );
  }
  expect(prepare(a, "è").micro).toBe(prepare(a, "a").micro + 1);
  expect(manifest.actions).toEqual([]);
});
it("rejects malformed pins, stale prices, revoked consent and excess estimates before sending", async () => {
  const send = vi.fn();
  vi.stubGlobal("fetch", send);
  for (const provider of [
    "",
    "sample,other",
    "sample/other",
    "sample ",
    "unknown",
    "https://sample.test",
  ]) {
    await expect(
      infer(key, { ...a, provider }, probe, Date.now(), async () => true),
    ).rejects.toThrow("ai_policy");
  }
  await expect(infer(key, a, probe, 0, async () => true)).rejects.toThrow();
  await expect(infer(key, a, probe, Date.now(), async () => false)).rejects.toThrow();
  expect(() => prepare({ ...a, limit: 1 }, probe)).toThrow("ai_budget");
  for (const invalid of ["inf_admin_x", "missing-prefix"]) {
    await expect(infer(invalid, a, probe, Date.now(), async () => true)).rejects.toThrow(
      "ai_policy",
    );
  }
  expect(send).not.toHaveBeenCalled();
});
it("never retries or accepts an unverified route", async () => {
  const send = vi.fn();
  vi.stubGlobal("fetch", send);
  for (const r of [
    reply("other", "example"),
    reply("sample", "other"),
    Response.json({}),
    reply("unknown", "example"),
    reply("sample", ""),
  ]) {
    send.mockResolvedValueOnce(r);
    expect(await infer(key, a, probe, Date.now(), async () => true)).toMatchObject({ ok: false });
  }
  send.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await expect(infer(key, a, probe, Date.now(), async () => true)).rejects.toThrow(
    "ai_unavailable",
  );
  expect(send).toHaveBeenCalledTimes(6);
});
it("bounds public catalogues and excludes unsupported rows", async () => {
  const send = vi.fn();
  vi.stubGlobal("fetch", send);
  const models = [
    {
      model: "example",
      providers: [
        { provider: "sample", pricing: { input: 1, output: 2 } },
        { provider: "missing" },
        { provider: "malformed pin", pricing: { input: 1, output: 2 } },
      ],
    },
  ];
  const updated_at = new Date().toISOString();
  send.mockResolvedValueOnce(
    Response.json({
      updated_at,
      models: [...models, { ...models[0], model: "media", mediaType: "video" }],
    }),
  );
  expect((await catalog()).pairs).toEqual([
    { id: "example", provider: "sample", input: 1, output: 2 },
  ]);
  for (const r of [
    Response.json({ updated_at, models: [...models, ...models] }),
    Response.json({ updated_at: new Date(0).toISOString(), models }),
    Response.json({ updated_at, models, padding: " ".repeat(4194305) }),
  ]) {
    send.mockResolvedValueOnce(r);
    await expect(catalog()).rejects.toThrow("ai_unavailable");
  }
});

it.each(["preferred_key", "fallback_key", "unknown", null])(
  "rejects a valid completion served by %s",
  async (rail) => {
    const response = reply(a.provider, a.id);
    if (rail === null) response.headers.delete("x-si-served-by");
    else response.headers.set("x-si-served-by", rail);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(response));
    expect(await infer(key, a, probe, Date.now(), async () => true)).toEqual({
      ok: false,
      received: a.provider,
    });
  },
);
it("rejects truncated marketplace replies and blank text", async () => {
  const truncated = reply(a.provider, a.id);
  truncated.headers.set("x-si-truncated", "1");
  for (const response of [
    truncated,
    ...["", "   "].map((content) =>
      Response.json(
        { model: a.id, choices: [{ message: { content } }] },
        { headers: reply(a.provider, a.id).headers },
      ),
    ),
  ]) {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(response));
    expect(await infer(key, a, probe, Date.now(), async () => true)).toEqual({
      ok: false,
      received: a.provider,
    });
  }
});
it("accepts only a matching request record when the model is omitted", async () => {
  const completion = (id: string, model?: string) => {
    const headers = reply(a.provider, a.id).headers;
    headers.set("x-request-id", id);
    return Response.json({ model, choices: [{ message: { content: "OK" } }] }, { headers });
  };
  const send = vi.fn();
  vi.stubGlobal("fetch", send);
  for (const model of [a.id, "other", undefined]) {
    send
      .mockResolvedValueOnce(completion("request_1"))
      .mockResolvedValueOnce(Response.json({ model }));
    expect((await infer(key, a, probe, Date.now(), async () => true)).ok).toBe(model === a.id);
    expect(send).toHaveBeenLastCalledWith(
      "https://api.surplusintelligence.ai/v1/requests/request_1",
      expect.objectContaining({
        method: "GET",
        redirect: "error",
        headers: { Authorization: "Bearer " + key },
      }),
    );
  }
  for (const response of [completion("../invalid"), completion("request_1", "wrong")]) {
    send.mockResolvedValueOnce(response);
    expect((await infer(key, a, probe, Date.now(), async () => true)).ok).toBe(false);
  }
  expect(send).toHaveBeenCalledTimes(8);
  send.mockResolvedValueOnce(completion("request_2"));
  const authorize = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
  expect((await infer(key, a, probe, Date.now(), authorize)).ok).toBe(false);
  expect(send).toHaveBeenCalledTimes(9);
});
it("allows one minute of clock skew around the five minute cache window", () => {
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now);
  expect([60001, 60000, 0, -300000, -360000, -360001].map((delta) => fresh(now + delta))).toEqual([
    false,
    true,
    true,
    true,
    true,
    false,
  ]);
});
it("checks reasoning price changes and applies the higher output rate once", async () => {
  const pricing = { input: 1, output: 2, reasoning: 4 };
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValueOnce(
      Response.json({
        updated_at: new Date().toISOString(),
        models: [{ model: a.id, providers: [{ provider: a.provider, pricing }] }],
      }),
    ),
  );
  const { pairs } = await catalog();
  expect(match(pairs, a)).toBeUndefined();
  expect(match(pairs, { ...a, reasoning: 4 })).toBeDefined();
  expect(estimate({ ...a, reasoning: 1 }, probe)).toBe(estimate(a, probe));
  expect(estimate({ ...a, reasoning: 4 }, probe)).toBe(estimate(a, probe) + 2048);
  expect(() => prepare({ ...a, reasoning: 4 }, probe)).toThrow("ai_budget");
});

it("propagates cancellation to the active transport", async () => {
  const controller = new AbortController();
  const send = vi.fn<typeof fetch>(async () => {
    controller.abort();
    return Response.json({});
  });
  vi.stubGlobal("fetch", send);
  await infer(key, a, probe, Date.now(), async () => true, controller.signal).catch(
    () => undefined,
  );
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
});
