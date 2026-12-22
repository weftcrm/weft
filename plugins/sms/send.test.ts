// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  nextDeliveryStatus,
  normalizeAllowedCountries,
  normalizeSmsPhone,
  redactSmsCode,
  renderSmsTemplate,
  sevenSmsProvider,
  smsProvider,
  validateSenderId,
  validateSmsTemplate,
  validSmsPurpose,
} from "./src/send.ts";

function signSeven(
  secret: Buffer,
  method: string,
  url: string,
  body: Buffer,
  timestamp: number,
  nonce: string,
) {
  const md5 = createHash("md5").update(body).digest("hex");
  const payload = [String(timestamp), nonce, method.toUpperCase(), url, md5].join("\n");
  return createHmac("sha256", secret).update(payload).digest("hex");
}

describe("SMS provider contract and seven.io EU adapter (S90)", () => {
  it("tracks delivery status without leaking verification codes in logs or errors", () => {
    const code = "847291";
    const template = validateSmsTemplate({
      key: "remote_sign_en",
      kind: "verification_code",
      body: "Your signing verification code is {{code}}.",
    });
    expect(template).not.toBeNull();
    const text = renderSmsTemplate(template!, code);
    expect(text).toBe("Your signing verification code is 847291.");

    const req = sevenSmsProvider.buildRequest(
      {
        to: "+393401234567",
        text: text!,
        from: "WeftSign",
        effectKey: "eff_001",
        ttlSeconds: 600,
      },
      "test-api-key",
    );
    expect(req.origin).toBe("https://gateway.seven.io");
    expect(req.path).toBe("/api/sms");
    expect(req.headers["x-api-key"]).toBe("test-api-key");

    const accepted = sevenSmsProvider.parseSendResponse(
      200,
      JSON.stringify({
        success: "100",
        total_price: 0.075,
        messages: [{ id: "77229318510", parts: 1, price: 0.075, success: true }],
      }),
    );
    expect(accepted).toEqual({
      outcome: "accepted",
      providerMessageId: "77229318510",
      costCents: 8,
      parts: 1,
    });
    expect(JSON.stringify(accepted)).not.toContain(code);

    const uncertain = sevenSmsProvider.parseSendResponse(503, "gateway timeout");
    expect(uncertain).toEqual({ outcome: "uncertain", errorCode: "http_503" });

    const redacted = redactSmsCode(`Provider echoed ${code}\nfor retry`, code);
    expect(redacted).not.toContain(code);
    expect(redacted).toContain("[REDACTED]");
  });

  it("verifies signed seven.io delivery webhooks and rejects bad signatures or stale timestamps", () => {
    const secret = Buffer.from("super-secret-webhook-signing-key");
    const url = "https://crm.example.test/api/connectors/sms";
    const body = Buffer.from(
      JSON.stringify({
        webhook_event: "dlr",
        webhook_timestamp: "2026-12-22T15:00:00Z",
        data: {
          msg_id: "77229318510",
          status: "DELIVERED",
          timestamp: "1766415600.123",
          foreign_id: "eff_001",
        },
      }),
    );
    const nowSec = 1766415605;
    const nonce = "a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6";
    const sig = signSeven(secret, "POST", url, body, nowSec, nonce);

    const ok = sevenSmsProvider.verifyWebhookSignature({
      method: "POST",
      url,
      rawBody: body,
      headers: {
        "x-signature": sig,
        "x-timestamp": String(nowSec),
        "x-nonce": nonce,
      },
      secret,
    });
    expect(ok).toEqual({ ok: true, nonce, timestamp: nowSec });

    const malformed = sevenSmsProvider.verifyWebhookSignature({
      method: "POST",
      url,
      rawBody: body,
      headers: {
        "x-signature": sig,
        "x-timestamp": "bad",
        "x-nonce": nonce,
      },
      secret,
    });
    expect(malformed.ok).toBe(false);

    const tampered = sevenSmsProvider.verifyWebhookSignature({
      method: "POST",
      url,
      rawBody: Buffer.from(body.toString() + " "),
      headers: {
        "x-signature": sig,
        "x-timestamp": String(nowSec),
        "x-nonce": nonce,
      },
      secret,
    });
    expect(tampered.ok).toBe(false);

    const parsed = sevenSmsProvider.parseWebhook(body);
    expect(parsed).toEqual({
      providerMessageId: "77229318510",
      effectKey: "eff_001",
      status: "delivered",
      eventTime: new Date(1766415600.123 * 1000).toISOString(),
      rawStatus: "DELIVERED",
    });
  });

  it("handles duplicate and out-of-order delivery status transitions monotonically", () => {
    const t1 = "2026-12-22T15:00:01.000Z";
    const t2 = "2026-12-22T15:00:05.000Z";
    const t3 = "2026-12-22T15:00:10.000Z";

    expect(nextDeliveryStatus("uncertain", "delivered", null, t3)).toEqual({
      apply: true,
      status: "delivered",
      reason: "applied",
    });
    expect(nextDeliveryStatus("delivered", "sent", t3, t2)).toEqual({
      apply: false,
      status: "delivered",
      reason: "out_of_order",
    });
    expect(nextDeliveryStatus("delivered", "failed", t3, t3)).toEqual({
      apply: false,
      status: "delivered",
      reason: "out_of_order",
    });
    expect(nextDeliveryStatus("delivered", "delivered", t3, t3)).toEqual({
      apply: false,
      status: "delivered",
      reason: "duplicate",
    });
    expect(nextDeliveryStatus("sent", "queued", t2, t1)).toEqual({
      apply: false,
      status: "sent",
      reason: "out_of_order",
    });
  });

  it("normalizes E.164 phone numbers, validates country allowlists, templates, and purposes", () => {
    expect(normalizeSmsPhone("0039 340-123-4567")).toEqual({
      e164: "+393401234567",
      country: "IT",
      callingCode: "39",
      last4: "4567",
    });
    expect(normalizeSmsPhone("+378 66123456")).toEqual({
      e164: "+37866123456",
      country: "SM",
      callingCode: "378",
      last4: "3456",
    });
    for (const raw of [
      "+18765550100",
      "+18095550100",
      "+14155550100",
      "+44 (0)7700 900123",
      "+4407700900123",
    ])
      expect(normalizeSmsPhone(raw)).toBeNull();
    expect(normalizeSmsPhone("0044 7700-900123")).toEqual(normalizeSmsPhone("+447700900123"));
    expect(normalizeSmsPhone("3401234567")).toBeNull();
    expect(normalizeSmsPhone("+999123456")).toBeNull();
    expect(normalizeAllowedCountries(["it", "SM", "de"])).toEqual(["DE", "IT", "SM"]);
    expect(normalizeAllowedCountries(["XX"])).toBeNull();
    expect(validateSenderId("WeftSign")).toBe("WeftSign");
    expect(validateSenderId("TooLongSenderName")).toBeUndefined();

    // Rejects URLs, newlines, extra placeholders, and promotional kinds
    expect(
      validateSmsTemplate({
        key: "bad_url",
        kind: "service_notice",
        body: "Check https://promo.example.test now",
      }),
    ).toBeNull();
    expect(
      validateSmsTemplate({
        key: "bad_var",
        kind: "verification_code",
        body: "Code {{code}} for {{name}}",
      }),
    ).toBeNull();
    expect(
      validateSmsTemplate({
        key: "bad_notice_var",
        kind: "service_notice",
        body: "Order {{id}} is ready",
      }),
    ).toBeNull();

    // Distinct from login 2FA
    expect(validSmsPurpose("remote_signature")).toBe(true);
    expect(validSmsPurpose("login_2fa")).toBe(false);
    expect(smsProvider("seven")?.region).toBe("eu");
    expect(smsProvider("unknown")).toBeNull();
  });
});
