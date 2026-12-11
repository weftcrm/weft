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
// Three mails exist: the reset link (S08), the notice of a lock (S09) and a
// notification (S24). All go through the same allow-list, here and again in
// the driver. A notification email carries only the link back to the app.
//
// The payload of a reset mail names the id of the link, not its token: the
// adapter derives the token again with the key of the reset links
// (password-reset.ts), so the token is written into the mail and nowhere else.
import type {
  ClaimedEffect,
  EffectDelivery,
  EffectPlan,
  EffectWindow,
  PreparedRequest,
} from "../jobs.ts";
import { isNotificationLocale, type NotificationLocale } from "../notifications.ts";
import {
  RESET_MAIL_LOCALES,
  type ResetLinkKey,
  type ResetMailLocale,
  resetLink,
  resetToken,
} from "../password-reset.ts";
import {
  accountLockedMail,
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

/** The payload of a notification email, as weft.notify_task_assigned writes it (S24). */
function readNotificationPayload(
  payload: unknown,
): { to: string; locale: NotificationLocale; notification: string } | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const [kind, template, event, to, locale, notification] = [
    "kind",
    "template",
    "event",
    "to",
    "locale",
    "notification",
  ].map((key) => own(payload, key));
  if (kind !== "mail" || template !== "notification" || event !== "task_assigned") {
    return undefined;
  }
  if (typeof to !== "string" || !isNotificationLocale(locale)) return undefined;
  if (typeof notification !== "string" || !NOTIFICATION_ID.test(notification)) return undefined;
  return { to, locale, notification };
}

/**
 * The address of notification `id` in the app at `appUrl` (WEFT_BASE_URL):
 * the page that opens it for the signed-in person, or undefined when the
 * address is not an http or https origin.
 */
export function notificationLink(appUrl: string, id: string): string | undefined {
  let base: URL;
  try {
    base = new URL(appUrl);
  } catch {
    return undefined;
  }
  if (
    (base.protocol !== "https:" && base.protocol !== "http:") ||
    base.username !== "" ||
    base.password !== "" ||
    !NOTIFICATION_ID.test(id)
  ) {
    return undefined;
  }
  return `${base.origin}/notifications/${id}`;
}

/**
 * The mail an effect asks for, or undefined when Weft does not know it. A
 * notification email needs `appUrl`, the app's address, for its link.
 */
export function mailOfEffect(
  payload: unknown,
  links: ResetLinkKey,
  appUrl?: string,
): OutgoingMail | undefined {
  const locked = readLockedPayload(payload);
  if (locked !== undefined) return accountLockedMail(locked.to, locked.minutes);
  const notification = readNotificationPayload(payload);
  if (notification !== undefined) {
    const link =
      appUrl === undefined ? undefined : notificationLink(appUrl, notification.notification);
    return link === undefined
      ? undefined
      : notificationMail(notification.to, notification.locale, link);
  }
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

/**
 * The adapter of mail effects for the delivery of S04: it prepares the mail an
 * effect asks for and lets the delivery start it through `driver`.
 */
export function mailAdapter(
  settings: Pick<MailSettings, "allowList">,
  driver: SmtpDriver,
  links: ResetLinkKey,
  appUrl?: string,
): (effect: ClaimedEffect, window: EffectWindow) => Promise<EffectPlan> {
  return async (effect) => {
    const mail = mailOfEffect(effect.payload, links, appUrl);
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
