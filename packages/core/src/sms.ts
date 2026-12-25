// SPDX-License-Identifier: AGPL-3.0-only
// Stage S90: Core SMS service delivery and timed verification code engine.
// Separate from staff sign-in second factor. Never persists, logs, or returns verification codes.
import { createHash, createHmac, randomBytes, randomInt, randomUUID } from "node:crypto";
import { resolve4 } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import {
  normalizeAllowedCountries,
  normalizeSmsPhone,
  redactSmsCode,
  renderSmsTemplate,
  type SmsDeliveryStatus,
  type SmsPreparedHttpRequest,
  type SmsProviderId,
  type SmsTemplateKind,
  smsProvider,
  validateSenderId,
  validateSmsTemplate,
  validSmsPurpose,
} from "@weft/plugin-sms/send";
import type pg from "pg";
import { publicAddress } from "./connectors/dispatch.ts";
import { boundedBody } from "./connectors/inbound.ts";
import { type VaultScope, vaultKeys } from "./connectors/vault.ts";
import { asViewer } from "./contacts.ts";
import { withCompany } from "./context.ts";
import { open, seal } from "./two-factor.ts";

export const SMS_ID = "com.weft.sms";
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_WEBHOOK_BYTES = 64 * 1024;
const TRANSPORT_TIMEOUT_MS = 5000;

export type SmsTransport = (
  req: SmsPreparedHttpRequest,
) => Promise<{ status: number; body: string }>;

function apiKeyBinding(companyId: string, provider: string, keyId: string) {
  return JSON.stringify(["sms-api", companyId, provider, keyId]);
}

function webhookSecretBinding(companyId: string, provider: string, keyId: string) {
  return JSON.stringify(["sms-webhook", companyId, provider, keyId]);
}

export function smsPhoneKey(companyId: string, e164: string): Buffer {
  return createHmac("sha256", vaultKeys().smsPhoneKey)
    .update(JSON.stringify([companyId, e164]))
    .digest();
}

export function smsCodeDigest(
  companyId: string,
  purpose: string,
  targetRef: string,
  e164: string,
  code: string,
): Buffer {
  return createHmac("sha256", vaultKeys().smsCodeKey)
    .update(JSON.stringify([companyId, purpose, targetRef, e164, code]))
    .digest();
}

export async function resolveSmsTransport(override?: SmsTransport): Promise<SmsTransport> {
  if (override) return override;
  const hooked = (globalThis as { __weftSmsTransport?: SmsTransport }).__weftSmsTransport;
  if (process.env.WEFT_SMS_TEST_TRANSPORT === "1") {
    if (typeof hooked !== "function") throw Error("missing_fixture");
    return hooked;
  }
  return pinnedSmsTransport;
}

export async function pinnedSmsTransport(
  req: SmsPreparedHttpRequest,
): Promise<{ status: number; body: string }> {
  const url = new URL(req.origin);
  if (url.protocol !== "https:") throw new Error("unsafe_origin");
  const signal = AbortSignal.timeout(TRANSPORT_TIMEOUT_MS);
  const addresses = await Promise.race([
    resolve4(url.hostname),
    new Promise<never>((_, reject) =>
      signal.addEventListener("abort", () => reject(new Error("dns_timeout")), { once: true }),
    ),
  ]);
  const address = addresses[0];
  if (!address || !addresses.every(publicAddress)) throw new Error("blocked_address");

  return new Promise((resolve, reject) => {
    const httpReq = httpsRequest(
      {
        hostname: address,
        servername: url.hostname,
        port: url.port || 443,
        path: req.path,
        method: req.method,
        agent: false,
        signal,
        headers: {
          ...req.headers,
          host: url.host,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            res.destroy();
            reject(new Error("response_too_large"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks, size).toString("utf8"),
          });
        });
        res.on("error", reject);
      },
    );
    httpReq.on("error", reject);
    httpReq.end(req.body);
  });
}

export interface SmsSettingsInput {
  provider: SmsProviderId;
  apiKey: string;
  webhookSecret: string;
  senderId?: string | null;
  allowedCountries: readonly string[];
  dailySpendCapCents: number;
  estimatedCostCents?: number;
  maxPerActorDay?: number;
  maxPerPhoneDay?: number;
  codeReservePercent?: number;
  maxPerActorHour?: number;
  maxPerPhoneHour?: number;
  maxPerSiteHour?: number;
  maxPerCompanyHour?: number;
  phoneCooldownSeconds?: number;
  codeTtlSeconds?: number;
  maxCodeAttempts?: number;
}

export async function saveSmsSettings(
  scope: VaultScope,
  input: SmsSettingsInput,
): Promise<boolean> {
  const provider = smsProvider(input.provider);
  if (!provider) return false;
  const apiKey = input.apiKey.trim();
  const webhookSecret = input.webhookSecret.trim();
  if (
    apiKey.length < 8 ||
    apiKey.length > 4096 ||
    webhookSecret.length < 8 ||
    webhookSecret.length > 4096
  ) {
    return false;
  }
  const senderId = validateSenderId(input.senderId);
  if (senderId === undefined) return false;
  const countries = normalizeAllowedCountries(input.allowedCountries);
  if (!countries) return false;

  const dailyCap = Math.trunc(input.dailySpendCapCents);
  const estimatedCost = Math.trunc(input.estimatedCostCents ?? 10);
  const actorDay = input.maxPerActorDay ?? 10;
  const phoneDay = input.maxPerPhoneDay ?? 6;
  const reserve = input.codeReservePercent ?? 50;
  if (
    ![actorDay, phoneDay, reserve].every(Number.isInteger) ||
    actorDay < 1 ||
    actorDay > 500 ||
    phoneDay < 1 ||
    phoneDay > 50 ||
    reserve < 1 ||
    reserve > 100
  )
    return false;
  const maxActor = Math.trunc(input.maxPerActorHour ?? 20);
  const maxPhone = Math.trunc(input.maxPerPhoneHour ?? 3);
  const maxSite = Math.trunc(input.maxPerSiteHour ?? 50);
  const maxCompany = Math.trunc(input.maxPerCompanyHour ?? 100);
  const cooldown = Math.trunc(input.phoneCooldownSeconds ?? 30);
  const ttl = Math.trunc(input.codeTtlSeconds ?? 600);
  const maxAttempts = Math.trunc(input.maxCodeAttempts ?? 5);

  if (
    dailyCap < 0 ||
    dailyCap > 1_000_000 ||
    estimatedCost < 1 ||
    estimatedCost > 1000 ||
    maxActor < 1 ||
    maxActor > 200 ||
    maxPhone < 1 ||
    maxPhone > 20 ||
    maxSite < 1 ||
    maxSite > 500 ||
    maxCompany < 1 ||
    maxCompany > 1000 ||
    cooldown < 0 ||
    cooldown > 3600 ||
    ttl < 60 ||
    ttl > 1800 ||
    maxAttempts < 1 ||
    maxAttempts > 10
  ) {
    return false;
  }

  const keys = vaultKeys();
  const proof = randomBytes(32);
  const apiPlain = Buffer.from(apiKey, "utf8");
  const webhookPlain = Buffer.concat([proof, Buffer.from(webhookSecret, "utf8")]);
  try {
    const sealedApi = seal(
      keys.key,
      apiPlain,
      apiKeyBinding(scope.companyId, provider.id, keys.id),
    );
    const sealedWebhook = seal(
      keys.key,
      webhookPlain,
      webhookSecretBinding(scope.companyId, provider.id, keys.id),
    );
    const webhookProof = createHash("sha256").update(proof).digest();
    return await asViewer(
      scope.business,
      scope.companyId,
      scope.actor,
      async (client) =>
        (
          await client.query(
            "select weft.sms_settings_save($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) as ok",
            [
              provider.id,
              senderId,
              sealedApi,
              sealedWebhook,
              webhookProof,
              keys.id,
              countries,
              dailyCap,
              estimatedCost,
              maxActor,
              maxPhone,
              maxSite,
              maxCompany,
              cooldown,
              ttl,
              actorDay,
              phoneDay,
              reserve,
              maxAttempts,
            ],
          )
        ).rows[0]?.ok === true,
    );
  } finally {
    apiPlain.fill(0);
    webhookPlain.fill(0);
    proof.fill(0);
  }
}

export async function disconnectSms(scope: VaultScope): Promise<boolean> {
  return asViewer(
    scope.business,
    scope.companyId,
    scope.actor,
    async (client) =>
      (await client.query("select weft.sms_settings_disconnect() as ok")).rows[0]?.ok === true,
  );
}

export async function saveSmsTemplate(
  scope: VaultScope,
  input: { key: string; kind: SmsTemplateKind; body: string },
): Promise<boolean> {
  const valid = validateSmsTemplate(input);
  if (!valid) return false;
  return asViewer(
    scope.business,
    scope.companyId,
    scope.actor,
    async (client) =>
      (
        await client.query("select weft.sms_template_save($1,$2,$3) as ok", [
          valid.key,
          valid.kind,
          valid.body,
        ])
      ).rows[0]?.ok === true,
  );
}

export async function addSmsOpposition(scope: VaultScope, rawPhone: string): Promise<boolean> {
  const phone = normalizeSmsPhone(rawPhone);
  if (!phone) return false;
  const key = smsPhoneKey(scope.companyId, phone.e164);
  return asViewer(
    scope.business,
    scope.companyId,
    scope.actor,
    async (client) =>
      (await client.query("select weft.sms_opposition_add($1) as ok", [key])).rows[0]?.ok === true,
  );
}

export interface SmsView {
  owner: boolean;
  configured: boolean;
  settings: {
    provider: SmsProviderId;
    senderId: string | null;
    allowedCountries: string[];
    dailySpendCapCents: number;
    estimatedCostCents: number;
    maxPerActorDay: number;
    maxPerPhoneDay: number;
    codeReservePercent: number;
    maxPerActorHour: number;
    maxPerPhoneHour: number;
    maxPerSiteHour: number;
    maxPerCompanyHour: number;
    phoneCooldownSeconds: number;
    codeTtlSeconds: number;
    maxCodeAttempts: number;
  } | null;
  spentTodayCents: number;
  templates: { key: string; kind: SmsTemplateKind; body: string; active: boolean }[];
  sites: { id: string; name: string }[];
  deliveries: {
    id: string;
    effectKey: string;
    purpose: string;
    targetRef: string;
    phoneCountry: string;
    phoneLast4: string | null;
    status: SmsDeliveryStatus;
    errorCode: string | null;
    costCents: number;
    createdAt: string;
  }[];
}

export async function smsView(scope: VaultScope): Promise<SmsView | null> {
  return asViewer(
    scope.business,
    scope.companyId,
    scope.actor,
    async (client) =>
      (await client.query("select weft.sms_view() as value")).rows[0]?.value ?? null,
  ).catch((error: unknown) => {
    if (
      error instanceof Error &&
      "code" in error &&
      error.code === "42883" &&
      error.message.includes("weft.sms_view(")
    )
      return null;
    throw error;
  });
}

// No staff pool has EXECUTE on the customer functions. Only isolated fixtures
// call them through a customer scope.
interface CustomerScope {
  customer: pg.Pool;
  companyId: string;
}
/**
 * The signing screen of one quote (S93): no person is proven, and the hash of
 * the screen's token selects the one request the code is bound to. The
 * database reaches the customer functions for that request only.
 */
export interface SigningScope {
  signing: pg.Pool;
  companyId: string;
  tokenHash: Buffer;
}
type SmsScope = VaultScope | CustomerScope | SigningScope;

function inSmsScope<T>(scope: SmsScope, work: (client: pg.PoolClient) => Promise<T>) {
  if ("signing" in scope) return withCompany(scope.signing, scope.companyId, work);
  return "customer" in scope
    ? withCompany(scope.customer, scope.companyId, work)
    : asViewer(scope.business, scope.companyId, scope.actor, work);
}

/** The request and the number a signing scope is bound to, while it may go on. */
async function signingChannel(
  client: pg.ClientBase,
  scope: SigningScope,
): Promise<{ request: string; phone: string } | null> {
  const bound = (
    await client.query<{ value: { request: string; phone: string } | null }>(
      "select weft.quote_sign_channel($1) as value",
      [scope.tokenHash],
    )
  ).rows[0]?.value;
  return bound?.request && bound.phone ? bound : null;
}

export interface SendSmsCodeInput {
  effectKey?: string;
  templateKey: string;
  purpose: string;
  targetRef: string;
  siteId: string;
  contactId: string;
  transport?: SmsTransport;
}

export type SendSmsResult =
  | {
      ok: true;
      deliveryId: string;
      codeId: string | null;
      status: SmsDeliveryStatus;
      providerMessageId: string | null;
      errorCode?: string;
    }
  | {
      ok: false;
      error: string;
      deliveryId?: string;
      status?: SmsDeliveryStatus;
    };

async function executeSmsSend(
  scope: SmsScope,
  params: {
    effectKey: string;
    templateKey: string;
    kind: SmsTemplateKind;
    purpose: string;
    targetRef: string;
    test?: { phone: string; cost: number };
    siteId: string;
    contactId: string | null;
    code: string | null;
    transport?: SmsTransport | undefined;
  },
): Promise<SendSmsResult> {
  const targetRef = params.targetRef.trim();
  if (!targetRef || targetRef.length > 128) return { ok: false, error: "invalid_target" };
  if (!/^[a-zA-Z0-9._@-]{8,64}$/.test(params.effectKey)) {
    return { ok: false, error: "invalid_effect_key" };
  }

  const reservation = await inSmsScope(scope, async (client) => {
    if ("signing" in scope) {
      const bound = await signingChannel(client, scope);
      if (!bound) return { error: "unavailable" } as const;
      const normalized = normalizeSmsPhone(bound.phone);
      if (!normalized || !params.code) return { error: "invalid_phone" } as const;
      const result = await client.query("select weft.quote_sign_send($1,$2,$3,$4,$5,$6) as value", [
        scope.tokenHash,
        params.effectKey,
        smsPhoneKey(scope.companyId, normalized.e164),
        normalized.country,
        normalized.last4,
        smsCodeDigest(scope.companyId, params.purpose, bound.request, normalized.e164, params.code),
      ]);
      return { started: result.rows[0]?.value, normalized };
    }
    const customer = "customer" in scope;
    const raw =
      params.test?.phone ??
      (
        await client.query(
          customer
            ? "select weft.sms_recipient($1,$2,null) as phone"
            : "select weft.sms_contact_phone($1,$2) as phone",
          [params.contactId, params.siteId],
        )
      ).rows[0]?.phone;
    if (!raw) return { error: "contact_denied" } as const;
    const normalized = normalizeSmsPhone(raw);
    if (!normalized) return { error: "invalid_phone" } as const;
    // An opt-out follows the person: also the one of a number this contact had before.
    if (!customer && !params.test) {
      const former = await client.query<{ phones: string[] | null }>(
        "select weft.sms_former_phones($1,$2) as phones",
        [params.contactId, params.siteId],
      );
      // A restored copy may miss a number that refused. While it cannot tell, nothing leaves.
      const phones = former.rows[0]?.phones;
      if (!phones) return { error: "channel_opposed" } as const;
      const keys = phones.flatMap((digits) => {
        const old = normalizeSmsPhone(`+${digits}`);
        return old ? [smsPhoneKey(scope.companyId, old.e164)] : [];
      });
      const opposed = await client.query<{ opposed: boolean }>(
        "select weft.sms_opposed($1) as opposed",
        [keys],
      );
      if (opposed.rows[0]!.opposed) return { error: "channel_opposed" } as const;
    }
    const phone = [
      smsPhoneKey(scope.companyId, normalized.e164),
      normalized.country,
      normalized.last4,
    ];
    const args = [
      params.effectKey,
      params.templateKey,
      targetRef,
      params.siteId,
      params.contactId,
      ...phone,
    ];
    const result = params.test
      ? await client.query("select weft.sms_test_start($1,$2,$3,$4,$5,$6) as value", [
          params.effectKey,
          params.siteId,
          ...phone,
          params.test.cost,
        ])
      : customer && params.code
        ? await client.query(
            "select weft.sms_customer_start($1,$2,$3,$4,$5,$6,$7,$8,$9) as value",
            [
              ...args,
              smsCodeDigest(
                scope.companyId,
                params.purpose,
                targetRef,
                normalized.e164,
                params.code,
              ),
            ],
          )
        : await client.query("select weft.sms_send_start($1,$2,$3,$4,$5,$6,$7,$8) as value", args);
    return { started: result.rows[0]?.value, normalized };
  });
  if ("error" in reservation) return { ok: false, error: reservation.error! };
  const { started, normalized } = reservation;

  if (!started?.ok) {
    return {
      ok: false,
      error: String(started?.error ?? "refused"),
      ...(started?.delivery_id ? { deliveryId: String(started.delivery_id) } : {}),
      ...(started?.status ? { status: started.status as SmsDeliveryStatus } : {}),
    };
  }

  const deliveryId = String(started.delivery_id);
  const codeId = started.code_id ? String(started.code_id) : null;
  const provider = smsProvider(String(started.provider));
  const keys = vaultKeys();
  if (!provider || String(started.key_id) !== keys.id) {
    await finishDelivery(scope, deliveryId, "rejected", null, 0, 1, "vault_key_mismatch");
    return { ok: false, error: "vault_key_mismatch", deliveryId, status: "failed" };
  }

  const apiKeyBuf = open(
    keys.key,
    Buffer.from(String(started.sealed_api_key), "hex"),
    apiKeyBinding(scope.companyId, provider.id, keys.id),
  );
  if (!apiKeyBuf) {
    await finishDelivery(scope, deliveryId, "rejected", null, 0, 1, "vault_open_failed");
    return { ok: false, error: "vault_open_failed", deliveryId, status: "failed" };
  }

  const messageText = renderSmsTemplate(
    { kind: params.kind, body: String(started.template_body) },
    params.code ?? undefined,
  );
  if (!messageText) {
    apiKeyBuf.fill(0);
    await finishDelivery(scope, deliveryId, "rejected", null, 0, 1, "template_render_failed");
    return { ok: false, error: "template_render_failed", deliveryId, status: "failed" };
  }

  let prepared: SmsPreparedHttpRequest;
  try {
    prepared = provider.buildRequest(
      {
        to: normalized.e164,
        text: messageText,
        from: started.sender_id ? String(started.sender_id) : undefined,
        effectKey: params.effectKey,
        ttlSeconds:
          params.kind === "verification_code" ? Number(started.code_ttl_seconds) : undefined,
      },
      apiKeyBuf.toString("utf8"),
    );
  } finally {
    apiKeyBuf.fill(0);
  }

  // Commit fence is already persisted in sms_deliveries ('pending').
  // Never retry automatically on transport error or uncertain response.
  const transport = await resolveSmsTransport(params.transport);
  try {
    const response = await transport(prepared);
    const parsed = provider.parseSendResponse(response.status, response.body);
    if (parsed.outcome === "accepted") {
      await finishDelivery(
        scope,
        deliveryId,
        "accepted",
        parsed.providerMessageId,
        parsed.costCents,
        parsed.parts,
        null,
      );
      return {
        ok: true,
        deliveryId,
        codeId,
        status: "queued",
        providerMessageId: parsed.providerMessageId,
      };
    }
    if (parsed.outcome === "rejected") {
      const safeCode = redactSmsCode(parsed.errorCode, params.code ?? undefined)
        .toLowerCase()
        .replace(/[^a-z0-9_.-]/g, "_")
        .slice(0, 64);
      await finishDelivery(
        scope,
        deliveryId,
        "rejected",
        null,
        0,
        1,
        safeCode || "provider_rejected",
      );
      return { ok: false, error: safeCode || "provider_rejected", deliveryId, status: "failed" };
    }
    const safeCode = redactSmsCode(parsed.errorCode, params.code ?? undefined)
      .toLowerCase()
      .replace(/[^a-z0-9_.-]/g, "_")
      .slice(0, 64);
    await finishDelivery(scope, deliveryId, "uncertain", null, null, 1, safeCode || "uncertain");
    return {
      ok: true,
      deliveryId,
      codeId,
      status: "uncertain",
      providerMessageId: null,
      errorCode: safeCode || "uncertain",
    };
  } catch {
    // Transport error / timeout / lost connection -> uncertain. Never auto-retry, never leak code.
    await finishDelivery(scope, deliveryId, "uncertain", null, null, 1, "transport_uncertain");
    return {
      ok: true,
      deliveryId,
      codeId,
      status: "uncertain",
      providerMessageId: null,
      errorCode: "transport_uncertain",
    };
  }
}

async function finishDelivery(
  scope: SmsScope,
  deliveryId: string,
  outcome: "accepted" | "rejected" | "uncertain",
  providerMessageId: string | null,
  actualCostCents: number | null,
  parts: number,
  errorCode: string | null,
) {
  await inSmsScope(scope, (client) =>
    "signing" in scope
      ? client.query("select weft.quote_sign_sent($1,$2,$3,$4,$5,$6,$7)", [
          scope.tokenHash,
          deliveryId,
          outcome,
          providerMessageId,
          actualCostCents,
          parts,
          errorCode,
        ])
      : client.query(
          "customer" in scope
            ? "select weft.sms_finish(null,$1,$2,$3,$4,$5,$6)"
            : "select weft.sms_send_finish($1,$2,$3,$4,$5,$6)",
          [deliveryId, outcome, providerMessageId, actualCostCents, parts, errorCode],
        ),
  );
}

/**
 * Issue and send a timed verification code (e.g. for remote signing S93).
 * The plaintext code is generated in memory, handed only to the provider transport,
 * and never returned, logged, or stored.
 */
export async function sendSmsCode(
  scope: CustomerScope | SigningScope,
  input: SendSmsCodeInput,
): Promise<SendSmsResult> {
  if (!validSmsPurpose(input.purpose)) {
    return { ok: false, error: "invalid_purpose" };
  }
  const code = randomInt(0, 1_000_000).toString().padStart(6, "0");
  return executeSmsSend(scope, {
    effectKey: input.effectKey ?? `sms_${randomUUID().replace(/-/g, "")}`,
    templateKey: input.templateKey,
    kind: "verification_code",
    purpose: input.purpose,
    targetRef: input.targetRef,
    siteId: input.siteId,
    contactId: input.contactId,
    code,
    transport: input.transport,
  });
}

/**
 * Send the code of a signing screen (S93) to the number bound to its request.
 * The code exists only in memory and in the message handed to the provider.
 */
export async function sendSigningCode(
  scope: SigningScope,
  transport?: SmsTransport,
): Promise<SendSmsResult> {
  const code = randomInt(0, 1_000_000).toString().padStart(6, "0");
  return executeSmsSend(scope, {
    effectKey: `sms_${randomUUID().replace(/-/g, "")}`,
    templateKey: "quote_signature",
    kind: "verification_code",
    purpose: "remote_signature",
    targetRef: "quote_signature",
    siteId: "",
    contactId: null,
    code,
    transport,
  });
}

/** Check the code typed on a signing screen against its bound request. */
export async function verifySigningCode(
  scope: SigningScope,
  rawCode: string,
): Promise<{ ok: true } | { ok: false; reason: string; remaining?: number }> {
  const code = rawCode.trim();
  if (!/^[0-9]{6}$/.test(code)) return { ok: false, reason: "invalid_format" };
  const res = await inSmsScope(scope, async (client) => {
    const bound = await signingChannel(client, scope);
    const normalized = bound ? normalizeSmsPhone(bound.phone) : null;
    if (!bound || !normalized) {
      // A request already signed answers as signed, so a retry finds its order.
      return (
        await client.query("select weft.quote_sign_verify($1,null,null) as value", [
          scope.tokenHash,
        ])
      ).rows[0]?.value;
    }
    return (
      await client.query("select weft.quote_sign_verify($1,$2,$3) as value", [
        scope.tokenHash,
        smsPhoneKey(scope.companyId, normalized.e164),
        smsCodeDigest(scope.companyId, "remote_signature", bound.request, normalized.e164, code),
      ])
    ).rows[0]?.value;
  });
  if (res?.ok) return { ok: true };
  return {
    ok: false,
    reason: String(res?.reason ?? "invalid_code"),
    ...(typeof res?.remaining === "number" ? { remaining: res.remaining } : {}),
  };
}

export interface SendSmsNoticeInput {
  effectKey?: string;
  templateKey: string;
  targetRef: string;
  siteId: string;
  contactId: string;
  transport?: SmsTransport;
}

/**
 * Send an owner-approved fixed service notice (never promotional, always respects oppositions).
 */
export async function sendSmsServiceNotice(
  scope: VaultScope,
  input: SendSmsNoticeInput,
): Promise<SendSmsResult> {
  return executeSmsSend(scope, {
    effectKey: input.effectKey ?? `sms_${randomUUID().replace(/-/g, "")}`,
    templateKey: input.templateKey,
    kind: "service_notice",
    purpose: "service_notice",
    targetRef: input.targetRef,
    siteId: input.siteId,
    contactId: input.contactId,
    code: null,
    transport: input.transport,
  });
}

export async function sendSmsConnectionTest(
  scope: VaultScope,
  input: { phone: string; cost: number; siteId: string; transport?: SmsTransport },
) {
  return executeSmsSend(scope, {
    effectKey: randomUUID(),
    templateKey: "connection_test",
    kind: "service_notice",
    purpose: "service_notice",
    targetRef: "connection_test",
    siteId: input.siteId,
    contactId: null,
    code: null,
    test: { phone: input.phone, cost: input.cost },
    transport: input.transport,
  });
}

export interface VerifySmsCodeInput {
  purpose: string;
  targetRef: string;
  phone: string;
  code: string;
}

export type VerifySmsCodeResult =
  | { ok: true; codeId: string; deliveryId: string }
  | { ok: false; reason: string; remaining?: number };

export async function verifySmsCode(
  scope: CustomerScope,
  input: VerifySmsCodeInput,
): Promise<VerifySmsCodeResult> {
  if (!validSmsPurpose(input.purpose)) return { ok: false, reason: "invalid_purpose" };
  const normalized = normalizeSmsPhone(input.phone);
  if (!normalized) return { ok: false, reason: "invalid_phone" };
  const targetRef = input.targetRef.trim();
  if (!targetRef || targetRef.length > 128) return { ok: false, reason: "invalid_target" };
  const code = input.code.trim();
  if (!/^[0-9]{6}$/.test(code)) return { ok: false, reason: "invalid_format" };

  const pKey = smsPhoneKey(scope.companyId, normalized.e164);
  const digest = smsCodeDigest(scope.companyId, input.purpose, targetRef, normalized.e164, code);
  const res = await inSmsScope(
    scope,
    async (client) =>
      (
        await client.query("select weft.sms_code_verify($1,$2,$3,$4) as value", [
          input.purpose,
          targetRef,
          pKey,
          digest,
        ])
      ).rows[0]?.value,
  );
  if (res?.ok) {
    return { ok: true, codeId: String(res.code_id), deliveryId: String(res.delivery_id) };
  }
  return {
    ok: false,
    reason: String(res?.reason ?? "invalid_code"),
    ...(typeof res?.remaining === "number" ? { remaining: res.remaining } : {}),
  };
}

/**
 * Receive and verify a signed SMS delivery status webhook from the configured provider.
 */
export async function smsWebhook(
  business: pg.Pool,
  companyId: string,
  request: Request,
  options?: { webhookUrl?: string },
): Promise<Response> {
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const loaded = await withCompany(
    business,
    companyId,
    async (client) =>
      (await client.query("select weft.sms_webhook_load() as value")).rows[0]?.value,
  );
  if (!loaded) return new Response(null, { status: 403 });

  const provider = smsProvider(String(loaded.provider));
  const keys = vaultKeys();
  if (!provider || String(loaded.key_id) !== keys.id) {
    return new Response(null, { status: 503 });
  }

  const plain = open(
    keys.key,
    Buffer.from(String(loaded.sealed_webhook_secret), "hex"),
    webhookSecretBinding(companyId, provider.id, keys.id),
  );
  if (!plain || plain.length <= 32) return new Response(null, { status: 503 });

  try {
    const rawBody = await boundedBody(request, MAX_WEBHOOK_BYTES);
    if (!rawBody) return new Response(null, { status: 413 });
    const proof = plain.subarray(0, 32);
    const secret = plain.subarray(32);

    const headerObj: Record<string, string | null> = {};
    request.headers.forEach((value, key) => {
      headerObj[key] = value;
    });

    const verified = provider.verifyWebhookSignature({
      method: request.method,
      url: options?.webhookUrl ?? request.url,
      rawBody,
      headers: headerObj,
      secret,
    });
    if (
      !verified.ok ||
      !verified.nonce ||
      !verified.timestamp ||
      !Number.isFinite(loaded.database_ms) ||
      Math.abs(loaded.database_ms / 1000 - verified.timestamp) > provider.webhookWindowSeconds
    ) {
      return new Response(null, { status: 403 });
    }

    const report = provider.parseWebhook(rawBody);
    if (!report) return new Response(null, { status: 400 });

    const applied = await withCompany(
      business,
      companyId,
      async (client) =>
        (
          await client.query("select weft.sms_webhook_apply($1,$2,$3,$4,$5) as value", [
            proof,
            verified.nonce,
            report.providerMessageId,
            report.effectKey,
            report.status,
          ])
        ).rows[0]?.value,
    );
    if (!applied?.ok) return new Response(null, { status: 403 });
    return new Response(null, { status: 200, headers: { "cache-control": "no-store" } });
  } finally {
    plain.fill(0);
  }
}
