// SPDX-License-Identifier: AGPL-3.0-only
"use server";
// Sets a new password with the token of a reset link. The token arrives in the
// body of the form, from the page's memory, never in an address. On success
// every session of the person is closed and the person signs in again, with the
// new password and the second factor.
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { SIGN_IN_PATH } from "../../lib/access";
import { type ResetPasswordError, readResetPasswordForm } from "../../lib/forms";
import { logEvent } from "../../lib/log";
import { resetWithLink } from "../../lib/password-reset";
import { refuseRestricted } from "../../lib/visitor";

/** What the form shows after a refused try: the reason, never what was typed. */
export interface ResetPasswordState {
  error?: ResetPasswordError;
}

export async function resetPassword(
  _previous: ResetPasswordState,
  form: FormData,
): Promise<ResetPasswordState> {
  await refuseRestricted(await headers());
  const read = readResetPasswordForm(form);
  if (!read.ok) return { error: read.error };
  let done: boolean;
  try {
    done = (await resetWithLink(read.value.token, read.value.password)).ok;
  } catch (error) {
    logEvent("password-reset.unavailable", error);
    return { error: "unavailable" };
  }
  if (!done) return { error: "link" };
  redirect(`${SIGN_IN_PATH}?reset=done`);
}
