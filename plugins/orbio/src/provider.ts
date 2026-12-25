// SPDX-License-Identifier: AGPL-3.0-only
import { createIncognitoClient, type PrivateProvider } from "@orbiodotso/incognito";
import settings from "../views/settings.json" with { type: "json" };

export { settings };
export const ORBIO = "com.weft.orbio";
export const probe = "Synthetic example: reply OK for a length of 2 cm.";
export const origin = "https://api.orbio.so";
const baseURL = origin + "/api/v1";
export interface Pair {
  provider: PrivateProvider;
  id: string;
  maxOutput: number;
}

function invalid(): never {
  throw new Error("ai_unavailable");
}
export function decodeCatalog(payload: unknown): Pair[] {
  if (payload === null || typeof payload !== "object") return invalid();
  const lists = Array.isArray(payload)
    ? [payload]
    : ["data", "models"]
        .filter((k) => Object.hasOwn(payload, k))
        .map((k) => Reflect.get(payload, k));
  if (lists.length !== 1 || !Array.isArray(lists[0])) return invalid();
  const seen = new Set<string>();
  return lists[0].map((item: unknown) => {
    if (!item || typeof item !== "object") return invalid();
    const { provider, id, maxOutput } = item as Pair;
    if (
      !["phala", "near", "orbio-private"].includes(provider) ||
      typeof id !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,255}$/.test(id) ||
      !Number.isSafeInteger(maxOutput) ||
      maxOutput < 1 ||
      seen.has(provider + " " + id)
    )
      return invalid();
    seen.add(provider + " " + id);
    return { provider, id, maxOutput };
  });
}

/** Room for 1,000 models with 4 KB each. Weft reads three short fields of each one. */
const CATALOG_BYTES = 4 * 1024 * 1024;
/** The JSON of an answer, counted as it comes out of its compression. A longer one is refused. */
async function read(response: Response, limit: number): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return invalid();
  const chunks: Uint8Array[] = [];
  let left = limit;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(Buffer.concat(chunks).toString());
      left -= value.byteLength;
      if (left < 0) return invalid();
      chunks.push(value);
    }
  } finally {
    // Without this the rest would go on arriving.
    void reader.cancel().catch(() => {});
  }
}

export async function catalog(apiKey: string, transport = fetch, signal?: AbortSignal) {
  try {
    const response = await transport(baseURL + "/incognito/models", {
      headers: { Authorization: "Bearer " + apiKey },
      cache: "no-store",
      redirect: "error",
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(10000)])
        : AbortSignal.timeout(10000),
    });
    if (!response.ok) return invalid();
    return decodeCatalog(await read(response, CATALOG_BYTES));
  } catch {
    return invalid();
  }
}

// Only the pinned adapter handles evidence, sealing, receipt verification and decryption.
// Re-authorize after attestation, immediately before releasing the sealed request.
export async function infer(
  apiKey: string,
  pair: Pair,
  prompt: string,
  authorize: () => Promise<boolean>,
  transport = fetch,
  signal?: AbortSignal,
) {
  const deadline = AbortSignal.timeout(120000);
  try {
    const client = createIncognitoClient({
      apiKey,
      baseURL,
      fetch: async (url, init) => {
        const target = new URL(url instanceof Request ? url.url : String(url));
        if (target.origin === origin && target.pathname !== "/api/v1/incognito/orbio/attestation") {
          if (target.href !== baseURL + "/chat/completions" || !(await authorize()))
            return invalid();
        }
        const signals = [deadline];
        if (signal) signals.push(signal);
        if (init?.signal) signals.push(init.signal);
        return transport(url, { ...init, redirect: "error", signal: AbortSignal.any(signals) });
      },
    });
    const result = await client.request({
      provider: pair.provider,
      model: pair.id,
      maxTokens: pair.maxOutput,
      prompt,
    });
    if (
      result.provider !== pair.provider ||
      result.model !== pair.id ||
      result.evidence.provider !== pair.provider ||
      result.route
    )
      return invalid();
    return { text: result.text, usage: result.usage };
  } catch {
    return invalid();
  }
}
