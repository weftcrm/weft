// SPDX-License-Identifier: AGPL-3.0-only
// Channel contract for Conversations (S83) and downstream channel plugins
// (WhatsApp Business, Email, WhatsApp Web, and S94 sequences).

export const CONVERSATIONS_ID = "com.weft.conversations";
export const CONVERSATIONS_CHANNEL_CAPABILITY = "conversations.channel";

export const CHANNEL_KINDS = Object.freeze([
  "email",
  "whatsapp_business",
  "whatsapp_web",
  "simulated",
] as const);
export type ChannelKind = (typeof CHANNEL_KINDS)[number];

export const DELIVERY_STATUSES = Object.freeze([
  "received",
  "queued",
  "sent",
  "delivered",
  "read",
  "failed",
  "uncertain",
] as const);
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

const LINE_KEY_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
const CLIENT_KEY_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/;
const SECRET_KEY_PATTERN =
  /(secret|token|password|api[_-]?key|authorization|bearer|cookie|private)/i;

export interface ChannelIdentity {
  readonly kind: ChannelKind;
  readonly lineKey: string;
  readonly label: string;
  readonly pluginId?: string;
}

export interface ChannelSendRequest {
  readonly threadId: string;
  readonly clientKey: string;
  readonly recipient: string;
  readonly subject?: string;
  readonly body: string;
  readonly attachmentFileId?: string;
}

export interface ChannelSendResult {
  readonly status: Exclude<DeliveryStatus, "received" | "read">;
  readonly externalId: string | null;
  readonly deduplicated: boolean;
  readonly recordedAt: string;
}

export interface ChannelInboundMessage {
  readonly kind: ChannelKind;
  readonly lineKey: string;
  readonly externalId: string;
  readonly externalThreadId?: string;
  readonly peerAddress?: string;
  readonly peerPhone?: string;
  readonly peerName?: string;
  readonly subject?: string;
  readonly body: string;
  readonly receivedAt: string;
  readonly origin?: string;
  readonly label?: string;
}

export interface ChannelReceipt {
  readonly externalId: string;
  readonly status: Extract<DeliveryStatus, "sent" | "delivered" | "read" | "failed">;
  readonly occurredAt: string;
}

export interface ChannelAdapter {
  readonly identity: ChannelIdentity;
  send(request: ChannelSendRequest): Promise<ChannelSendResult>;
  parseInbound(payload: unknown): ChannelInboundMessage;
  parseReceipt(payload: unknown): ChannelReceipt;
}

export class ChannelContractError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ChannelContractError";
    this.code = code;
  }
}

export function isChannelKind(value: unknown): value is ChannelKind {
  return typeof value === "string" && (CHANNEL_KINDS as readonly string[]).includes(value);
}

export function normalizeLineKey(value: unknown): string {
  if (typeof value !== "string") {
    throw new ChannelContractError("invalid_line_key", "Line key must be a string.");
  }
  const normalized = value.trim().toLowerCase();
  if (!LINE_KEY_PATTERN.test(normalized)) {
    throw new ChannelContractError(
      "invalid_line_key",
      "Line key must start with a lowercase letter and contain only a-z, 0-9, _ or -.",
    );
  }
  return normalized;
}

export function validateClientKey(value: unknown): string {
  if (typeof value !== "string" || !CLIENT_KEY_PATTERN.test(value.trim())) {
    throw new ChannelContractError(
      "invalid_client_key",
      "Client idempotency key must be 8 to 128 safe ASCII characters.",
    );
  }
  return value.trim();
}

export function validateChannelIdentity(input: {
  kind: unknown;
  lineKey: unknown;
  label: unknown;
  pluginId?: unknown;
}): ChannelIdentity {
  if (!isChannelKind(input.kind)) {
    throw new ChannelContractError("invalid_channel_kind", "Unsupported channel kind.");
  }
  const lineKey = normalizeLineKey(input.lineKey);
  if (
    typeof input.label !== "string" ||
    input.label.trim().length === 0 ||
    input.label.length > 80
  ) {
    throw new ChannelContractError(
      "invalid_channel_label",
      "Channel label must be 1..80 characters.",
    );
  }
  const pluginId =
    input.pluginId === undefined
      ? undefined
      : typeof input.pluginId === "string" && input.pluginId.trim().length > 0
        ? input.pluginId.trim()
        : (() => {
            throw new ChannelContractError(
              "invalid_plugin_id",
              "Plugin id must be a non-empty string.",
            );
          })();
  return Object.freeze({
    kind: input.kind,
    lineKey,
    label: input.label.trim(),
    ...(pluginId ? { pluginId } : {}),
  });
}

/**
 * Strips any secret-like keys from an untrusted channel response payload so
 * credentials or authorization tokens are never echoed back to callers or logs.
 */
export function sanitizeChannelResponse<T extends Record<string, unknown>>(
  payload: T,
): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (SECRET_KEY_PATTERN.test(key)) continue;
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      clean[key] = sanitizeChannelResponse(value as Record<string, unknown>);
    } else {
      clean[key] = value;
    }
  }
  return clean;
}

/**
 * Default simulated channels shipped by Conversations for local testing,
 * browser verification, and S94 sequence execution: one email channel and two
 * distinct messaging lines (sales and support).
 */
export const DEFAULT_SIMULATED_CHANNELS: readonly ChannelIdentity[] = Object.freeze([
  Object.freeze({ kind: "email", lineKey: "default", label: "Email" }),
  Object.freeze({ kind: "simulated", lineKey: "sales", label: "Sales line" }),
  Object.freeze({ kind: "simulated", lineKey: "support", label: "Support line" }),
]);

/**
 * Deterministic in-memory channel adapter used by unit tests and S94 sequences.
 * Enforces idempotent sends per clientKey and refuses secret echoes.
 */
export class SimulatedChannelAdapter implements ChannelAdapter {
  readonly identity: ChannelIdentity;
  private readonly sent = new Map<string, ChannelSendResult>();
  private sequence = 0;

  constructor(identity: ChannelIdentity) {
    this.identity = validateChannelIdentity(identity);
  }

  async send(request: ChannelSendRequest): Promise<ChannelSendResult> {
    const clientKey = validateClientKey(request.clientKey);
    const body = request.body.trim();
    if (body.length === 0 || body.length > 10_000) {
      throw new ChannelContractError("invalid_body", "Message body must be 1..10000 characters.");
    }
    const existing = this.sent.get(clientKey);
    if (existing) {
      return Object.freeze({ ...existing, deduplicated: true });
    }
    this.sequence += 1;
    const result: ChannelSendResult = Object.freeze({
      status: "sent",
      externalId: `sim:${this.identity.kind}:${this.identity.lineKey}:${this.sequence}`,
      deduplicated: false,
      recordedAt: new Date().toISOString(),
    });
    this.sent.set(clientKey, result);
    return result;
  }

  parseInbound(payload: unknown): ChannelInboundMessage {
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
      throw new ChannelContractError("invalid_inbound", "Inbound payload must be an object.");
    }
    const record = sanitizeChannelResponse(payload as Record<string, unknown>);
    const body = typeof record.body === "string" ? record.body.trim() : "";
    const externalId = typeof record.externalId === "string" ? record.externalId.trim() : "";
    if (!body || !externalId) {
      throw new ChannelContractError(
        "invalid_inbound",
        "Inbound message requires externalId and body.",
      );
    }
    return Object.freeze({
      kind: this.identity.kind,
      lineKey: this.identity.lineKey,
      externalId,
      ...(typeof record.externalThreadId === "string"
        ? { externalThreadId: record.externalThreadId.trim() }
        : {}),
      ...(typeof record.peerAddress === "string" ? { peerAddress: record.peerAddress.trim() } : {}),
      ...(typeof record.peerPhone === "string" ? { peerPhone: record.peerPhone.trim() } : {}),
      ...(typeof record.peerName === "string" ? { peerName: record.peerName.trim() } : {}),
      ...(typeof record.subject === "string" ? { subject: record.subject.trim() } : {}),
      body,
      receivedAt:
        typeof record.receivedAt === "string" ? record.receivedAt : new Date().toISOString(),
      ...(typeof record.origin === "string" ? { origin: record.origin.trim() } : {}),
      ...(typeof record.label === "string" ? { label: record.label.trim() } : {}),
    });
  }

  parseReceipt(payload: unknown): ChannelReceipt {
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
      throw new ChannelContractError("invalid_receipt", "Receipt payload must be an object.");
    }
    const record = sanitizeChannelResponse(payload as Record<string, unknown>);
    const externalId = typeof record.externalId === "string" ? record.externalId.trim() : "";
    const status = record.status;
    if (
      !externalId ||
      (status !== "sent" && status !== "delivered" && status !== "read" && status !== "failed")
    ) {
      throw new ChannelContractError(
        "invalid_receipt",
        "Receipt requires externalId and valid status.",
      );
    }
    return Object.freeze({
      externalId,
      status,
      occurredAt:
        typeof record.occurredAt === "string" ? record.occurredAt : new Date().toISOString(),
    });
  }

  sentCount(): number {
    return this.sent.size;
  }
}
