// SPDX-License-Identifier: AGPL-3.0-only
// Password reset (S08) for the pages: asking for a link, and setting a new
// password with one. The core decides and records both (@weft/core,
// password-reset.ts); this module only supplies the app's pool, company and
// settings.
//
// - The link points to the reset page with the token in its fragment
//   (`/reset-password#token=...`). Browsers send a fragment to no server, so the
//   token is in no request line, no server log and no Referer header. The page
//   reads it, keeps it in memory and removes it from the address bar.
// - The token is derived from the sign-in secret (WEFT_AUTH_SECRET) and the id
//   of the link; the database keeps only its SHA-256. The worker issues the
//   link and derives the token again to write the mail, so it exists in the
//   mail and nowhere else.
// - The mail goes out through the outbox of external effects (S04), sent by the
//   worker; the page never talks to the mail server.
import {
  completePasswordReset,
  type ResetResult,
  requestPasswordReset,
  resetLinkKey,
} from "@weft/core";
import { hashPassword } from "better-auth/crypto";
import type { Locale } from "../i18n/locale";
import { RESET_PASSWORD_PATH } from "./access";
import { AuthConfigError, authSettings } from "./auth";
import { instanceCompanyId } from "./company";
import { runtimePool } from "./database";

function configured() {
  const pool = runtimePool();
  if (pool === undefined) throw new AuthConfigError("WEFT_DATABASE_URL is not set");
  const companyId = instanceCompanyId();
  if (companyId === undefined)
    throw new AuthConfigError("WEFT_COMPANY_ID must be the company's uuid");
  return { pool, companyId, settings: authSettings() };
}

/**
 * Asks for a reset link for `email`, written in `locale`. Does the same work
 * whatever the address: it queues the request, and the worker issues the link
 * when the address has an account.
 */
export async function requestResetLink(email: string, locale: Locale): Promise<void> {
  const { pool, companyId, settings } = configured();
  await requestPasswordReset(pool, companyId, {
    email,
    locale,
    linkBase: `${settings.baseURL}${RESET_PASSWORD_PATH}`,
  });
}

/**
 * Sets `password` with the token of a reset link. The token must be the one
 * the key of the active sign-in secret derives from the link's id. The password
 * is hashed with Better Auth's own hash, and only once the link has passed the
 * cheap checks.
 */
export function resetWithLink(token: string, password: string): Promise<ResetResult> {
  const { pool, companyId, settings } = configured();
  return completePasswordReset(pool, companyId, resetLinkKey(settings.secret), { token }, () =>
    hashPassword(password),
  );
}
