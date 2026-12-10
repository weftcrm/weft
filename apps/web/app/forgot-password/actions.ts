// SPDX-License-Identifier: AGPL-3.0-only
"use server";
import { headers } from "next/headers";
// Asks for a reset link. The answer is the same whatever the address, and also
// when the request could not be queued: the page tells nothing about which
// accounts exist. The request itself reads no account (@weft/core,
// password-reset.ts); a failure is logged with its class and code only.
import { redirect } from "next/navigation";
import { requestLocale } from "../../i18n/request";
import { FORGOT_PASSWORD_PATH } from "../../lib/access";
import { type ForgotPasswordError, readForgotPasswordForm } from "../../lib/forms";
import { logEvent } from "../../lib/log";
import { requestResetLink } from "../../lib/password-reset";
import { refuseRestricted } from "../../lib/visitor";

const refused = (error: ForgotPasswordError): never =>
  redirect(`${FORGOT_PASSWORD_PATH}?error=${error}`);

export async function requestReset(form: FormData): Promise<void> {
  await refuseRestricted(await headers());
  const email = readForgotPasswordForm(form);
  if (email === undefined) return refused("email");
  try {
    await requestResetLink(email, await requestLocale());
  } catch (error) {
    logEvent("password-reset.request-unavailable", error);
  }
  redirect(`${FORGOT_PASSWORD_PATH}?sent=1`);
}
