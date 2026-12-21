// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from "node:fs";
import { checkManifestJson } from "@weft/plugin-manifest";
import { describe, expect, it } from "vitest";
import {
  buildServiceAlert,
  CONVERSATIONS_CHANNEL_CAPABILITY,
  CONVERSATIONS_ID,
  classifyMessageText,
  DEFAULT_QUICK_REPLIES,
  DEFAULT_SIMULATED_CHANNELS,
  extractTemplateVariables,
  filterRepliesForChannel,
  filterThreads,
  normalizeLineKey,
  renderTemplate,
  SimulatedChannelAdapter,
  sanitizeChannelResponse,
  sortThreads,
  TemplateInputError,
  validateChannelIdentity,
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
