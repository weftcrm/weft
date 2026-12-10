// SPDX-License-Identifier: AGPL-3.0-only
"use server";
// Creates the first owner with the install code, then signs the owner in and
// opens the enrolment page. The holder of the code acts as the installer; the
// call goes through the action registry (core.owner.created@1) and leaves its
// fact. A refused form comes back with the reason only, never with what was typed.
//
// Nothing is written, and the code is not spent, unless Better Auth can sign
// the new owner in afterwards: the form applies Better Auth's own rules for the
// address and the password (lib/forms.ts), and sign-in must be configured and
// its tables readable (assertAuthReady). The password is hashed only once the
// code has passed the cheap checks (createOwner). If sign-in still fails after
// the owner exists, the owner signs in from the sign-in page.
import { ActionFailedError, createOwner, InstallCodeRefusedError } from "@weft/core";
import { hashPassword } from "better-auth/crypto";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { ENROLMENT_PATH, SETUP_PATH, SIGN_IN_PATH } from "../../lib/access";
import { assertAuthReady, signInWithPassword } from "../../lib/auth";
import { instanceCompanyId } from "../../lib/company";
import { runtimePool } from "../../lib/database";
import { readSetupForm, type SetupError } from "../../lib/forms";
import { logEvent } from "../../lib/log";
import { refuseRestricted } from "../../lib/visitor";

const refused = (error: SetupError): never => redirect(`${SETUP_PATH}?error=${error}`);

export async function setUpOwner(form: FormData): Promise<void> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const read = readSetupForm(form);
  if (!read.ok) return refused(read.error);
  const { code, name, email, password } = read.value;
  const pool = runtimePool();
  const companyId = instanceCompanyId();
  if (pool === undefined || companyId === undefined) return refused("unavailable");
  try {
    await assertAuthReady();
  } catch (error) {
    logEvent("setup.sign-in-unavailable", error);
    return refused("unavailable");
  }

  let outcome: "created" | SetupError;
  try {
    await createOwner(pool, companyId, { code, name, email }, () => hashPassword(password));
    outcome = "created";
  } catch (error) {
    // Unknown, used, replaced or expired; or spent by a call that raced this one.
    if (error instanceof InstallCodeRefusedError || error instanceof ActionFailedError) {
      outcome = "code";
    } else {
      throw error;
    }
  }
  if (outcome !== "created") return refused(outcome);

  let signedIn = false;
  try {
    await signInWithPassword({ email, password }, requestHeaders);
    signedIn = true;
  } catch (error) {
    logEvent("setup.sign-in-failed", error);
  }
  redirect(signedIn ? ENROLMENT_PATH : SIGN_IN_PATH);
}
