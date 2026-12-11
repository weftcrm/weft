// SPDX-License-Identifier: AGPL-3.0-only
// What the worker needs to send mail: the settings, checked when it starts, the
// adapter its delivery of effects calls, and the handler of the reset-request
// jobs, which issues the links that mail carries.

import { readAppOrigin } from "../base-url.ts";
import type { EffectAdapter, JobHandlers } from "../jobs.ts";
import type { NotificationMailTargets } from "../notifications.ts";
import { passwordResetJobs, resetLinkKey } from "../password-reset.ts";
import { mailAdapter } from "./effects.ts";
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
 * WEFT_BASE_URL, the app's address that a notification email links to (S24),
 * read with the app's own rule (base-url.ts). `targets` answers, for a claimed
 * notification email, whether and to whom it may go. Throws MailConfigError
 * naming the first missing or wrong setting, never a value.
 */
export function mailFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  options: DriverOptions = {},
  targets?: NotificationMailTargets,
): MailSetup {
  const settings = readMailSettings(env);
  const secret = env.WEFT_AUTH_SECRET;
  if (secret === undefined || secret.length < MIN_SECRET_LENGTH) {
    throw new MailConfigError(
      `WEFT_AUTH_SECRET must be set, with at least ${MIN_SECRET_LENGTH} characters, to write reset links`,
    );
  }
  const app = readAppOrigin(env.WEFT_BASE_URL);
  if (!("origin" in app)) {
    throw new MailConfigError(`${app.problem}, to link notifications`);
  }
  return mailSetup(settings, secret, options, app.origin, targets);
}

/**
 * The worker's mail for `settings` and the sign-in secret `authSecret`.
 * Without `appUrl` and `targets` a notification email is not written, and its
 * effect fails.
 */
export function mailSetup(
  settings: MailSettings,
  authSecret: string,
  options: DriverOptions = {},
  appUrl?: string,
  targets?: NotificationMailTargets,
): MailSetup {
  // The delivery of effects (S04) starts the prepared request itself, once,
  // before the deadline; the adapter starts nothing.
  const links = resetLinkKey(authSecret);
  const deliver: EffectAdapter = mailAdapter(
    settings,
    smtpDriver(settings, options),
    links,
    appUrl === undefined || targets === undefined ? undefined : { appUrl, targets },
  );
  return Object.freeze({ settings, deliver, handlers: passwordResetJobs(links) });
}
