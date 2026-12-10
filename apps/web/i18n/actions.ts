// SPDX-License-Identifier: AGPL-3.0-only
"use server";
import { cookies, headers } from "next/headers";
import { refuseRestricted } from "../lib/visitor";
import { isLocale, LOCALE_COOKIE } from "./locale";

const ONE_YEAR_IN_SECONDS = 60 * 60 * 24 * 365;

/**
 * Remembers the language picked in Settings. Setting the cookie makes Next.js
 * render the page again, now in that language. A value that is not a
 * supported language changes nothing.
 *
 * The cookie holds only a language code, no secret: it is HTTP-only because
 * no script needs it, and `lax` so it travels on ordinary navigation.
 */
export async function setLocale(form: FormData): Promise<void> {
  await refuseRestricted(await headers());
  const locale = form.get("locale");
  if (!isLocale(locale)) return;
  (await cookies()).set(LOCALE_COOKIE, locale, {
    path: "/",
    maxAge: ONE_YEAR_IN_SECONDS,
    sameSite: "lax",
    httpOnly: true,
  });
}
