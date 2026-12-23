// SPDX-License-Identifier: AGPL-3.0-only
// Only registry entries own origins, authentication and wire formats.
type Usage = { input: number; output: number; ticks: number | null };
type Adapter = {
  region: "EU" | "US";
  origin: string;
  headers: (key: string) => Record<string, string>;
  list: string;
  models: (body: Wire) => string[];
  build: (model: string, prompt: string, limit: number) => [string, unknown];
  parse: (body: Wire) => Usage & { text: string };
};
type Wire = {
  data?: { id: string }[];
  models?: { name: string; supportedGenerationMethods: string[] }[];
  choices?: { finish_reason: string; message: { content: string } }[];
  content?: { type: string; text: string }[];
  stop_reason?: string;
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    input_tokens: number;
    output_tokens: number;
    cost_in_usd_ticks?: number;
    inference_geo?: string;
  };
  candidates?: {
    finishReason: string;
    content: { parts: { text: string; thought?: boolean }[] };
  }[];
  usageMetadata: {
    promptTokenCount: number;
    candidatesTokenCount: number;
    thoughtsTokenCount?: number;
  };
};
class InvalidReply extends Error {}
function requireValid(value: unknown): asserts value {
  if (!value) throw new InvalidReply("ai_response");
}
const common = {
  headers: (key: string) => ({ authorization: "Bearer " + key }),
  list: "/v1/models",
  models: (body: Wire) => body.data?.map((m) => m.id) ?? [],
};
const messages = (content: string) => [{ role: "user", content }];
const chat = (origin: string, region: Adapter["region"], limitName: string): Adapter => ({
  ...common,
  origin,
  region,
  build: (model, prompt, limit) => [
    "/v1/chat/completions",
    { model, messages: messages(prompt), [limitName]: limit, stream: false },
  ],
  parse: ({ choices, usage }) => {
    const choice = choices?.[0];
    requireValid(choices?.length === 1 && choice?.finish_reason === "stop");
    return {
      text: choice.message.content,
      input: usage.prompt_tokens,
      output: usage.completion_tokens,
      ticks: usage.cost_in_usd_ticks ?? null,
    };
  },
});
export const directProviders = {
  openai: chat("https://eu.api.openai.com", "EU", "max_completion_tokens"),
  openaiUS: chat("https://us.api.openai.com", "US", "max_completion_tokens"),
  mistral: chat("https://api.eu.mistral.ai", "EU", "max_tokens"),
  mistralUS: chat("https://api.us.mistral.ai", "US", "max_tokens"),
  xai: chat("https://us.api.grok.com", "US", "max_completion_tokens"),
  anthropic: {
    ...common,
    region: "US",
    origin: "https://api.anthropic.com",
    headers: (key) => ({ "x-api-key": key, "anthropic-version": "2023-06-01" }),
    list: "/v1/models?limit=1000",
    build: (model, prompt, limit) => [
      "/v1/messages",
      { model, messages: messages(prompt), max_tokens: limit, inference_geo: "us" },
    ],
    parse: ({ content, stop_reason, usage }) => {
      requireValid(
        stop_reason === "end_turn" &&
          usage.inference_geo === "us" &&
          content?.length === 1 &&
          content[0]?.type === "text",
      );
      return {
        text: content[0].text,
        input: usage.input_tokens,
        output: usage.output_tokens,
        ticks: null,
      };
    },
  },
  google: {
    region: "US",
    origin: "https://generativelanguage.googleapis.com",
    headers: (key) => ({ "x-goog-api-key": key }),
    list: "/v1beta/models?pageSize=1000",
    models: (body) =>
      body.models
        ?.filter((m) => m.supportedGenerationMethods.includes("generateContent"))
        .map((m) => m.name.replace(/^models\//, "")) ?? [],
    build: (model, prompt, limit) => [
      "/v1beta/models/" + model + ":generateContent",
      { contents: [{ parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens: limit } },
    ],
    parse: ({ candidates, usageMetadata: u }) => {
      const candidate = candidates?.[0];
      requireValid(candidates?.length === 1 && candidate?.finishReason === "STOP");
      const parts = candidate.content.parts.filter((p) => !p.thought);
      requireValid(parts.every((p) => typeof p.text === "string"));
      return {
        text: parts.map((p) => p.text).join(""),
        input: u.promptTokenCount,
        output: u.candidatesTokenCount + (u.thoughtsTokenCount ?? 0),
        ticks: null,
      };
    },
  },
} satisfies Record<string, Adapter>;
export type DirectId = keyof typeof directProviders;
const validModel = (m: string) =>
  typeof m === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/.test(m);
const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
async function exchange(
  a: Adapter,
  key: string,
  path: string,
  signal: AbortSignal,
  body?: unknown,
  limit = 0,
  record?: (u: Usage) => void,
): Promise<Wire> {
  const response = await fetch(a.origin + path, {
    method: body ? "POST" : "GET",
    headers: { ...a.headers(key), "content-type": "application/json" },
    body: body ? JSON.stringify(body) : null,
    signal: AbortSignal.any([signal, AbortSignal.timeout(Math.min(240000, 30000 + 30 * limit))]),
    redirect: "error",
    cache: "no-store",
  });
  if (response.status === 429) throw Error("ai_rate");
  if (!response.ok) throw Error("ai_unavailable");
  requireValid(
    response.status === 200 &&
      response.headers.get("content-type")?.split(";")[0] === "application/json" &&
      response.body,
  );
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const part of response.body) {
    size += part.length;
    requireValid(size <= 1048576);
    chunks.push(Buffer.from(part));
  }
  let raw: string, wire: Wire;
  try {
    raw = new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(chunks));
    wire = JSON.parse(raw);
  } catch {
    throw new InvalidReply("ai_response");
  }
  requireValid(wire && typeof wire === "object");
  if (record) {
    const u = wire.usage,
      g = wire.usageMetadata;
    const input =
      a === directProviders.google
        ? g?.promptTokenCount
        : a === directProviders.anthropic
          ? u?.input_tokens
          : u?.prompt_tokens;
    const output =
      a === directProviders.google
        ? g?.candidatesTokenCount + (g?.thoughtsTokenCount ?? 0)
        : a === directProviders.anthropic
          ? u?.output_tokens
          : u?.completion_tokens;
    const ticks = a === directProviders.xai ? (u?.cost_in_usd_ticks ?? null) : null;
    if (count(input) && count(output) && (ticks === null || count(ticks)))
      record({ input, output, ticks });
  }
  requireValid(!raw.includes(key));
  return wire;
}
export async function modelsFor(id: DirectId, key: string) {
  try {
    const a = directProviders[id];
    return [
      ...new Set(
        a
          .models(await exchange(a, key, a.list, new AbortController().signal))
          .filter((m) => validModel(m) && !m.includes(key)),
      ),
    ].sort();
  } catch {
    throw Error("ai_catalog");
  }
}
export async function generate(
  id: DirectId,
  key: string,
  model: string,
  prompt: string,
  limit: number,
  signal: AbortSignal,
  record?: (u: Usage) => void,
) {
  try {
    requireValid(
      validModel(model) &&
        count(limit) &&
        limit > 0 &&
        limit <= 8192 &&
        Buffer.byteLength(prompt) <= 65536,
    );
    const a = directProviders[id];
    const [path, body] = a.build(model, prompt, limit);
    signal.throwIfAborted();
    const answer = a.parse(await exchange(a, key, path, signal, body, limit, record));
    const { input, output, ticks, text } = answer;
    requireValid(
      count(input) &&
        count(output) &&
        output <= limit &&
        (ticks === null || count(ticks)) &&
        typeof text === "string" &&
        text.replace(/[\p{Cc}\p{Bidi_Control}]/gu, "").trim() &&
        !text.replace(/(?![\n\t])[\p{Cc}\p{Bidi_Control}]/gu, "").includes(key) &&
        !text.includes("\0") &&
        Buffer.byteLength(text) <= 65536,
    );
    return answer;
  } catch (e) {
    if (e instanceof InvalidReply && record) throw Error("ai_unexpected");
    throw Error(e instanceof Error && e.message === "ai_rate" ? "ai_rate" : "ai_unavailable");
  }
}
