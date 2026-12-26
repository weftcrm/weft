// SPDX-License-Identifier: AGPL-3.0-only
// The mail effects: what joins the SMTP driver (smtp.ts) to the external
// effects of S04 (jobs.ts). Kept apart and small on purpose, so that it alone
// follows the effect contract.
//
// The adapter reads the effect's payload, writes the mail and prepares the
// request, and starts nothing itself: it returns `{ failed: true }` when nothing
// will leave (a payload it does not know, a recipient the allow-list refuses),
// or a prepared request whose `start` the delivery calls, once, before the
// deadline. A mail the server refused before accepting it is `{ failed: true }`;
// one whose answer was lost throws, and the delivery marks it unknown, never to
// be sent again.
//
// Mail includes the reset link (S08), the notice of a lock (S09), task notifications
// (S24) and confirmation requests. All use the same allow-list, here and again in
// the driver. A notification email carries only the link back to the app.
//
// Confirmation requests use weft.confirmation_mail_target to check the claim,
// recipient and pending review independently of the settings for tasks.
// The payload of a task notification email holds no address, no id and no record
// value: only its kind. The adapter asks the database, through
// weft.notification_mail_target (the jobs role only), for the address, the
// language and the notification of that effect, at the moment it prepares the
// mail, through the delivery's gate: on the delivery's own connection, with
// its claim, in a transaction that holds the team's lock (shared), the
// recipient's lock and the notification's row until the driver's send has
// been started (the driver may still be connecting to the relay). The database answers only while the claim holds, for an
// effect queued with a notification that still holds and a recipient who is
// active and still has email on; otherwise nothing leaves. That answer is the
// last check, and the point of authorisation: a save of the choices or a
// change of access confirmed before it stops the mail; one asked after it
// waits until the driver's send has started, never for the SMTP exchange.
// The check waits 2 seconds at most for each of its four locks (8 seconds in
// all at worst); past one of them it sends nothing, and the effect is never
// tried again.
//
// The payload of a reset mail names the id of the link, not its token: the
// adapter derives the token again with the key of the reset links
// (password-reset.ts), so the token is written into the mail and nowhere else.

import { readAppOrigin } from "../base-url.ts";
import type {
  ClaimedEffect,
  EffectDelivery,
  EffectGate,
  EffectPlan,
  EffectWindow,
  PreparedRequest,
} from "../jobs.ts";
import { readNotificationMailTarget } from "../notifications.ts";
import {
  RESET_MAIL_LOCALES,
  type ResetLinkKey,
  type ResetMailLocale,
  resetLink,
  resetToken,
} from "../password-reset.ts";
import {
  accountLockedMail,
  NOTIFICATION_EVENTS,
  type NotificationEvent,
  notificationMail,
  type OutgoingMail,
  passwordResetMail,
} from "./message.ts";
import { isAllowedRecipient, type MailSettings } from "./settings.ts";
import { MailNotSentError, MailRefusedError, type SmtpDriver } from "./smtp.ts";

/** The payload of a mail effect, as core.password_reset.requested@1 writes it. */
interface ResetMailPayload {
  kind: "mail";
  template: "password_reset";
  to: string;
  reset: string;
  locale: ResetMailLocale;
  link: string;
}

function own(payload: object, key: string): unknown {
  return Object.getOwnPropertyDescriptor(payload, key)?.value;
}

/** The payload as a reset mail, or undefined when it is not one. */
function readResetPayload(payload: unknown): ResetMailPayload | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const [kind, template, to, reset, locale, link] = [
    "kind",
    "template",
    "to",
    "reset",
    "locale",
    "link",
  ].map((key) => own(payload, key));
  if (kind !== "mail" || template !== "password_reset") return undefined;
  if (typeof to !== "string" || typeof reset !== "string" || typeof link !== "string") {
    return undefined;
  }
  if (!(RESET_MAIL_LOCALES as readonly unknown[]).includes(locale)) return undefined;
  return { kind, template, to, reset, locale: locale as ResetMailLocale, link };
}

/** The payload of a lock notice, as weft_auth.count_failure writes it (S09). */
function readLockedPayload(payload: unknown): { to: string; minutes: number } | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const [kind, template, to, minutes] = ["kind", "template", "to", "minutes"].map((key) =>
    own(payload, key),
  );
  if (kind !== "mail" || template !== "account_locked") return undefined;
  if (typeof to !== "string" || typeof minutes !== "number" || !Number.isInteger(minutes)) {
    return undefined;
  }
  if (minutes < 1 || minutes > 1440) return undefined;
  return { to, minutes };
}

const NOTIFICATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Whether the payload is that of a notification email, exactly as weft.notify_task_assigned (S24)
 * and weft.notice_mail (0170) write it: its kind and nothing else. A visit booked from the website
 * is a web_booking when its person asked for the emails of the new contacts and not of the tasks.
 */
export function isNotificationPayload(payload: unknown): payload is { event: NotificationEvent } {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return false;
  const keys = Object.keys(payload);
  return (
    keys.length === 3 &&
    own(payload, "kind") === "mail" &&
    own(payload, "template") === "notification" &&
    (NOTIFICATION_EVENTS as readonly unknown[]).includes(own(payload, "event"))
  );
}

/**
 * The address of notification `id` in the app at `appUrl` (WEFT_BASE_URL),
 * read with the app's own rule (base-url.ts): the page that shows it to the
 * signed-in person, or undefined when the address is not one the app accepts.
 */
export function notificationLink(appUrl: string, id: string): string | undefined {
  const app = readAppOrigin(appUrl);
  if (!("origin" in app) || !NOTIFICATION_ID.test(id)) return undefined;
  return `${app.origin}/notifications/${id}`;
}

/**
 * The mail an effect asks for, or undefined when Weft does not know it. A
 * notification email is written by the adapter, from the database's answer,
 * never from the payload alone: here it is undefined.
 */
export function mailOfEffect(payload: unknown, links: ResetLinkKey): OutgoingMail | undefined {
  const locked = readLockedPayload(payload);
  if (locked !== undefined) return accountLockedMail(locked.to, locked.minutes);
  const reset = readResetPayload(payload);
  if (reset === undefined) return undefined;
  let token: string;
  try {
    token = resetToken(links, reset.reset);
  } catch {
    return undefined;
  }
  return passwordResetMail(reset.to, reset.locale, resetLink(reset.link, token));
}

async function confirmationMailOf(
  gate: EffectGate,
  source: NotificationMailSource | undefined,
  connected: boolean,
): Promise<OutgoingMail | undefined> {
  const app = readAppOrigin(source?.appUrl);
  if (!("origin" in app)) return;
  if (connected) {
    const [target] = await gate.ask<{
      address: string;
      locale: string;
      connection: string;
      app: string;
      origin: string | null;
    }>("select * from weft.connection_mail_target($1,$2,$3)");
    if (!target || !NOTIFICATION_ID.test(target.connection)) return;
    const subject =
      target.locale === "it"
        ? "Un nuovo assistente è stato collegato al tuo account"
        : "A new assistant was connected to your account";
    return {
      to: target.address,
      subject,
      text: `${subject}\n\n${target.app} (${target.origin ?? (target.locale === "it" ? "chiave personale" : "personal key")})\n\n${app.origin}/settings#settings-assistants`,
    };
  }
  const [target] = await gate.ask<{ address: string; locale: string; confirmation: string }>(
    "select * from weft.confirmation_mail_target($1,$2,$3)",
  );
  if (!target || !NOTIFICATION_ID.test(target.confirmation)) return;
  const subject =
    target.locale === "it"
      ? "C’è una richiesta dal tuo assistente"
      : "There is a request from your assistant";
  return {
    to: target.address,
    subject,
    text: `${subject}\n\n${app.origin}/confirm/${target.confirmation}`,
  };
}

/** What a notification email needs besides its payload. */
export interface NotificationMailSource {
  /** The app's address (WEFT_BASE_URL), for the link. */
  readonly appUrl: string;
}

/**
 * The notification email of a claimed effect, or undefined when nothing may
 * leave: no source, no answer from the database (the claim is lost, the
 * notification is gone or no longer holds, the recipient is deactivated or
 * turned email off), or an address the link cannot be written for. A question
 * that fails sends nothing.
 */
async function notificationMailOf(
  gate: EffectGate,
  source: NotificationMailSource | undefined,
  event: NotificationEvent,
): Promise<OutgoingMail | undefined> {
  if (source === undefined) return undefined;
  let target: Awaited<ReturnType<typeof readNotificationMailTarget>>;
  try {
    target = await readNotificationMailTarget(gate);
  } catch {
    return undefined;
  }
  if (target === null) return undefined;
  const link = notificationLink(source.appUrl, target.notification);
  return link === undefined
    ? undefined
    : notificationMail(target.address, target.locale, link, event);
}

/**
 * The adapter of mail effects for the delivery of S04: it prepares the mail an
 * effect asks for and lets the delivery start it through `driver`. Without
 * `notifications`, a notification email effect sends nothing.
 */
export function mailAdapter(
  settings: Pick<MailSettings, "allowList">,
  driver: SmtpDriver,
  links: ResetLinkKey,
  notifications?: NotificationMailSource,
): (effect: ClaimedEffect, window: EffectWindow, gate: EffectGate) => Promise<EffectPlan> {
  return async (effect, _window, gate) => {
    const payload = effect.payload;
    const confirmation =
      typeof payload === "object" &&
      payload !== null &&
      Object.keys(payload).length === 2 &&
      own(payload, "kind") === "mail" &&
      (own(payload, "template") === "assistant_confirmation" ||
        own(payload, "template") === "assistant_connected");
    const mail = confirmation
      ? await confirmationMailOf(
          gate,
          notifications,
          own(payload, "template") === "assistant_connected",
        )
      : isNotificationPayload(payload)
        ? await notificationMailOf(gate, notifications, payload.event)
        : mailOfEffect(effect.payload, links);
    // Nothing Weft knows how to write, or an address the allow-list refuses:
    // nothing will leave. The driver checks the allow-list again when it sends.
    if (mail === undefined || !isAllowedRecipient(settings.allowList, mail.to)) {
      return { failed: true };
    }
    const prepared: PreparedRequest = {
      // SMTP has no field to carry the deadline: the delivery starts the request before it.
      async start(window: EffectWindow): Promise<EffectDelivery> {
        try {
          return { messageId: await driver.send(mail, { signal: window.signal }) };
        } catch (error) {
          if (error instanceof MailRefusedError || error instanceof MailNotSentError) {
            return { failed: true };
          }
          throw error;
        }
      },
    };
    return Object.freeze(prepared);
  };
}
