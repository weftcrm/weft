// SPDX-License-Identifier: AGPL-3.0-only
// Notifications without a database (slice S24): the checks of a person's
// choice, and the email, which carries a link back to the app and no record
// value.
import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  isNotificationLocale,
  mailOfEffect,
  mailSetup,
  NOTIFICATION_LIMITS,
  NotificationInputError,
  notificationId,
  notificationLink,
  notificationMail,
  notificationPreferenceInput,
  renderMail,
  resetLinkKey,
} from "../src/index.ts";

const id = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const links = resetLinkKey(randomBytes(32).toString("base64url"));
const payload = (overrides: Record<string, unknown> = {}) => ({
  kind: "mail",
  template: "notification",
  event: "task_assigned",
  to: "luca@example.test",
  locale: "it",
  notification: id,
  ...overrides,
});

describe("a notification choice", () => {
  it("accepts a known kind, two booleans and a known language, and nothing else", () => {
    const valid = { kind: "task_assigned", inApp: true, email: false, locale: "it" };
    expect(notificationPreferenceInput(valid)).toEqual(valid);
    for (const wrong of [
      { kind: "contact_created" },
      { kind: undefined },
      { inApp: "true" },
      { email: 1 },
      { email: null },
      { locale: "fr" },
      { locale: "IT" },
    ]) {
      expect(
        () => notificationPreferenceInput({ ...valid, ...wrong }),
        JSON.stringify(wrong),
      ).toThrow(NotificationInputError);
    }
    expect(isNotificationLocale("en")).toBe(true);
    expect(isNotificationLocale("de")).toBe(false);
  });

  it("reads a notification id, lowercase, and nothing that is not one", () => {
    expect(notificationId(id.toUpperCase())).toBe(id);
    for (const wrong of [undefined, null, 7, "", `${id} `, `${id}x`, "not-an-id"]) {
      expect(notificationId(wrong), String(wrong)).toBeNull();
    }
  });

  it("names the limits the database enforces", () => {
    expect(NOTIFICATION_LIMITS).toEqual({
      page: 50,
      stored: 200,
      emailsPerHour: 10,
      readKeepDays: 30,
      keepDays: 90,
      sweepBatch: 100,
    });
    expect(Object.isFrozen(NOTIFICATION_LIMITS)).toBe(true);
  });
});

describe("the notification email", () => {
  it("links to the notification in the app, and to nothing else", () => {
    expect(notificationLink("https://weft.example.test", id)).toBe(
      `https://weft.example.test/notifications/${id}`,
    );
    expect(notificationLink("https://weft.example.test/some/path?x=1#y", id)).toBe(
      `https://weft.example.test/notifications/${id}`,
    );
    expect(notificationLink("http://127.0.0.1:3100", id)).toBe(
      `http://127.0.0.1:3100/notifications/${id}`,
    );
    for (const base of [
      "",
      "weft.example.test",
      "ftp://weft.example.test",
      "javascript:alert(1)",
      "https://user:secret@weft.example.test",
    ]) {
      expect(notificationLink(base, id), base).toBeUndefined();
    }
    expect(notificationLink("https://weft.example.test", "../admin")).toBeUndefined();
  });

  it("says in the recipient's language that a task was assigned, with the link only", () => {
    const link = `https://weft.example.test/notifications/${id}`;
    const italian = notificationMail("luca@example.test", "it", link);
    expect(italian.subject).toBe("Ti è stato assegnato un compito · Weft");
    expect(italian.text).toContain(`\n${link}\n`);
    expect(italian.text).toContain("Notifiche");
    const english = notificationMail("luca@example.test", "en", link);
    expect(english.subject).toBe("A task was assigned to you · Weft");
    expect(english.text).toContain(`\n${link}\n`);
    expect(english.text).toContain("Notifications");
    const { data } = renderMail(italian, "noreply@example.test", new Date("2030-05-08T10:00Z"));
    expect(data).toMatch(/^Subject: =\?UTF-8\?B\?/m);
  });

  it("is written from the effect only with the app's address and a well-formed payload", () => {
    const appUrl = "https://weft.example.test";
    expect(mailOfEffect(payload(), links, appUrl)).toEqual(
      notificationMail("luca@example.test", "it", `${appUrl}/notifications/${id}`),
    );
    expect(mailOfEffect(payload(), links)).toBeUndefined();
    for (const wrong of [
      { event: "contact_created" },
      { locale: "fr" },
      { notification: "not-an-id" },
      { notification: id.toUpperCase() },
      { to: 7 },
      { template: "notifications" },
    ]) {
      expect(mailOfEffect(payload(wrong), links, appUrl), JSON.stringify(wrong)).toBeUndefined();
    }
  });

  it("fails, in a worker without the app's address, the notification email without connecting", async () => {
    const setup = mailSetup(
      {
        host: "127.0.0.1",
        port: 1,
        user: "user",
        password: randomBytes(12).toString("hex"),
        from: "noreply@example.test",
        allowList: ["luca@example.test"],
        security: "local",
      },
      randomBytes(32).toString("base64url"),
    );
    const plan = await setup.deliver(
      { id: randomUUID(), key: `mail.notification.${id}`, payload: payload() } as never,
      { signal: new AbortController().signal, deadline: new Date(Date.now() + 60_000) },
    );
    expect("failed" in plan && plan.failed).toBe(true);
  });
});
