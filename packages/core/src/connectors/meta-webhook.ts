// SPDX-License-Identifier: AGPL-3.0-only
import { createHmac, timingSafeEqual } from "node:crypto";

export const maxBytes = 4194304;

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
  oversized?: () => Promise<void>,
) {
  if (
    request.method !== "POST" ||
    request.bodyUsed ||
    !request.body ||
    request.body.locked ||
    !/^sha256=[a-f0-9]{64}$/.test(request.headers.get("x-hub-signature-256") ?? "")
  )
    return 403;
  const declared = Number(request.headers.get("content-length"));
  if (declared > (oversized ? maxBytes * 2 : maxBytes)) return 413;
  if (busy >= 2) return 503;
  busy++;
  const reader = request.body.getReader();
  try {
    const raw = Buffer.allocUnsafe(maxBytes);
    let length = 0;
    let overflow: ReturnType<typeof createHmac> | undefined;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      // An edge may cut the stream at the limit. Only a complete, verified
      // request can increment a tenant counter. Never buffer the excess.
      if (length + value.length > maxBytes && oversized && length + value.length <= maxBytes * 2) {
        overflow ??= createHmac("sha256", secret).update(raw.subarray(0, length));
        overflow.update(value);
        length += value.length;
        continue;
      }
      if (length + value.length > maxBytes) {
        void reader.cancel().catch(() => {});
        return 413;
      }
      raw.set(value, length);
      length += value.length;
    }
    if (overflow) {
      if (
        secret.length &&
        timingSafeEqual(
          overflow.digest(),
          Buffer.from(request.headers.get("x-hub-signature-256")!.slice(7), "hex"),
        )
      )
        await oversized?.();
      return 413;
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
