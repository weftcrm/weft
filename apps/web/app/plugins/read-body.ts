// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Whether the body says that it is JSON. A form of another page cannot send this type without a
 * question from the browser first, so it is a second guard beside the origin.
 */
export function isJson(request: Request): boolean {
  const type = request.headers.get("content-type") ?? "";
  return type.split(";", 1)[0]?.trim().toLowerCase() === "application/json";
}

/** Stream the request body with a hard byte cap, including chunked transfers. */
export async function readBoundedText(request: Request, limit: number): Promise<string | null> {
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > limit)) {
    return null;
  }
  const reader = request.body?.getReader();
  if (reader === undefined) return null;
  let bytes = 0;
  let text = "";
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        if (bytes === 0) return null;
        return text + decoder.decode();
      }
      bytes += chunk.value.byteLength;
      if (bytes > limit) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}
