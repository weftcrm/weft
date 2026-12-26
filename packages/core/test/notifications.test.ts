// SPDX-License-Identifier: AGPL-3.0-only
// Notifications without a database (slice S24): the checks of a person's
// choice, and the email, which carries a link back to the app and no record
// value. Its payload holds only its kind: the address, the language and the
// notification come from the database when the worker prepares it.
import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  type EffectGate,
  isNotificationLocale,
  isNotificationPayload,
  mailAdapter,
  mailOfEffect,
  mailSetup,
  NOTIFICATION_LIMITS,
  NotificationInputError,
  notificationId,
  notificationLink,
  notificationMail,
  notificationPreferenceInput,
  readAppOrigin,
  renderMail,
  resetLinkKey,
} from "../src/index.ts";

const id = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const links = resetLinkKey(randomBytes(32).toString("base64url"));
const payload = (overrides: Record<string, unknown> = {}) => ({
  kind: "mail",
  template: "notification",
  event: "task_assigned",
  ...overrides,
});
const window = () => ({
  signal: new AbortController().signal,
  deadline: new Date(Date.now() + 60_000),
});
const effect = (body: unknown = payload()) =>
  ({ id: randomUUID(), effectKey: `mail.notification.${randomUUID()}`, payload: body }) as never;
type Target = { address: string; locale: string; notification: string };
/** A gate whose database answers `answer`, recording each statement. */
const gateOf = (answer: () => Promise<Target[]>, asked: string[] = []): EffectGate => ({
  async ask<R>(sql: string) {
    asked.push(sql);
    return (await answer()) as R[];
  },
});
/** A gate a mail other than a notification never uses. */
const noGate = gateOf(async () => {
  throw new Error("this mail asks no database");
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
    expect(notificationLink("http://localhost:3100", id)).toBe(
      `http://localhost:3100/notifications/${id}`,
    );
    for (const base of [
      "",
      "weft.example.test",
      "ftp://weft.example.test",
      "javascript:alert(1)",
      "https://user:secret@weft.example.test",
      // The app refuses plain http away from this computer, and so does the link.
      "http://weft.example.test",
      "http://192.0.2.10:3000",
    ]) {
      expect(notificationLink(base, id), base).toBeUndefined();
    }
    expect(notificationLink("https://weft.example.test", "../admin")).toBeUndefined();
  });

  it("says in the recipient's language that a task or an appointment was given, with the link only", () => {
    const link = `https://weft.example.test/notifications/${id}`;
    const italian = notificationMail("luca@example.test", "it", link);
    expect(italian.subject).toBe("Ti è stato affidato un compito o un appuntamento · Weft");
    expect(italian.text).toContain(`\n${link}\n`);
    expect(italian.text).toContain("Notifiche");
    const english = notificationMail("luca@example.test", "en", link);
    expect(english.subject).toBe("A task or an appointment was given to you · Weft");
    expect(english.text).toContain(`\n${link}\n`);
    expect(english.text).toContain("Notifications");
    // A new contact: what arrived and the link, in both languages.
    for (const [event, en, it] of [
      ["meta_request", "a new contact from Meta", "un nuovo contatto da Meta"],
      ["meta_queue", "a new contact from Meta", "un nuovo contatto da Meta"],
      ["web_request", "a new request from the website", "una nuova richiesta dal sito"],
      ["web_queue", "a new request from the website", "una nuova richiesta dal sito"],
      ["web_booking", "a new booking from the website", "una nuova prenotazione dal sito"],
    ] as const) {
      const mails = [
        notificationMail("luca@example.test", "en", link, event),
        notificationMail("luca@example.test", "it", link, event),
      ];
      expect(mails.map((mail) => mail.subject)).toEqual([
        `There is ${en} · Weft`,
        `C'è ${it} · Weft`,
      ]);
      for (const mail of mails) expect(mail.text).toContain(`\n${link}\n`);
    }
    const { data } = renderMail(italian, "noreply@example.test", new Date("2030-05-08T10:00Z"));
    expect(data).toMatch(/^Subject: =\?UTF-8\?B\?/m);
  });

  it("reads the app's address with the app's rule", () => {
    expect(readAppOrigin("https://weft.example.test/x?y#z")).toEqual({
      origin: "https://weft.example.test",
    });
    expect(readAppOrigin("http://127.0.0.1:3100")).toEqual({ origin: "http://127.0.0.1:3100" });
    expect(readAppOrigin("http://weft.example.test")).toEqual({
      problem: "WEFT_BASE_URL must use https, except on this computer",
    });
    expect(readAppOrigin("https://user:secret@weft.example.test")).toEqual({
      problem: "WEFT_BASE_URL must not hold a user name or a password",
    });
    expect(readAppOrigin(undefined)).toEqual({
      problem: "WEFT_BASE_URL must be the address of the app, such as https://...",
    });
  });

  it("knows its payload only as the kind, with no address and no id", () => {
    expect(isNotificationPayload(payload())).toBe(true);
    expect(isNotificationPayload(payload({ event: "meta_request" }))).toBe(true);
    for (const wrong of [
      payload({ event: "contact_created" }),
      payload({ template: "notifications" }),
      payload({ to: "luca@example.test" }),
      payload({ notification: id }),
      null,
      [],
      "mail",
    ]) {
      expect(isNotificationPayload(wrong), JSON.stringify(wrong)).toBe(false);
    }
    // Never written from the payload alone.
    expect(mailOfEffect(payload(), links)).toBeUndefined();
  });

  const settings = { allowList: ["luca@example.test"] };
  const sent: string[] = [];
  const driver = {
    async send(mail: { to: string; text: string }) {
      sent.push(`${mail.to} ${mail.text}`);
      return "message-1";
    },
  } as never;

  it("is written from the database's answer for the effect, and sent once started", async () => {
    const asked: string[] = [];
    const gate = gateOf(
      async () => [{ address: "luca@example.test", locale: "it", notification: id }],
      asked,
    );
    const adapter = mailAdapter(settings, driver, links, { appUrl: "https://weft.example.test" });
    const plan = await adapter(effect(), window(), gate);
    // One question, on the delivery's gate, with the claim the delivery adds.
    expect(asked).toEqual([
      "select address, locale, notification from weft.notification_mail_target($1, $2, $3)",
    ]);
    expect("start" in plan).toBe(true);
    sent.length = 0;
    if ("start" in plan) expect(await plan.start(window())).toEqual({ messageId: "message-1" });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(`https://weft.example.test/notifications/${id}`);
    expect(sent[0]?.startsWith("luca@example.test ")).toBe(true);
  });

  it("sends nothing when the database has no answer, the question fails, or no one can ask", async () => {
    const adapter = mailAdapter(settings, driver, links, { appUrl: "https://weft.example.test" });
    for (const gate of [gateOf(async () => []), noGate]) {
      expect(await adapter(effect(), window(), gate)).toEqual({ failed: true });
    }
    // An answer for an address the allow-list refuses, or in a language Weft does not write.
    for (const answer of [
      { address: "paolo@example.test", locale: "en", notification: id },
      { address: "luca@example.test", locale: "fr", notification: id },
    ]) {
      expect(
        await adapter(
          effect(),
          window(),
          gateOf(async () => [answer]),
        ),
      ).toEqual({
        failed: true,
      });
    }
    // A payload that carries an address is not the notification email: nothing leaves.
    const asked: string[] = [];
    const lucky = gateOf(
      async () => [{ address: "luca@example.test", locale: "it", notification: id }],
      asked,
    );
    expect(
      await adapter(
        effect(payload({ to: "luca@example.test", notification: id })),
        window(),
        lucky,
      ),
    ).toEqual({ failed: true });
    expect(asked).toEqual([]);
    // No source at all.
    expect(await mailAdapter(settings, driver, links)(effect(), window(), lucky)).toEqual({
      failed: true,
    });
  });

  it("sends a notification email under the delivery's own signal, with no bound of its own: no lock waits on the SMTP exchange", async () => {
    const given: (AbortSignal | undefined)[] = [];
    const recording = {
      async send(_mail: unknown, options: { signal?: AbortSignal } = {}) {
        given.push(options.signal);
        return "message-1";
      },
    } as never;
    const adapter = mailAdapter(settings, recording, links, {
      appUrl: "https://weft.example.test",
    });
    const plan = await adapter(
      effect(),
      window(),
      gateOf(async () => [{ address: "luca@example.test", locale: "it", notification: id }]),
    );
    const started = window();
    expect("start" in plan && (await plan.start(started))).toEqual({ messageId: "message-1" });
    expect(given).toEqual([started.signal]);
    expect(given[0]).toBe(started.signal);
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
    const plan = await setup.deliver(effect(), window(), noGate);
    expect("failed" in plan && plan.failed).toBe(true);
  });
});
