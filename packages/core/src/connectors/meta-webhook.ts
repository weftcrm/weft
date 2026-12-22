// SPDX-License-Identifier: AGPL-3.0-only
import { createHmac, timingSafeEqual } from "node:crypto";

export const maxBytes = 1048576;

export function verifyMetaSignature(raw: Buffer, header: string | null, secret: Buffer) {
  return (
    !!secret.length &&
    !!header &&
    /^sha256=[a-f0-9]{64}$/.test(header) &&
    timingSafeEqual(
      createHmac("sha256", secret).update(raw).digest(),
      Buffer.from(header.slice(7), "hex"),
    )
  );
}
export function metaChallenge(url: URL, token: Buffer) {
  const q = url.searchParams;
  const actual = Buffer.from(q.get("hub.verify_token") ?? "");
  const value = q.get("hub.challenge") ?? "";
  return token.length &&
    token.length === actual.length &&
    timingSafeEqual(token, actual) &&
    q.get("hub.mode") === "subscribe" &&
    /^\d{1,128}$/.test(value)
    ? value
    : null;
}

// The transaction storing events must finish before the webhook can acknowledge them.
let busy = 0;
export async function receiveMetaWebhook(
  request: Request,
  secret: Buffer,
  store: (body: Buffer) => Promise<void>,
) {
  if (
    request.method !== "POST" ||
    request.bodyUsed ||
    !request.body ||
    request.body.locked ||
    !/^sha256=[a-f0-9]{64}$/.test(request.headers.get("x-hub-signature-256") ?? "")
  )
    return 403;
  if (Number(request.headers.get("content-length")) > maxBytes) return 413;
  if (busy >= 2) return 503;
  busy++;
  const reader = request.body.getReader();
  try {
    const raw = Buffer.allocUnsafe(maxBytes);
    let length = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.length > maxBytes) {
        void reader.cancel().catch(() => {});
        return 413;
      }
      raw.set(value, length);
      length += value.length;
    }
    const body = raw.subarray(0, length);
    if (!verifyMetaSignature(body, request.headers.get("x-hub-signature-256"), secret)) return 403;
    await store(body);
    return 200;
  } finally {
    busy--;
    reader.releaseLock();
  }
}
