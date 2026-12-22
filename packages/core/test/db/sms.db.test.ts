// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  addSmsOpposition,
  BUSINESS_ROLE,
  changePlugin,
  createContact,
  createOwner,
  createPerson,
  createSite,
  disconnectSms,
  installOfficialPlugin,
  issueInstallCode,
  personRights,
  RUNTIME_ROLE,
  readRoles,
  SMS_ID,
  type SmsTransport,
  saveSmsSettings,
  saveSmsTemplate,
  sendSmsCode,
  sendSmsServiceNotice,
  setPersonRoles,
  setPersonSites,
  smsView,
  smsWebhook,
  verifySmsCode,
  withCompany,
} from "../../src/index.ts";
import { createTestDatabase, openFullSession, type WebActor } from "../../src/testing.ts";

function signSevenWebhook(
  secret: string,
  method: string,
  url: string,
  body: Buffer,
  timestamp: number,
  nonce: string,
) {
  const md5 = createHash("md5").update(body).digest("hex");
  const payload = [String(timestamp), nonce, method.toUpperCase(), url, md5].join("\n");
  return createHmac("sha256", Buffer.from(secret, "utf8")).update(payload).digest("hex");
}

function extractCodeFromSmsBody(requestBody: string): string {
  const parsed = JSON.parse(requestBody) as { text: string };
  const match = parsed.text.match(/\b([0-9]{6})\b/);
  if (!match?.[1]) throw new Error("No 6-digit code in outbound SMS");
  return match[1];
}

it("enforces SMS verification code security, oppositions, limits, spend cap, signed webhooks, and S69a rights (S90)", {
  timeout: 90000,
}, async () => {
  const prevVault = process.env.WEFT_VAULT_KEY;
  process.env.WEFT_VAULT_KEY = randomBytes(32).toString("hex");
  const database = await createTestDatabase();
  const runtime = database.pool(RUNTIME_ROLE);
  const business = database.pool(BUSINESS_ROLE);
  const admin = await database.connect("admin");
  const company = randomUUID();
  const actor = async (id: string): Promise<WebActor> => ({
    kind: "user",
    id,
    credential: { kind: "web", session: await openFullSession(database, id) },
  });
  const passwordHash = async () => "fixture";

  try {
    await withCompany(runtime, company, (client) =>
      client.query("insert into weft.companies (id, name) values ($1, 'Bottega SMS')", [company]),
    );
    const installCode = await issueInstallCode(runtime, company);
    const owner = await actor(
      await createOwner(
        runtime,
        company,
        { code: installCode, name: "Elena", email: "elena@example.test" },
        passwordHash,
      ),
    );
    const siteA = await createSite(business, company, owner, "Rimini");
    const siteB = await createSite(business, company, owner, "Bologna");
    const salesRole = (await readRoles(business, company, owner)).find(
      (r) => r.readyKey === "sales",
    )!.id;
    const staffAId = await createPerson(
      business,
      company,
      owner,
      { name: "Paolo", email: "paolo@example.test" },
      passwordHash,
    );
    await setPersonRoles(business, company, owner, staffAId, [salesRole]);
    await setPersonSites(business, company, owner, staffAId, [siteA]);
    const staffA = await actor(staffAId);

    const ownerScope = { business, companyId: company, actor: owner };
    const staffAScope = { business, companyId: company, actor: staffA };

    // M1: Install official SMS plugin (declarative official plugins install enabled)
    expect((await installOfficialPlugin(business, company, owner, SMS_ID)).answer).toBe(
      "installed",
    );

    const webhookSecret = "webhook-signing-secret-s90-test-key";
    // Non-owner cannot save settings or templates
    expect(
      await saveSmsSettings(staffAScope, {
        provider: "seven",
        apiKey: "seven-api-key-123456",
        webhookSecret,
        allowedCountries: ["IT", "SM"],
        dailySpendCapCents: 100,
      }),
    ).toBe(false);
    expect(
      await saveSmsTemplate(staffAScope, {
        key: "sign_code",
        kind: "verification_code",
        body: "Your signing code is {{code}}.",
      }),
    ).toBe(false);

    // Owner configures provider, country allowlist, limits, and daily spend cap
    expect(
      await saveSmsSettings(ownerScope, {
        provider: "seven",
        apiKey: "seven-api-key-123456",
        webhookSecret,
        senderId: "WeftSign",
        allowedCountries: ["IT", "SM"],
        dailySpendCapCents: 200,
        estimatedCostCents: 10,
        maxPerActorHour: 20,
        maxPerPhoneHour: 5,
        maxPerSiteHour: 50,
        maxPerCompanyHour: 100,
        phoneCooldownSeconds: 0,
        codeTtlSeconds: 300,
        maxCodeAttempts: 3,
      }),
    ).toBe(true);

    // M6: Promotional / URL template rejected; fixed service & code templates approved
    expect(
      await saveSmsTemplate(ownerScope, {
        key: "promo_bad",
        kind: "service_notice",
        body: "Special offer at https://promo.example.test",
      }),
    ).toBe(false);
    expect(
      await saveSmsTemplate(ownerScope, {
        key: "sign_code",
        kind: "verification_code",
        body: "Verification code for document signing: {{code}}.",
      }),
    ).toBe(true);
    expect(
      await saveSmsTemplate(ownerScope, {
        key: "service_ready",
        kind: "service_notice",
        body: "Your service appointment is confirmed.",
      }),
    ).toBe(true);

    const contactId = await createContact(business, company, owner, {
      kind: "person",
      name: "Giulia Verdi",
      source: "walk_in",
      siteId: siteA,
      phone: "+39 340 111 2233",
    });

    // Track simulated transport calls
    const sentRequests: { body: string; headers: Record<string, string> }[] = [];
    let msgSeq = 0;
    const okTransport: SmsTransport = async (req) => {
      msgSeq++;
      sentRequests.push({ body: req.body, headers: req.headers });
      return {
        status: 200,
        body: JSON.stringify({
          success: "100",
          total_price: 0.08,
          messages: [{ id: `seven-msg-${msgSeq}`, parts: 1, price: 0.08, success: true }],
        }),
      };
    };

    const t0 = new Date("2026-12-22T10:00:00.000Z");

    // M3: Login 2FA purpose refused
    expect(
      await sendSmsCode(ownerScope, {
        templateKey: "sign_code",
        purpose: "login_2fa",
        targetRef: "quote:rev-1",
        phone: "+393401112233",
        siteId: siteA,
        customerRequested: true,
        now: t0,
        transport: okTransport,
      }),
    ).toEqual({ ok: false, error: "invalid_purpose" });

    // M7: Unallowed country refused
    expect(
      await sendSmsCode(ownerScope, {
        templateKey: "sign_code",
        purpose: "remote_signature",
        targetRef: "quote:rev-1",
        phone: "+491711234567",
        siteId: siteA,
        customerRequested: true,
        now: t0,
        transport: okTransport,
      }),
    ).toEqual({ ok: false, error: "country_not_allowed" });

    // M8: Site access enforced (staffA cannot send from siteB)
    expect(
      await sendSmsCode(staffAScope, {
        templateKey: "sign_code",
        purpose: "remote_signature",
        targetRef: "quote:rev-1",
        phone: "+393401112233",
        siteId: siteB,
        customerRequested: true,
        now: t0,
        transport: okTransport,
      }),
    ).toEqual({ ok: false, error: "site_denied" });

    // M6: Unapproved template refused
    expect(
      await sendSmsCode(ownerScope, {
        templateKey: "nonexistent_tpl",
        purpose: "remote_signature",
        targetRef: "quote:rev-1",
        phone: "+393401112233",
        siteId: siteA,
        customerRequested: true,
        now: t0,
        transport: okTransport,
      }),
    ).toEqual({ ok: false, error: "template_not_approved" });

    // M2 + M4: Send first verification code with explicit effectKey
    const firstSend = await sendSmsCode(ownerScope, {
      effectKey: "eff-quote-rev1-attempt1",
      templateKey: "sign_code",
      purpose: "remote_signature",
      targetRef: "quote:rev-1",
      phone: "0039 340-111-2233",
      siteId: siteA,
      contactId,
      customerRequested: true,
      now: t0,
      transport: okTransport,
    });
    expect(firstSend.ok).toBe(true);
    if (!firstSend.ok) throw new Error("first send failed");
    expect(firstSend.status).toBe("queued");
    expect(sentRequests).toHaveLength(1);
    const code1 = extractCodeFromSmsBody(sentRequests[0]!.body);

    // M2: Verify plaintext code does NOT appear anywhere in DB, audit, view, or return value
    expect(JSON.stringify(firstSend)).not.toContain(code1);
    const viewAfterSend = await smsView(ownerScope);
    expect(JSON.stringify(viewAfterSend)).not.toContain(code1);
    expect(JSON.stringify(viewAfterSend)).not.toContain("seven-api-key-123456");
    expect(JSON.stringify(viewAfterSend)).not.toContain(webhookSecret);
    const dbDump = await admin.query(
      "select row_to_json(d)::text as j from weft.sms_deliveries d where company_id=$1 union all select row_to_json(c)::text from weft.sms_codes c where company_id=$1 union all select row_to_json(a)::text from weft.audit_facts a where company_id=$1",
      [company],
    );
    for (const row of dbDump.rows) {
      expect(row.j).not.toContain(code1);
    }

    // M4: Duplicate effectKey refused without calling transport again
    const dupSend = await sendSmsCode(ownerScope, {
      effectKey: "eff-quote-rev1-attempt1",
      templateKey: "sign_code",
      purpose: "remote_signature",
      targetRef: "quote:rev-1",
      phone: "+393401112233",
      siteId: siteA,
      contactId,
      customerRequested: true,
      now: t0,
      transport: okTransport,
    });
    expect(dupSend).toMatchObject({ ok: false, error: "duplicate_effect" });
    expect(sentRequests).toHaveLength(1);

    // M3: Issuing a second code supersedes the first code (only one active code)
    const secondSend = await sendSmsCode(ownerScope, {
      effectKey: "eff-quote-rev1-attempt2",
      templateKey: "sign_code",
      purpose: "remote_signature",
      targetRef: "quote:rev-1",
      phone: "+393401112233",
      siteId: siteA,
      contactId,
      customerRequested: true,
      now: new Date(t0.getTime() + 10_000),
      transport: okTransport,
    });
    expect(secondSend.ok).toBe(true);
    const code2 = extractCodeFromSmsBody(sentRequests[1]!.body);

    // Old code1 is rejected (superseded)
    expect(
      await verifySmsCode(ownerScope, {
        purpose: "remote_signature",
        targetRef: "quote:rev-1",
        phone: "+393401112233",
        code: code1 === code2 ? "000000" : code1,
        now: new Date(t0.getTime() + 15_000),
      }),
    ).toMatchObject({ ok: false, reason: "invalid_code" });

    // Wrong recipient phone rejected
    expect(
      await verifySmsCode(ownerScope, {
        purpose: "remote_signature",
        targetRef: "quote:rev-1",
        phone: "+393409998877",
        code: code2,
        now: new Date(t0.getTime() + 16_000),
      }),
    ).toMatchObject({ ok: false, reason: "recipient_mismatch" });

    // Wrong targetRef rejected
    expect(
      await verifySmsCode(ownerScope, {
        purpose: "remote_signature",
        targetRef: "quote:rev-other",
        phone: "+393401112233",
        code: code2,
        now: new Date(t0.getTime() + 16_000),
      }),
    ).toEqual({ ok: false, reason: "not_found" });

    // 3rd wrong attempt locks code2 (maxCodeAttempts = 3)
    expect(
      await verifySmsCode(ownerScope, {
        purpose: "remote_signature",
        targetRef: "quote:rev-1",
        phone: "+393401112233",
        code: code2 === "999999" ? "111111" : "999999",
        now: new Date(t0.getTime() + 17_000),
      }),
    ).toMatchObject({ ok: false, reason: "locked" });

    // Even the correct code2 fails after lockout
    expect(
      await verifySmsCode(ownerScope, {
        purpose: "remote_signature",
        targetRef: "quote:rev-1",
        phone: "+393401112233",
        code: code2,
        now: new Date(t0.getTime() + 18_000),
      }),
    ).toEqual({ ok: false, reason: "not_found" });

    // Send a 3rd code and test expiry + fresh code verification + single-use
    const thirdSend = await sendSmsCode(ownerScope, {
      effectKey: "eff-quote-rev1-attempt3",
      templateKey: "sign_code",
      purpose: "remote_signature",
      targetRef: "quote:rev-1",
      phone: "+393401112233",
      siteId: siteA,
      contactId,
      customerRequested: true,
      now: new Date(t0.getTime() + 20_000),
      transport: okTransport,
    });
    expect(thirdSend.ok).toBe(true);
    const code3 = extractCodeFromSmsBody(sentRequests[2]!.body);

    // Expired code fails after 300s TTL
    expect(
      await verifySmsCode(ownerScope, {
        purpose: "remote_signature",
        targetRef: "quote:rev-1",
        phone: "+393401112233",
        code: code3,
        now: new Date(t0.getTime() + 400_000),
      }),
    ).toEqual({ ok: false, reason: "expired" });

    // Send 4th code, verify within TTL, then verify replay is refused
    const fourthSend = await sendSmsCode(ownerScope, {
      effectKey: "eff-quote-rev1-attempt4",
      templateKey: "sign_code",
      purpose: "remote_signature",
      targetRef: "quote:rev-1",
      phone: "+393401112233",
      siteId: siteA,
      contactId,
      customerRequested: true,
      now: new Date(t0.getTime() + 25_000),
      transport: okTransport,
    });
    expect(fourthSend.ok).toBe(true);
    const code4 = extractCodeFromSmsBody(sentRequests[3]!.body);
    expect(
      await verifySmsCode(ownerScope, {
        purpose: "remote_signature",
        targetRef: "quote:rev-1",
        phone: "+393401112233",
        code: code4,
        now: new Date(t0.getTime() + 30_000),
      }),
    ).toMatchObject({ ok: true });
    // Single-use: second verification with same code fails
    expect(
      await verifySmsCode(ownerScope, {
        purpose: "remote_signature",
        targetRef: "quote:rev-1",
        phone: "+393401112233",
        code: code4,
        now: new Date(t0.getTime() + 31_000),
      }),
    ).toEqual({ ok: false, reason: "not_found" });

    // M4 + M5: Uncertain outcome (no auto-retry) + signed webhook resolution + replay + out-of-order
    let uncertainCalls = 0;
    const uncertainTransport: SmsTransport = async () => {
      uncertainCalls++;
      return { status: 503, body: "upstream timeout" };
    };
    const uncertainSend = await sendSmsCode(ownerScope, {
      effectKey: "eff-uncertain-1",
      templateKey: "sign_code",
      purpose: "remote_signature",
      targetRef: "quote:rev-uncertain",
      phone: "+393402223344",
      siteId: siteA,
      customerRequested: true,
      now: new Date(t0.getTime() + 35_000),
      transport: uncertainTransport,
    });
    expect(uncertainSend).toMatchObject({ ok: true, status: "uncertain" });
    expect(uncertainCalls).toBe(1); // Never retried automatically!

    const webhookUrl = "https://crm.example.test/api/connectors/sms";
    const hookNow = Math.floor(t0.getTime() / 1000) + 40;
    const dlrBody = Buffer.from(
      JSON.stringify({
        webhook_event: "dlr",
        webhook_timestamp: new Date(hookNow * 1000).toISOString(),
        data: {
          msg_id: "seven-uncertain-99",
          status: "DELIVERED",
          timestamp: String(hookNow),
          foreign_id: "eff-uncertain-1",
        },
      }),
    );

    // Bad signature -> 403
    const badHook = new Request(webhookUrl, {
      method: "POST",
      headers: {
        "x-signature": "0".repeat(64),
        "x-timestamp": String(hookNow),
        "x-nonce": "noncebad1234567890abcdef",
      },
      body: dlrBody,
    });
    expect((await smsWebhook(business, company, badHook, { nowMs: hookNow * 1000 })).status).toBe(
      403,
    );

    // Stale timestamp (>30s) -> 403
    const staleSig = signSevenWebhook(
      webhookSecret,
      "POST",
      webhookUrl,
      dlrBody,
      hookNow - 60,
      "noncestale1234567890abcd",
    );
    const staleHook = new Request(webhookUrl, {
      method: "POST",
      headers: {
        "x-signature": staleSig,
        "x-timestamp": String(hookNow - 60),
        "x-nonce": "noncestale1234567890abcd",
      },
      body: dlrBody,
    });
    expect((await smsWebhook(business, company, staleHook, { nowMs: hookNow * 1000 })).status).toBe(
      403,
    );

    // Valid signed DELIVERED webhook resolves uncertain -> delivered
    const goodNonce = "noncegood1234567890abcde";
    const goodSig = signSevenWebhook(
      webhookSecret,
      "POST",
      webhookUrl,
      dlrBody,
      hookNow,
      goodNonce,
    );
    const goodHook = new Request(webhookUrl, {
      method: "POST",
      headers: {
        "x-signature": goodSig,
        "x-timestamp": String(hookNow),
        "x-nonce": goodNonce,
      },
      body: dlrBody,
    });
    expect((await smsWebhook(business, company, goodHook, { nowMs: hookNow * 1000 })).status).toBe(
      200,
    );

    // Replay same nonce -> 200 idempotent
    const replayHook = new Request(webhookUrl, {
      method: "POST",
      headers: {
        "x-signature": goodSig,
        "x-timestamp": String(hookNow),
        "x-nonce": goodNonce,
      },
      body: dlrBody,
    });
    expect(
      (await smsWebhook(business, company, replayHook, { nowMs: hookNow * 1000 })).status,
    ).toBe(200);

    // Out-of-order TRANSMITTED after DELIVERED -> 200 ignored, stays delivered
    const oooBody = Buffer.from(
      JSON.stringify({
        webhook_event: "dlr",
        webhook_timestamp: new Date((hookNow - 5) * 1000).toISOString(),
        data: {
          msg_id: "seven-uncertain-99",
          status: "TRANSMITTED",
          timestamp: String(hookNow - 5),
          foreign_id: "eff-uncertain-1",
        },
      }),
    );
    const oooNonce = "nonceooo1234567890abcdef";
    const oooSig = signSevenWebhook(webhookSecret, "POST", webhookUrl, oooBody, hookNow, oooNonce);
    const oooHook = new Request(webhookUrl, {
      method: "POST",
      headers: {
        "x-signature": oooSig,
        "x-timestamp": String(hookNow),
        "x-nonce": oooNonce,
      },
      body: oooBody,
    });
    expect((await smsWebhook(business, company, oooHook, { nowMs: hookNow * 1000 })).status).toBe(
      200,
    );
    const resolvedRow = await admin.query(
      "select delivery_status from weft.sms_deliveries where company_id=$1 and effect_key='eff-uncertain-1'",
      [company],
    );
    expect(resolvedRow.rows[0]?.delivery_status).toBe("delivered");

    // M6: Channel opposition blocks service_notice & non-requested code, allows customer-requested code
    expect(await addSmsOpposition(ownerScope, "+39 340 555 6677")).toBe(true);
    expect(
      await sendSmsServiceNotice(ownerScope, {
        effectKey: "eff-opp-notice",
        templateKey: "service_ready",
        targetRef: "appt:1",
        phone: "+393405556677",
        siteId: siteA,
        now: new Date(t0.getTime() + 45_000),
        transport: okTransport,
      }),
    ).toEqual({ ok: false, error: "channel_opposed" });
    expect(
      await sendSmsCode(ownerScope, {
        effectKey: "eff-opp-unreq",
        templateKey: "sign_code",
        purpose: "remote_signature",
        targetRef: "quote:opp-1",
        phone: "+393405556677",
        siteId: siteA,
        customerRequested: false,
        now: new Date(t0.getTime() + 46_000),
        transport: okTransport,
      }),
    ).toEqual({ ok: false, error: "channel_opposed" });
    expect(
      await sendSmsCode(ownerScope, {
        effectKey: "eff-opp-req",
        templateKey: "sign_code",
        purpose: "remote_signature",
        targetRef: "quote:opp-2",
        phone: "+393405556677",
        siteId: siteA,
        customerRequested: true,
        now: new Date(t0.getTime() + 47_000),
        transport: okTransport,
      }),
    ).toMatchObject({ ok: true, status: "queued" });

    // M8: Rate limits (cooldown, phone, actor, site, company) and daily spend cap
    // Tighten limits to test each boundary cleanly
    expect(
      await saveSmsSettings(ownerScope, {
        provider: "seven",
        apiKey: "seven-api-key-123456",
        webhookSecret,
        allowedCountries: ["IT", "SM"],
        dailySpendCapCents: 60, // already spent ~50 cents (4*8 + 10 + 8 = 50)
        estimatedCostCents: 10,
        maxPerActorHour: 20,
        maxPerPhoneHour: 5,
        maxPerSiteHour: 50,
        maxPerCompanyHour: 100,
        phoneCooldownSeconds: 60,
        codeTtlSeconds: 300,
        maxCodeAttempts: 3,
      }),
    ).toBe(true);

    // Phone cooldown triggers on +393405556677 (sent at +47s, now +50s < 60s)
    expect(
      await sendSmsCode(ownerScope, {
        effectKey: "eff-cooldown-hit",
        templateKey: "sign_code",
        purpose: "remote_signature",
        targetRef: "quote:cool",
        phone: "+393405556677",
        siteId: siteA,
        customerRequested: true,
        now: new Date(t0.getTime() + 50_000),
        transport: okTransport,
      }),
    ).toEqual({ ok: false, error: "rate_limit_cooldown" });

    // One more uncertain send takes remaining 10 cents (50 + 10 = 60), next send hits daily_spend_cap
    expect(
      await sendSmsCode(ownerScope, {
        effectKey: "eff-cap-fill",
        templateKey: "sign_code",
        purpose: "remote_signature",
        targetRef: "quote:cap1",
        phone: "+37866112233",
        siteId: siteA,
        customerRequested: true,
        now: new Date(t0.getTime() + 55_000),
        transport: uncertainTransport,
      }),
    ).toMatchObject({ ok: true, status: "uncertain" });
    expect(
      await sendSmsCode(ownerScope, {
        effectKey: "eff-cap-over",
        templateKey: "sign_code",
        purpose: "remote_signature",
        targetRef: "quote:cap2",
        phone: "+37866112244",
        siteId: siteA,
        customerRequested: true,
        now: new Date(t0.getTime() + 56_000),
        transport: okTransport,
      }),
    ).toEqual({ ok: false, error: "daily_spend_cap" });

    // M9: S69a person rights export & erasure
    const exported = await personRights(business, company, owner, contactId, "export");
    expect(exported && "data" in exported).toBe(true);
    if (exported && "data" in exported) {
      const deliveries = (exported.data as { smsDeliveries?: unknown[] }).smsDeliveries ?? [];
      expect(deliveries.length).toBeGreaterThanOrEqual(4);
      expect(JSON.stringify(deliveries)).not.toContain(code4);
    }
    const erased = await personRights(business, company, owner, contactId, "erase");
    expect(erased).toMatchObject({ review: false });
    const afterErase = await admin.query(
      "select count(*)::int as linked, count(phone_last4)::int as last4 from weft.sms_deliveries where company_id=$1 and contact_id=$2",
      [company, contactId],
    );
    expect(afterErase.rows[0]).toEqual({ linked: 0, last4: 0 });
    // Opposition digest survives erasure
    const oppCount = await admin.query(
      "select count(*)::int as n from weft.sms_oppositions where company_id=$1",
      [company],
    );
    expect(oppCount.rows[0]?.n).toBe(1);

    // M1: Disconnect clears settings; disabling plugin blocks sends
    expect(await disconnectSms(ownerScope)).toBe(true);
    expect(
      await sendSmsCode(ownerScope, {
        effectKey: "eff-after-disconnect",
        templateKey: "sign_code",
        purpose: "remote_signature",
        targetRef: "quote:disc",
        phone: "+393401112233",
        siteId: siteA,
        customerRequested: true,
        now: new Date(t0.getTime() + 60_000),
        transport: okTransport,
      }),
    ).toEqual({ ok: false, error: "not_configured" });

    expect((await changePlugin(business, company, owner, "disable", SMS_ID)).answer).toBe(
      "disabled",
    );
    expect(
      await sendSmsCode(ownerScope, {
        effectKey: "eff-after-disable",
        templateKey: "sign_code",
        purpose: "remote_signature",
        targetRef: "quote:dis",
        phone: "+393401112233",
        siteId: siteA,
        customerRequested: true,
        now: new Date(t0.getTime() + 65_000),
        transport: okTransport,
      }),
    ).toEqual({ ok: false, error: "plugin_disabled" });
  } finally {
    if (prevVault === undefined) delete process.env.WEFT_VAULT_KEY;
    else process.env.WEFT_VAULT_KEY = prevVault;
    await database.drop();
  }
});

it("enforces per-phone, per-actor, per-site, and per-company SMS rate limits independently (S90)", {
  timeout: 90000,
}, async () => {
  const prevVault = process.env.WEFT_VAULT_KEY;
  process.env.WEFT_VAULT_KEY = randomBytes(32).toString("hex");
  const database = await createTestDatabase();
  const runtime = database.pool(RUNTIME_ROLE);
  const business = database.pool(BUSINESS_ROLE);
  const company = randomUUID();
  const actor = async (id: string): Promise<WebActor> => ({
    kind: "user",
    id,
    credential: { kind: "web", session: await openFullSession(database, id) },
  });
  const passwordHash = async () => "fixture";

  try {
    await withCompany(runtime, company, (client) =>
      client.query("insert into weft.companies (id, name) values ($1, 'Bottega Limits')", [
        company,
      ]),
    );
    const installCode = await issueInstallCode(runtime, company);
    const owner = await actor(
      await createOwner(
        runtime,
        company,
        { code: installCode, name: "Owner", email: "owner-lim@example.test" },
        passwordHash,
      ),
    );
    const siteA = await createSite(business, company, owner, "Site A");
    const siteB = await createSite(business, company, owner, "Site B");
    const salesRole = (await readRoles(business, company, owner)).find(
      (r) => r.readyKey === "sales",
    )!.id;
    const staffId = await createPerson(
      business,
      company,
      owner,
      { name: "Staff", email: "staff-lim@example.test" },
      passwordHash,
    );
    await setPersonRoles(business, company, owner, staffId, [salesRole]);
    await setPersonSites(business, company, owner, staffId, [siteA, siteB]);
    const staff = await actor(staffId);

    const ownerScope = { business, companyId: company, actor: owner };
    const staffScope = { business, companyId: company, actor: staff };

    await installOfficialPlugin(business, company, owner, SMS_ID);
    await saveSmsTemplate(ownerScope, {
      key: "sign_code",
      kind: "verification_code",
      body: "Code {{code}}.",
    });

    let seq = 0;
    const okTransport: SmsTransport = async () => {
      seq++;
      return {
        status: 200,
        body: JSON.stringify({
          success: "100",
          total_price: 0.05,
          messages: [{ id: `lim-${seq}`, parts: 1, price: 0.05, success: true }],
        }),
      };
    };

    const t0 = new Date("2026-12-22T12:00:00.000Z");

    // 1. Per-phone limit = 1
    await saveSmsSettings(ownerScope, {
      provider: "seven",
      apiKey: "seven-api-key-limits",
      webhookSecret: "seven-webhook-secret-limits",
      allowedCountries: ["IT"],
      dailySpendCapCents: 1000,
      estimatedCostCents: 5,
      maxPerActorHour: 10,
      maxPerPhoneHour: 1,
      maxPerSiteHour: 10,
      maxPerCompanyHour: 10,
      phoneCooldownSeconds: 0,
    });
    expect(
      await sendSmsCode(ownerScope, {
        effectKey: "lim-phone-1",
        templateKey: "sign_code",
        purpose: "remote_signature",
        targetRef: "q:1",
        phone: "+393401000001",
        siteId: siteA,
        customerRequested: true,
        now: t0,
        transport: okTransport,
      }),
    ).toMatchObject({ ok: true });
    expect(
      await sendSmsCode(ownerScope, {
        effectKey: "lim-phone-2",
        templateKey: "sign_code",
        purpose: "remote_signature",
        targetRef: "q:2",
        phone: "+393401000001",
        siteId: siteA,
        customerRequested: true,
        now: t0,
        transport: okTransport,
      }),
    ).toEqual({ ok: false, error: "rate_limit_phone" });

    // 2. Per-actor limit = 1 (owner already has 1)
    await saveSmsSettings(ownerScope, {
      provider: "seven",
      apiKey: "seven-api-key-limits",
      webhookSecret: "seven-webhook-secret-limits",
      allowedCountries: ["IT"],
      dailySpendCapCents: 1000,
      estimatedCostCents: 5,
      maxPerActorHour: 1,
      maxPerPhoneHour: 10,
      maxPerSiteHour: 10,
      maxPerCompanyHour: 10,
      phoneCooldownSeconds: 0,
    });
    expect(
      await sendSmsCode(ownerScope, {
        effectKey: "lim-actor-2",
        templateKey: "sign_code",
        purpose: "remote_signature",
        targetRef: "q:3",
        phone: "+393401000002",
        siteId: siteA,
        customerRequested: true,
        now: t0,
        transport: okTransport,
      }),
    ).toEqual({ ok: false, error: "rate_limit_actor" });

    // 3. Per-site limit = 1 (siteA already has 1; staff tries siteA -> blocked, siteB -> allowed)
    await saveSmsSettings(ownerScope, {
      provider: "seven",
      apiKey: "seven-api-key-limits",
      webhookSecret: "seven-webhook-secret-limits",
      allowedCountries: ["IT"],
      dailySpendCapCents: 1000,
      estimatedCostCents: 5,
      maxPerActorHour: 10,
      maxPerPhoneHour: 10,
      maxPerSiteHour: 1,
      maxPerCompanyHour: 10,
      phoneCooldownSeconds: 0,
    });
    expect(
      await sendSmsCode(staffScope, {
        effectKey: "lim-site-a",
        templateKey: "sign_code",
        purpose: "remote_signature",
        targetRef: "q:4",
        phone: "+393401000003",
        siteId: siteA,
        customerRequested: true,
        now: t0,
        transport: okTransport,
      }),
    ).toEqual({ ok: false, error: "rate_limit_site" });
    expect(
      await sendSmsCode(staffScope, {
        effectKey: "lim-site-b",
        templateKey: "sign_code",
        purpose: "remote_signature",
        targetRef: "q:5",
        phone: "+393401000003",
        siteId: siteB,
        customerRequested: true,
        now: t0,
        transport: okTransport,
      }),
    ).toMatchObject({ ok: true });

    // 4. Per-company limit = 2 (company now has 2 across siteA and siteB)
    await saveSmsSettings(ownerScope, {
      provider: "seven",
      apiKey: "seven-api-key-limits",
      webhookSecret: "seven-webhook-secret-limits",
      allowedCountries: ["IT"],
      dailySpendCapCents: 1000,
      estimatedCostCents: 5,
      maxPerActorHour: 10,
      maxPerPhoneHour: 10,
      maxPerSiteHour: 10,
      maxPerCompanyHour: 2,
      phoneCooldownSeconds: 0,
    });
    expect(
      await sendSmsCode(staffScope, {
        effectKey: "lim-company-3",
        templateKey: "sign_code",
        purpose: "remote_signature",
        targetRef: "q:6",
        phone: "+393401000004",
        siteId: siteB,
        customerRequested: true,
        now: t0,
        transport: okTransport,
      }),
    ).toEqual({ ok: false, error: "rate_limit_company" });
  } finally {
    if (prevVault === undefined) delete process.env.WEFT_VAULT_KEY;
    else process.env.WEFT_VAULT_KEY = prevVault;
    await database.drop();
  }
});
