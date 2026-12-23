// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { expect, it } from "vitest";
import { asViewer } from "../../src/contacts.ts";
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
  sendSmsConnectionTest,
  sendSmsServiceNotice,
  setPersonRoles,
  setPersonSites,
  smsView,
  smsWebhook,
  withCompany,
} from "../../src/index.ts";
import { sendSmsCode, verifySmsCode } from "../../src/sms.ts";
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
  const customer = new pg.Pool({ connectionString: database.adminUrl });
  const customerScope = { companyId: company, customer };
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

    const recipient = (phone: string, siteId = siteA) =>
      createContact(business, company, owner, {
        kind: "person",
        name: randomUUID(),
        source: "walk_in",
        phone,
        siteId,
      });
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

    // M3: Login 2FA purpose refused
    expect(
      await sendSmsCode(customerScope, {
        templateKey: "sign_code",
        purpose: "login_2fa",
        targetRef: "quote:rev-1",
        contactId,
        siteId: siteA,
        transport: okTransport,
      }),
    ).toEqual({ ok: false, error: "invalid_purpose" });

    // M7: Unallowed country refused
    expect(
      await sendSmsCode(customerScope, {
        templateKey: "sign_code",
        purpose: "remote_signature",
        targetRef: "quote:rev-1",
        contactId: await recipient("+491711234567", siteA),
        siteId: siteA,
        transport: okTransport,
      }),
    ).toEqual({ ok: false, error: "country_not_allowed" });

    // M8: Site access enforced (staffA cannot send from siteB)
    expect(
      await sendSmsServiceNotice(staffAScope, {
        templateKey: "service_ready",
        targetRef: "quote:rev-1",
        contactId,
        siteId: siteB,
        transport: okTransport,
      }),
    ).toEqual({ ok: false, error: "contact_denied" });

    // Even an owner with access to both sites cannot charge the wrong site.
    const notice = {
      templateKey: "service_ready",
      targetRef: "service",
      contactId,
      siteId: siteB,
      transport: okTransport,
    };
    expect(await sendSmsServiceNotice(ownerScope, notice)).toEqual({
      ok: false,
      error: "contact_denied",
    });
    expect(await sendSmsServiceNotice(staffAScope, { ...notice, siteId: siteA })).toEqual({
      ok: false,
      error: "contact_denied",
    });
    const ambiguous = await recipient("+393401200123");
    await admin.query(
      "insert into weft.contact_channels(company_id,contact_id,kind,value) values($1,$2,'phone','+393401200124')",
      [company, ambiguous],
    );
    expect(
      await sendSmsServiceNotice(ownerScope, { ...notice, siteId: siteA, contactId: ambiguous }),
    ).toEqual({ ok: false, error: "contact_denied" });

    // M6: Unapproved template refused
    expect(
      await sendSmsCode(customerScope, {
        templateKey: "nonexistent_tpl",
        purpose: "remote_signature",
        targetRef: "quote:rev-1",
        contactId,
        siteId: siteA,
        transport: okTransport,
      }),
    ).toEqual({ ok: false, error: "template_not_approved" });

    // M2 + M4: Send first verification code with explicit effectKey
    const firstSend = await sendSmsCode(customerScope, {
      effectKey: "eff-quote-rev1-attempt1",
      templateKey: "sign_code",
      purpose: "remote_signature",
      targetRef: "quote:rev-1",
      contactId,
      siteId: siteA,
      transport: okTransport,
    });
    expect(firstSend.ok).toBe(true);
    if (!firstSend.ok) throw new Error("first send failed");
    expect(JSON.parse(sentRequests[0]!.body).to).toBe("+393401112233");
    expect(
      (
        await admin.query(
          "select abs(extract(epoch from created_at-clock_timestamp()))<30 as recent,expires_at-created_at=interval '300 seconds' as ttl from weft.sms_codes where id=$1",
          [firstSend.codeId],
        )
      ).rows[0],
    ).toEqual({ recent: true, ttl: true });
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
    const dupSend = await sendSmsCode(customerScope, {
      effectKey: "eff-quote-rev1-attempt1",
      templateKey: "sign_code",
      purpose: "remote_signature",
      targetRef: "quote:rev-1",
      contactId,
      siteId: siteA,
      transport: okTransport,
    });
    expect(dupSend).toMatchObject({ ok: false, error: "duplicate_effect" });
    expect(sentRequests).toHaveLength(1);

    // M3: Issuing a second code supersedes the first code (only one active code)
    const secondSend = await sendSmsCode(customerScope, {
      effectKey: "eff-quote-rev1-attempt2",
      templateKey: "sign_code",
      purpose: "remote_signature",
      targetRef: "quote:rev-1",
      contactId,
      siteId: siteA,
      transport: okTransport,
    });
    expect(secondSend.ok).toBe(true);
    const code2 = extractCodeFromSmsBody(sentRequests[1]!.body);

    // Old code1 is rejected (superseded)
    expect(
      await verifySmsCode(customerScope, {
        purpose: "remote_signature",
        targetRef: "quote:rev-1",
        phone: "+393401112233",
        code: code1 === code2 ? "000000" : code1,
      }),
    ).toMatchObject({ ok: false, reason: "invalid_code" });

    // Wrong recipient phone rejected
    expect(
      await verifySmsCode(customerScope, {
        purpose: "remote_signature",
        targetRef: "quote:rev-1",
        phone: "+393409998877",
        code: code2,
      }),
    ).toMatchObject({ ok: false, reason: "invalid_code" });

    // Wrong targetRef rejected
    expect(
      await verifySmsCode(customerScope, {
        purpose: "remote_signature",
        targetRef: "quote:rev-other",
        phone: "+393401112233",
        code: code2,
      }),
    ).toEqual({ ok: false, reason: "not_found" });

    // 3rd wrong attempt locks code2 (maxCodeAttempts = 3)
    expect(
      await verifySmsCode(customerScope, {
        purpose: "remote_signature",
        targetRef: "quote:rev-1",
        phone: "+393401112233",
        code: code2 === "999999" ? "111111" : "999999",
      }),
    ).toMatchObject({ ok: false, reason: "locked" });

    // Even the correct code2 fails after lockout
    expect(
      await verifySmsCode(customerScope, {
        purpose: "remote_signature",
        targetRef: "quote:rev-1",
        phone: "+393401112233",
        code: code2,
      }),
    ).toEqual({ ok: false, reason: "not_found" });

    // Send a 3rd code and test expiry + fresh code verification + single-use
    const thirdSend = await sendSmsCode(customerScope, {
      effectKey: "eff-quote-rev1-attempt3",
      templateKey: "sign_code",
      purpose: "remote_signature",
      targetRef: "quote:rev-1",
      contactId,
      siteId: siteA,
      transport: okTransport,
    });
    expect(thirdSend.ok).toBe(true);
    const code3 = extractCodeFromSmsBody(sentRequests[2]!.body);

    // Expired code fails after 300s TTL
    await admin.query(
      "update weft.sms_codes set expires_at=clock_timestamp()-interval '1 second' where status='active'",
    );
    expect(
      await verifySmsCode(customerScope, {
        purpose: "remote_signature",
        targetRef: "quote:rev-1",
        phone: "+393401112233",
        code: code3,
      }),
    ).toEqual({ ok: false, reason: "expired" });

    // Send 4th code, verify within TTL, then verify replay is refused
    const fourthSend = await sendSmsCode(customerScope, {
      effectKey: "eff-quote-rev1-attempt4",
      templateKey: "sign_code",
      purpose: "remote_signature",
      targetRef: "quote:rev-1",
      contactId,
      siteId: siteA,
      transport: okTransport,
    });
    expect(fourthSend.ok).toBe(true);
    const code4 = extractCodeFromSmsBody(sentRequests[3]!.body);
    expect(
      await verifySmsCode(customerScope, {
        purpose: "remote_signature",
        targetRef: "quote:rev-1",
        phone: "+393401112233",
        code: code4,
      }),
    ).toMatchObject({ ok: true });
    // Single-use: second verification with same code fails
    expect(
      await verifySmsCode(customerScope, {
        purpose: "remote_signature",
        targetRef: "quote:rev-1",
        phone: "+393401112233",
        code: code4,
      }),
    ).toEqual({ ok: false, reason: "not_found" });

    // M4 + M5: Uncertain outcome (no auto-retry) + signed webhook resolution + replay + out-of-order
    let uncertainCalls = 0;
    const uncertainTransport: SmsTransport = async () => {
      uncertainCalls++;
      return { status: 503, body: "upstream timeout" };
    };
    const uncertainSend = await sendSmsCode(customerScope, {
      effectKey: "eff-uncertain-1",
      templateKey: "sign_code",
      purpose: "remote_signature",
      targetRef: "quote:rev-uncertain",
      contactId: await recipient("+393402223344", siteA),
      siteId: siteA,
      transport: uncertainTransport,
    });
    expect(uncertainSend).toMatchObject({ ok: true, status: "uncertain" });
    expect(uncertainCalls).toBe(1); // Never retried automatically!

    const webhookUrl = "https://crm.example.test/api/connectors/sms";
    const hookNow = Math.floor(Date.now() / 1000);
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
    expect((await smsWebhook(business, company, badHook)).status).toBe(403);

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
    expect((await smsWebhook(business, company, staleHook)).status).toBe(403);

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
    expect((await smsWebhook(business, company, goodHook)).status).toBe(200);

    // Replay same nonce -> 200 idempotent
    const replayBody = Buffer.from(
      dlrBody
        .toString()
        .replace("eff-uncertain-1", "eff-quote-rev1-attempt1")
        .replace("seven-uncertain-99", "seven-msg-1"),
    );
    const replayHook = new Request(webhookUrl, {
      method: "POST",
      headers: {
        "x-signature": signSevenWebhook(
          webhookSecret,
          "POST",
          webhookUrl,
          replayBody,
          hookNow,
          goodNonce,
        ),
        "x-timestamp": String(hookNow),
        "x-nonce": goodNonce,
      },
      body: replayBody,
    });
    expect((await smsWebhook(business, company, replayHook)).status).toBe(200);

    expect(
      (
        await admin.query("select delivery_status from weft.sms_deliveries where id=$1", [
          firstSend.deliveryId,
        ])
      ).rows[0].delivery_status,
    ).toBe("queued");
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
    expect((await smsWebhook(business, company, oooHook)).status).toBe(200);
    const resolvedRow = await admin.query(
      "select delivery_status from weft.sms_deliveries where company_id=$1 and effect_key='eff-uncertain-1'",
      [company],
    );
    expect(resolvedRow.rows[0]?.delivery_status).toBe("delivered");

    const opposed = await createContact(business, company, staffA, {
      kind: "person",
      name: "Test",
      siteId: siteA,
      source: "walk_in",
      phone: "+393405556677",
    });
    // M6: Channel opposition blocks both staff and owner notices. Only the private customer flow can request a code.
    expect(await addSmsOpposition(ownerScope, "+39 340 555 6677")).toBe(true);
    expect(
      await sendSmsServiceNotice(ownerScope, {
        effectKey: "eff-opp-notice",
        templateKey: "service_ready",
        targetRef: "appt:1",
        contactId: opposed,
        siteId: siteA,
        transport: okTransport,
      }),
    ).toEqual({ ok: false, error: "channel_opposed" });
    expect(
      await sendSmsServiceNotice(staffAScope, {
        effectKey: "eff-opp-unreq",
        templateKey: "service_ready",
        targetRef: "quote:opp-1",
        contactId: opposed,
        siteId: siteA,
        transport: okTransport,
      }),
    ).toEqual({ ok: false, error: "channel_opposed" });
    expect(
      await sendSmsCode(customerScope, {
        effectKey: "eff-opp-req",
        templateKey: "sign_code",
        purpose: "remote_signature",
        targetRef: "quote:opp-2",
        contactId: opposed,
        siteId: siteA,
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

    // The previous delivery is still inside the 60-second cooldown.
    expect(
      await sendSmsCode(customerScope, {
        effectKey: "eff-cooldown-hit",
        templateKey: "sign_code",
        purpose: "remote_signature",
        targetRef: "quote:cool",
        contactId: opposed,
        siteId: siteA,
        transport: okTransport,
      }),
    ).toEqual({ ok: false, error: "rate_limit_cooldown" });

    // One more uncertain send takes remaining 10 cents (50 + 10 = 60), next send hits daily_spend_cap
    expect(
      await sendSmsCode(customerScope, {
        effectKey: "eff-cap-fill",
        templateKey: "sign_code",
        purpose: "remote_signature",
        targetRef: "quote:cap1",
        contactId: await recipient("+37866112233", siteA),
        siteId: siteA,
        transport: uncertainTransport,
      }),
    ).toMatchObject({ ok: true, status: "uncertain" });
    expect(
      await sendSmsCode(customerScope, {
        effectKey: "eff-cap-over",
        templateKey: "sign_code",
        purpose: "remote_signature",
        targetRef: "quote:cap2",
        contactId: await recipient("+37866112244", siteA),
        siteId: siteA,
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
    const config = {
      provider: "seven" as const,
      apiKey: "seven-api-key-123456",
      webhookSecret,
      allowedCountries: ["IT", "GB"],
      dailySpendCapCents: 1000,
      phoneCooldownSeconds: 0,
      maxPerPhoneHour: 20,
      maxPerPhoneDay: 50,
    };
    expect(await saveSmsSettings(ownerScope, config)).toBe(true);
    expect(
      await withCompany(
        business,
        company,
        async (c) =>
          (
            await c.query(
              "select weft.sms_webhook_apply($1,'badproof123456789012345678901234','missing',null,'sent') as result",
              [randomBytes(32)],
            )
          ).rows[0].result,
      ),
    ).toMatchObject({ reason: "unauthorized" });
    const request = {
      siteId: siteA,
      contactId,
      purpose: "remote_signature",
      templateKey: "sign_code",
      targetRef: "quote:erase",
      transport: okTransport,
    };
    expect(await sendSmsCode(customerScope, { ...request, effectKey: "quote:bad" })).toMatchObject({
      error: "invalid_effect_key",
    });
    expect(
      await sendSmsCode(customerScope, { ...request, templateKey: "service_ready" }),
    ).toMatchObject({ error: "template_not_approved" });
    expect(
      await sendSmsConnectionTest(ownerScope, {
        siteId: siteA,
        phone: "+393405556677",
        cost: 10,
        transport: okTransport,
      }),
    ).toMatchObject({ error: "channel_opposed" });
    const active = await sendSmsCode(customerScope, request);
    if (!active.ok) throw Error(active.error);
    const erased = await personRights(business, company, owner, contactId, "erase");
    expect(erased).toMatchObject({ review: false });
    const afterErase = await admin.query(
      "select count(*)::int as linked, count(phone_last4)::int as last4 from weft.sms_deliveries where company_id=$1 and contact_id=$2",
      [company, contactId],
    );
    expect(afterErase.rows[0]).toEqual({ linked: 0, last4: 0 });
    expect(
      (
        await admin.query("select status,phone_key,target_ref from weft.sms_codes where id=$1", [
          active.codeId,
        ])
      ).rows[0],
    ).toEqual({ status: "expired", phone_key: null, target_ref: "erased" });
    expect(
      (
        await admin.query(
          "select phone_key,target_ref,phone_last4 from weft.sms_deliveries where id=$1",
          [active.deliveryId],
        )
      ).rows[0],
    ).toEqual({ phone_key: null, target_ref: "erased", phone_last4: null });
    // Opposition digest survives erasure
    const oppCount = await admin.query(
      "select count(*)::int as n from weft.sms_oppositions where company_id=$1",
      [company],
    );
    expect(oppCount.rows[0]?.n).toBe(1);

    const retry = { ...request, contactId: opposed, targetRef: "quote:retry" };
    let calls = 0;
    const lost = await sendSmsCode(customerScope, {
      ...retry,
      transport: async () => {
        calls++;
        throw Error("timeout");
      },
    });
    expect(lost).toMatchObject({ ok: true, status: "uncertain" });
    expect(calls).toBe(1);
    const resent = await sendSmsCode(customerScope, retry);
    expect(resent.ok).toBe(true);
    expect(
      (
        await admin.query(
          "select status from weft.sms_codes where target_ref='quote:retry' order by created_at",
        )
      ).rows,
    ).toEqual([{ status: "superseded" }, { status: "active" }]);
    const failedBody = Buffer.from(
      JSON.stringify({
        webhook_event: "dlr",
        data: {
          msg_id: resent.ok ? resent.providerMessageId : "",
          status: "FAILED",
          timestamp: String(hookNow),
        },
      }),
    );
    const failedNonce = "a1234567890123456789012345678901";
    expect(
      (
        await smsWebhook(
          business,
          company,
          new Request(webhookUrl, {
            method: "POST",
            body: failedBody,
            headers: {
              "x-signature": signSevenWebhook(
                webhookSecret,
                "POST",
                webhookUrl,
                failedBody,
                hookNow,
                failedNonce,
              ),
              "x-timestamp": String(hookNow),
              "x-nonce": failedNonce,
            },
          }),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await admin.query("select status from weft.sms_codes where delivery_id=$1", [
          resent.deliveryId,
        ])
      ).rows[0].status,
    ).toBe("expired");
    const beforeDisable = await sendSmsCode(customerScope, {
      ...retry,
      targetRef: "quote:disable",
    });
    expect(beforeDisable.ok).toBe(true);
    let echoed = "";
    const rejected = await sendSmsCode(customerScope, {
      ...retry,
      targetRef: "quote:echo",
      transport: async (req) => {
        echoed = extractCodeFromSmsBody(req.body);
        return {
          status: 200,
          body: JSON.stringify({
            success: "100",
            messages: [{ success: false, error: JSON.parse(req.body).text }],
          }),
        };
      },
    });
    expect(rejected.ok).toBe(false);
    expect(echoed.length).toBe(6);
    expect(JSON.stringify(rejected).includes(echoed)).toBe(false);
    expect(
      (
        await admin.query("select error_code from weft.sms_deliveries where id=$1", [
          rejected.deliveryId,
        ])
      ).rows[0].error_code.includes(echoed),
    ).toBe(false);
    expect(
      (
        await admin.query(
          "select count(*)::int n from pg_proc where pronamespace='weft'::regnamespace and proname like 'sms_%' and has_function_privilege('weft_business',oid,'execute') and (proname in ('sms_code_verify','sms_customer_start','sms_reserve','sms_recipient','sms_finish') or pg_get_function_arguments(oid) like '%timestamp%')",
        )
      ).rows[0].n,
    ).toBe(0);
    expect((await smsView(staffAScope))?.deliveries).toEqual([]);
    await changePlugin(business, company, owner, "disable", SMS_ID);
    await changePlugin(business, company, owner, "enable", SMS_ID);
    expect((await smsView(ownerScope))?.configured).toBe(false);
    expect(
      (
        await admin.query("select status from weft.sms_codes where delivery_id=$1", [
          beforeDisable.deliveryId,
        ])
      ).rows[0].status,
    ).toBe("expired");
    await saveSmsSettings(ownerScope, config);
    // M1: Disconnect clears settings; disabling plugin blocks sends
    expect(await disconnectSms(ownerScope)).toBe(true);
    expect(
      await sendSmsCode(customerScope, {
        effectKey: "eff-after-disconnect",
        templateKey: "sign_code",
        purpose: "remote_signature",
        targetRef: "quote:disc",
        contactId: await recipient("+393408885555", siteA),
        siteId: siteA,
        transport: okTransport,
      }),
    ).toEqual({ ok: false, error: "not_configured" });

    expect((await changePlugin(business, company, owner, "disable", SMS_ID)).answer).toBe(
      "disabled",
    );
    expect(
      await sendSmsCode(customerScope, {
        effectKey: "eff-after-disable",
        templateKey: "sign_code",
        purpose: "remote_signature",
        targetRef: "quote:dis",
        contactId: await recipient("+393408885555", siteA),
        siteId: siteA,
        transport: okTransport,
      }),
    ).toEqual({ ok: false, error: "plugin_disabled" });
  } finally {
    if (prevVault === undefined) delete process.env.WEFT_VAULT_KEY;
    else process.env.WEFT_VAULT_KEY = prevVault;
    await customer.end();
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
  const customer = new pg.Pool({ connectionString: database.adminUrl });
  const customerScope = { companyId: company, customer };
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
      key: "service_ready",
      kind: "service_notice",
      body: "Service ready.",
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

    const local = await createContact(business, company, staff, {
      kind: "person",
      name: "Test",
      siteId: siteA,
      source: "walk_in",
      phone: "+393401000001",
    });
    const otherSite = await createContact(business, company, staff, {
      kind: "person",
      name: "Test",
      siteId: siteB,
      source: "walk_in",
      phone: "+393401000003",
    });
    const admin = await database.connect("admin");
    const config = {
      provider: "seven" as const,
      apiKey: "seven-api-key-limits",
      webhookSecret: "seven-webhook-secret-limits",
      allowedCountries: ["IT", "GB"],
      dailySpendCapCents: 1000,
      phoneCooldownSeconds: 0,
      maxPerPhoneHour: 20,
      maxPerPhoneDay: 50,
    };
    await saveSmsSettings(ownerScope, config);
    const probe = { siteId: siteA, cost: 10, phone: "+447700900123", transport: okTransport };
    expect(await sendSmsConnectionTest(staffScope, probe)).toMatchObject({
      error: "recent_owner_required",
    });
    for (const phone of [
      "+18765550100",
      "+39 (0)612345678",
      "+44 (0)7700 900123",
      "+4407700900123",
    ])
      expect(await sendSmsConnectionTest(ownerScope, { ...probe, phone })).toMatchObject({
        error: "invalid_phone",
      });
    expect(await sendSmsConnectionTest(ownerScope, { ...probe, cost: 9 })).toMatchObject({
      error: "cost_changed",
    });
    await saveSmsSettings(ownerScope, { ...config, phoneCooldownSeconds: 30 });
    let testText = "";
    expect(
      (
        await sendSmsConnectionTest(ownerScope, {
          ...probe,
          transport: async (req) => {
            testText = JSON.parse(req.body).text;
            return okTransport(req);
          },
        })
      ).ok,
    ).toBe(true);
    expect(testText).toBe("Weft SMS connection test. No action required.");
    expect(
      await sendSmsConnectionTest(ownerScope, { ...probe, phone: "0044 7700-900123" }),
    ).toMatchObject({ error: "rate_limit_cooldown" });
    await saveSmsSettings(ownerScope, config);
    for (let i = 0; i < 2; i++)
      expect((await sendSmsConnectionTest(ownerScope, probe)).ok).toBe(true);
    expect(await sendSmsConnectionTest(ownerScope, probe)).toMatchObject({ error: "test_limit" });
    const audit = JSON.stringify((await admin.query("select * from weft.audit_content")).rows);
    expect(audit).toContain("****0123");
    expect(audit).not.toContain(probe.phone);
    // Bracket local midnight with equal costs. UTC would include either both or neither.
    await admin.query("update weft.companies set time_zone='Pacific/Auckland' where id=$1", [
      company,
    ]);
    await admin.query(`with ranked as (select id,row_number() over(order by id) as i from weft.sms_deliveries)
      update weft.sms_deliveries d set created_at=date_trunc('day',clock_timestamp(),'Pacific/Auckland')
      + case when ranked.i=1 then interval '1 second' else interval '-1 second' end
      from ranked where ranked.id=d.id`);
    expect((await smsView(ownerScope))?.spentTodayCents).toBe(5);
    await saveSmsSettings(ownerScope, { ...config, maxPerActorDay: 1 });
    expect(await sendSmsConnectionTest(ownerScope, probe)).toMatchObject({ error: "actor_day" });
    // Only 5 cents fall after local midnight. A 10-cent reservation needs exactly 15 cents
    // of staff budget. UTC would count either all three tests or none of them.
    const localDay = { ...config, maxPerActorDay: 2, codeReservePercent: 50 };
    await saveSmsSettings(ownerScope, { ...localDay, dailySpendCapCents: 28 });
    expect(await sendSmsConnectionTest(ownerScope, probe)).toMatchObject({ error: "code_reserve" });
    await saveSmsSettings(ownerScope, { ...localDay, dailySpendCapCents: 30 });
    expect(await sendSmsConnectionTest(ownerScope, probe)).toMatchObject({ ok: true });
    await admin.query("update weft.companies set time_zone='UTC' where id=$1", [company]);
    const yesterday = () =>
      admin.query("update weft.sms_deliveries set created_at=clock_timestamp()-interval '2 days'");
    await yesterday();
    await withCompany(customer, company, (c) => c.query("select weft.sweep_audit_retention()"));
    expect(
      (await admin.query("select count(phone_key)::int n from weft.sms_deliveries")).rows[0].n,
    ).toBe(0);
    const notice = {
      siteId: siteA,
      contactId: local,
      templateKey: "service_ready",
      targetRef: "service",
      transport: okTransport,
    };
    await saveSmsSettings(ownerScope, { ...config, maxPerActorDay: 1 });
    expect((await sendSmsServiceNotice(ownerScope, notice)).ok).toBe(true);
    expect(await sendSmsServiceNotice(ownerScope, notice)).toMatchObject({ error: "actor_day" });
    await saveSmsTemplate(ownerScope, {
      key: "sign_code",
      kind: "verification_code",
      body: "Code {{code}}.",
    });
    const code = { ...notice, purpose: "remote_signature", templateKey: "sign_code" };
    expect((await sendSmsCode(customerScope, code)).ok).toBe(true);
    await saveSmsSettings(ownerScope, { ...config, maxPerPhoneDay: 2 });
    expect(await sendSmsServiceNotice(ownerScope, notice)).toMatchObject({ error: "phone_day" });
    await saveSmsSettings(ownerScope, {
      ...config,
      dailySpendCapCents: 20,
      codeReservePercent: 75,
    });
    expect(await sendSmsServiceNotice(ownerScope, notice)).toMatchObject({ error: "code_reserve" });
    expect((await sendSmsCode(customerScope, code)).ok).toBe(true);
    // The notice used 5 cents and the two customer codes used 10. Only the notice
    // counts against the 15-cent staff budget, leaving room for a 10-cent reservation.
    await saveSmsSettings(ownerScope, {
      ...config,
      dailySpendCapCents: 30,
      codeReservePercent: 50,
    });
    expect(await sendSmsServiceNotice(ownerScope, notice)).toMatchObject({ ok: true });
    await yesterday();
    await saveSmsSettings(ownerScope, { ...config, dailySpendCapCents: 30 });
    // Widen the race at the insert boundary so a missing reservation lock is observable.
    await admin.query(
      "create function delay_sms() returns trigger language plpgsql as $$ begin perform pg_sleep(0.06); return new; end $$; create trigger delay_sms before insert on weft.sms_deliveries for each row execute function delay_sms()",
    );
    const race = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        sendSmsCode(customerScope, {
          ...code,
          targetRef: "race" + i,
          transport: async () => ({ status: 503, body: "" }),
        }),
      ),
    );
    await admin.query("drop trigger delay_sms on weft.sms_deliveries; drop function delay_sms()");
    expect(race.filter((r) => r.ok)).toHaveLength(3);
    expect(race.filter((r) => !r.ok && r.error === "daily_spend_cap")).toHaveLength(7);
    await yesterday();
    await saveSmsSettings(ownerScope, config);
    let closedByOther = true;
    const pending = await sendSmsServiceNotice(ownerScope, {
      ...notice,
      transport: async (req) => {
        const row = (
          await admin.query("select id from weft.sms_deliveries where delivery_status='pending'")
        ).rows[0];
        const other = await asViewer(business, company, staff, (c) =>
          c.query("select weft.sms_send_finish($1,'rejected',null,0,1,null) as ok", [row.id]),
        );
        closedByOther = other.rows[0].ok;
        return okTransport(req);
      },
    });
    expect(closedByOther).toBe(false);
    expect(pending).toMatchObject({ ok: true, status: "queued" });
    await admin.query(
      "update weft.sms_deliveries set delivery_status='pending',created_at=clock_timestamp()-interval '10 minutes' where id=$1",
      [pending.deliveryId],
    );
    expect(
      (await smsView(ownerScope))?.deliveries.find((d) => d.id === pending.deliveryId)?.status,
    ).toBe("uncertain");
    await yesterday();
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
      await sendSmsServiceNotice(ownerScope, {
        effectKey: "lim-phone-1",
        templateKey: "service_ready",
        targetRef: "q:1",
        contactId: local,
        siteId: siteA,
        transport: okTransport,
      }),
    ).toMatchObject({ ok: true });
    expect(
      await sendSmsServiceNotice(ownerScope, {
        effectKey: "lim-phone-2",
        templateKey: "service_ready",
        targetRef: "q:2",
        contactId: local,
        siteId: siteA,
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
      await sendSmsServiceNotice(ownerScope, {
        effectKey: "lim-actor-2",
        templateKey: "service_ready",
        targetRef: "q:3",
        contactId: local,
        siteId: siteA,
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
      await sendSmsServiceNotice(staffScope, {
        effectKey: "lim-site-a",
        templateKey: "service_ready",
        targetRef: "q:4",
        contactId: local,
        siteId: siteA,
        transport: okTransport,
      }),
    ).toEqual({ ok: false, error: "rate_limit_site" });
    expect(
      await sendSmsServiceNotice(staffScope, {
        effectKey: "lim-site-b",
        templateKey: "service_ready",
        targetRef: "q:5",
        contactId: otherSite,
        siteId: siteB,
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
      await sendSmsServiceNotice(staffScope, {
        effectKey: "lim-company-3",
        templateKey: "service_ready",
        targetRef: "q:6",
        contactId: otherSite,
        siteId: siteB,
        transport: okTransport,
      }),
    ).toEqual({ ok: false, error: "rate_limit_company" });
    await admin.query(
      "update weft_auth.sessions set created_at=clock_timestamp()-interval '1 hour' where user_id=$1",
      [owner.id],
    );
    expect(await sendSmsConnectionTest(ownerScope, probe)).toMatchObject({
      error: "recent_owner_required",
    });
  } finally {
    if (prevVault === undefined) delete process.env.WEFT_VAULT_KEY;
    else process.env.WEFT_VAULT_KEY = prevVault;
    await customer.end();
    await database.drop();
  }
});

// A changed upstream function must not silently inject the rights handler twice.
it("aborts SMS rights integration on ambiguous insertion points", async () => {
  const migration = await readFile(
    new URL("../../migrations/0116_sms.sql", import.meta.url),
    "utf8",
  );
  const patch = migration.slice(migration.indexOf("do $migration$"));
  const database = await createTestDatabase();
  try {
    const admin = await database.connect("admin");
    for (const [fn, needle, error] of [
      ["weft.person_request(uuid,text)", "'mailOppositions',array(", "missing export point"],
      [
        "weft.erase_subject(uuid)",
        "perform weft.erase_calendar(p_subject);",
        "missing erasure point",
      ],
    ] as const) {
      const definition = (
        await admin.query("select pg_get_functiondef($1::regprocedure) as body", [fn])
      ).rows[0].body as string;
      await admin.query("begin");
      try {
        await admin.query(definition.replace(needle, () => `/* ${needle} */ ${needle}`));
        await expect(admin.query(patch)).rejects.toThrow(error);
      } finally {
        await admin.query("rollback");
      }
    }
  } finally {
    await database.drop();
  }
}, 90000);

// The share of the daily cap kept for customer codes counts the staff sends of
// the company's local day, not of the UTC day. Sends one second before local
// midnight in Pacific/Auckland do not count; one second after, they do. A UTC
// day would count both groups or neither, so one of the two checks fails.
it("keeps the customer code reserve on the company's local day", async () => {
  const prevVault = process.env.WEFT_VAULT_KEY;
  process.env.WEFT_VAULT_KEY = randomBytes(32).toString("hex");
  const database = await createTestDatabase();
  const runtime = database.pool(RUNTIME_ROLE);
  const business = database.pool(BUSINESS_ROLE);
  const admin = await database.connect("admin");
  const company = randomUUID();
  try {
    await withCompany(runtime, company, (client) =>
      client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [
        company,
      ]),
    );
    const owner: WebActor = {
      kind: "user",
      id: await createOwner(
        runtime,
        company,
        {
          code: await issueInstallCode(runtime, company),
          name: "Elena",
          email: "elena@example.test",
        },
        async () => "fixture",
      ),
      credential: { kind: "web", session: "" },
    };
    const actor: WebActor = {
      ...owner,
      credential: { kind: "web", session: await openFullSession(database, owner.id) },
    };
    const scope = { business, companyId: company, actor };
    const siteId = await createSite(business, company, actor, "Rimini");
    expect((await installOfficialPlugin(business, company, actor, SMS_ID)).answer).toBe(
      "installed",
    );
    expect(
      await saveSmsSettings(scope, {
        provider: "seven",
        apiKey: "seven-api-key-123456",
        webhookSecret: "webhook-signing-secret-midnight",
        allowedCountries: ["IT"],
        dailySpendCapCents: 100,
        estimatedCostCents: 10,
        codeReservePercent: 50,
        maxPerActorHour: 200,
        maxPerActorDay: 500,
        maxPerPhoneHour: 20,
        maxPerPhoneDay: 50,
        maxPerSiteHour: 500,
        maxPerCompanyHour: 1000,
        phoneCooldownSeconds: 0,
      }),
    ).toBe(true);
    expect(
      await saveSmsTemplate(scope, {
        key: "service_ready",
        kind: "service_notice",
        body: "Your service appointment is confirmed.",
      }),
    ).toBe(true);
    const contactId = await createContact(business, company, actor, {
      kind: "person",
      name: "Giulia Verdi",
      source: "walk_in",
      siteId,
      phone: "+39 340 111 2233",
    });
    const transport: SmsTransport = async () => ({
      status: 200,
      body: JSON.stringify({
        success: "100",
        total_price: 0.1,
        messages: [{ id: `seven-${randomUUID()}`, parts: 1, price: 0.1, success: true }],
      }),
    });
    const notice = () =>
      sendSmsServiceNotice(scope, {
        siteId,
        contactId,
        templateKey: "service_ready",
        targetRef: "service",
        transport,
      });
    // Five staff sends of 10 cents fill the staff half of the 100-cent cap.
    for (let i = 0; i < 5; i++) expect((await notice()).ok).toBe(true);
    expect(await notice()).toMatchObject({ error: "code_reserve" });
    await admin.query("update weft.companies set time_zone = 'Pacific/Auckland' where id = $1", [
      company,
    ]);
    const move = (offset: string) =>
      admin.query(
        `update weft.sms_deliveries set created_at =
           date_trunc('day', clock_timestamp(), 'Pacific/Auckland') + $1::interval
          where company_id = $2`,
        [offset, company],
      );
    await move("-1 second");
    expect((await notice()).ok).toBe(true);
    await move("1 second");
    expect(await notice()).toMatchObject({ error: "code_reserve" });
  } finally {
    if (prevVault === undefined) delete process.env.WEFT_VAULT_KEY;
    else process.env.WEFT_VAULT_KEY = prevVault;
    await database.drop();
  }
}, 90000);
