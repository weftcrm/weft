// SPDX-License-Identifier: AGPL-3.0-only
import { createHmac, timingSafeEqual } from "node:crypto";
import limits from "../views/lines.json" with { type: "json" };

export { limits };
export const image =
  "ghcr.io/rmyndharis/openwa:0.41.2@sha256:2f12b8cdacd25e79d2a106eed1fded3d443b5bfb1806b8d61f12743689bcabf0";

type Line = { session: string; apiKey: string; phone?: string };
type Transport = (url: string, init: RequestInit) => Promise<Response>;
const sessionId = /^[a-zA-Z0-9-]{1,128}$/;
const phone = /^[1-9]\d{1,19}$/;
const direct = /^([1-9]\d{1,19})@(c\.us|lid)$/;
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("Invalid payload");
  return value as Record<string, unknown>;
}
function identifier(value: unknown) {
  if (typeof value !== "string" || !/^[!-~]{1,256}$/.test(value)) throw Error("Invalid identifier");
  return value;
}

// OpenWA signs the original bytes. Routing and replay keys in HTTP headers are unsigned.
export function verify(raw: Buffer, signature: string, secret: string, session: string) {
  if (!secret || !sessionId.test(session) || !/^sha256=[a-f0-9]{64}$/.test(signature)) return null;
  const digest = createHmac("sha256", secret).update(raw).digest();
  if (!timingSafeEqual(digest, Buffer.from(signature.slice(7), "hex"))) return null;
  try {
    const body = object(JSON.parse(raw.toString("utf8")));
    if (body.sessionId !== session) return null;
    return {
      key: identifier(body.idempotencyKey),
      event: identifier(body.event),
      data: object(body.data),
    };
  } catch {
    return null;
  }
}

export function tooFarAhead(timestamp: unknown) {
  return typeof timestamp === "number" && timestamp > Math.floor(Date.now() / 1000) + 300;
}

export function incoming(data: Record<string, unknown>) {
  if (
    data.fromMe !== false ||
    data.isGroup !== false ||
    data.isStatusBroadcast ||
    typeof data.from !== "string" ||
    data.from !== data.chatId
  )
    return null;
  const match = direct.exec(data.from);
  if (
    !match ||
    typeof data.timestamp !== "number" ||
    !Number.isSafeInteger(data.timestamp) ||
    data.timestamp <= 0 ||
    tooFarAhead(data.timestamp) ||
    typeof data.body !== "string" ||
    data.body.includes("\0")
  )
    return null;
  const lid = match[2] === "lid";
  return {
    id: identifier(data.id),
    phone: lid
      ? typeof data.senderPhone === "string" && phone.test(data.senderPhone)
        ? data.senderPhone
        : ""
      : match[1],
    user: lid ? data.from : "",
    time: data.timestamp,
    body: data.body.slice(0, 10000),
    stop: data.body.trim().toUpperCase() === "STOP",
  };
}

async function json(response: Response) {
  if (!response.ok || !response.body) throw Error("Bridge unavailable");
  const chunks: Buffer[] = [];
  let size = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 262144) {
      await reader.cancel();
      throw Error("Bridge unavailable");
    }
    chunks.push(Buffer.from(value));
  }
  return object(JSON.parse(Buffer.concat(chunks).toString()));
}

// The origin is a deployment setting. Neither the browser nor an event can select it.
export function bridge(origin: string, line: Line, transport: Transport = fetch) {
  const url = new URL(origin);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.origin !== origin ||
    !sessionId.test(line.session) ||
    !line.apiKey ||
    (line.phone !== undefined && !phone.test(line.phone))
  )
    throw Error("Invalid line");
  const base = origin + limits.session + line.session;
  async function request(path: string, post: boolean, key?: string, body?: string) {
    return transport(base + path, {
      method: post ? "POST" : "GET",
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(15000),
      headers: {
        "X-API-Key": line.apiKey,
        ...(key ? { "Idempotency-Key": key, "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body } : {}),
    });
  }
  async function state(action: "status" | "start" | "logout") {
    if (!line.phone) throw Error("Invalid line");
    const value = await json(
      await request(action === "status" ? "" : "/" + action, action !== "status"),
    );
    if (
      value.id !== line.session ||
      (value.phone != null && value.phone !== line.phone) ||
      (value.status === "ready" && value.phone !== line.phone) ||
      typeof value.status !== "string" ||
      ![
        "created",
        "initializing",
        "qr_ready",
        "authenticating",
        "ready",
        "disconnected",
        "action_required",
        "failed",
      ].includes(value.status)
    )
      throw Error("Line unavailable");
    return value.status;
  }
  return {
    async resolve(contactId: string) {
      if (!direct.test(contactId) || !contactId.endsWith("@lid")) return "";
      try {
        const value = await json(
          await request("/contacts/" + encodeURIComponent(contactId) + "/phone", false),
        );
        return value.contactId === contactId &&
          typeof value.phone === "string" &&
          phone.test(value.phone)
          ? value.phone
          : "";
      } catch {
        return "";
      }
    },
    async manage(action: "status" | "start" | "logout" | "qr") {
      try {
        if (action !== "qr") return { status: await state(action) };
        if ((await state("status")) !== "qr_ready") throw Error();
        const value = await json(await request("/qr", false));
        if (
          value.status !== "qr_ready" ||
          typeof value.qrCode !== "string" ||
          !/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(value.qrCode)
        )
          throw Error();
        return { status: "qr_ready", qr: value.qrCode, expires: Date.now() + limits.qrLifetimeMs };
      } catch {
        throw Error("Line unavailable");
      }
    },
    async send(key: string, chatId: string, text: string, claim: () => Promise<boolean>) {
      if (!direct.test(chatId) || !text.trim() || text.length > 4096 || !/^[!-~]{1,255}$/.test(key))
        return { status: "blocked" } as const;
      try {
        if ((await state("status")) !== "ready" || !(await claim()))
          return { status: "blocked" } as const;
      } catch {
        return { status: "blocked" } as const;
      }
      try {
        const response = await request(
          "/messages/send-text",
          true,
          key,
          JSON.stringify({ chatId, text }),
        );
        if (response.status === 429) return { status: "limited" } as const;
        if (response.status !== 201) throw Error();
        return { status: "sent", id: identifier((await json(response)).messageId) } as const;
      } catch {
        return { status: "uncertain" } as const;
      }
    },
  };
}
