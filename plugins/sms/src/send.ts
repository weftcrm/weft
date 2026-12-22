// SPDX-License-Identifier: AGPL-3.0-only
// Generic SMS provider contract and first EU adapter (seven.io, Kiel, Germany).
// Pure module: zero database or network I/O. Never logs or returns verification codes.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export type SmsProviderId = "seven";
export type SmsTemplateKind = "verification_code" | "service_notice";
export type SmsDeliveryStatus =
  "pending" | "uncertain" | "queued" | "sent" | "delivered" | "failed";

export interface NormalizedPhone {
  e164: string;
  country: string;
  callingCode: string;
  last4: string;
}

export interface SmsSendRequest {
  to: string;
  text: string;
  from?: string | undefined;
  effectKey: string;
  ttlSeconds?: number | undefined;
}

export interface SmsPreparedHttpRequest {
  method: "POST";
  origin: string;
  path: string;
  headers: Record<string, string>;
  body: string;
}

export type SmsSendParseResult =
  | {
      outcome: "accepted";
      providerMessageId: string;
      costCents: number | null;
      parts: number;
    }
  | {
      outcome: "rejected";
      errorCode: string;
    }
  | {
      outcome: "uncertain";
      errorCode: string;
    };

export interface SmsWebhookVerifyInput {
  method: string;
  url: string;
  rawBody: Buffer;
  headers: Record<string, string | null | undefined>;
  secret: Buffer;
  nowMs?: number | undefined;
}

export interface SmsWebhookVerifyResult {
  ok: boolean;
  nonce?: string;
  timestamp?: number;
  reason?: string;
}

export interface SmsDeliveryReport {
  providerMessageId: string;
  effectKey: string | null;
  status: Exclude<SmsDeliveryStatus, "pending" | "uncertain">;
  eventTime: string;
  rawStatus: string;
}

export interface SmsProvider {
  readonly id: SmsProviderId;
  readonly origin: string;
  readonly sendPath: string;
  readonly region: "eu";
  readonly webhookWindowSeconds: number;
  buildRequest(input: SmsSendRequest, apiKey: string): SmsPreparedHttpRequest;
  parseSendResponse(status: number, rawBody: string): SmsSendParseResult;
  verifyWebhook(input: SmsWebhookVerifyInput): SmsWebhookVerifyResult;
  parseWebhook(rawBody: Buffer): SmsDeliveryReport | null;
}

// Prefix-to-ISO-3166-1 alpha-2 table sorted longest prefix first so 3-digit
// codes (e.g. +378 San Marino) match before 2-digit codes (e.g. +39 Italy).
const CALLING_PREFIXES: readonly (readonly [string, string])[] = [
  ["378", "SM"],
  ["376", "AD"],
  ["377", "MC"],
  ["351", "PT"],
  ["352", "LU"],
  ["353", "IE"],
  ["356", "MT"],
  ["357", "CY"],
  ["358", "FI"],
  ["359", "BG"],
  ["370", "LT"],
  ["371", "LV"],
  ["372", "EE"],
  ["385", "HR"],
  ["386", "SI"],
  ["420", "CZ"],
  ["421", "SK"],
  ["423", "LI"],
  ["30", "GR"],
  ["31", "NL"],
  ["32", "BE"],
  ["33", "FR"],
  ["34", "ES"],
  ["36", "HU"],
  ["39", "IT"],
  ["40", "RO"],
  ["41", "CH"],
  ["43", "AT"],
  ["44", "GB"],
  ["45", "DK"],
  ["46", "SE"],
  ["47", "NO"],
  ["48", "PL"],
  ["49", "DE"],
  ["1", "US"],
];

export const KNOWN_COUNTRIES: ReadonlySet<string> = new Set(CALLING_PREFIXES.map(([, iso]) => iso));

/**
 * Strictly normalize a phone number to E.164 (+<digits>, 7..15 digits)
 * and identify its country code. Refuses malformed or unmapped numbers.
 */
export function normalizeSmsPhone(raw: unknown): NormalizedPhone | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 32) return null;
  if (!/^[+0-9\s().-]+$/.test(trimmed)) return null;
  let compact = trimmed.replace(/[\s().-]/g, "");
  if (compact.startsWith("00")) compact = "+" + compact.slice(2);
  if (!/^\+[1-9][0-9]{6,14}$/.test(compact)) return null;
  const digits = compact.slice(1);
  for (const [prefix, country] of CALLING_PREFIXES) {
    if (digits.startsWith(prefix) && digits.length >= prefix.length + 4) {
      return {
        e164: compact,
        country,
        callingCode: prefix,
        last4: digits.slice(-4),
      };
    }
  }
  return null;
}

export function normalizeAllowedCountries(raw: readonly string[]): string[] | null {
  const out = new Set<string>();
  for (const item of raw) {
    const code = item.trim().toUpperCase();
    if (!code) continue;
    if (!KNOWN_COUNTRIES.has(code)) return null;
    out.add(code);
  }
  return [...out].sort();
}

export function validateSenderId(raw: string | null | undefined): string | null | undefined {
  if (raw === undefined || raw === null || raw.trim() === "") return null;
  const trimmed = raw.trim();
  if (/^[a-zA-Z0-9]{1,11}$/.test(trimmed) || /^[0-9]{3,16}$/.test(trimmed)) return trimmed;
  return undefined;
}

const TEMPLATE_KEY = /^[a-z][a-z0-9_.-]{1,63}$/;
const PLACEHOLDER = /\{\{[^}]+\}\}/g;
// Rejects free-form variable injection or promotional URLs in fixed service templates.
const FORBIDDEN_TEMPLATE_PATTERNS = /https?:\/\/|www\.|[\r\n\0]/i;

export function validateSmsTemplate(input: {
  key: string;
  kind: SmsTemplateKind;
  body: string;
}): { key: string; kind: SmsTemplateKind; body: string } | null {
  if (input.kind !== "verification_code" && input.kind !== "service_notice") return null;
  const key = input.key.trim();
  const body = input.body.trim();
  if (!TEMPLATE_KEY.test(key) || body.length < 8 || body.length > 320) return null;
  if (FORBIDDEN_TEMPLATE_PATTERNS.test(body)) return null;
  const placeholders = body.match(PLACEHOLDER) ?? [];
  if (input.kind === "verification_code") {
    if (placeholders.length !== 1 || placeholders[0] !== "{{code}}") return null;
  } else if (placeholders.length > 0) {
    return null;
  }
  return { key, kind: input.kind, body };
}

export function renderSmsTemplate(
  template: { kind: SmsTemplateKind; body: string },
  code?: string,
): string | null {
  if (template.kind === "verification_code") {
    if (!code || !/^[0-9]{6}$/.test(code)) return null;
    if (!template.body.includes("{{code}}")) return null;
    return template.body.replace("{{code}}", code);
  }
  if (code !== undefined) return null;
  return template.body;
}

/**
 * Strip any occurrence of a verification code from log or error strings.
 */
export function redactSmsCode(text: string, code?: string): string {
  let clean = text.replace(/[\r\n\0]/g, " ");
  if (code && code.length >= 4) clean = clean.split(code).join("[REDACTED]");
  return clean.slice(0, 240);
}

const STATUS_RANK: Record<SmsDeliveryStatus, number> = {
  pending: 0,
  uncertain: 1,
  queued: 2,
  sent: 3,
  delivered: 4,
  failed: 4,
};

/**
 * Monotonic delivery status transition guard for duplicate and out-of-order reports.
 * Terminal states (delivered, failed) never regress or flip.
 */
export function nextDeliveryStatus(
  current: SmsDeliveryStatus,
  incoming: Exclude<SmsDeliveryStatus, "pending" | "uncertain">,
  currentEventAt: string | null,
  incomingEventAt: string,
): { apply: boolean; status: SmsDeliveryStatus; reason: "applied" | "duplicate" | "out_of_order" } {
  if (current === incoming) {
    return { apply: false, status: current, reason: "duplicate" };
  }
  if (current === "delivered" || current === "failed") {
    return { apply: false, status: current, reason: "out_of_order" };
  }
  const currentRank = STATUS_RANK[current];
  const incomingRank = STATUS_RANK[incoming];
  if (incomingRank < currentRank) {
    return { apply: false, status: current, reason: "out_of_order" };
  }
  if (
    currentEventAt &&
    Date.parse(incomingEventAt) < Date.parse(currentEventAt) &&
    incomingRank <= currentRank
  ) {
    return { apply: false, status: current, reason: "out_of_order" };
  }
  return { apply: true, status: incoming, reason: "applied" };
}

function headerValue(
  headers: Record<string, string | null | undefined>,
  name: string,
): string | null {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower && typeof v === "string" && v.trim()) return v.trim();
  }
  return null;
}

const SEVEN_DLR_STATUS: Record<string, Exclude<SmsDeliveryStatus, "pending" | "uncertain">> = {
  ACCEPTED: "queued",
  BUFFERED: "queued",
  TRANSMITTED: "sent",
  DELIVERED: "delivered",
  NOTDELIVERED: "failed",
  EXPIRED: "failed",
  REJECTED: "failed",
  FAILED: "failed",
};

// seven.io adapter (seven communications GmbH & Co. KG, Kiel, Germany).
// Verified against official documentation on 2026-12-22:
// - SMS API: https://docs.seven.io/en/rest-api/endpoints/sms
// - Webhooks & HMAC-SHA256 signing: https://docs.seven.io/en/rest-api/endpoints/hooks
// - EU-only German servers / GDPR: https://www.seven.io/en/company/data-protection/
export const sevenSmsProvider: SmsProvider = {
  id: "seven",
  origin: "https://gateway.seven.io",
  sendPath: "/api/sms",
  region: "eu",
  webhookWindowSeconds: 30,

  buildRequest(input, apiKey) {
    const payload: Record<string, unknown> = {
      to: input.to,
      text: input.text,
      foreign_id: input.effectKey.slice(0, 64),
      json: 1,
    };
    if (input.from) payload.from = input.from;
    if (input.ttlSeconds !== undefined) {
      payload.ttl = Math.max(1, Math.ceil(input.ttlSeconds / 60));
    }
    return {
      method: "POST",
      origin: this.origin,
      path: this.sendPath,
      headers: {
        "x-api-key": apiKey,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(payload),
    };
  },

  parseSendResponse(status, rawBody) {
    if (status >= 500 || status === 408 || status === 429 || status === 0) {
      return { outcome: "uncertain", errorCode: `http_${status}` };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return status >= 200 && status < 300
        ? { outcome: "uncertain", errorCode: "malformed_json" }
        : { outcome: "rejected", errorCode: `http_${status}` };
    }
    if (!parsed || typeof parsed !== "object") {
      return { outcome: "uncertain", errorCode: "invalid_payload" };
    }
    const obj = parsed as {
      success?: unknown;
      total_price?: unknown;
      messages?: unknown;
    };
    const code = String(obj.success ?? "");
    const first = Array.isArray(obj.messages)
      ? (obj.messages[0] as
          | {
              id?: unknown;
              price?: unknown;
              parts?: unknown;
              success?: unknown;
              error?: unknown;
            }
          | undefined)
      : undefined;
    if (status >= 200 && status < 300 && (code === "100" || code === "101")) {
      if (!first || first.success !== true || !first.id) {
        return {
          outcome: "rejected",
          errorCode: first?.error ? `provider_${String(first.error)}` : `provider_${code}`,
        };
      }
      const price =
        typeof first.price === "number" && Number.isFinite(first.price) && first.price >= 0
          ? first.price
          : typeof obj.total_price === "number" &&
              Number.isFinite(obj.total_price) &&
              obj.total_price >= 0
            ? obj.total_price
            : null;
      const costCents = price === null ? null : Math.ceil(price * 100);
      const parts =
        typeof first.parts === "number" && Number.isInteger(first.parts) && first.parts > 0
          ? first.parts
          : 1;
      return {
        outcome: "accepted",
        providerMessageId: String(first.id),
        costCents,
        parts,
      };
    }
    if (status >= 400 && status < 500) {
      return { outcome: "rejected", errorCode: code ? `provider_${code}` : `http_${status}` };
    }
    if (code && code !== "100") {
      return { outcome: "rejected", errorCode: `provider_${code}` };
    }
    return { outcome: "uncertain", errorCode: "ambiguous_response" };
  },

  verifyWebhook({ method, url, rawBody, headers, secret, nowMs = Date.now() }) {
    if (!secret.length) return { ok: false, reason: "missing_secret" };
    const signature = headerValue(headers, "x-signature");
    const timestampRaw = headerValue(headers, "x-timestamp");
    const nonce = headerValue(headers, "x-nonce");
    if (!signature || !/^[a-f0-9]{64}$/i.test(signature)) {
      return { ok: false, reason: "invalid_signature_header" };
    }
    if (!timestampRaw || !/^\d{10}$/.test(timestampRaw)) {
      return { ok: false, reason: "invalid_timestamp" };
    }
    if (!nonce || !/^[a-zA-Z0-9]{16,64}$/.test(nonce)) {
      return { ok: false, reason: "invalid_nonce" };
    }
    const timestamp = Number(timestampRaw);
    if (Math.abs(nowMs / 1000 - timestamp) > this.webhookWindowSeconds) {
      return { ok: false, reason: "timestamp_expired" };
    }
    const bodyMd5 = createHash("md5").update(rawBody).digest("hex");
    const accountId = headerValue(headers, "x-account-id");
    const parts = [timestampRaw, nonce, method.toUpperCase(), url, bodyMd5];
    if (accountId) parts.push(accountId);
    const stringToSign = parts.join("\n");
    const expected = createHmac("sha256", secret).update(stringToSign).digest();
    const provided = Buffer.from(signature.toLowerCase(), "hex");
    if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
      return { ok: false, reason: "signature_mismatch" };
    }
    return { ok: true, nonce, timestamp };
  },

  parseWebhook(rawBody) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody.toString("utf8"));
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== "object") return null;
    const envelope = parsed as {
      webhook_event?: unknown;
      webhook_timestamp?: unknown;
      data?: unknown;
    };
    if (envelope.webhook_event !== "dlr" || !envelope.data || typeof envelope.data !== "object") {
      return null;
    }
    const data = envelope.data as {
      msg_id?: unknown;
      status?: unknown;
      timestamp?: unknown;
      foreign_id?: unknown;
    };
    const msgId =
      typeof data.msg_id === "string" || typeof data.msg_id === "number"
        ? String(data.msg_id).trim()
        : "";
    const rawStatus = typeof data.status === "string" ? data.status.trim().toUpperCase() : "";
    const mapped = SEVEN_DLR_STATUS[rawStatus];
    if (!msgId || !mapped) return null;
    let eventTime: string;
    if (typeof data.timestamp === "string" && /^\d+(\.\d+)?$/.test(data.timestamp)) {
      eventTime = new Date(Number(data.timestamp) * 1000).toISOString();
    } else if (typeof data.timestamp === "number" && Number.isFinite(data.timestamp)) {
      eventTime = new Date(data.timestamp * 1000).toISOString();
    } else if (
      typeof envelope.webhook_timestamp === "string" &&
      !Number.isNaN(Date.parse(envelope.webhook_timestamp))
    ) {
      eventTime = new Date(envelope.webhook_timestamp).toISOString();
    } else {
      return null;
    }
    const effectKey =
      typeof data.foreign_id === "string" && data.foreign_id.trim()
        ? data.foreign_id.trim().slice(0, 64)
        : null;
    return {
      providerMessageId: msgId,
      effectKey,
      status: mapped,
      eventTime,
      rawStatus,
    };
  },
};

export function smsProvider(id: string): SmsProvider | null {
  return id === "seven" ? sevenSmsProvider : null;
}

export const SMS_SIGNING_PURPOSES = ["remote_signature"] as const;
export type SmsCodePurpose = (typeof SMS_SIGNING_PURPOSES)[number];

/**
 * Validate verification code purpose. Explicitly forbids staff login 2FA reuse.
 */
export function validSmsPurpose(purpose: string): purpose is SmsCodePurpose {
  return (SMS_SIGNING_PURPOSES as readonly string[]).includes(purpose);
}
