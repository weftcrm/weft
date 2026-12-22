// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from "node:crypto";
import settings from "../views/settings.json" with { type: "json" };

export { settings };
export const SURPLUS = "com.weft.surplus";
export const origin = "https://api.surplusintelligence.ai";
export const terms = createHash("sha256").update(JSON.stringify(settings)).digest("hex");
export const budgets = "https://www.surplusintelligence.ai/docs/organizations/api-keys";
const maxOutput = 1024;
const family = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z][a-z0-9_-]{0,47}$/.test(value) && value !== "unknown";
const rate = (value: unknown): value is number =>
  typeof value === "number" && value > 0 && value <= 1000000;
export type Pair = {
  provider: string;
  id: string;
  input: number;
  output: number;
  reasoning?: number;
};
export type Approval = Pair & {
  health?: boolean;
  limit: number;
  budget: boolean;
  pin: boolean;
  fallback: boolean;
  accept: boolean;
};
export function valid(a: Approval) {
  return (
    a.accept === true &&
    a.budget === true &&
    a.pin === true &&
    a.fallback === true &&
    Number.isSafeInteger(a.limit) &&
    a.limit > 0 &&
    family(a.provider) &&
    rate(a.input) &&
    rate(a.output) &&
    (a.reasoning === undefined || a.reasoning === 0 || rate(a.reasoning))
  );
}
export function fresh(at: number) {
  const age = Date.now() - at;
  // The public matrix is cached for five minutes. Allow a minute of clock skew.
  return age >= -60000 && age <= 360000;
}
async function read(response: Response, limit: number) {
  const reader = response.body?.getReader();
  if (!reader) throw Error("ai_unavailable");
  const chunks: Buffer[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      limit -= value.length;
      if (limit < 0) throw Error("ai_unavailable");
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
function deadline(ms: number, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export async function catalog(signal?: AbortSignal) {
  try {
    const response = await fetch(origin + "/v1/prices", {
      cache: "no-store",
      redirect: "error",
      signal: deadline(10000, signal),
    });
    if (!response.ok) throw Error();
    const data = await read(response, 4 * 1024 * 1024);
    const at = Date.parse(data.updated_at);
    if (
      typeof data.updated_at !== "string" ||
      !fresh(at) ||
      !Array.isArray(data.models) ||
      data.models.length > 4096
    )
      throw Error();
    const pairs: Pair[] = [];
    const seen = new Set<string>();
    for (const row of data.models) {
      if (
        row.mediaType ||
        row.mediaPricing ||
        typeof row.model !== "string" ||
        !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(row.model)
      )
        continue;
      if (!Array.isArray(row.providers) || row.providers.length > 128) throw Error();
      for (const entry of row.providers) {
        const provider = entry.provider;
        const { input, output, reasoning } = entry.pricing ?? {};
        if (
          !family(provider) ||
          !rate(input) ||
          !rate(output) ||
          (reasoning !== undefined && reasoning !== 0 && !rate(reasoning))
        )
          continue;
        const key = provider + " " + row.model;
        if (seen.has(key) || pairs.length >= 8192) throw Error();
        seen.add(key);
        pairs.push({
          provider,
          id: row.model,
          input,
          output,
          ...(reasoning === undefined ? {} : { reasoning }),
        });
      }
    }
    return { at, pairs };
  } catch {
    throw Error("ai_unavailable");
  }
}
export function match(pairs: Pair[], a: Pair) {
  return pairs.find(
    (p) =>
      p.provider === a.provider &&
      p.id === a.id &&
      p.input === a.input &&
      p.output === a.output &&
      p.reasoning === a.reasoning,
  );
}
export const probe = "Reply OK.";
export function estimate(pair: Pair, prompt: string) {
  const messages = [{ role: "user", content: prompt }];
  return Math.ceil(
    Buffer.byteLength(JSON.stringify(messages)) * pair.input +
      maxOutput * Math.max(pair.output, pair.reasoning ?? 0),
  );
}
export function prepare(a: Approval, prompt: string) {
  if (!valid(a) || typeof prompt !== "string" || !prompt || prompt.length > 131072)
    throw Error("ai_policy");
  const messages = [{ role: "user", content: prompt }];
  const micro = estimate(a, prompt);
  if (!Number.isSafeInteger(micro) || micro > a.limit) throw Error("ai_budget");
  return {
    micro,
    body: JSON.stringify({
      model: a.id,
      provider: [a.provider],
      messages,
      max_tokens: maxOutput,
      stream: false,
    }),
  };
}
// A missing model may be verified against this request's own settlement record.
// Never substitute an alias header, the submitted model or another completion.
async function recordedModel(
  key: string,
  id: string | null,
  authorize: () => Promise<boolean>,
  signal?: AbortSignal,
) {
  if (!id || !/^[A-Za-z0-9_-]{1,128}$/.test(id) || id.includes(key) || !(await authorize()))
    return null;
  const response = await fetch(origin + "/v1/requests/" + id, {
    method: "GET",
    headers: { Authorization: "Bearer " + key },
    redirect: "error",
    cache: "no-store",
    signal: deadline(10000, signal),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  const record = await read(response, 64 * 1024);
  return record?.model;
}
export async function infer(
  key: string,
  a: Approval,
  prompt: string,
  at: number,
  authorize: () => Promise<boolean>,
  signal?: AbortSignal,
) {
  const { body, micro } = prepare(a, prompt);
  if (
    !/^inf_[A-Za-z0-9_-]+$/.test(key) ||
    key.startsWith("inf_admin_") ||
    !(await authorize()) ||
    !fresh(at)
  )
    throw Error("ai_policy");
  let response: Response;
  try {
    response = await fetch(origin + "/v1/chat/completions", {
      method: "POST",
      body,
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
      redirect: "error",
      signal: deadline(120000, signal),
    });
  } catch {
    throw Error("ai_unavailable");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw Error("ai_unavailable");
  }
  const reported = response.headers.get("x-si-provider-family");
  const received = family(reported) && reported !== key ? reported : null;
  const reject = { ok: false as const, received };
  if (
    received !== a.provider ||
    response.headers.get("x-si-served-by") !== "marketplace" ||
    response.headers.get("x-si-truncated") === "1"
  ) {
    await response.body?.cancel().catch(() => undefined);
    return reject;
  }
  try {
    const data = await read(response, 512 * 1024);
    const text = data?.choices?.[0]?.message?.content;
    if (data?.error || typeof text !== "string" || !text.trim() || text.includes(key))
      return reject;
    const model =
      data.model ??
      (await recordedModel(key, response.headers.get("x-request-id"), authorize, signal));
    if (model !== a.id) return reject;
    return { ok: true as const, text, micro };
  } catch {
    return reject;
  }
}
