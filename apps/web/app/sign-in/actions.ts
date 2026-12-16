// SPDX-License-Identifier: AGPL-3.0-only
"use server";
// Signs in with email and password. The session this opens has not passed the
// second factor. When it needs one (the person enrolled one, or a role of
// theirs requires it, S11), the person goes to the second-factor page next: to
// enrol the code of an authenticator app, or to type its code (S07). Otherwise
// the session is a full one and the person goes to the home page, or to the
// page of the notification whose link they opened signed out (S24,
// lib/destination.ts).
// Every refusal reads the same, so the form does not tell which accounts exist.
import { isAPIError } from "better-auth/api";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { ENROLMENT_PATH, SIGN_IN_PATH } from "../../lib/access";
import { signInWithPassword } from "../../lib/auth";
import {
  afterSignIn,
  connectionId,
  connectionPath,
  DESTINATION_COOKIE,
} from "../../lib/destination";
import { readSignInForm, type SignInError } from "../../lib/forms";
import { logEvent } from "../../lib/log";
import { refuseRestricted } from "../../lib/visitor";

export async function signIn(form: FormData): Promise<void> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const rid = connectionId(form.get("connect"));
  const refused = (error: SignInError): never =>
    redirect(`${SIGN_IN_PATH}?error=${error}${rid ? `&connect=${rid}` : ""}`);
  const credentials = readSignInForm(form);
  if (credentials === undefined) return refused("credentials");

  let full = false;
  try {
    full = (await signInWithPassword(credentials, requestHeaders)).standing === "full";
  } catch (error) {
    // Better Auth answers wrong credentials with a 4xx APIError; anything else
    // (no database, no configuration) is a service that cannot sign in now.
    if (isAPIError(error) && Number(error.statusCode) < 500) return refused("credentials");
    logEvent("sign-in.unavailable", error);
    return refused("unavailable");
  }
  if (!full) redirect(ENROLMENT_PATH + (rid ? `?connect=${rid}` : ""));
  if (rid) redirect(connectionPath(rid));
  // The second factor, when one follows, reads the destination; here it is used up.
  const jar = await cookies();
  const kept = jar.get(DESTINATION_COOKIE)?.value;
  if (kept !== undefined) jar.set(DESTINATION_COOKIE, "", { path: "/", maxAge: 0 });
  redirect(afterSignIn(kept));
}
