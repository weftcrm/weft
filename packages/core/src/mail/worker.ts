// SPDX-License-Identifier: AGPL-3.0-only
// What the worker needs to send mail: the settings, checked when it starts, the
// adapter its delivery of effects calls, and the handler of the reset-request
// jobs, which issues the links that mail carries.
import type { EffectAdapter, JobHandlers } from "../jobs.ts";
import { passwordResetJobs, resetLinkKey } from "../password-reset.ts";
import { mailAdapter, notificationLink } from "./effects.ts";
import { MailConfigError, type MailSettings, readMailSettings } from "./settings.ts";
import { type DriverOptions, smtpDriver } from "./smtp.ts";

/** Shortest sign-in secret accepted, as the app checks it (apps/web/lib/auth.ts). */
const MIN_SECRET_LENGTH = 32;

/** What the worker sends mail with. */
export interface MailSetup {
  readonly settings: MailSettings;
  /** The adapter for {@link deliverPendingEffects} and {@link runWorker}. */
  readonly deliver: EffectAdapter;
  /** The job handlers for {@link runOnce} and {@link runWorker}: reset requests. */
  readonly handlers: JobHandlers;
}

/**
 * The worker's mail, from the environment: the SMTP settings (settings.ts),
 * WEFT_AUTH_SECRET, from which the tokens of reset links are derived, and
 * WEFT_BASE_URL, the app's address that a notification email links to (S24).
 * Throws MailConfigError naming the first missing or wrong setting, never a
 * value.
 */
export function mailFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  options: DriverOptions = {},
): MailSetup {
  const settings = readMailSettings(env);
  const secret = env.WEFT_AUTH_SECRET;
  if (secret === undefined || secret.length < MIN_SECRET_LENGTH) {
    throw new MailConfigError(
      `WEFT_AUTH_SECRET must be set, with at least ${MIN_SECRET_LENGTH} characters, to write reset links`,
    );
  }
  const appUrl = env.WEFT_BASE_URL;
  if (appUrl === undefined || notificationLink(appUrl, NOTIFICATION_PROBE) === undefined) {
    throw new MailConfigError(
      "WEFT_BASE_URL must be the address of the app, such as https://weft.example.test, to link notifications",
    );
  }
  return mailSetup(settings, secret, options, appUrl);
}

/** A well-formed id, only to check that WEFT_BASE_URL makes a link. */
const NOTIFICATION_PROBE = "00000000-0000-4000-8000-000000000000";

/**
 * The worker's mail for `settings` and the sign-in secret `authSecret`.
 * Without `appUrl` a notification email is not written, and its effect fails.
 */
export function mailSetup(
  settings: MailSettings,
  authSecret: string,
  options: DriverOptions = {},
  appUrl?: string,
): MailSetup {
  // The delivery of effects (S04) starts the prepared request itself, once,
  // before the deadline; the adapter starts nothing.
  const links = resetLinkKey(authSecret);
  const deliver: EffectAdapter = mailAdapter(
    settings,
    smtpDriver(settings, options),
    links,
    appUrl,
  );
  return Object.freeze({ settings, deliver, handlers: passwordResetJobs(links) });
}
