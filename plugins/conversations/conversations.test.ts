// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from "node:fs";
import { checkManifestJson } from "@weft/plugin-manifest";
import { describe, expect, it } from "vitest";
import {
  buildServiceAlert,
  CONVERSATIONS_CHANNEL_CAPABILITY,
  CONVERSATIONS_ID,
  classifyMessageText,
  computeNextStepDueAt,
  computeStepDueAtLocal,
  DEFAULT_QUICK_REPLIES,
  DEFAULT_SIMULATED_CHANNELS,
  DEFAULT_UNANSWERED_MINUTES,
  evaluateUnansweredWaits,
  extractTemplateVariables,
  filterRepliesForChannel,
  filterThreads,
  normalizeLineKey,
  renderTemplate,
  SequenceValidationError,
  SimulatedChannelAdapter,
  SimulatedSequenceRunner,
  sanitizeChannelResponse,
  sequenceStepClientKey,
  sortThreads,
  TemplateInputError,
  validateChannelIdentity,
  validateSequenceInput,
  validateTemplateInput,
} from "./src/index.ts";

describe("conversations plugin contract (S83)", () => {
  it("validates the conversations manifest and channel capability contract", () => {
    const raw = readFileSync(new URL("./release/manifest.json", import.meta.url), "utf8");
    const checked = checkManifestJson(raw);
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(checked.manifest.id).toBe(CONVERSATIONS_ID);
    expect(checked.manifest.providesCapabilities).toEqual({
      [CONVERSATIONS_CHANNEL_CAPABILITY]: "1",
    });
    expect(checked.summary.en).toContain("conversation channels");
    expect(checked.summary.it).toContain("canali di conversazione");
    expect(checked.manifest.data.search).toEqual([]);
  });

  it("routes simulated email and two messaging lines with idempotent sends and no leaked secrets", async () => {
    expect(DEFAULT_SIMULATED_CHANNELS.map((c) => `${c.kind}:${c.lineKey}`)).toEqual([
      "email:default",
      "simulated:sales",
      "simulated:support",
    ]);

    const [emailChannel, salesChannel, supportChannel] = DEFAULT_SIMULATED_CHANNELS;
    if (!emailChannel || !salesChannel || !supportChannel) {
      throw new Error("Expected three default simulated channels");
    }
    const email = new SimulatedChannelAdapter(emailChannel);
    const sales = new SimulatedChannelAdapter(salesChannel);
    const support = new SimulatedChannelAdapter(supportChannel);

    const first = await sales.send({
      threadId: "thread-1",
      clientKey: "reply-key-0001",
      recipient: "+39025550199",
      body: "Hello from sales line.",
    });
    const retry = await sales.send({
      threadId: "thread-1",
      clientKey: "reply-key-0001",
      recipient: "+39025550199",
      body: "Hello from sales line.",
    });
    expect(first.deduplicated).toBe(false);
    expect(retry.deduplicated).toBe(true);
    expect(retry.externalId).toBe(first.externalId);
    expect(sales.sentCount()).toBe(1);

    const supportSend = await support.send({
      threadId: "thread-2",
      clientKey: "reply-key-0002",
      recipient: "+39025550188",
      body: "Hello from support line.",
    });
    expect(supportSend.externalId).toContain("simulated:support:");
    expect(email.identity.kind).toBe("email");

    const sanitized = sanitizeChannelResponse({
      externalId: "msg-1",
      status: "sent",
      apiKey: "should-not-leak",
      nested: { authorization: "Bearer secret", ok: true },
    });
    expect(sanitized).toEqual({ externalId: "msg-1", status: "sent", nested: { ok: true } });

    expect(() => normalizeLineKey("INVALID LINE!")).toThrow();
    expect(() => validateChannelIdentity({ kind: "sms", lineKey: "main", label: "SMS" })).toThrow();
  });

  it("extracts and renders template variables safely across shared quick replies", () => {
    expect(
      extractTemplateVariables("Hi {{contact_name}}, ref {{order_no}} ({{contact_name}})"),
    ).toEqual(["contact_name", "order_no"]);

    // Single-pass substitution: a value containing {{other}} is never re-expanded.
    const rendered = renderTemplate("Hi {{contact_name}}, topic: {{topic}}", {
      contact_name: "{{topic}}",
      topic: "Delivery",
    });
    expect(rendered).toEqual({ text: "Hi {{topic}}, topic: Delivery", missing: [] });

    const partial = renderTemplate("Hi {{contact_name}}, date: {{appointment_date}}", {
      contact_name: "Elena",
    });
    expect(partial.text).toBe("Hi Elena, date: {{appointment_date}}");
    expect(partial.missing).toEqual(["appointment_date"]);

    expect(() => extractTemplateVariables("Broken {{contact_name")).toThrow(TemplateInputError);
    expect(() => extractTemplateVariables("Invalid {{UPPER}}")).toThrow(TemplateInputError);

    const custom = validateTemplateInput({
      kind: "quick_reply",
      slug: "hours_info",
      title: "Opening hours",
      body: "Our desk is open {{hours}}.",
      channels: ["email", "simulated"],
    });
    expect(custom.variables).toEqual(["hours"]);
    expect(
      filterRepliesForChannel([...DEFAULT_QUICK_REPLIES, custom], "email", "quick_reply").length,
    ).toBe(2);
    expect(filterRepliesForChannel([custom], "whatsapp_web")).toEqual([]);
  });

  it("classifies uncertain or health message text as restricted and keeps service alerts text-free", () => {
    expect(classifyMessageText({ origin: "email", label: "operational" })).toEqual({
      origin: "email",
      label: "operational",
      restricted: false,
    });
    expect(classifyMessageText({ origin: "whatsapp", label: "health" })).toEqual({
      origin: "whatsapp",
      label: "health",
      restricted: true,
    });
    expect(classifyMessageText({ origin: "whatsapp" })).toEqual({
      origin: "whatsapp",
      label: "uncertain",
      restricted: true,
    });
    expect(classifyMessageText({ origin: "unknown_source", label: "operational" }).restricted).toBe(
      true,
    );

    const alert = buildServiceAlert("thread-42", 3);
    expect(alert).toEqual({
      threadId: "thread-42",
      unreadCount: 3,
      href: "/plugins/com.weft.conversations?thread=thread-42",
    });
    expect(Object.keys(alert).sort()).toEqual(["href", "threadId", "unreadCount"]);

    const threads = [
      {
        id: "t1",
        channelKind: "email" as const,
        lineKey: "default",
        channelLabel: "Email",
        contactId: "c1",
        contactName: "Ada",
        subject: "Quote",
        state: "open" as const,
        awaitingReply: false,
        lastMessageAt: "2026-12-21T10:00:00Z",
        lastDirection: "outbound" as const,
        lastDeliveryStatus: "sent" as const,
        hasRestrictedMessages: false,
      },
      {
        id: "t2",
        channelKind: "simulated" as const,
        lineKey: "support",
        channelLabel: "Support line",
        contactId: "c2",
        contactName: "Bruno",
        subject: null,
        state: "open" as const,
        awaitingReply: true,
        lastMessageAt: "2026-12-21T09:00:00Z",
        lastDirection: "inbound" as const,
        lastDeliveryStatus: "received" as const,
        hasRestrictedMessages: true,
      },
    ];
    expect(filterThreads(threads, { lineKey: "support" }).map((t) => t.id)).toEqual(["t2"]);
    expect(sortThreads(threads).map((t) => t.id)).toEqual(["t2", "t1"]);
  });
});

describe("conversations sequences and wait rules (S94)", () => {
  it("validates sequence definitions, UTC clock alignment, and deterministic client keys", () => {
    const seq = validateSequenceInput({
      slug: "post_visit_followup",
      name: "Post-visit follow-up",
      triggerKind: "after_activity",
      channelKind: "simulated",
      lineKey: "sales",
      steps: [
        { delayMinutes: 0, body: "Thanks for visiting us today.", sendHourUtc: "09:00Z" },
        { delayMinutes: 1440, body: "Do you have any questions about your quote?" },
      ],
    });
    expect(seq.steps).toHaveLength(2);
    expect(seq.steps[0]?.stepOrder).toBe(1);
    expect(seq.steps[1]?.stepOrder).toBe(2);

    // Aligns to 09:00Z on the next UTC day when already past 09:00Z.
    expect(computeNextStepDueAt("2026-12-21T10:30:00.000Z", 0, "09:00Z")).toBe(
      "2026-12-22T09:00:00.000Z",
    );
    // Aligns to 16:00Z on the same UTC day when before 16:00Z (appointment reminder).
    expect(computeNextStepDueAt("2026-12-21T10:30:00.000Z", 0, "16:00Z")).toBe(
      "2026-12-21T16:00:00.000Z",
    );

    expect(sequenceStepClientKey("enr_1001", 2)).toBe("seq:enr_1001:step:2");
    expect(() =>
      validateSequenceInput({
        slug: "BAD SLUG",
        name: "Invalid",
        channelKind: "simulated",
        lineKey: "sales",
        steps: [{ delayMinutes: 0, body: "Hi" }],
      }),
    ).toThrow(SequenceValidationError);
    expect(() =>
      validateSequenceInput({
        slug: "bad_clock",
        name: "Bad clock",
        channelKind: "simulated",
        lineKey: "sales",
        steps: [{ delayMinutes: 0, body: "Hi", sendHourUtc: "25:00Z" }],
      }),
    ).toThrow(SequenceValidationError);
  });

  it("delivers steps on a simulated channel, resumes from the next step after pause, and stops on reply", async () => {
    const salesChannel = DEFAULT_SIMULATED_CHANNELS.find((c) => c.lineKey === "sales");
    if (!salesChannel) throw new Error("Expected simulated sales channel");
    const adapter = new SimulatedChannelAdapter(salesChannel);
    const runner = new SimulatedSequenceRunner();

    const seq = runner.registerSequence({
      slug: "welcome_steps",
      name: "Welcome steps",
      triggerKind: "manual",
      channelKind: "simulated",
      lineKey: "sales",
      steps: [
        { delayMinutes: 0, body: "Step 1: welcome." },
        { delayMinutes: 30, body: "Step 2: checking in." },
        { delayMinutes: 60, body: "Step 3: final follow-up." },
      ],
    });
    const enr = runner.enroll({
      sequenceId: seq.id!,
      contactId: "contact-1",
      threadId: "thread-1",
      nowIso: "2026-12-21T10:00:00.000Z",
    });

    // Step 1 sends through the simulated channel.
    const pass1 = await runner.runDue("2026-12-21T10:00:00.000Z", [adapter]);
    expect(pass1).toHaveLength(1);
    expect(pass1[0]?.outcome).toBe("sent");
    expect(pass1[0]?.stepOrder).toBe(1);
    expect(adapter.sentCount()).toBe(1);
    expect(runner.getEnrollment(enr.id)?.currentStep).toBe(2);

    // Pause prevents step 2 from sending when due.
    runner.pause(enr.id);
    const passPaused = await runner.runDue("2026-12-21T10:45:00.000Z", [adapter]);
    expect(passPaused).toEqual([]);
    expect(adapter.sentCount()).toBe(1);

    // Resume continues from step 2 without re-sending step 1.
    runner.resume(enr.id, "2026-12-21T11:00:00.000Z");
    const pass2 = await runner.runDue("2026-12-21T11:30:00.000Z", [adapter]);
    expect(pass2).toHaveLength(1);
    expect(pass2[0]?.outcome).toBe("sent");
    expect(pass2[0]?.stepOrder).toBe(2);
    expect(adapter.sentCount()).toBe(2);
    expect(runner.getEnrollment(enr.id)?.currentStep).toBe(3);

    // Inbound reply immediately stops the sequence before step 3.
    const stopped = runner.recordInboundReply({
      contactId: "contact-1",
      threadId: "thread-1",
      atIso: "2026-12-21T11:45:00.000Z",
    });
    expect(stopped).toEqual([enr.id]);
    expect(runner.getEnrollment(enr.id)?.state).toBe("stopped_reply");

    const passAfterReply = await runner.runDue("2026-12-21T13:00:00.000Z", [adapter]);
    expect(passAfterReply).toEqual([]);
    expect(adapter.sentCount()).toBe(2);
  });

  it("refuses to send when the channel is absent and alerts an operator once per unanswered wait without text", async () => {
    const runner = new SimulatedSequenceRunner();
    const seq = runner.registerSequence({
      slug: "reminder_no_channel",
      name: "Appointment reminder",
      triggerKind: "before_appointment",
      channelKind: "whatsapp_web",
      lineKey: "sales",
      steps: [{ delayMinutes: 0, body: "Reminder for tomorrow." }],
    });
    const enr = runner.enroll({
      sequenceId: seq.id!,
      contactId: "contact-2",
      nowIso: "2026-12-21T16:00:00.000Z",
    });

    // No whatsapp_web:sales adapter available -> nothing sent, channel_missing recorded.
    const missing = await runner.runDue("2026-12-21T16:00:00.000Z", []);
    expect(missing).toEqual([{ enrollmentId: enr.id, outcome: "channel_missing" }]);
    expect(runner.getEnrollment(enr.id)?.lastError).toBe("channel_missing");

    // Unanswered wait check (F36): alerts once after 10 minutes with only link + count.
    const waitingThreads = [
      {
        id: "thread-wait-1",
        state: "open" as const,
        awaitingReply: true,
        lastMessageAt: "2026-12-21T10:00:00.000Z",
      },
      {
        id: "thread-fresh-2",
        state: "open" as const,
        awaitingReply: true,
        lastMessageAt: "2026-12-21T10:05:00.000Z",
      },
    ];
    expect(DEFAULT_UNANSWERED_MINUTES).toBe(10);
    const firstCheck = runner.checkUnanswered(waitingThreads, "2026-12-21T10:10:00.000Z");
    expect(firstCheck).toHaveLength(1);
    expect(firstCheck[0]?.threadId).toBe("thread-wait-1");
    expect(firstCheck[0]?.alert).toEqual({
      threadId: "thread-wait-1",
      unreadCount: 1,
      href: "/plugins/com.weft.conversations?thread=thread-wait-1",
    });
    expect(Object.keys(firstCheck[0]!.alert).sort()).toEqual(["href", "threadId", "unreadCount"]);

    // Second sweep 10 minutes later does NOT duplicate the alert for the same wait.
    const secondCheck = runner.checkUnanswered(waitingThreads, "2026-12-21T10:20:00.000Z");
    expect(secondCheck).toEqual([
      expect.objectContaining({ threadId: "thread-fresh-2", waitMinutes: 15 }),
    ]);

    // Pure helper verifies no duplicate when already alerted for the same timestamp.
    const already = new Map([["thread-wait-1", "2026-12-21T10:00:00.000Z"]]);
    expect(
      evaluateUnansweredWaits(waitingThreads, "2026-12-21T10:10:00.000Z", 10, already),
    ).toEqual([]);
  });
});

describe("temporal sequence triggers and team time-zone scheduling (S97w)", () => {
  it("validates negative delays for before_appointment and local send hours", () => {
    const before = validateSequenceInput({
      slug: "appointment_reminder",
      name: "Appointment reminder",
      triggerKind: "before_appointment",
      channelKind: "simulated",
      lineKey: "sales",
      steps: [
        { delayMinutes: -1440, body: "Reminder 24h before.", sendHourLocal: "16:00" },
        { delayMinutes: -120, body: "Reminder 2h before." },
      ],
    });
    expect(before.steps[0]?.delayMinutes).toBe(-1440);
    expect(before.steps[0]?.sendHourLocal).toBe("16:00");
    expect(before.steps[0]?.sendHourUtc).toBeNull();

    expect(() =>
      validateSequenceInput({
        slug: "bad_before_positive",
        name: "Bad",
        triggerKind: "before_appointment",
        channelKind: "simulated",
        lineKey: "sales",
        steps: [{ delayMinutes: 60, body: "Positive delay not allowed before appointment." }],
      }),
    ).toThrow(SequenceValidationError);

    expect(() =>
      validateSequenceInput({
        slug: "bad_after_negative",
        name: "Bad",
        triggerKind: "after_activity",
        channelKind: "simulated",
        lineKey: "sales",
        steps: [{ delayMinutes: -60, body: "Negative delay not allowed after activity." }],
      }),
    ).toThrow(SequenceValidationError);

    expect(() =>
      validateSequenceInput({
        slug: "bad_both_hours",
        name: "Bad",
        triggerKind: "after_activity",
        channelKind: "simulated",
        lineKey: "sales",
        steps: [
          { delayMinutes: 0, body: "Conflict", sendHourLocal: "09:00", sendHourUtc: "09:00Z" },
        ],
      }),
    ).toThrow(SequenceValidationError);
  });

  it("aligns local send hours across DST spring-forward and fall-back transitions", () => {
    // Europe/Rome spring-forward: 2026-03-29 02:00 CET -> 03:00 CEST (+02:00).
    // Before appointment on 2026-03-30 10:00 CEST (08:00Z), delay -720m -> 2026-03-29 22:00 CEST.
    // Latest 16:00 <= 22:00 CEST is 2026-03-29 16:00 CEST = 14:00Z.
    expect(
      computeStepDueAtLocal("2026-03-30T08:00:00.000Z", -720, "16:00", "Europe/Rome", "before"),
    ).toBe("2026-03-29T14:00:00.000Z");

    // Before appointment on 2026-03-29 10:00 CEST (08:00Z), delay -1440m -> 2026-03-28 09:00 CET.
    // Latest 16:00 <= 2026-03-28 09:00 CET is 2026-03-27 16:00 CET = 15:00Z.
    expect(
      computeStepDueAtLocal("2026-03-29T08:00:00.000Z", -1440, "16:00", "Europe/Rome", "before"),
    ).toBe("2026-03-27T15:00:00.000Z");

    // After activity on 2026-03-28 22:00 CET (21:00Z), delay +60m -> 2026-03-28 23:00 CET.
    // Earliest 09:00 >= 2026-03-28 23:00 CET is 2026-03-29 09:00 CEST = 07:00Z.
    expect(
      computeStepDueAtLocal("2026-03-28T21:00:00.000Z", 60, "09:00", "Europe/Rome", "after"),
    ).toBe("2026-03-29T07:00:00.000Z");

    // Europe/Rome fall-back: 2026-10-25 03:00 CEST -> 02:00 CET (+01:00).
    // After activity on 2026-10-24 22:00 CEST (20:00Z), delay +60m -> 2026-10-24 23:00 CEST.
    // Earliest 09:00 >= 2026-10-24 23:00 CEST is 2026-10-25 09:00 CET = 08:00Z.
    expect(
      computeStepDueAtLocal("2026-10-24T20:00:00.000Z", 60, "09:00", "Europe/Rome", "after"),
    ).toBe("2026-10-25T08:00:00.000Z");

    // Fall-back repeated hour 02:30 on 2026-10-25 occurs at 00:30Z (+02:00) and 01:30Z (+01:00).
    // Instant between them (01:00Z): before -> 00:30Z, after -> 01:30Z.
    expect(
      computeStepDueAtLocal("2026-10-25T01:00:00.000Z", 0, "02:30", "Europe/Rome", "before"),
    ).toBe("2026-10-25T00:30:00.000Z");
    expect(
      computeStepDueAtLocal("2026-10-25T01:00:00.000Z", 0, "02:30", "Europe/Rome", "after"),
    ).toBe("2026-10-25T01:30:00.000Z");
  });
});

it("validates optional filters only for temporal triggers", () => {
  const base = {
    slug: "visit",
    name: "Visit",
    channelKind: "simulated",
    lineKey: "sales",
    steps: [{ delayMinutes: 0, body: "Visit" }],
  } as const;
  const triggerFilter = { kind: "ticket", outcome: "resolved" } as const;
  expect(
    validateSequenceInput({ ...base, triggerKind: "after_activity", triggerFilter }).triggerFilter,
  ).toEqual(triggerFilter);
  expect(() => validateSequenceInput({ ...base, triggerFilter })).toThrow();
  expect(() =>
    validateSequenceInput({ ...base, triggerKind: "before_appointment", triggerFilter }),
  ).toThrow();
});
